import type { Turn } from "../../shared/turn";

export const TICKET_TABS = ["overview", "terminal", "conversation"] as const;
export type TicketTab = (typeof TICKET_TABS)[number];
export const SCOPE_TABS = ["overview", "control"] as const;
export type ScopeTab = (typeof SCOPE_TABS)[number];

/**
 * 从「去看看」进 ticket 页时落在哪个页签：要回答它、看它为什么卡住 -> conversation（对话 tab 里能看前因后果、能直接发话）；
 * agent 停了要看现场 -> terminal；其余都在概况里（要看 CI、评论、在等什么时滚到 PR 一节，landsOnPr）。
 */
export function landingTab(turn: Turn): TicketTab {
  switch (turn.owner) {
    case "you":
      switch (turn.kind) {
        case "answer":
        case "stuck":
          return "conversation";
        case "unattended":
          return turn.why === "agent_stopped" ? "terminal" : "overview";
        default:
          return "overview";
      }
    default:
      return "overview";
  }
}

/** 落在概况时要不要滚到 PR 一节。 */
export function landsOnPr(turn: Turn): boolean {
  return turn.owner === "external" || (turn.owner === "you" && turn.kind === "unattended" && turn.why !== "agent_stopped");
}
