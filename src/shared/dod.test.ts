import { describe, expect, it } from "vitest";
import { computeDod, parseDodInput, parseDodLines, type DodItem } from "./dod";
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
const head = { repoSlug: "o/app", branch: "b", headSha: "h1" };
const met = (evidence: EvidenceItem[], heads = [head]) => computeDod(items, evidence, heads).items.map((i) => i.met);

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
    const newer = ev({ id: 2, kind: "ui", dodId: 2, image: "b.png", createdAt: 300, target: { ...head, headSha: "h2" } });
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
