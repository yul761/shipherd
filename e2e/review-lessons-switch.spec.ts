import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, openAutomationAdvanced, openSettingsGroup, test } from "./fixtures";

// 预审和复盘的内部开关（BTL-308）：默认关，界面上看不到它们的入口；SHIPHERD_REVIEW_LESSONS=1 时和以前一样。
test.describe("pre-review and lessons switch", () => {
  test("off by default: no lessons or pre-review entry in the sidebar, no pre-review switch or feature rows in settings (BTL-308)", async ({ makeSandbox, launch }) => {
    const s = makeSandbox();
    const { page } = await launch(s);
    await completeWizard(page, s);

    const sidebar = page.locator(".sidebar");
    await expect(sidebar.getByRole("button", { name: S.settings, exact: true })).toBeVisible();
    await expect(page.getByTestId("lessons-nav")).toHaveCount(0);
    await expect(page.getByTestId("nav-prereview")).toHaveCount(0);

    // 高级里那一组只剩就绪和风险：换了名字，没有预审开关。
    await openSettingsGroup(page, "review");
    await expect(page.getByTestId("adv-group-review")).toContainText(S.set.groupsBare.review!);
    await expect(page.getByTestId("adv-body-review")).toContainText(S.rv.titleBare);
    await expect(page.getByTestId("review-enabled")).toHaveCount(0);

    // 功能页没有预审、规矩自动整理两行。
    await openAutomationAdvanced(page);
    await expect(page.getByTestId("feature-row-hibernate")).toBeVisible();
    await expect(page.getByTestId("feature-row-prereview")).toHaveCount(0);
    await expect(page.getByTestId("feature-row-lessons_auto")).toHaveCount(0);
  });

  test("turned on, the lessons entry, the pre-review switch and the feature rows are back", async ({ makeSandbox, launch }) => {
    const s = makeSandbox();
    s.env.SHIPHERD_REVIEW_LESSONS = "1";
    const { page } = await launch(s);
    await completeWizard(page, s);

    await expect(page.getByTestId("lessons-nav")).toBeVisible();
    await openSettingsGroup(page, "review");
    await expect(page.getByTestId("adv-group-review")).toContainText(S.set.groups.review);
    await expect(page.getByTestId("review-enabled")).toBeVisible();
    await openAutomationAdvanced(page);
    await expect(page.getByTestId("feature-row-prereview")).toBeVisible();
    await expect(page.getByTestId("feature-row-lessons_auto")).toBeVisible();
  });
});
