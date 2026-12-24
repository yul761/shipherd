import type { Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { M } from "../src/main/strings";
import { WF } from "../src/main/workflow/strings";
import { S } from "../src/renderer/src/strings";
import { completeWizard, create, expect, FAKE_GH_ORIGIN, ghCalls, makeGitRepo, openTab, setGlobalFastWorkflow, terminalText, test, unsupportedGhCalls, type Sandbox, newButton, openTicketTab } from "./fixtures";

/** 在当前显示的终端里输入一行并回车。 */
async function typeLine(page: Page, line: string): Promise<void> {
  await page.locator(".terminal-wrap:visible .xterm").click();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

/** 在当前打开的 feature 页上建一个只用 backend 的 ticket（worktree 方式）；建完停在 ticket 页。 */
async function newBackendTicket(page: Page, key: string): Promise<void> {
  await page.locator(".feature-page").getByRole("button", { name: `+ ${S.newTicket}`, exact: true }).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill(key);
  await page.locator(".modal").getByRole("checkbox", { name: "frontend", exact: true }).uncheck();
  await page.locator(".modal").getByRole("checkbox", { name: "backend", exact: true }).check();
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: key, exact: true })).toBeVisible();
}

const git = (dir: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", "-C", dir, ...a], { encoding: "utf8" }).trim();

function db(s: Sandbox): DatabaseSync {
  // Shipherd 也开着这个库：等它的写锁，不直接报 SQLITE_BUSY。
  return new DatabaseSync(join(s.shipherdHome, "app.db"), { timeout: 5000 });
}

/** 终端会折行：比较时去掉所有空白。 */
const squash = (t: string) => t.replace(/\s+/g, "");

/**
 * 设计文档 2026-11-04（合并总控）：两个 ticket 在同一个仓库里改了同一行 → 默认流程下 DMS-1 的 session 自己合被拦（BTL-322：等用户或总控来合）
 * → 工作流程设成总控合（「快速」），DMS-1 的 PR CI 绿 → DMS-2 占着合并 → epic 总控合 DMS-1 被 gate 拦下（等 DMS-2）
 * → 「现在」页的“最近合并”有这条 → DMS-2 真的合进 main 后，停着的总控收到“已经合完” → 再合是 rebase 提醒
 * → 不审核的命令不发请求 → Shipherd 不在时立即放行。
 */
test("merge coordinator: a conflicting merge waits for the holder, is told when it merges, then is asked to rebase", async ({ makeSandbox, launch }) => {
  // /fake-run 用 Git Bash 执行带 Windows 路径的命令、gate 的引号解析和 Git Bash 的不一样：Windows 上还没验证过。
  test.skip(process.platform === "win32", "not verified on Windows yet: /fake-run passes Windows paths through Git Bash and the gate's command parser");
  const s = makeSandbox({ gh: { branches: {}, prs: {} } });
  // 刚在终端里打过字：通知默认要等用户 30 秒没打字才贴，这里调短。
  s.env = { SHIPHERD_GATE_CHECK_MS: "500", SHIPHERD_GATE_TYPING_QUIET_MS: "1000" };
  const fakeLog = () => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");
  const gateDir = join(s.shipherdHome, "gate");
  const requests = join(gateDir, "requests");
  const { page } = await launch(s);
  await completeWizard(page, s);

  // 1. feature 下两个只用 backend 的 ticket（worktree 方式）。
  const shop = join(s.dir, "shop");
  makeGitRepo(join(shop, "frontend"));
  // backend 带 GitHub 的 origin（https 关着，不连网）：DMS-1 的 PR 按它认。
  makeGitRepo(join(shop, "backend"), FAKE_GH_ORIGIN);
  await (await newButton(page, "newFeature")).click();
  await page.getByLabel(S.featureName, { exact: true }).fill("checkout");
  const dir = page.getByRole("textbox", { name: `${S.repo} ${S.pick}`, exact: true });
  await dir.fill(shop);
  await dir.blur();
  await expect(page.getByText(S.subReposFound(2), { exact: true })).toBeVisible();
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: "checkout", exact: true })).toBeVisible();
  await newBackendTicket(page, "DMS-1");
  await page.locator(".feature-link").getByRole("button", { name: "checkout", exact: true }).click();
  await newBackendTicket(page, "DMS-2");

  let d = db(s);
  const repos = d.prepare("SELECT ticket_key, repo_path, branch, worktree_path FROM ticket_repos ORDER BY ticket_key").all() as {
    ticket_key: string; repo_path: string; branch: string; worktree_path: string;
  }[];
  expect(repos.map((r) => r.ticket_key)).toEqual(["DMS-1", "DMS-2"]);
  const [one, two] = repos;
  const backend = one.repo_path;
  expect(two.repo_path).toBe(backend);
  d.close();

  // 2. 两个 worktree 改 README.md 的同一行并提交。
  for (const r of repos) {
    writeFileSync(join(r.worktree_path, "README.md"), `${r.ticket_key} was here\n`);
    git(r.worktree_path, "commit", "-q", "-am", `${r.ticket_key} edits the readme`);
  }

  const mainBefore = git(backend, "rev-parse", "main");
  const merge = `git -C ${backend} merge ${one.branch}`;
  const denies = () => fakeLog().split("\n").filter((l) => l.includes(" gate deny "));
  /** 假 claude 收到过含这句话的输入（经信箱送来的提醒、通知）。 */
  const received = (part: string) => [...fakeLog().matchAll(/ prompt (.+)$/gm)].some((m) => (JSON.parse(m[1]) as string).includes(part));
  /** 终端里最后一次「收到：」之后（这一轮回了什么）含这句话：那条输入处理完了，可以输入下一条。 */
  const answered = (part: string) =>
    expect
      .poll(async () => {
        const t = squash(await terminalText(page));
        return t.slice(t.lastIndexOf("收到："));
      })
      .toContain(squash(part));

  // 3. 默认流程下 ticket session 自己合：被拦（等用户或总控来合），main 没动。
  await page.locator(".sidebar .feature-tickets .ticket").filter({ hasText: "DMS-1" }).click();
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await typeLine(page, `/fake-run ${merge}`);
  await expect.poll(() => denies().length).toBe(1);
  expect(denies()[0]).toContain(WF().mergeDefaultWait);
  expect(git(backend, "rev-parse", "main")).toBe(mainBefore);

  // 4. 流程改成总控合，DMS-1 开了 PR、CI 绿：epic 总控被叫醒「可以合」（合并前的步骤都过了）。DMS-2 拿着合并占位（本地合并进 main）。
  await setGlobalFastWorkflow(page);
  const url = "https://github.com/acme/app/pull/71";
  const row = { number: 71, url, state: "OPEN" as const, headRefName: one.branch, createdAt: new Date().toISOString(), mergedAt: null, closedAt: null };
  s.setGh({
    branches: { [one.branch]: [row] },
    prs: {
      [url]: {
        ...row, baseRefName: "main", isDraft: false, reviewDecision: "", headRefOid: git(backend, "rev-parse", one.branch), author: { login: "dev" },
        reviews: [], comments: [], commits: [], statusCheckRollup: [{ __typename: "StatusContext", context: "test", state: "SUCCESS", targetUrl: "" }],
      },
    },
  });
  await page.locator(".sidebar .feature-tickets .ticket").filter({ hasText: "DMS-1" }).click();
  await page.locator(".feature-link").getByRole("button", { name: "checkout", exact: true }).click();
  await openTab(page, S.lay.tabControl);
  await page.locator(".feature-page").getByRole("button", { name: `+ ${S.newCoordinator}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await expect.poll(() => received("PR #71 CI 全绿"), { timeout: 60_000 }).toBe(true);
  await answered("可以合");

  d = db(s);
  d.prepare("INSERT INTO merge_holds (repo_path, branch, target, kind, pr_url, session_id, ticket_key, created_at) VALUES (?, ?, 'main', 'local', NULL, NULL, 'DMS-2', ?)")
    .run(backend, two.branch, Date.now());
  d.close();

  // 总控合 DMS-1：被拦下，理由说等 DMS-2，main 没动。
  await typeLine(page, `/fake-run ${merge}`);
  await expect.poll(() => denies().length).toBe(2);
  expect(denies()[1]).toContain("DMS-2");
  await expect.poll(() => terminalText(page)).toContain("denied:");
  expect(git(backend, "rev-parse", "main")).toBe(mainBefore);

  // 5. 首页「运行情况」里的“最近合并”（默认收起）展开后有这一行。
  await page.getByRole("button", { name: S.home, exact: true }).click();
  const more = page.locator(".home-more-fold > h3 .section-toggle");
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
  const section = page.locator("section.now-merges:not([data-testid])");
  const toggle = section.locator(".section-toggle");
  await expect(toggle).toContainText(S.nowRecentMerges);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(section.locator(".merge-event")).toHaveCount(0);
  await toggle.click();
  await expect(section.locator(".merge-event").filter({ hasText: "DMS-1" }).filter({ hasText: "DMS-2" })).toHaveCount(1);

  // 6. DMS-2 真的合进 main：停着等输入的总控收到“已经合完”。
  await page.locator(".sidebar .feature-tickets .ticket").filter({ hasText: "DMS-1" }).click();
  await page.locator(".feature-link").getByRole("button", { name: "checkout", exact: true }).click();
  await openTab(page, S.lay.tabControl);
  await expect.poll(() => terminalText(page)).toContain("denied:");
  git(backend, "merge", "-q", "--ff-only", two.branch);
  // 通知排进信箱、作为输入交给 claude（前面是信箱的说明）：等它这一轮结束（回了“收到”）再输入下一条。
  await answered(M().gateMergedNotice("DMS-2（checkout）"));

  // 7. 再合并：这次是 rebase 提醒。同时看着请求目录：审核的命令会写请求文件（第 8 步的对照）。
  const seen: string[] = [];
  const watcher = watch(requests, (_e, name) => seen.push(String(name)));
  try {
    await typeLine(page, `/fake-run ${merge}`);
    await expect.poll(() => denies().length).toBe(3);
    expect(denies()[2]).toContain("rebase");
    await expect.poll(() => seen.length).toBeGreaterThan(0);
    // 等 Shipherd 删掉这次的请求文件、watcher 送完它的事件，再清空。
    await expect.poll(() => readdirSync(requests)).toEqual([]);
    await page.waitForTimeout(500);

    // 8. 不审核的命令：没有 gate 请求。
    seen.length = 0;
    await typeLine(page, "/fake-run git status");
    await expect.poll(fakeLog).toContain(" gate allow git status\n");
    // 给 watcher 一点时间送达事件。
    await page.waitForTimeout(500);
  } finally {
    watcher.close();
  }
  expect(seen).toEqual([]);
  expect(readdirSync(requests)).toEqual([]);

  // 9. Shipherd 不在（没有 alive.json）：立即放行。
  rmSync(join(gateDir, "alive.json"));
  await typeLine(page, `/fake-run ${merge}`);
  await expect.poll(fakeLog).toContain(` gate allow ${merge}\n`);
  const at = (prefix: string) => {
    const l = fakeLog().split("\n").filter((x) => x.includes(prefix)).at(-1)!;
    return Date.parse(l.split(" ")[0]);
  };
  expect(at(` gate allow ${merge}`) - at(` fake-run ${merge}`)).toBeLessThan(2000);
  expect(unsupportedGhCalls(s)).toEqual([]);
});

/**
 * BTL-322：什么都不设的默认流程。PR 走到等用户看（CI 绿；请不动 bot，session 写明原因跳过，BTL-324），epic 总控收不到任何催合并的消息；
 * ticket session 跑 gh pr merge 被拦、提示等用户或总控来合；epic 总控跑 gh pr merge 和本地合并都放行。
 */
test("default workflow: nobody is told to merge, a ticket session is stopped, the epic coordinator can merge", async ({ makeSandbox, launch }) => {
  test.skip(process.platform === "win32", "the fake gh is an sh wrapper, and /fake-run passes Windows paths through Git Bash");
  test.setTimeout(120_000);
  const s = makeSandbox({ gh: { branches: {}, prs: {} } });
  const fakeLog = () => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");
  const denies = () => fakeLog().split("\n").filter((l) => l.includes(" gate deny "));
  const prompts = () => [...fakeLog().matchAll(/ prompt (.+)$/gm)].map((m) => JSON.parse(m[1]) as string);
  const mergeCalls = () => ghCalls(s).filter((a) => a[0] === "pr" && a[1] === "merge");
  const { page } = await launch(s);
  await completeWizard(page, s);
  const shop = join(s.dir, "shop");
  makeGitRepo(join(shop, "frontend"));
  makeGitRepo(join(shop, "backend"), FAKE_GH_ORIGIN);
  await create(page, await newButton(page, "newFeature"), S.featureName, "checkout", shop);

  // 1. 先开总控，后面它该收的都收得到。
  await openTab(page, S.lay.tabControl);
  await page.locator(".feature-page").getByRole("button", { name: `+ ${S.newCoordinator}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await newBackendTicket(page, "DMS-1");
  const d = db(s);
  const one = d.prepare("SELECT repo_path, branch, worktree_path FROM ticket_repos WHERE ticket_key = 'DMS-1'").get() as { repo_path: string; branch: string; worktree_path: string };
  const backend = one.repo_path;
  writeFileSync(join(one.worktree_path, "README.md"), "DMS-1 was here\n");
  git(one.worktree_path, "commit", "-q", "-am", "DMS-1 edits the readme");

  // 2. session 标过写代码和自审；开了 PR、CI 绿：走到 bot review，对外动作没开，交给 session 去请。
  for (const step of ["implement", "self_review"]) {
    d.prepare("INSERT OR IGNORE INTO workflow_progress (ticket_key, step, done_at, detail, source) VALUES ('DMS-1', ?, ?, NULL, 'session')").run(step, Date.now());
  }
  const url = "https://github.com/acme/app/pull/71";
  const row = { number: 71, url, state: "OPEN" as const, headRefName: one.branch, createdAt: new Date().toISOString(), mergedAt: null, closedAt: null };
  s.setGh({
    branches: { [one.branch]: [row] },
    prs: {
      [url]: {
        ...row, baseRefName: "main", isDraft: false, reviewDecision: "", headRefOid: git(backend, "rev-parse", one.branch), author: { login: "dev" },
        reviews: [], comments: [], commits: [], statusCheckRollup: [{ __typename: "StatusContext", context: "test", state: "SUCCESS", targetUrl: "" }],
      },
    },
  });
  // 开 ticket session：它收到流程提醒、停下来，Shipherd 就马上重查这个 ticket 的 PR。只等轮询的话，轮询可能在假 PR 写好之前先查过一次，
  // 没开 session 的分支半小时后才再查。
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await expect.poll(() => (d.prepare("SELECT ci FROM ticket_prs WHERE number = 71").get() as { ci: string } | undefined)?.ci, { timeout: 60_000 }).toBe("passing");
  await openTicketTab(page, "overview");
  const strip = page.getByTestId("ticket-workflow");
  await expect(strip.locator('[data-state="current"]')).toHaveAttribute("data-step", "bot_review");
  await expect.poll(() => (d.prepare("SELECT status FROM workflow_bot_requests WHERE ticket_key = 'DMS-1'").get() as { status: string } | undefined)?.status).toBe("asked_session");
  // session 收到「自己去请」的提醒，请不动，用 workflow_step_done 写明原因跳过：流程停在「人工 review」，条上写着原因。
  await expect.poll(() => prompts().some((p) => p.includes(WF().botSkipHint)), { timeout: 30_000 }).toBe(true);
  await openTicketTab(page, "terminal");
  await typeLine(page, `/fake-mcp workflow_step_done ${JSON.stringify({ step: "bot_review", note: "no Copilot on this repo" })}`);
  await openTicketTab(page, "overview");
  await expect(strip.locator('[data-state="current"]')).toHaveAttribute("data-step", "human_review", { timeout: 20_000 });
  await expect(strip.locator('[data-step="bot_review"]')).toHaveAttribute("data-state", "skipped");
  await expect(strip.getByTestId("workflow-skipped")).toContainText("no Copilot on this repo");
  // 再过几轮轮询（e2e 里 2 秒一轮）：谁都没收到催合并的消息。
  await page.waitForTimeout(6000);
  expect(prompts().filter((p) => p.includes("可以合"))).toEqual([]);
  expect((d.prepare("SELECT body FROM session_messages").all() as { body: string }[]).filter((m) => m.body.includes("可以合"))).toEqual([]);
  const coordinator = d.prepare("SELECT id FROM sessions WHERE coordinator = 1").get() as { id: string };
  expect(d.prepare("SELECT body FROM session_messages WHERE to_session = ?").all(coordinator.id)).toEqual([]);
  d.close();

  // 3. ticket session 合：gh pr merge 被拦，提示等用户或总控，不提设流程。
  const ghMerge = "gh pr merge 71 -R acme/app --squash";
  await openTicketTab(page, "terminal");
  await typeLine(page, `/fake-run ${ghMerge}`);
  await expect.poll(() => denies().length).toBe(1);
  expect(denies()[0]).toContain(WF().mergeDefaultWait);
  expect(mergeCalls()).toEqual([]);
  // 换成 gh api、或者先切到 main 再合：一样被拦，提示也一样（BTL-326）。
  const mainBefore = git(backend, "rev-parse", "main");
  const switchAndMerge = `git -C ${backend} checkout -q main && git -C ${backend} merge -q ${one.branch}`;
  for (const [i, c] of ["gh api -X PUT repos/acme/app/pulls/71/merge", switchAndMerge].entries()) {
    await typeLine(page, `/fake-run ${c}`);
    await expect.poll(() => denies().length).toBe(i + 2);
    expect(denies()[i + 1]).toContain(WF().mergeDefaultWait);
  }
  expect(ghCalls(s).filter((x) => x.includes("PUT"))).toEqual([]);
  expect(git(backend, "rev-parse", "main")).toBe(mainBefore);

  // 4. epic 总控合：gh pr merge 放行。
  await page.locator(".feature-link").getByRole("button", { name: "checkout", exact: true }).click();
  await openTab(page, S.lay.tabControl);
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await typeLine(page, `/fake-run ${ghMerge}`);
  await expect.poll(fakeLog).toContain(` gate allow ${ghMerge}\n`);
  expect(mergeCalls()).toHaveLength(1);

  // 5. 本地合进 main 也放行，真的合进去了。
  await typeLine(page, `/fake-run ${switchAndMerge}`);
  await expect.poll(fakeLog).toContain(` gate allow ${switchAndMerge}\n`);
  await expect.poll(() => git(backend, "rev-parse", "main")).toBe(git(backend, "rev-parse", one.branch));
  expect(denies()).toHaveLength(3);
  expect(unsupportedGhCalls(s)).toEqual([]);
});
