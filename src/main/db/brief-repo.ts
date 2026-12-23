import type { DailyBrief } from "../../shared/daily-brief";
import type { Db } from "./database";
import { QUIET_WRITE } from "./table-watch";

/** 每日简报的存档（BTL-319）：一天一份，当天重算时覆盖。安静的写：页面取一次就现算一次，存档响了会自己推自己。 */
export class DailyBriefRepo {
  constructor(private readonly db: Db) {}

  save(b: DailyBrief): void {
    this.db
      .prepare(`INSERT INTO daily_briefs (day, generated_at, payload) VALUES (?, ?, ?)
                ON CONFLICT(day) DO UPDATE SET generated_at = excluded.generated_at, payload = excluded.payload ${QUIET_WRITE}`)
      .run(b.day, b.generatedAt, JSON.stringify(b));
  }

  get(day: string): DailyBrief | null {
    return this.parse(this.db.prepare(`SELECT payload FROM daily_briefs WHERE day = ?`).get(day));
  }

  /** day 之前最近的一份。 */
  before(day: string): DailyBrief | null {
    return this.parse(this.db.prepare(`SELECT payload FROM daily_briefs WHERE day < ? ORDER BY day DESC LIMIT 1`).get(day));
  }

  /** 新的在前。 */
  days(): string[] {
    return (this.db.prepare(`SELECT day FROM daily_briefs ORDER BY day DESC`).all() as unknown as { day: string }[]).map((r) => r.day);
  }

  /** 删掉 day 之前的。 */
  prune(day: string): void {
    this.db.prepare(`DELETE FROM daily_briefs WHERE day < ? ${QUIET_WRITE}`).run(day);
  }

  /** 这张 PR 交过几条证据；开 PR 之前交的（pr_id 为空）按仓库和分支认。 */
  evidenceCount(prId: number, slug: string, branch: string | null): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM pr_evidence WHERE pr_id = ? OR (pr_id IS NULL AND repo_slug = ? COLLATE NOCASE AND branch = ?)`)
      .get(prId, slug, branch ?? "") as { n: number };
    return r.n;
  }

  private parse(row: unknown): DailyBrief | null {
    const r = row as { payload: string } | undefined;
    return r ? (JSON.parse(r.payload) as DailyBrief) : null;
  }
}
