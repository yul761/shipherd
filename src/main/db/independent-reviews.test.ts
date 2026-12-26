// BTL-325：独立审查的存储。同一个 ticket 的同一个仓库同时只有一份在跑；写回只改仍在跑的那行；重启清掉跑到一半的。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrate } from "./database";
import { MIGRATIONS } from "./migrations";
import { IndependentReviewsRepo } from "./independent-reviews-repo";

const AT = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE independent_reviews"));
const open = () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  return { db, repo: new IndependentReviewsRepo(db as never) };
};
const RESULT = { summary: "s", findings: [{ file: "a.ts", line: 3, severity: "must" as const, what: "w", fix: "f" }, { file: "a.ts", line: null, severity: "should" as const, what: "x", fix: "" }], model: "opus" };

describe("independent reviews storage (BTL-325)", () => {
  it("adds one table after everything in 5.0.0 and leaves the other tables alone", () => {
    expect(AT).toBe(80);
    const db = new DatabaseSync(":memory:");
    migrate(db, AT);
    const names = () => (db.prepare("SELECT name FROM sqlite_master ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    const before = names();
    migrate(db, AT + 1);
    expect(names().filter((n) => !before.includes(n)).every((n) => n.startsWith("independent_reviews"))).toBe(true);
    expect(before.every((n) => names().includes(n))).toBe(true);
  });

  it("lets only one review run per ticket and repo", () => {
    const { repo } = open();
    const a = repo.claim("BTL-1", 1, "aaa", 10)!;
    expect(a).toMatchObject({ ticketKey: "BTL-1", repoId: 1, sha: "aaa", status: "running", startedAt: 10, finishedAt: null, decision: null });
    expect(repo.claim("BTL-1", 1, "bbb", 11)).toBeNull();
    expect(repo.claim("BTL-1", 2, "ccc", 11)).not.toBeNull();
    expect(repo.claim("BTL-2", 1, "ddd", 11)).not.toBeNull();
    repo.finish(a.id, RESULT, 20);
    expect(repo.claim("BTL-1", 1, "bbb", 21)).not.toBeNull();
  });

  it("stores the result with its counts, and only for a row that is still running", () => {
    const { repo } = open();
    const a = repo.claim("BTL-1", 1, "aaa", 10)!;
    expect(repo.finish(a.id, RESULT, 20)).toBe(true);
    expect(repo.forTicket("BTL-1")).toEqual([expect.objectContaining({ status: "done", must: 1, should: 1, summary: "s", findings: RESULT.findings, model: "opus", finishedAt: 20 })]);
    expect(repo.fail(a.id, "timeout", "x", 30)).toBe(false);
    expect(repo.forTicket("BTL-1")[0].status).toBe("done");
  });

  it("records why a review did not run", () => {
    const { repo } = open();
    const a = repo.claim("BTL-1", 1, "aaa", 10)!;
    expect(repo.fail(a.id, "memory", "2 GB free", 20)).toBe(true);
    expect(repo.forTicket("BTL-1")[0]).toMatchObject({ status: "failed", reason: "memory", detail: "2 GB free", must: 0, findings: [] });
  });

  it("takes the user's decision once, on a finished row", () => {
    const { repo } = open();
    const a = repo.claim("BTL-1", 1, "aaa", 10)!;
    expect(repo.decide(a.id, "allow", 15)).toBe(false);
    repo.finish(a.id, RESULT, 20);
    expect(repo.decide(a.id, "again", 25)).toBe(true);
    expect(repo.decide(a.id, "allow", 26)).toBe(false);
    expect(repo.forTicket("BTL-1")[0]).toMatchObject({ decision: "again", decidedAt: 25 });
  });

  it("drops reviews cut off by the last quit, so they run again", () => {
    const { repo } = open();
    repo.claim("BTL-1", 1, "aaa", 10);
    const b = repo.claim("BTL-2", 1, "bbb", 10)!;
    repo.finish(b.id, RESULT, 20);
    expect(repo.dropInterrupted()).toBe(1);
    expect(repo.forTicket("BTL-1")).toEqual([]);
    expect(repo.forTicket("BTL-2")).toHaveLength(1);
  });

  it("reads broken findings as none instead of throwing, keeping the stored counts", () => {
    const { db, repo } = open();
    const a = repo.claim("BTL-1", 1, "aaa", 10)!;
    repo.finish(a.id, RESULT, 20);
    db.exec("UPDATE independent_reviews SET findings = '{broken'");
    expect(repo.forTicket("BTL-1")[0]).toMatchObject({ findings: [], must: 1 });
  });

  it("lists the tickets that may be waiting for the user: failed or must-fix reviews nobody decided on", () => {
    const { repo } = open();
    const run = (key: string) => repo.claim(key, 1, "aaa", 10)!.id;
    run("BTL-1");
    repo.finish(run("BTL-2"), { ...RESULT, findings: [] }, 20);
    repo.finish(run("BTL-3"), RESULT, 20);
    repo.fail(run("BTL-4"), "limit", null, 20);
    const decided = run("BTL-5");
    repo.fail(decided, "limit", null, 20);
    repo.decide(decided, "allow", 30);
    // 审满了轮数：都过了也可能在等（之后又有新提交）。
    for (const sha of ["a", "b", "c"]) repo.finish(repo.claim("BTL-6", 1, sha, 10)!.id, { ...RESULT, findings: [] }, 20);
    expect(repo.waitingKeys()).toEqual(["BTL-3", "BTL-4", "BTL-6"]);
  });
});
