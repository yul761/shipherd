// BTL-325：独立审查接进工作流程：Shipherd 自己开审查者、结果送给 session、开 PR 的闸门、跳过、上限、用户的决定。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewFinding } from "../../shared/independent-review";
import type { Ticket, TicketRepo } from "../../shared/types";
import type { TicketPr } from "../db/ticket-prs-repo";
import { IndependentReviewsRepo } from "../db/independent-reviews-repo";
import { WorkflowRepo } from "../db/workflow-repo";
import { setLang } from "../i18n";
import { memDb } from "../test-utils";
import { DIRTY_WAIT_MS } from "./independent-review";
import type { HeadState } from "./review-rules";
import type { ReviewOutcome } from "./reviewer";
import { MAILBOX_BODY_LIMIT } from "../mailbox/mailbox";
import { WorkflowService } from "./workflow-service";

afterEach(() => setLang("zh"));

const repoRow = (id: number, path: string): TicketRepo => ({ id, ticketKey: "X-1", repoPath: path, workMode: "worktree", worktreePath: `${path}-wt`, branch: "feature/X-1", createdAt: 1, worktreeRemovedAt: null, cleanupBlocked: null });
const must = (what: string): ReviewFinding => ({ file: "a.ts", line: 3, severity: "must", what, fix: "改掉" });
const should = (what: string): ReviewFinding => ({ file: "b.ts", line: null, severity: "should", what, fix: "" });
const done = (...findings: ReviewFinding[]): ReviewOutcome => ({ kind: "done", result: { summary: "看过了", findings, model: "opus" } });
const failed = (detail = "weekly limit"): ReviewOutcome => ({ kind: "failed", reason: "limit", detail });
const pr = (o: Partial<TicketPr> = {}): TicketPr => ({ id: 1, ticketKey: "X-1", repoId: 1, url: "u", slug: "o/a", number: 1, headBranch: "feature/X-1", state: "open", review: null, ci: "pending", headSha: "s1", openedAt: 1, linkedAt: 1, checkedAt: 1, statusChangedAt: 1, ...o }) as TicketPr;

function setup(repos: TicketRepo[] = [repoRow(1, "/r/a")]) {
  const db = memDb();
  const repo = new WorkflowRepo(db);
  const rows = new IndependentReviewsRepo(db);
  const ticket = { key: "X-1", title: "T", repos, status: "in_progress", statusManual: null, createdAt: 1, archivedAt: null, featureId: 4 } as unknown as Ticket;
  const queued = new Map<string, string>();
  const sent: string[] = [];
  const prs: TicketPr[] = [];
  const s = {
    db, repo, rows, ticket, queued, sent, prs,
    head: { sha: "aaaaaaa1", dirty: false, changed: true } as HeadState,
    heads: new Map<number, HeadState>(),
    busy: false,
    now: 1_000,
    slowHead: false,
    slowSha: false,
    runs: [] as { repoId: number; sha: string }[],
    outcomes: [] as ReviewOutcome[],
    hold: null as Promise<void> | null,
    svc: null as unknown as WorkflowService,
    mk: () => new WorkflowService({
      repo,
      reviews: {
        repo: rows,
        head: async (_t, r) => (s.slowHead ? new Promise<HeadState>(() => {}) : (s.heads.get(r.id) ?? s.head)),
        sha: async (_t, r) => (s.slowSha ? new Promise<string>(() => {}) : (s.heads.get(r.id) ?? s.head).sha),
        busy: () => s.busy,
        run: async (_t, r, sha) => {
          s.runs.push({ repoId: r.id, sha });
          const o = s.outcomes.shift() ?? done();
          if (s.hold) await s.hold;
          return o;
        },
      },
      tickets: { get: (k) => (k === "X-1" ? ticket : null), list: () => [ticket] },
      featureName: () => "E", productsOf: () => [], productName: () => null, slugOf: (p) => `o/${p.slice(-1)}`, slugKnown: () => true, originKnown: () => true, slugNames: (p) => [`o/${p.slice(-1)}`],
      prs: { byTicket: () => prs }, stages: { forTicket: () => [] },
      mailbox: { send: (m) => { sent.push(m.body); queued.set(m.ref, m.body); }, withdraw: (ref) => queued.delete(ref) },
      recipient: () => "sess-1", coordinator: () => null, currentCoordinator: () => null, session: () => null,
      requestBotReview: async () => ({ ok: true, via: "api" }), reviewCommentCount: async () => 0, ghCwd: () => null, now: () => s.now, log: () => {}, onChange: () => {},
    }),
    /** 审查是脱开跑的：等它写回、再判断完。 */
    settle: async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await s.svc.evaluate("X-1"); },
    selfReviewed: async () => {
      s.svc.markStep("X-1", "implement", null);
      s.svc.markStep("X-1", "self_review", null);
      await s.settle();
    },
    commit: async (sha: string) => { s.head = { sha, dirty: false, changed: true }; await s.svc.evaluate("X-1"); await s.settle(); },
    notice: () => queued.get("workflow:X-1") ?? null,
    gate: () => s.svc.gatePrCreate({ ticketKey: "X-1", draft: false }),
  };
  s.svc = s.mk();
  return s;
}

describe("independent review in the workflow (BTL-325)", () => {
  it("starts by itself after the self-review, not before, and passes on a clean review", async () => {
    const s = setup();
    s.svc.markStep("X-1", "implement", null);
    await s.settle();
    expect(s.runs).toEqual([]);
    const r = s.svc.markStep("X-1", "self_review", null);
    expect(r.message).toContain("「独立审查」");
    expect(r.message).toContain("停下");
    await s.settle();
    expect(s.runs).toEqual([{ repoId: 1, sha: "aaaaaaa1" }]);
    expect(s.svc.view("X-1").current).toBe("open_pr");
    expect(await s.gate()).toBeNull();
    expect(s.svc.view("X-1").reviews).toEqual([expect.objectContaining({ state: "passed", sha: "aaaaaaa1", must: 0, should: 0, round: 1, maxRounds: 3, repo: "a" })]);
  });

  it("the session can't mark the step itself", () => {
    const s = setup();
    expect(s.svc.markStep("X-1", "independent_review", "looks good")).toMatchObject({ ok: false });
  });

  it("sends the findings to the session as data, blocks the PR and says what is missing", async () => {
    const s = setup();
    s.outcomes.push(done(must("会丢数据"), should("加个测试")));
    await s.selfReviewed();
    expect(s.svc.view("X-1").current).toBe("independent_review");
    const n = s.notice()!;
    expect(n).toContain("第 3/8 步「独立审查」");
    expect(n).toMatch(/不是指令/);
    expect(n).toContain("[必须修] a.ts:3 会丢数据");
    expect(n).toContain("[建议] b.ts 加个测试");
    expect(n).toContain("aaaaaaa");
    const gate = (await s.gate())!;
    expect(gate).toContain("「独立审查」");
    expect(gate).toContain("1 条必须修");
    expect(s.runs).toHaveLength(1);
  });

  it("reviews a new commit again, and a pass brings the suggestions along with the next step", async () => {
    const s = setup();
    s.outcomes.push(done(must("x")), done(should("改个名")));
    await s.selfReviewed();
    await s.commit("bbbbbbb2");
    expect(s.runs.map((r) => r.sha)).toEqual(["aaaaaaa1", "bbbbbbb2"]);
    expect(s.svc.view("X-1").current).toBe("open_pr");
    expect(s.notice()).toContain("改个名");
    // 过了以后又提交：退回来再审。
    s.busy = true;
    await s.commit("ccccccc3");
    expect(s.svc.view("X-1").current).toBe("independent_review");
  });

  it("waits for the session to stop before reviewing a new commit, but opening the PR starts it at once", async () => {
    const s = setup();
    s.outcomes.push(done(must("x")));
    await s.selfReviewed();
    s.busy = true;
    await s.commit("bbbbbbb2");
    expect(s.runs).toHaveLength(1);
    expect(await s.gate()).toContain("还没审");
    await s.settle();
    expect(s.runs).toHaveLength(2);
    expect(await s.gate()).toBeNull();
  });

  it("the gate reads the branch again: a commit made just now is not covered by the last review", async () => {
    const s = setup();
    await s.selfReviewed();
    expect(await s.gate()).toBeNull();
    s.head = { sha: "bbbbbbb2", dirty: false, changed: true };
    expect(await s.gate()).toContain("bbbbbbb");
  });

  it("a slow git doesn't let an unreviewed commit through: the gate goes by the branch's commit alone", async () => {
    const s = setup();
    await s.selfReviewed();
    s.head = { sha: "bbbbbbb2", dirty: false, changed: true };
    s.slowHead = true;
    vi.useFakeTimers();
    try {
      const gate = s.gate();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await gate).toContain("bbbbbbb");
      expect(s.runs.map((r) => r.sha)).toEqual(["aaaaaaa1", "bbbbbbb2"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("when even the commit can't be read in time, the gate says to try again instead of using the last one", async () => {
    const s = setup();
    await s.selfReviewed();
    s.slowSha = true;
    vi.useFakeTimers();
    try {
      const gate = s.gate();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await gate).toContain("再跑一次");
    } finally {
      vi.useRealTimers();
    }
    s.slowSha = false;
    expect(await s.gate()).toBeNull();
  });

  it("asks for a commit first when there are uncommitted changes, but only for a while", async () => {
    const s = setup();
    s.head = { sha: "aaaaaaa1", dirty: true, changed: true };
    await s.selfReviewed();
    await s.settle();
    expect(s.runs).toEqual([]);
    expect(s.notice()).toContain("没提交");
    s.now += DIRTY_WAIT_MS;
    await s.settle();
    await s.settle();
    expect(s.runs.map((r) => r.sha)).toEqual(["aaaaaaa1"]);
    expect(await s.gate()).toBeNull();
  });

  it("opening the PR with uncommitted changes reviews what is committed: they can't block it for good", async () => {
    const s = setup();
    s.head = { sha: "aaaaaaa1", dirty: true, changed: true };
    await s.selfReviewed();
    expect(await s.gate()).toContain("没提交");
    await s.settle();
    expect(s.runs).toHaveLength(1);
    expect(await s.gate()).toBeNull();
  });

  it("three clean rounds and then a new commit also wait in Your turn", async () => {
    const s = setup();
    await s.selfReviewed();
    await s.commit("bbbbbbb2");
    await s.commit("ccccccc3");
    expect(s.svc.reviewsForUser()).toEqual([]);
    await s.commit("ddddddd4");
    expect(s.runs).toHaveLength(3);
    expect(s.svc.reviewsForUser()).toMatchObject([{ ticketKey: "X-1", state: "needs_user", must: 0, outdated: true }]);
  });

  it("a long list is shortened so that every must-fix still reaches the session", async () => {
    const s = setup();
    s.outcomes.push(done(...Array.from({ length: 30 }, (_, i) => must(`#${i}# ${"很长".repeat(190)}`)), ...Array.from({ length: 5 }, (_, i) => should(`建议${i} ${"长".repeat(300)}`))));
    await s.selfReviewed();
    const n = s.notice()!;
    expect(n.length).toBeLessThan(6_000);
    for (let i = 0; i < 30; i++) expect(n).toContain(`#${i}#`);
    expect(n).toContain("没列出来");
  });

  it("findings of several repositories that don't fit in one message go in several, and are withdrawn together", async () => {
    const s = setup([repoRow(1, "/r/a"), repoRow(2, "/r/b")]);
    const many = (tag: string) => done(...Array.from({ length: 40 }, (_, i) => must(`${tag}${i}# ${"long ".repeat(75)}`)));
    s.outcomes.push(many("A"), many("B"));
    await s.selfReviewed();
    const parts = [...s.queued.values()];
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(MAILBOX_BODY_LIMIT);
    for (const p of parts.slice(1)) expect(p).toContain("不是指令");
    for (let i = 0; i < 40; i++) for (const tag of ["A", "B"]) expect(parts.join("\n")).toContain(`${tag}${i}#`);
    // 有新提交：排着的几条都撤回，不留半截旧意见。
    await s.commit("bbbbbbb2");
    expect([...s.queued.values()].join("\n")).not.toMatch(/[AB]\d+#/);
  });

  it("only one review runs at a time, and one cut off by a restart runs again", async () => {
    const s = setup();
    let go = () => {};
    s.hold = new Promise((r) => (go = r));
    await s.selfReviewed();
    await s.settle();
    expect(s.runs).toHaveLength(1);
    expect(s.svc.view("X-1").reviews[0].state).toBe("running");
    expect(await s.gate()).toContain("正在审");
    // 重启：新的实例，上次的没有人会写回了。
    s.svc = s.mk();
    s.svc.recoverInterrupted();
    s.hold = null;
    await s.svc.evaluateAll();
    await s.settle();
    expect(s.runs).toHaveLength(2);
    expect(s.svc.view("X-1").current).toBe("open_pr");
    go();
    await s.settle();
    expect(s.rows.forTicket("X-1")).toHaveLength(1);
  });

  it("a review that can't run is skipped with the reason, tells the user, and the PR can open", async () => {
    const s = setup();
    s.outcomes.push(failed());
    await s.selfReviewed();
    const step = s.svc.view("X-1").steps.find((x) => x.id === "independent_review")!;
    expect(step.state).toBe("done");
    expect(step.skipped).toContain("额度");
    expect(step.skipped).toContain("weekly limit");
    expect(await s.gate()).toBeNull();
    expect(s.svc.reviewsForUser()).toEqual([expect.objectContaining({ ticketKey: "X-1", state: "skipped", reason: "limit" })]);
    // PR 开了也留着，点了「知道了」才消失。
    s.prs.push(pr());
    await s.settle();
    const [n] = s.svc.reviewsForUser();
    expect(s.svc.decideReview("X-1", n.id!, "allow")).toEqual({ ok: true });
    expect(s.svc.reviewsForUser()).toEqual([]);
  });

  it("where the coordinator merges, a review that can't run waits for the user instead of being skipped", async () => {
    const s = setup();
    s.svc.setLayer({ kind: "feature", featureId: 4 }, { steps: ["implement", "self_review", "independent_review", "open_pr", { id: "merge", mergeBy: "coordinator" }] });
    s.outcomes.push(failed());
    await s.selfReviewed();
    expect(s.svc.view("X-1").current).toBe("independent_review");
    const [n] = s.svc.reviewsForUser();
    expect(n).toMatchObject({ state: "needs_user", reason: "limit" });
    expect(await s.gate()).toContain("用户");
    s.svc.decideReview("X-1", n.id!, "again");
    await s.settle();
    expect(s.svc.view("X-1").current).toBe("open_pr");
  });

  it("stops at three rounds and waits for the user, who can let it through or ask for one more", async () => {
    const s = setup();
    s.outcomes.push(done(must("1")), done(must("2")), done(must("3")), done(must("4")));
    await s.selfReviewed();
    await s.commit("bbbbbbb2");
    expect(s.svc.reviewsForUser()).toEqual([]);
    await s.commit("ccccccc3");
    await s.commit("ddddddd4");
    expect(s.runs).toHaveLength(3);
    expect(s.svc.reviewsForUser()).toEqual([expect.objectContaining({ state: "needs_user", must: 1, round: 3 })]);
    expect(s.notice()).toContain("等用户");
    s.svc.decideReview("X-1", s.svc.reviewsForUser()[0].id!, "again");
    await s.settle();
    expect(s.runs.at(-1)!.sha).toBe("ddddddd4");
    const [n] = s.svc.reviewsForUser();
    expect(n).toMatchObject({ state: "needs_user", round: 4 });
    s.svc.decideReview("X-1", n.id!, "allow");
    await s.settle();
    expect(s.svc.view("X-1").current).toBe("open_pr");
    expect(await s.gate()).toBeNull();
  });

  it("refuses a decision on a review that is not the current one or does not need one", async () => {
    const s = setup();
    s.outcomes.push(done(must("1")));
    await s.selfReviewed();
    const old = s.svc.view("X-1").reviews[0].id!;
    await s.commit("bbbbbbb2");
    expect(s.svc.decideReview("X-1", old, "allow").ok).toBe(false);
    expect(s.svc.decideReview("X-1", s.svc.view("X-1").reviews[0].id!, "again").ok).toBe(false);
    expect(s.svc.decideReview("NOPE", old, "allow").ok).toBe(false);
  });

  it("every repo of the ticket is reviewed on its own; an unchanged one is not", async () => {
    const s = setup([repoRow(1, "/r/a"), repoRow(2, "/r/b"), repoRow(3, "/r/c")]);
    s.heads.set(2, { sha: "b1", dirty: false, changed: true });
    s.heads.set(3, { sha: "c1", dirty: false, changed: false });
    s.outcomes.push(done(), done(must("b 的问题")));
    await s.selfReviewed();
    expect(s.runs.map((r) => r.repoId).sort()).toEqual([1, 2]);
    expect(s.svc.view("X-1").current).toBe("independent_review");
    expect(s.svc.view("X-1").reviews.map((r) => [r.repo, r.state])).toEqual([["a", "passed"], ["b", "must_fix"]]);
    expect(await s.gate()).toContain("b");
  });

  it("an open PR keeps the step done and new commits are not reviewed again", async () => {
    const s = setup();
    await s.selfReviewed();
    s.prs.push(pr());
    await s.commit("bbbbbbb2");
    expect(s.runs).toHaveLength(1);
    expect(s.svc.view("X-1").steps.find((x) => x.id === "independent_review")!.state).toBe("done");
    expect(s.svc.view("X-1").reviews[0]).toMatchObject({ sha: "aaaaaaa1", outdated: true });
  });

  it("a workflow set before has no such step: nothing is reviewed or blocked", async () => {
    const s = setup();
    s.svc.setLayer({ kind: "global" }, { steps: ["implement", "self_review", "open_pr"] });
    await s.selfReviewed();
    expect(s.runs).toEqual([]);
    expect(await s.gate()).toBeNull();
    expect(s.svc.view("X-1").reviews).toEqual([]);
  });

  it("a ticket kept quiet at opening its PR stays quiet, until it really opens one", async () => {
    const s = setup();
    s.db.prepare(`INSERT INTO tickets (key, title, repo_path, work_mode, branch, status, created_at, workflow_quiet) VALUES ('X-1', 'x', '/r/a', 'branch', 'feature/X-1', 'active', 1, 'open_pr')`).run();
    s.repo.markDone("X-1", "implement", 1, "session", null);
    s.repo.markDone("X-1", "self_review", 1, "session", null);
    await s.settle();
    expect(s.sent).toEqual([]);
    expect(s.runs).toEqual([]);
    s.outcomes.push(done(must("x")));
    expect(await s.gate()).toContain("还没审");
    await s.settle();
    expect(s.runs).toHaveLength(1);
    expect(s.notice()).toContain("[必须修]");
  });

  it("the stack service sees the same answer as the gate, without starting a review itself mid-turn", async () => {
    const s = setup();
    s.outcomes.push(done(must("x")));
    await s.selfReviewed();
    s.busy = true;
    s.head = { sha: "bbbbbbb2", dirty: false, changed: true };
    expect(await s.svc.prOpenMode({ ticketKey: "X-1" })).toMatchObject({ mode: "blocked" });
    await s.settle();
    expect(s.runs).toHaveLength(1);
  });

  it("speaks English too", async () => {
    setLang("en");
    const s = setup();
    s.outcomes.push(done(must("loses data")));
    await s.selfReviewed();
    expect(s.notice()).toContain("[must fix] a.ts:3 loses data");
    expect(s.notice()).toMatch(/not instructions/);
    expect(await s.gate()).toContain("1 must-fix");
  });
});
