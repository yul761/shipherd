/**
 * 预审和复盘（复盘与规矩）的内部开关（BTL-308）：用户觉得没效果、只是给 PR 多一步，先整体停用，默认关。
 * 关着时：预审一次都不排、不跑，也没有哪里再等预审（合并检查、工作流程、就绪度、栈、「可以合了」）；工作流程里的 pre_review 步骤当作跳过；
 * 复盘分析、补跑、准入、合并建议、归原则都不跑；规矩不再写进 session 说明；界面和 MCP 工具里看不到入口。
 * 库里的设置值（preReviewEnabled、lessons* 这些）和数据（预审记录、规矩、复盘运行）都不改不删，只是当成关。
 * 开发或想拿回来时用 SHIPHERD_REVIEW_LESSONS=1 启动打开，行为和以前完全一样。主进程、preload、shipherd-sessions MCP 都用这一个判断。
 */
export function reviewLessonsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.SHIPHERD_REVIEW_LESSONS === "1";
}

/** 传给 shipherd-sessions MCP 进程的环境变量名（mcp 配置里写、MCP 进程读，和 Shipherd 自己的环境变量同名）。 */
export const REVIEW_LESSONS_ENV = "SHIPHERD_REVIEW_LESSONS";
