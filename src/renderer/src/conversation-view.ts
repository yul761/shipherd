// 对话 tab 的纯函数：把对话消息、汇报、换新分隔线排成一条时间线，以及各种状态的文案。
import { TASK_LIMIT } from "../../shared/control";
import type { ConvMessage, ConvPage, DevSendBlock } from "../../shared/conversation";
import type { InboxItemView } from "../../shared/types";
import type { UiStrings } from "./strings";

export type ConvFilter = "all" | "search";
export type TimelineItem =
  | { kind: "msg"; key: string; msg: ConvMessage }
  | { kind: "sep"; key: string; at: number; sessionId: string }
  | { kind: "report"; key: string; report: InboxItemView };
export interface TimelineInput {
  messages: ConvMessage[]; refreshMarks: ConvPage["refreshMarks"]; convHasMore: boolean;
  reports: InboxItemView[]; reportsHasMore: boolean;
}

/** 同一时间的排法：消息，再汇报，最后分隔线。 */
const RANK: Record<TimelineItem["kind"], number> = { msg: 0, report: 1, sep: 2 };

function timeOf(i: TimelineItem): number {
  switch (i.kind) {
    case "msg": return i.msg.at;
    case "sep": return i.at;
    case "report": return i.report.createdAt;
  }
}

const byTime = (a: TimelineItem, b: TimelineItem) => timeOf(a) - timeOf(b) || RANK[a.kind] - RANK[b.kind];

/**
 * 从旧到新。
 * 分页的截断线：两边（消息和汇报）都还有更早的时，取两者最早时间里较晚的那个为界，比它早的消息、汇报、分隔线先不显示。
 * 同一轮的几条 assistant 消息这里不合并（msg 项只带一条消息），由渲染的组件按 turnId 合。
 */
export function buildTimeline(i: TimelineInput): TimelineItem[] {
  // 没有更早页的一边是完整的，不拦；还有更早页的一边，以它已载入的最早一条为界。
  const bounds: number[] = [];
  if (i.convHasMore && i.messages.length) bounds.push(Math.min(...i.messages.map((m) => m.at)));
  if (i.reportsHasMore && i.reports.length) bounds.push(Math.min(...i.reports.map((r) => r.createdAt)));
  const cut = bounds.length ? Math.max(...bounds) : null;

  const items: TimelineItem[] = [
    ...i.messages.map((msg): TimelineItem => ({ kind: "msg", key: `m${msg.id}`, msg })),
    ...i.reports.map((report): TimelineItem => ({ kind: "report", key: `r${report.id}`, report })),
    ...i.refreshMarks.map((m): TimelineItem => ({ kind: "sep", key: `s${m.at}-${m.sessionId}`, at: m.at, sessionId: m.sessionId })),
  ];
  return items.filter((x) => cut === null || timeOf(x) >= cut).sort(byTime);
}

export type TurnBlock =
  | { kind: "turn"; key: string; msgs: ConvMessage[] }
  | { kind: "item"; item: TimelineItem };

/** 把紧挨着、turnId 相同的 assistant 消息并成一块；汇报、分隔线、用户消息都会打断。 */
export function turnBlocks(items: TimelineItem[]): TurnBlock[] {
  const out: TurnBlock[] = [];
  for (const it of items) {
    if (it.kind === "msg" && it.msg.role === "assistant") {
      const last = out[out.length - 1];
      if (last && last.kind === "turn" && last.msgs[0].turnId === it.msg.turnId) { last.msgs.push(it.msg); continue; }
      out.push({ kind: "turn", key: it.key, msgs: [it.msg] });
    } else out.push({ kind: "item", item: it });
  }
  return out;
}

export function sendBlockText(r: DevSendBlock, t: UiStrings): string {
  return t.conv.block[r];
}

/** 排进信箱以后给用户的一句话（BTL-248）：停着的马上送进去，不用提示；在忙、关着的说一下什么时候送到。 */
export function queuedText(state: "busy" | "idle" | "closed", t: UiStrings): string | null {
  return state === "idle" ? null : t.conv.queued[state];
}

export interface ConvLoaded { messages: ConvMessage[]; refreshMarks: ConvPage["refreshMarks"]; hasMore: boolean }

const byAtId = <T extends { id: number }>(at: (x: T) => number) => (a: T, b: T) => at(a) - at(b) || a.id - b.id;

/** 按 id 合并（新取的那份盖住旧的），按时间从旧到新排。 */
function unionById<T extends { id: number }>(cur: T[], next: T[], at: (x: T) => number): T[] {
  const m = new Map(cur.map((x) => [x.id, x]));
  for (const x of next) m.set(x.id, x);
  return [...m.values()].sort(byAtId(at));
}

/** 合并后的 hasMore：第一页、往前翻的一页说了算；往前翻却一条新的都没有（游标那条没了，服务端又给了最新一页）就到头了，不然会一直重复翻同一页。 */
function nextHasMore<T extends { id: number }>(cur: { hasMore: boolean } | null, loaded: readonly T[], page: { hasMore: boolean }, pageItems: readonly T[], older: boolean): boolean {
  if (cur === null) return page.hasMore;
  if (!older) return cur.hasMore;
  const have = new Set(loaded.map((x) => x.id));
  return page.hasMore && pageItems.some((x) => !have.has(x.id));
}

/**
 * 把新取的一页对话并进已经载入的：按 id 去重。older 为 true 时这一页是往前翻的（before 是已载入最早那条的 id），
 * 还有没有更早的跟它走（一条新的都没有就算到头）；重取最新一页时已载入的更早部分不动，hasMore 不变（第一页除外）。
 */
export function mergeConvPage(cur: ConvLoaded | null, page: ConvPage, older: boolean): ConvLoaded {
  const marks = new Map([...(cur?.refreshMarks ?? []), ...page.refreshMarks].map((m) => [`${m.at}-${m.sessionId}`, m]));
  return {
    messages: unionById(cur?.messages ?? [], page.messages, (m) => m.at),
    refreshMarks: [...marks.values()].sort((a, b) => a.at - b.at),
    hasMore: nextHasMore(cur, cur?.messages ?? [], page, page.messages, older),
  };
}

export interface ReportsLoaded { reports: InboxItemView[]; hasMore: boolean }

/** 同 mergeConvPage，汇报这一路（inbox:reports 的 before 也是 id）。 */
export function mergeReportPage(cur: ReportsLoaded | null, page: ReportsLoaded, older: boolean): ReportsLoaded {
  return { reports: unionById(cur?.reports ?? [], page.reports, (r) => r.createdAt), hasMore: nextHasMore(cur, cur?.reports ?? [], page, page.reports, older) };
}

/**
 * 输入框能不能发：空白不能发；太长不能发（不偷偷截断），max 是给人看的上限。
 * 跟 IPC 校验一样算：按原文长度 ≤ TASK_LIMIT。
 */
export function draftCheck(text: string): { blank: boolean; over: boolean; max: number } {
  return { blank: text.trim().length === 0, over: text.length > TASK_LIMIT, max: TASK_LIMIT };
}

/**
 * 对话 tab 选中哪个 session：当前选的还在列表里就不动（默认的那个变了也不跟着跳）；不在了才回到默认。
 * 列表是空的（还没取到、或者只有一个不出切换条）也不动。
 */
export function keepSelection(current: string, sessions: readonly { id: string }[], fallback: string): string {
  if (sessions.length === 0 || sessions.some((s) => s.id === current)) return current;
  return fallback;
}

/** 只认最后一次发出去的请求：每次 next() 拿一个检查函数，之后再 next() 过，之前的就过期了。 */
export function latestOnly(): () => () => boolean {
  let seq = 0;
  return () => {
    const mine = ++seq;
    return () => mine === seq;
  };
}
