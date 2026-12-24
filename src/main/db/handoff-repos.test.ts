import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { emptyHandoff } from "../handoff/schema";
import { insertTicket, type LegacyTicket, memDb } from "../test-utils";
import { migrate, withTransaction } from "./database";
import { HandoffsRepo } from "./handoffs-repo";
import { JOB_NIGHTLY, JobsRepo } from "./jobs-repo";
import { MIGRATIONS } from "./migrations";
import { SessionsRepo } from "./sessions-repo";
import { SettingsRepo } from "./settings-repo";
import { TicketsRepo } from "./tickets-repo";

const ticket = (key: string, over: Partial<LegacyTicket> = {}): LegacyTicket => ({
  key, title: null, repoPath: "/r", workMode: "branch", worktreePath: null, branch: `feature/${key}`,
  status: "active", statusManual: null, createdAt: 1, archivedAt: null, ...over,
});

function setup() {
  const db = memDb();
  const tickets = new TicketsRepo(db);
  insertTicket(tickets, ticket("PROJ-1"));
  return { db, tickets };
}

describe("migration 2", () => {
  it("brings the schema to the latest version", () => {
    const { db } = setup();
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(MIGRATIONS.length);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const t of ["handoffs", "followups", "briefs", "item_marks", "jobs"]) expect(tables).toContain(t);
  });
});

describe("TicketsRepo status times", () => {
  it("moves status_changed_at only when the derived status changes, and records manual changes", () => {
    const { tickets } = setup();
    tickets.setStatus("PROJ-1", "active", 100);
    expect(tickets.statusTimes("PROJ-1").changedAt).toBeNull();
    tickets.setStatus("PROJ-1", "blocked", 200);
    tickets.setStatus("PROJ-1", "blocked", 300);
    expect(tickets.get("PROJ-1")?.status).toBe("blocked");
    expect(tickets.statusTimes("PROJ-1").changedAt).toBe(200);
    tickets.setStatusManual("PROJ-1", "in_review", 400);
    expect(tickets.statusTimes("PROJ-1").manualAt).toBe(400);
    tickets.setStatusManual("PROJ-1", null, 500);
    expect(tickets.statusTimes("PROJ-1")).toEqual({ changedAt: 200, manualAt: null });
  });
});

describe("HandoffsRepo", () => {
  it("appends, finds the latest (valid) one, and ignores a repeated sourceRef", () => {
    const { db } = setup();
    const repo = new HandoffsRepo(db);
    const payload = { ...emptyHandoff("PROJ-1"), next_steps: ["a"] };
    const a = repo.insert({ ticketKey: "PROJ-1", sessionId: "s1", trigger: "nightly", createdAt: 100, payload, rawText: "{}" });
    const b = repo.insert({ ticketKey: "PROJ-1", sessionId: "s1", trigger: "command", createdAt: 200, payload: null, rawText: "oops", sourceRef: "u1" });
    expect(repo.insert({ ticketKey: "PROJ-1", sessionId: "s1", trigger: "command", createdAt: 300, payload: null, rawText: "oops", sourceRef: "u1" })).toBeNull();
    repo.insert({ ticketKey: "PROJ-1", sessionId: null, trigger: "refresh", createdAt: 400, payload, rawText: null });
    expect(typeof a).toBe("number");
    expect(repo.get(b!)).toMatchObject({ degraded: true, rawText: "oops", sourceRef: "u1", payload: null });
    expect(repo.latest("PROJ-1")?.trigger).toBe("refresh");
    expect(repo.latestValid("PROJ-1")?.createdAt).toBe(400);
    // 不完整的 /handoff（200）不算：否则它会让当天的晚间批量跳过这个 ticket。
    expect(repo.lastCapturedAt("PROJ-1")).toBe(100);
    expect(repo.lastCapturedAt("NOPE-1")).toBeNull();
    expect(repo.listByTicket("PROJ-1").map((h) => h.createdAt)).toEqual([400, 200, 100]);
    expect(repo.listBetween(150, 400).map((h) => h.createdAt)).toEqual([200]);
  });

  it("latestValid skips a newer row whose payload is unreadable", () => {
    const { db } = setup();
    const repo = new HandoffsRepo(db);
    const payload = { ...emptyHandoff("PROJ-1"), next_steps: ["a"] };
    repo.insert({ ticketKey: "PROJ-1", sessionId: null, trigger: "nightly", createdAt: 100, payload, rawText: null });
    db.prepare(`INSERT INTO handoffs (ticket_key, trigger, created_at, payload, degraded) VALUES ('PROJ-1', 'nightly', 200, '{broken', 0)`).run();
    expect(repo.latestValid("PROJ-1")?.createdAt).toBe(100);
  });

  it("allPrs collects PRs from every valid handoff, deduped", () => {
    const { db } = setup();
    const repo = new HandoffsRepo(db);
    const pr = (number: number, url: string, state: "open" | "merged" = "open") => ({ number, url, state, review: null });
    const at = (createdAt: number, prs: ReturnType<typeof pr>[]) =>
      repo.insert({ ticketKey: "PROJ-1", sessionId: null, trigger: "nightly", createdAt, payload: { ...emptyHandoff("PROJ-1"), prs }, rawText: null });
    at(100, [pr(1, "https://github.com/a/x/pull/1"), pr(3, "")]);
    at(200, [pr(2, "https://github.com/a/x/pull/2"), pr(1, "https://github.com/a/x/pull/1/", "merged")]);
    repo.insert({ ticketKey: "PROJ-1", sessionId: null, trigger: "nightly", createdAt: 300, payload: null, rawText: "bad" });
    at(400, [pr(3, "https://github.com/a/x/pull/3")]);
    expect(repo.allPrs("PROJ-1").map((p) => [p.number, p.url, p.state])).toEqual([
      [3, "https://github.com/a/x/pull/3", "open"],
      [2, "https://github.com/a/x/pull/2", "open"],
      [1, "https://github.com/a/x/pull/1/", "merged"],
    ]);
    expect(repo.allPrs("NONE-1")).toEqual([]);
  });

  it("treats an unreadable payload as degraded", () => {
    const { db } = setup();
    db.prepare(`INSERT INTO handoffs (ticket_key, trigger, created_at, payload, degraded) VALUES ('PROJ-1', 'nightly', 1, '{broken', 0)`).run();
    expect(new HandoffsRepo(db).latest("PROJ-1")).toMatchObject({ payload: null, degraded: true });
  });
});

describe("JobsRepo / SettingsRepo", () => {
  it("records jobs", () => {
    const repo = new JobsRepo(memDb());
    expect(repo.get(JOB_NIGHTLY)).toEqual({ lastRunAt: null, lastStatus: null, lastError: null });
    repo.record(JOB_NIGHTLY, 5, "partial", "429");
    repo.record(JOB_NIGHTLY, 6, "ok", null);
    expect(repo.get(JOB_NIGHTLY)).toEqual({ lastRunAt: 6, lastStatus: "ok", lastError: null });
  });

  it("has schedule defaults and resets overrides", () => {
    const repo = new SettingsRepo(memDb());
    expect(repo.get("nightlyTime")).toBe("16:00");
    expect(repo.get("workingDays")).toBe("1,2,3,4,5");
    repo.set("nightlyTime", "18:30");
    repo.reset("nightlyTime");
    expect(repo.get("nightlyTime")).toBe("16:00");
  });
});

describe("withTransaction", () => {
  it("rolls back everything when the callback throws", () => {
    const { db, tickets } = setup();
    expect(() =>
      withTransaction(db, () => {
        insertTicket(tickets, ticket("PROJ-2"));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(tickets.get("PROJ-2")).toBeNull();
    expect(withTransaction(db, () => 7)).toBe(7);
  });

  it("is re-entrant: a nested call (e.g. SessionsRepo.delete) joins the outer transaction", () => {
    const { db, tickets } = setup();
    expect(() =>
      withTransaction(db, () => {
        insertTicket(tickets, ticket("PROJ-3"));
        expect(withTransaction(db, () => 1)).toBe(1);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(tickets.get("PROJ-3")).toBeNull();
  });

  it("nested failure caught by the outer callback is discarded, outer writes commit", () => {
    const { db, tickets } = setup();
    withTransaction(db, () => {
      insertTicket(tickets, ticket("PROJ-4"));
      try {
        withTransaction(db, () => {
          insertTicket(tickets, ticket("PROJ-5"));
          throw new Error("inner");
        });
      } catch {
        /* swallowed */
      }
    });
    expect(tickets.get("PROJ-4")).not.toBeNull();
    expect(tickets.get("PROJ-5")).toBeNull();
    expect(db.isTransaction).toBe(false);
  });
});

describe("upgrade from schema v1", () => {
  it("keeps old rows and reads new columns as unknown", () => {
    // 内存库：迁移的结果和磁盘上一样，但磁盘上 90 多次迁移各自 COMMIT（每次建删 journal、fsync），Windows runner
    // 上偶尔要几十秒，撞 30 秒超时（BTL-240）。
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(MIGRATIONS[0]);
    db.exec("PRAGMA user_version = 1");
    db.exec(`INSERT INTO tickets (key, repo_path, work_mode, branch, created_at) VALUES ('OLD-1', '/r', 'branch', 'b', 1)`);
    // 'butler'：sessions.origin 在库里的值沿用改名前的（改 CHECK 要重建 sessions 表，没改），见 LEGACY_ORIGIN。
    db.exec(`INSERT INTO sessions (id, ticket_key, cwd, origin, created_at) VALUES ('s1', 'OLD-1', '/r', 'butler', 1)`);
    expect(migrate(db)).toBe(MIGRATIONS.length);
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(MIGRATIONS.length);
    const tickets = new TicketsRepo(db);
    expect(tickets.get("OLD-1")).toMatchObject({ key: "OLD-1", status: "active" });
    expect(tickets.statusTimes("OLD-1")).toEqual({ changedAt: null, manualAt: null });
    expect(new SessionsRepo(db).get("s1")).not.toBeNull();
    expect(new HandoffsRepo(db).latest("OLD-1")).toBeNull();
    db.close();
  });
});
