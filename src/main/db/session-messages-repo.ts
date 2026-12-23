import type { MailboxAttempt, MailboxBlockReason, MessageKind, MessageStatus } from "../../shared/types";
import type { Db } from "./database";

/** 信箱里的一条消息（BTL-245）。时间都是毫秒。 */
export interface SessionMessage {
  id: string;
  kind: MessageKind;
  /** 发送方 session 的 head；Shipherd 自己发的（回答、评论）为 null。 */
  fromSession: string | null;
  /** 排队那一刻接收方的 head：送的时候按 head 链找最新的。 */
  toSession: string;
  featureId: number | null;
  body: string;
  interrupt: boolean;
  ref: string | null;
  meta: unknown;
  status: MessageStatus;
  via: "hook" | "input" | null;
  expectsReply: boolean;
  baseReplyId: string | null;
  replyText: string | null;
  queuedAt: number;
  deliveredAt: number | null;
  repliedAt: number | null;
  /** 上一次试着送时挡住它的原因（BTL-269）；没挡过、送到了为 null。 */
  blockedReason: MailboxBlockReason | null;
  /** 这个原因从什么时候开始。 */
  blockedSince: number | null;
  /** 给发件的总控发「还没送到」回执的时间；没发过为 null。 */
  stuckReceiptAt: number | null;
  /** 试着送了几次（BTL-279）：每次 flush 看过它、直接输入过它都算一次。送到后留着。 */
  attempts: number;
  /** 最后一次尝试的时间；没试过为 null。 */
  lastAttemptAt: number | null;
  /** 最后一次尝试的结果：挡住它的原因，或者直接输入的结果（recheck：粘贴前复查没过；exited：终端退出了）。 */
  lastAttempt: MailboxAttempt | null;
}

export type NewSessionMessage = Pick<SessionMessage, "id" | "kind" | "fromSession" | "toSession" | "featureId" | "body" | "queuedAt"> &
  Partial<Pick<SessionMessage, "interrupt" | "ref" | "meta" | "expectsReply">>;

interface Row {
  id: string;
  kind: MessageKind;
  from_session: string | null;
  to_session: string;
  feature_id: number | bigint | null;
  body: string;
  interrupt: number | bigint;
  ref: string | null;
  meta: string | null;
  status: MessageStatus;
  via: "hook" | "input" | null;
  expects_reply: number | bigint;
  base_reply_id: string | null;
  reply_text: string | null;
  queued_at: number | bigint;
  delivered_at: number | bigint | null;
  replied_at: number | bigint | null;
  blocked_reason: MailboxBlockReason | null;
  blocked_since: number | bigint | null;
  stuck_receipt_at: number | bigint | null;
  attempts: number | bigint;
  last_attempt_at: number | bigint | null;
  last_attempt: MailboxAttempt | null;
}

const num = (v: number | bigint | null): number | null => (v === null ? null : Number(v));

function parseMeta(s: string | null): unknown {
  if (s === null) return null;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
}

/** 删掉了的原因（BTL-315 的 cost_paused）：老行里还有，读出来当没有。 */
const known = <T extends string>(v: T | null): T | null => ((v as string | null) === "cost_paused" ? null : v);

const toMessage = (r: Row): SessionMessage => ({
  id: r.id, kind: r.kind, fromSession: r.from_session, toSession: r.to_session, featureId: num(r.feature_id), body: r.body,
  interrupt: Number(r.interrupt) === 1, ref: r.ref, meta: parseMeta(r.meta), status: r.status, via: r.via, expectsReply: Number(r.expects_reply) === 1,
  baseReplyId: r.base_reply_id, replyText: r.reply_text, queuedAt: Number(r.queued_at), deliveredAt: num(r.delivered_at), repliedAt: num(r.replied_at),
  blockedReason: known(r.blocked_reason), blockedSince: num(r.blocked_since), stuckReceiptAt: num(r.stuck_receipt_at),
  attempts: Number(r.attempts), lastAttemptAt: num(r.last_attempt_at), lastAttempt: known(r.last_attempt),
});

/** 界面上的范围：Shipherd 总控发出或收到的（给它的 session id 们），或者一个 feature 的。 */
export type MessageFilter = { sessions: string[] } | { featureId: number };

export class SessionMessagesRepo {
  constructor(private readonly db: Db) {}

  /**
   * 排一条。带 ref、同一个 ref 已经有一条在排队时不新加：换成新的正文、meta 和 interrupt（回答改了、评论又多了一条），返回那一条的 id。
   */
  enqueue(m: NewSessionMessage): { id: string; replaced: boolean } {
    if (m.ref) {
      const old = this.db.prepare(`SELECT id FROM session_messages WHERE ref = ? AND status = 'queued'`).get(m.ref) as { id: string } | undefined;
      if (old) {
        this.db
          .prepare(`UPDATE session_messages SET body = ?, meta = ?, interrupt = ?, to_session = ? WHERE id = ?`)
          .run(m.body, m.meta === undefined ? null : JSON.stringify(m.meta), m.interrupt ? 1 : 0, m.toSession, old.id);
        return { id: old.id, replaced: true };
      }
    }
    this.db
      .prepare(
        `INSERT INTO session_messages (id, kind, from_session, to_session, feature_id, body, interrupt, ref, meta, expects_reply, queued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id, m.kind, m.fromSession, m.toSession, m.featureId, m.body, m.interrupt ? 1 : 0, m.ref ?? null,
        m.meta === undefined ? null : JSON.stringify(m.meta), m.expectsReply ? 1 : 0, m.queuedAt,
      );
    return { id: m.id, replaced: false };
  }

  get(id: string): SessionMessage | null {
    const r = this.db.prepare(`SELECT * FROM session_messages WHERE id = ?`).get(id) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  /** 这个 ref 正在排队的那一条；没有为 null。 */
  queuedByRef(ref: string): SessionMessage | null {
    const r = this.db.prepare(`SELECT * FROM session_messages WHERE ref = ? AND status = 'queued'`).get(ref) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  /** 撤回还在排队的那一条（来源那边已经没什么可送的了）；返回撤回的 id，没有为 null。 */
  withdraw(ref: string): string | null {
    const r = this.db.prepare(`DELETE FROM session_messages WHERE ref = ? AND status = 'queued' RETURNING id`).get(ref) as { id: string } | undefined;
    return r?.id ?? null;
  }

  /** 全部在排队的，先排的在前。读全部正文和 meta：只给诊断、一次性的对账用；定时跑的用下面按收件人、按 ref 前缀查的（BTL-305）。 */
  queued(): SessionMessage[] {
    return (this.db.prepare(`SELECT * FROM session_messages WHERE status = 'queued' ORDER BY queued_at, rowid`).all() as unknown as Row[]).map(toMessage);
  }

  /** 排着的消息的收件人（排队那一刻的 head），不重复（BTL-305：只走 (status, to_session) 索引，不读正文）。 */
  queuedRecipients(): string[] {
    return (this.db.prepare(`SELECT DISTINCT to_session FROM session_messages WHERE status = 'queued'`).all() as { to_session: string }[]).map((r) => r.to_session);
  }

  /** 排给这几个 session id 的，先排的在前（BTL-305：一个 head 只读它自己的）。 */
  queuedTo(ids: readonly string[]): SessionMessage[] {
    if (ids.length === 0) return [];
    return (
      this.db
        .prepare(`SELECT * FROM session_messages WHERE status = 'queued' AND to_session IN (SELECT value FROM json_each(?)) ORDER BY queued_at, rowid`)
        .all(JSON.stringify(ids)) as unknown as Row[]
    ).map(toMessage);
  }

  /** 排着的、ref 以 prefix: 开头的那些 ref，先排的在前（只读 ref，走 ref 的索引）。 */
  queuedRefs(prefix: string): string[] {
    const lo = `${prefix}:`;
    // ':' 的下一个字符是 ';'：[prefix:, prefix;) 正好是以 prefix: 开头的全部，不受 LIKE 通配符影响。
    const hi = `${prefix};`;
    return (
      this.db
        .prepare(`SELECT ref FROM session_messages WHERE ref >= ? AND ref < ? AND status = 'queued' ORDER BY queued_at, rowid`)
        .all(lo, hi) as { ref: string }[]
    ).map((r) => r.ref);
  }

  /** 排着的、ref 以 prefix: 开头的整条消息，先排的在前。 */
  queuedWithRefPrefix(prefix: string): SessionMessage[] {
    return (
      this.db
        .prepare(`SELECT * FROM session_messages WHERE ref >= ? AND ref < ? AND status = 'queued' ORDER BY queued_at, rowid`)
        .all(`${prefix}:`, `${prefix};`) as unknown as Row[]
    ).map(toMessage);
  }

  /** 排着的、有发件 session、种类在 kinds 里、还没发过「还没送到」回执、被挡着的（BTL-305：回执只看这些，不读全部）。 */
  queuedReceiptCandidates(kinds: readonly MessageKind[]): SessionMessage[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM session_messages WHERE status = 'queued' AND from_session IS NOT NULL AND stuck_receipt_at IS NULL AND blocked_reason IS NOT NULL
             AND kind IN (SELECT value FROM json_each(?)) ORDER BY queued_at, rowid`,
        )
        .all(JSON.stringify(kinds)) as unknown as Row[]
    ).map(toMessage);
  }

  /** 送到了，记下怎么送的和送到时目标最后一条回复的 id。只从 queued 改；改了返回 true。 */
  delivered(id: string, o: { at: number; via: "hook" | "input"; toSession: string; baseReplyId: string | null }): boolean {
    const r = this.db
      .prepare(`UPDATE session_messages SET status = 'delivered', delivered_at = ?, via = ?, to_session = ?, base_reply_id = ?, blocked_reason = NULL, blocked_since = NULL WHERE id = ? AND status = 'queued'`)
      .run(o.at, o.via, o.toSession, o.baseReplyId, id);
    return Number(r.changes) > 0;
  }

  /**
   * 记下挡住这几条（还在排队的）的原因：原因没变的不动（blocked_since 留着原因开始的时间），变了换成新原因和 at；reason 为 null 清掉。
   * 返回原因真的变了的那几条的 id。
   */
  setBlocked(ids: string[], reason: MailboxBlockReason | null, at: number): string[] {
    if (ids.length === 0) return [];
    // 一条语句改完（BTL-305：原来每条一次 UPDATE，几百条排着的每个 tick 都要跑一遍）。返回的顺序和传进来的一样。
    const rows = this.db
      .prepare(
        `UPDATE session_messages SET blocked_reason = ?, blocked_since = ?
           WHERE id IN (SELECT value FROM json_each(?)) AND status = 'queued' AND blocked_reason IS NOT ? RETURNING id`,
      )
      .all(reason, reason === null ? null : at, JSON.stringify(ids), reason) as { id: string }[];
    const changed = new Set(rows.map((r) => r.id));
    return ids.filter((id) => changed.has(id));
  }

  /** 这几条（还在排队的）试过一次送（BTL-279）：次数加一，记下时间和结果。已经送到的不动。 */
  attempted(ids: string[], at: number, result: MailboxAttempt): void {
    if (ids.length === 0) return;
    this.db
      .prepare(`UPDATE session_messages SET attempts = attempts + 1, last_attempt_at = ?, last_attempt = ? WHERE id IN (SELECT value FROM json_each(?)) AND status = 'queued'`)
      .run(at, result, JSON.stringify(ids));
  }

  /** 这几条（还排着的）改投给 to（BTL-279：收件的总控关了、另一个接替了它）：挡住的原因清掉，按新收件人重新判断。 */
  readdress(ids: string[], to: string): void {
    if (ids.length === 0) return;
    this.db
      .prepare(`UPDATE session_messages SET to_session = ?, blocked_reason = NULL, blocked_since = NULL WHERE id IN (SELECT value FROM json_each(?)) AND status = 'queued'`)
      .run(to, JSON.stringify(ids));
  }

  /** 这几条（还排着的）的「还没送到」回执撤回了：清掉记号，按现在的原因重发。 */
  clearStuckReceipt(ids: string[]): void {
    if (ids.length === 0) return;
    this.db.prepare(`UPDATE session_messages SET stuck_receipt_at = NULL WHERE id IN (SELECT value FROM json_each(?)) AND status = 'queued'`).run(JSON.stringify(ids));
  }

  /** 记下已经给这几条发过「还没送到」的回执。 */
  setStuckReceipt(ids: string[], at: number): void {
    if (ids.length === 0) return;
    this.db.prepare(`UPDATE session_messages SET stuck_receipt_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND stuck_receipt_at IS NULL`).run(at, JSON.stringify(ids));
  }

  /** 送到了、还在等回复的（送到不早于 since）。 */
  awaitingReply(since: number): SessionMessage[] {
    return (
      this.db
        .prepare(`SELECT * FROM session_messages WHERE status = 'delivered' AND expects_reply = 1 AND delivered_at >= ? ORDER BY delivered_at, id`)
        .all(since) as unknown as Row[]
    ).map(toMessage);
  }

  /** 拿到回复。只从 delivered 改；改了返回 true。 */
  replied(id: string, reply: { text: string; at: number }): boolean {
    const r = this.db.prepare(`UPDATE session_messages SET status = 'replied', reply_text = ?, replied_at = ? WHERE id = ? AND status = 'delivered'`).run(reply.text, reply.at, id);
    return Number(r.changes) > 0;
  }

  /** BTL-316 去掉了约定广播和要点这两种横向推送：升级前排着还没送的撤掉（送达过的历史不动）。返回撤了几条。 */
  withdrawSideways(): number {
    return Number(this.db.prepare(`DELETE FROM session_messages WHERE status = 'queued' AND kind IN ('convention', 'fact')`).run().changes);
  }

  /** 排队早于 before 的都删掉（还在排队的也删：目标一个月都没再打开）。返回删了几行。 */
  prune(before: number): number {
    return Number(this.db.prepare(`DELETE FROM session_messages WHERE queued_at < ?`).run(before).changes);
  }

  /** 不分范围的最近几条，新的在前（诊断导出，BTL-279）。 */
  recentAll(limit: number): SessionMessage[] {
    return (this.db.prepare(`SELECT * FROM session_messages ORDER BY queued_at DESC, id DESC LIMIT ?`).all(limit) as unknown as Row[]).map(toMessage);
  }

  /** 最近的几条，新的在前。 */
  recent(filter: MessageFilter, limit: number): SessionMessage[] {
    if ("featureId" in filter) {
      return (
        this.db.prepare(`SELECT * FROM session_messages WHERE feature_id = ? ORDER BY queued_at DESC, id DESC LIMIT ?`).all(filter.featureId, limit) as unknown as Row[]
      ).map(toMessage);
    }
    if (filter.sessions.length === 0) return [];
    const marks = filter.sessions.map(() => "?").join(", ");
    return (
      this.db
        .prepare(`SELECT * FROM session_messages WHERE from_session IN (${marks}) OR to_session IN (${marks}) ORDER BY queued_at DESC, id DESC LIMIT ?`)
        .all(...filter.sessions, ...filter.sessions, limit) as unknown as Row[]
    ).map(toMessage);
  }
}
