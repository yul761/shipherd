import type { Db } from "../db/database";
import type { EvidenceCategory, EvidenceItem, EvidenceKind, ReviewTarget } from "../../shared/evidence";

export type NewEvidence = Omit<EvidenceItem, "id">;

type Row = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

function toEvidence(r: Row): EvidenceItem {
  return {
    id: Number(r.id), prId: r.pr_id === null ? null : Number(r.pr_id), ticketKey: text(r.ticket_key), sessionId: text(r.session_id),
    target: { repoSlug: String(r.repo_slug), branch: String(r.branch), headSha: String(r.head_sha) },
    kind: r.kind as EvidenceKind, category: text(r.category) as EvidenceCategory | null, name: String(r.name), command: text(r.command),
    claimed: text(r.claimed) as "pass" | "fail" | null, summary: String(r.summary), createdAt: Number(r.created_at),
    dodId: r.dod_id === null ? null : Number(r.dod_id), image: text(r.image),
  };
}

/** pr_evidence 表。 */
export class EvidenceRepo {
  constructor(private readonly db: Db) {}

  add(e: NewEvidence): number {
    const res = this.db
      .prepare(
        `INSERT INTO pr_evidence (pr_id, ticket_key, session_id, repo_slug, branch, head_sha, kind, category, name, command, claimed, summary, created_at, dod_id, image)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(e.prId, e.ticketKey, e.sessionId, e.target.repoSlug, e.target.branch, e.target.headSha, e.kind, e.category, e.name, e.command, e.claimed, e.summary, e.createdAt, e.dodId ?? null, e.image ?? null);
    return Number(res.lastInsertRowid);
  }

  get(id: number): EvidenceItem | null {
    return this.all(`id = ?`, id)[0] ?? null;
  }

  private all(where: string, ...args: (string | number | null)[]): EvidenceItem[] {
    return (this.db.prepare(`SELECT * FROM pr_evidence WHERE ${where} ORDER BY id`).all(...args) as Row[]).map(toEvidence);
  }

  /** 这一份代码最近一次提交的证据（同一提交交过多次时只取最后那一次：同一个 session、同一个时刻）。 */
  forTarget(t: ReviewTarget): EvidenceItem[] {
    return this.lastSubmission(`repo_slug = ? AND branch = ? AND head_sha = ?`, t.repoSlug, t.branch, t.headSha);
  }

  /** 这个 PR 最近一次提交的证据（哪个提交都算）：Review 页看它，旧提交的结果不混进来。 */
  latestForPr(prId: number): EvidenceItem[] {
    return this.lastSubmission(`pr_id = ?`, prId);
  }

  private lastSubmission(where: string, ...args: (string | number)[]): EvidenceItem[] {
    const last = this.db.prepare(`SELECT session_id, created_at FROM pr_evidence WHERE ${where} ORDER BY id DESC LIMIT 1`).get(...args) as
      | { session_id: string | null; created_at: number }
      | undefined;
    return last ? this.all(`${where} AND session_id IS ? AND created_at = ?`, ...args, last.session_id, last.created_at) : [];
  }

  forTicket(ticketKey: string): EvidenceItem[] {
    return this.all(`ticket_key = ?`, ticketKey);
  }

  forPr(prId: number): EvidenceItem[] {
    return this.all(`pr_id = ?`, prId);
  }

  /** 证据交在开 PR 之前：读到 PR 时补上 pr_id。返回补了几条。 */
  attachPr(prId: number, t: ReviewTarget): number {
    return Number(
      this.db.prepare(`UPDATE pr_evidence SET pr_id = ? WHERE pr_id IS NULL AND repo_slug = ? AND branch = ? AND head_sha = ?`).run(prId, t.repoSlug, t.branch, t.headSha).changes,
    );
  }
}
