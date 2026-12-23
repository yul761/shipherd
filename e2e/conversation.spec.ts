import type { Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, newButton, openTicketTab, type Sandbox, terminalText, test } from "./fixtures";

/**
 * 对话 tab（UI 重做第 5 层）：终端里说的话记进对话，底下的输入框发给开发 session，可以并排显示终端，换新后多一条分隔线，能搜。
 * 开发 session 收到的每条输入按假 claude 记下的 prompt 行核对。
 */

/** 用量扫描、活动 tick、打字之后不自动输入、刚打开的终端不自动换新的间隔（同 refresh.spec.ts）。 */
const FAST = { SHIPHERD_ACTIVITY_TICK_MS: "200", SHIPHERD_USAGE_SCAN_MS: "200", SHIPHERD_GATE_TYPING_QUIET_MS: "1000", SHIPHERD_REFRESH_OPEN_QUIET_MS: "1000" };
/** 换新的最后一步「接着做」里的一句（src/main/strings.ts 的 refreshResume）；BTL-248 起经信箱送，前面有信箱的开头。 */
const RESUME = "上下文已由 Shipherd 换新。先用 recall 调出";
const fakeLog = (s: Sandbox) => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");
/** 开发 session 按顺序收到的每条输入。 */
const prompts = (s: Sandbox) => [...fakeLog(s).matchAll(/ prompt (.+)$/gm)].map((m) => JSON.parse(m[1]) as string);
async function typeLine(page: Page, line: string): Promise<void> {
  await page.locator(".terminal-wrap:visible .xterm").click();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

/** 新建一个单独的 ticket（worktree 方式），建完停在 ticket 页。 */
async function newTicket(page: Page, s: Sandbox, key: string): Promise<void> {
  await (await newButton(page, "newTicket")).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill(key);
  await page.getByRole("textbox", { name: `${S.repoOptional} ${S.pick}`, exact: true }).fill(s.repo);
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: key, exact: true })).toBeVisible();
}

/** 当前 session 旁边的 ↻（同 refresh.spec.ts）：可访问名里带着 session 的名字，只按前后缀认。 */
function refreshButton(page: Page) {
  const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [before, after] = S.refreshSessionNamed("\0").split("\0").map(escape);
  return page
    .locator(".sessions-bar .session-wrap")
    .filter({ has: page.locator(".session.active") })
    .getByRole("button", { name: new RegExp(`^${before}.+${after}$`) });
}

/** 失败时把假 claude 的记录和 Shipherd 的日志打出来（沙盒也会留下）。 */
async function withLogs(s: Sandbox, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    for (const f of [s.fakeLog, join(s.shipherdHome, "logs", "main.log")]) if (existsSync(f)) console.log(`--- ${f}\n${readFileSync(f, "utf8")}`);
    throw e;
  }
}

test("the conversation shows the terminal turns, sends to the session, sits beside the terminal, marks a refresh and can be searched", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  s.env = FAST;
  const { page } = await launch(s);
  await withLogs(s, async () => {
    await completeWizard(page, s);
    await newTicket(page, s, "E2E-7");
    await openTicketTab(page, "terminal");
    await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
    await expect.poll(() => terminalText(page)).toContain("fake claude ready");
    await typeLine(page, "hello");
    await expect.poll(() => terminalText(page)).toContain("收到：hello");

    // 对话 tab：这一轮已经记进来了。
    await openTicketTab(page, "conversation");
    const conv = page.locator(".conv");
    await expect(conv.locator(".feed .msg-u")).toContainText([`${S.conv.you}hello`]);
    await expect(conv.locator(".feed .msg-a")).toContainText(["收到：hello"]);

    // 发给开发 session：「继续」进了终端。先等它跑完上一轮的 Stop（● 亮了）：还在忙时信箱照样收下，只是会说「已排队」；这里要测的是停着时马上送、不出提示。
    await expect.poll(() => fakeLog(s).includes(" hook Stop ")).toBe(true);
    await openTicketTab(page, "terminal");
    await expect(page.locator(".session.active .badge")).toBeVisible();
    await openTicketTab(page, "conversation");
    const input = page.locator(".conv-input");
    await input.locator("textarea").fill("继续");
    await input.getByRole("button", { name: S.conv.send, exact: true }).click();
    await expect.poll(() => prompts(s)).toContain("继续");
    await expect(input.locator("textarea")).toHaveValue("");
    await expect(input.locator(".conv-notice")).toHaveCount(0);

    // 并排显示终端：对话和这个 session 的终端左右排开；收起后回到只有对话。
    await conv.getByRole("button", { name: S.conv.sideTerminal, exact: true }).click();
    const split = page.locator(".conv-split");
    await expect(split).toBeVisible();
    await expect.poll(() => split.locator(".conv-term .xterm-rows").innerText()).toContain("收到：继续");
    await split.getByRole("button", { name: S.conv.hideTerminal, exact: true }).click();
    await expect(split).toHaveCount(0);

    // 换新上下文：对话里多一条分隔线。
    await openTicketTab(page, "terminal");
    const button = refreshButton(page);
    await expect(async () => {
      await button.click();
      await expect.poll(() => prompts(s), { timeout: 2000 }).toContain("/handoff");
    }).toPass({ timeout: 30_000 });
    await expect.poll(() => prompts(s).some((p) => p.includes(RESUME)), { timeout: 90_000 }).toBe(true);
    await expect.poll(() => terminalText(page)).toContain(RESUME);
    await openTicketTab(page, "conversation");
    await expect(conv.locator(".feed .sep")).toHaveCount(1);
    // 换新后 Shipherd 自己输入的那句（refreshResume）不算用户说的话，对话里没有它的「你：」（第 4 层）。
    expect((await conv.locator(".feed .msg-u").allInnerTexts()).filter((t) => t.includes(RESUME))).toEqual([]);

    // 对话超出一屏时（把窗口压矮），滚到底，输入框整个在窗口里。
    const full = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    await page.setViewportSize({ width: full.width, height: 360 });
    const fit = await page.locator(".conv-input").evaluate((input) => {
      let scroller = input.parentElement;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
      const el = scroller ?? document.scrollingElement!;
      const overflowed = el.scrollHeight > el.clientHeight;
      el.scrollTop = el.scrollHeight;
      const r = input.getBoundingClientRect();
      return { overflowed, top: r.top, bottom: r.bottom, viewport: window.innerHeight };
    });
    expect(fit.overflowed).toBe(true);
    expect(fit.top).toBeGreaterThanOrEqual(0);
    expect(fit.bottom).toBeLessThanOrEqual(fit.viewport);
    await page.setViewportSize(full);

    // 搜索。
    await conv.getByRole("button", { name: S.conv.filterSearch, exact: true }).click();
    await conv.getByPlaceholder(S.conv.searchPlaceholder).fill("hello");
    await conv.getByPlaceholder(S.conv.searchPlaceholder).press("Enter");
    await expect(conv.locator(".msg-u")).toContainText([`${S.conv.you}hello`]);
  });
});
