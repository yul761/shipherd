// 预审和复盘停用（BTL-308 的内部开关 SHIPHERD_REVIEW_LESSONS 关着）时，界面上的几张清单里哪些项不列。
// 开关在一次运行里不变（preload 启动时读环境变量），调用方传 reviewLessonsUi()。
import type { BgKind } from "../../shared/background";
import type { ExternalActionKind } from "../../shared/external";
import type { TaskId } from "../../shared/model-routing";

/** 设置 › 花费与后台 › 后台任务种类：复盘的三种、检查回测和预审。回测跟着复盘一起停（主进程不注册它的 handler）。 */
export const REVIEW_LESSONS_BG_KINDS: readonly BgKind[] = ["lesson_analyze", "lesson_backfill", "lesson_admission", "backtest", "pre_review"];

/** 设置 › 模型路由 › 任务：复盘分析的各步、从规矩起草检查、回测判定、预审和它的证据核实、简报。 */
export const REVIEW_LESSONS_TASKS: readonly TaskId[] = [
  "lesson_analyze", "lesson_enrich", "lesson_cluster", "lesson_conflict", "lesson_clarity", "lesson_sample_review", "lesson_classify", "lesson_merge",
  "check_draft", "backtest_judge", "pre_review", "evidence_verify", "pr_brief",
];

export const bgKindShown = (kind: string, reviewLessons: boolean): boolean => reviewLessons || !(REVIEW_LESSONS_BG_KINDS as readonly string[]).includes(kind);
export const routingTaskShown = (task: string, reviewLessons: boolean): boolean => reviewLessons || !(REVIEW_LESSONS_TASKS as readonly string[]).includes(task);

/** 「复盘与规矩」页的标签。开关打开时全有，第一个「规矩」是默认的。 */
export const LESSONS_PAGE_TABS = ["lessons", "wizard", "calibration", "checks", "baselines", "batches", "io"] as const;
export type LessonsPageTab = (typeof LESSONS_PAGE_TABS)[number];

/**
 * 开关关着时这一页只留和复盘、规矩无关的：检查、仓库现状、导入导出。
 * 规矩、初始化向导、校准、批次（规矩的批量改动）都是规矩那一套，不列。
 */
const BARE_PAGE_TABS: readonly LessonsPageTab[] = ["checks", "baselines", "io"];

export const lessonsPageTabs = (reviewLessons: boolean): readonly LessonsPageTab[] => (reviewLessons ? LESSONS_PAGE_TABS : BARE_PAGE_TABS);

/** 设置 › 对外动作：预审停用时没有简报，「把简报贴进 PR 描述」不列；别的对外动作照常。 */
export const externalActionShown = (kind: ExternalActionKind, reviewLessons: boolean): boolean => reviewLessons || kind !== "pr_brief_post";
