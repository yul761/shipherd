import { describe, expect, it } from "vitest";
import type { PreReviewPauseReason, Violation } from "../../shared/prereview";
import { inAnswerScope, PreReviewRepo } from "../db/prereview-repo";
import { TicketsRepo } from "../db/tickets-repo";
import { memDb } from "../test-utils";
import { PreReviewGate } from "./gate";
import { PRE_REVIEW_DELIVERY_MS } from "./service";

const SHA = "a".repeat(40);
const T = { repoSlug: "o/r", branch: "feat", headSha: SHA };
const v = (severity: "must" | "should", line: number): Violation => ({ lessonId: null, checkKey: null, file: "a.ts", line, severity, what: `w${line}`, fix: "" });

// session s（resume 后是 s2）在 T-1 上；other、boss 没有 ticket；peer 也在 T-1 上。
const ticketOf = (id: string): string | null => (id.startsWith("s") || id === "peer" ? "T-1" : null);
const chainOf = (id: string): string[] => [id.replace(/2$/, ""), `${id.replace(/2$/, "")}2`];

function setup(o: { blocks?: boolean; paused?: PreReviewPauseReason | null; enabled?: boolean; now?: number; reachable?: boolean; anyEnabled?: boolean } = {}) {
  const db = memDb();
  new TicketsRepo(db).insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
  const repo = new PreReviewRepo(db);
  let now = o.now ?? 10_000;
  let head = SHA;
  const held: { id: number; text: string }[] = [];
  const gate = new PreReviewGate({
    repo,
    slugOf: async () => "o/r",
    headSha: async () => head,
    enabled: () => o.enabled ?? true,
    shouldBlocks: () => o.blocks ?? false,
    pausedWhy: () => o.paused ?? null,
    // resume 换了 id：s 和 s2 是同一个 session。
    sameSession: (a, b) => a.replace(/2$/, "") === b.replace(/2$/, ""),
    chainOf,
    canAnswer: (id, row) => inAnswerScope(row, chainOf(id), ticketOf(id)),
    anyEnabled: () => o.anyEnabled ?? true,
    reachable: () => o.reachable ?? true,
    held: (row, text) => void held.push({ id: row.id, text }),
    now: () => now,
    lang: () => "zh",
  });
  const add = (status: "queued" | "running" | "done" | "failed", x: { violations?: Violation[]; deliveredAt?: number | null; finishedAt?: number; sessionId?: string | null } = {}) => {
    const id = repo.insert({ ticketKey: "T-1", sessionId: x.sessionId === undefined ? "s" : x.sessionId, target: T, cwd: null, base: null, prId: null, trigger: "evidence", createdAt: 1 });
    repo.update(id, { status, violations: x.violations ?? [], deliveredAt: x.deliveredAt ?? null, finishedAt: status === "done" || status === "failed" ? (x.finishedAt ?? 9_000) : null, verdict: status === "done" ? "violations" : null });
    return id;
  };
  const target = { repoPath: "/r", branch: "feat", headSha: SHA, ticketKey: "T-1" };
  return { repo, gate, add, target, held, tick: (ms: number) => (now += ms), commit: (sha: string) => (head = sha) };
}

describe("PreReviewGate: ready / Copilot review wait for the pre-review (BTL-296)", () => {
  it("denies while this commit's pre-review is queued or running, for anyone", async () => {
    const t = setup();
    const id = t.add("queued");
    expect(await t.gate.review(t.target, "ready", "other")).toMatchObject({ deny: expect.stringContaining("在排队") });
    t.repo.update(id, { status: "running" });
    expect(await t.gate.review(t.target, "review", "shipherd")).toMatchObject({ deny: expect.stringContaining("请 Copilot review") });
    expect(await t.gate.watching("/r")).toBe(true);
  });

  it("only warns when the queue is paused by quota, the cost breaker or by hand; a short wait still denies", async () => {
    for (const why of ["quota", "cost", "manual"] as const) {
      const t = setup({ paused: why });
      t.add("queued");
      expect(await t.gate.review(t.target, "ready", "s"), why).toMatchObject({ note: expect.stringContaining("停着") });
    }
    const t = setup({ paused: "user_active" });
    t.add("queued");
    expect(await t.gate.review(t.target, "ready", "s")).toHaveProperty("deny");
  });

  it("a result that hasn't reached its session: denies that session (and Shipherd), only warns others", async () => {
    const t = setup();
    const id = t.add("done", { violations: [v("must", 1)] });
    expect(await t.gate.review(t.target, "ready", "s2")).toMatchObject({ deny: expect.stringContaining("pre_review_result") });
    expect(await t.gate.review(t.target, "review", "shipherd")).toHaveProperty("deny");
    expect(await t.gate.review(t.target, "ready", "x")).toHaveProperty("note");
    expect(await t.gate.review(t.target, "ready", null)).toHaveProperty("note");
    t.repo.update(id, { deliveredAt: 9_500 });
    expect(await t.gate.review(t.target, "ready", "s")).toBeNull();
  });

  it("lets it through once nothing is waiting: no row, other commit, off, past the delivery window, nobody to deliver to", async () => {
    expect(await setup().gate.review(t0(), "ready", "s")).toBeNull();
    const off = setup({ enabled: false });
    off.add("running");
    expect(await off.gate.review(off.target, "ready", "s")).toBeNull();
    const old = setup({ now: 9_000 + PRE_REVIEW_DELIVERY_MS + 1 });
    old.add("done");
    expect(await old.gate.review(old.target, "ready", "s")).toBeNull();
    expect(await old.gate.watching("/r")).toBe(false);
    const nobody = setup();
    nobody.add("done", { sessionId: null });
    expect(await nobody.gate.review(nobody.target, "ready", "s")).toBeNull();
    expect(await nobody.gate.watching("/r")).toBe(false);
    function t0() {
      return { repoPath: "/r", branch: "feat", headSha: "b".repeat(40) };
    }
  });

  it("a failed pre-review that wasn't from evidence is not waited on; a failed evidence one is", async () => {
    const t = setup();
    const id = t.repo.insert({ ticketKey: "T-1", sessionId: "s", target: T, cwd: null, base: null, prId: null, trigger: "pr", createdAt: 1 });
    t.repo.update(id, { status: "failed", finishedAt: 9_000 });
    expect(await t.gate.review(t.target, "ready", "s")).toBeNull();
    expect(await t.gate.watching("/r")).toBe(false);
    const e = setup();
    e.add("failed");
    expect(await e.gate.review(e.target, "ready", "s")).toHaveProperty("deny");
  });
});

describe("PreReviewGate: should items when opening a PR (BTL-296)", () => {
  const delivered = { deliveredAt: 9_500 };

  it("denies once and lists the unanswered should items; once shown, the same pre-review lets the PR open", async () => {
    const t = setup();
    const id = t.add("done", { violations: [v("should", 1), v("must", 2), v("should", 3)], ...delivered });
    t.repo.answerShould(id, [{ item: 2, status: "fixed", reason: "" }], "s", 9_600);
    const r = await t.gate.prOpen(t.target, null, "s");
    expect(r).toMatchObject({ shownId: id });
    const text = (r as { deny: string }).deny;
    expect(text).toContain("S1 a.ts:1: w1");
    expect(text).not.toContain("S2");
    expect(text).toContain("pre_review_respond");
    // 调用方真交出去了才记
    expect(await t.gate.prOpen(t.target, null, "s")).toHaveProperty("deny");
    t.gate.shown(id);
    expect(await t.gate.prOpen(t.target, null, "s")).toBeNull();
  });

  it("answering every item lets it through", async () => {
    const t = setup();
    const id = t.add("done", { violations: [v("should", 1)], ...delivered });
    t.repo.answerShould(id, [{ item: 1, status: "declined", reason: "out of scope" }], "s", 9_600);
    expect(await t.gate.prOpen(t.target, "ready", "s")).toBeNull();
  });

  it("shouldBlocks makes it a real block: showing it once doesn't let it through, and other sessions are blocked too", async () => {
    const t = setup({ blocks: true });
    const id = t.add("done", { violations: [v("should", 1)], ...delivered });
    const r = await t.gate.prOpen(t.target, null, "s");
    expect(r).toMatchObject({ deny: expect.stringContaining("shouldBlocks") });
    expect(r).not.toHaveProperty("shownId");
    t.gate.shown(id);
    expect(await t.gate.prOpen(t.target, null, "s")).toHaveProperty("deny");
    expect(await t.gate.prOpen(t.target, null, "x")).toHaveProperty("deny");
    t.repo.answerShould(id, [{ item: 1, status: "fixed", reason: "" }], "s", 9_700);
    expect(await t.gate.prOpen(t.target, null, "s")).toBeNull();
  });

  it("someone else opening the PR only gets a note", async () => {
    const t = setup();
    t.add("done", { violations: [v("should", 1)], ...delivered });
    expect(await t.gate.prOpen(t.target, null, "x")).toMatchObject({ note: expect.stringContaining("1 条建议项") });
  });

  it("a non-draft PR is checked like marking ready first; a draft only for should items", async () => {
    const t = setup();
    t.add("running");
    expect(await t.gate.prOpen(t.target, "ready", "s")).toMatchObject({ deny: expect.stringContaining("在跑") });
    expect(await t.gate.prOpen(t.target, null, "s")).toBeNull();
  });

  it("Shipherd opening a stack's PR itself: should items only warn, unless shouldBlocks; the deny names the pre-review to answer", async () => {
    const t = setup();
    t.add("done", { violations: [v("should", 1)], ...delivered });
    expect(await t.gate.prOpen(t.target, "ready", "shipherd")).toMatchObject({ note: expect.stringContaining("1 条建议项") });
    const b = setup({ blocks: true });
    const id = b.add("done", { violations: [v("should", 1)], ...delivered });
    expect(await b.gate.prOpen(b.target, "ready", "shipherd")).toMatchObject({ deny: expect.stringContaining(`pre_review_respond（id 填 ${id}）`) });
  });

  it("a draft that asks Copilot for a review waits like a review request", async () => {
    const t = setup();
    t.add("queued");
    expect(await t.gate.prOpen(t.target, "review", "s")).toMatchObject({ deny: expect.stringContaining("请 Copilot review") });
  });

  it("a newer commit can't skip the branch's unanswered should items, whether it has no pre-review or one still queued; a finished one takes over (BTL-296)", async () => {
    const t = setup({ blocks: true });
    t.add("done", { violations: [v("should", 1)], ...delivered });
    const b = { ...t.target, headSha: "b".repeat(40) };
    t.commit(b.headSha);
    const r = await t.gate.prOpen(b, null, "s");
    expect(r).toMatchObject({ deny: expect.stringContaining(`上一次预审（#1，提交 ${SHA.slice(0, 7)}）`) });
    expect((r as { deny: string }).deny).toContain("pre_review_respond（id 填 1）");
    const once = setup();
    const oid = once.add("done", { violations: [v("should", 1)], ...delivered });
    once.commit(b.headSha);
    expect(await once.gate.prOpen(b, null, "s")).toMatchObject({ shownId: oid });
    // B 交了证据、预审在排队、在跑或失败：仍按 A 拦（draft，不走 ready 的检查）
    const bid = t.repo.insert({ ticketKey: "T-1", sessionId: "s", target: { ...T, headSha: b.headSha }, cwd: null, base: null, prId: null, trigger: "evidence", createdAt: 2 });
    expect(await t.gate.prOpen(b, null, "s")).toMatchObject({ deny: expect.stringContaining(`上一次预审（#1，提交 ${SHA.slice(0, 7)}）`) });
    t.repo.update(bid, { status: "running" });
    expect(await t.gate.prOpen(b, null, "s")).toHaveProperty("deny");
    t.repo.update(bid, { status: "failed", finishedAt: 9_500 });
    expect(await t.gate.prOpen(b, null, "s")).toHaveProperty("deny");
    // B 跑完、没有建议项：换成 B 的结果，放行
    t.repo.update(bid, { status: "done", violations: [], deliveredAt: 9_600, finishedAt: 9_500, verdict: "clean" });
    expect(await t.gate.prOpen(b, null, "s")).toBeNull();
    expect(t.repo.latestDoneOnBranch({ ...T, ticketKey: "T-1", sessionIds: [] })?.id).toBe(bid);
  });

  it("a repo rule's should item (repoRule, no lessonId) holds the PR like any other until answered (BTL-297)", async () => {
    const t = setup({ blocks: true });
    const rule: Violation = { lessonId: null, checkKey: null, repoRule: "CLAUDE.md#2", file: "b.ts", line: 5, severity: "should", what: "use the repo logger", fix: "" };
    const id = t.add("done", { violations: [v("must", 1), rule], ...delivered });
    expect(await t.gate.prOpen(t.target, null, "s")).toMatchObject({ deny: expect.stringContaining("S1 b.ts:5: use the repo logger") });
    t.repo.answerShould(id, [{ item: 1, status: "fixed", reason: "" }], "s", 9_600);
    expect(await t.gate.prOpen(t.target, null, "s")).toBeNull();
  });

  it("without a ticket the fallback only uses the opening session's own pre-reviews: another session's old one on the same branch name doesn't hold it for good (BTL-296 follow-up)", async () => {
    const t = setup({ blocks: true });
    const insert = (sessionId: string, headSha: string, ticketKey: string | null = null) => {
      const id = t.repo.insert({ ticketKey, sessionId, target: { ...T, headSha }, cwd: null, base: null, prId: null, trigger: "evidence", createdAt: 1 });
      t.repo.update(id, { status: "done", violations: [v("should", 1)], deliveredAt: 9_500, finishedAt: 9_000, verdict: "clean" });
      return id;
    };
    insert("boss", SHA);
    t.commit("b".repeat(40));
    const b = { ...t.target, ticketKey: null };
    // boss 很久以前（没有 ticket）在 feat 上留下的：other 答不了，不拿它拦 other
    expect(await t.gate.prOpen(b, null, "other")).toBeNull();
    // boss 自己再开：照样拦，按编号答
    expect(await t.gate.prOpen(b, null, "boss")).toMatchObject({ deny: expect.stringContaining("pre_review_respond（id 填 1）") });
    // 当前提交的预审记的是没有 ticket（还在排队）：回退也按没有 ticket 找，不换成分支所属的 T-1
    const queued = t.repo.insert({ ticketKey: null, sessionId: "boss", target: { ...T, headSha: "b".repeat(40) }, cwd: null, base: null, prId: null, trigger: "evidence", createdAt: 2 });
    expect(t.repo.get(queued)!.status).toBe("queued");
    expect(await t.gate.prOpen({ ...t.target, ticketKey: "T-1" }, null, "boss")).toMatchObject({ deny: expect.stringContaining("#1") });
  });

  it("under shouldBlocks a session that can't answer the pre-review is still held but told who can; a ticketless one it can't answer only warns (BTL-296 follow-up)", async () => {
    const t = setup({ blocks: true });
    const id = t.add("done", { violations: [v("should", 1)], ...delivered });
    // other 没有 ticket、不在 s 的链上：答不了，拦下时告诉它请 T-1 的 session 按编号答
    const r = await t.gate.prOpen(t.target, null, "other");
    expect(r).toMatchObject({ deny: expect.stringContaining(`请 T-1 的 session 用 pre_review_respond（id 填 ${id}）答复`) });
    // peer 在 T-1 上：答得了，拿到的是逐条列出的那段
    expect(await t.gate.prOpen(t.target, null, "peer")).toMatchObject({ deny: expect.stringContaining("S1 a.ts:1: w1") });
    // 没有 ticket 的预审（交证据的是 boss）：别人答不了，只提醒
    const n = setup({ blocks: true });
    const nid = n.repo.insert({ ticketKey: null, sessionId: "boss", target: T, cwd: null, base: null, prId: null, trigger: "evidence", createdAt: 1 });
    n.repo.update(nid, { status: "done", violations: [v("should", 1)], deliveredAt: 9_500, finishedAt: 9_000, verdict: "clean" });
    expect(await n.gate.prOpen({ ...n.target, ticketKey: null }, null, "other")).toMatchObject({ note: expect.stringContaining("1 条建议项") });
    expect(await n.gate.prOpen({ ...n.target, ticketKey: null }, null, "boss")).toHaveProperty("deny");
  });

  it("a pending pre-review names the result to fetch by number; the --draft hint is left out when should items would block the draft too (BTL-296 follow-up)", async () => {
    const t = setup();
    const id = t.add("done", { violations: [v("must", 1)] });
    expect(await t.gate.review(t.target, "ready", "s")).toMatchObject({ deny: expect.stringContaining(`pre_review_result（id 填 ${id}）`) });
    const b = setup({ blocks: true });
    b.add("done", { violations: [v("should", 1)], ...delivered });
    b.commit("b".repeat(40));
    b.repo.insert({ ticketKey: "T-1", sessionId: "s", target: { ...T, headSha: "b".repeat(40) }, cwd: null, base: null, prId: null, trigger: "evidence", createdAt: 2 });
    const r = await b.gate.prOpen(b.target, "ready", "s");
    expect(r).toMatchObject({ deny: expect.stringContaining("pre_review_respond（id 填 1）") });
    expect((r as { deny: string }).deny).not.toContain("--draft");
    // 不真拦（shouldBlocks 关着）：照样提 draft
    const c = setup();
    c.add("queued");
    expect(await c.gate.prOpen(c.target, "ready", "s")).toMatchObject({ deny: expect.stringContaining("--draft") });
  });

  it("the fallback to the branch's last finished pre-review stays within the ticket: an old ticket that used the same branch name doesn't hold the PR (BTL-296 follow-up)", async () => {
    const t = setup({ blocks: true });
    const old = t.repo.insert({ ticketKey: "OLD-1", sessionId: "s", target: T, cwd: null, base: null, prId: null, trigger: "evidence", createdAt: 1 });
    t.repo.update(old, { status: "done", violations: [v("should", 1)], deliveredAt: 9_500, finishedAt: 9_000, verdict: "clean" });
    t.commit("b".repeat(40));
    expect(await t.gate.prOpen(t.target, null, "s")).toBeNull();
    expect(await t.gate.prOpen({ ...t.target, ticketKey: "OLD-1" }, null, "s")).toHaveProperty("deny");
  });

  it("Shipherd's own path doesn't wait for a result its session can't get now (closed or hibernating); a session still does (BTL-296 follow-up)", async () => {
    const away = setup({ reachable: false });
    away.add("done", { violations: [v("must", 1)] });
    expect(await away.gate.review(away.target, "review", "shipherd")).toMatchObject({ note: expect.stringContaining("休眠") });
    expect(await away.gate.prOpen(away.target, "ready", "shipherd")).not.toHaveProperty("deny");
    expect(await away.gate.review(away.target, "ready", "s")).toHaveProperty("deny");
    const here = setup({ reachable: true });
    here.add("done", { violations: [v("must", 1)] });
    expect(await here.gate.review(here.target, "review", "shipherd")).toHaveProperty("deny");
  });

  it("a session opening a non-draft PR while the pre-review is pending is told it can open a draft first; Shipherd's stack isn't (BTL-296 follow-up)", async () => {
    const t = setup();
    t.add("queued");
    const r = await t.gate.prOpen(t.target, "ready", "s");
    expect(r).toMatchObject({ deny: expect.stringContaining("先别开 PR：这个提交") });
    expect((r as { deny: string }).deny).toContain("gh pr create --draft");
    expect(await t.gate.prOpen(t.target, "review", "s")).toMatchObject({ deny: expect.not.stringContaining("--draft") });
    expect(await t.gate.prOpen(t.target, "ready", "shipherd")).toMatchObject({ deny: expect.not.stringContaining("--draft") });
  });

  it("shouldBlocks holding Shipherd's stack tells the responsible session (held); a session's own deny doesn't (BTL-296 follow-up)", async () => {
    const t = setup({ blocks: true });
    const id = t.add("done", { violations: [v("should", 1)], ...delivered });
    await t.gate.prOpen(t.target, "ready", "s");
    expect(t.held).toEqual([]);
    await t.gate.prOpen(t.target, "ready", "shipherd");
    expect(t.held).toEqual([{ id, text: expect.stringMatching(/栈里的 feat[\s\S]*S1 a\.ts:1/) }]);
  });

  it("inUse: only when pre-review is on somewhere and has ever run (BTL-296 follow-up)", () => {
    expect(setup().gate.inUse()).toBe(false);
    const t = setup();
    t.add("done");
    expect(t.gate.inUse()).toBe(true);
    const off = setup({ anyEnabled: false });
    off.add("done");
    expect(off.gate.inUse()).toBe(false);
  });

  it("the shown mark survives a new gate (restart)", async () => {
    const t = setup();
    const id = t.add("done", { violations: [v("should", 1)], ...delivered });
    t.gate.shown(id);
    expect(t.repo.shouldGateShown(id)).toBe(10_000);
    const again = new PreReviewGate({ ...(t.gate as unknown as { d: ConstructorParameters<typeof PreReviewGate>[0] }).d });
    expect(await again.prOpen(t.target, null, "s")).toBeNull();
  });
});
