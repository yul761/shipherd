import type { ElectronApplication, Page } from "@playwright/test";
import { TERM_PROBE_GLOBAL } from "../src/shared/test-hooks-flag";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, newButton, openTicketTab, terminalText, test, type Sandbox } from "./fixtures";

/**
 * BTL-309：打字压测。终端里一直打字，同时用测试钩子（src/main/diag/test-stall.ts）让某个进程的 JS 线程卡 5 秒，量按键回显的延迟。
 *
 * 打字在页面里做（每 30ms 往 xterm 的输入框派一个 insertText 的 InputEvent，和输入法提交走同一条路），回显用 MutationObserver 数屏幕上的字：
 * 不经 Playwright 的 CDP 输入，因为那条路本身就要过主进程的 UI 线程，主进程一卡就发不出键，量不出别的。
 * 打的是轮着来的大写字母 QJVXZ（屏幕上别处没有），最后按顺序从屏幕上读回来，核对一个没丢、顺序没乱。
 *
 * 两种量法（BTL-310，总控 2026-12-08 定）：
 * - 字节到页面：按键 → 回显的字节到达渲染进程的终端（term-port 收到、写进 xterm 之前）。这正是核心进程、终端宿主和主进程隔开要保证的那一段。
 *   探针只在 e2e 测试钩子开着时装（主进程给窗口加启动参数，见 src/shared/test-hooks-flag.ts），正式版不记。
 * - 上屏：按键 → 字出现在屏幕的 DOM 里。比字节到页面多等一帧：macOS CI runner 没有 GPU、软件画图，打字约 5 秒时会有一次 100–260ms
 *   不出新帧（核心卡不卡、前台后台、关 App Nap 都一样，本机从没有过），这段时间字节早到了，只是没上屏。
 *
 * 验收（总控 2026-12-08 定）：
 * - 核心进程卡 5 秒：打字照常，上屏 p95 < 50ms，字节到页面 max < 150ms。
 * - 主进程卡 5 秒：只看三件事——按键在渲染进程里注入后的回显（记下数字）；卡住期间终端输出照常到达页面（假 claude 的 /fake-ticker
 *   每 100ms 改写一次第一行，相邻两次的间隔 < 500ms）；卡住期间排队的按键在解除后 1 秒内按顺序到齐。这两条字节到页面和上屏都要满足。
 * - 护栏（三条都有），逐个字看：字节到页面之后的第一帧，再过 50ms 内这个字要上屏。上屏慢只能是那一刻出帧慢；
 *   应用自己把回显卡住了（帧照常出、字不上屏），哪怕同一次跑里别处有一次长帧，这条也会失败。
 * - 上屏的 p95、max、最长帧间隔和护栏余量每次都打印出来。
 * - Windows CI 上只记录数字，不设时间门槛（丢字、乱序、字节没到页面、没量到帧照样算失败），打印里写明 timingGates=false。
 *
 * 门槛的理由：50ms 以内的回显用户感觉不到「慢一拍」（60Hz 下三帧），平时本地量到 p95 约 10–20ms，留了一倍多的余量给 CI 机器。
 * SHIPHERD_TYPING_P95_MS、SHIPHERD_TYPING_MAX_MS 可调。
 *
 * 已知限制（写给 BTL-300 / BTL-310）：Electron 主进程的 JS 线程也是浏览器的 UI 线程，系统的键盘事件先到这里再转给渲染进程。
 * 所以主进程卡住时真实的按键本身就到不了页面，终端搬出主进程也救不了；这里量的是「按键已经到了渲染进程以后」那一段。
 */

/** 上屏 p95。 */
const P95_MS = Number(process.env.SHIPHERD_TYPING_P95_MS) || 50;
/** 字节到页面 max。 */
const MAX_MS = Number(process.env.SHIPHERD_TYPING_MAX_MS) || 150;
/** 护栏：每个字在它的字节到页面之后的第一帧，再过这么久内要上屏。 */
const FRAME_SLACK_MS = 50;
/** 主进程卡住时：终端输出相邻两次到达页面的最大间隔（ticker 每 100ms 一次）。 */
const OUTPUT_GAP_MS = 500;
/** 主进程卡住时：卡住期间排队的按键，解除后多久内要全部回显。 */
const DRAIN_MS = 1_000;
const KEY_EVERY_MS = 30;
const TICK_EVERY_MS = 100;
const STALL_MS = 5_000;
/** 每条都打满约 7 秒（卡住前 0.5 秒 + 卡 5 秒 + 之后）：CI 上那次长帧在打字约 5 秒时出现，只打 3 秒会正好错过。 */
const TYPE_MS = STALL_MS + 2_000;
/** 回显用的字：屏幕上别的地方（假 claude 的欢迎语、十六进制 session id、提示符、ticker）都没有。 */
const KEYS = "QJVXZ";
/** Windows CI 只记数字，不设时间门槛。 */
const TIMING_GATES = process.platform !== "win32";
interface TypingResult {
  /** 每个字派发的时刻（墙钟毫秒，performance.timeOrigin + performance.now()）。 */
  sent: number[];
  /** 第 i 个字回显到屏幕上的时刻（同上）；没回来的不在里面。 */
  echoed: number[];
  /** 第 i 个字的回显字节到达渲染进程终端的时刻（同上）；没到的不在里面。 */
  bytes: number[];
  /** 字节里数到的回显字一共几个（不截断：多出来的说明别处的输出里也有这些字母，按顺序对字就不可信）。 */
  byteKeyCount: number;
  /** 打出去的字和屏幕上按顺序读回来的字。 */
  typed: string;
  onScreen: string;
  /** ticker 每次改写上屏的时刻。 */
  ticks: number[];
  /** ticker 每次改写的字节到达渲染进程终端的时刻。 */
  byteTicks: number[];
  /** 打字期间每次 requestAnimationFrame 回调的时刻（同上）。 */
  frames: number[];
  /** 打字期间渲染进程自己的定时器最晚晚了多久（界面还响不响应）。 */
  rendererMaxLateMs: number;
}

/**
 * 窗口收窄到约 60 列的终端：打的字要折好几行。tty 回显写满一行时光标停在「待换行」，ticker 的存光标/恢复光标在 xterm.js 里会丢掉它，
 * 下一个字盖掉行尾那个（CI 的小屏幕上撞到过一次）；窄窗口让每次压测都折行好几次，这种丢字一定能在这里看到。
 */
const NARROW_WIDTH = 760;

async function openTerminal(app: ElectronApplication, page: Page, s: Sandbox, key: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, w) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setSize(w, win.getSize()[1]);
  }, NARROW_WIDTH);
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

/** 让假 claude 开始每 100ms 改写一次第一行（够打完整个场景），等第一次改写到了页面。 */
async function startTicker(page: Page): Promise<void> {
  await page.keyboard.type(`/fake-ticker ${TICK_EVERY_MS} 900`);
  await page.keyboard.press("Enter");
  await expect.poll(() => terminalText(page)).toMatch(/tick \d+/);
}

/** 在页面里开始打 count 个字（不等它打完）。 */
async function startTyping(page: Page, count: number): Promise<void> {
  await page.locator(".terminal-wrap:visible").evaluate(
    (wrap, o) => {
      const textarea = wrap.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
      const rows = wrap.querySelector(".xterm-rows")!;
      const keyRe = new RegExp(`[${o.keys}]`, "g");
      const now = () => performance.timeOrigin + performance.now();
      const screen = () => rows.textContent ?? "";
      const base = (screen().match(keyRe) ?? []).length;
      const sent: number[] = [];
      const echoed: number[] = [];
      const ticks: number[] = [];
      let typed = "";
      let lastTick = /tick (\d+)/.exec(screen())?.[1];
      let maxLate = 0;
      // 字节到页面：term-port 每收到一块终端输出就调这个探针（只在测试钩子开着时）。
      const chunks: [number, string][] = [];
      (window as unknown as Record<string, unknown>)[o.probe] = (_id: string, data: string) => chunks.push([now(), data]);
      // 帧：每次 requestAnimationFrame 的时刻。
      const frames: number[] = [];
      let framing = true;
      const frame = () => {
        frames.push(now());
        if (framing) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      const observer = new MutationObserver(() => {
        const t = now();
        const text = screen();
        const n = (text.match(keyRe) ?? []).length - base;
        while (echoed.length < Math.min(n, sent.length)) echoed.push(t);
        const tick = /tick (\d+)/.exec(text)?.[1];
        if (tick !== undefined && tick !== lastTick) {
          lastTick = tick;
          ticks.push(t);
        }
      });
      observer.observe(rows, { subtree: true, childList: true, characterData: true });
      let last = performance.now();
      const timer = window.setInterval(() => {
        const p = performance.now();
        maxLate = Math.max(maxLate, p - last - o.every);
        last = p;
        if (sent.length >= o.count) return;
        const key = o.keys[sent.length % o.keys.length];
        typed += key;
        sent.push(now());
        textarea.dispatchEvent(new InputEvent("input", { data: key, inputType: "insertText", bubbles: true }));
      }, o.every);
      (window as unknown as { __typing: unknown }).__typing = {
        done: () => sent.length >= o.count,
        settled: () => echoed.length >= sent.length,
        result: () => {
          window.clearInterval(timer);
          observer.disconnect();
          framing = false;
          delete (window as unknown as Record<string, unknown>)[o.probe];
          const onScreen = (screen().match(keyRe) ?? []).join("").slice(-typed.length);
          // 字节里先去掉控制序列（ESC [2J 之类的末尾字母也可能是 J）。块末尾没收完的序列留到下一块；
          // 不可能再收完的孤立 ESC 只丢掉它自己，后面的字照数（不然会一直攒着，把之后的字全吞掉）。
          // eslint-disable-next-line no-control-regex -- 就是要匹配终端控制序列
          const escRe = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][\s\S]*?(?:\x07|\x1b\\)|[PX^_][\s\S]*?\x1b\\|(?![[\]PX^_])[ -/]*[0-~])/g;
          // eslint-disable-next-line no-control-regex -- 同上：还没收完的序列
          const unfinishedRe = /^\x1b(?:\[[0-?]*[ -/]*|\][^\x07]*|[PX^_][\s\S]*|[ -/]*)$/;
          const bytes: number[] = [];
          const byteTicks: number[] = [];
          let byteKeyCount = 0;
          let carry = "";
          // ticker 的「tick N」可能被切在两块里：带上前一块文字的尾巴一起找，只算在这一块里写完的那次。
          let tail = "";
          for (const [t, data] of chunks) {
            let rest = carry + data;
            let text = "";
            carry = "";
            for (;;) {
              rest = rest.replace(escRe, "");
              const cut = rest.indexOf("\x1b");
              if (cut < 0) {
                text += rest;
                break;
              }
              text += rest.slice(0, cut);
              if (unfinishedRe.test(rest.slice(cut)) && rest.length - cut < 4096) {
                carry = rest.slice(cut);
                break;
              }
              rest = rest.slice(cut + 1);
            }
            const n = (text.match(keyRe) ?? []).length;
            byteKeyCount += n;
            for (let k = n; k > 0 && bytes.length < sent.length; k--) bytes.push(t);
            const joined = tail + text;
            for (const m of joined.matchAll(/tick \d/g)) if (m.index + m[0].length > tail.length) byteTicks.push(t);
            tail = joined.slice(-5);
          }
          return { sent, echoed, bytes, byteKeyCount, typed, onScreen, ticks, byteTicks, frames, rendererMaxLateMs: maxLate };
        },
      };
    },
    { keys: KEYS, every: KEY_EVERY_MS, count, probe: TERM_PROBE_GLOBAL },
  );
}

async function finishTyping(page: Page): Promise<TypingResult> {
  type Probe = { done: () => boolean; settled: () => boolean; result: () => TypingResult };
  await page.waitForFunction(() => (window as unknown as { __typing: Probe }).__typing.done(), undefined, { timeout: 60_000 });
  // 最后几个字的回显：最多再等 10 秒，没回来的算丢了。
  await page.waitForFunction(() => (window as unknown as { __typing: Probe }).__typing.settled(), undefined, { timeout: 10_000 }).catch(() => undefined);
  // 再等一帧多，最后一个字上屏前后的帧间隔也量进去。
  await page.waitForTimeout(100);
  return page.evaluate(() => (window as unknown as { __typing: Probe }).__typing.result());
}

const p95 = (xs: number[]): number => {
  if (xs.length === 0) return Infinity;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};

/** 上屏延迟：第 i 个字派发到它出现在屏幕上。 */
const latencies = (r: TypingResult): number[] => r.echoed.map((t, i) => t - r.sent[i]);
/** 字节到页面的延迟：第 i 个字派发到它的回显字节到渲染进程的终端。没到的算无穷大（没量到不能当通过）。 */
const byteLatencies = (r: TypingResult): number[] => r.sent.map((t, i) => (r.bytes[i] ?? Infinity) - t);

const frameGapMax = (frames: number[]): number => {
  let gap = 0;
  for (let i = 1; i < frames.length; i++) gap = Math.max(gap, frames[i] - frames[i - 1]);
  return gap;
};

/**
 * 护栏余量：每个字上屏的时刻比「它的字节到页面之后的第一帧」晚多少，取最大。字节到了以后一直没有新帧，就按字节到页面的时刻算
 * （更严）；字节或上屏没量到的算无穷大。
 */
function frameBoundExcess(r: TypingResult): number {
  let excess = 0;
  for (let i = 0; i < r.sent.length; i++) {
    const b = r.bytes[i];
    const e = r.echoed[i];
    if (b === undefined || e === undefined) return Infinity;
    const next = r.frames.find((f) => f >= b) ?? b;
    excess = Math.max(excess, e - next);
  }
  return excess;
}

interface Numbers {
  /** 上屏 */
  p95: number;
  max: number;
  /** 字节到页面 */
  bytesP95: number;
  bytesMax: number;
  frameBoundExcessMs: number;
}

function report(name: string, r: TypingResult, extra: Record<string, number> = {}): Numbers {
  const l = latencies(r);
  const b = byteLatencies(r);
  const v = {
    p95: Math.round(p95(l)),
    max: Math.round(Math.max(0, ...l)),
    bytesP95: Math.round(p95(b)),
    bytesMax: Math.round(Math.max(0, ...b)),
    frameGapMaxMs: Math.round(frameGapMax(r.frames)),
    frameBoundExcessMs: Math.round(frameBoundExcess(r)),
    frames: r.frames.length,
    n: l.length,
    missing: r.sent.length - r.echoed.length,
    bytesMissing: r.sent.length - r.bytes.length,
    byteKeyCount: r.byteKeyCount,
    rendererMaxLateMs: Math.round(r.rendererMaxLateMs),
    ...extra,
  };
  // Windows 上时间门槛没检查：打印里写明，不让只记了数字的结果看起来像「时间也过了」。
  const line = `${name}: ${JSON.stringify(v)} timingGates=${TIMING_GATES}`;
  test.info().annotations.push({ type: "typing", description: line });
  console.log(`typing-stress ${line}`);
  return v;
}

/** 丢字、乱序、字节没量到在哪个平台上都算失败。 */
function expectAllInOrder(r: TypingResult): void {
  expect(r.echoed.length, "every key echoes").toBe(r.sent.length);
  expect(r.onScreen, "keys reach the screen in the order they were typed").toBe(r.typed);
  expect(r.bytes.length, "every key's echo bytes reach the renderer's terminal (probe wired up)").toBe(r.sent.length);
  expect(r.frames.length, "the frame sampler ran while typing").toBeGreaterThan(10);
}

/**
 * 字节和上屏对得上（Windows 不查：ConPTY 会重画整行，字节里的字母会多）：字节里的字母正好是打的那些，
 * 每个字都是先派发、再到页面、再上屏。多数出来或者先后颠倒，说明字节按顺序对字对错了，量出来的数不能用。
 */
function expectBytesMatchKeys(r: TypingResult): void {
  expect(r.byteKeyCount, "the echo bytes hold exactly the typed keys").toBe(r.sent.length);
  const bad = r.sent.findIndex((t, i) => !(t <= r.bytes[i] && r.bytes[i] <= r.echoed[i]));
  expect(bad, "every key: sent ≤ bytes reach the page ≤ on screen").toBe(-1);
}

/** 护栏：上屏慢只能是那一刻出帧慢（应用自己卡住回显时帧照常出、字不上屏，这条失败）。 */
function expectFrameBound(v: Numbers): void {
  expect(v.frameBoundExcessMs, "each key is on screen within 50ms of the first frame after its bytes reached the page").toBeLessThanOrEqual(FRAME_SLACK_MS);
}

/** 字节到页面 max 和护栏。 */
function expectFastBytesAndFrameBound(v: Numbers): void {
  expect(v.bytesMax, "echo bytes reach the renderer's terminal within MAX_MS").toBeLessThan(MAX_MS);
  expectFrameBound(v);
}

/** [from, to] 里相邻两次 ticker 到达的最大间隔（两头也算）。 */
function maxOutputGap(ticks: number[], from: number, to: number): number {
  const points = [from, ...ticks.filter((t) => t > from && t < to), to];
  let gap = 0;
  for (let i = 1; i < points.length; i++) gap = Math.max(gap, points[i] - points[i - 1]);
  return gap;
}

const stallTargets = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __shipherdTest: { targets: () => string[] } }).__shipherdTest.targets());
const stall = (app: ElectronApplication, name: string, ms: number) =>
  app.evaluate((_electron, [n, t]) => (globalThis as unknown as { __shipherdTest: { stall: (n: string, ms: number) => void } }).__shipherdTest.stall(n, t), [name, ms] as const);

type StallWindow = { start: number; end: number };
const lastStall = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __shipherdTest: { lastStall: () => StallWindow | null } }).__shipherdTest.lastStall());

/**
 * 打字的同时（开始打 500ms 之后）让 target 卡 STALL_MS，打满卡住前后加起来约 7 秒。
 * 主进程卡住的起止从钩子自己的记录里拿（主进程的墙钟）：卡着的时候 app.evaluate 未必排在卡住之后（Node 的 inspector 能插进来执行），
 * 拿下一次 evaluate 的时刻当「放开的时刻」，量的窗口会错到卡住之前去。
 */
async function typeThroughStall(app: ElectronApplication, page: Page, target: string): Promise<{ r: TypingResult; window?: StallWindow }> {
  await startTyping(page, Math.round(TYPE_MS / KEY_EVERY_MS));
  await page.waitForTimeout(500);
  const asked = target === "main" ? await app.evaluate(() => Date.now()) : 0;
  await stall(app, target, STALL_MS);
  const r = await finishTyping(page);
  if (target !== "main") return { r };
  let window: StallWindow | null = null;
  await expect.poll(async () => {
    window = await lastStall(app);
    return window !== null && window.start >= asked;
  }, { message: "the main-process stall ran and recorded its window" }).toBe(true);
  return { r, window: window! };
}

const launchWithHooks = async (makeSandbox: () => Sandbox, launch: (s: Sandbox) => Promise<{ app: ElectronApplication; page: Page }>) => {
  const s = makeSandbox();
  s.env.SHIPHERD_TEST_HOOKS = "1";
  return { s, ...(await launch(s)) };
};

test.describe("typing stress (BTL-309)", () => {
  // 量具本身：不卡的时候回显都回来、顺序对、门槛和卡住时一样。和卡住的两条一样打满约 7 秒。这条一直开着，量具坏了会先在这里看到。
  test("baseline: every key echoes in order, under the same thresholds", async ({ makeSandbox, launch }) => {
    const { s, app, page } = await launchWithHooks(makeSandbox, launch);
    await openTerminal(app, page, s, "TYPE-1");
    expect(await stallTargets(app)).toContain("main");
    await startTicker(page);
    await startTyping(page, Math.round(TYPE_MS / KEY_EVERY_MS));
    const r = await finishTyping(page);
    const v = report("baseline", r);
    expectAllInOrder(r);
    expect(r.ticks.length, "the ticker's output reaches the page").toBeGreaterThan(0);
    expect(r.byteTicks.length, "the ticker's bytes reach the renderer's terminal").toBeGreaterThan(0);
    if (TIMING_GATES) {
      expectBytesMatchKeys(r);
      expect(v.p95).toBeLessThan(P95_MS);
      expectFastBytesAndFrameBound(v);
    }
  });

  // 主进程卡 5 秒：终端宿主（BTL-300）和渲染进程直连，终端数据不经过主进程，卡住期间输出照常到达页面。
  // 注意：这里量的是按键到了渲染进程之后的那一段，真实键盘事件要经过主进程的 UI 线程（见文件头）。
  test("main stalled for 5s: output keeps arriving, queued keys drain in order", async ({ makeSandbox, launch }) => {
    const { s, app, page } = await launchWithHooks(makeSandbox, launch);
    await openTerminal(app, page, s, "TYPE-2");
    await startTicker(page);
    const { r, window } = await typeThroughStall(app, page, "main");
    const released = window!.end;
    const stalledFrom = window!.start;
    expect(released - stalledFrom, "main really stalled for the whole STALL_MS").toBeGreaterThanOrEqual(STALL_MS - 50);
    // 卡住期间（两头各让 200ms，钩子是下一轮事件循环才开始卡）终端输出的最大间隔：字节到页面和上屏都量。
    const gap = Math.round(maxOutputGap(r.byteTicks, stalledFrom + 200, released - 200));
    const screenGap = Math.round(maxOutputGap(r.ticks, stalledFrom + 200, released - 200));
    // 解除前就打出去的字，最后一个的回显比解除晚多久：字节到页面和上屏都量。
    const queued = r.sent.map((t, i) => ({ t, i })).filter((k) => k.t < released);
    const drain = Math.round(Math.max(0, ...queued.map((k) => (r.bytes[k.i] ?? Infinity) - released)));
    const screenDrain = Math.round(Math.max(0, ...queued.map((k) => (r.echoed[k.i] ?? Infinity) - released)));
    const v = report("main-stalled", r, { outputGapMs: gap, screenOutputGapMs: screenGap, drainMs: drain, screenDrainMs: screenDrain });
    expectAllInOrder(r);
    if (TIMING_GATES) {
      expectBytesMatchKeys(r);
      expect(gap, "terminal output keeps reaching the page while main is stalled").toBeLessThan(OUTPUT_GAP_MS);
      expect(screenGap, "terminal output keeps reaching the screen while main is stalled").toBeLessThan(OUTPUT_GAP_MS);
      expect(drain, "keys queued during the stall all reach the page within 1s of the release").toBeLessThan(DRAIN_MS);
      expect(screenDrain, "keys queued during the stall are all on screen within 1s of the release").toBeLessThan(DRAIN_MS);
      expectFrameBound(v);
    }
  });

  // 核心进程卡 5 秒（BTL-310）：打字和界面都要照常。核心进程一定登记了卡住钩子（stallTargets.register("core", …)），
  // 没登记就是接线坏了：直接失败，不跳过。
  test("core stalled for 5s: typing and the UI stay responsive", async ({ makeSandbox, launch }) => {
    const { s, app, page } = await launchWithHooks(makeSandbox, launch);
    await openTerminal(app, page, s, "TYPE-3");
    expect(await stallTargets(app), "the core process registered its stall hook").toContain("core");
    const { r } = await typeThroughStall(app, page, "core");
    const v = report("core-stalled", r);
    expectAllInOrder(r);
    if (TIMING_GATES) {
      expectBytesMatchKeys(r);
      expect(v.p95).toBeLessThan(P95_MS);
      expectFastBytesAndFrameBound(v);
      expect(r.rendererMaxLateMs).toBeLessThan(250);
    }
  });
});
