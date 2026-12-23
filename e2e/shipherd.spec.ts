import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, terminalText, test, type Sandbox } from "./fixtures";

const fakeLog = (s: Sandbox) => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");

test("the Shipherd 总控 page: terminal on the left, conversation on the right, one terminal in its own workspace (BTL-190 5)", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { page } = await launch(s);
  await completeWizard(page, s);

  // 侧栏紧跟「现在」的入口。
  await page.locator(".sidebar").getByRole("button", { name: S.shipherdNav, exact: true }).click();
  const shipherd = page.locator(".shipherd-page");
  // 没有页签（UI 重做第 3 层）：左边终端区、右边对话栏；还没有汇报时对话栏说汇报会出现在这里。
  await expect(shipherd.locator(".page-tabs-bar")).toHaveCount(0);
  const split = shipherd.locator(".control-split");
  await expect(split).toHaveCount(1);
  await expect(split.locator(".control-right .control-feed")).toContainText(S.lay.ctlEmpty);
  // 信箱的消息（BTL-245）默认折起，展开是空的。
  const sent = split.locator(".control-right details.messages-box");
  await expect(sent.locator("> summary")).toHaveText(S.lay.messages(0));
  await expect(sent).not.toHaveAttribute("open", /.*/);
  await sent.locator("> summary").click();
  await expect(sent).toHaveAttribute("open", "");
  await expect(sent).toContainText(S.messagesNone);
  // 没有仓库条。
  await expect(shipherd.locator(".repos-bar")).toHaveCount(0);
  await expect(split.locator(".control-left")).toContainText(S.noShipherdSessions);

  // 在 ~/.shipherd/workspaces/_shipherd 里打开，只挂全局记忆和 Shipherd 模式的 shipherd-sessions，不加 --add-dir。
  const newSession = split.locator(".control-left").getByRole("button", { name: `+ ${S.newShipherdSession}`, exact: true });
  await newSession.click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  const workspace = join(s.shipherdHome, "workspaces", "_shipherd");
  await expect.poll(() => fakeLog(s)).toContain(`mcp=shipherd-workspace,shipherd-sessions cwd=${workspace} adddirs= guide=`);
  await expect(shipherd.locator(".session .place")).toHaveText([S.shipherdSession]);
  await expect(split.locator(".control-left .terminal-wrap")).toHaveCount(1);

  // 全局只有一个在跑：再点一次切回同一个终端，不新开。
  await newSession.click();
  await expect(shipherd.locator(".terminal-wrap")).toHaveCount(1);
  expect(fakeLog(s).match(/ interactive new /g)).toHaveLength(1);
});

test("the Shipherd 总控 page fills the window and its right column folds, per page kind (BTL-241)", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { page } = await launch(s);
  await completeWizard(page, s);
  await page.locator(".sidebar").getByRole("button", { name: S.shipherdNav, exact: true }).click();
  const shipherd = page.locator(".shipherd-page");
  const split = shipherd.locator(".control-split");
  const win = () => page.evaluate(() => window.innerHeight);
  // 分栏撑到窗口底（不是停在 50vh）。
  await expect.poll(async () => (await split.boundingBox())!.y + (await split.boundingBox())!.height).toBeGreaterThan((await win()) - 12);
  await expect(split.locator(".control-right")).toBeVisible();

  // 收起：右栏没了、左栏占满，终端仍在。
  await split.locator(".control-left").getByRole("button", { name: `+ ${S.newShipherdSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  const fold = split.getByRole("button", { name: S.lay.ctlCollapse, exact: true });
  const narrow = (await split.locator(".control-left").boundingBox())!.width;
  await fold.click();
  await expect(split.locator(".control-right")).toBeHidden();
  await expect.poll(async () => (await split.locator(".control-left").boundingBox())!.width).toBeGreaterThan(narrow * 1.5);
  await expect(split.locator(".control-left .terminal-wrap")).toBeVisible();

  // 重新加载后还是收起；展开后右栏回来。
  await page.reload();
  await page.locator(".sidebar").getByRole("button", { name: S.shipherdNav, exact: true }).click();
  await expect(shipherd.locator(".control-right")).toBeHidden();
  await shipherd.getByRole("button", { name: S.lay.ctlExpand, exact: true }).click();
  await expect(shipherd.locator(".control-right")).toBeVisible();
});
