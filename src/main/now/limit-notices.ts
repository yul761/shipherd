import type { NowNotice } from "../../shared/types";
import type { LimitCard, LimitSession } from "../routing/limit-reporter";
import type { SwitchRecord } from "../routing/session-switch";

/** 把「额度用完」的卡片和换模型的记录并进提醒（BTL-312）。有那张卡时不再出通用的「Claude 撞限」：同一件事只说一次。 */
export function withLimitNotices(card: LimitCard | null, switches: SwitchRecord[], session: (id: string) => LimitSession | null, notices: NowNotice[]): NowNotice[] {
  const blocked: NowNotice[] = card
    ? [{ kind: "limit_blocked", models: card.models, titles: card.sessions.map((s) => s.title), sessionIds: card.sessions.map((s) => s.id), resetsAt: card.resetsAt, at: card.at, target: card.sessions[0]!.target }]
    : [];
  const switched = switches.flatMap((r): NowNotice[] => {
    const s = session(r.sessionId);
    return s ? [{ kind: "model_switched", sessionId: r.sessionId, title: s.title, from: r.from, to: r.to, at: r.at, coordinator: s.coordinator, target: s.target }] : [];
  });
  return [...blocked, ...(card ? notices.filter((n) => n.kind !== "claude_limited") : notices), ...switched];
}
