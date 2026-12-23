/**
 * 总控是一个角色（「这个 epic 的总控」「全局总控」），不是某个 session id（BTL-313）：用户换一个总控对话，发给总控的
 * 东西要跟着到现在这个。哪个是现任在这里判断，寄信、汇报、界面标记都用同一个规则。
 */
import { roleOfSession } from "../brain/brain-digest";
import type { Session } from "../../shared/types";
import type { SessionsRepo } from "../db/sessions-repo";

export interface CoordinatorDeps {
  sessions: Pick<SessionsRepo, "get" | "rootOf" | "listFeatureCoordinators" | "listShipherd">;
  /** 这个 head 开着的终端 id；没有为 null。 */
  termOf(headId: string): string | null;
  /** 休眠着（终端是 Shipherd 为了省内存关的）：照样算在用。 */
  hibernated(headId: string): boolean;
  /** 用户上一次往这个终端里打字的时间；没打过是 0。 */
  lastUserInputAt(termId: string): number;
}

/**
 * 现任总控的 head；这个角色没有总控为 null。开着（或休眠着）的里面，用户最近打过字的、或者最近新开的那个。
 * 「新开」按整条链最早那段的时间算：换新（/clear）不让旧总控插到后开的前面。一个开着的都没有时，取最近在用的、
 * Shipherd 开的那个。
 */
export function currentCoordinator(d: CoordinatorDeps, role: string): Session | null {
  const rows = role === "shipherd" ? d.sessions.listShipherd() : d.sessions.listFeatureCoordinators(Number(role.slice("epic:".length)));
  const all = rows.filter((s) => !s.replacedBy && !s.dismissed && roleOfSession(s) === role);
  let best: { s: Session; score: number; open: boolean } | null = null;
  for (const s of all) {
    const term = d.termOf(s.id);
    if (term === null && !d.hibernated(s.id)) continue;
    const root = d.sessions.rootOf(s.id);
    const born = (root === null ? null : d.sessions.get(root)?.createdAt) ?? s.createdAt;
    const open = term !== null;
    const score = Math.max(term === null ? 0 : d.lastUserInputAt(term), born);
    // 开着的一定排在休眠的前面。
    if (best === null || (open === best.open ? score > best.score : open)) best = { s, score, open };
  }
  return best?.s ?? all.find((s) => s.origin === "shipherd") ?? all[0] ?? null;
}

/**
 * 寄给 to 的总控邮件现在该给谁（信箱的 successor）：to 担着哪个总控角色，这个角色现任是谁。to 不是总控、或者现任就是它，
 * 返回 null。/resume 到别的对话时链头不是总控了，按原来那一段算。
 */
export function roleSuccessor(sessions: Pick<SessionsRepo, "get" | "head">, current: (role: string) => Session | null, to: string): string | null {
  const head = sessions.head(to);
  const role = roleOfSession(sessions.get(to)) ?? roleOfSession(head);
  if (!role) return null;
  const next = current(role);
  return next && next.id !== head?.id ? next.id : null;
}
