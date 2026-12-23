import type { HibernateReason, Session, SessionOrigin } from "../../shared/types";
import type { CheckAbsenceReason } from "../../shared/checks";
import { withTransaction, type Db } from "./database";
import { QUIET_WRITE } from "./table-watch";

interface SessionRow {
  id: string;
  ticket_key: string | null;
  cwd: string;
  origin: string;
  git_branch: string | null;
  first_prompt: string | null;
  last_activity_at: number | null;
  waiting_for_input: number;
  replaced_by: string | null;
  dismissed: number;
  dismissed_at: number | null;
  created_at: number;
  repo_id: number | null;
  coordinator: number;
  spawned_by: string | null;
  feature_id: number | null;
  fixes_session: string | null;
  /** 以前的 epic session（BTL-246 去掉了）才有；新代码不写，只用来把这些老行挡在外面。 */
  epic_id: number | null;
  model: string | null;
  model_by_user: number;
  shipherd: number;
  lesson_run_id: number | null;
  checks_absent: string | null;
  mem_kb?: number | null;
  mem_at?: number | null;
  hibernated_at?: number | null;
  hibernate_reason?: string | null;
  pinned?: number;
  wake_error?: string | null;
  wake_error_at?: number | null;
  user_ended_at?: number | null;
}

/**
 * sessions.origin 在库里的旧值（BTL-260 改名前的产品名）。CHECK (origin IN ('butler','discovered')) 要改只能重建 sessions 表，
 * 风险大，所以库里继续存这个旧值，读写时和 SessionOrigin 的 "shipherd" 互换。SQL 里比较 origin 也要用它。
 */
export const LEGACY_ORIGIN = "butler";
const originToDb = (o: SessionOrigin): string => (o === "shipherd" ? LEGACY_ORIGIN : o);
const originFromDb = (v: string): SessionOrigin => (v === LEGACY_ORIGIN || v === "shipherd" ? "shipherd" : "discovered");

function toSession(r: SessionRow): Session {
  return {
    id: r.id,
    ticketKey: r.ticket_key,
    cwd: r.cwd,
    origin: originFromDb(r.origin),
    gitBranch: r.git_branch,
    firstPrompt: r.first_prompt,
    lastActivityAt: r.last_activity_at,
    waitingForInput: r.waiting_for_input === 1,
    replacedBy: r.replaced_by,
    dismissed: r.dismissed === 1,
    createdAt: r.created_at,
    repoId: r.repo_id === null ? null : Number(r.repo_id),
    coordinator: r.coordinator === 1,
    spawnedBy: r.spawned_by,
    featureId: r.feature_id === null ? null : Number(r.feature_id),
    fixesSession: r.fixes_session,
    model: r.model,
    ...(r.model_by_user === 1 && { modelByUser: true }),
    shipherd: r.shipherd === 1,
    lessonRunId: r.lesson_run_id === null ? null : Number(r.lesson_run_id),
    checksAbsent: (r.checks_absent ?? null) as CheckAbsenceReason | null,
    memKb: r.mem_kb == null ? null : Number(r.mem_kb),
    memAt: r.mem_at == null ? null : Number(r.mem_at),
    hibernatedAt: r.hibernated_at == null ? null : Number(r.hibernated_at),
    hibernateReason: (r.hibernate_reason ?? null) as HibernateReason | null,
    pinned: r.pinned === 1,
    wakeError: r.wake_error ?? null,
    wakeErrorAt: r.wake_error_at == null ? null : Number(r.wake_error_at),
    userEndedAt: r.user_ended_at == null ? null : Number(r.user_ended_at),
  };
}

export interface NewSession {
  id: string;
  ticketKey: string | null;
  cwd: string;
  origin: SessionOrigin;
  gitBranch?: string | null;
  firstPrompt?: string | null;
  lastActivityAt?: number | null;
  createdAt: number;
  repoId?: number | null;
  coordinator?: boolean;
  spawnedBy?: string | null;
  featureId?: number | null;
  fixesSession?: string | null;
  model?: string | null;
  /** Shipherd 总控（BTL-190 第 5 点）。 */
  shipherd?: boolean;
  /** 复盘分析 session 看的是哪一次运行。 */
  lessonRunId?: number | null;
}

export interface SessionDetails {
  cwd?: string | null;
  gitBranch?: string | null;
  firstPrompt?: string | null;
  lastActivityAt?: number | null;
}

const RECENCY = "COALESCE(last_activity_at, created_at)";

/** 记住最近被 delete 的 id 的上限；只用来拦住迟到的 hook 事件，不必永久保存。 */
const FORGOTTEN_LIMIT = 500;

/** rootOf 往回最多走几段：replaced_by 万一成了环（坏数据），带深度的递归不会自己停。 */
const ROOT_MAX_DEPTH = 1000;
/**
 * listByTickets / listByFeatures 的 live：只要没被换掉的（BTL-298）。列表、看板只显示链上最新的那个，
 * 用了很久的库里一个 ticket 的 session 九成以上是 /clear、resume 换下来的旧行，原来每次都整批读出来再丢掉。
 */
const LIVE_ONLY = " AND replaced_by IS NULL";
/** rootsOf 的记忆最多记这么多个 id，超了整个清掉重来。 */
const ROOTS_MEMO_MAX = 20_000;

/** 未认领的 session（参数：最近活动不早于这个时间）。 */
const UNCLAIMED = `ticket_key IS NULL AND feature_id IS NULL AND epic_id IS NULL AND shipherd = 0 AND lesson_run_id IS NULL AND dismissed = 0 AND replaced_by IS NULL AND ${RECENCY} >= ?`;

export class SessionsRepo {
  /** 最近被删除的 session id（按删除顺序，超出上限丢弃最旧的）。 */
  private readonly forgotten = new Set<string>();
  /**
   * rootsOf 走过的（BTL-298）：列表每次刷新都要所有显示的 session 的链根，用了很久的库里链有上百段，每次往回走一遍要几毫秒。
   * 链根只在接链（setReplacedBy：接到一个原来自己是根的 session 上）和删行时变，这两处清空；replaced_by 只有这个仓库写（别处只改 cwd、repo_id）。
   */
  private readonly roots = new Map<string, string>();

  constructor(private readonly db: Db) {}

  insertIfAbsent(s: NewSession): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions (id, ticket_key, cwd, origin, git_branch, first_prompt, last_activity_at, created_at, repo_id, coordinator, spawned_by, feature_id, fixes_session, model, shipherd, lesson_run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id, s.ticketKey, s.cwd, originToDb(s.origin), s.gitBranch ?? null, s.firstPrompt ?? null, s.lastActivityAt ?? null, s.createdAt,
        s.repoId ?? null, s.coordinator ? 1 : 0, s.spawnedBy ?? null, s.featureId ?? null, s.fixesSession ?? null, s.model ?? null, s.shipherd ? 1 : 0,
        s.lessonRunId ?? null,
      );
    if (Number(r.changes) > 0) {
      this.forgotten.delete(s.id);
      return true;
    }
    return false;
  }

  /** 这个 id 是否刚被 delete 过（迟到的 hook 事件不应把它再插回来）。 */
  wasForgotten(id: string): boolean {
    return this.forgotten.has(id);
  }

  /** 只填补空字段；lastActivityAt 只会往后移。 */
  fillDetails(id: string, d: SessionDetails): void {
    const at = d.lastActivityAt ?? null;
    this.db
      .prepare(
        `UPDATE sessions SET
           cwd = CASE WHEN cwd = '' THEN COALESCE(?, '') ELSE cwd END,
           git_branch = COALESCE(git_branch, ?),
           first_prompt = COALESCE(first_prompt, ?),
           last_activity_at = CASE WHEN ? IS NULL THEN last_activity_at ELSE MAX(COALESCE(last_activity_at, 0), ?) END
         WHERE id = ?`,
      )
      .run(d.cwd ?? null, d.gitBranch ?? null, d.firstPrompt ?? null, at, at, id);
  }

  get(id: string): Session | null {
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  listByTicket(ticketKey: string): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ticket_key = ? ORDER BY ${RECENCY} DESC, id`)
      .all(ticketKey) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** 一次取好几个 ticket 的 session（BTL-242：拼列表时不再每个 ticket 查一次）；每个 ticket 的顺序同 listByTicket，没有 session 的不在 Map 里。 */
  listByTickets(ticketKeys: readonly string[], o: { live?: boolean } = {}): Map<string, Session[]> {
    const out = new Map<string, Session[]>();
    if (ticketKeys.length === 0) return out;
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ticket_key IN (SELECT value FROM json_each(?))${o.live ? LIVE_ONLY : ""} ORDER BY ${RECENCY} DESC, id`)
      .all(JSON.stringify(ticketKeys)) as unknown as SessionRow[];
    for (const r of rows) {
      const s = toSession(r);
      const key = s.ticketKey as string;
      const list = out.get(key);
      if (list) list.push(s);
      else out.set(key, [s]);
    }
    return out;
  }

  /** 几个 feature 的 feature 级 session（同 listByFeature），一次取（BTL-265）。没有的 feature 不在结果里。 */
  listByFeatures(featureIds: readonly number[], o: { live?: boolean } = {}): Map<number, Session[]> {
    const out = new Map<number, Session[]>();
    if (featureIds.length === 0) return out;
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE feature_id IN (SELECT value FROM json_each(?)) AND ticket_key IS NULL${o.live ? LIVE_ONLY : ""} ORDER BY ${RECENCY} DESC, id`)
      .all(JSON.stringify(featureIds)) as unknown as SessionRow[];
    for (const r of rows) {
      const s = toSession(r);
      const id = s.featureId as number;
      const list = out.get(id);
      if (list) list.push(s);
      else out.set(id, [s]);
    }
    return out;
  }

  /** feature 级 session（ticket_key 为空、feature_id 是这个 feature 的）：总控和修复 session。要选总控（汇总、handoff）用 listFeatureCoordinators。 */
  listByFeature(featureId: number): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE feature_id = ? AND ticket_key IS NULL ORDER BY ${RECENCY} DESC, id`)
      .all(featureId) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** feature 总控 session：不含修复 session。 */
  listFeatureCoordinators(featureId: number): Session[] {
    return this.listByFeature(featureId).filter((s) => s.fixesSession === null);
  }

  /** 记成这个 feature 的总控。 */
  setFeature(id: string, featureId: number): void {
    this.db.prepare(`UPDATE sessions SET feature_id = ?, coordinator = 1 WHERE id = ?`).run(featureId, id);
  }

  /** Shipherd 总控的 session（BTL-190 第 5 点），最近活动的在前。 */
  listShipherd(): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE shipherd = 1 AND ticket_key IS NULL ORDER BY ${RECENCY} DESC, id`)
      .all() as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** 这次复盘运行的复盘分析 session：最近活动的 head（隐藏着的也算）；没有是 null。 */
  forLessonRun(runId: number): Session | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE lesson_run_id = ? AND replaced_by IS NULL ORDER BY ${RECENCY} DESC, id LIMIT 1`)
      .get(runId) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  /** 没隐藏的复盘分析 session（head），最近活动的在前。 */
  listLessonSessions(): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE lesson_run_id IS NOT NULL AND replaced_by IS NULL AND dismissed = 0 ORDER BY ${RECENCY} DESC, id`)
      .all() as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** session 换模型（撞限后「换下一档继续」）：下次 --resume 带这个 --model。 */
  setModel(id: string, model: string | null, byUser = false): void {
    this.db.prepare(`UPDATE sessions SET model = ?, model_by_user = ? WHERE id = ?`).run(model, byUser ? 1 : 0, id);
  }

  /** 是不是以前的 epic session（BTL-246 去掉了）：Session 上没有这一列，要挡住它的地方（例如它的 /handoff）来问。 */
  isLegacyEpic(id: string): boolean {
    const row = this.db.prepare(`SELECT epic_id FROM sessions WHERE id = ?`).get(id) as { epic_id: number | null } | undefined;
    return row?.epic_id != null;
  }

  /** 没认领的 session。以前的 epic session（BTL-246 去掉了，迁移时隐藏）也没有 ticket、feature，靠 epic_id 挡在外面。 */
  listUnclaimed(sinceMs: number): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ${UNCLAIMED} ORDER BY ${RECENCY} DESC, id`)
      .all(sinceMs) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** listUnclaimed(sinceMs).length（BTL-275：侧栏每次刷新只要个数）。 */
  countUnclaimed(sinceMs: number): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE ${UNCLAIMED}`).get(sinceMs) as { n: number }).n);
  }

  /** Shipherd 新建、还没有第一句话、也没被 /clear 替换的 session：handleExit 和启动时清理空 session 的候选。 */
  listEmptyShipherd(): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE origin = '${LEGACY_ORIGIN}' AND (first_prompt IS NULL OR first_prompt = '') AND replaced_by IS NULL ORDER BY id`)
      .all() as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** 换 ticket 时仓库归属一起换（null 表示不属于任何仓库）。 */
  setTicket(id: string, ticketKey: string | null, repoId: number | null = null): void {
    this.db.prepare(`UPDATE sessions SET ticket_key = ?, repo_id = ? WHERE id = ?`).run(ticketKey, ticketKey ? repoId : null, id);
  }

  /**
   * 最近一次采到的进程树内存（WS-M A），记在 head 上。
   * 安静的写（BTL-298 审查 1）：每分钟每个开着的终端一次，界面不显示 mem_kb，不作废视图、不推送；内存监控自己 notify("procs")。
   */
  setMemory(id: string, kb: number, at: number): void {
    this.db.prepare(`UPDATE sessions SET mem_kb = ?, mem_at = ? WHERE id = ? ${QUIET_WRITE}`).run(Math.round(kb), at, id);
  }

  /** 一次采样里所有 session 的内存：合在一个事务里写（BTL-275：原来每个 session 一次自动提交）。 */
  setMemoryMany(rows: readonly { id: string; kb: number; at: number }[]): void {
    if (rows.length === 0) return;
    withTransaction(this.db, () => {
      for (const r of rows) this.setMemory(r.id, r.kb, r.at);
    });
  }

  /** 休眠（WS-M B）：在结束进程之前写，handleExit 才知道这次退出是休眠。memKb 是休眠前那棵树的内存。 */
  setHibernated(id: string, at: number, reason: HibernateReason, memKb: number | null): void {
    this.db
      .prepare(`UPDATE sessions SET hibernated_at = ?, hibernate_reason = ?, mem_kb = COALESCE(?, mem_kb), mem_at = CASE WHEN ? IS NULL THEN mem_at ELSE ? END WHERE id = ?`)
      .run(at, reason, memKb === null ? null : Math.round(memKb), memKb, at, id);
  }

  /** 醒了（或者唤醒失败、退回成普通的关着的 session）：清掉休眠。链上任何一个 id 都清，免得旧段留着标记。 */
  clearHibernated(id: string): void {
    this.db.prepare(`UPDATE sessions SET hibernated_at = NULL, hibernate_reason = NULL WHERE id = ? AND hibernated_at IS NOT NULL`).run(id);
  }

  /** 自动唤醒失败：记下原因和时间（「现在」页提醒，10 分钟内不再自动唤醒）。error 为 null 时清掉。 */
  setWakeError(id: string, error: string | null, at: number | null): void {
    this.db.prepare(`UPDATE sessions SET wake_error = ?, wake_error_at = ? WHERE id = ?`).run(error, error === null ? null : at, id);
  }

  /** 用户点 × 结束（BTL-256）：at 为 null 时清掉（又打开了）。 */
  setUserEnded(id: string, at: number | null): void {
    this.db.prepare(`UPDATE sessions SET user_ended_at = ? WHERE id = ?`).run(at, id);
  }

  /** 终端开着（BTL-256）：打开时写上，Shipherd 运行时终端退出清掉，退出 Shipherd 时不清。 */
  markTermOpen(id: string, at: number): void {
    this.db.prepare(`UPDATE sessions SET term_open_at = ? WHERE id = ?`).run(at, id);
  }

  clearTermOpen(id: string): void {
    this.db.prepare(`UPDATE sessions SET term_open_at = NULL WHERE id = ? AND term_open_at IS NOT NULL`).run(id);
  }

  /** 启动时：上次退出时还开着终端的 session id（终端用的 id，不一定是 head），读完全部清掉。 */
  takeTermOpen(): string[] {
    const ids = (this.db.prepare(`SELECT id FROM sessions WHERE term_open_at IS NOT NULL ORDER BY term_open_at, id`).all() as { id: string }[]).map((r) => r.id);
    this.db.prepare(`UPDATE sessions SET term_open_at = NULL WHERE term_open_at IS NOT NULL`).run();
    return ids;
  }

  setPinned(id: string, pinned: boolean): void {
    this.db.prepare(`UPDATE sessions SET pinned = ? WHERE id = ?`).run(pinned ? 1 : 0, id);
  }

  /** 休眠着的 head（没被替换的）。以前的 epic session（BTL-246 去掉了）不算：升级前休眠的那些再也唤醒不了。 */
  listHibernated(): Session[] {
    return (this.db.prepare(`SELECT * FROM sessions WHERE hibernated_at IS NOT NULL AND replaced_by IS NULL AND epic_id IS NULL ORDER BY hibernated_at, id`).all() as unknown as SessionRow[]).map(toSession);
  }

  setWaiting(id: string, waiting: boolean, at: number): void {
    this.db
      .prepare(`UPDATE sessions SET waiting_for_input = ?, last_activity_at = MAX(COALESCE(last_activity_at, 0), ?) WHERE id = ?`)
      .run(waiting ? 1 : 0, at, id);
  }

  /**
   * /clear、compact 产生的新 session 接替旧的：同一个终端，仓库、总控、开启者、feature 和修复目标也照旧。
   * 模型和复盘运行（复盘分析 session）不管怎么接上的都照旧：/resume 也一样，终端还是那个复盘分析的终端。
   * 修复 session 的新段不是总控：磁盘扫描可能先按目录把它记成了总控，这里清掉。
   * 以前的 epic session（BTL-246 去掉了）在 Shipherd 外面被 /clear 时，新段照旧记成它的 epic_id，不当总控、不归 feature：
   * 这样它和旧段一样不会作为没认领的 session 冒出来。新代码不写 epic_id，别的 session 的新段 epic_id 一直是 NULL。
   * /resume（source 是 "resume"）接上的是已有的 session：它有自己的角色（修复、别的 epic）就留自己的；没有的话接过总控角色（BTL-313：
   * 终端还是总控的终端）。接上的也可能是链上更早的一段：它现在是活着的那一段，原来指向后面的 replaced_by 要清掉，不然链成环。
   */
  setReplacedBy(id: string, newId: string, source?: string | null): void {
    const old = (column: string) => `(SELECT o.${column} FROM sessions o WHERE o.id = ?1)`;
    const role = `,
      coordinator = CASE WHEN ${old("fixes_session")} IS NULL AND ${old("epic_id")} IS NULL THEN MAX(coordinator, ${old("coordinator")}) ELSE 0 END,
      feature_id = CASE WHEN ${old("epic_id")} IS NULL THEN COALESCE(feature_id, ${old("feature_id")}) END,
      epic_id = CASE WHEN ${old("feature_id")} IS NULL THEN COALESCE(epic_id, ${old("epic_id")}) END,
      fixes_session = COALESCE(fixes_session, ${old("fixes_session")}),
      shipherd = MAX(shipherd, ${old("shipherd")})`;
    // 能接过总控角色的：不是修复 session，自己没有 epic 或者就是那个 epic。
    const free = `fixes_session IS NULL AND (feature_id IS NULL OR feature_id = ${old("feature_id")})`;
    const takes = `(${free} AND (${old("coordinator")} = 1 OR ${old("shipherd")} = 1))`;
    const resumed = `,
      coordinator = CASE WHEN ${free} THEN MAX(coordinator, ${old("coordinator")}) ELSE coordinator END,
      feature_id = CASE WHEN ${free} AND ${old("coordinator")} = 1 THEN COALESCE(feature_id, ${old("feature_id")}) ELSE feature_id END,
      shipherd = CASE WHEN fixes_session IS NULL AND feature_id IS NULL THEN MAX(shipherd, ${old("shipherd")}) ELSE shipherd END,
      dismissed = CASE WHEN ${takes} THEN 0 ELSE dismissed END`;
    this.roots.clear();
    // /resume 回到链上前面那一段：只有接上去会成环时才断开它原来的后继（别的终端的链不动）。
    let cycle = false;
    const seen = new Set<string>();
    for (let cur: string | null = newId; cur !== null && !seen.has(cur); cur = this.get(cur)?.replacedBy ?? null) {
      seen.add(cur);
      if (cur === id) cycle = true;
    }
    withTransaction(this.db, () => {
      if (cycle) this.db.prepare(`UPDATE sessions SET replaced_by = NULL WHERE id = ?`).run(newId);
      this.db.prepare(`UPDATE sessions SET replaced_by = ?2 WHERE id = ?1`).run(id, newId);
      this.db
        .prepare(
          `UPDATE sessions SET
             repo_id = COALESCE(repo_id, ${old("repo_id")}),
             spawned_by = COALESCE(spawned_by, ${old("spawned_by")}),
             model = COALESCE(model, ${old("model")}),
             model_by_user = CASE WHEN model IS NULL THEN ${old("model_by_user")} ELSE model_by_user END,
             lesson_run_id = COALESCE(lesson_run_id, ${old("lesson_run_id")}),
             checks_absent = COALESCE(checks_absent, ${old("checks_absent")}),
             pinned = MAX(pinned, ${old("pinned")})${source === "resume" ? resumed : role}
           WHERE id = ?2 AND ticket_key IS ${old("ticket_key")}`,
        )
        .run(id, newId);
    });
  }

  /**
   * 记下这个 session 为什么没有检查（null = 有检查，或者根本没有启用的检查；契约 4.5）。
   * 沿着 /clear 的接替链一直写到当前的 head：hook 报上来的是启动时的终端 id。
   */
  setChecksAbsent(id: string, reason: CheckAbsenceReason | null): void {
    let cur: string | null = id;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const row = this.db.prepare(`SELECT replaced_by FROM sessions WHERE id = ?`).get(cur) as { replaced_by: string | null } | undefined;
      if (!row) break;
      this.db.prepare(`UPDATE sessions SET checks_absent = ? WHERE id = ?`).run(reason, cur);
      cur = row.replaced_by;
    }
  }

  /** 隐藏；at 是隐藏的时间（隐藏超过 14 天的自动删掉，BTL-190 第 8 点）。已经隐藏着的不改时间。 */
  dismiss(id: string, at: number = Date.now()): void {
    this.db.prepare(`UPDATE sessions SET dismissed = 1, dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ?`).run(at, id);
  }

  undismiss(id: string): void {
    this.db.prepare(`UPDATE sessions SET dismissed = 0, dismissed_at = NULL WHERE id = ?`).run(id);
  }

  /**
   * 隐藏着、隐藏和最后一次活动都早于 before 的 head（没被 /clear 替换的行）：自动删除的候选（BTL-190 第 8 点）。
   * 终端是不是开着由调用方看。
   */
  listHiddenBefore(before: number): Session[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE dismissed = 1 AND replaced_by IS NULL AND COALESCE(dismissed_at, 0) < ?1 AND ${RECENCY} < ?1
         ORDER BY id`,
      )
      .all(before) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /**
   * 对话另存要读的 head（UI 重做第 4 层）：没被替换、Shipherd 开的或已认领到 ticket / feature / Shipherd 总控、
   * 不是复盘分析、不是以前的 epic session（BTL-246 去掉了，没有页面能看）、since 之后有活动。recordHeadless 记的行是 discovered 且没有归属，不会被选中。
   */
  listConvTargets(sinceMs: number): Session[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE replaced_by IS NULL AND lesson_run_id IS NULL AND epic_id IS NULL
           AND (origin = '${LEGACY_ORIGIN}' OR ticket_key IS NOT NULL OR feature_id IS NOT NULL OR shipherd = 1)
           AND ${RECENCY} >= ?
         ORDER BY id`,
      )
      .all(sinceMs) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** 这个 head 的整条链：head 自己和所有沿 replaced_by 走到它的旧 id（/clear、compact 之前的段）。 */
  chainOf(headId: string): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE chain(id) AS (
           SELECT id FROM sessions WHERE id = ?
           UNION SELECT s.id FROM sessions s JOIN chain c ON s.replaced_by = c.id
         )
         SELECT id FROM chain`,
      )
      .all(headId) as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * 删掉一整条链（BTL-190 第 8 点）：只删 head 的话，前一段的 replaced_by 被清掉，会作为一个没隐藏的 session 重新出现在列表里。
   * 合并总控里还没通知到这些 id 的等待者一起删掉：session 不在了，没有地方递。返回删掉的 id（不存在的 head 返回 []）。
   * transcript、handoff、用量这些只记着 session id 的历史不动。
   */
  deleteChain(headId: string): string[] {
    const ids = this.chainOf(headId);
    if (ids.length === 0) return [];
    withTransaction(this.db, () => {
      for (const id of ids) {
        this.db.prepare(`DELETE FROM merge_waiters WHERE session_id = ? AND notified_at IS NULL`).run(id);
        // 这个 session 的「待你决定」和汇报（BTL-190 第 2+3 点）一起删掉。
        this.db.prepare(`DELETE FROM inbox_items WHERE session_id = ?`).run(id);
        this.delete(id);
      }
    });
    return ids;
  }

  /** 最早的 Shipherd session（复盘分析的除外）的创建时间；没有为 null。度量的基线截止点（ws-h）。 */
  firstShipherdCreatedAt(): number | null {
    const r = this.db.prepare(`SELECT MIN(created_at) AS at FROM sessions WHERE origin = '${LEGACY_ORIGIN}' AND lesson_run_id IS NULL`).get() as { at: number | null } | undefined;
    return r?.at ?? null;
  }

  setOrigin(id: string, origin: SessionOrigin): void {
    this.db.prepare(`UPDATE sessions SET origin = ? WHERE id = ?`).run(originToDb(origin), id);
  }

  /** 删除一行；指向它的 replaced_by 一并清掉，免得前一个 session 被当成“已替换”而从列表里消失。 */
  delete(id: string): void {
    this.roots.clear();
    withTransaction(this.db, () => {
      this.db.prepare(`UPDATE sessions SET replaced_by = NULL WHERE replaced_by = ?`).run(id);
      this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
    });
    this.forgotten.add(id);
    if (this.forgotten.size > FORGOTTEN_LIMIT) this.forgotten.delete(this.forgotten.values().next().value as string);
  }

  /** Shipherd 自己的 headless 运行产生的 session：记成已忽略，磁盘扫描永远不会把它列进“未认领”。 */
  recordHeadless(id: string, cwd: string, at: number): void {
    // 只有这次调用新插入的行才忽略；已有的行（真实 session）绝不动。
    if (this.insertIfAbsent({ id, ticketKey: null, cwd, origin: "discovered", lastActivityAt: at, createdAt: at })) this.dismiss(id);
  }

  /** 沿 replaced_by 链走到最新的 session（/clear、compact 会产生新 id）。 */
  /** 这个 id 所在链最早的那一段（成本熔断按它记一个 session 的花费，换新、换模型都不变）；不认识为 null。 */
  rootOf(id: string): string | null {
    const head = this.head(id);
    if (!head) return null;
    const row = this.db
      .prepare(
        `WITH RECURSIVE chain(id, depth) AS (
           SELECT id, 0 FROM sessions WHERE id = ?
           UNION SELECT s.id, c.depth + 1 FROM sessions s JOIN chain c ON s.replaced_by = c.id WHERE c.depth < ${ROOT_MAX_DEPTH}
         )
         SELECT id FROM chain ORDER BY depth DESC, id LIMIT 1`,
      )
      .get(head.id) as { id: string } | undefined;
    return row?.id ?? head.id;
  }

  /** 一次查完一批 id 的链根（视图每次刷新都要算，不能每行一条递归查询）；不认识的 id 映射到它自己。 */
  rootsOf(ids: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    const missing: string[] = [];
    for (const id of ids) {
      const r = this.roots.get(id);
      if (r === undefined) missing.push(id);
      else out.set(id, r);
    }
    if (missing.length === 0) return out;
    for (const [id, r] of this.walkRoots(missing)) {
      out.set(id, r);
      this.roots.set(id, r);
    }
    if (this.roots.size > ROOTS_MEMO_MAX) this.roots.clear();
    return out;
  }

  private walkRoots(ids: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.db
      .prepare(
        `WITH RECURSIVE chain(start, id, depth) AS (
           SELECT value, value, 0 FROM json_each(?)
           UNION SELECT c.start, s.id, c.depth + 1 FROM sessions s JOIN chain c ON s.replaced_by = c.id WHERE c.depth < ${ROOT_MAX_DEPTH}
         )
         SELECT start, id FROM chain ORDER BY start, depth DESC, id`,
      )
      .all(JSON.stringify(ids)) as { start: string; id: string }[];
    for (const r of rows) if (!out.has(r.start)) out.set(r.start, r.id);
    return out;
  }

  /**
   * 沿 replaced_by 走到最新的那个（一路 /clear、resume 下来的）。一次递归查询（BTL-298）：原来每一跳读一次，
   * 用了很久的总控链有几十上百跳，看板拼一次要对每个 PR、每个开着的终端各走一遍。下一个不在库里时停在最后一个在的；
   * 坏数据成了环时走到回到环上之前为止。
   */
  head(id: string): Session | null {
    const row = this.db
      .prepare(
        `WITH RECURSIVE chain(id, next, path, depth) AS (
           SELECT id, replaced_by, ',' || id || ',', 0 FROM sessions WHERE id = ?
           UNION ALL
           SELECT s.id, s.replaced_by, c.path || s.id || ',', c.depth + 1 FROM chain c JOIN sessions s ON s.id = c.next
           WHERE c.depth < ${ROOT_MAX_DEPTH} AND instr(c.path, ',' || s.id || ',') = 0
         )
         SELECT * FROM sessions WHERE id = (SELECT id FROM chain ORDER BY depth DESC LIMIT 1)`,
      )
      .get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }
}
