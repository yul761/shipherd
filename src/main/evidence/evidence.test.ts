import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { TicketsRepo } from "../db/tickets-repo";
import { EvidenceRepo } from "./evidence-repo";
import { submitEvidence, type SubmitEvidenceDeps } from "./submit";

const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const check = { name: "unit", category: "test", command: "pnpm test", result: "pass", output: "42 passed" };

function setup(o: { sha?: string; dirty?: string; branch?: string } = {}) {
  const db = memDb();
  const repo = new EvidenceRepo(db);
  const tickets = new TicketsRepo(db);
  tickets.insert({ key: "T-1", title: "Add thing", status: "active", statusManual: null, createdAt: 1, archivedAt: null });
  const state = { sha: o.sha ?? SHA, now: 1000, changes: 0 };
  const deps: SubmitEvidenceDeps = {
    repo,
    place: (sid) => (sid === "s1" ? { cwd: "/w", ticketKey: "T-1", slug: "o/app" } : null),
    git: async (_cwd, args) => (args[0] === "rev-parse" ? (args[1] === "HEAD" ? state.sha : (o.branch ?? "feat/x")) : (o.dirty ?? "")),
    openPrFor: () => null,
    lang: () => "en",
    changed: () => void state.changes++,
    now: () => state.now,
    log: () => undefined,
  };
  return { db, repo, deps, state, submit: (raw: unknown, sid = "s1") => submitEvidence(deps, sid, raw) };
}
const target = { repoSlug: "o/app", branch: "feat/x", headSha: SHA };

describe("submit_evidence", () => {
  it("records every kind of evidence against the worktree's commit, without creating a pre-review", async () => {
    const t = setup();
    const r = await t.submit({ checks: [check], acceptance: [{ criterion: "it works", how: "clicked it" }], ui: [{ path: "/s.png" }], notRun: [{ name: "build", category: "build", reason: "no build step" }] });
    expect(r).toMatchObject({ ok: true });
    expect(r.message).toContain(SHA.slice(0, 7));
    const rows = t.repo.forTarget(target);
    expect(rows.map((e) => [e.kind, e.name, e.claimed])).toEqual([["check", "unit", "pass"], ["acceptance", "it works", null], ["ui", "/s.png", null], ["not_run", "build", null]]);
    expect(rows[0]).toMatchObject({ ticketKey: "T-1", sessionId: "s1", command: "pnpm test", summary: "42 passed", prId: null, target });
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM pre_reviews").get()).toEqual({ n: 0 });
    expect(t.state.changes).toBe(1);
  });

  it("refuses unusable arguments, unknown sessions, a dirty worktree and a detached head", async () => {
    expect((await setup().submit({})).ok).toBe(false);
    expect((await setup().submit({ checks: [check] }, "nobody")).ok).toBe(false);
    const dirty = setup({ dirty: " M a.ts" });
    expect((await dirty.submit({ checks: [check] })).ok).toBe(false);
    expect(dirty.repo.forTicket("T-1")).toEqual([]);
    expect((await setup({ branch: "HEAD" }).submit({ checks: [check] })).ok).toBe(false);
  });

  it("reads back the latest submission for a commit, and everything by ticket or PR", async () => {
    const t = setup();
    await t.submit({ checks: [check] });
    t.state.now = 2000;
    await t.submit({ checks: [{ ...check, name: "again" }] });
    t.state.now = 3000;
    t.state.sha = SHA2;
    await t.submit({ checks: [{ ...check, name: "newer commit" }] });
    expect(t.repo.forTarget(target).map((e) => e.name)).toEqual(["again"]);
    expect(t.repo.forTicket("T-1").map((e) => e.name)).toEqual(["unit", "again", "newer commit"]);

    t.db.prepare("INSERT INTO ticket_prs (id, ticket_key, url, slug, number, state, head_sha, head_branch, source, linked_at) VALUES (7, 'T-1', 'https://github.com/o/app/pull/1', 'o/app', 1, 'open', ?, 'feat/x', 'branch', 1)").run(SHA);
    expect(t.repo.forPr(7)).toEqual([]);
    t.repo.attachPr(7, target);
    expect(t.repo.forPr(7).map((e) => e.name)).toEqual(["unit", "again"]);
  });

  it("still reads rows written by the old pre-review pipeline", () => {
    const t = setup();
    t.db.prepare(
      `INSERT INTO pre_reviews (id, ticket_key, repo_slug, branch, head_sha, "trigger", status, created_at) VALUES (1, 'T-1', 'o/app', 'feat/x', ?, 'evidence', 'done', 5)`,
    ).run(SHA);
    t.db.prepare(
      `INSERT INTO pr_evidence (pre_review_id, ticket_key, repo_slug, branch, head_sha, kind, name, summary, verified, created_at) VALUES (1, 'T-1', 'o/app', 'feat/x', ?, 'check', 'old', 'out', 'rerun_pass', 5)`,
    ).run(SHA);
    expect(t.repo.forTarget(target).map((e) => e.name)).toEqual(["old"]);
  });
});
