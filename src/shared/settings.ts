/** 渲染进程可以读写的设置。 */
export const EDITABLE_SETTINGS = [
  "nightlyTime",
  "workingDays",
  "trackerTools",
  "headlessProjectMcp",
  "handoffPrompt",
  "refreshPrompt",
  "auditRetentionDays",
  "claudePath",
  "branchTemplate",
  "ticketPattern",
  "memoryEnabled",
  "refreshThresholdTokens",
  "defaultModel",
  "idleCloseMinutes",
  "sessionMemoryReserveMb",
  "sessionMemoryEstimateMb",
  "sessionMaxRunning",
  "shipherdPatrolTime",
  "dailyBriefTime",
  "dailyBriefNotify",
  "onboardingDone",
  "language",
  "reviewRequestScope",
  "routingAutoSwitch",
  "memoryMonitor",
  "backgroundPriority",
  "orphanCleanup",
  "refreshMemoryMb",
  "hibernateEnabled",
  "hibernateYouMinutes",
  "hibernateCiMinutes",
  "hibernateReviewMinutes",
  "hibernateIdleMinutes",
  "hibernateEndWatchers",
  "memoryPressureEnabled",
  "memoryPressureFreePercent",
  "sharedMcp",
  "winBundledConpty",
  // 对外动作的开关（契约 4.8，ws-b）：和 src/shared/external.ts 的 EXTERNAL_ACTION_SETTINGS 一一对应。
  "externalCommentReply",
  "externalCommentResolve",
  "externalPrDescriptionEdit",
  "externalPrLabel",
  "externalPrOpen",
  "externalBranchPush",
  "externalPrTitleEdit",
  "externalForcePush",
  "externalCiRerun",
  "externalIssuePost",
  "externalPushNotification",
  "externalPrReviewRequest",
  "bgWindow",
  "bgHours",
  "bgIdleMinutes",
  "bgYield",
  "bgKinds",
  // 打断与通知（工作流 J）。
  "permissionProfiles",
  "interruptChoiceRule",
  "interruptChoiceDefaults",
  "interruptSelfServe",
  "notifyFormat",
  "notifyEvents",
  "notifyDetails",
  "notifyQuietHours",
  // 4.0 界面减法（BTL-244）：显示 Shipherd 之外开的 session；关着时不扫描 ~/.claude/projects。
  "showOutsideSessions",
  // 更新提示（BTL-253）：每天经你的 gh 查一次 GitHub 上有没有新版本。默认开。
  "updateCheckEnabled",
  // BTL-256：Shipherd 重启后把上次退出时在工作、在等回复的、总控管的 session 自动恢复。
  "autoResumeAfterRestart",
  // BTL-272 信息流转：每轮对话结束后自动抽要点、写记忆、发给要知道的 session；关掉自动执行时状态变化一律等你确认。都默认开。
  "flowExtract",
  "flowAutoApply",
  // BTL-272：最近 24 小时最多问模型几次（1–10000 的整数，默认 300）。到了就停，「现在」页上说一声。
  "flowDailyAsks",
] as const;

export type EditableSettingKey = (typeof EDITABLE_SETTINGS)[number];
export type EditableSettings = Record<EditableSettingKey, string>;

export function isEditableSetting(key: string): key is EditableSettingKey {
  return (EDITABLE_SETTINGS as readonly string[]).includes(key);
}
