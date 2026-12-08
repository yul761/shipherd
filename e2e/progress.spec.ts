import { EXTERNAL_ACTIONS } from "../src/shared/external";
import { externalActionShown } from "../src/renderer/src/review-lessons-view";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, openAllWork, openSettingsGroup, test } from "./fixtures";

/**
 * 设置里的「对外动作」十个开关默认全关、改了能存住；审计页有「对外动作」一节；全局总控页右栏有折起的「消息」。
 * 进度页在 UI 重做第 2 层拆掉了：原来这里对它每一块的断言一起删掉（PR 表、feature 分组由第 3 层并进 feature 页）。
 * 不用 gh，Windows 上也跑。
 */
test("outward actions are off by default; the audit page and Shipherd replies are there", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { page } = await launch(s);
  await completeWizard(page, s);

  // 设置：十个开关，默认全关；打开一个，离开再回到设置页还是开着。
  await openSettingsGroup(page, "external");
  const block = page.getByTestId("external-actions");
  await expect(block).toBeVisible();
  // 预审和复盘默认停用（BTL-308）：「把简报贴进 PR 描述」不列。
  for (const kind of EXTERNAL_ACTIONS.filter((k) => externalActionShown(k, false))) await expect(block.getByTestId(`external-${kind}`)).not.toBeChecked();
  await block.getByTestId("external-ci_rerun").click();
  await expect(block.getByTestId("external-ci_rerun")).toBeChecked();
  await openAllWork(page);
  await openSettingsGroup(page, "external");
  await expect(page.getByTestId("external-ci_rerun")).toBeChecked();

  // 审计页的「对外动作」一节；Shipherd 页右栏折起的「消息」。
  await page.locator(".sidebar").getByRole("button", { name: S.audit, exact: true }).click();
  await expect(page.getByTestId("external-audit")).toContainText(S.externalAuditNone);
  await page.locator(".sidebar").getByRole("button", { name: S.shipherdNav, exact: true }).click();
  await page.locator(".messages-box > summary").click();
  await expect(page.getByText(S.messagesNone, { exact: true })).toBeVisible();
});

// 「feature 的全部 ticket 页签里写着每个 PR 在等谁」那条删了（BTL-281）：等 reviewer、草稿是哪种轮次在 src/shared/turn.test.ts，
// 「谁该动」怎么写在 scope-view.test.ts（whoLabel），这张表的列和 PR 格子在 components/scope-tabs-render.test.ts。
