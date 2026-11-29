import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CSP_VIOLATION_LOG_PREFIX, isCspViolationMessage } from "../src/main/csp-log";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, terminalText, test, newButton, openAllWork, openTicketTab } from "./fixtures";

/**
 * 设计文档 11 节的主流程（计划 5 任务 9）：真实的主进程、preload、React 界面、node-pty、shipherd-hook（经 shell 执行）、
 * HookInbox、HandoffRunner、StateCore 和「现在」页；只有 claude 是假的。
 * 定位都用精确匹配或 role（Ruling P5-PF4）：S.memoryHandoff 是 S.memoryHint 的子串，S.home、
 * S.runHandoff、S.newSession、S.newTicket 也都出现在别的提示文字里。
 */
test("new ticket → session → hook → handoff → memory → Now page → back to the same terminal", { tag: "@smoke" }, async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { page, console: messages } = await launch(s);
  const mainLog = join(s.shipherdHome, "logs", "main.log");
  try {
    await completeWizard(page, s);

    // 1. 新建 ticket（worktree 模式，默认）。
    await (await newButton(page, "newTicket")).click();
    await page.getByLabel(S.ticketKey, { exact: true }).fill("E2E-1");
    // 这个 label 里还包着“选择…”按钮，输入框的可访问名是两段文字连起来。
    await page.getByRole("textbox", { name: `${S.repoOptional} ${S.pick}`, exact: true }).fill(s.repo);
    await page.getByRole("button", { name: S.create, exact: true }).click();
    await expect(page.getByRole("heading", { name: "E2E-1", exact: true })).toBeVisible();

    // 2. 新 session：假 claude 在 PTY（xterm，生产 CSP 下）里启动，--mcp-config 带着两个记忆 server（路径里有空格）。
    //    ticket 页默认停在「概况」，终端在「终端」页签里。
    await openTicketTab(page, "terminal");
    await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
    await expect.poll(() => terminalText(page)).toContain("fake claude ready");
    await expect.poll(() => terminalText(page)).toContain("mcp: shipherd-memory, shipherd-workspace");

    // 3. 输入一句话：UserPromptSubmit / Stop hook 经 shell 执行 shipherd-hook → inbox → 侧栏“等你输入”。
    await page.locator(".terminal-wrap:visible .xterm").click();
    await page.keyboard.type("hello");
    await page.keyboard.press("Enter");
    await expect.poll(() => terminalText(page)).toContain("收到：hello");
    // 回完话停着、没人推进：侧栏 ticket 后面是「卡住了或没人推进」的点，带一个轮到你的数。
    await expect(page.locator(".sidebar .ticket .turn-dot")).toHaveClass(/\bturn-stuck\b/);
    await expect(page.locator(".sidebar .ticket .turn-dot")).toHaveAttribute("title", S.hm.dotTitle.stuck);
    await expect(page.locator(".sidebar .ticket .cnt")).toHaveText("1");

    // 4. 更新状态（就是 handoff；假 claude 的 -p 模式，不挂记忆）：合并后任务入库，ticket 变成“已合并·待收尾”。
    //    「更新状态」在概况的「状态」一节里（BTL-244）；待跟进、状态记录、记忆在「记录」页签里，三个小节一起显示。
    // title 是「名字\nsession id」；名字会从「新对话」换成第一句话，只认 id。
    const sessionId = (await page.locator(".sessions-bar .session.active").getAttribute("title"))!.split("\n")[1];
    const screen = await terminalText(page);
    await openTicketTab(page, "overview");
    await page.getByTestId("ticket-status").getByRole("button", { name: S.runHandoff, exact: true }).click();
    // 概况里的「状态」换成新的一份。
    await expect(page.getByTestId("ticket-status").locator(".handoff-entry")).toBeVisible();
    await openTicketTab(page, "log");
    await expect(page.locator(".ticket-log-followups h3 .count")).toHaveText("1");
    await expect(page.locator(".followup .text").getByText("改 staging 配置", { exact: true })).toBeVisible();
    // 侧栏不再按状态分组（UI 重做第 2 层）：ticket 还在树里。
    await expect(page.locator(".sidebar .ticket .key")).toHaveText(["E2E-1"]);

    // 5. 记忆小节：handoff 入库后同步进 StateCore，收到 memory:changed 后重读。决策、follow-up 和交接都在。
    const decision = page.locator(".memory-item").filter({ has: page.getByText("用 PostgreSQL", { exact: true }) });
    await expect(decision).toBeVisible();
    await expect(page.locator(".memory-item .text").getByText("改 staging 配置（配置，合并后）", { exact: true })).toBeVisible();
    await expect(page.locator(".memory-handoff").getByText(S.memoryHandoff, { exact: true })).toBeVisible();
    await expect(page.locator(".memory-handoff pre")).toContainText("接口写完");

    // 5b. “来历”：决策的版本链（Ruling P5-PF7(c)）。只写过一次，所以只有一个“当前”版本。
    await decision.getByRole("button", { name: S.memoryWhy, exact: true }).click();
    const chain = decision.locator(".why-chain");
    await expect(chain.getByText(S.memoryWhyTitle, { exact: true })).toBeVisible();
    await expect(chain.locator("li")).toHaveCount(1);
    await expect(chain.locator("li.why-current")).toContainText("用 PostgreSQL");
    await expect(chain.locator("li.why-current")).toContainText(S.whyState.current);

    // 6. handoff 之后 ticket 已合并·待收尾：首页没有事轮到你。「全部工作」里点这一行回到 ticket 页的同一个终端。
    await page.getByRole("button", { name: S.home, exact: true }).click();
    await expect(page.locator(".home-top h2")).toHaveText(S.hm.titleZero);
    await expect(page.getByTestId("turn-card")).toHaveCount(0);
    await openAllWork(page);
    await page.getByTestId("all-work-row-ticket-E2E-1").locator(".row-name").click();
    await expect(page.getByRole("heading", { name: "E2E-1", exact: true })).toBeVisible();
    // 页签记着上次停在「记录」：回到「终端」。
    await openTicketTab(page, "terminal");
    await expect(page.locator(".terminal-wrap")).toHaveCount(1);
    await expect(page.locator(".sessions-bar .session.active")).toHaveAttribute("title", new RegExp(`\n${sessionId}$`));
    // 终端重新挂上之后回放之前的输出：还是这个 session 的就绪行和刚才的回复。
    const ready = /fake claude ready \([0-9a-f]+\)/.exec(screen)![0];
    await expect.poll(() => terminalText(page)).toContain(ready);
    expect(await terminalText(page)).toContain("收到：hello");

    // 7. CSP 没有拦下任何东西（任务 6 的运行时检查，xterm 在其中）：渲染进程的控制台，以及主进程的日志——
    //    附上 console 监听之前（页面加载时）的违规只在日志里。日志第一次写入时才创建，没有这个文件就是什么都没记。
    expect(messages.filter(isCspViolationMessage)).toEqual([]);
    expect(existsSync(mainLog) ? readFileSync(mainLog, "utf8") : "").not.toContain(CSP_VIOLATION_LOG_PREFIX);
  } catch (e) {
    // 失败时把假 claude 的记录和 Shipherd 的日志打出来，CI 里直接能看（沙盒也会留下）。
    for (const f of [s.fakeLog, mainLog]) {
      if (existsSync(f)) console.log(`--- ${f}\n${readFileSync(f, "utf8")}`);
    }
    throw e;
  }
});
