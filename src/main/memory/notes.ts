import type { Handoff } from "../../shared/handoff";
import { noteBody, noteId, parseNote, sameBody, type ShipherdNote, type MemoryItem } from "../../shared/memory";
import type { HandoffRecord } from "../../shared/types";
import { currentLang } from "../i18n";

/** 一个 ticket scope 里 Shipherd 自己最多维护多少条：StateCore 每个 scope 的 notes 上限是 30（超出淘汰最旧的），给 Claude 自己的 remember 留 6 条。 */
export const SHIPHERD_NOTE_LIMIT = 24;

export function decisionNote(key: string, statement: string): ShipherdNote {
  return { kind: "decision", id: noteId(key), body: noteBody(statement) };
}

export type FullHandoff = HandoffRecord & { payload: Handoff };
export const isFull = (h: HandoffRecord): h is FullHandoff => h.payload !== null && h.trigger !== "refresh";

/**
 * 这个 ticket 在 StateCore 里应该有的 Shipherd 条目（设计文档 8.3）：
 * - 决策：所有有效的完整 handoff（不含早间刷新）里每个 key 最新的那句话，按最近一次变化从新到旧。
 * 正文为空的跳过；总数不超过 SHIPHERD_NOTE_LIMIT。handoffs 的顺序不限。
 * 以前版本写的 [followup:…] 不在里面（BTL-320 去掉了跟进），同步时被 forget。
 */
export function desiredNotes(handoffs: HandoffRecord[]): ShipherdNote[] {
  const decisions = new Map<string, { note: ShipherdNote; at: number }>();
  const full = handoffs.filter(isFull).sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  for (const h of full) {
    for (const d of h.payload.decisions) {
      const note = decisionNote(d.key, d.statement);
      if (!note.body) continue;
      const prev = decisions.get(note.id);
      // 同一句话在后面的 handoff 里重复出现，不算“变化”：保留它第一次出现的时间。
      if (prev && sameBody(prev.note.body, note.body)) continue;
      decisions.set(note.id, { note, at: h.createdAt });
    }
  }
  const decided = [...decisions.values()].sort((a, b) => b.at - a.at).map((d) => d.note);
  return decided.slice(0, SHIPHERD_NOTE_LIMIT);
}

/**
 * epic 记忆 handoff 里的「约定」（BTL-246 §5，以前写成 feature scope 的笔记）：最新一份有效汇总里的决策。
 * 汇总每次都重述整个 epic 的约定，所以只看最新那份。同一个 key 写了两次的，取后一句。
 */
export function featureDecisionNotes(decisions: { key: string; statement: string }[]): ShipherdNote[] {
  const byId = new Map<string, ShipherdNote>();
  for (const d of decisions) {
    const note = decisionNote(d.key, d.statement);
    if (note.body) byId.set(note.id, note);
  }
  return [...byId.values()].slice(0, SHIPHERD_NOTE_LIMIT);
}

export interface ReconcilePlan {
  /** 要 forget 的 factKey。 */
  forget: string[];
  /** 要写的条目（写的时候先试不带变体的前缀）；write.length 就是这次想新增的条数。 */
  write: ShipherdNote[];
}

/**
 * 现状（StateCore facts()）和期望之间的差异。只看 Shipherd 前缀的条目，Claude 自己写的一律不动。
 * 同一个条目：正文相同（宽松比较，任何变体后缀）的留一条，其余的 forget；正文变了就 forget 全部旧的、写新的。
 * 期望里已经没有的条目全部 forget。
 */
export function planReconcile(current: MemoryItem[], desired: ShipherdNote[]): ReconcilePlan {
  const byKey = new Map<string, { factKey: string; body: string }[]>();
  for (const it of current) {
    const p = parseNote(it.text);
    if (!p) continue;
    const key = `${p.kind}:${p.id}`;
    byKey.set(key, [...(byKey.get(key) ?? []), { factKey: it.factKey, body: p.body }]);
  }
  const plan: ReconcilePlan = { forget: [], write: [] };
  const wanted = new Set<string>();
  for (const n of desired) {
    const key = `${n.kind}:${n.id}`;
    if (wanted.has(key)) continue;
    wanted.add(key);
    const have = byKey.get(key) ?? [];
    const keep = have.find((h) => sameBody(h.body, n.body));
    for (const h of have) if (h !== keep) plan.forget.push(h.factKey);
    if (!keep) plan.write.push(n);
  }
  for (const [key, have] of byKey) if (!wanted.has(key)) for (const h of have) plan.forget.push(h.factKey);
  return plan;
}

/** StateCore 里交接的摘要（设计文档 8.3：summary = done_today），用当前语言。 */
export function handoffSummaryFor(p: Pick<Handoff, "status" | "done_today">): string {
  const done = p.done_today.map((s) => s.trim()).filter(Boolean);
  if (currentLang() === "en") return done.length ? `Status: ${p.status}. Done: ${done.join("; ")}` : `Status: ${p.status}.`;
  return done.length ? `状态：${p.status}。完成：${done.join("；")}` : `状态：${p.status}。`;
}
