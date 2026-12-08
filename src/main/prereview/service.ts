// 预审的入口（设计 §3.1、§4.1、§4.5）：session 交证据、Shipherd 看到 PR 的新提交、手动重跑；结果送回 session。
import type { Mailbox } from "../mailbox/mailbox";
import { inAnswerScope, isDeliverable, type PreReviewRepo, type PreReviewRow } from "../db/prereview-repo";
import type { PreReviewAt } from "../../shared/control";
import type { TicketPr } from "../db/ticket-prs-repo";
import type { RepoProfile } from "../../shared/baselines";
import type { ResolvedPrPolicy } from "../../shared/pr-policy";
import { sanitizeTask } from "../../shared/control";
import { PRE_REVIEW_REF } from "../../shared/mailbox";
import {
  parseShouldAnswers, parseSubmitEvidence, SHOULD_ANSWER_LIMITS, shouldItems, shouldLabel, unansweredShould, type EvidenceGap, type ShouldAnswerParseError, type PreReviewPauseReason, type PreReviewQueueActResult, type PreReviewView, type ReviewTarget } from "../../shared/prereview";
import type { GitRun } from "./diff";
import { deliveryText } from "./delivery";
import { evidenceStatus, requiredEvidence } from "./evidence";
import type { Lang } from "./model";
import type { PreReviewPayload } from "./runner";

/** 送不到的预审结果最多重试这么久（设计 §4.5）。 */
export const PRE_REVIEW_DELIVERY_MS = 24 * 3600_000;

export interface SessionPlace {
  cwd: string;
  ticketKey: string | null;
  slug: string | null;
}

export interface PreReviewServiceDeps {
  repo: PreReviewRepo;
  queue: {
    enqueue(kind: "pre_review", payload: PreReviewPayload, o: { ticketKey?: string | null; dedupeKey?: string | null }): number;
    cancel(id: number): boolean;
    /** 排队的任务提到最前（BTL-271 队列页）；within 给了时只提到这些 ticket 的最前。 */
    moveToFront?(id: number, within?: (ticketKey: string | null) => boolean): boolean;
  };
  /** 这一次预审现在排第几、为什么停着（PreReviewStatusService.placeOf）；submit_evidence 的回复里说。 */
  placeOf?(preReviewId: number): QueuePlace | null;
  /**
   * 预审和复盘的内部开关（shared/review-lessons-flag.ts，BTL-308）。false 时不管设置、档位、流程，哪个入口都不排预审
   * （交证据、PR 新提交、手动重跑、按 ticket 重跑）；已有的记录照留。
   */
  allowed: boolean;
  /** preReviewEnabled；给了 ticket 时它所在 epic 自己选的自动化档位优先（BTL-247）。 */
  enabled(ticketKey?: string | null): boolean;
  /** session 在哪（worktree、ticket、仓库 slug）；不认识的 session 为 null。 */
  place(sessionId: string): SessionPlace | null;
  /** 这个 session 的整条链（/clear、compact 前后的 id，BTL-296）：预审行记的是交证据时的 id，之后换了 id 也要认。 */
  sessionChain(sessionId: string): string[];
  /** session 所属的 ticket（不碰 git）；没有是 null。 */
  sessionTicket(sessionId: string): string | null;
  git: GitRun;
  /** 这个 PR 该送给哪个 session（和 CI 递送同一套挑法）；没有为 null。 */
  recipient(pr: TicketPr): string | null;
  /** 这个 PR 在本地哪个目录（session 的 worktree 或 ticket 仓库）；没有为 null。 */
  cwdOf(pr: TicketPr, sessionId: string | null): string | null;
  /** Shipherd 开的 session 做的 PR（不是用户自己手开的）。 */
  isShipherdPr(pr: TicketPr): boolean;
  /** 这份代码（仓库 + 分支）已经开着的 PR；交证据时据此补上 pr_id 和 base，没有为 null。 */
  openPrFor(ticketKey: string | null, target: ReviewTarget): TicketPr | null;
  profile(slug: string): RepoProfile | null;
  policy(slug: string): ResolvedPrPolicy;
  /** 信箱（BTL-245）：结果排进 session 的信箱，送到后在 on("prereview") 里记 deliveredAt。 */
  mailbox: Pick<Mailbox, "send" | "on" | "queuedByRef" | "withdraw" | "queuedRefs">;
  lang(): Lang;
  changed(): void;
  /** 建议项答复变了（BTL-296）：PR 的就绪度按没答复的算，要重新评估。 */
  answered?(row: PreReviewRow, pr: TicketPr | null): void;
  now(): number;
  log(msg: string, err?: unknown): void;
}

/** 排在预审队列的哪儿。 */
export interface QueuePlace {
  position: number | null;
  /** 前面还有几个在排队。 */
  ahead: number;
  /** 现在在跑几个。 */
  running: number;
  reason: PreReviewPauseReason | null;
  waiting: "concurrency" | "worktree" | null;
}

export type SubmitResult = { ok: true; preReviewId: number; message: string } | { ok: false; message: string };

const MSG = {
  en: {
    off: "Pre-review is off in Shipherd, so the evidence was not recorded. Carry on.",
    bad: "No usable evidence: give at least one check (name, category, command, result, output), acceptance item or notRun entry.",
    unknown: "Shipherd does not know this session's worktree.",
    noGit: "Could not read HEAD and branch in the worktree.",
    dirty: "The worktree has uncommitted changes. Commit first: evidence has to match a specific commit.",
    queued: (sha: string, place: string) => `Evidence received for ${sha}. ${place}The result will be sent here. Until then, do not change the worktree, and don't mark the PR ready or request a review (Copilot). End this turn now.`,
    place: (p: QueuePlace | null): string => {
      if (!p || p.position === null) return "Shipherd is pre-reviewing it. ";
      const at = p.position === 1 ? "It is next in the pre-review queue" : `It is number ${p.position} in the pre-review queue (${p.ahead} ahead)`;
      const why = p.reason ? `; pre-review is paused right now (${REASON.en[p.reason]}) and starts once that clears` : p.waiting === "worktree" ? "; it waits for the pre-review already running in this worktree" : p.running > 0 ? `; ${p.running} running` : "";
      return `${at}${why}. `;
    },
    cancelled: (sha: string) => `The pre-review of ${sha} was cancelled in Shipherd. No result is coming; carry on with your flow.`,
    respondBad: {
      empty: "Give answers: a list of { item (S1, S2…), status (fixed or declined), reason }.",
      bad_item: "item must be a should-fix number like S1 or 1.",
      bad_status: "status must be fixed or declined.",
      need_reason: "A declined item needs the reason you are not changing it.",
      too_long: `A reason is over ${SHOULD_ANSWER_LIMITS.reason} characters. Shorten it; nothing was recorded.`,
      too_many: `At most ${SHOULD_ANSWER_LIMITS.answers} answers in one call.`,
    } satisfies Record<ShouldAnswerParseError, string>,
    respondNone: "This session has no pre-review yet.",
    respondNoSha: (sha: string) => `This session has no pre-review of commit ${sha}.`,
    respondNoId: (id: number) => `Pre-review #${id} doesn't exist, or isn't this session's or its ticket's.`,
    respondPending: "The pre-review is still queued or running. Wait for the result, then answer.",
    respondNothing: "The latest pre-review has no should-fix items to answer.",
    respondUnknown: (items: string[], n: number) => `${items.join(", ")} not found: the latest pre-review has S1–S${n}. Nothing was recorded.`,
    respondDone: (sha: string, n: number, left: string[]) =>
      `Recorded ${n} answer(s) for the pre-review of ${sha}. ${left.length ? `Still to answer: ${left.join(", ")}.` : "All should-fix items are answered; you can open the PR."}`,
  },
  zh: {
    off: "Shipherd 没开预审，证据没有记录。继续就行。",
    bad: "没有能用的证据：至少给一条检查（name、category、command、result、output）、一条验收或一条 notRun。",
    unknown: "Shipherd 不认识这个 session 的 worktree。",
    noGit: "读不到 worktree 里的 HEAD 和分支。",
    dirty: "worktree 里有没提交的改动。先提交：证据要对应一个确定的提交。",
    queued: (sha: string, place: string) => `已收到 ${sha} 的证据。${place}结果会送进来。在那之前不要改 worktree，也先别标 ready、请 review（Copilot）。现在结束这一轮。`,
    place: (p: QueuePlace | null): string => {
      if (!p || p.position === null) return "Shipherd 正在预审。";
      const at = p.position === 1 ? "排在预审队列第 1 个" : `排在预审队列第 ${p.position} 个（前面还有 ${p.ahead} 个）`;
      const why = p.reason ? `；预审现在停着（${REASON.zh[p.reason]}），恢复后才开始` : p.waiting === "worktree" ? "；这个 worktree 里已经有一次预审在跑，等它跑完" : p.running > 0 ? `；现在有 ${p.running} 个在跑` : "";
      return `${at}${why}。`;
    },
    cancelled: (sha: string) => `${sha} 的预审在 Shipherd 里被取消了，不会有结果送来。按流程继续就行。`,
    respondBad: {
      empty: "要给 answers：每条是 { item（S1、S2……）, status（fixed 或 declined）, reason }。",
      bad_item: "item 要写建议项的编号，比如 S1 或 1。",
      bad_status: "status 只能是 fixed 或 declined。",
      need_reason: "declined 要写不改的理由。",
      too_long: `有条理由超过 ${SHOULD_ANSWER_LIMITS.reason} 字。写短一点再答；这次什么都没记。`,
      too_many: `一次最多答 ${SHOULD_ANSWER_LIMITS.answers} 条。`,
    } satisfies Record<ShouldAnswerParseError, string>,
    respondNone: "这个 session 还没有预审。",
    respondNoSha: (sha: string) => `这个 session 没有提交 ${sha} 的预审。`,
    respondNoId: (id: number) => `没有 #${id} 这次预审，或者它不是这个 session、这个 ticket 的。`,
    respondPending: "预审还在排队或在跑。等结果出来再答复。",
    respondNothing: "最近一次预审没有建议改的项，不用答复。",
    respondUnknown: (items: string[], n: number) => `没有 ${items.join("、")}：最近一次预审的建议项是 S1–S${n}。这次什么都没记。`,
    respondDone: (sha: string, n: number, left: string[]) =>
      `记下了 ${sha} 预审的 ${n} 条答复。${left.length ? `还没答复：${left.join("、")}。` : "建议项都答复了，可以开 PR。"}`,
  },
};

/** 预审停着的原因，一句话（submit_evidence 的回复、总控工具）。 */
export const REASON: Record<"zh" | "en", Record<PreReviewPauseReason, string>> = {
  zh: { manual: "预审被手动暂停了", cost: "花费熔断了", quota: "额度紧张", user_active: "等你空闲", outside_hours: "不在允许的时段", memory: "内存不够" },
  en: { manual: "paused by hand", cost: "the cost breaker tripped", quota: "quota is tight", user_active: "waiting for you to be idle", outside_hours: "outside the allowed hours", memory: "memory is short" },
};

/** 读到 PR 就自动排预审：10 分钟内最多排这么多次（升级后第一次读到所有开着的 PR 时，不一下子全排）。 */
export const PR_TRIGGER_BURST = 3;

/** 栈被建议项卡住时告诉 session 的消息 ref（不是预审结果：不算送达，不走 on("prereview")）。 */
export const PRE_REVIEW_HELD_REF = "prereview-held:";
export const PR_TRIGGER_WINDOW_MS = 10 * 60_000;

export class PreReviewService {
  private prTriggered: number[] = [];

  constructor(private readonly d: PreReviewServiceDeps) {
    d.mailbox.on("prereview", (m) => {
      const id = Number(m.ref?.slice(PRE_REVIEW_REF.length));
      this.d.repo.update(id, { deliveredAt: m.deliveredAt ?? this.d.now() });
      this.d.log(`pre-review ${id}: sent the result to ${m.toSession} (${m.via})`);
      this.d.changed();
    });
  }

  private m() {
    return MSG[this.d.lang()];
  }

  /** 排一次预审：同一份代码还在排队的那次作废（被新的证据或新的触发取代）。 */
  private enqueue(row: Omit<PreReviewRow, "id">, dedupe: string): number {
    const old = this.d.repo.pendingFor(row.target);
    if (old && old.status === "queued") {
      if (old.jobId !== null) this.d.queue.cancel(old.jobId);
      this.d.repo.update(old.id, { status: "skipped", detail: "superseded", finishedAt: this.d.now() });
    }
    const id = this.d.repo.insert({ ticketKey: row.ticketKey, sessionId: row.sessionId, target: row.target, cwd: row.cwd, base: row.base, prId: row.prId, trigger: row.trigger, notes: row.notes, createdAt: row.createdAt });
    const jobId = this.d.queue.enqueue("pre_review", { preReviewId: id }, { ticketKey: row.ticketKey, dedupeKey: `${dedupe}:${id}` });
    this.d.repo.update(id, { jobId });
    this.d.changed();
    return id;
  }

  private blank(o: Pick<PreReviewRow, "ticketKey" | "sessionId" | "target" | "cwd" | "base" | "prId" | "trigger"> & { notes?: string | null }): Omit<PreReviewRow, "id"> {
    return {
      ...o, notes: o.notes ?? null, status: "queued", jobId: null, files: [], lessonIds: [], checks: null, violations: [], summary: null, verdict: null,
      detail: null, model: null, deliveredAt: null, deliverTries: 0, createdAt: this.d.now(), startedAt: null, finishedAt: null,
    };
  }

  /** session 交证据（MCP submit_evidence）。 */
  async submitEvidence(sessionId: string, raw: unknown): Promise<SubmitResult> {
    const m = this.m();
    const place = this.d.place(sessionId);
    if (!this.d.allowed || !this.d.enabled(place?.ticketKey)) return { ok: false, message: m.off };
    const args = parseSubmitEvidence(raw);
    if (!args) return { ok: false, message: m.bad };
    if (!place || !place.slug) return { ok: false, message: m.unknown };
    let head: string;
    let branch: string;
    try {
      head = (await this.d.git(place.cwd, ["rev-parse", "HEAD"])).trim();
      branch = (await this.d.git(place.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      if ((await this.d.git(place.cwd, ["status", "--porcelain", "--untracked-files=no"])).trim()) return { ok: false, message: m.dirty };
    } catch (e) {
      this.d.log(`submit_evidence ${sessionId}: git failed`, e);
      return { ok: false, message: m.noGit };
    }
    if (!/^[0-9a-f]{40,64}$/.test(head) || !branch || branch === "HEAD") return { ok: false, message: m.noGit };
    const target: ReviewTarget = { repoSlug: place.slug, branch, headSha: head };
    const pr = this.d.openPrFor(place.ticketKey, target);
    const prId = pr?.id ?? null;
    const id = this.enqueue(this.blank({ ticketKey: place.ticketKey, sessionId, target, cwd: place.cwd, base: pr?.baseBranch ?? null, prId, trigger: "evidence", notes: args.notes ?? null }), `session:${sessionId}:${head}`);
    const now = this.d.now();
    const base = { preReviewId: id, prId, ticketKey: place.ticketKey, sessionId, target, createdAt: now };
    for (const c of args.checks) this.d.repo.addEvidence({ ...base, kind: "check", category: c.category, name: c.name, command: c.command || null, claimed: c.result, summary: c.output });
    for (const a of args.acceptance) this.d.repo.addEvidence({ ...base, kind: "acceptance", category: null, name: a.criterion, command: null, claimed: null, summary: a.how });
    for (const u of args.ui ?? []) this.d.repo.addEvidence({ ...base, kind: "ui", category: null, name: u.path, command: null, claimed: null, summary: u.note ?? "" });
    for (const n of args.notRun ?? []) this.d.repo.addEvidence({ ...base, kind: "not_run", category: n.category ?? null, name: n.name, command: null, claimed: null, summary: n.reason });
    let at: QueuePlace | null = null;
    try {
      at = this.d.placeOf?.(id) ?? null;
    } catch (e) {
      this.d.log(`submit_evidence ${sessionId}: reading the queue place failed`, e);
    }
    return { ok: true, preReviewId: id, message: m.queued(head.slice(0, 7), m.place(at)) };
  }

  /**
   * 队列页、总控取消一次预审（排队的或在跑的）：行标成 skipped（cancelled），任务撤掉（在跑的中止）。
   * 交证据触发的会告诉那个 session 不用再等。
   */
  cancel(id: number): PreReviewQueueActResult {
    const row = this.d.repo.get(id);
    if (!row) return { ok: false, reason: "not_found" };
    if (row.status !== "queued" && row.status !== "running") return { ok: false, reason: "not_queued" };
    // 先改行再撤任务：在跑的被中止时，runner 看到行已经不是 running，不会把它放回 queued。
    this.d.repo.update(id, { status: "skipped", detail: "cancelled", startedAt: null, finishedAt: this.d.now() });
    if (row.jobId !== null) this.d.queue.cancel(row.jobId);
    this.d.log(`pre-review ${id}: cancelled (${row.status})`);
    if (row.sessionId && row.trigger === "evidence") {
      this.d.mailbox.send({ kind: "review", from: null, to: row.sessionId, featureId: null, body: sanitizeTask(this.m().cancelled(row.target.headSha.slice(0, 7))), ref: `${PRE_REVIEW_REF}${id}` });
    }
    this.d.changed();
    return { ok: true };
  }

  /**
   * 预审停用了（内部开关关着，BTL-308）：启动时把信箱里没送的预审消息撤回，排着、跑着的预审都撤掉，和手动取消走同一条路（行记成 skipped / cancelled 留作历史，
   * 任务撤出队列，等结果的 session 收到「不用等了」）。返回撤了几个。
   */
  withdrawAll(): number {
    // 信箱里还没送出的旧结果、栈卡住提醒先撤回（不再有人等它们）；下面取消时给等结果的 session 的「不用等了」再排进去。
    for (const prefix of [PRE_REVIEW_REF, PRE_REVIEW_HELD_REF]) {
      for (const ref of this.d.mailbox.queuedRefs(prefix.slice(0, -1))) this.d.mailbox.withdraw(ref);
    }
    let n = 0;
    // stale(before) 只取 created_at < before 的：不设时间界限，时钟往回拨过、刚排上的也都算进来。
    for (const row of this.d.repo.stale(Number.MAX_SAFE_INTEGER)) if (this.cancel(row.id).ok) n++;
    if (n > 0) this.d.log(`pre-review: withdrew ${n} queued or running pre-review(s): pre-review is switched off`);
    return n;
  }

  /** 队列页、总控把排队的一次预审提到最前；within 给了时只提到这些 ticket 的最前（epic 总控越不过别的 epic）。 */
  moveToFront(id: number, within?: (ticketKey: string | null) => boolean): PreReviewQueueActResult {
    const row = this.d.repo.get(id);
    if (!row) return { ok: false, reason: "not_found" };
    // 行可能还停在 running（任务已经放回队列）：能不能插队看任务（BackgroundQueue.moveToFront 只认排队的）。
    if ((row.status !== "queued" && row.status !== "running") || row.jobId === null) return { ok: false, reason: "not_queued" };
    if (!this.d.queue.moveToFront?.(row.jobId, within)) return { ok: false, reason: "not_queued" };
    this.d.log(`pre-review ${id}: moved to the front of the queue`);
    this.d.changed();
    return { ok: true };
  }

  /**
   * Shipherd 读到一个 PR（onPrRead / linkCreatedPr 之后）：把同一份代码的预审、证据、简报补上 pr_id；
   * 预审开着、PR 开着且不是草稿、是 Shipherd 的 PR、这个提交还没预审过 → 排一次（trigger = pr）。返回排了的预审 id。
   */
  onPrSeen(pr: TicketPr): number | null {
    if (!pr.headSha || !pr.headBranch) return null;
    const target: ReviewTarget = { repoSlug: pr.slug, branch: pr.headBranch, headSha: pr.headSha };
    if (this.d.repo.attachPr(pr.id, target) > 0) this.d.changed();
    if (!this.d.allowed || !this.d.enabled(pr.ticketKey) || pr.state !== "open" || pr.isDraft || !this.d.isShipherdPr(pr)) return null;
    if (this.d.repo.latestFor(target)) return null;
    // 超出的这次不记账：这个提交还没预审过，下一轮读到时再试，等于把积压的 PR 摊开排。
    const now = this.d.now();
    this.prTriggered = this.prTriggered.filter((t) => now - t < PR_TRIGGER_WINDOW_MS);
    if (this.prTriggered.length >= PR_TRIGGER_BURST) return null;
    this.prTriggered.push(now);
    const sessionId = this.d.recipient(pr);
    const cwd = this.d.cwdOf(pr, sessionId);
    return this.enqueue(this.blank({ ticketKey: pr.ticketKey, sessionId, target, cwd, base: pr.baseBranch, prId: pr.id, trigger: "pr" }), `pr:${pr.slug}:${pr.headBranch}:${pr.headSha}`);
  }

  /**
   * 页面、总控的「重新预审」：开关关着也能跑（用户亲手点的）。证据、session 沿用这个 ticket 对这份代码最近一次交的
   * （同一份代码挂在别的 ticket 上时不拿那边的：结果会送到别的 epic 的 session）。
   */
  manual(pr: TicketPr): number | null {
    if (!this.d.allowed || !pr.headSha || !pr.headBranch) return null;
    const target: ReviewTarget = { repoSlug: pr.slug, branch: pr.headBranch, headSha: pr.headSha };
    const prev = this.d.repo.latestForTicket(pr.ticketKey, target);
    const sessionId = prev?.sessionId ?? this.d.recipient(pr);
    const cwd = prev?.cwd ?? this.d.cwdOf(pr, sessionId);
    return this.again(prev, { ticketKey: pr.ticketKey, sessionId, target, cwd, base: pr.baseBranch, prId: pr.id }, `manual:${pr.id}`);
  }

  /**
   * 总控按 ticket 重新预审、还没有 PR 的代码（BTL-271）：对着某一次预审的同一份代码（仓库、分支、提交）再排一次，
   * session、worktree、base、证据都沿用。找不到这一次返回 null。
   */
  rerun(preReviewId: number): number | null {
    if (!this.d.allowed) return null;
    const prev = this.d.repo.get(preReviewId);
    if (!prev) return null;
    const latest = this.d.repo.latestForTicket(prev.ticketKey, prev.target) ?? prev;
    return this.again(latest, { ticketKey: prev.ticketKey, sessionId: latest.sessionId, target: prev.target, cwd: latest.cwd, base: latest.base, prId: latest.prId }, `manual:${prev.target.repoSlug}:${prev.target.branch}`);
  }

  /** 排一次手动预审，把上一次（同一份代码）的证据复制过来（核实结果重做）。 */
  private again(prev: PreReviewRow | null, o: Pick<PreReviewRow, "ticketKey" | "sessionId" | "target" | "cwd" | "base" | "prId">, dedupe: string): number {
    const id = this.enqueue(this.blank({ ...o, trigger: "manual", notes: prev?.notes ?? null }), dedupe);
    if (prev) {
      const now = this.d.now();
      for (const e of this.d.repo.evidenceOf(prev.id)) {
        this.d.repo.addEvidence({ preReviewId: id, prId: o.prId, ticketKey: o.ticketKey, sessionId: e.sessionId, target: o.target, kind: e.kind, category: e.category, name: e.name, command: e.command, claimed: e.claimed, summary: e.summary, createdAt: now });
      }
    }
    return id;
  }

  /** 预审对着的证据缺口（就绪、风险、递送、简报共用）。 */
  gaps(row: PreReviewRow): EvidenceGap[] {
    const evidence = this.d.repo.evidenceOf(row.id);
    const required = requiredEvidence(this.d.profile(row.target.repoSlug), row.files.map((f) => f.path), this.d.policy(row.target.repoSlug).evidence);
    return evidenceStatus(evidence, required);
  }

  view(row: PreReviewRow): PreReviewView {
    const evidence = this.d.repo.evidenceOf(row.id);
    return {
      id: row.id, ticketKey: row.ticketKey, sessionId: row.sessionId, target: row.target, base: row.base, prId: row.prId, trigger: row.trigger,
      status: row.status, verdict: row.verdict, summary: row.summary, detail: row.detail, files: row.files, lessonIds: row.lessonIds, checks: row.checks,
      violations: row.violations, evidence, missingEvidence: row.status === "done" || row.status === "failed" ? this.gaps(row) : [],
      shouldAnswers: this.d.repo.shouldAnswers(row.id),
      model: row.model, deliveredAt: row.deliveredAt, createdAt: row.createdAt, finishedAt: row.finishedAt,
    };
  }

  /**
   * pre_review_result、pre_review_respond 定哪一次预审（同一个函数，范围同 inAnswerScope：自己 session 链上的、或同一个 ticket 的）：
   * - id（闸门拦下时的提示里写着）：就是那一次，能唯一定位（同一个提交在两个分支上各预审过一次也分得开）；
   * - sha：这个提交的。答复时跑完的优先（闸门拿跑完的那次来拦），看结果时取最新的（闸门「结果没送到」看的那次）；
   * - 都没给：自己最近的一次。
   */
  private rowFor(sessionId: string, at: PreReviewAt | undefined, purpose: "result" | "respond"): PreReviewRow | null {
    const chain = this.d.sessionChain(sessionId);
    const ticket = this.d.sessionTicket(sessionId);
    if (at?.id !== undefined) {
      const row = this.d.repo.get(at.id);
      return row && inAnswerScope(row, chain, ticket) && (!at.sha || row.target.headSha.startsWith(at.sha)) ? row : null;
    }
    if (at?.sha) return this.d.repo.atSha(chain, ticket, at.sha, purpose === "respond");
    return this.d.repo.latestForSession(chain);
  }

  /** 这个 session 答得了这次预审的建议项吗（PreReviewGate：答不了的不叫它去答）。和 rowFor 同一个范围。 */
  canAnswer(sessionId: string, row: Pick<PreReviewRow, "sessionId" | "ticketKey">): boolean {
    return inAnswerScope(row, this.d.sessionChain(sessionId), this.d.sessionTicket(sessionId));
  }

  /**
   * shouldBlocks 下栈被没答复的建议项卡住（PreReviewGate 的 held）：告诉那次预审的 session。信箱里已经排着这条的不再排；
   * 每次预审只记一次日志、只发一次：说过的记在库里（held_notified_at），重启后也认。答复完（respondShould）、过了送达期限、
   * 被同一分支后来跑完的预审取代（闸门不再拿它拦）时撤回（flush、deliver，以及这里发新的之前），记号一起清掉。
   */
  heldBy(row: PreReviewRow, text: string): void {
    this.dropStaleHeld();
    if (this.d.repo.heldNotified(row.id) !== null) return;
    this.d.repo.setHeldNotified(row.id, this.d.now());
    this.d.log(`pre-review ${row.id}: a stack layer on ${row.target.branch} is held by unanswered should items`);
    const ref = `${PRE_REVIEW_HELD_REF}${row.id}`;
    if (!row.sessionId || this.d.mailbox.queuedByRef(ref)) return;
    this.d.mailbox.send({ kind: "review", from: null, to: row.sessionId, featureId: null, body: sanitizeTask(text), ref });
  }

  /**
   * MCP pre_review_result：这个 session（整条链）最近一次预审，sha 或 id 给了时是那一次。已经出结果、还在信箱里排着的，
   * 收件 session 自己取到了就算送到（BTL-296）：撤回排着的那条，门不再因为「结果没送到」拦它。
   * 同一个 ticket 的别的 session 也能看，但只是看：不替收件的 session 算送到。
   */
  latestForSession(sessionId: string, at?: PreReviewAt): PreReviewView | null {
    const row = this.rowFor(sessionId, at, "result");
    if (!row) return null;
    const mine = row.sessionId !== null && this.d.sessionChain(sessionId).includes(row.sessionId);
    if (mine && row.deliveredAt === null && isDeliverable(row)) {
      this.d.mailbox.withdraw(`${PRE_REVIEW_REF}${row.id}`);
      this.d.repo.update(row.id, { deliveredAt: this.d.now() });
      this.d.log(`pre-review ${row.id}: ${sessionId} fetched the result itself`);
      this.d.changed();
    }
    return this.view(this.d.repo.get(row.id) ?? row);
  }

  /**
   * MCP pre_review_respond（BTL-296）：session 答复最近一次预审的建议项（S1、S2……）。只认已经出结果的那次；
   * 编号对不上的整次拒掉，不记一半。
   */
  respondShould(sessionId: string, raw: unknown, at?: PreReviewAt): { ok: true; message: string } | { ok: false; message: string } {
    const m = this.m();
    const parsed = parseShouldAnswers(raw);
    if (!parsed.ok) return { ok: false, message: m.respondBad[parsed.why] };
    const row = this.rowFor(sessionId, at, "respond");
    if (!row) return { ok: false, message: at?.id !== undefined ? m.respondNoId(at.id) : at?.sha ? m.respondNoSha(at.sha) : m.respondNone };
    if (row.status === "queued" || row.status === "running") return { ok: false, message: m.respondPending };
    const items = shouldItems(row.violations);
    if (row.status !== "done" || items.length === 0) return { ok: false, message: m.respondNothing };
    const unknown = parsed.answers.filter((a) => !items.some((s) => s.item === a.item)).map((a) => shouldLabel(a.item));
    if (unknown.length) return { ok: false, message: m.respondUnknown(unknown, items.length) };
    this.d.repo.answerShould(row.id, parsed.answers, sessionId, this.d.now());
    this.d.changed();
    this.d.answered?.(row, this.d.openPrFor(row.ticketKey, row.target));
    const left = unansweredShould(row.violations, this.d.repo.shouldAnswers(row.id)).map((s) => shouldLabel(s.item));
    // 答完了：栈被卡住时发的那条（还排着的）撤回，免得 session 之后醒来读到过时的「栈卡住了」。
    if (left.length === 0) this.dropHeld(row.id);
    return { ok: true, message: m.respondDone(row.target.headSha.slice(0, 7), parsed.answers.length, left) };
  }

  /**
   * 排进 session 的信箱。只送 evidence 和 manual 触发的、还有 PR 触发但有 session 的。已经在排队的不再排。
   * 返回 queued，或者为什么不送。
   */
  deliver(given: PreReviewRow): Promise<"queued" | string> {
    // runner 每跑完一次都走这里：它取代掉的旧「栈卡住」提醒先撤（不管下面送不送），不等下一轮 flush。
    this.dropStaleHeld();
    // 重新读一遍：flush 手里的是一轮开始时的旧行，期间 runner 可能已经送过了。
    const row = this.d.repo.get(given.id) ?? given;
    if (row.deliveredAt !== null) return Promise.resolve("already");
    if (!row.sessionId) return Promise.resolve("no_session");
    if (!isDeliverable(row)) return Promise.resolve("not_done");
    if (row.finishedAt !== null && this.d.now() - row.finishedAt > PRE_REVIEW_DELIVERY_MS) return Promise.resolve("expired");
    const ref = `${PRE_REVIEW_REF}${row.id}`;
    if (this.d.mailbox.queuedByRef(ref)) return Promise.resolve("queued");
    const body = sanitizeTask(
      deliveryText({
        shortSha: row.target.headSha.slice(0, 7), verdict: row.verdict ?? "error", violations: row.violations,
        gaps: row.status === "done" ? this.gaps(row) : [], error: row.detail, lang: this.d.lang(),
      }),
    );
    this.d.mailbox.send({ kind: "review", from: null, to: row.sessionId, featureId: null, body, ref });
    return Promise.resolve("queued");
  }

  /** 撤回栈卡住的提醒，库里「说过了」的记号也清掉：之后再被这一次卡住会重新说。 */
  private dropHeld(id: number): void {
    this.d.mailbox.withdraw(`${PRE_REVIEW_HELD_REF}${id}`);
    this.d.repo.setHeldNotified(id, null);
  }

  /**
   * 信箱里排着的栈卡住提醒，已经过时的撤回：24 小时送达期限过了、行没了、建议项都答复了（别处答完、或者答复时没撤成的），
   * 或者被取代：同一分支、同一 ticket（没有 ticket 时同一 session 链）后来又跑完一次，闸门按 latestDoneOnBranch 现在依据的是那一次。
   */
  private dropStaleHeld(): void {
    for (const ref of this.d.mailbox.queuedRefs(PRE_REVIEW_HELD_REF.slice(0, -1))) {
      const id = Number(ref.slice(PRE_REVIEW_HELD_REF.length));
      const row = this.d.repo.get(id);
      if (!row || (row.finishedAt !== null && this.d.now() - row.finishedAt > PRE_REVIEW_DELIVERY_MS) || this.supersededOnBranch(row)
        || unansweredShould(row.violations, this.d.repo.shouldAnswers(row.id)).length === 0) this.dropHeld(id);
    }
  }

  private supersededOnBranch(row: PreReviewRow): boolean {
    const latest = this.d.repo.latestDoneOnBranch({
      repoSlug: row.target.repoSlug, branch: row.target.branch, ticketKey: row.ticketKey,
      sessionIds: row.sessionId ? this.d.sessionChain(row.sessionId) : [],
    });
    return latest !== null && latest.id > row.id;
  }

  /** roundDone、启动时：还没送到的再送一次（24 小时为止）。 */
  async flush(): Promise<void> {
    // 预审停用（BTL-308）：不再送任何结果（启动时 withdrawAll 已经把排着的撤了）。
    if (!this.d.allowed) return;
    // 排了 24 小时还没送到（目标一直关着）：撤回，打开时不再送过期的结论。
    for (const ref of this.d.mailbox.queuedRefs("prereview")) {
      const row = this.d.repo.get(Number(ref.slice(PRE_REVIEW_REF.length)));
      if (!row || (row.finishedAt !== null && this.d.now() - row.finishedAt > PRE_REVIEW_DELIVERY_MS)) this.d.mailbox.withdraw(ref);
    }
    this.dropStaleHeld();
    for (const row of this.d.repo.undelivered(this.d.now() - PRE_REVIEW_DELIVERY_MS)) {
      try {
        await this.deliver(row);
      } catch (e) {
        this.d.log(`pre-review ${row.id}: delivery failed`, e);
      }
    }
  }

  /**
   * 启动时：上次没跑完的。任务已经不在了的记失败；任务被队列放回排队、行还停在 running 的（退出时 runner 没来得及改），
   * 行也放回 queued、清掉开跑时间，徽标、插队和队列页才对得上。jobState 是任务现在的状态，没有任务为 null。
   */
  sweep(jobState: (jobId: number) => "queued" | "running" | null): void {
    let changed = false;
    for (const row of this.d.repo.stale(this.d.now())) {
      const state = row.jobId !== null ? jobState(row.jobId) : null;
      if (state === "running") continue;
      if (state === "queued") {
        if (row.status === "running") {
          this.d.repo.update(row.id, { status: "queued", startedAt: null });
          changed = true;
        }
        continue;
      }
      this.d.repo.update(row.id, { status: "failed", verdict: "error", detail: "interrupted", finishedAt: this.d.now() });
      changed = true;
    }
    if (changed) this.d.changed();
  }
}
