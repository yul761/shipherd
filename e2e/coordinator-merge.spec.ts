import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { S } from "../src/renderer/src/strings";
import { completeWizard, create, expect, FAKE_GH_ORIGIN, makeGitRepo, newButton, newTicket, openTab, setGlobalFastWorkflow, terminalText, test, unsupportedGhCalls, type Sandbox } from "./fixtures";

const url = "https://github.com/acme/app/pull/61";

/** 一个目录里所有 session（transcript）收到的用户输入。 */
function inputsIn(s: Sandbox, cwd: string): string[] {
  const dir = join(s.claudeConfigDir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) =>
    readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; message: { content: unknown } })
      .filter((e) => e.type === "user" && typeof e.message.content === "string").map((e) => e.message.content as string),
  );
}

/**
 * BTL-282：工作流程定了由总控合时（这里全局设「快速」；什么都不设的默认流程不叫总控，见下一个测试），epic 里一个 ticket 的 PR
 * 在某个 head 上 CI 绿了，Shipherd 自己叫醒 epic 总控「可以合」，
 * 每个 head 只送一次。以前 CI 结论只送 ticket session，总控要等人来问。
 * 走真实的路径：PrWatcher 读到 CI 通过 → onPrRead → WorkflowService.evaluate → 信箱 → 停着的总控直接输入。
 * Windows 上跳过：假 gh 是 sh 包装，resolveGh 只认 gh.exe。
 */
test("when the workflow says the coordinator merges, a PR turning green wakes the epic coordinator once", async ({ makeSandbox, launch }) => {
  test.skip(process.platform === "win32", "the fake gh is an sh wrapper; resolveGh only accepts gh.exe on Windows");
  test.setTimeout(120_000);
  const s = makeSandbox({
    gh: {
      branches: { "feature/CM-1": [{ number: 61, url, state: "OPEN", headRefName: "feature/CM-1", createdAt: "2026-11-18T08:00:00Z", mergedAt: null, closedAt: null }] },
      prs: {
        [url]: {
          number: 61, url, state: "OPEN", headRefName: "feature/CM-1", createdAt: "2026-11-18T08:00:00Z", mergedAt: null, closedAt: null,
          isDraft: false, reviewDecision: "", headRefOid: "abcdef1234567", author: { login: "dev" }, reviews: [], comments: [], commits: [],
          statusCheckRollup: [{ __typename: "StatusContext", context: "test", state: "SUCCESS", targetUrl: "" }],
        },
      },
    },
  });
  const shop = join(s.dir, "shop");
  const { page } = await launch(s);
  await completeWizard(page, s);
  await setGlobalFastWorkflow(page);
  makeGitRepo(join(shop, "app"), FAKE_GH_ORIGIN);
  makeGitRepo(join(shop, "api"));
  await create(page, await newButton(page, "newFeature"), S.featureName, "pay", shop);
  const workspace = join(s.dir, "shop-features", "pay");
  await openTab(page, S.lay.tabControl);
  await page.locator(".feature-page").getByRole("button", { name: `+ ${S.newCoordinator}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");

  await newTicket(page, "CM-1", "app", "api");

  const told = () => inputsIn(s, workspace).filter((m) => m.includes("PR #61 CI 全绿（head abcdef1）"));
  await expect.poll(() => told().length, { timeout: 60_000 }).toBe(1);
  expect(told()[0]).toContain(url);
  // 再过几轮（e2e 里 2 秒一轮）：同一个 head 不再送。
  await page.waitForTimeout(6000);
  expect(told()).toHaveLength(1);
  expect(unsupportedGhCalls(s)).toEqual([]);
});
