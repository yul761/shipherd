import { z } from "zod";
import { TICKET_STATUSES } from "./types";

/**
 * 设计文档 5.3 节的 handoff schema。
 * 渲染进程只能 `import type` 这个文件里的类型，不要把 zod 打进渲染包。
 */

export const PrSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  state: z.enum(["open", "merged", "closed"]),
  review: z.enum(["pending", "changes_requested", "approved"]).nullable(),
});

export const JiraSchema = z.object({
  status: z.string(),
  subtasks: z.array(z.object({ key: z.string(), status: z.string() })),
});

export const HandoffSchema = z.object({
  ticket: z.string(),
  status: z.enum(TICKET_STATUSES),
  done_today: z.array(z.string()),
  next_steps: z.array(z.string()),
  blockers: z.array(z.string()),
  /** 这个 ticket 的所有 PR（多仓库 ticket 每个仓库一个）；没有就是 []。 */
  prs: z.array(PrSchema),
  jira: JiraSchema.nullable(),
  decisions: z.array(z.object({ key: z.string(), statement: z.string() })),
  learnings: z.array(z.string()),
  open_questions: z.array(z.string()),
});

/** feature 汇总（设计文档 2026-10-28）：总控 session + 下属 ticket 的 handoff 合成的整体进展。 */
export const FeatureHandoffSchema = z.object({
  /** 一段话：整体到哪了。去掉首尾空白后不能为空。 */
  summary: z.string().trim().min(1),
  /** 卡在哪；提到 ticket 时写 ticket 号。 */
  blockers: z.array(z.string()),
  /** ticket 必须是这个 feature 下的 ticket 号或 null；入库时规范化。 */
  next_steps: z.array(z.object({ ticket: z.string().nullable(), text: z.string() })),
  /** 跨 ticket 的约定，例如接口、错误码。 */
  decisions: z.array(z.object({ key: z.string(), statement: z.string() })),
  open_questions: z.array(z.string()),
});

/** 早间快速刷新只查 PR 和 tracker 状态（schema 的子集）。 */
export const RefreshSchema = z.object({
  status: z.enum(TICKET_STATUSES),
  prs: z.array(PrSchema),
  jira: JiraSchema.nullable(),
});

/**
 * 旧的 handoff（存下来的旧记录、旧版本 /handoff 命令的输出、改过的自定义 prompt）换成现在的写法，校验和读库之前都先过一遍：
 * - 1.1 之前只有一个 pr（null 或一个对象）：有 pr 没有 prs 时换成 prs（[] 或 [pr]）。
 * - status 是 merged_pending_followup（BTL-320 去掉了）：当 done。
 * 多出来的字段（以前的 followups）zod 校验时直接丢掉。
 */
export function upgradeLegacyHandoff(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  let o = v as Record<string, unknown>;
  if ("pr" in o && !("prs" in o)) {
    const { pr, ...rest } = o;
    o = { ...rest, prs: pr ? [pr] : [] };
  }
  return o.status === "merged_pending_followup" ? { ...o, status: "done" } : o;
}

export type Handoff = z.infer<typeof HandoffSchema>;
export type FeatureHandoff = z.infer<typeof FeatureHandoffSchema>;
export type Pr = z.infer<typeof PrSchema>;
export type RefreshResult = z.infer<typeof RefreshSchema>;
