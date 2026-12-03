import { describe, expect, it } from "vitest";
import type { ExecOptions, HeadlessExecResult } from "../handoff/headless-exec";
import { BACKGROUND_KINDS } from "../../shared/background";
import { TASKS } from "../../shared/model-routing";
import type { CheckSummary, DiffFile, EvidenceItem } from "../../shared/prereview";
import { briefSummaryByModel, filterViolations, mergeReviews, preReviewByModel, preReviewPrompt, TICKET_CONTEXT_CHARS, verifyEvidenceByModel, type ExecRun, type PreReviewModelInput } from "./model";
import type { RepoRule } from "./repo-rules";

const route = { task: "pre_review" as const, requestedTier: "high" as const, actualModel: "fake-high", fallbackFrom: null, degraded: false, sameModelReview: false };
const ok = (value: unknown): HeadlessExecResult => ({ ok: true, value, rawText: "", result: {} as never, route });
const fail: HeadlessExecResult = { ok: false, reason: "timeout", message: "took too long", limit: null, stderr: "", result: null, rawText: null, route };

function fake(answer: (o: ExecOptions) => HeadlessExecResult) {
  const calls: ExecOptions[] = [];
  const run: ExecRun = async (o) => {
    calls.push(o);
    return answer(o);
  };
  return { run, calls };
}

const files: DiffFile[] = [{ path: "src/a.ts", added: 10, deleted: 2, binary: false }, { path: "src/b.ts", added: 1, deleted: 0, binary: false }];
const checks: CheckSummary = { absent: null, failing: [{ checkKey: "no-console", name: "no console", severity: "warn", mode: "enforce", files: ["src/b.ts"], count: 1 }], ci: null, rerun: [] };
const lessons = [{ id: 7, text: "Never swallow errors", strength: "must" as const, scopeGlobs: [] }, { id: 8, text: "Prefer early return", strength: "should" as const, scopeGlobs: ["src/**"] }];
const input = (p: Partial<PreReviewModelInput> = {}): PreReviewModelInput => ({
  cwd: "/w", ticketKey: "BTL-1", ticketTitle: "Do it", producer: { model: "dev-model", tier: "high" }, files, diffText: "### src/a.ts", lessons, batch: null,
  repoRules: [], repoRulesOmitted: 0, ticketDescription: null, checks, evidence: [], lang: "en", ...p,
});
const repoRules: RepoRule[] = [{ id: "CLAUDE.md#16", source: "CLAUDE.md", text: "Deploy order is N/N-1 safe", paths: [] }];
const scoped: RepoRule = { id: ".claude/rules/b.md:4", source: ".claude/rules/b.md", text: "Use snake_case", paths: ["backend/**", "src/b.*"] };
const v = (p: Record<string, unknown>) => ({ lessonId: null, checkKey: null, repoRule: null, file: "src/a.ts", line: 3, severity: "must", what: "bad", fix: "do better", ...p });

describe("routing for G's tasks", () => {
  it("pre_review and evidence_verify are reviewer tasks; the pre_review background kind is high and not idle-only", () => {
    expect(TASKS.pre_review.reviewer).toBe(true);
    expect(TASKS.evidence_verify.reviewer).toBe(true);
    expect(BACKGROUND_KINDS.pre_review).toMatchObject({ priority: "high", idleEligible: false });
  });
  it("pre_review names its model when routing is not set up (BTL-297): opus, not the user's default", () => {
    expect(TASKS.pre_review).toMatchObject({ tier: "high", legacy: "opus" });
  });
});

describe("filterViolations", () => {
  it("drops unknown lessons, files outside the change and violations with neither a lesson nor a failing check", () => {
    const out = filterViolations(
      [v({ lessonId: 7 }), v({ lessonId: 99 }), v({ lessonId: 7, file: "other.ts" }), v({}), v({ checkKey: "nope" }), v({ checkKey: "no-console", file: "./src/b.ts" })] as never,
      lessons, checks, files,
    );
    expect(out.map((x) => [x.lessonId, x.checkKey, x.file, x.severity])).toEqual([[7, null, "src/a.ts", "must"], [null, "no-console", "src/b.ts", "should"]]);
    expect(out[0]!.lessonText).toBe("Never swallow errors");
  });
  it("caps severity at the rule's strength and dedupes", () => {
    const out = filterViolations([v({ lessonId: 8 }), v({ lessonId: 8 })] as never, lessons, checks, files);
    expect(out).toHaveLength(1);
    expect(out[0]!.severity).toBe("should");
  });
  it("accepts a repo rule it was given, at most should, and drops unknown repo rules", () => {
    const out = filterViolations(
      [v({ repoRule: "CLAUDE.md#16" }), v({ repoRule: " CLAUDE.md#16 ", line: 9 }), v({ repoRule: "CLAUDE.md#99" }), v({ repoRule: "CLAUDE.md#16", file: "other.ts" })] as never,
      lessons, checks, files, repoRules,
    );
    expect(out.map((x) => [x.repoRule, x.lessonId, x.checkKey, x.line, x.severity])).toEqual([["CLAUDE.md#16", null, null, 3, "should"], ["CLAUDE.md#16", null, null, 9, "should"]]);
    expect(out[0]!.lessonText).toBe("Deploy order is N/N-1 safe");
  });
  it("a path-scoped repo rule is only accepted on files inside its paths", () => {
    const out = filterViolations(
      [v({ repoRule: scoped.id, file: "src/a.ts" }), v({ repoRule: scoped.id, file: "src/b.ts" })] as never,
      lessons, checks, files, [...repoRules, scoped],
    );
    expect(out.map((x) => [x.repoRule, x.file])).toEqual([[scoped.id, "src/b.ts"]]);
  });
  it("a repo rule is not accepted when none were given, and a lesson wins over a repo rule on the same finding", () => {
    expect(filterViolations([v({ repoRule: "CLAUDE.md#16" })] as never, lessons, checks, files)).toEqual([]);
    const out = filterViolations([v({ lessonId: 7, repoRule: "CLAUDE.md#16" })] as never, lessons, checks, files, repoRules);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ lessonId: 7, severity: "must" });
    expect(out[0]!.repoRule).toBeUndefined();
  });
  it("reads a repo rule id the model copied with its prefix or spaces, and keeps it when the lesson id beside it was made up", () => {
    const out = filterViolations(
      [v({ repoRule: "repoRule=CLAUDE.md#16" }), v({ repoRule: "CLAUDE.md #16", line: 5 }), v({ lessonId: 99, repoRule: "CLAUDE.md#16", line: 7 }), v({ lessonId: 99, line: 8 })] as never,
      lessons, checks, files, repoRules,
    );
    expect(out.map((x) => [x.repoRule, x.lessonId, x.line])).toEqual([["CLAUDE.md#16", null, 3], ["CLAUDE.md#16", null, 5], ["CLAUDE.md#16", null, 7]]);
  });
  it("a batch without check results accepts no check findings", () => {
    expect(filterViolations([v({ checkKey: "no-console", file: "src/b.ts" }), v({ lessonId: 7 })] as never, lessons, null, files).map((x) => x.lessonId)).toEqual([7]);
  });
});

describe("mergeReviews", () => {
  const r = (violations: ReturnType<typeof filterViolations>, summary: string, model: string | null) => ({ ok: true as const, violations, summary, model });
  it("dedupes findings across batches, takes the summary of the batches that found something, and lists the models used", () => {
    const a = filterViolations([v({ lessonId: 7 })] as never, lessons, checks, files);
    const b = filterViolations([v({ lessonId: 7 }), v({ lessonId: 8 })] as never, lessons, checks, files);
    const m = mergeReviews([r([], "All good.", "claude-opus-5-5"), r(a, "One must.", "claude-opus-5-5"), r(b, "Two more.", "claude-sonnet-5-5")]);
    expect(m.violations.map((x) => x.lessonId)).toEqual([7, 8]);
    expect(m.summary).toBe("One must. Two more.");
    expect(m.model).toBe("claude-opus-5-5, claude-sonnet-5-5");
    expect(mergeReviews([r([], "All good.", null), r([], "Fine.", null)])).toMatchObject({ violations: [], summary: "All good.", model: null });
  });
});

describe("preReviewByModel", () => {
  it("runs pre_review read-only with the producer and filters the answer", async () => {
    const f = fake(() => ok({ violations: [v({ lessonId: 7 }), v({ lessonId: 42 })], summary: "One problem." }));
    const r = await preReviewByModel(f.run, input());
    expect(r).toMatchObject({ ok: true, summary: "One problem.", model: "fake-high" });
    // claude 报了具体模型（modelUsage）时记它，不记路由的别名。
    const named = fake(() => ({ ...ok({ violations: [], summary: "ok" }), result: { model: "claude-opus-5-5" } as never }));
    expect(await preReviewByModel(named.run, input())).toMatchObject({ ok: true, model: "claude-opus-5-5" });
    if (r.ok) expect(r.violations).toHaveLength(1);
    const c = f.calls[0]!;
    expect(c).toMatchObject({ task: "pre_review", producer: { model: "dev-model", tier: "high" }, ticketKey: "BTL-1" });
    const tools = c.args.slice(c.args.indexOf("--allowedTools") + 1);
    expect(tools).toEqual(["Read", "Grep", "Glob"]);
  });
  it("reports a failed call or a bad answer", async () => {
    expect(await preReviewByModel(fake(() => fail).run, input())).toEqual({ ok: false, detail: "timeout: took too long" });
    expect(await preReviewByModel(fake(() => ok({ nope: 1 })).run, input())).toEqual({ ok: false, detail: "bad_output" });
  });
  it("the prompt lists rule ids and, for a batch, which part of the ranked rules it holds, in the UI language", () => {
    const p = preReviewPrompt(input({ batch: { index: 2, count: 3, first: 81, last: 82, total: 200 }, lang: "zh" }));
    expect(p).toContain("id=7 [must]");
    expect(p).toContain("这是第 2 批，共 3 批");
    expect(p).toContain("第 81～82 条，一共 200 条");
    expect(preReviewPrompt(input({ batch: { index: 1, count: 2, first: 1, last: 2, total: 90 } }))).toContain("batch 1 of 2: rules 1–2 of 90");
    expect(preReviewPrompt(input())).not.toMatch(/batch \d/);
  });
  it("the prompt carries the repo rules with their ids and the ticket description, cut to its budget", () => {
    const desc = `Acceptance: export works offline. ${"x".repeat(TICKET_CONTEXT_CHARS)}`;
    const p = preReviewPrompt(input({ repoRules, repoRulesOmitted: 4, ticketDescription: desc }));
    expect(p).toContain("## Repo rules");
    expect(p).toContain("- repoRule=CLAUDE.md#16: Deploy order is N/N-1 safe");
    expect(p).toContain("(4 more items did not fit.)");
    expect(preReviewPrompt(input({ repoRules: [scoped] }))).toContain("- repoRule=.claude/rules/b.md:4 (only backend/**, src/b.*): Use snake_case");
    expect(preReviewPrompt(input({ repoRules: [scoped], lang: "zh" }))).toContain("- repoRule=.claude/rules/b.md:4 (只管 backend/**, src/b.*): Use snake_case");
    expect(p).toContain("Acceptance: export works offline.");
    expect(p).not.toContain("x".repeat(TICKET_CONTEXT_CHARS));
    const zh = preReviewPrompt(input({ repoRules, lang: "zh" }));
    expect(zh).toContain("## 仓库规矩");
    expect(zh).not.toContain("Ticket 描述");
    const none = preReviewPrompt(input());
    expect(none).not.toContain("## Repo rules");
    expect(none).not.toContain("Ticket description");
    expect(none).not.toContain("repo rule");
  });
  it("a long ticket description keeps its end, where acceptance criteria usually are", () => {
    const desc = `Intro. ${"x".repeat(TICKET_CONTEXT_CHARS * 2)} Acceptance criteria: works offline.`;
    const p = preReviewPrompt(input({ ticketDescription: desc }));
    expect(p).toContain("Intro.");
    expect(p).toContain("Acceptance criteria: works offline.");
    expect(p).not.toContain("x".repeat(TICKET_CONTEXT_CHARS));
  });
  it("a batch without check results has no check section and no check instructions", () => {
    for (const lang of ["en", "zh"] as const) {
      const p = preReviewPrompt(input({ checks: null, lang }));
      expect(p).not.toMatch(/## (Check results|检查结果)/);
      expect(p).not.toMatch(/checkKey|blocking check|block 级检查/);
    }
    expect(preReviewPrompt(input({ checks: null, repoRules }))).toContain("one of the rules listed below (lessonId = its id), or a repo rule listed under Repo rules");
  });
});

describe("verifyEvidenceByModel", () => {
  const item = (id: number): EvidenceItem => ({ id, preReviewId: 1, prId: null, kind: "check", category: "test", name: "t", command: "x", claimed: "pass", summary: "120 passed", verified: "pending", verifyDetail: null, rerunOutput: null, createdAt: 0, verifiedAt: null });
  it("gives no tools and keeps only known ids", async () => {
    const f = fake(() => ok({ items: [{ id: 1, verdict: "mismatch", reason: "output shows 0 tests" }, { id: 9, verdict: "consistent", reason: "?" }] }));
    const r = await verifyEvidenceByModel(f.run, { cwd: "/w", ticketKey: "BTL-1", ticketTitle: null, producer: null, items: [item(1)], rerun: [], files, lang: "en" });
    expect(r.ok && [...r.verdicts]).toEqual([[1, { verified: "mismatch", detail: "output shows 0 tests" }]]);
    expect(f.calls[0]!.task).toBe("evidence_verify");
    expect(f.calls[0]!.args).not.toContain("--allowedTools");
  });
  it("does not call the model with nothing to verify", async () => {
    const f = fake(() => fail);
    expect((await verifyEvidenceByModel(f.run, { cwd: "/w", ticketKey: null, ticketTitle: null, producer: null, items: [], rerun: [], files, lang: "en" })).ok).toBe(true);
    expect(f.calls).toHaveLength(0);
  });
});

describe("briefSummaryByModel", () => {
  const bi = { cwd: "/w", ticketKey: "BTL-1", ticketTitle: "T", prTitle: "P", description: null, files, acceptance: [], lang: "en" as const };
  it("returns the summary without HTML comment markers; null on failure", async () => {
    expect(await briefSummaryByModel(fake(() => ok({ summary: "Adds X. <!-- shipherd:brief --> Because Y." })).run, bi)).toBe("Adds X.  shipherd:brief  Because Y.");
    expect(await briefSummaryByModel(fake(() => fail).run, bi)).toBeNull();
  });
});
