import type { SessionActivity } from "../../shared/activity";
import { sanitizeTask } from "../../shared/control";
import type { RefreshRefusal, RefreshStep, Session } from "../../shared/types";
import { M } from "../strings";
import type { DeliveryCheck, DeliveryGuard, WakeAsk } from "./delivery-guard";
import type { DeliverResult } from "./pty-manager";

/** 等 handoff 收进来最多 10 分钟，等 /clear 之后的新 id 最多 60 秒，失败之后 30 分钟内不再自动试（计划 16）。 */
export const REFRESH_HANDOFF_MS = 600_000, REFRESH_CLEAR_MS = 60_000, REFRESH_COOLDOWN_MS = 1_800_000;
/** 终端打开（新开或恢复）之后这么久之内不自动换新（R36）：用户刚打开它，多半马上要用。手动和总控触发不看。 */
export const REFRESH_OPEN_QUIET_MS = 60_000;
/** handoff 收进来以后等记忆写完最多 60 秒（BTL-190 第 6 点），超时记日志照样 /clear。 */
export const REFRESH_MEMORY_MS = 60_000;
/** 等待时多久看一次：handoff 收进来没有、新 id 接上没有、session 停下来没有。 */
const POLL_MS = 1_000;
const CLEAR_COMMAND = "/clear";

export type RefreshKind = "ticket" | "feature";
export type RefreshTrigger = "auto" | "coordinator" | "manual";

/**
 * guard 碰上休眠着的会叫醒它：怎么叫跟着触发方（总控复核 4）。用户点的换新按用户点开叫；总控的 refresh_session 是总控直接要的，
 * 按急的叫（刚因内存紧张休眠的、内存不够时也叫）；自动换新和闲置关闭按普通的（不为它们在内存紧张时拉起一个 session）。
 */
export function refreshWake(trigger: RefreshTrigger, mode: RefreshMode): WakeAsk {
  if (mode === "close" || trigger === "auto") return {};
  return trigger === "manual" ? { byUser: true } : { urgent: true };
}
/**
 * refresh：换新（handoff → /clear → 接着做）。close：闲置关闭（BTL-190 第 8 点）：同样先写 handoff、等记忆写完，然后结束终端
 * （和 end_session 一样，之后能恢复），不隐藏，不 /clear。close 只有 auto（按 idleCloseMinutes 自动）和 manual（「清理闲置」按钮）两种触发。
 */
export type RefreshMode = "refresh" | "close";
export type CloseTrigger = Extract<RefreshTrigger, "auto" | "manual">;
export type { RefreshStep };
/**
 * done：三步都输入了。busy：现在不能往终端里输入（什么都没输入，不冷却）。already：这个 session 正在换新。
 * cooldown：30 分钟内失败过（手动触发不看这一条）。memory_off：记忆关着，换新以后接不上，什么都不输入。
 * failed：不能换新的 session，或者中途停下了（之后不再输入任何东西，进入冷却）。
 * awaiting_user：总控要换新的 session 有一条「待你决定」还在等用户（什么都不输入，不冷却）。
 */
export type RefreshResult = "done" | RefreshRefusal;

/**
 * 能换新的 session 是哪一种（SessionRefresherDeps.kindOf）：ticket session 是 ticket，feature 总控是 feature。
 * 修复 session、不是 Shipherd 开的、没开着终端的、什么都不属于的返回 null。
 */
export function refreshKindOf(s: Session, terminalOpen: boolean): RefreshKind | null {
  if (!terminalOpen || s.origin !== "shipherd" || s.fixesSession !== null) return null;
  if (s.ticketKey) return "ticket";
  return s.featureId !== null ? "feature" : null;
}

/**
 * 总控的 refresh_session 和界面上的按钮：能开始就在后台开始（不等它跑完），返回 null；不能就马上返回原因，什么都不做。
 * precheck 和 refresh 之间没有 await，refresh 里同步的检查看到的是同一个状态。
 */
export function startRefresh(
  r: Pick<SessionRefresher, "precheck" | "refresh">, sessionId: string, trigger: RefreshTrigger, log: (msg: string, err?: unknown) => void,
): RefreshRefusal | null {
  const refused = r.precheck(sessionId, trigger);
  if (refused !== null) return refused;
  r.refresh(sessionId, trigger).catch((e: unknown) => log(`refresh ${sessionId} (${trigger}) failed`, e));
  return null;
}

/**
 * 自动换新那道 guard 的「需要你」（R33）：真判断出需要你就挡；判断还没出结论时，没在换新就挡（不开始新的自动换新），
 * 正在换新就不挡（/handoff 那条回复停下来以后判断要几秒，不能因此停在 /clear 之前）。
 */
export function autoRefreshNeedsYou(v: { reason: string | null; undecided: boolean; refreshing: boolean }): boolean {
  return v.reason !== null || (v.undecided && !v.refreshing);
}

export interface SessionRefresherDeps {
  /** 自动换新用：含「需要你」。和递 CI 结果用的不是同一个实例，不带 refreshing（R25），否则换新会挡住自己的下一步。 */
  guard: Pick<DeliveryGuard, "check" | "recheckAfter">;
  /** 手动和总控触发用：不看「需要你」，其余条件（草稿、30 秒打字、屏幕确认）照样要满足。同样不带 refreshing。 */
  guardIgnoringNeedsYou: Pick<DeliveryGuard, "check" | "recheckAfter">;
  head(sessionId: string): Session | null;
  /** 按 head 的 id 查。自动换新要求没有后台任务在跑（guard 把只剩后台任务的 session 当作停着，见计划 13 R9）。 */
  activity(sessionId: string): SessionActivity | null;
  /** 修复 session、headless、非 Shipherd 的返回 null。 */
  kindOf(s: Session): RefreshKind | null;
  contextOf(sessionId: string): number | null;
  /**
   * /clear 之后一分钟还没看到新 session（SessionStart hook 没到或来晚了，BTL-313）：从磁盘上找它清出来的那段对话并接上。
   * since 是输入 /clear 的时间。接上了返回 true。不给就照旧算失败。
   */
  linkCleared?: (oldHeadId: string, termId: string, since: number) => Promise<boolean>;
  /** 设置 refreshThresholdTokens，0 = 关。 */
  threshold(): number;
  /** ticket session 和 feature 总控的 /handoff 是 Shipherd 自己的命令（handoffCommandUsable：当前版本或旧版本都算）。 */
  handoffCommandReady(): Promise<boolean>;
  /** 设置里的记忆开关（memoryEnabled）：关着时 session 换新以后没有 handoff 可以 recall。 */
  memoryEnabled(): boolean;
  /** 输入 /handoff 和 /clear（斜杠命令只能直接输入）。recheck 在粘贴前调用（I2）：不通过就什么都不写，返回 blocked。 */
  deliver(termId: string, text: string, recheck: () => boolean): Promise<DeliverResult>;
  /**
   * 「接着做」排进新 head 的信箱（BTL-248，kind refresh）：换新结束（不再算 refreshing）以后才调，信箱照常送，
   * 和换新期间排着的消息合成一段。
   */
  queueResume(headId: string, text: string): void;
  /**
   * 换新开始和结束时让信箱重新看这个终端（BTL-248）：开始时删掉磁盘上的投影（换新期间 Mailbox.held 不投影，
   * 否则 /handoff 那一轮被 hook 带进去的消息会被 /clear 清掉）；结束时重新投影、能送就直接输入。不给就不管。
   */
  mailboxSync?(termId: string): void;
  /** 开着终端的 Shipherd session 的 head，自动检查用。 */
  sessions(): Session[];
  /** 用户上一次往这个终端里输入的时间（PtyManager.lastUserInputAt）：Shipherd 输入 /handoff 之后用户动过，就不再清空（I3）。 */
  lastUserInputAt(termId: string): number;
  /**
   * /clear 换不了模型：这个终端跑的模型和设置要求的不一样时先重开（--resume + 现在的 --model），返回新终端 id；
   * 不用重开给 null；重开失败给 false。不给就不管。
   */
  relaunch?: (headId: string) => Promise<string | null | false>;
  /** 终端打开的时间（PtyManager.openedAt），0 = 不知道。刚打开的终端不自动换新（R36）。不给就不看。 */
  openedAt?: (termId: string) => number;
  /** 刚打开多久之内不自动换新，默认 REFRESH_OPEN_QUIET_MS（e2e 调短）。 */
  openQuietMs?: number;
  /**
   * handoff 收进来以后、/clear 之前：等记忆的写入队列空下来（MemoryService.idle），免得清空后 recall 到的还是上一份 handoff。
   * 最多等 REFRESH_MEMORY_MS。不给就不等。
   */
  memoryIdle?: () => Promise<void>;
  /**
   * /clear 之前：Shipherd 自己读旧 transcript（oldHeadId 的），把 handoff 请求之前的最近对话写进这个 session 的尾巴文件（BTL-190 第 6 点），
   * 返回文件路径；没写成返回 null（接着做的话就不提它）。termId 决定文件名：同一个终端下一次换新覆盖它。不给就不写。
   */
  writeTail?: (oldHeadId: string, termId: string) => Promise<string | null>;
  /**
   * 闲置关闭的最后一步（BTL-190 第 8 点）：结束这个终端（和 end_session 一样只关终端，之后能恢复）。不隐藏：隐藏的 session
   * 总控的 list_sessions、夜里的 handoff 和 feature 汇总都看不到了。不给就不能闲置关闭（close 一律 failed）。
   */
  endTerminal?: (termId: string, headId: string) => void;
  /**
   * 「需要你」还没判断完（NeedsYouTracker.undecided）。闲置关闭在结束终端之前等它出结论：/handoff 的回复里可能还有要用户
   * 决定的事。guard 在关闭期间（和换新一样）不把「没判断完」当作需要你，所以这里单独等。不给就不等。
   */
  needsYouUndecided?: (headId: string) => boolean;
  /**
   * 这个 session（链上任何一个 id）有未决的 ask_user（InboxService.hasPendingDecision，BTL-190 第 2+3 点）。总控不能给在等用户拍板的
   * session 换新（awaiting_user）；用户自己点换新不挡，自动换新和闲置关闭由 guard 的「需要你」挡。不给就不看。
   */
  pendingDecision?: (sessionId: string) => boolean;
  /** 换新开始、换了一步、结束时调用（「现在」页显示"换新中"）。 */
  notify(): void;
  now(): number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * 现在就重读这个 session 的活动（index.ts 的 refreshActivityOf）。等着输入下一步时每次看 guard 之前先读一次（R28）：
   * guard 看的是上一次刷新的活动，/clear 之后还没有 Stop，不读就一直当它在忙。不给就只靠活动监控自己的 tick。
   */
  refreshActivity?: (sessionId: string) => Promise<void>;
  log(msg: string, err?: unknown): void;
}

/** stop() 之后，正在进行的换新在下一个检查点用它悄悄退出（execute 接住，不记日志）。 */
class RefresherStopped extends Error {}

/** 一次正在进行的换新。 */
interface Run {
  /** 开始时的 head id；之后 /clear、压缩换了 id 也按链认。 */
  headId: string;
  termId: string;
  kind: RefreshKind;
  trigger: RefreshTrigger;
  mode: RefreshMode;
  step: RefreshStep;
  ticket: string;
  /** ticket / feature：Shipherd 输入 /handoff 的时间；之前收进来的 handoff（用户自己的 /handoff）不算。 */
  handoffTypedAt: number | null;
  /** ticket / feature：Shipherd 输入 /handoff 之后，capture 存下了这个 session 的 /handoff。 */
  stored: boolean;
  /** /clear 接上了新 id：换新结束时排进信箱的「接着做」。 */
  resume: string | null;
}

/**
 * 给上下文太长的 session 换新（计划 16）：写 handoff → 等收进来 → 等记忆写完、存下对话尾巴（BTL-190）→ /clear → 等新 id 接上 → 发接着做的话。
 * /handoff 和 /clear 输入之前都要 session 重新停下来、用户没在打字、没有草稿；任何一步失败都停在原地，什么都不再输入，30 分钟内不再自动试。
 * 「接着做」排进信箱（BTL-248）。
 */
export class SessionRefresher {
  private readonly runs = new Set<Run>();
  /** 失败过的 session（按链认）和失败的时间。 */
  private readonly failedAt = new Map<string, number>();
  private readonly sleep: (ms: number) => Promise<void>;
  /** Shipherd 要退出了（stop）：不再开始换新，正在进行的在下一个检查点停下，不再输入、不再读库。 */
  private stopped = false;

  constructor(private readonly d: SessionRefresherDeps) {
    this.sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /** 每个活动 tick 之后调：找满足条件的 session，一次最多启动一个；已经有一个在换新时什么都不做。上下文最长的先换。 */
  autoCheck(): void {
    if (this.stopped || this.runs.size > 0 || !this.d.memoryEnabled()) return;
    const limit = this.d.threshold();
    if (!(limit > 0)) return;
    const candidates = this.d
      .sessions()
      .map((s) => ({ s, context: this.d.contextOf(s.id) }))
      .filter((c): c is { s: Session; context: number } => c.context !== null && c.context >= limit)
      .sort((a, b) => b.context - a.context);
    for (const { s } of candidates) {
      const run = this.begin(s.id, "auto", "refresh");
      if (typeof run === "string") continue;
      void this.execute(run);
      return;
    }
  }

  async refresh(sessionId: string, trigger: RefreshTrigger): Promise<RefreshResult> {
    const run = this.begin(sessionId, trigger, "refresh");
    return typeof run === "string" ? run : this.execute(run);
  }

  /**
   * 闲置关闭（BTL-190 第 8 点）：先走换新的 handoff 那一步（/handoff），等收进来、等记忆写完，再等 session 停下来、
   * 确认用户没动过，然后结束终端。记忆关着时照样写 /handoff（存在 Shipherd 自己的库里，每日简报要用），只是不等记忆。
   * 两种触发都看「需要你」、后台任务和刚打开的终端；手动（「清理闲置」）不看 30 分钟的冷却。闲置多久、总控的子 session
   * 是不是在干活由调用方（IdleCloser）看。正在换新或关闭的算 already。
   */
  async close(sessionId: string, trigger: CloseTrigger): Promise<RefreshResult> {
    const run = this.begin(sessionId, trigger, "close");
    return typeof run === "string" ? run : this.execute(run);
  }

  /** close 的同步检查（同 precheck）：null 表示现在可以开始关闭。 */
  precheckClose(sessionId: string, trigger: CloseTrigger): RefreshRefusal | null {
    const r = this.check(sessionId, trigger, "close");
    return "result" in r ? r.result : null;
  }

  /**
   * 同步回答现在能不能开始换新（R31：总控的 refresh_session 要马上回答）：null 表示可以。
   * 看 session 种类、记忆开关、是否正在换新、冷却（手动不看）和 guard（按触发方式选）。
   * /handoff 命令文件是不是 Shipherd 的要读文件，留在 refresh() 里异步看。
   */
  precheck(sessionId: string, trigger: RefreshTrigger): RefreshRefusal | null {
    const r = this.check(sessionId, trigger, "refresh");
    return "result" in r ? r.result : null;
  }

  /**
   * 退出前调用（index.ts 的 before-quit）：之后什么都不再开始；正在等的换新在下一个检查点（每次等待醒来、每次输入前后）
   * 悄悄结束：不输入、不读库、不记失败也不冷却。数据库在 will-quit 里关掉，那之后不能再碰它。
   */
  stop(): void {
    this.stopped = true;
  }

  /** 链上任何一个 id 都认。 */
  isRefreshing(sessionId: string): boolean {
    return this.runOf(sessionId) !== null;
  }

  /** 闲置关闭从头到尾都报 close（「现在」页显示"正在关闭"，不是"换新中"）。 */
  stepOf(sessionId: string): RefreshStep | null {
    const run = this.runOf(sessionId);
    return run ? (run.mode === "close" ? "close" : run.step) : null;
  }

  /** capture 存下了这个 session 的 /handoff。Shipherd 还没输入 /handoff 时收进来的（用户自己的）不算。 */
  handoffStored(sessionId: string): void {
    for (const run of this.runs) {
      if (run.step === "handoff" && run.handoffTypedAt !== null && this.sameChain(sessionId, run.headId)) run.stored = true;
    }
  }

  /** 开始前的同步检查（precheck 和 begin 共用）；通过时给出要登记的这次换新，不登记。 */
  private check(sessionId: string, trigger: RefreshTrigger, mode: RefreshMode): { result: RefreshRefusal } | { run: Run } {
    if (this.stopped) return { result: "busy" };
    // 关闭不靠记忆接上（以后 --resume 恢复的是整段对话）：记忆关着就不写 handoff，直接结束。
    if (mode === "refresh" && !this.d.memoryEnabled()) return { result: "memory_off" };
    if (mode === "close" && !this.d.endTerminal) return { result: "failed" };
    const head = this.d.head(sessionId);
    const kind = head ? this.d.kindOf(head) : null;
    // 缺了接着做的话要用的 ticket 号的，不换新。
    if (!head || !kind || (kind === "ticket" && !head.ticketKey)) return { result: "failed" };
    if (this.isRefreshing(head.id)) return { result: "already" };
    if (trigger !== "manual" && this.cooling(head.id)) return { result: "cooldown" };
    if (trigger === "coordinator" && this.d.pendingDecision?.(head.id)) return { result: "awaiting_user" };
    const gate = this.canStart(head.id, trigger, mode);
    if (!gate.ok) return { result: "busy" };
    return {
      run: {
        headId: gate.headId, termId: gate.termId, kind, trigger, mode, step: "handoff", ticket: head.ticketKey ?? "",
        handoffTypedAt: null, stored: false, resume: null,
      },
    };
  }

  /**
   * 开始时和第一步输入之前（中间等过异步）都看这一道：guard 通过；自动触发和闲置关闭还要求没有后台任务在跑、终端不是刚打开的（R36）。
   */
  private canStart(sessionId: string, trigger: RefreshTrigger, mode: RefreshMode): DeliveryCheck {
    const gate = this.guardFor(trigger, mode).check(sessionId, { wake: refreshWake(trigger, mode) });
    if (!gate.ok || (trigger !== "auto" && mode !== "close")) return gate;
    if (this.d.activity(gate.headId)?.background === true) return { ok: false, block: "busy" };
    const opened = this.d.openedAt?.(gate.termId) ?? 0;
    if (opened > 0 && this.d.now() - opened < (this.d.openQuietMs ?? REFRESH_OPEN_QUIET_MS)) return { ok: false, block: "busy" };
    return gate;
  }

  /** 同步做完开始前的检查；通过就登记成正在换新（之后的异步检查期间也不会再起一次）。 */
  private begin(sessionId: string, trigger: RefreshTrigger, mode: RefreshMode): RefreshResult | Run {
    const r = this.check(sessionId, trigger, mode);
    if ("result" in r) {
      if (r.result === "failed" && trigger !== "auto") this.d.log(`${mode} ${sessionId}: not a session Shipherd can ${mode} now`);
      return r.result;
    }
    const run = r.run;
    this.runs.add(run);
    this.d.log(`${mode} ${run.headId} (${run.kind}, ${trigger}): started`);
    this.syncMailbox(run);
    this.changed();
    return run;
  }

  /** 永不 reject。 */
  private async execute(run: Run): Promise<RefreshResult> {
    try {
      const result = run.mode === "close" ? await this.closeSteps(run) : await this.steps(run);
      if (result === "done") this.d.log(`${run.mode} ${run.headId}: done`);
      return result;
    } catch (e) {
      if (e instanceof RefresherStopped) return "failed";
      return this.fail(run, "unexpected error", e);
    } finally {
      this.runs.delete(run);
      if (!this.stopped) {
        this.release(run);
        this.changed();
      }
    }
  }

  /** 换新结束：「接着做」排进信箱（信箱自己会投影、能送就送）；没有的话让信箱重新看一眼这个终端。 */
  private release(run: Run): void {
    if (run.resume === null) return this.syncMailbox(run);
    const head = this.d.head(run.termId)?.id ?? run.headId;
    try {
      this.d.queueResume(head, run.resume);
    } catch (e) {
      this.d.log(`${run.mode} ${run.headId}: queueing the resume message failed`, e);
      this.syncMailbox(run);
    }
  }

  private syncMailbox(run: Run): void {
    try {
      this.d.mailboxSync?.(run.termId);
    } catch (e) {
      this.d.log(`${run.mode} ${run.headId}: syncing the mailbox failed`, e);
    }
  }

  private async steps(run: Run): Promise<RefreshResult> {
    const handedOff = await this.handoffStep(run);
    if (handedOff !== null) return handedOff;

    // 第二步：/clear，等 SessionStart（source=clear）把新 id 接上 replaced_by。
    this.setStep(run, "clear");
    // 清空之前：等记忆写完（recall 要拿到刚收进来的这份），再把换新前的最近对话存下来（清空之后旧 transcript 还在，但新 session 不知道它）。
    await this.waitForMemory(run);
    const tailPath = await this.saveTail(run);
    // 重开会结束终端和它的后台任务：先确认停着、用户没动过；有后台任务就这次不换模型。
    if (this.d.relaunch) {
      const quiet = await this.untilQuiet(run);
      if (typeof quiet === "string") return this.fail(run, `before reopening: ${quiet}`);
      this.alive();
      if (!quiet()) return this.fail(run, "before reopening: the session is no longer idle");
      // 后台任务要看 untilQuiet 重读过的活动：guard 把只剩后台任务的 session 当作停着。
      if (this.d.activity(run.headId)?.background !== true) {
        const term = await this.d.relaunch(this.d.head(run.termId)?.id ?? run.headId);
        if (term === false) return this.fail(run, "reopening with the default model failed");
        if (term !== null) run.termId = term;
      }
    }
    const beforeClear = await this.untilQuiet(run);
    if (typeof beforeClear === "string") return this.fail(run, `before /clear: ${beforeClear}`);
    this.alive();
    const oldHead = this.d.head(run.termId)?.id ?? run.headId;
    const clearedAt = this.d.now();
    const typedClear = await this.type(run, CLEAR_COMMAND, beforeClear);
    if (typedClear) return this.fail(run, `typing /clear: ${typedClear}`);
    const cleared = await this.until(() => {
      const h = this.d.head(run.termId);
      return h !== null && h.id !== oldHead;
    }, REFRESH_CLEAR_MS, POLL_MS);
    const linked = cleared || (await this.d.linkCleared?.(oldHead, run.termId, clearedAt).catch((e: unknown) => (this.d.log(`${run.mode} ${run.headId}: looking for the cleared transcript failed`, e), false))) === true;
    if (!linked) return this.fail(run, `no new session id within ${REFRESH_CLEAR_MS / 1000} seconds after /clear`);

    // 第三步：调回 handoff、读对话尾巴，接着做换新前在做的事（BTL-190 第 6 点）。BTL-248 起排进新 head 的信箱（换新结束时，
    // 见 release）：用户刚好在打字也不算失败，信箱等能送的时候再送。它的回复照常判断「需要你」。
    this.setStep(run, "resume");
    run.resume = M().refreshResume(run.kind, run.ticket, tailPath);
    return "done";
  }

  /**
   * 闲置关闭（BTL-190 第 8 点）：handoff 那一步和换新一样；收进来以后等记忆写完，再等 session 停下来、没有后台任务、
   * 「需要你」判断完，粘贴前同样的复查通过（用户没在打字、没有草稿、没动过终端、不需要你）才结束终端。
   * 记忆关着时照样写 /handoff，不等记忆。
   */
  private async closeSteps(run: Run): Promise<RefreshResult> {
    this.alive();
    const memory = this.d.memoryEnabled();
    const handedOff = await this.handoffStep(run);
    if (handedOff !== null) return handedOff;
    this.setStep(run, "close");
    if (memory) await this.waitForMemory(run);
    const beforeClose = await this.untilQuiet(run);
    if (typeof beforeClose === "string") return this.fail(run, `before closing: ${beforeClose}`);
    this.alive();
    if (!beforeClose()) return this.fail(run, "before closing: the session is no longer idle");
    const head = this.d.head(run.termId)?.id ?? run.headId;
    try {
      this.d.endTerminal!(run.termId, head);
    } catch (e) {
      return this.fail(run, "ending the terminal failed", e);
    }
    return "done";
  }

  /**
   * 换新和闲置关闭共用的第一步：ticket 和 feature 总控输入 /handoff，等 capture 收进来。
   * 收进来了返回 null；否则返回这次的结果（busy / memory_off：什么都没输入；failed：已经记过失败）。
   */
  private async handoffStep(run: Run): Promise<RefreshResult | null> {
    this.alive();
    if (!(await this.d.handoffCommandReady())) {
      this.alive();
      // 用户改过 /handoff 的命令文件：不知道它会输出什么，收不进来就只会白等 10 分钟。冷却期间不再试，也不再记日志。
      return this.fail(run, `/handoff is not Shipherd's own command (the command file was changed), so the session was not ${run.mode === "close" ? "closed" : "refreshed"}`);
    }
    // 中间等过异步：重新看一眼。这时还什么都没输入，不通过就当作忙（记忆刚关掉就是 memory_off），不冷却。
    this.alive();
    if (run.mode === "refresh" && !this.d.memoryEnabled()) return "memory_off";
    const gate = this.canStart(run.headId, run.trigger, run.mode);
    if (!gate.ok || gate.termId !== run.termId) return "busy";
    // 从这一刻起收进来的 handoff 才算这次换新的（审查：用户自己的 /handoff 恰好在前面的检查期间收进来，不能让 /clear 跟着就输入）。
    run.stored = false;
    run.handoffTypedAt = this.d.now();
    // feature 总控的 /handoff 后面写明它是总控、要哪种代码块（BTL-267）；ticket session 只输入 /handoff。
    const typedHandoff = await this.type(run, M().refreshHandoffRequest(run.kind), this.guardFor(run.trigger, run.mode).recheckAfter(run.headId, gate));
    if (typedHandoff) return this.fail(run, `typing the handoff request: ${typedHandoff}`);
    const handedOff = await this.until(() => run.stored, REFRESH_HANDOFF_MS, POLL_MS);
    if (!handedOff) return this.fail(run, `the handoff was not stored within ${REFRESH_HANDOFF_MS / 60_000} minutes`);
    return null;
  }

  /** 等记忆的写入队列空下来，最多 REFRESH_MEMORY_MS；超时或出错只记日志，照样往下走（handoff 已经在库里，同步迟早会写进去）。 */
  private async waitForMemory(run: Run): Promise<void> {
    if (!this.d.memoryIdle) return;
    const memoryIdle = this.d.memoryIdle;
    let settled = false;
    void (async () => {
      try {
        await memoryIdle();
      } catch (e) {
        this.d.log(`${run.mode} ${run.headId}: waiting for the memory sync failed`, e);
      } finally {
        settled = true;
      }
    })();
    const idle = await this.until(() => settled, REFRESH_MEMORY_MS, POLL_MS);
    if (!idle) this.d.log(`${run.mode} ${run.headId}: the memory sync did not finish within ${REFRESH_MEMORY_MS / 1000} seconds; going on anyway`);
  }

  /** 写对话尾巴；写不成（没有 transcript、出错）返回 null，换新照样继续，接着做的话里不提它。 */
  private async saveTail(run: Run): Promise<string | null> {
    if (!this.d.writeTail) return null;
    this.alive();
    const oldHead = this.d.head(run.termId)?.id ?? run.headId;
    let path: string | null;
    try {
      path = await this.d.writeTail(oldHead, run.termId);
    } catch (e) {
      path = null;
      this.d.log(`${run.mode} ${run.headId}: writing the conversation tail failed`, e);
    }
    this.alive();
    if (path === null) this.d.log(`${run.mode} ${run.headId}: no conversation tail was written; the resume message leaves it out`);
    return path;
  }

  /**
   * 等到能往里输入：session 又停下来了（写 handoff、/clear 时它本来就会忙一阵）就返回粘贴前的复查（I2），最多等 REFRESH_CLEAR_MS。
   * 用户在打字、留了草稿、屏幕上有要用户回答的东西、终端关了或换了、记忆被关掉了、Shipherd 输入 /handoff 之后用户往终端里输入过（I3），
   * 马上返回原因，不等。
   */
  private async untilQuiet(run: Run): Promise<string | (() => boolean)> {
    const end = this.d.now() + REFRESH_CLEAR_MS;
    for (;;) {
      this.alive();
      // 关闭不靠记忆接上：中途关掉记忆照样关。
      if (run.mode === "refresh" && !this.d.memoryEnabled()) return "memory_off";
      // 用户在 Shipherd 输入 /handoff 之后动过这个终端（哪怕早过了 30 秒的打字安静期）：他可能在接着用它，不能替他清空。
      if (this.d.lastUserInputAt(run.termId) > (run.handoffTypedAt ?? Infinity)) return "the user typed in the terminal after /handoff";
      await this.rereadActivity(run);
      this.alive();
      const guard = this.guardFor(run.trigger, run.mode);
      const gate = guard.check(run.headId, { wake: refreshWake(run.trigger, run.mode) });
      // 闲置关闭：结束终端会连后台命令一起杀掉（guard 把只剩后台任务的 session 当作停着），「需要你」没判断完的回复里
      // 可能还有要用户决定的事。都算忙，等。
      const closeWaits = run.mode === "close" && (this.d.activity(run.headId)?.background === true || this.d.needsYouUndecided?.(run.headId) === true);
      if (gate.ok && !closeWaits) return gate.termId === run.termId ? guard.recheckAfter(run.headId, gate) : "the terminal changed";
      if (!gate.ok && gate.block !== "busy") return gate.block;
      if (this.d.now() >= end) return `still busy after ${REFRESH_CLEAR_MS / 1000} seconds`;
      await this.sleep(POLL_MS);
    }
  }

  /** 重读活动；读失败只记日志，照样看 guard（读不到就还是上一次的活动）。 */
  private async rereadActivity(run: Run): Promise<void> {
    try {
      await this.d.refreshActivity?.(run.headId);
    } catch (e) {
      this.d.log(`${run.mode} ${run.headId}: re-reading the activity failed`, e);
    }
  }

  /** 条件在 ms 之内成立就返回 true；每 every 毫秒看一次。 */
  private async until(cond: () => boolean | Promise<boolean>, ms: number, every: number): Promise<boolean> {
    const end = this.d.now() + ms;
    for (;;) {
      this.alive();
      const met = await cond();
      // 条件可能是异步的：等它的期间 stop 了，结果不算。
      this.alive();
      if (met) return true;
      if (this.d.now() >= end) return false;
      await this.sleep(every);
    }
  }

  /** 输入一段文字；成功返回 null，否则返回原因（blocked：粘贴前的复查没通过，什么都没写）。 */
  private async type(run: Run, text: string, recheck: () => boolean): Promise<string | null> {
    this.alive();
    let r: DeliverResult;
    try {
      r = await this.d.deliver(run.termId, sanitizeTask(text), recheck);
    } catch (e) {
      this.alive();
      this.d.log(`${run.mode} ${run.headId}: deliver failed`, e);
      return "deliver failed";
    }
    // 退出时终端被一起关掉，deliver 返回 exited：那不算失败。
    this.alive();
    return r === "sent" ? null : r;
  }

  /** stop() 之后在检查点退出。 */
  private alive(): void {
    if (this.stopped) throw new RefresherStopped();
  }

  private fail(run: Run, reason: string, err?: unknown): "failed" {
    this.failedAt.set(run.headId, this.d.now());
    this.d.log(`${run.mode} ${run.headId} (${run.kind}, step ${run.step}): ${reason}; stopped, nothing more is typed`, err);
    return "failed";
  }

  private setStep(run: Run, step: RefreshStep): void {
    run.step = step;
    this.changed();
  }

  private changed(): void {
    try {
      this.d.notify();
    } catch (e) {
      this.d.log("refresh: notify failed", e);
    }
  }

  /** 自动换新和闲置关闭（两种触发都是）看「需要你」：在等用户回答的 session 不能关掉。 */
  private guardFor(trigger: RefreshTrigger, mode: RefreshMode): Pick<DeliveryGuard, "check" | "recheckAfter"> {
    return trigger === "auto" || mode === "close" ? this.d.guard : this.d.guardIgnoringNeedsYou;
  }

  private runOf(sessionId: string): Run | null {
    for (const run of this.runs) if (this.sameChain(sessionId, run.headId)) return run;
    return null;
  }

  /** 30 分钟内失败过（按链认：失败之后 /clear 换了 id 也算）。过期的顺手删掉。 */
  private cooling(sessionId: string): boolean {
    const now = this.d.now();
    let cooling = false;
    for (const [id, at] of this.failedAt) {
      if (now - at >= REFRESH_COOLDOWN_MS) this.failedAt.delete(id);
      else if (this.sameChain(sessionId, id)) cooling = true;
    }
    return cooling;
  }

  /** 两个 id 是不是同一条 replaced_by 链：沿链走到的 head 相同。 */
  private sameChain(a: string, b: string): boolean {
    return a === b || (this.d.head(a)?.id ?? a) === (this.d.head(b)?.id ?? b);
  }
}
