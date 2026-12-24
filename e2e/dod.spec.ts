import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { IPC } from "../src/shared/ipc";
import type { TurnBoard } from "../src/shared/turn";
import { S } from "../src/renderer/src/strings";
import { completeWizard, create, expect, FAKE_GH_ORIGIN, makeGitRepo, newButton, openTicketTab, terminalText, test, unsupportedGhCalls, type FakeGhFixture, type Sandbox } from "./fixtures";

const url = "https://github.com/acme/app/pull/61";
const SHOTS = process.env.SHIPHERD_SHOTS;

const fakeLog = (s: Sandbox) => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");

async function callTool(page: Page, s: Sandbox, tool: string, args: unknown): Promise<string> {
  const calls = () => [...fakeLog(s).matchAll(/ mcp result (.+)/g)].map((m) => JSON.parse(m[1]) as { content: { text: string }[] });
  const before = calls().length;
  await page.locator(".terminal-wrap:visible .xterm").click();
  await page.keyboard.type(`/fake-mcp ${tool} ${JSON.stringify(args)}`);
  await page.keyboard.press("Enter");
  await expect.poll(() => calls().length).toBe(before + 1);
  return calls()[before].content[0].text;
}

const board = (page: Page) =>
  page.evaluate(
    (ch) => (window as unknown as { shipherd: { invoke(c: string, a: null): Promise<{ value: TurnBoard }> } }).shipherd.invoke(ch, null).then((r) => r.value),
    IPC.turnBoard,
  );

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

const fixture = (head: string): FakeGhFixture => {
  const pr = { number: 61, url, state: "OPEN" as const, headRefName: "feature/DOD-1", createdAt: "2026-11-18T08:00:00Z", mergedAt: null, closedAt: null };
  return {
    branches: { "feature/DOD-1": [pr] },
    prs: {
      [url]: {
        ...pr, isDraft: false, reviewDecision: "", headRefOid: head, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", author: { login: "dev" }, reviews: [], comments: [], commits: [],
        statusCheckRollup: [{ __typename: "StatusContext", context: "test", state: "SUCCESS", targetUrl: "" }],
      },
    },
  };
};

/**
 * BTL-318：建 ticket 时写验收条件，session 逐条交证据；缺一条时 PR 不算就绪，齐了「轮到你」出对照表。
 * Windows 上跳过：假 gh 是 sh 包装，resolveGh 只认 gh.exe。
 */
test("acceptance criteria: entered with the ticket, proven item by item, blocking until all are proven", async ({ makeSandbox, launch }) => {
  test.skip(process.platform === "win32", "the fake gh is an sh wrapper; resolveGh only accepts gh.exe on Windows");
  test.setTimeout(150_000);
  const s = makeSandbox({ gh: { branches: {}, prs: {} } });
  const shop = join(s.dir, "shop");
  const { page } = await launch(s);
  await completeWizard(page, s);
  makeGitRepo(join(shop, "app"), FAKE_GH_ORIGIN);
  makeGitRepo(join(shop, "api"));
  // ticket 的分支从 main 开、session 不提交：PR 的头就是 main 的头。
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: join(shop, "app"), encoding: "utf8" }).trim();
  s.setGh(fixture(head));
  await create(page, await newButton(page, "newFeature"), S.featureName, "pay", shop);

  await page.locator(".feature-page").getByRole("button", { name: `+ ${S.newTicket}`, exact: true }).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill("DOD-1");
  await page.getByTestId("new-ticket-dod").fill("- The order page shows a total\n- The API returns the total in cents");
  await page.locator(".modal").getByRole("checkbox", { name: "app", exact: true }).check();
  await page.locator(".modal").getByRole("checkbox", { name: "api", exact: true }).uncheck();
  await shot(page, "1-new-ticket");
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: "DOD-1", exact: true })).toBeVisible();

  const items = page.getByTestId("dod-item");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText("The order page shows a total");
  await expect(items.nth(1)).toHaveAttribute("data-met", "false");

  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  const worktree = join(s.dir, "shop-features", "pay", "app-dod-1");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmMIQAAAABJRU5ErkJggg==", "base64");
  // 有界面的那一条：截当前窗口当证据图。
  writeFileSync(join(worktree, "order.png"), SHOTS ? await page.screenshot() : png);

  const first = await callTool(page, s, "submit_evidence", { checks: [], acceptance: [], ui: [{ path: "order.png", dod: 1 }] });
  expect(first).toContain("1/2");
  expect(first).toContain("[2] The API returns the total in cents");

  await openTicketTab(page, "overview");
  await expect(items.nth(0)).toHaveAttribute("data-met", "true");
  await expect(items.nth(1)).toHaveAttribute("data-met", "false");
  await expect.poll(async () => (await board(page)).items.find((i) => i.ticketKey === "DOD-1" && i.pr)?.dod?.map((d) => d.met), { timeout: 40_000 }).toEqual([true, false]);
  const blocked = (await board(page)).items.find((i) => i.ticketKey === "DOD-1" && i.pr)!;
  expect(blocked.turn).toMatchObject({ kind: "unattended", why: "no_evidence" });
  await shot(page, "2-overview-missing");
  console.log("blocked turn:", JSON.stringify(blocked.turn));
  console.log("submit_evidence #1:", first);

  await openTicketTab(page, "terminal");
  const second = await callTool(page, s, "submit_evidence", {
    checks: [{ dod: 2, category: "test", name: "GET /orders/1", command: "curl -s localhost:8080/orders/1", result: "pass", output: "{\"totalCents\": 4200}" }],
    acceptance: [],
  });
  expect(second).toContain("2/2");

  await openTicketTab(page, "overview");
  await expect(items.nth(1)).toHaveAttribute("data-met", "true");
  await items.nth(1).locator("summary").click();
  await expect(items.nth(1)).toContainText("totalCents");
  await items.nth(1).locator("pre").last().scrollIntoViewIfNeeded();
  await shot(page, "3-overview-proven");
  await items.nth(0).locator("img").click();
  await shot(page, "4-screenshot-zoom");
  await page.locator(".modal-backdrop").click({ position: { x: 5, y: 5 } });

  await page.locator(".sidebar").getByRole("button", { name: S.home }).first().click();
  await expect(page.locator(".turn-dod").first()).toContainText("The API returns the total in cents", { timeout: 40_000 });
  await expect(page.getByText(S.turn.accept, { exact: false }).first()).toBeVisible();
  await shot(page, "5-your-turn");
  console.log("submit_evidence #2:", second);
  console.log("ready turn:", JSON.stringify((await board(page)).items.find((i) => i.ticketKey === "DOD-1" && i.pr)?.turn));
  expect(unsupportedGhCalls(s)).toEqual([]);
});
