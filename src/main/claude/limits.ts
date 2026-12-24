import type { LimitHit, LimitKind } from "../../shared/availability";
import { classifyDetailed, type DetailedHit } from "../routing/rules";

export { RESET_MAX_AHEAD_MS, RESET_PAST_SLACK_MS, resolveReset } from "../routing/rules";

export function isPauseKind(k: LimitKind): boolean {
  return k === "usage_limit" || k === "rate_limit" || k === "overloaded";
}

/** 归类一段报错（规则在 routing/rules.ts）；认不出返回 null。 */
export function classifyLimit(i: { text: string; apiStatus: number | null; now: number; timeZone?: string }): LimitHit | null {
  return classifyLimitDetailed(i)?.hit ?? null;
}

/** 同 classifyLimit，另外带上是不是账号级。 */
export function classifyLimitDetailed(i: { text: string; apiStatus: number | null; now: number; timeZone?: string }): DetailedHit | null {
  return classifyDetailed(i);
}
