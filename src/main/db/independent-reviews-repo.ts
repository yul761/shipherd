import type { Db } from "./database";
import { REVIEW_FAIL_REASONS, REVIEW_MAX_ROUNDS, isReviewDecision, type IndependentReviewStatus, type ReviewDecision, type ReviewFailReason, type ReviewFinding } from "../../shared/independent-review";

/** 独立审查的存储（BTL-325）：一行是对一个 ticket 的一个仓库、一个提交的一次审查。 */
export interface IndependentReviewRow {
  id: number;
  ticketKey: string;
  repoId: number;
  sha: string;
  status: IndependentReviewStatus;
  must: number;
  should: number;
  summary: string;
  findings: ReviewFinding[];
  model: string | null;
  reason: ReviewFailReason | null;
  detail: string | null;
  startedAt: number;
  finishedAt: number | null;
  decision: ReviewDecision | null;
  decidedAt: number | null;
}

export interface ReviewResult {
  summary: string;
  findings: ReviewFinding[];
  model: string | null;
}

interface Row {
  id: number; ticket_key: string; repo_id: number; head_sha: string; status: string; must_count: number; should_count: number;
  summary: string; findings: string; model: string | null; reason: string | null; detail: string | null;
  started_at: number; finished_at: number | null; decision: string | null; decided_at: number | null;
}

function readFindings(raw: string): ReviewFinding[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as ReviewFinding[]) : [];
  } catch {
    return [];
  }
}

const num = (v: number | null): number | null => (v === null ? null : Number(v));

const toRow = (r: Row): IndependentReviewRow => ({
  id: Number(r.id), ticketKey: r.ticket_key, repoId: Number(r.repo_id), sha: r.head_sha, status: r.status as IndependentReviewStatus,
  must: Number(r.must_count), should: Number(r.should_count), summary: r.summary, findings: readFindings(r.findings), model: r.model,
  reason: r.reason === null ? null : (REVIEW_FAIL_REASONS as readonly string[]).includes(r.reason) ? (r.reason as ReviewFailReason) : "error",
  detail: r.detail, startedAt: Number(r.started_at), finishedAt: num(r.finished_at),
  decision: isReviewDecision(r.decision) ? r.decision : null, decidedAt: num(r.decided_at),
});

export class IndependentReviewsRepo {
  constructor(private readonly db: Db) {}

  /** 按先后排好。 */
  forTicket(ticketKey: string): IndependentReviewRow[] {
    return (this.db.prepare(`SELECT * FROM independent_reviews WHERE ticket_key = ? ORDER BY id`).all(ticketKey) as unknown as Row[]).map(toRow);
  }

  /** 先占一行再开审查者：同一个 ticket 的同一个仓库同时只有一份在跑（部分唯一索引），占不到返回 null。 */
  claim(ticketKey: string, repoId: number, sha: string, at: number): IndependentReviewRow | null {
    const r = this.db
      .prepare(`INSERT INTO independent_reviews (ticket_key, repo_id, head_sha, status, started_at) VALUES (?, ?, ?, 'running', ?) ON CONFLICT DO NOTHING`)
      .run(ticketKey, repoId, sha, at);
    if (Number(r.changes) === 0) return null;
    return toRow(this.db.prepare(`SELECT * FROM independent_reviews WHERE id = ?`).get(Number(r.lastInsertRowid)) as unknown as Row);
  }

  /** 审完写回：只改仍在跑的那行。 */
  finish(id: number, res: ReviewResult, at: number): boolean {
    const must = res.findings.filter((f) => f.severity === "must").length;
    return Number(this.db
      .prepare(`UPDATE independent_reviews SET status = 'done', must_count = ?, should_count = ?, summary = ?, findings = ?, model = ?, finished_at = ? WHERE id = ? AND status = 'running'`)
      .run(must, res.findings.length - must, res.summary, JSON.stringify(res.findings), res.model, at, id).changes) > 0;
  }

  /** 没审成。 */
  fail(id: number, reason: ReviewFailReason, detail: string | null, at: number): boolean {
    return Number(this.db
      .prepare(`UPDATE independent_reviews SET status = 'failed', reason = ?, detail = ?, finished_at = ? WHERE id = ? AND status = 'running'`)
      .run(reason, detail, at, id).changes) > 0;
  }

  /** 用户的决定，一份只收一次。 */
  decide(id: number, decision: ReviewDecision, at: number): boolean {
    return Number(this.db
      .prepare(`UPDATE independent_reviews SET decision = ?, decided_at = ? WHERE id = ? AND status <> 'running' AND decision IS NULL`)
      .run(decision, at, id).changes) > 0;
  }

  /** 可能在等用户的 ticket：有一份没审成、或者带着「必须修」，用户还没定过；或者审满了轮数（之后又有新提交就要等用户）。 */
  waitingKeys(): string[] {
    const rows = this.db.prepare(`SELECT ticket_key AS k FROM independent_reviews GROUP BY ticket_key
      HAVING SUM(decision IS NULL AND (status = 'failed' OR must_count > 0)) > 0 OR SUM(status = 'done') >= ? ORDER BY k`).all(REVIEW_MAX_ROUNDS) as unknown as { k: string }[];
    return rows.map((r) => r.k);
  }

  /** 启动时：上次退出时还在跑的删掉，重新审。返回删了几行。 */
  dropInterrupted(): number {
    return Number(this.db.prepare(`DELETE FROM independent_reviews WHERE status = 'running'`).run().changes);
  }
}
