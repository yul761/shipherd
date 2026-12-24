import type { Ticket, TicketCloseSource, TicketClosure, TicketRepo, TicketStatus, WorkMode } from "../../shared/types";
import { withTransaction, type Db } from "./database";

/**
 * tickets 表上的 repo_path / work_mode / worktree_path / branch 是单仓库时代的列（迁移 5 把它们搬进了 ticket_repos）：
 * SQLite 改列约束要重建表，而别的表有外键指向 tickets，所以保留，不再读；新 ticket 写入占位值。
 */
interface TicketRow {
  key: string;
  title: string | null;
  status: string;
  status_manual: string | null;
  created_at: number;
  archived_at: number | null;
  feature_id: number | null;
  block_id: number | null;
  closed_at?: number | null;
  closed_reason?: string | null;
  closed_source?: string | null;
}

interface RepoRow {
  id: number;
  ticket_key: string;
  repo_path: string;
  work_mode: string;
  worktree_path: string | null;
  branch: string;
  created_at: number;
  worktree_removed_at: number | null;
  cleanup_blocked: string | null;
}

function toRepo(r: RepoRow): TicketRepo {
  return {
    id: Number(r.id),
    ticketKey: r.ticket_key,
    repoPath: r.repo_path,
    workMode: r.work_mode as WorkMode,
    worktreePath: r.worktree_path,
    branch: r.branch,
    createdAt: r.created_at,
    worktreeRemovedAt: r.worktree_removed_at,
    cleanupBlocked: r.cleanup_blocked,
  };
}

/** featureId 省略表示单独的 ticket。 */
export type NewTicket = Omit<Ticket, "repos" | "featureId" | "blockId"> & { featureId?: number | null; blockId?: number | null };
export type NewRepo = Omit<TicketRepo, "id" | "worktreeRemovedAt" | "cleanupBlocked">;

/** BTL-320 去掉了「已合并·待收尾」：旧库里还这么记着的读出来当 done，行不改。 */
const storedStatus = (s: string): TicketStatus => (s === "merged_pending_followup" ? "done" : (s as TicketStatus));

export class TicketsRepo {
  constructor(private readonly db: Db) {}

  private toTicket(r: TicketRow): Ticket {
    return {
      key: r.key,
      title: r.title,
      repos: this.listRepos(r.key),
      status: storedStatus(r.status),
      statusManual: r.status_manual === null ? null : storedStatus(r.status_manual),
      createdAt: r.created_at,
      archivedAt: r.archived_at,
      featureId: r.feature_id === null ? null : Number(r.feature_id),
      blockId: r.block_id === null ? null : Number(r.block_id),
      closure:
        r.closed_at === null || r.closed_at === undefined ? null : { at: r.closed_at, reason: r.closed_reason ?? "", source: (r.closed_source ?? "user") as TicketCloseSource },
    };
  }

  /** 新 ticket，连同它的第一个仓库（可以没有）。返回仓库的 id。 */
  insert(t: NewTicket, repo?: NewRepo): number | null {
    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO tickets (key, title, repo_path, work_mode, worktree_path, branch, status, status_manual, created_at, archived_at, feature_id, block_id)
           VALUES (?, ?, '', 'branch', NULL, '', ?, ?, ?, ?, ?, ?)`,
        )
        .run(t.key, t.title, t.status, t.statusManual, t.createdAt, t.archivedAt, t.featureId ?? null, t.blockId ?? null);
      return repo ? this.addRepo(repo) : null;
    });
  }

  get(key: string): Ticket | null {
    const row = this.db.prepare(`SELECT * FROM tickets WHERE key = ?`).get(key) as TicketRow | undefined;
    return row ? this.toTicket(row) : null;
  }

  list(opts: { includeArchived?: boolean } = {}): Ticket[] {
    const where = opts.includeArchived ? "" : "WHERE archived_at IS NULL";
    const rows = this.db.prepare(`SELECT * FROM tickets ${where} ORDER BY created_at DESC, key`).all() as unknown as TicketRow[];
    return rows.map((r) => this.toTicket(r));
  }

  /** 在 epic 里换 feature（BTL-246）；null 表示不属于任何 feature。调用方保证 block 属于这个 ticket 的 epic。 */
  setBlock(key: string, blockId: number | null): void {
    this.db.prepare(`UPDATE tickets SET block_id = ? WHERE key = ?`).run(blockId, key);
  }

  /** 这个 feature 下的 ticket，按建立顺序。 */
  listByFeature(featureId: number, opts: { includeArchived?: boolean } = {}): Ticket[] {
    const archived = opts.includeArchived ? "" : "AND archived_at IS NULL";
    const rows = this.db
      .prepare(`SELECT * FROM tickets WHERE feature_id = ? ${archived} ORDER BY created_at, key`)
      .all(featureId) as unknown as TicketRow[];
    return rows.map((r) => this.toTicket(r));
  }

  /**
   * feature 现在的 ticket：未归档的 feature 是它未归档的 ticket；已归档的 feature 是和它一起归档的那些（时间戳相同），之前单独归档的不算。
   * 给归档时超时、归档之后才走到这里的汇总用：这时 ticket 已经归档了，listByFeature 读不到。
   */
  listWithFeature(feature: { id: number; archivedAt: number | null }): Ticket[] {
    if (feature.archivedAt === null) return this.listByFeature(feature.id);
    return this.listByFeature(feature.id, { includeArchived: true }).filter((t) => t.archivedAt === feature.archivedAt);
  }

  setTitle(key: string, title: string | null): void {
    this.db.prepare(`UPDATE tickets SET title = ? WHERE key = ?`).run(title, key);
  }

  addRepo(r: NewRepo): number {
    const res = this.db
      .prepare(`INSERT INTO ticket_repos (ticket_key, repo_path, work_mode, worktree_path, branch, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(r.ticketKey, r.repoPath, r.workMode, r.worktreePath, r.branch, r.createdAt);
    return Number(res.lastInsertRowid);
  }

  getRepo(id: number): TicketRepo | null {
    const row = this.db.prepare(`SELECT * FROM ticket_repos WHERE id = ?`).get(id) as RepoRow | undefined;
    return row ? toRepo(row) : null;
  }

  /** 用这个分支名的仓库行（任何 ticket，关了、归档了的也算）。按仓库比较由调用方做（repoPath）。 */
  reposOnBranch(branch: string): TicketRepo[] {
    const rows = this.db.prepare(`SELECT * FROM ticket_repos WHERE branch = ? ORDER BY id`).all(branch) as unknown as RepoRow[];
    return rows.map(toRepo);
  }

  listRepos(ticketKey: string): TicketRepo[] {
    const rows = this.db.prepare(`SELECT * FROM ticket_repos WHERE ticket_key = ? ORDER BY id`).all(ticketKey) as unknown as RepoRow[];
    return rows.map(toRepo);
  }

  /** 所有 ticket（包括归档的）里这个分支名的仓库行。 */
  reposByBranch(branch: string): TicketRepo[] {
    const rows = this.db.prepare(`SELECT * FROM ticket_repos WHERE branch = ? ORDER BY id`).all(branch) as unknown as RepoRow[];
    return rows.map(toRepo);
  }

  /** 改一个仓库的工作方式、worktree 路径和分支。worktree 由此重新建好，不再算"已清理"。 */
  updateRepo(r: Pick<TicketRepo, "id" | "workMode" | "worktreePath" | "branch">): void {
    this.db
      .prepare(`UPDATE ticket_repos SET work_mode = ?, worktree_path = ?, branch = ?, worktree_removed_at = NULL, cleanup_blocked = NULL WHERE id = ?`)
      .run(r.workMode, r.worktreePath, r.branch, r.id);
  }

  /** worktree 被自动清理了（at）或重建了（null）。 */
  markWorktreeRemoved(repoId: number, at: number | null): void {
    this.db.prepare(`UPDATE ticket_repos SET worktree_removed_at = ? WHERE id = ?`).run(at, repoId);
  }

  setCleanupBlocked(repoId: number, reason: string | null): void {
    this.db.prepare(`UPDATE ticket_repos SET cleanup_blocked = ? WHERE id = ?`).run(reason, repoId);
  }

  /** 解除仓库和 ticket 的关联（磁盘上的东西不动）。为它开过的 session 留着，只是不再算在这个仓库名下。 */
  removeRepo(id: number): void {
    withTransaction(this.db, () => {
      this.db.prepare(`UPDATE sessions SET repo_id = NULL WHERE repo_id = ?`).run(id);
      this.db.prepare(`DELETE FROM ticket_repos WHERE id = ?`).run(id);
    });
  }

  /** 自动推导出的状态。只有状态真的变化时才更新 status_changed_at（UPDATE 右边读到的是旧值）。 */
  setStatus(key: string, status: TicketStatus, at: number): void {
    this.db
      .prepare(`UPDATE tickets SET status_changed_at = CASE WHEN status = ? THEN status_changed_at ELSE ? END, status = ? WHERE key = ?`)
      .run(status, at, status, key);
  }

  /** 手动状态。设成 closed 以外的（包括清掉）同时清掉关闭记录：关闭记录只跟着 closed。 */
  setStatusManual(key: string, status: TicketStatus | null, at: number | null = null): void {
    this.db
      .prepare(
        `UPDATE tickets SET status_manual = ?, status_manual_at = ?,
           closed_at = CASE WHEN ? = 'closed' THEN closed_at END, closed_reason = CASE WHEN ? = 'closed' THEN closed_reason END,
           closed_source = CASE WHEN ? = 'closed' THEN closed_source END
         WHERE key = ?`,
      )
      .run(status, status ? at : null, status, status, status, key);
  }

  /** 关掉（BTL-270 closeTicket）：手动状态设成 closed，记下谁、为什么关的。 */
  close(key: string, c: TicketClosure): void {
    this.db
      .prepare(`UPDATE tickets SET status_manual = 'closed', status_manual_at = ?, closed_at = ?, closed_reason = ?, closed_source = ? WHERE key = ?`)
      .run(c.at, c.at, c.reason, c.source, key);
  }

  statusTimes(key: string): { changedAt: number | null; manualAt: number | null } {
    const r = this.db.prepare(`SELECT status_changed_at, status_manual_at FROM tickets WHERE key = ?`).get(key) as
      | { status_changed_at: number | null; status_manual_at: number | null }
      | undefined;
    return { changedAt: r?.status_changed_at ?? null, manualAt: r?.status_manual_at ?? null };
  }

  archive(key: string, at: number): void {
    this.db.prepare(`UPDATE tickets SET archived_at = ? WHERE key = ?`).run(at, key);
  }

  unarchive(key: string): void {
    this.db.prepare(`UPDATE tickets SET archived_at = NULL WHERE key = ?`).run(key);
  }

  /** 已归档的 ticket，最近归档的在前。 */
  listArchived(): Ticket[] {
    const rows = this.db.prepare(`SELECT * FROM tickets WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, key`).all() as unknown as TicketRow[];
    return rows.map((r) => this.toTicket(r));
  }
}
