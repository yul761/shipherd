// 手机通知「可以合并」的去重：每个 PR 每个 head 只通知一次。键记在 metrics_events（以前通知过的不会再通知一次）。
import type { Db } from "../db/database";

export interface PrNotify {
  kind: "pr_ready";
  pr: { id: number; ticketKey: string; slug: string; number: number; headSha: string };
}

/** 占住这个键：第一次返回 true，以前占过返回 false。 */
export function claimPrNotify(db: Db, n: PrNotify, at: number): boolean {
  const r = db
    .prepare(`INSERT OR IGNORE INTO metrics_events (kind, at, ticket_key, pr_id, repo_slug, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(n.kind, at, n.pr.ticketKey, n.pr.id, n.pr.slug, `ready:${n.pr.id}:${n.pr.headSha}`);
  return Number(r.changes) > 0;
}

export interface PrSignalDeps {
  db: Db;
  now(): number;
  /** 手机桥的「可以合并」。 */
  mergeable(): void;
  log?: (msg: string, err?: unknown) => void;
}

/** 就绪评估的信号 → 手机通知，按 head 去重。不抛错。 */
export function prSignal(d: PrSignalDeps): (n: PrNotify) => void {
  return (n) => {
    try {
      if (claimPrNotify(d.db, n, d.now())) d.mergeable();
    } catch (e) {
      d.log?.(`notify: ${n.kind} for PR ${n.pr.id} failed`, e);
    }
  };
}
