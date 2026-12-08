// 线程池的请求表（BTL-301）：「请求名 → (ctx, 参数) => 结果」。
// 规矩：
//   - 只读。ctx.db 在线程里是只读连接（openReadOnly），线程池不可用时 client.ts 在主线程的连接上跑同一个函数，结果一样。
//   - 参数和结果只用能 JSON 序列化的值（不传类、函数、Map、Set、Date、undefined 字段），照进程间 RPC 信封（src/shared/rpc.ts）。
//   - repo 每次请求现建，不跨请求留缓存：线程看不到主线程那边的作废（SessionsRepo 的链根、按表代数戳的缓存都是按实例的）。
//   - 不 import electron（BTL-310 要把它搬进核心进程；workpool-graph.test.ts 查）。
import type { Db } from "../db/database";
import { MergeGateRepo } from "../db/merge-gate-repo";
import { MetricsRepo } from "../db/metrics-repo";
import { SessionsRepo } from "../db/sessions-repo";
import { UsageRepo } from "../db/usage-repo";
import { computeRollup, type RollupComputed, type RollupInput } from "../metrics/rollup";
import { summarizeUsage } from "../usage/usage-summary";
import type { UsageSummary } from "../../shared/types";

export interface QueryCtx {
  db: Db;
}

/** 用量页的汇总：sinceMs 之后的用量；session 是总控的算 coordinator。 */
export function usageSummaryOf(db: Db, sinceMs: number): UsageSummary {
  const sessions = new SessionsRepo(db);
  return summarizeUsage(new UsageRepo(db).since(sinceMs), (id) => (id && sessions.get(id)?.coordinator ? "coordinator" : "ticket"), sinceMs);
}

export const QUERIES = {
  /** 度量汇总（每小时一次，整窗 400 天重算；主线程上一次约 230 ms）。 */
  "metrics.rollup": (c: QueryCtx, input: RollupInput): RollupComputed =>
    computeRollup({ db: c.db, repo: new MetricsRepo(c.db), holds: new MergeGateRepo(c.db) }, input),
  /** 用量页（一次约 50–90 ms：七天的用量逐行读）。 */
  "usage.summary": (c: QueryCtx, a: { since: number }): UsageSummary => usageSummaryOf(c.db, a.since),
} satisfies Record<string, (c: QueryCtx, args: never) => unknown>;

export type QueryName = keyof typeof QUERIES;
export type QueryArgs<N extends QueryName> = Parameters<(typeof QUERIES)[N]>[1];
export type QueryResult<N extends QueryName> = ReturnType<(typeof QUERIES)[N]>;

export const isQueryName = (name: unknown): name is QueryName => typeof name === "string" && Object.prototype.hasOwnProperty.call(QUERIES, name);

/** 在给定的连接上跑一个请求（线程里和主线程的兜底都走这里）。 */
export function runQuery<N extends QueryName>(ctx: QueryCtx, name: N, args: QueryArgs<N>): QueryResult<N> {
  return (QUERIES[name] as (c: QueryCtx, a: QueryArgs<N>) => QueryResult<N>)(ctx, args);
}
