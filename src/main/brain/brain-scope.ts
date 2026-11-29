import { featureScope, ticketScope, WORKSPACE_SCOPE } from "../../shared/memory";

/**
 * 账本的范围（设计 §2.1）：global、epic:<id>（内部叫 feature）、ticket:<key>，加上范围目录里的 product:<id> 和 repo:<slug>。
 * StateCore 的 scope 名字不变（workspace、feature:<id>、ticket:<key>），两边在这里互相换。
 * 旧 epic 层的 StateCore scope（epic:<旧 id>，BTL-246 去掉了）不进账本：它的笔记早就抄进了各 epic 的存档，从存档回填。
 */
export const GLOBAL_SCOPE = "global";
export const brainTicketScope = (key: string): string => `ticket:${key}`;
export const brainEpicScope = (featureId: number): string => `epic:${featureId}`;

/** StateCore scope → 账本范围；不进账本的为 null。 */
export function brainScopeOf(statecoreScope: string): string | null {
  if (statecoreScope === WORKSPACE_SCOPE) return GLOBAL_SCOPE;
  if (statecoreScope.startsWith("ticket:") && statecoreScope.length > "ticket:".length) return statecoreScope;
  const m = /^feature:(\d+)$/.exec(statecoreScope);
  return m ? brainEpicScope(Number(m[1])) : null;
}

/** 账本范围 → 它在 StateCore 里的 scope；只在账本里的（product、repo）为 null。 */
export function statecoreScopeOf(scope: string): string | null {
  if (scope === GLOBAL_SCOPE) return WORKSPACE_SCOPE;
  if (scope.startsWith("ticket:") && scope.length > "ticket:".length) return ticketScope(scope.slice("ticket:".length));
  const m = /^epic:(\d+)$/.exec(scope);
  return m ? featureScope(Number(m[1])) : null;
}
