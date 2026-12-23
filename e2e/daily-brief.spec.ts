import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { S, setUiLang, STRINGS } from "../src/renderer/src/strings";
import { completeWizard, expect, test, type Sandbox } from "./fixtures";

// 每日简报（BTL-319）：打开全局总控页就看得到，生成它不起任何 claude。
const fakeLog = (s: Sandbox) => (existsSync(s.fakeLog) ? readFileSync(s.fakeLog, "utf8") : "");
const claudeRuns = (s: Sandbox) => fakeLog(s).split("\n").filter((l) => / (interactive|headless) /.test(l));
const SHOTS = process.env.BRIEF_SHOTS;

/** 2 个 epic，各有已合并、进行中、等 review 的 ticket，加一个待回答的提问。 */
function seed(dbFile: string, root: string, zh: boolean) {
  const db = new DatabaseSync(dbFile);
  const now = Date.now();
  const hour = 3_600_000;
  const feature = db.prepare("INSERT INTO features (name, workspace_dir, created_at, brief) VALUES (?, ?, ?, '')");
  const ticket = db.prepare("INSERT INTO tickets (key, title, repo_path, work_mode, worktree_path, branch, status, created_at, feature_id) VALUES (?, ?, '', 'branch', NULL, '', 'active', ?, ?)");
  const pr = db.prepare(
    `INSERT INTO ticket_prs (ticket_key, url, slug, repo_id, number, head_branch, state, review, ci, head_sha, opened_at, merged_at, source, linked_at, checked_at, title, author, status_changed_at)
     VALUES (?, ?, 'fernleaf/web', NULL, ?, ?, ?, NULL, ?, 'abc', ?, ?, 'branch', ?, ?, ?, 'me', ?)`,
  );
  const ask = db.prepare("INSERT INTO inbox_items (kind, session_id, ticket_key, feature_id, text, options, status, created_at) VALUES ('decision', 's-ask', ?, ?, ?, ?, 'pending', ?)");
  const t = (en: string, cn: string) => (zh ? cn : en);
  const epics = [t("Offline sync", "离线同步"), t("Sharing", "分享功能")];
  let n = 40;
  epics.forEach((name, e) => {
    const fid = Number(feature.run(name, join(root, `epic-${e}`), now - 10 * 24 * hour).lastInsertRowid);
    const add = (key: string, title: string, state: "open" | "merged", ci: string) => {
      ticket.run(key, title, now - 5 * 24 * hour, fid);
      n += 1;
      pr.run(key, `https://github.com/fernleaf/web/pull/${n}`, n, `feature/${key}`, state, ci, now - 30 * hour, state === "merged" ? now - 3 * hour : null, now, now, title, now - 3 * hour);
      return fid;
    };
    const base = (e + 1) * 100;
    add(`FERN-${base + 1}`, t("Queue edits while offline", "断网时先把修改排队"), "merged", "passing");
    add(`FERN-${base + 2}`, t("Show a sync badge", "列表里显示同步状态"), "open", "passing");
    add(`FERN-${base + 3}`, t("Retry failed uploads", "上传失败自动重试"), "open", "failing");
    add(`FERN-${base + 4}`, t("Export a note as a link", "笔记导出成链接"), "open", "pending");
    if (e === 0) ask.run(`FERN-${base + 2}`, fid, t("Keep the old badge color?", "同步标记沿用旧颜色吗？"), JSON.stringify([t("Keep", "沿用"), t("Change", "换一个")]), now - hour);
  });
  // 迁移过的库里可能已经有启动时存下的简报：清掉，让它按种好的数据重算。
  db.exec("DELETE FROM daily_briefs");
  db.close();
}

const openShipherd = async (page: import("@playwright/test").Page, name: string) => {
  await page.locator(".sidebar").getByRole("button", { name, exact: true }).click();
  return page.locator(".shipherd-page .daily-brief");
};

test("nothing to do: the global control page says so, and no claude is started (BTL-319)", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { page } = await launch(s);
  await completeWizard(page, s);
  const brief = await openShipherd(page, S.shipherdNav);
  await expect(brief).toContainText(S.brief.nothing);
  await brief.getByRole("button", { name: S.brief.refresh, exact: true }).click();
  await expect(brief).toContainText(S.brief.nothing);
  expect(claudeRuns(s)).toEqual([]);
});

for (const lang of ["zh", "en"] as const) {
  test(`the brief lists what needs you, what got done and what is in progress; rows open (${lang}, BTL-319)`, async ({ makeSandbox, launch }) => {
    const s = makeSandbox();
    s.lang = lang;
    const T = STRINGS[lang];
    setUiLang(lang);
    try {
      const first = await launch(s);
      await completeWizard(first.page, s);
      await first.app.close();
      seed(join(s.shipherdHome, "app.db"), s.dir, lang === "zh");
      const { page } = await launch(s);
      const brief = await openShipherd(page, T.shipherdNav);
      await expect(brief.locator(".brief-attention")).toContainText("FERN-102");
      await expect(brief.locator(".brief-done")).toContainText("FERN-101");
      await expect(brief.locator(".brief-done")).toContainText("FERN-201");
      await expect(brief.locator(".brief-doing")).toContainText("FERN-104");
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.setViewportSize({ width: 1400, height: 1100 });
        await brief.evaluate((el) => (el.style.maxHeight = "none"));
        await brief.screenshot({ path: join(SHOTS, `brief-${lang}.png`) });
        await brief.evaluate((el) => (el.style.maxHeight = ""));
        await page.screenshot({ path: join(SHOTS, `page-${lang}.png`) });
      }
      expect(claudeRuns(s)).toEqual([]);
      await brief.locator(".brief-done").getByRole("button", { name: "FERN-101", exact: true }).click();
      await expect(page.locator(".ticket-page")).toContainText("FERN-101");
      await expect(page.locator(".shipherd-page")).toHaveCount(0);
    } finally {
      setUiLang("zh");
    }
  });
}

test("picking an earlier day shows that day's saved brief, not today's (BTL-319)", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const first = await launch(s);
  await completeWizard(first.page, s);
  await first.app.close();
  const d = new Date(Date.now() - 24 * 3_600_000);
  const day = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  const saved = {
    day, generatedAt: d.getTime(), since: d.getTime() - 3_600_000, attention: [], doing: [], unattended: [],
    done: [{ ticketKey: "OLD-1", featureId: null, epic: null, title: "old work", target: null, how: "merged", what: "old work", prs: [], at: d.getTime() }],
  };
  const db = new DatabaseSync(join(s.shipherdHome, "app.db"));
  db.prepare("INSERT OR REPLACE INTO daily_briefs (day, generated_at, payload) VALUES (?, ?, ?)").run(day, saved.generatedAt, JSON.stringify(saved));
  db.close();
  const { page } = await launch(s);
  const brief = await openShipherd(page, S.shipherdNav);
  await expect(brief).toContainText(S.brief.nothing);
  await brief.getByRole("combobox", { name: S.brief.history }).selectOption(day);
  await expect(brief.locator(".brief-done")).toContainText("OLD-1");
});
