import { describe, expect, it } from "vitest";
import { BranchOwnersRepo } from "../db/branch-owners-repo";
import { MergeGateRepo } from "../db/merge-gate-repo";
import { SessionsRepo } from "../db/sessions-repo";
import { TicketsRepo } from "../db/tickets-repo";
import { memDb } from "../test-utils";
import { shipherdMadeLive } from "./rollup";
import { sessionRepoId } from "./session-repo";

function setup() {
  const db = memDb();
  const tickets = new TicketsRepo(db);
  tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
  const repoId = tickets.addRepo({ ticketKey: "T-1", repoPath: "/r/app", workMode: "branch", worktreePath: null, branch: "feat/a", createdAt: 1 });
  const sessions = new SessionsRepo(db);
  const owners = new BranchOwnersRepo(db);
  const gate = new MergeGateRepo(db);
  const live = (pr: { ticketKey: string; url: string; repoId: number | null; headBranch: string | null }) =>
    shipherdMadeLive(pr, { owner: (t, r, b) => owners.get(t, r, b), session: (id) => sessions.get(id), ticketSessions: (t) => sessions.listByTicket(t), ticketRepos: (t) => tickets.listRepos(t), prHolds: () => gate.prHolds() });
  return { tickets, repoId, sessions, owners, gate, live };
}
const URL = "https://github.com/o/app/pull/7";

describe("shipherdMadeLive (the PR pre-review gate, same rule as the metrics)", () => {
  it("counts a ticket session that Shipherd started (origin, not Session.shipherd which means global control)", () => {
    const t = setup();
    t.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r/app", origin: "shipherd", gitBranch: "feat/a", createdAt: 1 });
    expect(t.sessions.get("s1")!.shipherd).toBe(false);
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/a" })).toBe(true);
  });
  it("counts the branch owner and a merge hold of a Shipherd session", () => {
    const t = setup();
    t.sessions.insertIfAbsent({ id: "s1", ticketKey: null, cwd: "/r/app", origin: "shipherd", gitBranch: null, createdAt: 1 });
    t.owners.record({ ticketKey: "T-1", repoId: t.repoId, branch: "feat/b", sessionId: "s1", dir: "/r/app", at: 1 });
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/b" })).toBe(true);
    t.gate.addHold({ repoPath: "/r/app", branch: "feat/c", target: "main", kind: "pr", prUrl: URL, sessionId: "s1", ticketKey: "T-1", createdAt: 1 });
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/c" })).toBe(true);
  });
  it("does not count a same-named branch in another repo of the same ticket", () => {
    const t = setup();
    const repoB = t.tickets.addRepo({ ticketKey: "T-1", repoPath: "/r/other", workMode: "branch", worktreePath: null, branch: "feat/a", createdAt: 1 });
    t.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r/app", origin: "shipherd", gitBranch: "feat/a", repoId: t.repoId, createdAt: 1 });
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/a" })).toBe(true);
    expect(t.live({ ticketKey: "T-1", url: "https://github.com/o/other/pull/2", repoId: repoB, headBranch: "feat/a" })).toBe(false);
  });
  it("a session with no repo id is placed by its cwd; unplaceable ones match nothing", () => {
    const t = setup();
    const repoB = t.tickets.addRepo({ ticketKey: "T-1", repoPath: "/r/other", workMode: "branch", worktreePath: null, branch: "feat/a", createdAt: 1 });
    t.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r/app/sub", origin: "shipherd", gitBranch: "feat/a", createdAt: 1 });
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/a" })).toBe(true);
    expect(t.live({ ticketKey: "T-1", url: "https://github.com/o/other/pull/2", repoId: repoB, headBranch: "feat/a" })).toBe(false);
    t.sessions.insertIfAbsent({ id: "s2", ticketKey: "T-1", cwd: "/elsewhere", origin: "shipherd", gitBranch: "feat/z", createdAt: 1 });
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/z" })).toBe(false);
  });
  it("places a cwd after collapsing ../ and never falls back to a lone repo when it is outside every root", () => {
    const t = setup();
    const repoB = t.tickets.addRepo({ ticketKey: "T-1", repoPath: "/r/other", workMode: "branch", worktreePath: null, branch: "feat/a", createdAt: 1 });
    t.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r/app/../other", origin: "shipherd", gitBranch: "feat/a", createdAt: 1 });
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/a" })).toBe(false);
    expect(t.live({ ticketKey: "T-1", url: "https://github.com/o/other/pull/2", repoId: repoB, headBranch: "feat/a" })).toBe(true);
    expect(sessionRepoId({ repoId: null, cwd: "/r/app/../../elsewhere" }, [{ id: 1, repoPath: "/r/app", worktreePath: null }])).toBeNull();
    expect(sessionRepoId({ repoId: null, cwd: "/R/APP/sub" }, [{ id: 1, repoPath: "/r/app", worktreePath: null }], "darwin")).toBe(1);
    expect(sessionRepoId({ repoId: null, cwd: "/R/APP" }, [{ id: 1, repoPath: "/r/app", worktreePath: null }], "linux")).toBeNull();
  });
  it("does not count sessions the user started, other branches, or no session at all", () => {
    const t = setup();
    t.sessions.insertIfAbsent({ id: "u1", ticketKey: "T-1", cwd: "/r/app", origin: "discovered", gitBranch: "feat/a", createdAt: 1 });
    t.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r/app", origin: "shipherd", gitBranch: "feat/other", createdAt: 1 });
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: t.repoId, headBranch: "feat/a" })).toBe(false);
    expect(t.live({ ticketKey: "T-1", url: URL, repoId: null, headBranch: null })).toBe(false);
  });
});
