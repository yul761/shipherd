import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, newButton, openTicketTab, terminalText, test } from "./fixtures";

/**
 * BTL-310：后台的活在核心进程（utilityProcess）里，主进程只管窗口。
 * 核心进程崩了会自动重启，界面重新连上；核心进程或主进程卡住几秒，界面照常能用。
 */
type CoreProbe = { pid(): number | null; generation(): number; ready(): boolean };
/** 主进程里的测试钩子（index.ts 在 SHIPHERD_TEST_HOOKS=1 时挂在 globalThis.shipherdCore 上）。 */
const core = <K extends keyof CoreProbe>(app: ElectronApplication, k: K, ...a: Parameters<CoreProbe[K]>): Promise<Awaited<ReturnType<CoreProbe[K]>>> =>
  app.evaluate(
    (_e, [k, a]) => {
      const c = (globalThis as unknown as { shipherdCore: Record<string, (...x: unknown[]) => unknown> }).shipherdCore;
      return c[k as string](...(a as unknown[]));
    },
    [k, a] as const,
  ) as Promise<Awaited<ReturnType<CoreProbe[K]>>>;
/** BTL-309 的卡住钩子（src/main/diag/test-stall.ts）：让 core / main 的线程在下一轮事件循环忙等 ms 毫秒，马上返回。 */
const stall = (app: ElectronApplication, name: "core" | "main", ms: number): Promise<void> =>
  app.evaluate((_e, [n, t]) => (globalThis as unknown as { __shipherdTest: { stall(n: string, ms: number): void } }).__shipherdTest.stall(n, t), [name, ms] as const);

async function newTicket(page: Page, key: string, repo: string): Promise<void> {
  await (await newButton(page, "newTicket")).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill(key);
  await page.getByRole("textbox", { name: `${S.repoOptional} ${S.pick}`, exact: true }).fill(repo);
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: key, exact: true })).toBeVisible();
}

test("a crashed core process restarts and the window reconnects to it", { tag: "@smoke" }, async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  s.env.SHIPHERD_TEST_HOOKS = "1";
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  await newTicket(page, "CORE-1", s.repo);
  await expect.poll(() => core(app, "ready")).toBe(true);

  const pid = await core(app, "pid");
  expect(pid).toBeGreaterThan(0);
  process.kill(pid!, "SIGKILL");
  await expect.poll(() => core(app, "generation"), { timeout: 15_000 }).toBe(2);
  await expect.poll(() => core(app, "ready"), { timeout: 30_000 }).toBe(true);
  expect(await core(app, "pid")).not.toBe(pid);

  // 窗口重新加载、接上新的核心进程：读写照常，之前的数据都在。
  await newTicket(page, "CORE-2", s.repo);
  for (const key of ["CORE-1", "CORE-2"]) await expect(page.locator(".sidebar .ticket .key").getByText(key, { exact: true })).toBeVisible();
  const log = readFileSync(join(s.shipherdHome, "logs", "main.log"), "utf8");
  expect(log).toMatch(/core: the core process exited \(code [^)]*\); restarting/);
  expect(log).toContain("core: the core process is back (start 2)");
});

test("the window stays usable while the core process is stalled for 5 seconds", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  s.env.SHIPHERD_TEST_HOOKS = "1";
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  await newTicket(page, "CORE-1", s.repo);
  await expect.poll(() => core(app, "ready")).toBe(true);

  await stall(app, "core", 5000);
  await page.waitForTimeout(300);
  // 界面自己的线程不受影响：本地的切换、动画照常（这一步不等核心进程）。
  const t0 = Date.now();
  expect(await page.evaluate(() => new Promise<number>((r) => requestAnimationFrame(() => r(performance.now()))))).toBeGreaterThan(0);
  await page.locator(".sidebar").hover();
  expect(Date.now() - t0).toBeLessThan(1500);
  // 主进程也照常：托盘、菜单、窗口的活和核心进程无关。
  const t1 = Date.now();
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  expect(Date.now() - t1).toBeLessThan(1500);
  // 卡着时发的请求排着，核心进程缓过来以后都有回音。
  const list = page.evaluate(() => (window as unknown as { shipherd: { invoke(c: string): Promise<unknown> } }).shipherd.invoke("tickets:list"));
  const r = (await list) as { ok: boolean };
  expect(r.ok).toBe(true);
});

test("typing reaches the terminal and the UI keeps painting while the main process is stalled for 5 seconds", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  s.env.SHIPHERD_TEST_HOOKS = "1";
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  await newTicket(page, "CORE-1", s.repo);
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");

  // 主进程卡着时 Playwright 的指令（键盘、evaluate）也要经过它：量都在页面里做，主进程缓过来以后再取结果。
  // 页面里：300 ms 后往 xterm 的输入框打一句话（和真键盘走同一条 onData → pty:write），记下回显出现的时间和最长的一帧间隔。
  const measured = page.evaluate(
    () =>
      new Promise<{ echoMs: number; maxFrameGapMs: number }>((resolve) => {
        const rows = () => [...document.querySelectorAll(".terminal-wrap .xterm-rows")].map((e) => e.textContent ?? "").join("\n");
        let last = performance.now();
        let maxGap = 0;
        let typedAt = 0;
        const frame = (t: number): void => {
          maxGap = Math.max(maxGap, t - last);
          last = t;
          if (typedAt > 0 && rows().includes("收到：stall-ok")) return resolve({ echoMs: performance.now() - typedAt, maxFrameGapMs: maxGap });
          if (typedAt > 0 && performance.now() - typedAt > 10_000) return resolve({ echoMs: Infinity, maxFrameGapMs: maxGap });
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        setTimeout(() => {
          const input = [...document.querySelectorAll<HTMLTextAreaElement>(".terminal-wrap textarea.xterm-helper-textarea")].find((t) => t.offsetParent !== null || t.closest(".terminal-wrap[style*=flex]"));
          typedAt = performance.now();
          for (const data of ["stall-ok", "\r"]) input!.dispatchEvent(new InputEvent("input", { data, inputType: "insertText", bubbles: true }));
        }, 300);
      }),
  );
  await new Promise((r) => setTimeout(r, 100));
  await stall(app, "main", 5000);
  const r = await measured;
  // 回显在主进程还卡着的时候就出来了（卡 5 秒，输入在第 300 ms 左右）。
  expect(r.echoMs).toBeLessThan(2000);
  expect(r.maxFrameGapMs).toBeLessThan(1000);
});
