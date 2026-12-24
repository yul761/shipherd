import type { UsageRow } from "../db/usage-repo";
import { jobOf, type UsageReport } from "../handoff/headless-exec";

/**
 * 一次 headless 运行（handoff、feature 汇总、卡住判断）的用量行。
 * 带任务 id；costUsd 只要给了就写。传的是这一轮自己的（runUsd 只给准数、取不到就是 null），不是 CLI 的累计 total。
 */
export function headlessUsageRow({ runId, label, at, model, usage, task, costUsd, ticketKey }: UsageReport): UsageRow {
  return {
    messageId: `headless:${runId}`, sessionId: null, agentId: null, source: "headless", job: jobOf(label), at, model, ...usage, ticketKey: ticketKey ?? null,
    context: usage.input + usage.cacheWrite5m + usage.cacheWrite1h + usage.cacheRead,
    ...(task !== undefined && { task }),
    ...((task !== undefined || costUsd !== undefined) && { costUsd: costUsd ?? null }),
  };
}
