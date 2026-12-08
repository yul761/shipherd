import type { ElectronApplication, Page } from "@playwright/test";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, newButton, openTicketTab, terminalText, test, type Sandbox } from "./fixtures";

/**
 * BTL-309：打字压测。终端里一直打字，同时用测试钩子（src/main/diag/test-stall.ts）让某个进程的 JS 线程卡 5 秒，量按键回显的延迟。
 *
 * 打字在页面里做（每 30ms 往 xterm 的输入框派一个 insertText 的 InputEvent，和输入法提交走同一条路），回显用 MutationObserver 数屏幕上的字：
 * 不经 Playwright 的 CDP 输入，因为那条路本身就要过主进程的 UI 线程，主进程一卡就发不出键，量不出别的。
 *
 * 阈值：p95 < 50ms（SHIPHERD_TYPING_P95_MS 可调）。理由：50ms 以内的回显用户感觉不到「慢一拍」（60Hz 下三帧），
 * 平时的回显（渲染进程 → 主进程 → pty → 回到渲染进程、画出来）本地量到 p95 约 10–20ms，留了一倍多的余量给 CI 机器。
 *
 * 已知限制（写给 BTL-300 / BTL-310）：Electron 主进程的 JS 线程也是浏览器的 UI 线程，系统的键盘事件先到这里再转给渲染进程。
 * 所以主进程卡住时真实的按键本身就到不了页面，终端搬出主进程也救不了；这里量的是「按键已经到了渲染进程以后」那一段。
 * 「核心进程卡 5 秒、打字照常」是做得到的验收；「主进程卡 5 秒」只能保证搬走的那部分（终端数据不经主进程）不受影响。
 */

const P95_MS = Number(process.env.SHIPHERD_TYPING_P95_MS) || 50;
const KEY_EVERY_MS = 30;
const STALL_MS = 5_000;
/** 回显用的字：屏幕上别的地方（假 claude 的欢迎语、提示符）没有。 */
const KEY = "q";

interface TypingResult {
  latencies: number[];
  missing: number;
  /** 打字期间渲染进程自己的定时器最晚晚了多久（界面还响不响应）。 */
  rendererMaxLateMs: number;
}

async function openTerminal(page: Page, s: Sandbox, key: string): Promise<void> {
  await completeWizard(page, s);
  await (await newButton(page, "newTicket")).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill(key);
  await page.getByRole("textbox", { name: `${S.repoOptional} ${S.pick}`, exact: true }).fill(s.repo);
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: key, exact: true })).toBeVisible();
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await page.locator(".terminal-wrap:visible .xterm").click();
}

/** 在页面里开始打 count 个字（不等它打完）。 */
async function startTyping(page: Page, count: number): Promise<void> {
  await page.locator(".terminal-wrap:visible").evaluate(
    (wrap, o) => {
      const textarea = wrap.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
      const rows = wrap.querySelector(".xterm-rows")!;
      const seen = () => (rows.textContent ?? "").split(o.key).length - 1;
      const base = seen();
      const sent: number[] = [];
      const echoed: number[] = [];
      let maxLate = 0;
      const observer = new MutationObserver(() => {
        const t = performance.now();
        for (let n = seen() - base; echoed.length < Math.min(n, sent.length); ) echoed.push(t);
      });
      observer.observe(rows, { subtree: true, childList: true, characterData: true });
      let last = performance.now();
      const timer = window.setInterval(() => {
        const t = performance.now();
        maxLate = Math.max(maxLate, t - last - o.every);
        last = t;
        if (sent.length >= o.count) return;
        sent.push(performance.now());
        textarea.dispatchEvent(new InputEvent("input", { data: o.key, inputType: "insertText", bubbles: true }));
      }, o.every);
      (window as unknown as { __typing: unknown }).__typing = {
        done: () => sent.length >= o.count,
        result: () => {
          window.clearInterval(timer);
          observer.disconnect();
          return { latencies: echoed.map((t, i) => t - sent[i]), missing: sent.length - echoed.length, rendererMaxLateMs: maxLate };
        },
        settled: () => echoed.length >= sent.length,
      };
    },
    { key: KEY, every: KEY_EVERY_MS, count },
  );
}

async function finishTyping(page: Page): Promise<TypingResult> {
  type Probe = { done: () => boolean; settled: () => boolean; result: () => TypingResult };
  await page.waitForFunction(() => (window as unknown as { __typing: Probe }).__typing.done(), undefined, { timeout: 60_000 });
  // 最后几个字的回显：最多再等 10 秒，没回来的算丢了。
  await page.waitForFunction(() => (window as unknown as { __typing: Probe }).__typing.settled(), undefined, { timeout: 10_000 }).catch(() => undefined);
  return page.evaluate(() => (window as unknown as { __typing: Probe }).__typing.result());
}

const p95 = (xs: number[]): number => {
  if (xs.length === 0) return Infinity;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};

function report(name: string, r: TypingResult): { p95: number } {
  const v = { p95: Math.round(p95(r.latencies)), max: Math.round(Math.max(0, ...r.latencies)), n: r.latencies.length, missing: r.missing, rendererMaxLateMs: Math.round(r.rendererMaxLateMs) };
  test.info().annotations.push({ type: "typing", description: `${name}: ${JSON.stringify(v)}` });
  console.log(`typing-stress ${name}: ${JSON.stringify(v)}`);
  return v;
}

const stallTargets = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __shipherdTest: { targets: () => string[] } }).__shipherdTest.targets());
const stall = (app: ElectronApplication, name: string, ms: number) =>
  app.evaluate((_electron, [n, t]) => (globalThis as unknown as { __shipherdTest: { stall: (n: string, ms: number) => void } }).__shipherdTest.stall(n, t), [name, ms] as const);

/** 打字的同时（开始打 500ms 之后）让 target 卡 STALL_MS，打满卡住前后加起来约 7 秒。 */
async function typeThroughStall(app: ElectronApplication, page: Page, target: string): Promise<TypingResult> {
  await startTyping(page, Math.round((STALL_MS + 2_000) / KEY_EVERY_MS));
  await page.waitForTimeout(500);
  await stall(app, target, STALL_MS);
  return finishTyping(page);
}

const launchWithHooks = async (makeSandbox: () => Sandbox, launch: (s: Sandbox) => Promise<{ app: ElectronApplication; page: Page }>) => {
  const s = makeSandbox();
  s.env.SHIPHERD_TEST_HOOKS = "1";
  return { s, ...(await launch(s)) };
};

test.describe("typing stress (BTL-309)", () => {
  // 量具本身：不卡的时候回显都回来、p95 在阈值内。这条一直开着，量具坏了会先在这里看到。
  test("baseline: every key echoes, p95 under the threshold", async ({ makeSandbox, launch }) => {
    const { s, app, page } = await launchWithHooks(makeSandbox, launch);
    await openTerminal(page, s, "TYPE-1");
    expect(await stallTargets(app)).toContain("main");
    await startTyping(page, 100);
    const r = await finishTyping(page);
    const v = report("baseline", r);
    expect(r.missing).toBe(0);
    expect(v.p95).toBeLessThan(P95_MS);
  });

  // 主进程卡 5 秒：今天终端数据走主进程，回显要等主进程醒过来，一定超过阈值，所以标成「预期失败」。
  // BTL-300（终端搬进 utilityProcess、渲染进程和它直连）合进来以后去掉 test.fail，这条应该通过；还过不了就是终端数据还在经过主进程。
  // 注意：这里量的是按键到了渲染进程之后的那一段，真实键盘事件要经过主进程的 UI 线程（见文件头）。
  test("main stalled for 5s: typing keeps echoing", async ({ makeSandbox, launch }) => {
    test.fail(true, "BTL-309: terminal data still goes through the main process; enable once BTL-300 (terminal host utilityProcess) merges");
    const { s, app, page } = await launchWithHooks(makeSandbox, launch);
    await openTerminal(page, s, "TYPE-2");
    const r = await typeThroughStall(app, page, "main");
    const v = report("main-stalled", r);
    expect(r.missing).toBe(0);
    expect(v.p95).toBeLessThan(P95_MS);
  });

  // 核心进程卡 5 秒（BTL-310）：打字和界面都要照常。核心进程登记了卡住钩子（stallTargets.register("core", …)）以后自动开始跑。
  test("core stalled for 5s: typing and the UI stay responsive", async ({ makeSandbox, launch }) => {
    const { s, app, page } = await launchWithHooks(makeSandbox, launch);
    await openTerminal(page, s, "TYPE-3");
    test.skip(!(await stallTargets(app)).includes("core"), "no core process registered a stall hook yet (BTL-310)");
    const r = await typeThroughStall(app, page, "core");
    const v = report("core-stalled", r);
    expect(r.missing).toBe(0);
    expect(v.p95).toBeLessThan(P95_MS);
    expect(r.rendererMaxLateMs).toBeLessThan(250);
  });
});
