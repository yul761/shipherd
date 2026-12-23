import type { LimitHit } from "../../shared/availability";
import type { SessionLimitView, SwitchModelResult } from "../../shared/model-routing";
import type { OpenSessionResult, Session } from "../../shared/types";
import { limitedFamily, limitedModel, limitScope, type LimitScope } from "./limit-scope";

/** 等终端退出最多这么久，之后不再换（session 可能还在写东西）。 */
export const SWITCH_EXIT_WAIT_MS = 15_000;
/** session 上的撞限提示没有恢复时间时最多挂这么久。 */
export const SESSION_LIMIT_TTL_MS = 6 * 3_600_000;

/** 换模型的记录在界面上挂多久。 */
export const SWITCH_RECORD_TTL_MS = 24 * 3_600_000;

export interface SwitchRecord {
  sessionId: string;
  from: string | null;
  to: string;
  at: number;
}

export type SwitchResult = SwitchModelResult;

export interface SessionSwitchDeps {
  head: (sessionId: string) => Session | null;
  /** byUser：换模型是用户（或用户开的自动切换）定的，默认模型的上限不压它。 */
  setModel: (sessionId: string, model: string | null, byUser: boolean) => void;
  /** 这个 session 现在的终端 id；没开着为 null。 */
  termIdOf: (sessionId: string) => string | null;
  kill: (termId: string) => void;
  /** 终端还开着吗。 */
  running: (termId: string) => boolean;
  /** 按 session 的种类（ticket / feature / Shipherd）用 --resume 重新打开。 */
  reopen: (head: Session, o?: { force?: boolean }) => Promise<OpenSessionResult>;
  /** 这个模型之后用哪个（RoutingService.nextModel）；没有为 null。 */
  nextModel: (current: string | null) => string | null;
  /** 设置里的「撞限自动换下一档」（默认开，BTL-312）。 */
  autoSwitch: () => boolean;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 换好、重新打开以后让它接着做刚才没做完的事（终端里发一句话）。 */
  continueWork?: (termId: string, from: string | null, to: string) => void;
  onChange?: () => void;
  /** 换成功了（记进模型路由的事件记录）。 */
  onSwitched?: (sessionId: string, from: string | null, to: string, reason: SwitchReason) => void;
  log?: (msg: string, err?: unknown) => void;
}

/** 一次撞限怎么处理了：换了；换不了（没下一档、整个账号限额、关了自动换、换失败）；不用管（临时限流、换之前的旧记录）。 */
export type LimitOutcome =
  | { kind: "switched"; from: string | null; to: string }
  | { kind: "blocked"; model: string | null; scope: LimitScope }
  | { kind: "ignored" };

/** 为什么换：撞了限额（要接着干、要记一条），或成本熔断降档（熔断自己会说）。 */
export type SwitchReason = "limit" | "cost";

interface Limited {
  model: string | null;
  kind: LimitHit["kind"];
  message: string;
  at: number;
  resetsAt: number | null;
}

/**
 * 交互 session 撞限之后（3.0 模型路由）：在 session 行上提示，用户点「换下一档继续」时结束终端、记下新模型、
 * 用 --resume + --model 接着这段对话。设置打开了自动切换时撞限就直接换。
 */
export class SessionModelSwitcher {
  private readonly limited = new Map<string, Limited>();
  private readonly switching = new Set<string>();
  private readonly records = new Map<string, SwitchRecord>();
  /** 每个 session 最近一次开始换模型的时间：恢复后的记录里还是那条旧报错，它不算新的撞限。 */
  private readonly switchedAt = new Map<string, number>();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly d: SessionSwitchDeps) {
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** 这条撞限记录（at 是记录的时间）早于最近一次换模型：是换之前那条，不是新模型撞的。 */
  staleHit(sessionId: string, at: number): boolean {
    const id = this.d.head(sessionId)?.id ?? sessionId;
    const t = this.switchedAt.get(id);
    return t !== undefined && at <= t;
  }

  /**
   * 这条撞限或模型不可用算哪个模型的。换过以后对话记录里最后一次回复还是旧模型的，以记下的为准。
   * transcriptModel：对话记录里最后一次真正回复用的模型，session 没记模型（null）时靠它。
   */
  hitModel(sessionId: string, message: string, transcriptModel: string | null): string | null {
    const head = this.d.head(sessionId);
    const last = head && this.switchedAt.has(head.id) ? null : transcriptModel;
    return limitedModel(message, last, head?.model ?? null);
  }

  /**
   * ActivityMonitor 看到 session 撞限。换模型之前的那条（恢复后又被读到）不算。
   */
  async noteLimit(sessionId: string, hit: LimitHit, at: number, transcriptModel: string | null = null): Promise<LimitOutcome> {
    const head = this.d.head(sessionId);
    if (!head || this.staleHit(head.id, at)) return { kind: "ignored" };
    const model = this.hitModel(head.id, hit.message, transcriptModel);
    this.limited.set(head.id, { model, kind: hit.kind, message: hit.message, at, resetsAt: hit.resetsAt });
    this.d.onChange?.();
    // 限流、过载过一会儿自己好，不换模型。
    if (hit.kind !== "usage_limit" && hit.kind !== "model_unavailable") return { kind: "ignored" };
    const scope = hit.kind === "model_unavailable" ? "model" : limitScope(hit.message);
    const blocked: LimitOutcome = { kind: "blocked", model, scope };
    if (scope === "account" || !this.d.autoSwitch()) return blocked;
    // 没点名模型（花费、credit 用完）时多半哪个模型都用不了：降过一次还撞就停下，不逐档试。
    if (scope === "model" && hit.kind === "usage_limit" && limitedFamily(hit.message) === null && this.switches().some((r) => r.sessionId === head.id)) return blocked;
    const target = this.d.nextModel(model);
    if (target === null) return blocked;
    const r = await this.switch(head.id, target, model, "limit", false);
    if (r.ok) return { kind: "switched", from: model, to: r.model };
    if (r.reason === "busy") return { kind: "ignored" };
    this.d.log?.(`routing: auto-switching ${head.id} failed (${r.reason})`);
    return blocked;
  }

  /** session 行上的提示（过期的去掉）。 */
  views(): SessionLimitView[] {
    const now = this.d.now();
    const out: SessionLimitView[] = [];
    for (const [id, l] of this.limited) {
      const until = l.resetsAt ?? l.at + SESSION_LIMIT_TTL_MS;
      if (until <= now) {
        this.limited.delete(id);
        continue;
      }
      out.push({ sessionId: id, model: l.model, kind: l.kind, message: l.message, at: l.at, resetsAt: l.resetsAt, next: this.d.nextModel(l.model), switching: this.switching.has(id) });
    }
    for (const r of this.switches()) {
      if (this.limited.has(r.sessionId)) continue;
      out.push({ sessionId: r.sessionId, model: r.from, kind: "usage_limit", message: "", at: r.at, resetsAt: null, next: null, switching: false, switched: { to: r.to, at: r.at } });
    }
    return out;
  }

  /** 最近换过模型的 session（过期的去掉），从旧到新。 */
  switches(): SwitchRecord[] {
    const now = this.d.now();
    for (const [id, r] of this.records) if (r.at + SWITCH_RECORD_TTL_MS <= now) this.records.delete(id);
    return [...this.records.values()].sort((a, b) => a.at - b.at);
  }

  dismiss(sessionId: string): void {
    const head = this.d.head(sessionId);
    const id = head?.id ?? sessionId;
    const had = this.records.delete(id);
    if (this.limited.delete(id) || had) this.d.onChange?.();
  }

  private async stop(sessionId: string): Promise<boolean> {
    const term = this.d.termIdOf(sessionId);
    if (!term) return true;
    this.d.kill(term);
    const deadline = this.d.now() + SWITCH_EXIT_WAIT_MS;
    while (this.d.running(term)) {
      if (this.d.now() >= deadline) return false;
      await this.sleep(100);
    }
    return true;
  }

  /** 原样结束再 --resume（换新时默认模型变了：启动参数按现在的设置重新算）。返回新终端 id；没开起来给 false。 */
  async restart(sessionId: string): Promise<string | false> {
    const head = this.d.head(sessionId);
    if (!head || this.switching.has(head.id)) return false;
    this.switching.add(head.id);
    try {
      if (!(await this.stop(head.id))) return false;
      // 终端本来就开在那个目录里：不再因为分支对不上拒绝重开。
      const r = await this.d.reopen(head, { force: true });
      if (r.ok) return r.termId;
      this.d.log?.(`routing: reopening ${head.id} failed (${r.reason})`);
      return false;
    } finally {
      this.switching.delete(head.id);
    }
  }

  /** 换成 model（省略时用下一档），用 --resume 接着。 */
  async switch(sessionId: string, model?: string, current?: string | null, reason: SwitchReason = "limit", byUser = model !== undefined && reason === "limit"): Promise<SwitchResult> {
    const head = this.d.head(sessionId);
    if (!head) return { ok: false, reason: "no_session" };
    const from = current ?? this.limited.get(head.id)?.model ?? head.model;
    const target = model ?? this.d.nextModel(from);
    if (!target) return { ok: false, reason: "no_next" };
    if (this.switching.has(head.id)) return { ok: false, reason: "busy" };
    this.switching.add(head.id);
    this.switchedAt.set(head.id, this.d.now());
    this.d.onChange?.();
    try {
      if (!(await this.stop(head.id))) return { ok: false, reason: "still_running" };
      // 只有用户点名换的算「自己选的」；自动挑的下一档照样受默认模型限制。
      this.d.setModel(head.id, target, byUser);
      const r = await this.d.reopen({ ...head, model: target });
      if (!r.ok) {
        // 没开起来：记下的模型改回原来的，下次手动重开还是原模型。
        this.d.setModel(head.id, head.model, head.modelByUser === true);
        this.d.log?.(`routing: reopening ${head.id} on ${target} failed (${r.reason})`);
        return { ok: false, reason: "open_failed", detail: r.reason };
      }
      this.limited.delete(head.id);
      if (reason === "limit") this.records.set(head.id, { sessionId: head.id, from, to: target, at: this.d.now() });
      this.d.log?.(`routing: session ${head.id} switched ${from ?? "(default)"} → ${target}`);
      this.d.onSwitched?.(head.id, from, target, reason);
      if (reason === "limit") this.d.continueWork?.(r.termId, from, target);
      return { ok: true, model: target, termId: r.termId };
    } finally {
      this.switching.delete(head.id);
      this.d.onChange?.();
    }
  }
}
