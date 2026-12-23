import { HandoffSchema, RefreshSchema, upgradeLegacyPr, type Handoff } from "../../shared/handoff";
import { effectiveStatus, type HandoffOutcome, type Session, type Ticket } from "../../shared/types";
import { storedModel } from "../claude/spawn";
import { headlessArgs, READ_ONLY_TOOLS } from "../claude/headless";
import type { FollowupsRepo } from "../db/followups-repo";
import type { HandoffsRepo } from "../db/handoffs-repo";
import type { SettingsRepo } from "../db/settings-repo";
import type { TicketsRepo } from "../db/tickets-repo";
import { trackerTools } from "../settings/settings-values";
import type { HeadlessDirs } from "../tickets/ticket-service";
import { runPool } from "../util/pool";
import type { IngestInput, IngestResult } from "./ingest";
import { buildPrompt, retryPrompt, type PromptContext } from "./prompt";
import { execHeadlessJson, type HeadlessExecDeps } from "./headless-exec";
import { emptyHandoff, HANDOFF_JSON_SCHEMA, REFRESH_JSON_SCHEMA, validate } from "./schema";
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
  followups: FollowupsRepo;
  settings: SettingsRepo;
  ingest: (input: IngestInput) => IngestResult;
  /** 不 fork session 时后台 claude 在哪里跑（见 TicketService.headlessDirs）。 */
  dirs: (t: Ticket) => HeadlessDirs;
  /** session 的 transcript 修改时间；没有 transcript 时为 null。 */
  transcriptMtime: (sessionId: string) => number | null;
  /** 设置 headlessProjectMcp 打开时调用：这个目录要额外挂的 --mcp-config 文件（计划 3 任务 5）。 */
  projectMcp?: (cwd: string) => string[];
  /** ticket 链接的 PR（早间刷新挑等决定的 ticket 用）。 */
  ticketPrs: { byTicket(key: string): { repoId: number | null; headBranch: string | null }[] };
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

  /**
   * 早间快速刷新：只查 in_review / merged_pending_followup / needs_decision 的 PR 和 tracker 状态。
   * 等决定的也查：关掉的 PR 在 GitHub 网页上重开了、另开了一个，早报才不会还说要你决定（BTL-270 审查）。
   * 但只查 ticket 主分支（ticket 仓库记的分支）上有 PR 的：刷新是一次模型调用，只看主分支；别的分支上的 PR
   * PR 轮询每半小时读一次（DECIDING_REREAD_MS），不再花一次模型调用（BTL-270 审查，省用量）。
   */
  refreshForBrief(): Promise<BatchResult> {
    const onMainBranch = (t: Ticket) => this.d.ticketPrs.byTicket(t.key).some((p) => t.repos.some((r) => r.id === p.repoId && r.branch === p.headBranch));
    const keys = this.d.tickets
      .list()
      .filter((t) => {
        const s = effectiveStatus(t);
        return s === "in_review" || s === "merged_pending_followup" || (s === "needs_decision" && onMainBranch(t));
      })
      .map((t) => t.key);
    return this.batch(keys, (key) => this.refresh(key));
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
      openFollowups: this.d.followups.listByTicket(t.key).filter((f) => f.status === "open" || f.status === "snoozed"),
      trackerTools: trackerTools(this.d.settings),
    };
  }

  private mcpConfigs(cwd: string): string[] {
    if (this.d.settings.get("headlessProjectMcp") !== "1" || !this.d.projectMcp) return [];
    try {
      return this.d.projectMcp(cwd);
    } catch (e) {
      this.d.log?.("project MCP config failed; running without it", e);
      return [];
    }
  }

  private allowedTools(): string[] {
    return [...READ_ONLY_TOOLS, ...trackerTools(this.d.settings)];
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
    // 开在工作区目录里的旧 session（以前的 ticket 总控，没有仓库）：项目级 MCP 按第一个仓库找。
    const mcpCwd = session && session.repoId === null && session.cwd && !dirs.repoDirs.includes(session.cwd) ? dirs.cwd : cwd;
    const addDirs = dirs.repoDirs.filter((d) => d !== cwd);
    const args = headlessArgs({
      schema: HANDOFF_JSON_SCHEMA, resumeSessionId: session?.id, allowedTools: this.allowedTools(), mcpConfigs: this.mcpConfigs(mcpCwd), addDirs,
    });
    // fork 换模型会让 prompt 缓存整个失效：沿用被 fork 的 session 自己的模型（路由不给 session 任务换模型）。
    const sessionModel = session ? storedModel(session, this.d.routing?.registered) : null;

    let attempt = await this.exec(key, "handoff", args, prompt, cwd, session?.id, sessionModel);
    if (!attempt.ok) return attempt.outcome;
    let checked = validate(HandoffSchema, upgradeLegacyPr(attempt.value));
    if (!checked.ok) {
      this.d.log?.(`handoff ${key}: output failed validation, retrying once: ${checked.errors}`);
      attempt = await this.exec(key, "handoff", args, retryPrompt(prompt, checked.errors), cwd, session?.id, sessionModel);
      if (!attempt.ok) return attempt.outcome;
      checked = validate(HandoffSchema, upgradeLegacyPr(attempt.value));
    }
    const r = this.d.ingest({ ticketKey: key, sessionId: session?.id ?? null, trigger, payload: checked.ok ? checked.value : null, rawText: attempt.rawText });
    if (!r.stored) return failed(key, r.reason, r.reason);
    return { ticketKey: key, status: "stored", handoffId: r.handoffId, degraded: r.degraded };
  }

  private async refresh(key: string): Promise<HandoffOutcome> {
    const t = this.d.tickets.get(key);
    if (!t) return failed(key, "no_ticket", M().ticketNotFound(key));
    const ctx = this.context(t);
    const prompt = buildPrompt(this.d.settings.get("refreshPrompt"), ctx);
    const { cwd, addDirs } = this.d.dirs(t);
    const args = headlessArgs({ schema: REFRESH_JSON_SCHEMA, allowedTools: this.allowedTools(), mcpConfigs: this.mcpConfigs(cwd), addDirs });
    const attempt = await this.exec(key, "handoff_refresh", args, prompt, cwd);
    if (!attempt.ok) return attempt.outcome;
    const checked = validate(RefreshSchema, upgradeLegacyPr(attempt.value));
    // 刷新结果不完整就保留旧数据：不写入、不重试。
    if (!checked.ok) return failed(key, "invalid_output", checked.errors);
    // 存成一条完整的 handoff，简报永远只看“最新一条完整 handoff”。done_today 清空，免得“上个工作日”重复计算。
    const base: Handoff = ctx.previous ?? emptyHandoff(key);
    const payload: Handoff = {
      ...base, ticket: key, status: checked.value.status, prs: checked.value.prs, jira: checked.value.jira,
      done_today: [], followups: [], decisions: [], learnings: [],
    };
    const r = this.d.ingest({ ticketKey: key, sessionId: null, trigger: "refresh", payload, rawText: attempt.rawText });
    if (!r.stored) return failed(key, r.reason, r.reason);
    return { ticketKey: key, status: "stored", handoffId: r.handoffId, degraded: r.degraded };
  }

  private async exec(key: string, task: "handoff" | "handoff_refresh", args: string[], prompt: string, cwd: string, resumedId?: string, sessionModel?: string | null): Promise<Exec> {
    const r = await execHeadlessJson(this.d, { task, label: `handoff ${key}`, args, prompt, cwd, resumedId, sessionModel, ticketKey: key });
    if (r.ok) return r;
    if (r.reason === "rate_limited") return { ok: false, outcome: { ticketKey: key, status: "skipped", reason: "rate_limited" } };
    return { ok: false, outcome: failed(key, r.reason, r.message) };
  }
}
