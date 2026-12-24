import type { SettingKey } from "../db/settings-repo";

/**
 * BTL-317：这些项不再让用户改，定死成 SETTING_DEFAULTS 里的默认值（提示词是当前语言的默认模板），库里以前存的行不读也不删。
 * bootstrap 把它交给 SettingsRepo；要放开哪一项，从这里删掉一行（再加回 EDITABLE_SETTINGS 和界面）。
 */
export const PINNED_SETTINGS: ReadonlySet<SettingKey> = new Set<SettingKey>([
  "nightlyTime", "workingDays", "dailyBriefTime", "dailyBriefNotify", "shipherdPatrolTime", "handoffPrompt", "refreshPrompt",
  "trackerTools", "headlessProjectMcp",
  "sessionMemoryReserveMb", "sessionMemoryEstimateMb", "sessionMaxRunning", "idleCloseMinutes",
  "memoryMonitor", "backgroundPriority", "orphanCleanup", "refreshMemoryMb",
  "hibernateEnabled", "hibernateYouMinutes", "hibernateCiMinutes", "hibernateReviewMinutes", "hibernateIdleMinutes", "hibernateEndWatchers",
  "memoryPressureEnabled", "memoryPressureFreePercent", "sharedMcp", "winBundledConpty",
  "routingAutoSwitch", "bgWindow", "bgHours", "bgIdleMinutes", "bgYield", "bgKinds", "reviewRequestScope", "permissionProfiles",
  "interruptChoiceRule", "interruptChoiceDefaults", "interruptSelfServe",
  "externalPushNotification", "notifyFormat", "notifyEvents", "notifyDetails", "notifyQuietHours", "auditRetentionDays",
]);
