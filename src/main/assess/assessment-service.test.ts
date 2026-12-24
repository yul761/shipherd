import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { AssessRepo } from "../db/assess-repo";
import { TicketPrsRepo } from "../db/ticket-prs-repo";
import { TicketsRepo } from "../db/tickets-repo";
import { EvidenceRepo } from "../evidence/evidence-repo";
import type { PrStatus } from "../tickets/gh";
import { defaultPrPolicy } from "../../shared/pr-policy";
import type { DiffFile } from "../../shared/assess";
import { AssessmentService, openChangeRequests } from "./assessment-service";

const SHA = "a".repeat(40);
const DESC = "## Summary\nWhat changed: adds the thing to the parser.\n\n## Why\nBecause the old one dropped input.\n\n## Test\nUnit tests cover the new branch.";

function setup(extra: { dod?: (key: string) => { met: number; total: number } } = {}) {
  const db = memDb();
  new TicketsRepo(db).insert({ key: "T-1", title: "Parser fix", status: "active", statusManual: null, createdAt: 1, archivedAt: null });
  const prs = new TicketPrsRepo(db);
  const pr0 = prs.link({ ticketKey: "T-1", url: "https://github.com/o/app/pull/4", slug: "o/app", repoId: null, number: 4, headBranch: "feat/x", state: "open", source: "branch", linkedAt: 1 }).pr;
  prs.update(pr0.id, { headSha: SHA, ci: "passing", mergeable: "mergeable", title: "Fix parser", isDraft: false });
  const pr = prs.get(pr0.id)!;
  const evidence = new EvidenceRepo(db);
  const assess = new AssessRepo(db);
  const events: { kind: string; key?: string }[] = [];
  const files: DiffFile[] = [{ path: "src/a.ts", added: 5, deleted: 1, binary: false }];
  const service = new AssessmentService({
    prs, repo: assess, evidence, policy: () => defaultPrPolicy(),
    openCommentItems: () => null, waitingOnGate: () => false, files: async () => files,
    ...extra,
    signal: (n) => void events.push({ kind: n.kind, key: `${n.pr.id}:${n.pr.headSha}` }), lang: () => "en", changed: () => undefined, now: () => 10, log: () => undefined,
  });
  const status = { headSha: SHA, body: DESC, author: "me", reviews: [] } as unknown as PrStatus;
  return { db, prs, pr, assess, evidence, service, events, files, status };
}

describe("AssessmentService", () => {
  it("CI passing, mergeable, description and no open comments → ready, low risk, one pr_ready event", async () => {
    const s = setup();
    await s.service.observe([s.pr], s.status);
    const r = s.assess.readiness(s.pr.id)!;
    expect(r.missing).toEqual([]);
    expect(r.ready).toBe(true);
    expect(s.assess.risk(s.pr.id)!.level).toBe("low");
    expect(s.events).toEqual([{ kind: "pr_ready", key: `${s.pr.id}:${SHA}` }]);
    const at = s.assess.readiness(s.pr.id)!.computedAt;
    await s.service.assess(s.pr.id);
    expect(s.events).toHaveLength(1);
    expect(s.assess.readiness(s.pr.id)!.computedAt).toBe(at);
  });
  it("drops pre-review and evidence conditions and reasons left over in old rows", async () => {
    const s = setup();
    s.db.prepare(`INSERT INTO pr_readiness (pr_id, head_sha, ready, conditions, missing, computed_at) VALUES (?, ?, 0, ?, ?, 1)`).run(
      s.pr.id, SHA, JSON.stringify([{ key: "pre_review", state: "fail", detail: "x" }, { key: "checks", state: "pass", detail: "ok" }]),
      JSON.stringify([{ key: "evidence", state: "fail", detail: "x" }]),
    );
    s.db.prepare(`INSERT INTO pr_risk (pr_id, head_sha, level, reasons, inputs, rules_version, computed_at) VALUES (?, ?, 'medium', ?, '{}', 1, 1)`).run(
      s.pr.id, SHA, JSON.stringify([{ rule: "missing_evidence", level: "medium", detail: "test" }]),
    );
    const v = s.service.view(s.pr);
    expect(v.readiness!.conditions.map((c) => c.key)).toEqual(["checks"]);
    expect(v.readiness!.missing).toEqual([]);
    expect(v.risk!.reasons).toEqual([]);
  });
  it("is not ready, and sends no pr_ready, while an acceptance criterion lacks evidence (BTL-318)", async () => {
    let met = 0;
    const s = setup({ dod: () => ({ met, total: 1 }) });
    await s.service.observe([s.pr], s.status);
    expect(s.assess.readiness(s.pr.id)!.missing.map((m) => m.key)).toEqual(["dod"]);
    expect(s.events).toEqual([]);
    met = 1;
    await s.service.assess(s.pr.id);
    expect(s.assess.readiness(s.pr.id)!.ready).toBe(true);
    expect(s.events).toHaveLength(1);
  });
  it("reading one PR re-judges the ticket's other open PRs when acceptance criteria exist (BTL-323)", async () => {
    let met = 1;
    const s = setup({ dod: () => ({ met, total: 1 }) });
    const b = s.prs.link({ ticketKey: "T-1", url: "https://github.com/o/app/pull/5", slug: "o/app", repoId: null, number: 5, headBranch: "feat/y", state: "open", source: "branch", linkedAt: 2 }).pr;
    await s.service.observe([s.pr], s.status);
    expect(s.assess.readiness(s.pr.id)!.ready).toBe(true);
    met = 0;
    await s.service.observe([s.prs.get(b.id)!], s.status);
    expect(s.assess.readiness(s.pr.id)!.missing.map((m) => m.key)).toEqual(["dod"]);
  });
  it("view carries the evidence submitted for the PR", () => {
    const s = setup();
    s.evidence.add({
      prId: s.pr.id, ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat/x", headSha: SHA },
      kind: "check", category: "test", name: "unit", command: "pnpm test", claimed: "pass", summary: "12 passed", createdAt: 1,
    });
    expect(s.service.view(s.pr).evidence.map((e) => e.name)).toEqual(["unit"]);
    expect(s.service.ticketView("T-1").prs[0]!.evidence).toHaveLength(1);
  });
  it("view only carries the latest submission, not earlier commits' results", () => {
    const s = setup();
    const add = (name: string, claimed: "pass" | "fail", headSha: string, createdAt: number) => s.evidence.add({
      prId: s.pr.id, ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat/x", headSha },
      kind: "check", category: "lint", name, command: "pnpm lint", claimed, summary: "", createdAt,
    });
    add("lint-old", "fail", "0".repeat(40), 1);
    add("lint", "pass", SHA, 2);
    add("unit", "pass", SHA, 2);
    expect(s.service.view(s.pr).evidence.map((e) => e.name)).toEqual(["lint", "unit"]);
  });
  it("comments and description are unknown until the PR has been read", async () => {
    const s = setup();
    await s.service.assess(s.pr.id);
    expect(s.assess.readiness(s.pr.id)!.missing.map((m) => [m.key, m.state])).toEqual([["comments", "unknown"], ["description", "unknown"]]);
  });
  it("closed PRs keep their last result", async () => {
    const s = setup();
    await s.service.observe([s.pr], s.status);
    s.prs.update(s.pr.id, { state: "merged", ci: "failing" });
    await s.service.assess(s.pr.id);
    expect(s.assess.readiness(s.pr.id)!.ready).toBe(true);
  });
  it("queue lists open non-draft PRs, not-ready first", async () => {
    const s = setup();
    s.prs.update(s.pr.id, { ci: "failing" });
    await s.service.observe([s.prs.get(s.pr.id)!], s.status);
    const link = (n: number, branch: string) => s.prs.link({ ticketKey: "T-1", url: `https://github.com/o/app/pull/${n}`, slug: "o/app", repoId: null, number: n, headBranch: branch, state: "open", source: "branch", linkedAt: 1 }).pr;
    const other = link(5, "feat/y");
    s.prs.update(other.id, { isDraft: false });
    s.assess.setReadiness(other.id, null, { ready: true, conditions: [], missing: [] }, 1);
    s.prs.update(link(6, "feat/z").id, { isDraft: true });
    const q = s.service.queue();
    expect(q.map((x) => x.prId)).toEqual([s.pr.id, other.id]);
    expect(q[0]).toMatchObject({ ready: false, number: 4 });
  });
  it("openChangeRequests ignores the author and bots and lets a later approval win", () => {
    const r = (author: string, state: string, at: number) => ({ id: String(at), author, state, body: "", submittedAt: at }) as never;
    expect(openChangeRequests([r("me", "CHANGES_REQUESTED", 1), r("copilot-pull-request-reviewer[bot]", "CHANGES_REQUESTED", 2), r("bob", "CHANGES_REQUESTED", 3), r("bob", "APPROVED", 4), r("amy", "CHANGES_REQUESTED", 5)], "me")).toBe(1);
  });
});
