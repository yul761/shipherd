import { HandoffSchema, upgradeLegacyHandoff } from "../../shared/handoff";
import { effectiveStatus, type HandoffOutcome, type Session, type Ticket } from "../../shared/types";
import { storedModel } from "../claude/spawn";
import { headlessArgs, READ_ONLY_TOOLS } from "../claude/headless";
import type { HandoffsRepo } from "../db/handoffs-repo";
import type { SettingsRepo } from "../db/settings-repo";
import type { TicketsRepo } from "../db/tickets-repo";
import type { HeadlessDirs } from "../tickets/ticket-service";
import { runPool } from "../util/pool";
import type { IngestInput, IngestResult } from "./ingest";
import { buildPrompt, retryPrompt, type PromptContext } from "./prompt";
import { execHeadlessJson, type HeadlessExecDeps } from "./headless-exec";
import { HANDOFF_JSON_SCHEMA, validate } from "./schema";
import { M } from "../strings";

export const HANDOFF_CONCURRENCY = 2;

export interface BatchResult {
  /** 有失败或被限流跳过的 ticket 时是 partial：早间任务前会再补跑一次。 */
  status: "ok" | "partial";
  outcomes: HandoffOutcome[];
}

export interface HandoffRunnerDeps extends HeadlessExecDeps {
  tickets: TicketsRepo;
  handoffs: HandoffsRepo;
  settings: SettingsRepo;
  ingest: (input: IngestInput) => IngestResult;
  /** 不 fork session 时后台 claude 在哪里跑（见 TicketService.headlessDirs）。 */
  dirs: (t: Ticket) => HeadlessDirs;
  /** session 的 transcript 修改时间；没有 transcript 时为 null。 */
  transcriptMtime: (sessionId: string) => number | null;
}

type Exec = { ok: true; value: unknown; rawText: string } | { ok: false; outcome: HandoffOutcome };

const failed = (ticketKey: string, reason: string, message: string): HandoffOutcome => ({ ticketKey, status: "failed", reason, message });

export class HandoffRunner {
  private readonly inflight = new Map<string, Promise<HandoffOutcome>>();

  constructor(private readonly d: HandoffRunnerDeps) {}

  /** 有新活动的 ticket：关联 session 的 transcript 修改时间晚于上一次读过 session 的 handoff。 */
  candidates(): string[] {
    return this.d.tickets
      .list()
      .filter((t) => {
        const latest = Math.max(0, ...this.d.sessions.listByTicket(t.key).map((s) => this.d.transcriptMtime(s.id) ?? 0));
        return latest > (this.d.handoffs.lastCapturedAt(t.key) ?? 0);
      })
      .map((t) => t.key);
  }

  runNightly(): Promise<BatchResult> {
    return this.batch(this.candidates(), (key) => this.full(key, "nightly"));
  }

  runManual(ticketKey: string): Promise<HandoffOutcome> {
    return this.once(ticketKey, () => this.full(ticketKey, "manual"));
  }

  private async batch(keys: string[], fn: (key: string) => Promise<HandoffOutcome>): Promise<BatchResult> {
    let rateLimited = false;
    const outcomes = await runPool(keys, HANDOFF_CONCURRENCY, async (key): Promise<HandoffOutcome> => {
      // 公司额度用完或被限流：剩下的不再发起（不重试轰炸），留给早间补跑。
      if (this.d.signal?.aborted) return failed(key, "aborted", M().cancelled);
      if (rateLimited) return { ticketKey: key, status: "skipped", reason: "rate_limited" };
      const o = await this.once(key, () => fn(key));
      if (o.status === "skipped" && o.reason === "rate_limited") rateLimited = true;
      return o;
    });
    const partial = outcomes.some((o) => o.status === "failed" || (o.status === "skipped" && o.reason === "rate_limited"));
    return { status: partial ? "partial" : "ok", outcomes };
  }

  /** 同一个 ticket 同时只跑一个：手动按钮和晚间批量撞在一起时共用结果。 */
  private once(key: string, fn: () => Promise<HandoffOutcome>): Promise<HandoffOutcome> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = fn()
      .catch((e: unknown) => failed(key, "internal", e instanceof Error ? e.message : String(e)))
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** 要 fork 的 session：最近活动的、没被替换、有 transcript 的那个。 */
  private resumeTarget(key: string): Session | null {
    return this.d.sessions.listByTicket(key).find((s) => !s.replacedBy && !s.dismissed && this.d.transcriptMtime(s.id) !== null) ?? null;
  }

  private context(t: Ticket): PromptContext {
    return {
      ticket: t,
      status: effectiveStatus(t),
      previous: this.d.handoffs.latestValid(t.key)?.payload ?? null,
    };
  }

  private async full(key: string, trigger: "nightly" | "manual"): Promise<HandoffOutcome> {
    const t = this.d.tickets.get(key);
    if (!t) return failed(key, "no_ticket", M().ticketNotFound(key));
    const session = this.resumeTarget(key);
    // 晚间批量只为有对话记录的 ticket 生成；手动触发时没有 session 也照样跑（只能看 git、PR 和 tracker）。
    if (!session && trigger === "nightly") return { ticketKey: key, status: "skipped", reason: "no_session" };
    const dirs = this.d.dirs(t);
    const cwd = session?.cwd || dirs.cwd;
    const prompt = buildPrompt(this.d.settings.get("handoffPrompt"), this.context(t));
    const addDirs = dirs.repoDirs.filter((d) => d !== cwd);
    const args = headlessArgs({ schema: HANDOFF_JSON_SCHEMA, resumeSessionId: session?.id, allowedTools: READ_ONLY_TOOLS, addDirs });
    // fork 换模型会让 prompt 缓存整个失效：沿用被 fork 的 session 自己的模型（路由不给 session 任务换模型）。
    const sessionModel = session ? storedModel(session) : null;

    let attempt = await this.exec(key, args, prompt, cwd, session?.id, sessionModel);
    if (!attempt.ok) return attempt.outcome;
    let checked = validate(HandoffSchema, upgradeLegacyHandoff(attempt.value));
    if (!checked.ok) {
      this.d.log?.(`handoff ${key}: output failed validation, retrying once: ${checked.errors}`);
      attempt = await this.exec(key, args, retryPrompt(prompt, checked.errors), cwd, session?.id, sessionModel);
      if (!attempt.ok) return attempt.outcome;
      checked = validate(HandoffSchema, upgradeLegacyHandoff(attempt.value));
    }
    const r = this.d.ingest({ ticketKey: key, sessionId: session?.id ?? null, trigger, payload: checked.ok ? checked.value : null, rawText: attempt.rawText });
    if (!r.stored) return failed(key, r.reason, r.reason);
    return { ticketKey: key, status: "stored", handoffId: r.handoffId, degraded: r.degraded };
  }

  private async exec(key: string, args: string[], prompt: string, cwd: string, resumedId?: string, sessionModel?: string | null): Promise<Exec> {
    const r = await execHeadlessJson(this.d, { task: "handoff", label: `handoff ${key}`, args, prompt, cwd, resumedId, sessionModel, ticketKey: key });
    if (r.ok) return r;
    if (r.reason === "rate_limited") return { ok: false, outcome: { ticketKey: key, status: "skipped", reason: "rate_limited" } };
    return { ok: false, outcome: failed(key, r.reason, r.message) };
  }
}
