import type { Menu } from "electron";
import { MAIN_STRINGS } from "../src/main/strings";
import { completeWizard, expect, test } from "./fixtures";

/**
 * 用户反馈（2026-10-28）：开着盖子让 session 自己跑时，要能在 Shipherd 里一键开关防休眠，不用每次叫 claude 起 caffeinate。
 * 开关在托盘菜单里：打开后主进程真的持有 powerSaveBlocker，关掉后释放；重启后默认是关的。
 */
test("the tray keep-awake switch holds a power save blocker until turned off, and starts off", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  // 托盘菜单的钩子只在测试钩子开着时挂。
  s.env = { SHIPHERD_TEST_HOOKS: "1" };
  const first = await launch(s);
  await completeWizard(first.page, s);

  type App = typeof first.app;
  const item = (app: App, click: boolean) => app.evaluate((_electron, a) => {
    const menu = (globalThis as unknown as { shipherdTrayMenu: () => Menu }).shipherdTrayMenu();
    const found = menu.items.find((i) => a.labels.includes(i.label))!;
    if (a.click) found.click();
    return found.checked;
  }, { click, labels: [MAIN_STRINGS.zh.trayKeepAwake, MAIN_STRINGS.en.trayKeepAwake] });
  // powerSaveBlocker 的 id 从 0 开始递增；这个进程里只有防休眠会申请，查前 32 个就够了。
  const blocking = (app: App) => app.evaluate(({ powerSaveBlocker }) => Array.from({ length: 32 }, (_, id) => id).some((id) => powerSaveBlocker.isStarted(id)));

  expect(await item(first.app, false)).toBe(false);
  await item(first.app, true);
  await expect.poll(() => blocking(first.app)).toBe(true);
  // 核心进程把状态推回来以后，菜单上是勾着的。
  await expect.poll(() => item(first.app, false)).toBe(true);
  await item(first.app, true);
  await expect.poll(() => blocking(first.app)).toBe(false);
  await expect.poll(() => item(first.app, false)).toBe(false);

  await item(first.app, true);
  await expect.poll(() => blocking(first.app)).toBe(true);
  await first.app.close();
  const second = await launch(s);
  expect(await item(second.app, false)).toBe(false);
  expect(await blocking(second.app)).toBe(false);
});
