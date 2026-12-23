import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { SessionMessagesRepo } from "./session-messages-repo";

const base = { kind: "report" as const, fromSession: "a", toSession: "c", featureId: 1, body: "hi", queuedAt: 10 };

describe("SessionMessagesRepo", () => {
  it("clears why it was blocked once it is delivered (review suggestion 4)", () => {
    const repo = new SessionMessagesRepo(memDb());
    repo.enqueue({ ...base, id: "m1", kind: "instruction", expectsReply: true, interrupt: false, meta: null });
    repo.setBlocked(["m1"], "needs_you", 15);
    expect(repo.get("m1")).toMatchObject({ blockedReason: "needs_you", blockedSince: 15 });
    repo.delivered("m1", { at: 20, via: "input", toSession: "c", baseReplyId: null });
    expect(repo.get("m1")).toMatchObject({ status: "delivered", blockedReason: null, blockedSince: null });
  });

  it("reads a retired block reason in an old row as none (BTL-315)", () => {
    const db = memDb();
    const repo = new SessionMessagesRepo(db);
    repo.enqueue({ ...base, id: "m1", expectsReply: false, interrupt: false, meta: null });
    db.prepare("UPDATE session_messages SET blocked_reason = 'cost_paused', blocked_since = 15, last_attempt = 'cost_paused' WHERE id = 'm1'").run();
    expect(repo.get("m1")).toMatchObject({ blockedReason: null, lastAttempt: null });
  });

  it("reads queued messages by recipient and by ref prefix in queue order, the same as filtering the full list (BTL-305)", () => {
    const repo = new SessionMessagesRepo(memDb());
    const q = (id: string, to: string, at: number, ref: string | null = null) =>
      repo.enqueue({ ...base, id, toSession: to, queuedAt: at, ref, expectsReply: false, interrupt: false, meta: null });
    q("m1", "c", 30, "ci:1");
    q("m2", "d", 10, "ci:2");
    q("m3", "c", 20, "cix:3");
    q("m4", "e", 40, "ci");
    q("m5", "c", 50, "c%:5");
    q("m6", "d", 60, "c_:6");
    q("m7", "e", 70, "prereview-held:1");
    repo.delivered("m1", { at: 80, via: "input", toSession: "c", baseReplyId: null });
    expect(repo.queuedRecipients().sort()).toEqual(["c", "d", "e"]);
    expect(repo.queuedTo(["c", "d"]).map((m) => m.id)).toEqual(["m2", "m3", "m5", "m6"]);
    expect(repo.queuedTo([])).toEqual([]);
    // 只认 prefix: 开头的；不受 LIKE 的 % 和 _ 影响，送到了的不算。
    for (const prefix of ["ci", "cix", "c%", "c_", "c", "prereview-held"]) {
      const want = repo.queued().filter((m) => m.ref?.startsWith(`${prefix}:`)).map((m) => m.ref);
      expect(repo.queuedRefs(prefix), prefix).toEqual(want);
      expect(repo.queuedWithRefPrefix(prefix).map((m) => m.ref), prefix).toEqual(want);
    }
    expect(repo.queuedRefs("ci")).toEqual(["ci:2"]);
  });

  it("changes a batch in one statement: only those whose reason differs, returned in the order given (BTL-305)", () => {
    const repo = new SessionMessagesRepo(memDb());
    for (const id of ["m1", "m2", "m3"]) repo.enqueue({ ...base, id, expectsReply: false, interrupt: false, meta: null });
    repo.setBlocked(["m2"], "closed", 5);
    expect(repo.setBlocked(["m3", "m2", "m1", "nope"], "closed", 9)).toEqual(["m3", "m1"]);
    expect(repo.get("m2")).toMatchObject({ blockedReason: "closed", blockedSince: 5 });
    expect(repo.setBlocked([], "closed", 9)).toEqual([]);
    repo.readdress(["m1", "m2"], "z");
    expect(repo.get("m1")).toMatchObject({ toSession: "z", blockedReason: null });
    expect(repo.get("m3")).toMatchObject({ toSession: "c", blockedReason: "closed" });
    repo.setStuckReceipt(["m1", "m3"], 11);
    repo.clearStuckReceipt(["m3"]);
    expect([repo.get("m1")?.stuckReceiptAt, repo.get("m3")?.stuckReceiptAt]).toEqual([11, null]);
  });

  it("counts every attempt with its time and result, only while queued; the count stays after delivery (BTL-279)", () => {
    const repo = new SessionMessagesRepo(memDb());
    repo.enqueue({ ...base, id: "m1", kind: "instruction", expectsReply: true, interrupt: false, meta: null });
    repo.enqueue({ ...base, id: "m2", kind: "instruction", expectsReply: true, interrupt: false, meta: null, queuedAt: base.queuedAt + 1 });
    expect(repo.get("m1")).toMatchObject({ attempts: 0, lastAttemptAt: null, lastAttempt: null });
    repo.attempted(["m1", "m2"], 15, "turn");
    repo.attempted(["m1"], 25, "deliver_failed");
    expect(repo.get("m1")).toMatchObject({ attempts: 2, lastAttemptAt: 25, lastAttempt: "deliver_failed" });
    expect(repo.get("m2")).toMatchObject({ attempts: 1, lastAttemptAt: 15, lastAttempt: "turn" });
    repo.delivered("m1", { at: 30, via: "input", toSession: "c", baseReplyId: null });
    repo.attempted(["m1"], 35, "turn");
    expect(repo.get("m1")).toMatchObject({ status: "delivered", attempts: 2, lastAttemptAt: 25 });
  });

  it("queues, delivers and records a reply; each step only moves forward", () => {
    const repo = new SessionMessagesRepo(memDb());
    repo.enqueue({ ...base, id: "m1", kind: "instruction", expectsReply: true, interrupt: true, meta: { items: [1, 2] } });
    const m = repo.get("m1");
    expect(m).toMatchObject({ status: "queued", interrupt: true, expectsReply: true, meta: { items: [1, 2] }, via: null });
    expect(repo.replied("m1", { text: "x", at: 1 })).toBe(false);
    expect(repo.delivered("m1", { at: 20, via: "hook", toSession: "c2", baseReplyId: "r0" })).toBe(true);
    expect(repo.delivered("m1", { at: 21, via: "input", toSession: "c3", baseReplyId: null })).toBe(false);
    expect(repo.get("m1")).toMatchObject({ status: "delivered", via: "hook", toSession: "c2", baseReplyId: "r0", deliveredAt: 20 });
    expect(repo.awaitingReply(0).map((x) => x.id)).toEqual(["m1"]);
    expect(repo.awaitingReply(21)).toEqual([]);
    expect(repo.replied("m1", { text: "done", at: 30 })).toBe(true);
    expect(repo.get("m1")).toMatchObject({ status: "replied", replyText: "done", repliedAt: 30 });
    expect(repo.awaitingReply(0)).toEqual([]);
  });

  it("a second message with the same ref replaces the queued one instead of adding another", () => {
    const repo = new SessionMessagesRepo(memDb());
    expect(repo.enqueue({ ...base, id: "m1", ref: "answer:7" })).toEqual({ id: "m1", replaced: false });
    expect(repo.enqueue({ ...base, id: "m2", ref: "answer:7", body: "new", toSession: "d" })).toEqual({ id: "m1", replaced: true });
    expect(repo.queued().map((x) => [x.id, x.body, x.toSession])).toEqual([["m1", "new", "d"]]);
    expect(repo.queuedByRef("answer:7")?.id).toBe("m1");
    // 送到以后同一个 ref 可以再排一条。
    repo.delivered("m1", { at: 11, via: "input", toSession: "d", baseReplyId: null });
    expect(repo.queuedByRef("answer:7")).toBeNull();
    expect(repo.enqueue({ ...base, id: "m3", ref: "answer:7" })).toEqual({ id: "m3", replaced: false });
    expect(repo.withdraw("answer:7")).toBe("m3");
    expect(repo.withdraw("answer:7")).toBeNull();
    expect(repo.get("m1")?.status).toBe("delivered");
  });

  it("withdraws queued convention and fact messages from before BTL-316, keeping delivered ones and other kinds", () => {
    const repo = new SessionMessagesRepo(memDb());
    for (const [id, kind] of [["c", "convention"], ["f", "fact"], ["d", "convention"], ["b", "brain"]] as const) {
      repo.enqueue({ id, kind, fromSession: null, toSession: "s", featureId: null, body: id, queuedAt: 1 });
    }
    repo.delivered("d", { at: 2, via: "hook", toSession: "s", baseReplyId: null });
    expect(repo.withdrawSideways()).toBe(2);
    expect(repo.queued().map((m) => m.id)).toEqual(["b"]);
    expect(repo.get("d")?.status).toBe("delivered");
  });

  it("lists recent messages by feature or by sessions, newest first, and prunes old ones", () => {
    const repo = new SessionMessagesRepo(memDb());
    repo.enqueue({ ...base, id: "a", queuedAt: 1 });
    repo.enqueue({ ...base, id: "b", queuedAt: 2, featureId: 2, fromSession: "shipherd", toSession: "x" });
    repo.enqueue({ ...base, id: "c", queuedAt: 3, featureId: null, fromSession: "y", toSession: "shipherd" });
    expect(repo.recent({ featureId: 1 }, 10).map((x) => x.id)).toEqual(["a"]);
    expect(repo.recent({ sessions: ["shipherd"] }, 10).map((x) => x.id)).toEqual(["c", "b"]);
    expect(repo.recent({ sessions: ["shipherd"] }, 1).map((x) => x.id)).toEqual(["c"]);
    expect(repo.recent({ sessions: [] }, 10)).toEqual([]);
    expect(repo.prune(3)).toBe(2);
    expect(repo.queued().map((x) => x.id)).toEqual(["c"]);
  });
});
