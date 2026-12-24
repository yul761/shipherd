import { describe, expect, it } from "vitest";
import { computeDod, missingLines, parseDodInput, parseDodLines, type DodItem, type DodPr } from "./dod";
import type { EvidenceItem, EvidenceKind } from "./evidence";

describe("parseDodInput", () => {
  it("splits bulleted, numbered and checkbox text into items and keeps continuation lines", () => {
    expect(parseDodInput("Acceptance criteria:\n- user can log in\n  with email\n* errors are shown\n1. export works\n2) import works\n- [ ] no crash")).toEqual([
      "user can log in with email", "errors are shown", "export works", "import works", "no crash",
    ]);
  });
  it("keeps unstructured text as one item", () => {
    expect(parseDodInput("The page loads fast.\nAlso on Windows.")).toEqual(["The page loads fast.\nAlso on Windows."]);
  });
  it("takes an array item by item, dropping blanks and non-strings", () => {
    expect(parseDodInput(["a - b", " ", 3, "c"])).toEqual(["a - b", "c"]);
  });
  it("does not eat requirements that are not headings, or decimals that look like numbering", () => {
    expect(parseDodInput("Export works offline\n- errors are shown")).toEqual(["Export works offline", "errors are shown"]);
    expect(parseDodInput("## Criteria\n验收条件：\n1.支持导出\n2、支持导入")).toEqual(["支持导出", "支持导入"]);
    expect(parseDodInput("- latency under\n1.5 s latency")).toEqual(["latency under 1.5 s latency"]);
  });
  it("does not take a version like 3.x for numbering, but still splits 1.中文 and 1) x (BTL-323)", () => {
    expect(parseDodInput("升级到新版\n3.x 插件仍能加载")).toEqual(["升级到新版\n3.x 插件仍能加载"]);
    expect(parseDodInput("- 新接口可用\n- 3.x 插件仍能加载")).toEqual(["新接口可用", "3.x 插件仍能加载"]);
    expect(parseDodLines("3.x 插件仍能加载\n3.* 也行")).toEqual(["3.x 插件仍能加载", "3.* 也行"]);
    expect(parseDodInput("1. 做某事\n2.做某事（中文）\n3) x\n4.「导出」可用\n5.`pnpm test` 通过")).toEqual(["做某事", "做某事（中文）", "x", "「导出」可用", "`pnpm test` 通过"]);
  });
  it("reads a one-per-line box line by line, bullets or not", () => {
    expect(parseDodLines("login works\n\n- export works\n2) import works")).toEqual(["login works", "export works", "import works"]);
  });
  it("returns [] for nothing, and null when over the limits", () => {
    expect(parseDodInput("  ")).toEqual([]);
    expect(parseDodInput(undefined)).toEqual([]);
    expect(parseDodInput(Array.from({ length: 51 }, (_, i) => `x${i}`))).toBeNull();
    expect(parseDodInput(["x".repeat(2001)])).toBeNull();
  });
});

const items: DodItem[] = [{ id: 1, text: "UI", updatedAt: 100 }, { id: 2, text: "API", updatedAt: 100 }];
const ev = (o: Partial<EvidenceItem> & { kind: EvidenceKind }): EvidenceItem => ({
  id: 1, prId: null, ticketKey: "T-1", sessionId: "s", target: { repoSlug: "o/app", branch: "b", headSha: "h1" },
  category: null, name: "n", command: null, claimed: null, summary: "out", createdAt: 200, dodId: null, image: null, ...o,
});
const head: DodPr = { repoSlug: "o/app", branch: "b", headSha: "h1", state: "open" };
const met = (evidence: EvidenceItem[], heads: DodPr[] = [head]) => computeDod(items, evidence, heads).items.map((i) => i.met);

describe("computeDod", () => {
  it("counts a stored screenshot and a passing check with output, per item", () => {
    const view = computeDod(items, [ev({ id: 1, kind: "ui", dodId: 1, image: "a.png" }), ev({ id: 2, kind: "check", claimed: "pass", dodId: 2 })], [head]);
    expect(view.items.map((i) => [i.met, i.evidence.map((e) => e.id)])).toEqual([[true, [1]], [true, [2]]]);
    expect([view.met, view.total]).toEqual([2, 2]);
  });
  it("does not count claims, failed or empty checks, pathless screenshots, or evidence without an item", () => {
    expect(met([
      ev({ kind: "acceptance", dodId: 1 }), ev({ kind: "ui", dodId: 1 }),
      ev({ kind: "check", claimed: "fail", dodId: 2 }), ev({ kind: "check", claimed: "pass", summary: " ", dodId: 2 }), ev({ kind: "check", claimed: "pass" }),
    ])).toEqual([false, false]);
  });
  it("does not count evidence for another commit, and says the item's evidence is stale", () => {
    const view = computeDod(items, [ev({ kind: "ui", dodId: 1, image: "a.png" })], [{ ...head, headSha: "h2" }]);
    expect(view.items[0]).toMatchObject({ met: false, stale: true, evidence: [] });
    expect(view.items[1]).toMatchObject({ met: false, stale: false });
  });
  it("does not count evidence submitted before the item's text last changed", () => {
    expect(met([ev({ kind: "ui", dodId: 1, image: "a.png", createdAt: 50 })])).toEqual([false, false]);
  });
  it("without a PR head for that branch, only the newest submitted commit counts", () => {
    const old = ev({ id: 1, kind: "ui", dodId: 1, image: "a.png", createdAt: 200 });
    const newer = ev({ id: 2, kind: "ui", dodId: 2, image: "b.png", createdAt: 300, target: { repoSlug: "o/app", branch: "b", headSha: "h2" } });
    expect(met([old, newer], [])).toEqual([false, true]);
  });
  it("a failed check in the latest submission is not hidden by passing evidence", () => {
    expect(met([ev({ id: 1, kind: "ui", dodId: 1, image: "a.png" }), ev({ id: 2, kind: "check", claimed: "fail", dodId: 1 })])).toEqual([false, false]);
  });
  it("once a PR exists for the repo, proof from another branch counts only if it is that PR's commit", () => {
    const scratch = (headSha: string) => ev({ kind: "ui", dodId: 1, image: "a.png", target: { repoSlug: "o/app", branch: "local", headSha } });
    expect(met([scratch("h0")])).toEqual([false, false]);
    expect(met([scratch("h1")])).toEqual([true, false]);
    // 从 fork 开的 PR：证据记的是 origin 的 slug，分支名和仓库名一样。
    expect(met([ev({ kind: "ui", dodId: 1, image: "a.png", target: { repoSlug: "me/app", branch: "b", headSha: "h0" } })])).toEqual([false, false]);
    // 多仓库 ticket：另一个仓库还没开 PR，按它最近一次交的提交算。
    expect(met([ev({ kind: "ui", dodId: 1, image: "a.png", target: { repoSlug: "o/api", branch: "b", headSha: "h9" } })])).toEqual([true, false]);
  });
  it("takes each item's latest submission that covers it", () => {
    const first = ev({ id: 1, kind: "check", claimed: "pass", dodId: 2 });
    const failed = ev({ id: 2, kind: "check", claimed: "fail", dodId: 2, createdAt: 300 });
    const other = ev({ id: 3, kind: "ui", dodId: 1, image: "a.png", createdAt: 400 });
    const view = computeDod(items, [first, failed, other], [head]);
    expect(view.items.map((i) => i.met)).toEqual([true, false]);
    expect(view.items[1].evidence.map((e) => e.id)).toEqual([2]);
  });
});

describe("computeDod with several PRs or repositories (BTL-323)", () => {
  const pr = (repoSlug: string, branch: string | null, headSha: string | null, state: DodPr["state"] = "open"): DodPr => ({ repoSlug, branch, headSha, state });
  let id = 0;
  const check = (repoSlug: string, branch: string, headSha: string, claimed: "pass" | "fail", createdAt: number, dodId = 1) =>
    ev({ id: ++id, kind: "check", claimed, dodId, createdAt, target: { repoSlug, branch, headSha } });
  const first = (evidence: EvidenceItem[], prs: DodPr[]) => computeDod(items, evidence, prs).items[0];

  it("a failed check on a merged PR does not block the item once the follow-up PR proves it", () => {
    const evidence = [check("o/app", "b1", "h1", "fail", 200), check("o/app", "b2", "h2", "pass", 300)];
    expect(first(evidence, [pr("o/app", "b1", "h1", "merged"), pr("o/app", "b2", "h2")]).met).toBe(true);
    expect(first(evidence, [pr("o/app", "b1", "h1", "merged"), pr("o/app", "b2", "h2", "merged")]).met).toBe(true);
  });
  it("across repositories the latest submission decides: a later pass clears a failure, a later failure undoes a pass", () => {
    const prs = [pr("o/api", "b", "a1"), pr("o/app", "b", "h1")];
    expect(first([check("o/api", "b", "a1", "fail", 200), check("o/app", "b", "h1", "pass", 300)], prs).met).toBe(true);
    expect(first([check("o/api", "b", "a1", "pass", 200), check("o/app", "b", "h1", "fail", 300)], prs).met).toBe(false);
  });
  it("a later submission that proves nothing does not turn an earlier failed submission into proof", () => {
    const evidence = [
      check("o/api", "b", "a1", "pass", 200), check("o/api", "b", "a1", "fail", 200),
      ev({ id: ++id, kind: "ui", dodId: 1, createdAt: 300 }),
    ];
    expect(first(evidence, [pr("o/api", "b", "a1"), head]).met).toBe(false);
  });
  it("only proof newer than the latest failure clears it, not an empty pass on any branch", () => {
    const prs = [pr("o/api", "b", "a1"), pr("o/app", "b", "h1"), pr("o/web", "b", "w1")];
    const pass = check("o/api", "b", "a1", "pass", 200);
    const fail = check("o/app", "b", "h1", "fail", 300);
    for (const repo of [["o/web", "w1"], ["o/app", "h1"]] as const) {
      const empty = { ...check(repo[0], "b", repo[1], "pass", 400), summary: " " };
      const item = first([pass, fail, empty], prs);
      expect(item.met).toBe(false);
      expect(item.evidence).toContain(fail);
      expect(first([pass, fail, empty, check("o/web", "b", "w1", "pass", 500)], prs).met).toBe(true);
    }
  });
  it("evidence on a closed PR's branch does not count, whichever commit it is for", () => {
    const evidence = [check("o/api", "b", "a0", "pass", 200), check("o/api", "b", "a1", "pass", 300)];
    expect(first(evidence, [pr("o/api", "b", "a1", "closed"), head])).toMatchObject({ met: false, stale: true });
    expect(first(evidence, [pr("o/api", "b", "a1", "closed")]).met).toBe(false);
  });
  it("a branch whose PR was closed and opened again follows the new PR", () => {
    const evidence = [check("o/app", "b", "h1", "pass", 200)];
    expect(first(evidence, [pr("o/app", "b", "h1", "closed"), pr("o/app", "b", "h1")]).met).toBe(true);
    expect(first(evidence, [pr("o/app", "b", "h1", "closed"), pr("o/app", "b", "h2")]).met).toBe(false);
  });
  it("another branch of a repository whose only PR was closed counts as not having a PR yet", () => {
    expect(first([check("o/app", "b2", "h2", "pass", 300)], [pr("o/app", "b1", "h1", "closed")])).toMatchObject({ met: true, noPr: ["o/app"] });
  });
  it("a merged PR's evidence stops counting while the same repository has an open PR, but still counts for other repositories", () => {
    const evidence = [check("o/app", "b1", "h1", "pass", 200)];
    const merged = pr("o/app", "b1", "h1", "merged");
    expect(first(evidence, [merged, pr("o/app", "b2", "h2")]).met).toBe(false);
    expect(first(evidence, [merged, pr("O/App", "b2", "h2")]).met).toBe(false);
    expect(first(evidence, [merged, pr("o/api", "b", "a1")]).met).toBe(true);
    // 从 fork 开的 PR：证据记的是 origin 的 slug。
    expect(first([check("me/app", "b1", "h1", "pass", 200)], [merged, pr("o/app", "b2", "h2")]).met).toBe(false);
  });
  it("same-named repositories of different owners that each have a PR are not taken for forks", () => {
    const evidence = [check("orga/web", "b", "h1", "pass", 200)];
    expect(first(evidence, [pr("orga/web", "b", "h1", "merged"), pr("orgb/web", "b", "h2")]).met).toBe(true);
    expect(first(evidence, [pr("orga/web", "b", "h1", "merged"), pr("orgb/web", "b", null)]).met).toBe(true);
  });
  it("two open PRs in one repository each prove items at their own head", () => {
    const prs = [pr("o/app", "b1", "h1"), pr("o/app", "b2", "h2")];
    expect(met([check("o/app", "b1", "h1", "pass", 200, 1), check("o/app", "b2", "h2", "pass", 300, 2)], prs)).toEqual([true, true]);
    expect(met([check("o/app", "b1", "h0", "pass", 200, 1), check("o/app", "b2", "h2", "pass", 300, 2)], prs)).toEqual([false, true]);
  });
  it("an open PR that has not been read yet has no known commit, so nothing counts for its repository", () => {
    const evidence = [check("o/app", "b", "h1", "pass", 200)];
    expect(first(evidence, [pr("o/app", "b", null)])).toMatchObject({ met: false, stale: true });
    expect(first(evidence, [pr("o/app", null, null)]).met).toBe(false);
  });
  it("names the repositories whose evidence is not tied to a PR", () => {
    const evidence = [check("o/app", "b", "h1", "pass", 200, 1), check("o/api", "b", "a1", "pass", 300, 2)];
    expect(computeDod(items, evidence, [head]).items.map((i) => i.noPr)).toEqual([[], ["o/api"]]);
    expect(computeDod(items, evidence, []).items.map((i) => i.noPr)).toEqual([["o/app"], ["o/api"]]);
  });
});

describe("missingLines", () => {
  const view = (...texts: string[]) => computeDod(texts.map((text, i) => ({ id: i + 1, text, updatedAt: 1 })), [], []);
  it("gives the full text while the list is small, so an edit anywhere changes it", () => {
    const long = "x".repeat(1500);
    expect(missingLines(view(`${long}a`, "short"))).toBe(`[1] ${long}a\n[2] short`);
    expect(missingLines(view(`${long}a`))).not.toBe(missingLines(view(`${long}b`)));
  });
  it("shortens only the long items when the list is too big, keeping every number", () => {
    const text = missingLines(view(...Array.from({ length: 49 }, () => "😀".repeat(1000)), "short"));
    expect(text.length).toBeLessThanOrEqual(7000);
    const lines = text.split("\n");
    expect(lines).toHaveLength(50);
    expect(lines[0]).toMatch(/^\[1\] (?:😀)+…$/u);
    expect(lines[49]).toBe("[50] short");
  });
  it("can give everything", () => {
    expect(missingLines(view("x".repeat(9000)), Infinity)).toBe(`[1] ${"x".repeat(9000)}`);
  });
});
