// e2e 的后台运行（BTL-321）：跑测试的机器上有人在干活。应用不激活、不进 Dock，窗口不出现在屏幕上，但对页面来说仍然是
// 「看得见」的（rAF、visibilityState、截图照旧）。只认没打包 + SHIPHERD_BACKGROUND_WINDOWS=1，正式版走不到这里。
import type { BrowserWindow, Dialog, Shell } from "electron";

export const BACKGROUND_ENV = "SHIPHERD_BACKGROUND_WINDOWS";

export const isBackgroundRun = (env: Record<string, string | undefined>, isPackaged: boolean): boolean => !isPackaged && env[BACKGROUND_ENV] === "1";

export interface BackgroundApp {
  commandLine: { appendSwitch(name: string, value?: string): void };
  setActivationPolicy?(policy: "accessory"): void;
}

/** 在模块顶层调（app ready 之前）：开关要赶在 Chromium 起来之前。 */
export function prepareBackgroundApp(app: BackgroundApp, platform: NodeJS.Platform): void {
  // 窗口是透明的，还会被用户自己的窗口盖住：不让 Chromium 因此把页面当后台页停掉。
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  if (platform === "win32") app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
  // 沙盒 HOME 里没有登录钥匙串，safeStorage 会让系统弹窗要密码建一个（实测，SecurityAgent 到最前面）：用 Chromium 的假钥匙串。
  if (platform === "darwin") app.commandLine.appendSwitch("use-mock-keychain");
  // e2e 起的是带 LSUIElement 的 Electron 副本（e2e/desktop/electron-app.ts）；这一句兜住别的起法。
  if (platform === "darwin") app.setActivationPolicy?.("accessory");
}

export type ConcealableWindow = Pick<BrowserWindow, "setOpacity" | "setIgnoreMouseEvents" | "setSkipTaskbar" | "setFocusable"> & Partial<Pick<BrowserWindow, "setHiddenInMissionControl">>;

/**
 * 在第一次 show 之前调。不用屏幕外坐标：macOS 会把带标题栏的窗口拉回屏幕里。透明 + 点击穿透，窗口仍然是 visible，
 * 用户看不见也点不到。Windows 上 showInactive 不够（CI 实测，测试窗口两次成了前台窗口）：再让它根本不能被激活。
 * 页面里的焦点和 Playwright 的键盘输入不经过系统焦点，照常。
 */
export function concealWindow(w: ConcealableWindow, platform: NodeJS.Platform): void {
  if (platform === "win32") w.setFocusable(false);
  w.setOpacity(0);
  w.setIgnoreMouseEvents(true);
  w.setSkipTaskbar(true);
  w.setHiddenInMissionControl?.(true);
}

/**
 * 系统对话框会激活应用、浮到最前面；openExternal / openPath 会打开用户的浏览器、访达。没打桩的一律当「取消」，只记一行。
 * spec 之后自己换的桩照样生效。
 */
export function muteDesktop(dialog: Dialog, shell: Shell, log: (line: string) => void): void {
  const cancelled = (a: unknown[]): number => {
    log(`background run: dialog not shown ${JSON.stringify(a.at(-1))}`);
    return (a.at(-1) as { cancelId?: number } | undefined)?.cancelId ?? 0;
  };
  const skip = (what: string, target: unknown): void => log(`background run: ${what} not done: ${JSON.stringify(target)}`);
  Object.assign(dialog, {
    showMessageBox: async (...a: unknown[]) => ({ response: cancelled(a), checkboxChecked: false }),
    showMessageBoxSync: (...a: unknown[]) => cancelled(a),
    showOpenDialog: async (...a: unknown[]) => (cancelled(a), { canceled: true, filePaths: [] }),
    showSaveDialog: async (...a: unknown[]) => (cancelled(a), { canceled: true, filePath: "" }),
    showErrorBox: (title: string, content: string) => skip("showErrorBox", `${title}: ${content}`),
  });
  Object.assign(shell, {
    openExternal: async (url: string) => skip("openExternal", url),
    openPath: async (path: string) => (skip("openPath", path), ""),
    showItemInFolder: (path: string) => skip("showItemInFolder", path),
  });
}
