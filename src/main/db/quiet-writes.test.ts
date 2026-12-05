// 安静的写（BTL-298 审查 1）：高频、界面上看不出来的写报成不响（loud: false），table-push 既不作废视图也不推（后续 2）。
// 每分钟的内存读数、PR / 分支轮询读到的东西没变只更新了 checked_at，这些都标成不响（loud: false）；真变了的照样响。
import { describe, expect, it } from "vitest";
import { BranchWatchRepo, type BranchWatchRow } from "./branch-watch-repo";
import { ExternalAuditRepo } from "./external-audit-repo";
import { openDatabase, type Db } from "./database";
import { SessionsRepo } from "./sessions-repo";
import { TableWatch } from "./table-watch";
import { TicketPrsRepo, type TicketPrPatch } from "./ticket-prs-repo";
import { TicketsRepo } from "./tickets-repo";

const flush = () => new Promise<void>((r) => queueMicrotask(r));

async function setup(): Promise<{ db: Db; seen: { tables: string[]; loud: boolean }[]; repoId: number }> {
  const seen: { tables: string[]; loud: boolean }[] = [];
  const db = openDatabase(":memory:", { watch: new TableWatch((t, o) => seen.push({ tables: [...t].sort(), loud: o.loud })) });
  const tickets = new TicketsRepo(db);
  tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
  const repoId = tickets.addRepo({ ticketKey: "T-1", repoPath: "/r", workMode: "branch", worktreePath: null, branch: "feat", createdAt: 1 });
  await flush();
  seen.length = 0;
  return { db, seen, repoId };
}

describe("quiet writes (BTL-298)", () => {
  it("a memory sample is quiet; other session writes are loud", async () => {
    const { db, seen } = await setup();
    const sessions = new SessionsRepo(db);
    sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r", origin: "shipherd", lastActivityAt: 1, createdAt: 1 });
    await flush();
    seen.length = 0;
    sessions.setMemoryMany([{ id: "s1", kb: 1000, at: 5 }]);
    await flush();
    expect(seen).toEqual([{ tables: expect.arrayContaining(["sessions"]) as unknown as string[], loud: false }]);
    expect(sessions.get("s1")?.memKb).toBe(1000);
    seen.length = 0;
    sessions.setWaiting("s1", true, 6);
    await flush();
    expect(seen.map((s) => s.loud)).toEqual([true]);
    db.close();
  });

  it("a PR poll that only moves checked_at is quiet; the first read and a real change are loud", async () => {
    const { db, seen } = await setup();
    const prs = new TicketPrsRepo(db);
    const { pr } = prs.link({ ticketKey: "T-1", url: "https://github.com/a/b/pull/1", slug: "a/b", repoId: null, number: 1, headBranch: null, state: "open", source: "branch", linkedAt: 10 });
    await flush();
    seen.length = 0;
    const poll = (now: number, o: Partial<TicketPrPatch> = {}): TicketPrPatch => ({
      state: "open", review: null, ci: "pending", headSha: "s1", failed: [], readError: false, readFailures: 0, readFailingSince: null, readRetryAt: null,
      readNotFound: 0, readNotFoundSince: null, readGoneAt: null, checkedAt: now, title: "t", labels: [], isDraft: false, ...o,
    });
    prs.update(pr.id, poll(20));
    await flush();
    expect(seen.map((s) => s.loud)).toEqual([true]);
    seen.length = 0;
    prs.update(pr.id, poll(35));
    await flush();
    // 级联的子表（ON DELETE / ON UPDATE 有动作的外键）也一起报：多作废一点，安全的方向。
    expect(seen).toEqual([{ tables: expect.arrayContaining(["ticket_prs"]) as unknown as string[], loud: false }]);
    expect(prs.get(pr.id)?.checkedAt).toBe(35);
    seen.length = 0;
    prs.update(pr.id, poll(50, { ci: "passing" }));
    await flush();
    expect(seen.map((s) => s.loud)).toEqual([true]);
    expect(prs.get(pr.id)).toMatchObject({ ci: "passing", checkedAt: 50 });
    // 什么都没变（连 checked_at 都一样）：不写。
    seen.length = 0;
    prs.update(pr.id, poll(50, { ci: "passing" }));
    await flush();
    expect(seen).toEqual([]);
    db.close();
  });

  it("a PR read as open again still clears shipherd_closed_at only when it was closed", async () => {
    const { db } = await setup();
    const prs = new TicketPrsRepo(db);
    const { pr } = prs.link({ ticketKey: "T-1", url: "https://github.com/a/b/pull/2", slug: "a/b", repoId: null, number: 2, headBranch: null, state: "open", source: "branch", linkedAt: 10 });
    db.prepare(`UPDATE ticket_prs SET state = 'closed', shipherd_closed_at = 5 WHERE id = ?`).run(pr.id);
    prs.update(pr.id, { state: "open", checkedAt: 20 });
    expect(db.prepare(`SELECT shipherd_closed_at AS c FROM ticket_prs WHERE id = ?`).get(pr.id)).toEqual({ c: null });
    db.prepare(`UPDATE ticket_prs SET shipherd_closed_at = 7 WHERE id = ?`).run(pr.id);
    prs.update(pr.id, { state: "open", checkedAt: 30 });
    expect(db.prepare(`SELECT shipherd_closed_at AS c FROM ticket_prs WHERE id = ?`).get(pr.id)).toEqual({ c: 7 });
    db.close();
  });

  it("a branch check that only moves checked_at is quiet; the first read and a change are loud", async () => {
    const { db, seen, repoId } = await setup();
    const branches = new BranchWatchRepo(db);
    const row: Omit<BranchWatchRow, "deliveredKey"> = { repoId, ticketKey: "T-1", branch: "feat", ci: "unknown", headSha: null, failed: [], readError: false, checkedAt: 0 };
    branches.upsert(row);
    branches.upsert({ ...row, ci: "pending", headSha: "s1", checkedAt: 10 });
    await flush();
    expect(seen.map((s) => s.loud)).toEqual([true]);
    seen.length = 0;
    branches.upsert({ ...row, ci: "pending", headSha: "s1", checkedAt: 25 });
    await flush();
    expect(seen).toEqual([{ tables: expect.arrayContaining(["branch_watch"]) as unknown as string[], loud: false }]);
    expect(branches.get(repoId)?.checkedAt).toBe(25);
    seen.length = 0;
    branches.upsert({ ...row, ci: "failing", headSha: "s1", failed: [{ name: "test", url: null }] as unknown as BranchWatchRow["failed"], checkedAt: 40 });
    await flush();
    expect(seen.map((s) => s.loud)).toEqual([true]);
    db.close();
  });

  it("a phone bridge audit line is quiet; other audit lines are loud (BTL-302 review 3)", async () => {
    const { db, seen } = await setup();
    const audit = new ExternalAuditRepo(db);
    const row = { ts: 1, repoSlug: null, ticketKey: null, target: "https://relay.example.com", summary: "connect", payload: null, outcome: "done" as const, error: null };
    audit.insert({ ...row, kind: "mobile_bridge" }, { quiet: true });
    await flush();
    expect(seen).toEqual([{ tables: ["external_action_audit"], loud: false }]);
    seen.length = 0;
    audit.insert({ ...row, kind: "pr_open" });
    await flush();
    expect(seen.map((s) => s.loud)).toEqual([true]);
    // 审计页：对外动作那一栏不含手机桥，手机桥单独取。
    for (let i = 0; i < 250; i++) audit.insert({ ...row, ts: 10 + i, kind: "mobile_bridge" }, { quiet: true });
    expect(audit.list({ limit: 200, except: ["mobile_bridge"] }).map((e) => e.kind)).toEqual(["pr_open"]);
    expect(audit.list({ limit: 200, kind: "mobile_bridge" })).toHaveLength(200);
    db.close();
  });
});
