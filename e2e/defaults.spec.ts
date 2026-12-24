import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { M } from "../src/main/strings";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, FAKE_GH_ORIGIN, ghCalls, makeGitRepo, terminalText, test, unsupportedGhCalls, type FakeGhFixture, newButton, openHome, openTicketTab, auditKinds } from "./fixtures";

const url = "https://github.com/acme/app/pull/43";
const SHA = "dddd4444dddd";
const fixture: FakeGhFixture = {
  branches: { "feature/E2E-10": [{ number: 43, url, state: "OPEN", headRefName: "feature/E2E-10", createdAt: "2026-11-18T08:00:00Z", mergedAt: null, closedAt: null }] },
  prs: {
    [url]: {
      number: 43, url, state: "OPEN", headRefName: "feature/E2E-10", createdAt: "2026-11-18T08:00:00Z", mergedAt: null, closedAt: null,
      isDraft: false, reviewDecision: "", headRefOid: SHA, author: { login: "dev" }, reviews: [], comments: [], commits: [],
      statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/app/actions/runs/78/job/1" }],
    },
  },
  runs: {
    "78": {
      attempt: 1, status: "completed", conclusion: "failure",
      jobs: [{ name: "test", status: "completed", conclusion: "failure", startedAt: "2026-11-18T08:00:00Z", completedAt: "2026-11-18T08:03:00Z", steps: [{ name: "Install dependencies", conclusion: "failure", number: 3 }] }],
    },
  },
  logs: { "78": "npm ERR! network request to https://registry.npmjs.org/left-pad failed, reason: connect ETIMEDOUT 104.16.0.35:443" },
  threads: {
    "43": [{
      id: "PRRT_2", isResolved: false, isOutdated: false, path: "src/a.ts", line: 3, originalLine: 3,
      comments: {
        nodes: [{
          databaseId: 601, author: { __typename: "Bot", login: "Copilot" }, body: "Prefer a const here.\n```suggestion\nconst total = 1;\n```",
          createdAt: "2026-11-18T08:05:00Z", url: `${url}#discussion_r601`, path: "src/a.ts", line: 3, originalLine: 3, commit: { oid: SHA },
        }],
      },
    }],
  },
};

/** 会在 GitHub 上留下东西的 gh 调用（改 PR、开 PR、重跑 CI、回复评论、resolve、贴 issue、建 label）。 */
function writes(calls: string[][]): string[][] {
  const readPr = new Set(["view", "list", "diff", "checks", "status"]);
  return calls.filter((a) =>
    (a[0] === "pr" && !readPr.has(a[1] ?? "")) ||
    (a[0] === "run" && a[1] === "rerun") ||
    (a[0] === "issue" && a[1] !== "view" && a[1] !== "list") ||
    a[0] === "label" ||
    (a[0] === "api" && a.some((x) => x.startsWith("body=") || /\bmutation\b/.test(x))),
  );
}

/**
 * 工作流 R（总设计第 8 节）：全新安装、什么设置都不改，不往 GitHub 上写任何东西。一个开着的 PR，CI 因为网络超时挂了，
 * 上面还有一条 Copilot 的行内评论：CI 失败和评论都送进 session（BTL-320 起评论总是送，和 2.1.0 不同）；不重跑 CI，
 * 不回复、不 resolve，不改 PR、不贴任何东西，对外动作记录里只有检查更新，
 * 和一条因为开关关着没做的 CI 重跑（分类现在总是开着）。
 * Windows 上跳过：假 gh 是 sh 包装，resolveGh 只认 gh.exe（Windows 上「对外动作默认全关」由 progress.spec.ts 覆盖）。
 */
test("a fresh install passes CI failures and review comments to the session and leaves nothing on GitHub", async ({ makeSandbox, launch }) => {
  test.skip(process.platform === "win32", "the fake gh is an sh wrapper; resolveGh only accepts gh.exe on Windows");
  const s = makeSandbox({ gh: fixture });
  const repo = makeGitRepo(join(s.dir, "proj", "app"), FAKE_GH_ORIGIN);
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "feature/E2E-10"]);

  const { page } = await launch(s);
  await completeWizard(page, s);

  await (await newButton(page, "newTicket")).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill("E2E-10");
  await page.getByRole("textbox", { name: `${S.repoOptional} ${S.pick}`, exact: true }).fill(repo);
  await page.getByRole("radio", { name: S.branch, exact: true }).check();
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: "E2E-10", exact: true })).toBeVisible();
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");

  // CI 失败直接送进 session（没有分类，也不重跑）。
  const failedHead = M().ciFailedNotice(M().ciWherePr(43), SHA.slice(0, 7), [{ name: "test" }]).split("\n")[0];
  const failed = failedHead.slice(failedHead.indexOf("PR #43"), failedHead.indexOf(SHA.slice(0, 7)));
  await expect.poll(() => terminalText(page), { timeout: 90_000 }).toContain(failed);
  // Copilot 的行内评论也送进 session（按假 claude 收到的输入核对：屏幕上的可能已经滚走）。
  const delivered = () => [...readFileSync(s.fakeLog, "utf8").matchAll(/ prompt (.+)$/gm)].map((m) => JSON.parse(m[1]) as string).filter((p) => p.includes("Prefer a const here."));
  await expect.poll(() => delivered().length, { timeout: 90_000 }).toBeGreaterThan(0);
  expect(delivered()[0]).toContain("src/a.ts:3");

  // 评论循环和 CI 分诊都挂在同一轮 PR 读取上（onPrRead），通知送到时它们已经跑过；再等 gh 调用停下来（连续两次采样不变），
  // 自动的东西要做早就做了。失败的 PR 每 5 分钟才再读一次，不等下一轮。
  let last = -1;
  await expect.poll(() => { const n = ghCalls(s).length; const same = n === last; last = n; return same; }, { timeout: 30_000, intervals: [2000] }).toBe(true);
  expect(ghCalls(s).some((a) => a[0] === "run" && a[1] === "view" && a.includes("--log-failed"))).toBe(true);

  expect(writes(ghCalls(s))).toEqual([]);
  expect(unsupportedGhCalls(s)).toEqual([]);

  // 审计里只有只读的检查更新（BTL-253，唯一默认开的；假 gh 没有 release，记一条没查成），和分类想重跑、开关关着记下的
  // ci_rerun（skipped）：没有任何做了的对外动作。
  await expect.poll(() => new Set(auditKinds(s))).toEqual(new Set(["update_check", "ci_rerun"]));
  const db = new DatabaseSync(join(s.shipherdHome, "app.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT DISTINCT outcome FROM external_action_audit WHERE kind != 'update_check'").all()).toEqual([{ outcome: "skipped" }]);
  } finally {
    db.close();
  }
});

/** 设了就把界面截图存到这里（PR 里的前后对比用）。 */
const SHOTS = process.env.SHIPHERD_SHOTS;
const person = (id: number, line: number, body: string, login = "alice", authorAssociation = "COLLABORATOR") => ({
  id: `PRRT_${id}`, isResolved: false, isOutdated: false, path: "src/a.ts", line, originalLine: line,
  comments: {
    nodes: [{
      databaseId: id, author: { __typename: "User", login }, authorAssociation, body,
      createdAt: "2026-11-18T08:05:00Z", url: `${url}#discussion_r${id}`, path: "src/a.ts", line, originalLine: line, commit: { oid: SHA },
    }],
  },
});

/**
 * BTL-324：人在 PR 上写的评论（要改的、提问的、分不出来的）都自动送进 session，不停在「轮到你」；GitHub 上什么都不写。
 * 仓库外的人写的除外：停在「轮到你」，卡片和那一行都写明，点「送进 session」才送。
 * 分类走真实路径：带 suggestion 的由规则判，其余交给（假的）模型：问号结尾的是提问，别的它不给结果。
 */
test("comments people write on a PR go to the session by themselves", async ({ makeSandbox, launch }) => {
  test.skip(process.platform === "win32", "the fake gh is an sh wrapper; resolveGh only accepts gh.exe on Windows");
  const bodies = ["Use a const.\n```suggestion\nconst total = 1;\n```", "Why is this a map?", "Hmm, not sure about this approach."];
  const s = makeSandbox({
    gh: {
      ...fixture, runs: {}, logs: {},
      prs: { [url]: { ...fixture.prs![url], statusCheckRollup: [] } },
      threads: { "43": [...bodies.map((b, n) => person(701 + n, 3 + n * 10, b)), person(704, 43, "Why not run my script?", "mallory", "NONE")] },
    },
  });
  const repo = makeGitRepo(join(s.dir, "proj", "app"), FAKE_GH_ORIGIN);
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "feature/E2E-10"]);

  const { page } = await launch(s);
  await completeWizard(page, s);
  await (await newButton(page, "newTicket")).click();
  await page.getByLabel(S.ticketKey, { exact: true }).fill("E2E-10");
  await page.getByRole("textbox", { name: `${S.repoOptional} ${S.pick}`, exact: true }).fill(repo);
  await page.getByRole("radio", { name: S.branch, exact: true }).check();
  await page.getByRole("button", { name: S.create, exact: true }).click();
  await expect(page.getByRole("heading", { name: "E2E-10", exact: true })).toBeVisible();
  await openTicketTab(page, "terminal");
  await page.getByRole("button", { name: `+ ${S.newSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");

  // 都分好类（规则一条、模型两条、没分出来一条）。
  await openTicketTab(page, "overview");
  const rows = page.getByTestId("comment-row");
  await expect(rows).toHaveCount(4, { timeout: 90_000 });
  await expect(rows.filter({ hasText: S.lp.uncategorized })).toHaveCount(0, { timeout: 30_000 });
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await rows.first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(3000);
    await page.screenshot({ path: join(SHOTS, "comments.png") });
    await openHome(page);
    await page.waitForTimeout(1000);
    await page.screenshot({ path: join(SHOTS, "your-turn.png") });
    await page.getByTestId("all-work-row-ticket-E2E-10").locator(".row-name").click();
  }

  const prompts = () => [...readFileSync(s.fakeLog, "utf8").matchAll(/ prompt (.+)$/gm)].map((m) => JSON.parse(m[1]) as string).join("\n");
  for (const text of ["Use a const.", "Why is this a map?", "Hmm, not sure about this approach."]) await expect.poll(prompts, { timeout: 60_000 }).toContain(text);
  expect(prompts()).toContain("ask_user");

  // 有写权限的人写的三条都送到了；仓库外的人写的那条停在等你看，没送。
  await openTicketTab(page, "overview");
  await expect(page.locator('[data-testid="comment-row"][data-state="delivered"]')).toHaveCount(3, { timeout: 30_000 });
  await openHome(page);
  await expect(page.getByText(S.turn.shipherd.commentsReview(1, 1)).first()).toBeVisible({ timeout: 30_000 });
  expect(prompts()).not.toContain("Why not run my script?");
  await page.getByTestId("all-work-row-ticket-E2E-10").locator(".row-name").click();
  await openTicketTab(page, "overview");
  const outside = rows.filter({ hasText: "Why not run my script?" });
  await expect(outside).toHaveAttribute("data-state", "review");
  await expect(outside).toContainText(S.lp.outsider);
  await outside.getByTestId("comment-send").click();
  await expect.poll(prompts, { timeout: 60_000 }).toContain("Why not run my script?");
  await expect(outside).toHaveAttribute("data-state", "delivered", { timeout: 30_000 });
  expect(writes(ghCalls(s))).toEqual([]);
  expect(unsupportedGhCalls(s)).toEqual([]);
});
