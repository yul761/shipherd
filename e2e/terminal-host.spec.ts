import { existsSync, readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, newButton, openTicketTab, terminalText, test } from "./fixtures";

/**
 * 终端宿主（BTL-300，设计 §12.2）：终端的字节和按键走渲染进程和宿主之间的 MessagePort，不经过主进程的 JS 线程。
 * 在页面里挂一个探针：记下这条 port 上发出去的按键（write）和收到的输出（data），各带 Date.now()。
 * 页面里的 page.evaluate、键盘输入都要经过主进程（浏览器进程的 UI 线程），主进程卡着时它们也排着；所以卡住期间只在页面里记，放开以后再读。
 */
const PORT_PROBE = `(() => {
  const w = window;
  w.__termProbe = { writes: [], data: [] };
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (msg, ...rest) {
    if (msg && msg.t === "evt" && msg.name === "write") w.__termProbe.writes.push({ at: Date.now(), perf: performance.now(), data: msg.payload.data });
    return post.call(this, msg, ...rest);
  };
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data !== "shipherd:term-port" || !e.ports || !e.ports[0]) return;
    e.ports[0].addEventListener("message", (m) => {
      const d = m.data;
      if (d && d.t === "evt" && d.name === "data") w.__termProbe.data.push({ at: Date.now(), perf: performance.now(), data: d.payload.data });
    });
  }, true);
})();`;

interface Probe {
  writes: { at: number; perf: number; data: string }[];
  data: { at: number; perf: number; data: string }[];
}
const probe = (page: Page) => page.evaluate(() => (window as unknown as { __termProbe: Probe }).__termProbe);

const percentile = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

test("terminal output and typing keep flowing through the terminal host while the main process is blocked for 5s @smoke", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  // 探针要在页面拿到 port 之前装上：装好后重新加载，页面重新向主进程要 port（也顺带测了重新加载后的 port 交接）。
  await page.addInitScript(PORT_PROBE);
  await page.reload();
  await (await newButton(page, "newTicket")).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill("HOST-1");
  await page.getByRole("textbox", { name: `${S.repoOptional} ${S.pick}`, exact: true }).fill(s.repo);
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: "HOST-1", exact: true })).toBeVisible();
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await page.locator(".terminal-wrap:visible .xterm").click();

  // 回显延迟：一个键一个键地按，量「按键写进 port」到「回显从 port 回来」。Windows 只记录不卡（ConPTY 的回显本来就慢一些）。
  const echo: number[] = [];
  const letters = "abcdefghijklmnopqrstuvwxyzabcdefghijklmn";
  for (const ch of letters) {
    const before = (await probe(page)).writes.length;
    await page.keyboard.press(ch);
    await expect.poll(async () => {
      const p = await probe(page);
      const w = p.writes[before];
      if (!w) return null;
      const back = p.data.find((d) => d.perf >= w.perf && d.data.includes(ch));
      return back ? back.perf - w.perf : null;
    }, { timeout: 5_000, intervals: [5] }).not.toBeNull();
    const p = await probe(page);
    const w = p.writes[before];
    echo.push(p.data.find((d) => d.perf >= w.perf && d.data.includes(ch))!.perf - w.perf);
  }
  const p95 = percentile(echo, 95);
  const max = Math.max(...echo);
  console.log(`terminal echo latency over ${echo.length} keys (${process.platform}): p50 ${percentile(echo, 50).toFixed(1)}ms, p95 ${p95.toFixed(1)}ms, max ${max.toFixed(1)}ms`);
  test.info().annotations.push({ type: "echo-latency", description: `p95 ${p95.toFixed(1)}ms max ${max.toFixed(1)}ms (${process.platform})` });
  if (process.platform !== "win32") {
    expect(p95).toBeLessThan(50);
    expect(max).toBeLessThan(150);
  }
  // 把这一行提交掉，等它回完再往下：不用 Ctrl+U 清行，Windows 的 ConPTY 不把它当删整行，字母会和下面的命令连成一行。
  await page.keyboard.press("Enter");
  await expect.poll(() => terminalText(page)).toContain(`收到：${letters}`);

  // 每 100ms 一行输出，持续 12 秒；中间把主进程的 JS 线程卡 5 秒。
  await page.keyboard.type("/fake-tick-lines 120 100");
  await page.keyboard.press("Enter");
  await expect.poll(() => terminalText(page)).toContain("tick 5");
  const block = app.evaluate(() => {
    const start = Date.now();
    while (Date.now() - start < 5_000) {
      /* 忙等：主进程的 JS 线程整整卡 5 秒 */
    }
    return { start, end: Date.now() };
  });
  // 卡住以后打的字：一条 CDP 消息（insertText）进去，要等主进程放开才到页面（和真的键盘一样，设计 §12.2）。
  await new Promise((r) => setTimeout(r, 1_000));
  const typed = page.keyboard.insertText("typed-while-main-blocked");
  const { start, end } = await block;
  await typed;
  await page.keyboard.press("Enter");

  // ① 卡住期间宿主的输出照样经 port 到了页面；③ 宿主的事件循环没被拖住：到达的间隔不超过 500ms。
  // Windows CI 只记数字不卡时间（验收标准）：卡住期间有输出到达照样要求，丢字、乱序照样失败。
  const strict = process.platform !== "win32";
  const during = (await probe(page)).data.filter((d) => d.data.includes("tick") && d.at > start + 200 && d.at < end - 200).map((d) => d.at);
  const gaps = during.slice(1).map((t, i) => t - during[i]);
  const maxGap = gaps.length > 0 ? Math.max(...gaps) : Infinity;
  console.log(`main blocked 5s (${process.platform}): ${during.length} output chunk(s) arrived, max gap ${maxGap}ms`);
  expect(during.length).toBeGreaterThanOrEqual(strict ? 30 : 1);
  if (strict) expect(maxGap).toBeLessThan(500);

  // ② 卡住时打的字在放开后 1 秒内按顺序到了终端（回显回来），claude 收到的是完整的一行。
  await expect.poll(async () => (await probe(page)).data.some((d) => d.data.includes("blocked")), { timeout: 5_000 }).toBe(true);
  const p = await probe(page);
  const typedAt = p.writes.find((w) => w.data.includes("typed-while-main-blocked"));
  expect(typedAt).toBeDefined();
  const echoedAt = p.data.find((d) => d.at >= typedAt!.at && d.data.includes("blocked"));
  expect(echoedAt).toBeDefined();
  console.log(`keys typed while blocked (${process.platform}): written ${typedAt!.at - end}ms, echoed ${echoedAt!.at - end}ms after release`);
  if (strict) {
    expect(typedAt!.at - end).toBeLessThan(1_000);
    expect(echoedAt!.at - end).toBeLessThan(1_000);
  }
  const fakeLog = () => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");
  await expect.poll(fakeLog).toContain('prompt "typed-while-main-blocked"');
});
