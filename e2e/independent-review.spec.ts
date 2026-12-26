import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { S } from "../src/renderer/src/strings";
import { completeWizard, create, expect, FAKE_GH_ORIGIN, makeGitRepo, newButton, openHome, openSettingsTab, openTicketTab, terminalText, test, type Sandbox } from "./fixtures";

const SHOTS = process.env.SHIPHERD_SHOTS;
const fakeLog = (s: Sandbox) => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");
const prompts = (s: Sandbox) => [...fakeLog(s).matchAll(/ prompt (.+)$/gm)].map((m) => JSON.parse(m[1]) as string);
/** 审查者收到的 prompt，每次审查一条。 */
const reviews = (s: Sandbox) => [...fakeLog(s).matchAll(/ independent review (".*")$/gm)].map((m) => JSON.parse(m[1]) as string);
const denies = (s: Sandbox) => fakeLog(s).split("\n").filter((l) => l.includes(" gate deny "));
const git = (dir: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "-C", dir, ...a], { encoding: "utf8" }).trim();

async function typeLine(page: Page, line: string): Promise<void> {
  await openTicketTab(page, "terminal");
  await page.locator(".terminal-wrap:visible .xterm").click();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/** 一个 ticket，session 开着；代码在 worktree 里提交好。返回 worktree 目录。 */
async function startTicket(page: Page, s: Sandbox): Promise<string> {
  await completeWizard(page, s);
  const shop = join(s.dir, "shop");
  makeGitRepo(join(shop, "app"), FAKE_GH_ORIGIN);
  makeGitRepo(join(shop, "api"));
  await create(page, await newButton(page, "newFeature"), S.featureName, "pay", shop);
  await page.locator(".feature-page").getByRole("button", { name: `+ ${S.newTicket}`, exact: true }).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill("REV-1");
  await page.getByTestId("new-ticket-dod").fill("- Each page has ten items");
  await page.locator(".modal").getByRole("checkbox", { name: "app", exact: true }).check();
  await page.locator(".modal").getByRole("checkbox", { name: "api", exact: true }).uncheck();
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: "REV-1", exact: true })).toBeVisible();
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  const d = new DatabaseSync(join(s.shipherdHome, "app.db"), { readOnly: true });
  const r = d.prepare("SELECT repo_path, branch, worktree_path FROM ticket_repos WHERE ticket_key = 'REV-1'").get() as { repo_path: string; branch: string; worktree_path: string | null };
  d.close();
  const dir = r.worktree_path ?? r.repo_path;
  writeFileSync(join(dir, "slice.ts"), "export const page = (a: number[], n: number) => a.slice(n * 10 + 1, n * 10 + 10);\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "REV-1 paging");
  return dir;
}

const step = (page: Page, name: string) => typeLine(page, `/fake-mcp workflow_step_done ${JSON.stringify({ step: name })}`);
const MUST = { summary: "Checked paging.", findings: [{ file: "slice.ts", line: 1, severity: "must", what: "The first item of each page is dropped.", fix: "Start at n * 10." }, { file: "slice.ts", line: 1, severity: "should", what: "No test.", fix: "Add one." }] };

/**
 * BTL-325：自审标完，Shipherd 自己开一个只读的审查者；有「必须修」就送给 session、开 PR 被拦；改好提交后重审，过了才能开 PR。
 */
test("an independent reviewer blocks the PR until its must-fix items are fixed", async ({ makeSandbox, launch }) => {
  test.skip(process.platform === "win32", "the fake gh is an sh wrapper, and /fake-run passes Windows paths through Git Bash");
  test.setTimeout(120_000);
  const s = makeSandbox({ gh: { branches: {}, prs: {} } });
  const answer = join(s.dir, "review.json");
  writeFileSync(answer, JSON.stringify(MUST));
  // 刚在终端里打过字，信箱默认等 30 秒没打字才送：调短。
  s.env = { FAKE_CLAUDE_REVIEW_FILE: answer, SHIPHERD_GATE_TYPING_QUIET_MS: "1000" };
  const { page } = await launch(s);
  const dir = await startTicket(page, s);
  const first = git(dir, "rev-parse", "HEAD");
  await step(page, "implement");
  await openTicketTab(page, "overview");
  await expect(page.getByTestId("ticket-workflow").locator('[data-state="current"]')).toHaveAttribute("data-step", "self_review");
  expect(reviews(s)).toHaveLength(0);
  await step(page, "self_review");

  // 1. 审查者是另一个 claude：只有读的工具，prompt 里有标题和改动。
  await expect.poll(() => reviews(s).length, { timeout: 30_000 }).toBe(1);
  expect(reviews(s)[0]).toContain("n * 10 + 1");
  expect(reviews(s)[0]).toContain("Each page has ten items");
  expect(fakeLog(s)).toMatch(/headless .*--tools Read,Grep,Glob /);

  // 2. 概况里写着审的哪个提交、几条；意见送到 session。
  await openTicketTab(page, "overview");
  const strip = page.getByTestId("ticket-workflow");
  const box = strip.getByTestId("independent-review");
  await expect(box).toHaveAttribute("data-state", "must_fix");
  await expect(box).toContainText(first.slice(0, 7));
  await expect(box).toContainText(S.review.counts(1, 1));
  await box.locator("summary").click();
  await expect(box).toContainText("The first item of each page is dropped.");
  await shot(page, "after-must-fix");
  await expect.poll(() => prompts(s).some((p) => p.includes("The first item of each page is dropped.")), { timeout: 30_000 }).toBe(true);

  // 3. 开 PR 被拦，写明还差什么。
  await typeLine(page, "/fake-run gh pr create --title t --body b");
  await expect.poll(() => denies(s).length).toBe(1);
  expect(denies(s)[0]).toContain("独立审查");

  // 4. 改好、提交，session 停下来：重审新的提交，过了，走到开 PR。
  writeFileSync(answer, JSON.stringify({ summary: "Fixed.", findings: [] }));
  writeFileSync(join(dir, "slice.ts"), "export const page = (a: number[], n: number) => a.slice(n * 10, n * 10 + 10);\n");
  git(dir, "commit", "-q", "-am", "start at the first item");
  await typeLine(page, "done");
  await expect.poll(() => reviews(s).length, { timeout: 30_000 }).toBe(2);
  await openTicketTab(page, "overview");
  await expect(box).toHaveAttribute("data-state", "passed");
  await expect(box).toContainText(git(dir, "rev-parse", "HEAD").slice(0, 7));
  await expect(strip.locator('[data-state="current"]')).toHaveAttribute("data-step", "open_pr");
  await shot(page, "after-passed");
  await typeLine(page, "/fake-run gh pr create --title t --body b");
  await expect.poll(() => fakeLog(s)).toContain(" gate allow gh pr create");
  expect(denies(s)).toHaveLength(1);
});

test("a review that cannot run is skipped with the reason, and the user can run it again", async ({ makeSandbox, launch }) => {
  test.skip(process.platform === "win32", "the fake gh is an sh wrapper: not supported on Windows");
  test.setTimeout(120_000);
  const s = makeSandbox({ gh: { branches: {}, prs: {} } });
  const answer = join(s.dir, "review.json");
  writeFileSync(answer, JSON.stringify({ error: "the reviewer fell over" }));
  // 刚在终端里打过字，信箱默认等 30 秒没打字才送：调短。
  s.env = { FAKE_CLAUDE_REVIEW_FILE: answer, SHIPHERD_GATE_TYPING_QUIET_MS: "1000" };
  const { page } = await launch(s);
  await startTicket(page, s);
  await step(page, "implement");
  await step(page, "self_review");
  await openTicketTab(page, "overview");
  const strip = page.getByTestId("ticket-workflow");
  const box = strip.getByTestId("independent-review");
  await expect(box).toHaveAttribute("data-state", "skipped", { timeout: 30_000 });
  await expect(box).toContainText(S.review.reason.error);
  await expect(strip.locator('[data-step="independent_review"]')).toHaveAttribute("data-state", "skipped");
  await expect(strip.locator('[data-state="current"]')).toHaveAttribute("data-step", "open_pr");
  await shot(page, "after-skipped");
  // 「轮到你」里有一张卡，写着原因。
  await openHome(page);
  await expect(page.locator(".home-page")).toContainText(S.review.noticeSkipped("REV-1", `${S.review.reason.error}（the reviewer fell over）`));
  await shot(page, "after-your-turn");
  // 流程设置里能选这一步；自带的预设不变。
  await openSettingsTab(page, "workflow");
  await page.getByTestId("workflow-add").click();
  const editor = page.getByTestId("workflow-editor");
  await editor.getByTestId("workflow-add-independent_review").click();
  await expect(editor.locator('[data-step="independent_review"]')).toHaveCount(1);
  await shot(page, "after-settings");
  await page.getByRole("button", { name: /REV-1/ }).first().click();
  await openTicketTab(page, "overview");

  writeFileSync(answer, JSON.stringify({ summary: "All good.", findings: [] }));
  await box.getByTestId("independent-review-again").click();
  await expect(box).toHaveAttribute("data-state", "passed", { timeout: 30_000 });
});
