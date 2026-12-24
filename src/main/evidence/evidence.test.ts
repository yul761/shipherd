import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-utils";
import { TicketPrsRepo } from "../db/ticket-prs-repo";
import { DodRepo } from "./dod-repo";
import { DodService } from "./dod-service";
import { EvidenceImages } from "./images";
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
    dod: () => [],
    status: () => ({ items: [], met: 0, total: 0 }),
    saveImage: async () => null,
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

describe("submit_evidence against the ticket's acceptance criteria", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  function dodSetup() {
    const t = setup();
    const dir = tempDir("evidence-");
    writeFileSync(join(dir, "shot.png"), png);
    writeFileSync(join(dir, "notes.png"), "not an image");
    const dod = new DodRepo(t.db);
    dod.add("T-1", ["login works", "API returns 200"], 1);
    const images = new EvidenceImages(join(dir, "stored"));
    const prs = new TicketPrsRepo(t.db);
    const service = new DodService({ dod, evidence: t.repo, prs, now: () => 1, changed: () => undefined });
    const place = () => ({ cwd: dir, ticketKey: "T-1", slug: "o/app" });
    Object.assign(t.deps, { place, dod: (key: string) => dod.list(key), saveImage: (p: string) => images.save(p), status: (key: string) => service.view(key) });
    const [a, b] = dod.list("T-1");
    return { ...t, dir, images, prs, a: a.id, b: b.id };
  }

  it("records one row per item, stores the screenshot, and answers with what is still missing", async () => {
    const t = dodSetup();
    const r = await t.submit({ ui: [{ path: "shot.png", dod: t.a }] });
    expect(r.ok).toBe(true);
    expect(r.message).toContain(`[${t.b}] API returns 200`);
    expect(r.message).not.toContain("login works");
    const [row] = t.repo.forTicket("T-1");
    expect(row).toMatchObject({ kind: "ui", dodId: t.a, name: "shot.png" });
    expect(await t.images.dataUrl(row.image!)).toBe(`data:image/png;base64,${png.toString("base64")}`);

    const r2 = await t.submit({ checks: [{ ...check, dod: [t.a, t.b] }] });
    expect(t.repo.forTicket("T-1").slice(1).map((e) => e.dodId)).toEqual([t.a, t.b]);
    expect(r2.message).toContain("All 2 acceptance criteria");
  });

  it("counts what was submitted only while it matches the PR's current head (BTL-323)", async () => {
    const t = dodSetup();
    const pr = t.prs.link({ ticketKey: "T-1", url: "https://github.com/o/app/pull/1", slug: "o/app", repoId: null, number: 1, headBranch: "feat/x", state: "open", source: "branch", linkedAt: 1 }).pr;
    t.prs.update(pr.id, { headSha: SHA, checkedAt: 1 });
    expect((await t.submit({ checks: [{ ...check, dod: [t.a, t.b] }] })).message).toContain("All 2 acceptance criteria");
    t.prs.update(pr.id, { headSha: SHA2 });
    t.state.now = 2000;
    expect((await t.submit({ checks: [{ ...check, dod: t.a }] })).message).toContain("[" + t.a + "] login works");
    t.state.sha = SHA2;
    t.state.now = 3000;
    const r = await t.submit({ checks: [{ ...check, dod: t.a }] });
    expect(r.message).not.toContain("login works");
    expect(r.message).toContain("API returns 200");
  });

  it("says so when the PR Shipherd knows is on another commit than the one submitted", async () => {
    const t = dodSetup();
    Object.assign(t.deps, { prHead: () => "f".repeat(40) });
    const r = await t.submit({ checks: [{ ...check, dod: t.a }] });
    expect(r.message).toContain("fffffff");
  });

  it("says the evidence will count by itself when the PR was only just linked (BTL-323)", async () => {
    const t = dodSetup();
    const pr = t.prs.link({ ticketKey: "T-1", url: "https://github.com/o/app/pull/1", slug: "o/app", repoId: null, number: 1, headBranch: "feat/x", state: "open", source: "branch", linkedAt: 1 }).pr;
    Object.assign(t.deps, { openPrFor: () => pr, prHead: () => t.prs.get(pr.id)!.headSha });
    const proof = { checks: [{ ...check, dod: [t.a, t.b] }] };
    expect((await t.submit(proof)).message).toContain("has not read the pull request yet");
    t.prs.update(pr.id, { headSha: SHA, checkedAt: 1 });
    expect((await t.submit(proof)).message).not.toContain("has not read");
  });

  it("records nothing when an item number is wrong or a screenshot is not a readable image", async () => {
    const t = dodSetup();
    const wrong = await t.submit({ checks: [{ ...check, dod: 999 }] });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toContain("999");
    expect((await t.submit({ ui: [{ path: "notes.png", dod: t.a }] })).ok).toBe(false);
    expect((await t.submit({ ui: [{ path: "missing.png", dod: t.a }] })).ok).toBe(false);
    expect(t.repo.forTicket("T-1")).toEqual([]);
  });

  it("only hands out images it stored itself", async () => {
    const t = dodSetup();
    expect(await t.images.dataUrl("../shot.png")).toBeNull();
  });
});
