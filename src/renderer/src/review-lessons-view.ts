// 预审和复盘停用（BTL-308 的内部开关 SHIPHERD_REVIEW_LESSONS 关着）时，界面上的几张清单里哪些项不列。
// 开关在一次运行里不变（preload 启动时读环境变量），调用方传 reviewLessonsUi()。
import type { BgKind } from "../../shared/background";
import type { TaskId } from "../../shared/model-routing";

/** 设置 › 花费与后台 › 后台任务种类：复盘的三种和预审。检查回测（backtest）不属于预审复盘，留着。 */
export const REVIEW_LESSONS_BG_KINDS: readonly BgKind[] = ["lesson_analyze", "lesson_backfill", "lesson_admission", "pre_review"];

/** 设置 › 模型路由 › 任务：复盘分析的各步、从规矩起草检查、预审和它的证据核实、简报。 */
export const REVIEW_LESSONS_TASKS: readonly TaskId[] = [
  "lesson_analyze", "lesson_enrich", "lesson_cluster", "lesson_conflict", "lesson_clarity", "lesson_sample_review", "lesson_classify", "lesson_merge",
  "check_draft", "pre_review", "evidence_verify", "pr_brief",
];

export const bgKindShown = (kind: string, reviewLessons: boolean): boolean => reviewLessons || !(REVIEW_LESSONS_BG_KINDS as readonly string[]).includes(kind);
export const routingTaskShown = (task: string, reviewLessons: boolean): boolean => reviewLessons || !(REVIEW_LESSONS_TASKS as readonly string[]).includes(task);
