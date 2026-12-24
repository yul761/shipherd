import type { Db } from "../db/database";
import type { DodItem } from "../../shared/dod";

/** ticket_dod 表。id 就是给 session 指认用的稳定编号；删除只记 removed_at。 */
export class DodRepo {
  constructor(private readonly db: Db) {}

  list(ticketKey: string): DodItem[] {
    const rows = this.db.prepare("SELECT id, text, updated_at FROM ticket_dod WHERE ticket_key = ? AND removed_at IS NULL ORDER BY id").all(ticketKey);
    return rows.map((r) => ({ id: Number(r.id), text: String(r.text), updatedAt: Number(r.updated_at) }));
  }

  add(ticketKey: string, texts: readonly string[], now: number): void {
    const insert = this.db.prepare("INSERT INTO ticket_dod (ticket_key, text, updated_at) VALUES (?, ?, ?)");
    for (const text of texts) insert.run(ticketKey, text, now);
  }

  /** 这个 ticket 没有这一条返回 false。文字没变就不动 updated_at（已交的证据照算）。 */
  update(ticketKey: string, id: number, text: string, now: number): boolean {
    const res = this.db
      .prepare("UPDATE ticket_dod SET updated_at = CASE WHEN text = ? THEN updated_at ELSE ? END, text = ? WHERE id = ? AND ticket_key = ? AND removed_at IS NULL")
      .run(text, now, text, id, ticketKey);
    return Number(res.changes) > 0;
  }

  remove(ticketKey: string, id: number, now: number): boolean {
    const res = this.db.prepare("UPDATE ticket_dod SET removed_at = ? WHERE id = ? AND ticket_key = ? AND removed_at IS NULL").run(now, id, ticketKey);
    return Number(res.changes) > 0;
  }
}
