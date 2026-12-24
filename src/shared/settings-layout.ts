/** 设置页的布局（BTL-317）：基本、工作流程、健康检查三个 tab；手机（内部开关开着才列出）另算。 */

/** mobile：手机桥（BTL-302）的开关、中转地址、配对。它的设置是内部的（不经 settings:set）。 */
export const SETTINGS_TABS = ["basic", "workflow", "mobile", "health"] as const;
export type SettingsTabId = (typeof SETTINGS_TABS)[number];

/** 界面上列出的 tab：手机端的内部开关关着时没有「手机」（BTL-307）。 */
export function visibleSettingsTabs(mobile: boolean): SettingsTabId[] {
  return SETTINGS_TABS.filter((t) => mobile || t !== "mobile");
}

/** 路由里的 `section`：一个 tab，或者「基本」底部的版本和更新（菜单「检查更新…」）。 */
export type SettingsSection = SettingsTabId | "about";

export function isSettingsTab(v: unknown): v is SettingsTabId {
  return typeof v === "string" && (SETTINGS_TABS as readonly string[]).includes(v);
}

/** section 落到哪个 tab。没有 section 时是「基本」。 */
export function sectionTab(s: SettingsSection | undefined): SettingsTabId {
  return isSettingsTab(s) ? s : "basic";
}
