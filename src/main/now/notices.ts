import type { AvailabilityView } from "../../shared/availability";
import type { CiUndelivered, NowNotice } from "../../shared/types";
import type { CommentsWaiting } from "../../shared/loop";
import type { StackNoticeInfo } from "../../shared/stacks";

/** 「现在」页顶上的提醒：Claude 限额、模型路由的撞限和降级、共享 MCP 起不来。 */
export function buildNotices(i: {
  availability: AvailabilityView;
  routing?: { limited: string[]; fallbacks: number } | null;
  sharedMcpError?: string | null;
}): NowNotice[] {
  const { current, retryAt } = i.availability;
  const out: NowNotice[] = [];
  // 只有撞限出这条；模型不可用（state 是 model_unavailable）不算撞限。
  if (current !== null && i.availability.state === "limited") out.push({ kind: "claude_limited", hit: current, retryAt });
  if (i.routing) out.push({ kind: "routing", limited: i.routing.limited, fallbacks: i.routing.fallbacks });
  if (i.sharedMcpError) out.push({ kind: "shared_mcp_failed", error: i.sharedMcpError });
  return out;
}

/** 递不出去的 CI 结论（工作流 W）：每条一个提醒，点开去 ticket（有要递给的 session 就打开它）。 */
export function ciNotices(list: CiUndelivered[], title: (ticketKey: string) => string | null): NowNotice[] {
  return list.map((ci) => ({ kind: "ci_undelivered" as const, ci, title: title(ci.ticketKey), target: { page: "ticket" as const, key: ci.ticketKey, sessionId: ci.sessionId } }));
}

/** 评论闭环（工作流 I）：等你看的、该送没送出去的评论，每个 PR 一条，点开去 ticket。 */
export function commentNotices(list: CommentsWaiting[], title: (ticketKey: string) => string | null): NowNotice[] {
  return list.map((w) => ({ kind: "comments_waiting" as const, waiting: w, title: title(w.ticketKey), target: { page: "ticket" as const, key: w.ticketKey, sessionId: null } }));
}

/** 栈的提醒（工作流 K）：有 ticket 的层带上「打开 ticket」。 */
export function stackNotices(list: StackNoticeInfo[]): NowNotice[] {
  return list.map((n) => ({ kind: "stack" as const, stack: n, target: n.ticketKey ? { page: "ticket" as const, key: n.ticketKey, sessionId: null } : null }));
}

/**
 * 「现在」页和「谁该动」看板共用的那一份 Shipherd 提醒：每个来源一项、都是必填的（index.ts 里漏接一个来源是类型错误），
 * 按这个顺序排。
 */
export interface NoticeSources {
  built: NowNotice[];
  ci: NowNotice[];
  comments: NowNotice[];
  stack: NowNotice[];
  /** 总控替你答了的（BTL-269 A2）。 */
  behalf: NowNotice[];
  /** 信息流转（BTL-272）：要你点头的、已同步的、没处理完的、到了每天上限的。 */
  infoflow: NowNotice[];
}
const NOTICE_ORDER: readonly (keyof NoticeSources)[] = ["built", "ci", "comments", "stack", "behalf", "infoflow"];
export function collectNotices(s: NoticeSources): NowNotice[] {
  return NOTICE_ORDER.flatMap((k) => s[k]);
}
