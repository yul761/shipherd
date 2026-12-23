import type { AvailabilityHit } from "../../shared/availability";
import { isPauseKind } from "../claude/limits";
import type { Db } from "./database";

export interface StoredAvailability {
  current: AvailabilityHit | null;
  lastHit: AvailabilityHit | null;
  retryAt: number | null;
  backoffStep: number;
}

/** claude_availability 表（只有 id = 1 一行）：限流状态，重启后接着用。 */
export class AvailabilityRepo {
  constructor(private db: Db, private log: (msg: string, err?: unknown) => void = () => undefined) {}

  load(): StoredAvailability | null {
    const row = this.db.prepare(`SELECT state FROM claude_availability WHERE id = 1`).get() as { state: string } | undefined;
    if (!row) return null;
    try {
      const s = JSON.parse(row.state) as Partial<StoredAvailability> | null;
      if (typeof s !== "object" || s === null || Array.isArray(s)) throw new Error("not an availability state");
      const step = Number.isFinite(s.backoffStep) ? Math.trunc(s.backoffStep as number) : 0;
      return {
        // 旧版本会把某个后台任务的模型不可用记成当前状态：不接着用。
        current: s.current && isPauseKind(s.current.kind) ? s.current : null,
        lastHit: s.lastHit ?? null,
        retryAt: s.retryAt ?? null,
        backoffStep: Math.min(4, Math.max(0, step)),
      };
    } catch (e) {
      this.log("availability: stored state is unreadable, starting clean", e);
      return null;
    }
  }

  save(s: StoredAvailability, now: number): void {
    this.db
      .prepare(`INSERT INTO claude_availability (id, state, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`)
      .run(JSON.stringify(s), now);
  }
}
