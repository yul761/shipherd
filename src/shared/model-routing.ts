import type { LimitKind } from "./availability";

/** 后台调用的任务 id（记用量、挑模型用）。 */
export type TaskId = "needs_you" | "stuck_judge" | "conv_qa" | "conv_relay" | "handoff" | "feature_summary" | "comment_classify" | "ci_classify" | "permission_profile" | "independent_review";

/** 这个任务用的模型：模型别名；null 是用户默认模型（不传 --model）；"session" 是沿用被 fork 的 session 自己的模型（换模型会让 prompt 缓存整个失效）。 */
export const TASK_MODELS: Readonly<Record<TaskId, string | null>> = {
  needs_you: "haiku", stuck_judge: "haiku", conv_qa: "haiku", conv_relay: "haiku",
  handoff: "session", feature_summary: "session",
  comment_classify: null, ci_classify: null, permission_profile: null,
  // 独立审查（BTL-325）：最高档，再按默认模型设置压低。
  independent_review: "opus",
};

const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,99}$/;
/** 能交给 --model 的名字：字母数字开头，只含 . _ - : / @ [ ]，最长 100。 */
export function isModelName(v: unknown): v is string {
  return typeof v === "string" && MODEL_NAME_RE.test(v);
}

/** 交互 session 撞限的提示（session 行和「现在」页）。 */
export interface SessionLimitView {
  /** 有值：这一行是“换过模型”的记录（model 是换之前的），不是撞限提示。 */
  switched?: { to: string; at: number };
  sessionId: string;
  model: string | null;
  kind: LimitKind;
  message: string;
  at: number;
  resetsAt: number | null;
  /** 「换下一个继续」会换成的模型；没有可换的为 null。 */
  next: string | null;
  switching: boolean;
}

/** sessions:switchModel 的结果。 */
export type SwitchModelResult =
  | { ok: true; model: string; termId: string }
  | { ok: false; reason: "no_session" | "no_next" | "busy" | "still_running" | "open_failed"; detail?: string };
