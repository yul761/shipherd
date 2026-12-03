import { withTransaction, type Db } from "./database";
import type {
  CheckSummary, DiffFile, EvidenceCategory, EvidenceItem, EvidenceKind, EvidenceVerified, PreReviewStatus, PreReviewTrigger,
  PreReviewVerdict, ReviewTarget, ShouldAnswer, ShouldAnswerInput, Violation,
} from "../../shared/prereview";

/** pre_reviews 的一行（工作流 G，设计 §2）。 */
export interface PreReviewRow {
  id: number;
  ticketKey: string | null;
  sessionId: string | null;
  target: ReviewTarget;
  cwd: string | null;
  base: string | null;
  prId: number | null;
  trigger: PreReviewTrigger;
  status: PreReviewStatus;
  jobId: number | null;
  files: DiffFile[];
  lessonIds: number[];
  checks: CheckSummary | null;
  violations: Violation[];
  summary: string | null;
  verdict: PreReviewVerdict | null;
  detail: string | null;
  model: string | null;
  /** 证据里的 notes（已知取舍、没做的事）。 */
  notes: string | null;
  deliveredAt: number | null;
  deliverTries: number;
  createdAt: number;
  /** 这一次真正开跑的时间（runner 标 running 那一刻）；在排队、放回队列时为 null。 */
  startedAt: number | null;
  finishedAt: number | null;
}

export interface NewPreReview {
  ticketKey: string | null;
  sessionId: string | null;
  target: ReviewTarget;
  cwd: string | null;
  base: string | null;
  prId: number | null;
  trigger: PreReviewTrigger;
  notes?: string | null;
  createdAt: number;
}

export type PreReviewPatch = Partial<{
  status: PreReviewStatus; jobId: number | null; base: string | null; prId: number | null; files: DiffFile[]; lessonIds: number[];
  checks: CheckSummary | null; violations: Violation[]; summary: string | null; verdict: PreReviewVerdict | null; detail: string | null;
  model: string | null; deliveredAt: number | null; deliverTries: number; startedAt: number | null; finishedAt: number | null;
}>;

export interface NewEvidence {
  preReviewId: number | null;
  prId: number | null;
  ticketKey: string | null;
  sessionId: string | null;
  target: ReviewTarget;
  kind: EvidenceKind;
  category: EvidenceCategory | null;
  name: string;
  command: string | null;
  claimed: "pass" | "fail" | null;
  summary: string;
  createdAt: number;
}

type Row = Record<string, unknown>;
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function json<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toReview(r: Row): PreReviewRow {
  const checks = json<CheckSummary | Record<string, never>>(r.checks, {});
  return {
    id: Number(r.id), ticketKey: s(r.ticket_key), sessionId: s(r.session_id),
    target: { repoSlug: String(r.repo_slug), branch: String(r.branch), headSha: String(r.head_sha) },
    cwd: s(r.cwd), base: s(r.base), prId: n(r.pr_id), trigger: r.trigger as PreReviewTrigger, status: r.status as PreReviewStatus,
    jobId: n(r.job_id), files: json<DiffFile[]>(r.files, []), lessonIds: json<number[]>(r.lessons, []),
    checks: "failing" in checks ? (checks as CheckSummary) : null, violations: json<Violation[]>(r.violations, []),
    summary: s(r.summary), verdict: (r.verdict as PreReviewVerdict | null) ?? null, detail: s(r.detail), model: s(r.model), notes: s(r.notes),
    deliveredAt: n(r.delivered_at), deliverTries: Number(r.deliver_tries ?? 0), createdAt: Number(r.created_at), startedAt: n(r.started_at), finishedAt: n(r.finished_at),
  };
}

function toEvidence(r: Row): EvidenceItem & { ticketKey: string | null; sessionId: string | null; target: ReviewTarget } {
  return {
    id: Number(r.id), preReviewId: n(r.pre_review_id), prId: n(r.pr_id), ticketKey: s(r.ticket_key), sessionId: s(r.session_id),
    target: { repoSlug: String(r.repo_slug), branch: String(r.branch), headSha: String(r.head_sha) },
    kind: r.kind as EvidenceKind, category: (r.category as EvidenceCategory | null) ?? null, name: String(r.name), command: s(r.command),
    claimed: (r.claimed as "pass" | "fail" | null) ?? null, summary: String(r.summary), verified: r.verified as EvidenceVerified,
    verifyDetail: s(r.verify_detail), rerunOutput: s(r.rerun_output), createdAt: Number(r.created_at), verifiedAt: n(r.verified_at),
  };
}

export type StoredEvidence = ReturnType<typeof toEvidence>;

const REVIEW_COLUMNS: Record<keyof PreReviewPatch, [string, (v: never) => unknown]> = {
  status: ["status", (v) => v], jobId: ["job_id", (v) => v], base: ["base", (v) => v], prId: ["pr_id", (v) => v],
  files: ["files", (v) => JSON.stringify(v)], lessonIds: ["lessons", (v) => JSON.stringify(v)],
  checks: ["checks", (v) => JSON.stringify(v ?? {})], violations: ["violations", (v) => JSON.stringify(v)],
  summary: ["summary", (v) => v], verdict: ["verdict", (v) => v], detail: ["detail", (v) => v], model: ["model", (v) => v],
  deliveredAt: ["delivered_at", (v) => v], deliverTries: ["deliver_tries", (v) => v], startedAt: ["started_at", (v) => v], finishedAt: ["finished_at", (v) => v],
};

/** 状态徽标要的列（不读 files、lessons 这些大的 JSON）。 */
const BRIEF_COLUMNS = `id, ticket_key, session_id, repo_slug, branch, head_sha, cwd, pr_id, "trigger", status, job_id, violations, checks, verdict, detail, created_at, started_at, finished_at`;

/** 徽标、队列、总控工具用的一行预审（不带 diff 文件、规矩、证据）。 */
export interface PreReviewBrief {
  id: number;
  ticketKey: string | null;
  sessionId: string | null;
  target: ReviewTarget;
  cwd: string | null;
  prId: number | null;
  trigger: PreReviewTrigger;
  status: PreReviewStatus;
  jobId: number | null;
  verdict: PreReviewVerdict | null;
  violations: Violation[];
  checks: CheckSummary | null;
  detail: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

function toBrief(r: Row): PreReviewBrief {
  const checks = json<CheckSummary | Record<string, never>>(r.checks, {});
  return {
    id: Number(r.id), ticketKey: s(r.ticket_key), sessionId: s(r.session_id),
    target: { repoSlug: String(r.repo_slug), branch: String(r.branch), headSha: String(r.head_sha) },
    cwd: s(r.cwd), prId: n(r.pr_id), trigger: r.trigger as PreReviewTrigger, status: r.status as PreReviewStatus, jobId: n(r.job_id),
    verdict: (r.verdict as PreReviewVerdict | null) ?? null, violations: json<Violation[]>(r.violations, []),
    checks: "failing" in checks ? (checks as CheckSummary) : null, detail: s(r.detail),
    createdAt: Number(r.created_at), startedAt: n(r.started_at), finishedAt: n(r.finished_at),
  };
}

/** 按什么分组取「最近一次」：ticket 按（ticket, 仓库, 分支）——多仓库的 ticket 每个仓库各算各的；session、PR 按自己。 */
export type PreReviewGroup = "ticket" | "session" | "pr";
const GROUP_SQL: Record<PreReviewGroup, { col: string; by: string }> = {
  ticket: { col: "ticket_key", by: "ticket_key, repo_slug, branch" },
  session: { col: "session_id", by: "session_id" },
  pr: { col: "pr_id", by: "pr_id" },
};

/** 预审和完成证据（工作流 G）。 */
/**
 * 出了要送给 session 的结果：跑完了，或者 session 交证据的那次失败了（要告诉它）。deliver、flush、门（BTL-296）同一个口径；
 * DELIVERABLE_SQL 是同一个条件的 SQL 写法。
 */
export const isDeliverable = (r: Pick<PreReviewRow, "status" | "trigger">): boolean => r.status === "done" || (r.status === "failed" && r.trigger === "evidence");
const DELIVERABLE_SQL = `(status = 'done' OR (status = 'failed' AND "trigger" = 'evidence'))`;

/**
 * 一个 session 能看、能答复哪些预审（BTL-296）：自己 session 链上的，或者同一个 ticket 的（比如总控交的证据）。
 * atSha 的 SQL、按编号取（PreReviewService.rowFor）、闸门判断「要开 PR 的这个 session 答得了吗」都用这一个口径。
 */
export const inAnswerScope = (row: Pick<PreReviewRow, "sessionId" | "ticketKey">, sessionIds: readonly string[], ticketKey: string | null): boolean =>
  (row.sessionId !== null && sessionIds.includes(row.sessionId)) || (ticketKey !== null && row.ticketKey === ticketKey);

export class PreReviewRepo {
  constructor(private readonly db: Db) {}

  insert(r: NewPreReview): number {
    const res = this.db
      .prepare(
        `INSERT INTO pre_reviews (ticket_key, session_id, repo_slug, cwd, branch, base, head_sha, pr_id, trigger, status, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      )
      .run(r.ticketKey, r.sessionId, r.target.repoSlug, r.cwd, r.target.branch, r.base, r.target.headSha, r.prId, r.trigger, r.notes ?? null, r.createdAt);
    return Number(res.lastInsertRowid);
  }

  get(id: number): PreReviewRow | null {
    const r = this.db.prepare(`SELECT * FROM pre_reviews WHERE id = ?`).get(id) as Row | undefined;
    return r ? toReview(r) : null;
  }

  update(id: number, p: PreReviewPatch): void {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(p)) {
      const col = REVIEW_COLUMNS[k as keyof PreReviewPatch];
      if (!col || v === undefined) continue;
      sets.push(`${col[0]} = ?`);
      args.push(col[1](v as never) as string | number | null);
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE pre_reviews SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
  }

  /** 这一份代码最近的一次预审（不论状态）。 */
  latestFor(t: ReviewTarget): PreReviewRow | null {
    const r = this.db
      .prepare(`SELECT * FROM pre_reviews WHERE repo_slug = ? AND branch = ? AND head_sha = ? ORDER BY id DESC LIMIT 1`)
      .get(t.repoSlug, t.branch, t.headSha) as Row | undefined;
    return r ? toReview(r) : null;
  }

  /**
   * 这个 ticket 在这个分支上最近一次跑完的预审（BTL-296）：当前提交的预审还没跑完时，开 PR 前沿用它没答复的建议项。
   * 按 ticket 收窄：以前用过同名分支的旧 ticket 的不算。没有 ticket 时只认 sessionIds（要开 PR 的那个 session 的链）交的：
   * 别的 session 以前在同名分支上留下的它答不了（inAnswerScope），不拿来拦它；sessionIds 为空（Shipherd 自己、认不出谁）就不回退。
   */
  latestDoneOnBranch(t: { repoSlug: string; branch: string; ticketKey: string | null; sessionIds: string[] }): PreReviewRow | null {
    if (t.ticketKey === null && t.sessionIds.length === 0) return null;
    const who = t.ticketKey !== null ? "ticket_key = ?" : `ticket_key IS NULL AND session_id IN (${t.sessionIds.map(() => "?").join(",")})`;
    const r = this.db
      .prepare(`SELECT * FROM pre_reviews WHERE repo_slug = ? AND branch = ? AND ${who} AND status = 'done' ORDER BY id DESC LIMIT 1`)
      .get(t.repoSlug, t.branch, ...(t.ticketKey !== null ? [t.ticketKey] : t.sessionIds)) as Row | undefined;
    return r ? toReview(r) : null;
  }

  /**
   * session 按提交（sha 前缀）找它能看、能答复的预审（BTL-296），范围同 inAnswerScope。
   * finishedFirst（答复用）：跑完的优先，同一个提交重交了一次、还在排队或失败了，答的还是闸门拿来拦的那次跑完的；
   * 看结果时按最新的（和闸门「结果没送到」看的同一次）。
   */
  atSha(sessionIds: string[], ticketKey: string | null, sha: string, finishedFirst: boolean): PreReviewRow | null {
    const marks = sessionIds.map(() => "?").join(",");
    const who = [...(sessionIds.length ? [`session_id IN (${marks})`] : []), ...(ticketKey !== null ? ["ticket_key = ?"] : [])];
    if (who.length === 0) return null;
    const r = this.db
      .prepare(`SELECT * FROM pre_reviews WHERE (${who.join(" OR ")}) AND head_sha LIKE ? ORDER BY ${finishedFirst ? "(status = 'done') DESC, " : ""}id DESC LIMIT 1`)
      .get(...sessionIds, ...(ticketKey !== null ? [ticketKey] : []), `${sha}%`) as Row | undefined;
    return r ? toReview(r) : null;
  }

  /** 这个 ticket 对这份代码最近的一次预审（ticketKey 为 null 时找没有 ticket 的）。重跑沿用 session、证据时用：别的 ticket 的不算。 */
  latestForTicket(ticketKey: string | null, t: ReviewTarget): PreReviewRow | null {
    const r = this.db
      .prepare(`SELECT * FROM pre_reviews WHERE ticket_key IS ? AND repo_slug = ? AND branch = ? AND head_sha = ? ORDER BY id DESC LIMIT 1`)
      .get(ticketKey, t.repoSlug, t.branch, t.headSha) as Row | undefined;
    return r ? toReview(r) : null;
  }

  /** 这个分支最近的一次预审（任何提交）。 */
  latestForBranch(repoSlug: string, branch: string): PreReviewRow | null {
    const r = this.db
      .prepare(`SELECT * FROM pre_reviews WHERE repo_slug = ? AND branch = ? ORDER BY id DESC LIMIT 1`)
      .get(repoSlug, branch) as Row | undefined;
    return r ? toReview(r) : null;
  }

  latestForPr(prId: number): PreReviewRow | null {
    const r = this.db.prepare(`SELECT * FROM pre_reviews WHERE pr_id = ? ORDER BY id DESC LIMIT 1`).get(prId) as Row | undefined;
    return r ? toReview(r) : null;
  }

  /** 这个 ticket 还没有 PR 的分支（栈的上层）：每个（仓库, 分支）最近的一次预审，最多 20 个。 */
  latestWithoutPr(ticketKey: string): PreReviewRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM pre_reviews p WHERE ticket_key = ? AND pr_id IS NULL
             AND id = (SELECT MAX(id) FROM pre_reviews x WHERE x.repo_slug = p.repo_slug AND x.branch = p.branch)
           ORDER BY id DESC LIMIT 20`,
        )
        .all(ticketKey) as Row[]
    ).map(toReview);
  }

  /**
   * 每组最近一次没被作废（skipped：被新的取代、被取消）的预审、每组最近一次做完的（done / failed）、所有还在排队和在跑的。
   * keys 是 ticket key、session id 或 PR id；一次查完一整张列表。
   */
  latestBy(group: PreReviewGroup, keys: readonly (string | number)[]): { latest: PreReviewBrief[]; finished: PreReviewBrief[]; active: PreReviewBrief[] } {
    if (keys.length === 0) return { latest: [], finished: [], active: [] };
    const g = GROUP_SQL[group];
    const arg = JSON.stringify([...new Set(keys)]);
    const pick = (where: string) =>
      (
        this.db
          .prepare(
            `SELECT ${BRIEF_COLUMNS} FROM pre_reviews WHERE id IN (
               SELECT MAX(id) FROM pre_reviews WHERE ${g.col} IN (SELECT value FROM json_each(?)) AND ${where} GROUP BY ${g.by})
             ORDER BY id DESC`,
          )
          .all(arg) as Row[]
      ).map(toBrief);
    // 还在排队、在跑的全都要（同一个分支上一个在跑、新的一个在排队：两个都得看得见）。
    const active = (
      this.db
        .prepare(`SELECT ${BRIEF_COLUMNS} FROM pre_reviews WHERE ${g.col} IN (SELECT value FROM json_each(?)) AND status IN ('queued','running') ORDER BY id DESC LIMIT 500`)
        .all(arg) as Row[]
    ).map(toBrief);
    return { latest: pick(`status != 'skipped'`), finished: pick(`status IN ('done','failed')`), active };
  }

  /** 这些 id 的（队列视图用）。 */
  briefs(ids: readonly number[]): PreReviewBrief[] {
    if (ids.length === 0) return [];
    return (this.db.prepare(`SELECT ${BRIEF_COLUMNS} FROM pre_reviews WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...new Set(ids)])) as Row[]).map(toBrief);
  }

  /** 一个 ticket 或一个 PR 的预审历史，新的在前（总控的 pre_review_status）。被作废的也在里面。 */
  history(by: { ticketKey: string } | { prId: number }, limit = 20): PreReviewBrief[] {
    const [col, v] = "prId" in by ? ["pr_id", by.prId] : ["ticket_key", by.ticketKey];
    return (this.db.prepare(`SELECT ${BRIEF_COLUMNS} FROM pre_reviews WHERE ${col} = ? ORDER BY id DESC LIMIT ?`).all(v, limit) as Row[]).map(toBrief);
  }

  /**
   * 这些 session id（一个 session 的整条 /clear、compact 链）最近一次预审；sha 给了时只看这个提交（前缀，已按十六进制验过，没有 LIKE 的通配符）的（BTL-296）。
   */
  latestForSession(sessionIds: string[]): PreReviewRow | null {
    if (sessionIds.length === 0) return null;
    const marks = sessionIds.map(() => "?").join(",");
    const r = this.db
      .prepare(`SELECT * FROM pre_reviews WHERE session_id IN (${marks}) ORDER BY id DESC LIMIT 1`)
      .get(...sessionIds) as Row | undefined;
    return r ? toReview(r) : null;
  }

  /** 还在排队或在跑的（同一份代码不重复排）。 */
  pendingFor(t: ReviewTarget): PreReviewRow | null {
    const r = this.db
      .prepare(
        `SELECT * FROM pre_reviews WHERE repo_slug = ? AND branch = ? AND head_sha = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1`,
      )
      .get(t.repoSlug, t.branch, t.headSha) as Row | undefined;
    return r ? toReview(r) : null;
  }

  /** 做完了、还没送到 session 的（roundDone 时重试）。since 之前的不再重试。 */
  undelivered(since: number): PreReviewRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM pre_reviews WHERE ${DELIVERABLE_SQL} AND delivered_at IS NULL AND session_id IS NOT NULL AND finished_at >= ? ORDER BY id`,
        )
        .all(since) as Row[]
    ).map(toReview);
  }

  /** 状态还是 running / queued、但任务早已不在的（启动时收尾）。 */
  stale(before: number): PreReviewRow[] {
    return (this.db.prepare(`SELECT * FROM pre_reviews WHERE status IN ('queued','running') AND created_at < ? ORDER BY id`).all(before) as Row[]).map(toReview);
  }

  /** PR 出现后，把同一份代码（分支 + 提交）的预审、证据、简报补上 pr_id。返回补了几行预审。 */
  attachPr(prId: number, t: ReviewTarget): number {
    const args = [prId, t.repoSlug, t.branch, t.headSha] as const;
    const res = this.db.prepare(`UPDATE pre_reviews SET pr_id = ? WHERE pr_id IS NULL AND repo_slug = ? AND branch = ? AND head_sha = ?`).run(...args);
    this.db.prepare(`UPDATE pr_evidence SET pr_id = ? WHERE pr_id IS NULL AND repo_slug = ? AND branch = ? AND head_sha = ?`).run(...args);
    this.db.prepare(`UPDATE pr_briefs SET pr_id = ? WHERE pr_id IS NULL AND repo_slug = ? AND branch = ? AND head_sha = ?`).run(...args);
    return Number(res.changes);
  }

  // ---------------------------------------------------------------- 证据

  addEvidence(e: NewEvidence): number {
    const res = this.db
      .prepare(
        `INSERT INTO pr_evidence (pre_review_id, pr_id, ticket_key, session_id, repo_slug, branch, head_sha, kind, category, name, command, claimed, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.preReviewId, e.prId, e.ticketKey, e.sessionId, e.target.repoSlug, e.target.branch, e.target.headSha, e.kind, e.category, e.name,
        e.command, e.claimed, e.summary, e.createdAt,
      );
    return Number(res.lastInsertRowid);
  }

  evidenceOf(preReviewId: number): StoredEvidence[] {
    return (this.db.prepare(`SELECT * FROM pr_evidence WHERE pre_review_id = ? ORDER BY id`).all(preReviewId) as Row[]).map(toEvidence);
  }

  /** 这一份代码最近一次提交的证据（同一提交提交多次时只取最近那次预审挂的）。 */
  evidenceFor(t: ReviewTarget): StoredEvidence[] {
    const last = this.db
      .prepare(
        `SELECT pre_review_id FROM pr_evidence WHERE repo_slug = ? AND branch = ? AND head_sha = ? AND pre_review_id IS NOT NULL ORDER BY id DESC LIMIT 1`,
      )
      .get(t.repoSlug, t.branch, t.headSha) as { pre_review_id: number } | undefined;
    return last ? this.evidenceOf(last.pre_review_id) : [];
  }

  /**
   * 这个仓库有没有门要看的预审（BTL-296）：还在排队、在跑，或者出了结果、有 session 要收、since 之后结束却还没送到。
   * 门先用它挡掉绝大多数 `gh pr ready`，不用每次都调 gh。
   */
  hasOpenFor(repoSlug: string, since: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM pre_reviews WHERE repo_slug = ? AND (status IN ('queued','running')
             OR (delivered_at IS NULL AND session_id IS NOT NULL AND ${DELIVERABLE_SQL} AND finished_at >= ?)) LIMIT 1`,
        )
        .get(repoSlug, since) !== undefined
    );
  }

  /** 有没有任何一次预审（BTL-296）：从没用过预审的，开 PR 时闸门不用找目录、读分支。 */
  hasAny(): boolean {
    return this.db.prepare(`SELECT 1 FROM pre_reviews LIMIT 1`).get() !== undefined;
  }

  /** 开 PR 时因为建议项没答复拦过一次的时间（BTL-296）；没拦过为 null。 */
  shouldGateShown(id: number): number | null {
    const r = this.db.prepare(`SELECT should_gate_shown_at AS at FROM pre_reviews WHERE id = ?`).get(id) as { at: number | null } | undefined;
    return r?.at ?? null;
  }

  markShouldGateShown(id: number, at: number): void {
    this.db.prepare(`UPDATE pre_reviews SET should_gate_shown_at = ? WHERE id = ?`).run(at, id);
  }

  /** 栈被这次预审的建议项卡住、告诉过它的 session 的时间（BTL-296 follow-up）；没说过、或者提醒撤回了为 null。 */
  heldNotified(id: number): number | null {
    const r = this.db.prepare(`SELECT held_notified_at AS at FROM pre_reviews WHERE id = ?`).get(id) as { at: number | null } | undefined;
    return r?.at ?? null;
  }

  setHeldNotified(id: number, at: number | null): void {
    this.db.prepare(`UPDATE pre_reviews SET held_notified_at = ? WHERE id = ?`).run(at, id);
  }

  /** 记下建议项的答复（BTL-296）：同一条再答一次就换成新的。 */
  answerShould(preReviewId: number, answers: readonly ShouldAnswerInput[], sessionId: string | null, at: number): void {
    const stmt = this.db.prepare(
      `INSERT INTO pre_review_should_answers (pre_review_id, item, status, reason, session_id, answered_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (pre_review_id, item) DO UPDATE SET status = excluded.status, reason = excluded.reason, session_id = excluded.session_id, answered_at = excluded.answered_at`,
    );
    withTransaction(this.db, () => {
      for (const a of answers) stmt.run(preReviewId, a.item, a.status, a.reason, sessionId, at);
    });
  }

  shouldAnswers(preReviewId: number): ShouldAnswer[] {
    const rows = this.db
      .prepare(`SELECT item, status, reason, answered_at FROM pre_review_should_answers WHERE pre_review_id = ? ORDER BY item`)
      .all(preReviewId) as { item: number; status: ShouldAnswer["status"]; reason: string; answered_at: number }[];
    return rows.map((r) => ({ item: r.item, status: r.status, reason: r.reason, answeredAt: r.answered_at }));
  }

  setVerified(id: number, verified: EvidenceVerified, detail: string | null, rerunOutput: string | null, at: number): void {
    this.db
      .prepare(`UPDATE pr_evidence SET verified = ?, verify_detail = ?, rerun_output = ?, verified_at = ? WHERE id = ?`)
      .run(verified, detail, rerunOutput, at, id);
  }

  /** 按天数清理旧的预审（证据跟着级联删）。只删已经结束的。 */
  prune(before: number): number {
    return Number(
      this.db.prepare(`DELETE FROM pre_reviews WHERE status IN ('done','failed','skipped') AND created_at < ?`).run(before).changes,
    );
  }
}
