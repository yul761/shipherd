import { createHash } from "node:crypto";
import { normalizeBody, stripVariant } from "../../shared/memory";
import { maskSecrets } from "../infoflow/secrets";
import type { BrainDb } from "./brain-db";
import { BRAIN_INDEX_VERSION, BrainDirectory, brainIndexText, toScopeRow, type ScopeDbRow } from "./brain-search";
import type { BrainKind } from "../../shared/brain";

export type { BrainKind } from "../../shared/brain";
export type BrainSpeaker = "user" | "agent" | "shipherd";
/**
 * 从哪来：infoflow 抽的要点；statecore 是在 StateCore 某个 scope 里看到的笔记（模型 remember 的、Shipherd 同步的、启动时回填的）；
 * archive 是 epic 记忆存档里的；handoff、report 是交接和汇报；brain 是 session 用 brain_remember 直接写进账本的（第 2 步，不进 StateCore）。
 */
export type BrainOrigin = "infoflow" | "statecore" | "archive" | "handoff" | "report" | "remember" | "brain";
export type BrainStatus = "active" | "superseded" | "retracted";

export interface NewBrainEntry {
  /** 账本的范围：global | epic:<id> | ticket:<key>（见 brain-scope.ts）。 */
  scope: string;
  kind: BrainKind;
  /** 原文；写入前一律打码。 */
  text: string;
  speaker: BrainSpeaker;
  sourceSession?: string | null;
  sourceTicket?: string | null;
  sourceEpic?: number | null;
  origin: BrainOrigin;
  /** 在来源里的标识：同一个 (origin, originRef) 只记一次，重放、重启不重复写。 */
  originRef: string;
  /** 说这话的时间（毫秒）。 */
  saidAt: number;
  /** 在 StateCore 里对应的那条笔记的原文（打码前）：只存它的哈希，用来和 StateCore 对上。 */
  note?: string | null;
  factKey?: string | null;
  /** 要点是 high 的（第 3 步：总控摘要里有它就叫醒关着的总控）。 */
  important?: boolean;
  /** 摘要起点以前就在 StateCore 里的历史（回填、对账读进来的，不是哪个 session 这次写的）：总控的摘要不推（见 history_seq）。 */
  history?: boolean;
}

/** recentActive 的一行。 */
export type RecentEntry = Pick<BrainEntry, "id" | "scope" | "kind" | "origin" | "text" | "sourceSession" | "sourceEpic"> & { important: boolean; seq: number; history: boolean };

export interface BrainEntry {
  id: number;
  scope: string;
  kind: BrainKind;
  text: string;
  speaker: BrainSpeaker;
  sourceSession: string | null;
  sourceTicket: string | null;
  sourceEpic: number | null;
  origin: BrainOrigin;
  originRef: string;
  saidAt: number;
  storedAt: number;
  status: BrainStatus;
  supersededBy: number | null;
  supersedeReason: string | null;
  /** 最近一次状态变化（新记、作废、撤回）的时间：第 3 步给总控的变化流按它取。 */
  changedAt: number;
  noteKey: string | null;
  factKey: string | null;
  /** 最近一次变化的序号（第 3 步）：每次新记、认领、作废、撤回都取一个更大的，总控的游标按它走。 */
  seq: number;
  important: boolean;
  /** 现在这个状态是读进来的历史（之后再变过就不是了）。 */
  history: boolean;
}

/** 一个总控角色（epic:<id>、shipherd）的游标：送到了哪个序号；seenAt 是送到的那份摘要算出来的时间。 */
export interface BrainCursor {
  seq: number;
  seenAt: number;
}

export interface BrainScopeRow {
  scope: string;
  kind: "global" | "epic" | "ticket" | "product" | "repo";
  label: string | null;
  /** 属于哪些产品（product:<id>，没归进产品的仓库是 repo:<slug>，还没读到仓库身份的是 repo:?）。 */
  productIds: string[];
  epicId: number | null;
  ticketStatus: string | null;
}

interface Row {
  id: number;
  scope: string;
  kind: BrainKind;
  text: string;
  speaker: BrainSpeaker;
  source_session: string | null;
  source_ticket: string | null;
  source_epic: number | null;
  origin: BrainOrigin;
  origin_ref: string;
  said_at: number;
  stored_at: number;
  status: BrainStatus;
  superseded_by: number | null;
  supersede_reason: string | null;
  changed_at: number;
  note_key: string | null;
  fact_key: string | null;
  seq: number;
  important: number;
  history_seq: number | null;
}

const toEntry = (r: Row): BrainEntry => ({
  id: Number(r.id),
  scope: r.scope,
  kind: r.kind,
  text: r.text,
  speaker: r.speaker,
  sourceSession: r.source_session,
  sourceTicket: r.source_ticket,
  sourceEpic: r.source_epic === null ? null : Number(r.source_epic),
  origin: r.origin,
  originRef: r.origin_ref,
  saidAt: Number(r.said_at),
  storedAt: Number(r.stored_at),
  status: r.status,
  supersededBy: r.superseded_by === null ? null : Number(r.superseded_by),
  supersedeReason: r.supersede_reason,
  changedAt: Number(r.changed_at),
  noteKey: r.note_key,
  factKey: r.fact_key,
  seq: Number(r.seq),
  important: Number(r.important) === 1,
  history: r.history_seq !== null && Number(r.history_seq) === Number(r.seq),
});

/**
 * 笔记原文 → 对照用的 key：按 StateCore 的去重规则规范化后取哈希（原文可能有没打码的密钥，不能原样存）。
 * 写入时加的「 #2」区分后缀不算：要点记的是原来那句，StateCore 里存的是带后缀的那句，两边要对得上。
 */
export function noteKey(text: string): string {
  return createHash("sha256").update(normalizeBody(stripVariant(text))).digest("hex").slice(0, 32);
}

/** brain_remember 认重复用的键：只做规范化，不去掉末尾的 #数字（那是原话的一部分，比如 issue #12，不是 StateCore 的变体后缀）。 */
export function bodyKey(text: string): string {
  return createHash("sha256").update(normalizeBody(text)).digest("hex").slice(0, 32);
}

/** 账本的读写。只有主进程用；node:sqlite 是同步的，每个方法本身就是一次完整的读改写，不跨 await。 */
export class BrainStore {
  /** 有了变化（新记、认领、作废、撤回）就调：总控摘要按它重算（第 3 步）。在写入事务里调，只能排个定时器，不能读写库。 */
  onChange: (() => void) | null = null;

  constructor(
    private readonly db: BrainDb,
    private readonly now: () => number,
  ) {
    this.ensureIndex();
  }

  /** 下一次变化的序号。只有主进程写库、node:sqlite 是同步的：取号和写入之间不会插进别的写。 */
  private nextSeq(): number {
    return Number((this.db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM entries`).get() as { n: number }).n);
  }

  private changed(): void {
    try {
      this.onChange?.();
    } catch {
      // 只是排定时器；出错也不能让写入回滚。
    }
  }

  /**
   * 全文索引（entries_fts）是从 entries 派生的：每次打开都对齐一遍。分词规则的版本变了就整个重建；没变就只补缺的
   * （比如上次写入条目后、写索引前进程没了，或者第 2 步之前就记下的条目）。
   */
  ensureIndex(): void {
    this.tx(() => {
      const rebuild = this.meta("fts_version") !== BRAIN_INDEX_VERSION;
      if (rebuild) this.db.exec(`DELETE FROM entries_fts`);
      const rows = this.db
        .prepare(rebuild ? `SELECT id, text FROM entries` : `SELECT id, text FROM entries WHERE id NOT IN (SELECT rowid FROM entries_fts)`)
        .all() as { id: number; text: string }[];
      const put = this.db.prepare(`INSERT INTO entries_fts (rowid, terms) VALUES (?, ?)`);
      for (const r of rows) put.run(r.id, brainIndexText(r.text));
      if (rebuild) this.setMeta("fts_version", BRAIN_INDEX_VERSION);
    });
  }

  private index(id: number, text: string): void {
    this.db.prepare(`DELETE FROM entries_fts WHERE rowid = ?`).run(id);
    this.db.prepare(`INSERT INTO entries_fts (rowid, terms) VALUES (?, ?)`).run(id, brainIndexText(text));
  }

  /** 所有写入都走这里：打码、按 (origin, originRef) 只记一次。返回这一条（已经有的就是原来那条）和是不是这次新记的。 */
  record(e: NewBrainEntry): { entry: BrainEntry; created: boolean } {
    const now = this.now();
    const seq = this.nextSeq();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO entries (scope, kind, text, speaker, source_session, source_ticket, source_epic, origin, origin_ref,
           said_at, stored_at, status, changed_at, note_key, fact_key, seq, seq_at, important, history_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.scope, e.kind, maskSecrets(e.text), e.speaker, e.sourceSession ?? null, e.sourceTicket ?? null, e.sourceEpic ?? null, e.origin, e.originRef,
        e.saidAt, now, now, e.note ? noteKey(e.note) : null, e.factKey ?? null, seq, now, e.important ? 1 : 0, e.history ? seq : null,
      );
    const entry = this.byOrigin(e.origin, e.originRef);
    if (!entry) throw new Error(`brain: entry ${e.origin}:${e.originRef} not found after insert`);
    const created = Number(res.changes) > 0;
    // 索引的是打过码的原文（和 entries.text 一样），查不出密钥。
    if (created) {
      this.index(entry.id, entry.text);
      this.changed();
    }
    return { entry, created };
  }

  get(id: number): BrainEntry | null {
    const r = this.db.prepare(`SELECT * FROM entries WHERE id = ?`).get(id) as Row | undefined;
    return r ? toEntry(r) : null;
  }

  byOrigin(origin: BrainOrigin, ref: string): BrainEntry | null {
    const r = this.db.prepare(`SELECT * FROM entries WHERE origin = ? AND origin_ref = ?`).get(origin, ref) as Row | undefined;
    return r ? toEntry(r) : null;
  }

  /** 这个范围里还有效的，最新的在前。 */
  active(scope: string): BrainEntry[] {
    return (this.db.prepare(`SELECT * FROM entries WHERE scope = ? AND status = 'active' ORDER BY said_at DESC, id DESC`).all(scope) as unknown as Row[]).map(toEntry);
  }

  /** 这个范围里对应这条 StateCore 笔记的、还有效的那条（factKey 或原文对得上，取最新的）。 */
  activeNote(scope: string, m: { note?: string; factKey?: string }): BrainEntry | null {
    const key = m.note !== undefined ? noteKey(m.note) : null;
    const r = this.db
      .prepare(
        `SELECT * FROM entries WHERE scope = ? AND status = 'active' AND ((? IS NOT NULL AND fact_key = ?) OR (? IS NOT NULL AND note_key = ?))
         ORDER BY said_at DESC, id DESC LIMIT 1`,
      )
      .get(scope, m.factKey ?? null, m.factKey ?? null, key, key) as Row | undefined;
    return r ? toEntry(r) : null;
  }

  /** 这个范围里对上这条笔记（factKey 或原文）的最近一次变化的条目，不管现在是什么状态。 */
  lastNote(scope: string, m: { note?: string; factKey?: string }): BrainEntry | null {
    const key = m.note !== undefined ? noteKey(m.note) : null;
    const r = this.db
      .prepare(
        `SELECT * FROM entries WHERE scope = ? AND ((? IS NOT NULL AND fact_key = ?) OR (? IS NOT NULL AND note_key = ?))
         ORDER BY changed_at DESC, id DESC LIMIT 1`,
      )
      .get(scope, m.factKey ?? null, m.factKey ?? null, key, key) as Row | undefined;
    return r ? toEntry(r) : null;
  }

  setFactKey(id: number, factKey: string): void {
    this.db.prepare(`UPDATE entries SET fact_key = ? WHERE id = ? AND (fact_key IS NULL OR fact_key <> ?)`).run(factKey, id, factKey);
  }

  /**
   * 一条从 StateCore 看到的笔记后来才知道是哪条要点写的（先对过 scope、要点才记进来）：补上要点带来的种类、说话人、来源和时间，
   * 来源改成 infoflow。没有对上的（不是 statecore 来的、已经不是 active）返回 false。
   */
  adopt(id: number, e: NewBrainEntry): boolean {
    const res = this.db
      .prepare(
        `UPDATE entries SET kind = ?, text = ?, speaker = ?, source_session = ?, source_ticket = ?, source_epic = ?, origin = ?, origin_ref = ?, said_at = ?,
           important = ?, seq = ?, seq_at = ?
         WHERE id = ? AND origin = 'statecore' AND status = 'active'
           AND NOT EXISTS (SELECT 1 FROM entries WHERE origin = ? AND origin_ref = ?)`,
      )
      .run(
        e.kind, maskSecrets(e.text), e.speaker, e.sourceSession ?? null, e.sourceTicket ?? null, e.sourceEpic ?? null, e.origin, e.originRef, e.saidAt,
        e.important ? 1 : 0, this.nextSeq(), this.now(), id, e.origin, e.originRef,
      );
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.index(id, maskSecrets(e.text));
      this.changed();
    }
    return changed;
  }

  /** old 被 by 取代（还是 active 才改）。history：这次取代本身也是回填读到的历史（StateCore 里早就换了说法），摘要不推。 */
  supersede(oldId: number, byId: number, reason: string, o: { history?: boolean } = {}): boolean {
    if (oldId === byId) return false;
    const seq = this.nextSeq();
    const res = this.db
      .prepare(`UPDATE entries SET status = 'superseded', superseded_by = ?, supersede_reason = ?, changed_at = ?, seq = ?, seq_at = ?, history_seq = ? WHERE id = ? AND status = 'active'`)
      .run(byId, reason, this.now(), seq, this.now(), o.history ? seq : null, oldId);
    const changed = Number(res.changes) > 0;
    if (changed) this.changed();
    return changed;
  }

  /** 撤回（用户撤销、模型 forget）：还是 active 才改。 */
  /**
   * at：撤回实际发生的时间（模型 forget 的 hook 时间），对账时拿它和之后又记的时间比先后；不给就是现在。
   * 变化的序号和 seq_at 照样取现在：at 可能比这条记下的时间还早，总控的游标按序号走，不会因为它「发生得早」就漏掉。
   */
  retract(id: number, reason: string, at: number = this.now()): boolean {
    const res = this.db
      .prepare(`UPDATE entries SET status = 'retracted', supersede_reason = ?, changed_at = ?, seq = ?, seq_at = ? WHERE id = ? AND status = 'active'`)
      .run(reason, at, this.nextSeq(), this.now(), id);
    const changed = Number(res.changes) > 0;
    if (changed) this.changed();
    return changed;
  }

  // ---- 总控的游标（第 3 步）----

  /** since 以后记下、现在还有效的这几种条目（去重用）。history：回填读到的历史（摘要从不推）。 */
  recentActive(since: number, kinds: readonly BrainKind[]): RecentEntry[] {
    const rows = this.db
      .prepare(`SELECT id, scope, kind, origin, text, source_session, source_epic, important, seq, history_seq FROM entries WHERE status = 'active' AND stored_at >= ? AND kind IN (${kinds.map(() => "?").join(",")})`)
      .all(since, ...kinds) as unknown as { id: number; scope: string; kind: BrainKind; origin: BrainOrigin; text: string; source_session: string | null; source_epic: number | null; important: number; seq: number; history_seq: number | null }[];
    return rows.map((r) => ({
      id: Number(r.id), scope: r.scope, kind: r.kind, origin: r.origin, text: r.text, sourceSession: r.source_session,
      sourceEpic: r.source_epic === null ? null : Number(r.source_epic), important: Number(r.important) === 1,
      seq: Number(r.seq), history: r.history_seq !== null && Number(r.history_seq) === Number(r.seq),
    }));
  }

  /** 现在最大的变化序号（没有条目为 0）。 */
  maxSeq(): number {
    return Number((this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS n FROM entries`).get() as { n: number }).n);
  }

  /**
   * 一个新角色从哪开始收：它的第一个总控建起来之前（at 之前）最后一次变化的序号，不早于摘要开始的那一刻（digest_from，见 startDigests）。
   * 之后又变过的条目当前的 seq 会更大，算出来的只会偏早（多送几条），不会漏；回填写进来的历史按 history_seq 跳过。
   */
  baselineSeq(at: number): number {
    const before = Number((this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS n FROM entries WHERE seq_at < ?`).get(at) as { n: number }).n);
    return Math.max(before, Number(this.meta("digest_from") ?? 0));
  }

  /** 修复版（BTL-283）的摘要起点定下了没有。 */
  digestsStarted(): boolean {
    return this.meta("digest_started") !== null;
  }

  /** 摘要起点定下的那一刻（毫秒）：StateCore 里在这之前就有的笔记是历史。还没定的返回 null。 */
  digestsStartedAt(): number | null {
    const v = this.meta("digest_started");
    return v === null ? null : Number(v);
  }

  /**
   * 启动时、回填开始以前调一次：总控的摘要从现在账本的末尾开始（digest_from 改成当前最大的序号）。之后从 StateCore 读进来的、
   * 在这一刻以前就有的笔记（回填、对账读到的历史）按条标成 history（见 history_seq），不靠序号挡；这之后 session 和 Shipherd 新写的照常推。
   * 4.4.0 的账本是新建的（4.3.0 没有账本），迁移算出的 digest_from 是 0，历史是之后才回填进来的，没有 history 标记：4.4.0 给总控建的游标都在 0。
   * 这时还停在旧起点、从没往前走过的游标（seq 不超过旧的 digest_from）一起挪到末尾；往前走过的（送出过摘要的）不动，它后面的照常送。
   * 只做一次，返回这次做了没有。
   */
  startDigests(): boolean {
    const started = this.tx(() => {
      if (this.digestsStarted()) return false;
      const end = this.maxSeq();
      const from = Number(this.meta("digest_from") ?? 0);
      const now = this.now();
      this.db.prepare(`UPDATE cursors SET seq = ?, seen_at = MAX(seen_at, ?), updated_at = ? WHERE seq <= ? AND seq < ?`).run(end, now, now, from, end);
      this.setMeta("digest_from", String(end));
      this.setMeta("digest_started", String(now));
      return true;
    });
    if (started) this.changed();
    return started;
  }

  /**
   * 对账先把一条 StateCore 笔记记进来、还不知道是谁写的，之后才对上写它的那次 remember（同一轮并行 remember 了几条，
   * 第一次对账就读到了后面几条）：补上来源和说的时间。不算一次新变化（序号不变，见过它的总控不会再看一遍），
   * 但排着的摘要要重算（说不定是收件的总控自己写的）；当成历史记进来的除外（见上面）。已经有来源的不改。
   */
  claimSource(id: number, src: { sourceSession: string; sourceTicket: string | null; sourceEpic: number | null; saidAt: number }): boolean {
    // 先被当成历史记进来的（StateCore 没给时间、或者时钟对不上）：摘要一直跳过它，谁都没见过；现在知道是 session 新写的，取一个新序号，照常推。
    const seq = this.nextSeq();
    const res = this.db
      .prepare(
        `UPDATE entries SET source_session = ?, source_ticket = ?, source_epic = ?, said_at = ?,
           seq_at = CASE WHEN history_seq = seq THEN ? ELSE seq_at END, seq = CASE WHEN history_seq = seq THEN ? ELSE seq END, history_seq = NULL
         WHERE id = ? AND source_session IS NULL AND origin = 'statecore'`,
      )
      .run(src.sourceSession, src.sourceTicket, src.sourceEpic, src.saidAt, this.now(), seq, id);
    const changed = Number(res.changes) > 0;
    if (changed) this.changed();
    return changed;
  }

  cursor(role: string): BrainCursor | null {
    const r = this.db.prepare(`SELECT seq, seen_at FROM cursors WHERE role = ?`).get(role) as { seq: number; seen_at: number } | undefined;
    return r ? { seq: Number(r.seq), seenAt: Number(r.seen_at) } : null;
  }

  /** 第一次见到这个角色时记下起点（已经有了不动）。返回现在的游标。 */
  ensureCursor(role: string, c: BrainCursor): BrainCursor {
    this.db.prepare(`INSERT OR IGNORE INTO cursors (role, seq, seen_at, updated_at) VALUES (?, ?, ?, ?)`).run(role, c.seq, c.seenAt, this.now());
    return this.cursor(role) as BrainCursor;
  }

  /** 送到了一份摘要：游标只往前走（晚到的旧摘要不往回拨）。返回动了没有。 */
  advanceCursor(role: string, c: BrainCursor): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO cursors (role, seq, seen_at, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(role) DO UPDATE SET seq = excluded.seq, seen_at = MAX(seen_at, excluded.seen_at), updated_at = excluded.updated_at WHERE excluded.seq > cursors.seq`,
      )
      .run(role, c.seq, c.seenAt, this.now());
    return Number(res.changes) > 0;
  }

  /** 只读的查询（摘要按 brain-search 的同一套规则取变化）。 */
  read<T>(fn: (db: BrainDb) => T): T {
    return fn(this.db);
  }

  /** 在一个事务里做完（读、判断、写之间不让别的写插进来）。 */
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  count(scope?: string): number {
    const r = (scope === undefined
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE status = 'active'`).get()
      : this.db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE status = 'active' AND scope = ?`).get(scope)) as { n: number };
    return Number(r.n);
  }

  /** 范围目录写一行；内容没变的不写（updated_at 不动）。返回是否改了。 */
  upsertScope(row: BrainScopeRow): boolean {
    const products = JSON.stringify([...row.productIds].sort());
    const old = this.scopeRow(row.scope);
    if (old && old.kind === row.kind && old.label === row.label && JSON.stringify([...old.productIds].sort()) === products && old.epicId === row.epicId && old.ticketStatus === row.ticketStatus) {
      return false;
    }
    this.db
      .prepare(
        `INSERT INTO scopes (scope, kind, label, product_ids, epic_id, ticket_status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET kind = excluded.kind, label = excluded.label, product_ids = excluded.product_ids,
           epic_id = excluded.epic_id, ticket_status = excluded.ticket_status, updated_at = excluded.updated_at`,
      )
      .run(row.scope, row.kind, row.label, products, row.epicId, row.ticketStatus, this.now());
    return true;
  }

  scopeRow(scope: string): BrainScopeRow | null {
    const r = this.db.prepare(`SELECT * FROM scopes WHERE scope = ?`).get(scope) as ScopeDbRow | undefined;
    return r ? toScopeRow(r) : null;
  }

  /** 范围目录（brain_remember 判断写到哪一层；和 MCP 进程里查询用的是同一份读法）。 */
  directory(): BrainDirectory {
    return BrainDirectory.read(this.db);
  }

  scopeNames(): string[] {
    return (this.db.prepare(`SELECT scope FROM scopes ORDER BY scope`).all() as { scope: string }[]).map((r) => r.scope);
  }

  meta(key: string): string | null {
    const r = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined;
    return r ? r.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }

  /** 源数据里已经没有的范围（产品删了、仓库不再出现）：从目录里删掉。条目不动。 */
  dropScopes(scopes: readonly string[]): void {
    const del = this.db.prepare(`DELETE FROM scopes WHERE scope = ?`);
    for (const s of scopes) del.run(s);
  }
}
