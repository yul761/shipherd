// shipherd-sessions 的作用域和控制目录：Shipherd 写进 mcp 配置的环境变量（stdio 时）或共享 MCP 的路由（WS-M H）里的同一组变量。
import { HEADLESS_SESSION_PREFIX } from "../src/shared/hook-envelope";
import { envValue } from "../src/shared/legacy-env";
import { reviewLessonsEnabled } from "../src/shared/review-lessons-flag";
import type { SessionsServerOptions } from "./sessions-server";

/**
 * 从这组变量读出 SessionsServer 的选项；缺了必需的（作用域、两个控制目录）返回 null。
 * from 是调用者的 session id：stdio 时是 claude 传下来的 SHIPHERD_SESSION，共享 MCP 时由路由带着。headless 运行不算调用者。
 */
export function sessionsOptionsFromEnv(env: Record<string, string | undefined>, from = envValue(env, "SESSION")): SessionsServerOptions | null {
  const ticketKey = envValue(env, "TICKET") ?? "";
  // feature 总控（设计文档 2026-10-26）：SHIPHERD_FEATURE 是正整数。
  const featureRaw = envValue(env, "FEATURE") ?? "";
  const featureId = /^[1-9]\d{0,15}$/.test(featureRaw) ? Number(featureRaw) : null;
  // Shipherd 总控（BTL-190 第 5 点）：SHIPHERD_SCOPE=shipherd，全局一个，没有 ticket、feature。
  // 改名前写的 mcp 配置是 BUTLER_SCOPE=butler（TODO(5.0) 删）。
  const scopeVar = envValue(env, "SCOPE");
  const shipherd = scopeVar === "shipherd" || scopeVar === "butler";
  const requestsDir = envValue(env, "CONTROL_REQUESTS") ?? "";
  const resultsDir = envValue(env, "CONTROL_RESULTS") ?? "";
  if ((!shipherd && !ticketKey && featureId === null) || !requestsDir || !resultsDir) return null;
  const lang = envValue(env, "LANG") === "en" ? "en" : "zh";
  const scope = shipherd ? { shipherd: true as const } : featureId !== null ? { featureId } : { ticketKey };
  // 大脑账本（BTL-280 第 2 步）：改名之后才有，没有旧名字。
  const brainDb = env.SHIPHERD_BRAIN_DB?.trim() || undefined;
  // 预审和复盘与规矩（BTL-308）：Shipherd 只在 SHIPHERD_REVIEW_LESSONS=1 时把它写进配置，没有就是停用。
  return {
    scope, lang, from: from && !from.startsWith(HEADLESS_SESSION_PREFIX) ? from : null, requestsDir, resultsDir, ...(brainDb && { brainDb }),
    reviewLessons: reviewLessonsEnabled(env),
  };
}
