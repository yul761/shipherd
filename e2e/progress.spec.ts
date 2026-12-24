import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, test, auditKinds } from "./fixtures";

/**
 * 新装时什么对外动作都没做过；全局总控页右栏有折起的「消息」。
 * 进度页在 UI 重做第 2 层拆掉了：原来这里对它每一块的断言一起删掉（PR 表、feature 分组由第 3 层并进 feature 页）。
 * 不用 gh，Windows 上也跑。
 */
test("a fresh install has sent nothing outside; Shipherd replies are there", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { page } = await launch(s);
  await completeWizard(page, s);

  // Shipherd 页右栏折起的「消息」。
  expect(auditKinds(s).filter((k) => k !== "update_check")).toEqual([]);
  await page.locator(".sidebar").getByRole("button", { name: S.shipherdNav, exact: true }).click();
  await page.locator(".messages-box > summary").click();
  await expect(page.getByText(S.messagesNone, { exact: true })).toBeVisible();
});

// 「feature 的全部 ticket 页签里写着每个 PR 在等谁」那条删了（BTL-281）：等 reviewer、草稿是哪种轮次在 src/shared/turn.test.ts，
// 「谁该动」怎么写在 scope-view.test.ts（whoLabel），这张表的列和 PR 格子在 components/scope-tabs-render.test.ts。
