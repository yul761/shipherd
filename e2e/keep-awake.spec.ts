import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Menu } from "electron";
import { MAIN_STRINGS } from "../src/main/strings";
import { S } from "../src/renderer/src/strings";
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

/**
 * BTL-328：侧栏左下角的开关和 4.5.0 一样，并且和托盘菜单是同一个状态；合上盖子（睡眠）自动关掉，两边都跟着变。
 * 设了 SHIPHERD_E2E_SHOTS_DIR 时把窗口和打开状态的侧栏截图存到那里（CI 不设）。
 */
test("the sidebar keep-awake switch stays in step with the tray and turns off on suspend", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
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
  const blocking = () => first.app.evaluate(({ powerSaveBlocker }) => Array.from({ length: 32 }, (_, id) => id).some((id) => powerSaveBlocker.isStarted(id)));
  const off = first.page.getByRole("checkbox", { name: S.keepAwake, exact: true });
  const on = first.page.getByRole("checkbox", { name: S.keepAwakeOn, exact: true });
  const shots = process.env.SHIPHERD_E2E_SHOTS_DIR;
  const shot = async (name: string) => {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await first.page.screenshot({ path: join(shots, `${name}.png`) });
    await first.page.locator(".sidebar").screenshot({ path: join(shots, `${name}-sidebar.png`) });
  };

  await expect(off).not.toBeChecked();
  await shot("keep-awake-off");
  // 侧栏开 → 主进程持有 blocker，托盘菜单跟着勾上。勾选状态由主进程回报后才变（受控组件），所以用 click 再断言。
  await off.click();
  await expect(on).toBeChecked();
  // 界面和主进程的 blocker 各走一条通道，界面可能先变。
  await expect.poll(blocking).toBe(true);
  await expect.poll(() => item(first.app, false)).toBe(true);
  await shot("keep-awake-on");
  // 侧栏关 → 托盘跟着取消。
  await on.click();
  await expect(off).not.toBeChecked();
  await expect.poll(blocking).toBe(false);
  await expect.poll(() => item(first.app, false)).toBe(false);
  // 托盘开、关 → 侧栏跟着变。
  await item(first.app, true);
  await expect(on).toBeChecked();
  await expect.poll(() => item(first.app, false)).toBe(true);
  await item(first.app, true);
  await expect(off).not.toBeChecked();
  // 合上盖子：自动关掉，侧栏和托盘都跟着变；醒来保持关着。
  await off.click();
  await expect(on).toBeChecked();
  await first.app.evaluate(({ powerMonitor }) => void powerMonitor.emit("suspend"));
  await expect(off).not.toBeChecked();
  await expect.poll(blocking).toBe(false);
  await expect.poll(() => item(first.app, false)).toBe(false);
  await first.app.evaluate(({ powerMonitor }) => void powerMonitor.emit("resume"));
  await expect(off).not.toBeChecked();
  // 重启后默认是关的。
  await off.click();
  await expect(on).toBeChecked();
  await first.app.close();
  const second = await launch(s);
  await expect(second.page.getByRole("checkbox", { name: S.keepAwake, exact: true })).not.toBeChecked();
});
