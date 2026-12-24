import type { DodView } from "../../shared/dod";
import { afterEach, describe, expect, it } from "vitest";
import type { Session, Ticket, TicketRepo } from "../../shared/types";
import { presetWorkflow, type Workflow } from "../../shared/workflow";
import type { StageEvent } from "../db/pr-stage-repo";
import type { TicketPr } from "../db/ticket-prs-repo";
import { WorkflowRepo } from "../db/workflow-repo";
import { setLang } from "../i18n";
import { memDb } from "../test-utils";
import { IndependentReviewsRepo } from "../db/independent-reviews-repo";
import type { BotReviewResult } from "./bot-review";
import type { HeadState } from "./review-rules";
import type { ReviewOutcome } from "./reviewer";
import { BOT_REVIEW_WAIT_MS, NO_CI_GRACE_MS, splitBotRounds, WorkflowService } from "./workflow-service";

afterEach(() => setLang("zh"));

const repoRow = (id: number, key: string, path: string, branch: string): TicketRepo => ({
  id, ticketKey: key, repoPath: path, workMode: "worktree", worktreePath: `${path}-wt`, branch, createdAt: 1, worktreeRemovedAt: null, cleanupBlocked: null,
});

const ticket = (key: string, repos: TicketRepo[], featureId: number | null = 4): Ticket => ({
  key, title: null, repos, status: "in_progress" as Ticket["status"], statusManual: null, createdAt: 1, archivedAt: null, featureId,
});

const pr = (o: Partial<TicketPr> & { id: number; ticketKey: string; repoId: number | null }): TicketPr =>
  ({
    url: `https://github.com/o/a/pull/${o.id}`, slug: "o/a", number: o.id, headBranch: "feature/X-1", state: "open", review: null, ci: "pending", readError: false,
    headSha: "s1", failed: [], openedAt: 1, mergedAt: null, closedAt: null, source: "branch", linkedAt: 1, checkedAt: 1, ...o,
  }) as TicketPr;

const session = (o: Partial<Session> & { id: string }): Session => ({ ticketKey: null, coordinator: false, featureId: null, fixesSession: null, shipherd: false, repoId: null, gitBranch: null, ...o }) as Session;

function setup(o: { tickets?: Ticket[] } = {}) {
  const dod: { missing: DodView | null } = { missing: null };
  const db = memDb();
  const repo = new WorkflowRepo(db);
  let now = 1_000_000;
  const tickets = o.tickets ?? [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1")])];
  const prs: TicketPr[] = [];
  const events: StageEvent[] = [];
  const sent: { to: string; body: string; ref: string }[] = [];
  const queued = new Map<string, { to: string; body: string }>();
  const sessions = new Map<string, Session>();
  const bot: { calls: number; result: BotReviewResult; gate?: Promise<void> } = { calls: 0, result: { ok: true, via: "api" } };
  const counts: { calls: string[][]; result: number | null } = { calls: [], result: 0 };
  let recipient: string | null = "sess-1";
  let coord: string | null = "coord-4";
  let current: string | null = "coord-4";
  const changes = { n: 0 };
  const lookups: string[] = [];
  const unread = new Set<string>();
  const otherNames: string[] = [];
  /** 有一个 remote 没查出来，但另一个查到了名字的仓库。 */
  const partial = new Set<string>();
  const reviewsRepo = new IndependentReviewsRepo(db);
  /** 独立审查的假审查者（BTL-325）：默认这个 ticket 没有改动，不用审。auto 关着时由测试调 finish。 */
  const review = {
    head: { sha: "h1", dirty: false, changed: false } as HeadState,
    heads: new Map<number, HeadState>(),
    busy: false,
    calls: [] as { key: string; repoId: number; sha: string }[],
    outcome: { kind: "done", result: { summary: "ok", findings: [], model: "opus" } } as ReviewOutcome,
    gate: null as Promise<void> | null,
  };
  const mk = () =>
    new WorkflowService({
      repo,
      reviews: {
        repo: reviewsRepo,
        head: async (_t, r) => review.heads.get(r.id) ?? review.head,
        sha: async (_t, r) => (review.heads.get(r.id) ?? review.head).sha,
        busy: () => review.busy,
        run: async (tk, r, sha) => {
          review.calls.push({ key: tk.key, repoId: r.id, sha });
          if (review.gate) await review.gate;
          return review.outcome;
        },
      },
      tickets: { get: (k) => tickets.find((t) => t.key === k) ?? null, list: () => tickets },
      featureName: (id) => (id === 4 ? "4.3.0" : null),
      productsOf: (slug) => (slug === "o/a" ? [{ id: 9, name: "Shipherd" }] : []),
      productName: (id) => (id === 9 ? "Shipherd" : null),
      slugOf: (p) => (lookups.push(p), unread.has(p) || partial.has(p) ? null : p === "/r/a" ? "o/a" : p === "/r/b" ? "o/b" : null),
      slugKnown: (p) => !unread.has(p) && !partial.has(p),
      originKnown: (p) => !unread.has(p) && !partial.has(p),
      slugNames: (p) => (unread.has(p) ? [] : partial.has(p) ? ["up/a"] : p === "/r/a" ? ["o/a", ...otherNames] : p === "/r/b" ? ["o/b"] : []),
      prs: { byTicket: (k) => prs.filter((p) => p.ticketKey === k) },
      stages: { forTicket: (k) => events.filter((e) => e.ticketKey === k) },
      mailbox: {
        send: (m) => {
          sent.push({ to: m.to, body: m.body, ref: m.ref });
          queued.set(m.ref, { to: m.to, body: m.body });
        },
        withdraw: (ref) => queued.delete(ref),
      },
      recipient: () => recipient,
      coordinator: (f) => (f === 4 ? coord : null),
      currentCoordinator: (f) => (f === 4 ? current : null),
      session: (id) => sessions.get(id) ?? null,
      requestBotReview: async () => {
        bot.calls++;
        if (bot.gate) await bot.gate;
        return bot.result;
      },
      reviewCommentCount: async (_pr, _cwd, ids) => {
        counts.calls.push(ids);
        return counts.result;
      },
      ghCwd: () => "/r/a-wt",
      now: () => now,
      log: () => {},
      onChange: () => void changes.n++,
      missingEvidence: () => dod.missing,
    });
  return {
    lookups, changes, dod, db, repo, review, reviewsRepo, tickets, prs, events, sent, queued, sessions, bot, counts, mk,
    svc: mk(),
    tick: (ms: number) => (now += ms),
    now: () => now,
    setRecipient: (r: string | null) => (recipient = r),
    setCoordinator: (c: string | null) => (coord = c),
    setCurrent: (c: string | null) => (current = c),
    /** 这个仓库的 git remote 这次读不出来（超时、盘没挂上）。 */
    unread,
    /** /r/a 的别的名字（改名前后、upstream）。 */
    otherNames,
    partial,
  };
}

const ev = (o: Partial<StageEvent> & { kind: StageEvent["kind"]; at: number; data: Record<string, unknown> }): StageEvent => ({
  id: Math.random(), ticketKey: "X-1", repoId: 1, prId: 1, branch: "feature/X-1", featureId: null, sessionId: null, ...o,
});

describe("WorkflowService: layers", () => {
  it("with nothing set anywhere, the default workflow applies: up to a ready PR that waits for the user (BTL-320)", async () => {
    const t = setup();
    expect(t.svc.effective("X-1")).toMatchObject({ scope: { kind: "default" }, label: "" });
    const v = t.svc.view("X-1");
    expect(v.steps.map((x) => x.id)).toEqual(["implement", "self_review", "independent_review", "open_pr", "ci_green", "bot_review", "address_comments", "human_review"]);
    expect(v.source).toEqual({ scope: { kind: "default" }, label: "" });
    expect(v.current).toBe("implement");
    await t.svc.evaluate("X-1");
    expect(t.queued.get("workflow:X-1")?.body).toContain("第 1/8 步「写代码」");
    expect(t.svc.guideLines("X-1")[0]).toContain("默认流程");
    const guide = t.svc.guideLines("X-1").join("\n");
    expect(guide).toContain("等用户或总控来合");
    expect(guide).not.toContain("总控都别合");
    // 开 PR 前要自审过
    expect(t.svc.prCreate({ ticketKey: "X-1", draft: false })).toContain("「自我 review」");
  });

  it("a layer that can't be read is skipped, so the default applies", () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["implement", "open_pr"] });
    t.db.prepare(`UPDATE workflow_layers SET workflow = 'not json'`).run();
    expect(t.svc.effective("X-1")?.scope).toEqual({ kind: "default" });
  });

  it("the deepest layer wins: global → product → repo → epic → ticket", () => {
    const t = setup();
    const at = (w: Workflow) => ({ steps: w.steps, notes: "" });
    t.svc.setLayer({ kind: "global" }, at(presetWorkflow("strict")));
    expect(t.svc.effective("X-1")?.scope).toEqual({ kind: "global" });
    t.svc.setLayer({ kind: "product", productId: 9 }, presetWorkflow("fast"));
    expect(t.svc.effective("X-1")).toMatchObject({ scope: { kind: "product", productId: 9 }, label: "Shipherd" });
    t.svc.setLayer({ kind: "repo", slug: "O/A" }, presetWorkflow("strict"));
    expect(t.svc.effective("X-1")?.scope).toEqual({ kind: "repo", slug: "o/a" });
    t.svc.setLayer({ kind: "feature", featureId: 4 }, presetWorkflow("fast"));
    expect(t.svc.effective("X-1")).toMatchObject({ scope: { kind: "feature", featureId: 4 }, label: "4.3.0" });
    t.svc.setLayer({ kind: "ticket", ticketKey: "X-1" }, { steps: ["implement", "open_pr"] });
    expect(t.svc.effective("X-1")?.workflow.steps.map((s) => s.id)).toEqual(["implement", "open_pr"]);
    expect(t.svc.chain("X-1").map((l) => l.scope.kind)).toEqual(["global", "product", "repo", "feature", "ticket"]);
    t.svc.setLayer({ kind: "ticket", ticketKey: "X-1" }, null);
    expect(t.svc.effective("X-1")?.scope.kind).toBe("feature");
  });

  it("a repo layer applies only to tickets in that repo", () => {
    const t = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1")]), ticket("Y-1", [repoRow(2, "Y-1", "/r/b", "feature/X-1")])] });
    t.svc.setLayer({ kind: "repo", slug: "o/b" }, presetWorkflow("fast"));
    expect(t.svc.effective("X-1")?.scope).toEqual({ kind: "default" });
    expect(t.svc.effective("Y-1")?.scope).toEqual({ kind: "repo", slug: "o/b" });
  });

  it("rejects a bad workflow with a readable reason", () => {
    const t = setup();
    expect(t.svc.setLayer({ kind: "global" }, { steps: ["ci_green"] })).toMatchObject({ ok: false, message: "「CI 通过」要排在「开 PR」后面（流程里也要有开 PR 这一步）" });
    setLang("en");
    expect(t.svc.setLayer({ kind: "global" }, { steps: ["deploy"] })).toMatchObject({ ok: false, message: expect.stringMatching(/^Unknown step: deploy/) });
  });
});

describe("WorkflowService: progress and notices", () => {
  it("records steps from the facts and tells the session the next step once, even after a restart", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "feature", featureId: 4 }, presetWorkflow("fast"));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("implement");
    expect(t.sent.map((s) => s.ref)).toEqual(["workflow:X-1"]);
    expect(t.sent[0].body).toContain("第 1/4 步「写代码」");
    // 同样的状态再判断：不重送；重启（新实例、同一个库）也不重送
    await t.svc.evaluate("X-1");
    await t.mk().evaluateAll();
    expect(t.sent).toHaveLength(1);

    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    const v = t.svc.view("X-1");
    expect(v.steps.map((s) => s.state)).toEqual(["done", "done", "current", "todo"]);
    expect(t.sent.at(-1)!.body).toContain("CI 通过");
  });

  it("withdraws the queued notice when the step moves on, even if no session can take the new one", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "feature", featureId: 4 }, presetWorkflow("fast"));
    await t.svc.evaluate("X-1");
    expect(t.queued.has("workflow:X-1")).toBe(true);
    t.setRecipient(null);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    expect(t.queued.has("workflow:X-1")).toBe(false);
    // session 回来以后补送
    t.setRecipient("sess-1");
    await t.svc.evaluate("X-1");
    expect(t.queued.get("workflow:X-1")?.body).toContain("CI 通过");
  });

  it("a PR in another repo on the same branch name is not this ticket's", async () => {
    const t = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1")]), ticket("Y-1", [repoRow(2, "Y-1", "/r/b", "feature/X-1")])] });
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    // Y-1 的仓库里同名分支开了 PR：挂在 X-1 名下的那条 repoId 是 null（slug 对不上），不算
    t.prs.push(pr({ id: 5, ticketKey: "X-1", repoId: null, slug: "o/b", ci: "passing" }));
    t.prs.push(pr({ id: 6, ticketKey: "Y-1", repoId: 2, slug: "o/b", ci: "passing" }));
    await t.svc.evaluate("X-1");
    await t.svc.evaluate("Y-1");
    expect(t.svc.view("X-1").current).toBe("implement");
    expect(t.svc.view("Y-1").current).toBe("merge");
  });

  it("ci none counts only after the grace period", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "none", openedAt: t.now() }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("ci_green");
    t.tick(NO_CI_GRACE_MS);
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("merge");
  });

  it("CI passing is only what it is now: a red run after a push moves the ticket back", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing" }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("merge");
    t.prs[0].ci = "failing";
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("ci_green");
    expect(t.repo.done("X-1").map((d) => d.step)).not.toContain("ci_green");
  });

  it("tells the epic coordinator when a coordinator-merged ticket reaches the merge", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing" }));
    await t.svc.evaluate("X-1");
    const c = t.sent.filter((s) => s.to === "coord-4");
    expect(c).toHaveLength(1);
    expect(c[0].body).toContain("https://github.com/o/a/pull/1");
    expect(t.queued.get("workflow:X-1")?.body).toContain("等总控来合");
    // 合并以后流程走完：两条提醒都撤掉
    t.prs[0].state = "merged";
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBeNull();
    expect(t.queued.size).toBe(0);
  });

  it("only session steps can be marked by the session", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, presetWorkflow("strict"));
    expect(t.svc.markStep("X-1", "open_pr", null)).toMatchObject({ ok: false });
    expect(t.svc.markStep("X-1", "human_review", null)).toMatchObject({ ok: false, message: expect.stringContaining("没有") });
    expect(t.svc.markStep("X-1", "implement", "done")).toMatchObject({ ok: true, message: "记下了：「写代码」做完了。下一步是「自我 review」。" });
  });

  it("a review skill completes the self-review", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, presetWorkflow("strict"));
    t.svc.markStep("X-1", "implement", null);
    t.events.push(ev({ kind: "skill", at: 5, prId: null, data: { name: "code-review", category: "review" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("open_pr");
  });
});

describe("WorkflowService: telling the coordinator a PR can merge (BTL-282)", () => {
  const MERGE = "workflow-merge:X-1";
  const toCoord = (t: ReturnType<typeof setup>) => t.sent.filter((s) => s.to === "coord-4");
  const coordFlow = () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["open_pr", "ci_green", { id: "merge", mergeBy: "coordinator" }] });
    return t;
  };

  it("CI turning green on a head wakes the epic coordinator once, also across a restart", async () => {
    const t = coordFlow();
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "abcdef1234567", ci: "pending" }));
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toEqual([]);
    t.prs[0].ci = "passing";
    await t.svc.evaluate("X-1");
    await t.svc.evaluate("X-1");
    await t.mk().evaluate("X-1");
    expect(toCoord(t)).toHaveLength(1);
    expect(toCoord(t)[0]).toMatchObject({ ref: MERGE, body: expect.stringContaining("PR #7 CI 全绿（head abcdef1）") });
  });

  it("the default workflow leaves the merge to the user, so the coordinator isn't told (BTL-320)", async () => {
    const t = setup();
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, ci: "passing", review: "approved" }));
    await t.svc.evaluate("X-1");
    // 走到最后一步「你看」，CI 绿、review 过了，总控也收不到任何东西（BTL-322：能合，但 Shipherd 不催）。
    t.svc.markStep("X-1", "implement", null);
    t.svc.markStep("X-1", "self_review", null);
    t.svc.markStep("X-1", "address_comments", null);
    await t.svc.evaluate("X-1");
    await t.mk().evaluate("X-1");
    expect(t.sent.filter((s) => s.to === "coord-4")).toEqual([]);
    expect(t.svc.view("X-1").current).not.toBe("merge");
  });

  it("a new head withdraws the undelivered one; the same head going green again after a delivered notice isn't resent", async () => {
    const t = coordFlow();
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }));
    await t.svc.evaluate("X-1");
    expect(t.queued.has(MERGE)).toBe(true);
    // 还没送到就 push 了新的 head，CI 在跑：撤回
    Object.assign(t.prs[0], { headSha: "bbbbbbb2", ci: "pending" });
    await t.svc.evaluate("X-1");
    expect(t.queued.has(MERGE)).toBe(false);
    t.prs[0].ci = "passing";
    await t.svc.evaluate("X-1");
    expect(toCoord(t).map((s) => s.body)).toEqual([expect.stringContaining("aaaaaaa"), expect.stringContaining("bbbbbbb")]);
    // 这条送到了（离开了队列），然后同一个 head 重跑 CI：红了又绿，不再送
    t.queued.delete(MERGE);
    t.prs[0].ci = "failing";
    await t.svc.evaluate("X-1");
    t.prs[0].ci = "passing";
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(2);
  });

  it("a new head withdraws the undelivered one even while the coordinator is gone; it's told on head B when it's back", async () => {
    const t = coordFlow();
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }));
    await t.svc.evaluate("X-1");
    expect(t.queued.has(MERGE)).toBe(true);
    t.setCoordinator(null);
    Object.assign(t.prs[0], { headSha: "bbbbbbb2", ci: "passing" });
    await t.svc.evaluate("X-1");
    expect(t.queued.has(MERGE)).toBe(false);
    expect(toCoord(t)).toHaveLength(1);
    t.setCoordinator("coord-4");
    await t.svc.evaluate("X-1");
    expect(toCoord(t).map((s) => s.body)).toEqual([expect.stringContaining("aaaaaaa"), expect.stringContaining("bbbbbbb")]);
    expect(t.queued.get(MERGE)?.body).toContain("bbbbbbb");
  });

  it("a notice withdrawn while the coordinator is gone doesn't count as told: the PR left after a merge is still told", async () => {
    const t = coordFlow();
    t.prs.push(pr({ id: 6, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }), pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "bbbbbbb2", ci: "passing" }));
    await t.svc.evaluate("X-1");
    expect(t.queued.has(MERGE)).toBe(true);
    t.setCoordinator(null);
    t.prs[1].headSha = "ccccccc3";
    await t.svc.evaluate("X-1");
    expect(t.queued.has(MERGE)).toBe(false);
    t.prs[1].state = "merged";
    await t.svc.evaluate("X-1");
    t.setCoordinator("coord-4");
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(2);
    expect(t.queued.get(MERGE)?.body).toContain("#6");
  });

  it("a head just pushed with no checks yet isn't 'no CI': the green that follows is still told", async () => {
    const t = coordFlow();
    t.tick(10 * NO_CI_GRACE_MS);
    // PR 开了很久；刚 push 了新 head，check 还没建出来（rollup 空，读成 none）
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "bbbbbbb2", ci: "none", checkedAt: t.now(), statusChangedAt: t.now() }));
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toEqual([]);
    Object.assign(t.prs[0], { ci: "pending" });
    await t.svc.evaluate("X-1");
    Object.assign(t.prs[0], { ci: "passing" });
    await t.svc.evaluate("X-1");
    expect(toCoord(t).map((s) => s.body)).toEqual([expect.stringContaining("PR #7 CI 全绿（head bbbbbbb）")]);
  });

  it("a workflow that opens a draft and has the coordinator merge still tells the coordinator, marking the draft", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: [{ id: "open_pr", draft: true }, { id: "merge", mergeBy: "coordinator" }] });
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "abcdef1234567", ci: "passing", isDraft: true }));
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(1);
    expect(toCoord(t)[0].body).toContain("PR #7（draft）CI 全绿（head abcdef1）");
  });

  it("merging one PR of a ticket that was already told doesn't wake the coordinator again", async () => {
    const t = coordFlow();
    t.prs.push(pr({ id: 6, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }), pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "bbbbbbb2", ci: "passing" }));
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(1);
    t.queued.delete(MERGE);
    t.prs[0].state = "merged";
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(1);
    // 剩下那个又 push 了：是新的，照送
    Object.assign(t.prs[1], { headSha: "ccccccc3" });
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(2);
  });

  it("no notice when the user merges, the workflow has no merge step, or the ticket isn't in an epic", async () => {
    const byUser = setup();
    byUser.svc.setLayer({ kind: "global" }, { steps: ["open_pr", "ci_green", { id: "merge", mergeBy: "user" }] });
    const noMerge = setup();
    noMerge.svc.setLayer({ kind: "global" }, { steps: ["open_pr", "ci_green"] });
    const noEpic = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1")], null)] });
    for (const t of [byUser, noMerge, noEpic]) {
      t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, ci: "passing" }));
      await t.svc.evaluate("X-1");
      expect(toCoord(t)).toEqual([]);
    }
  });

  it("a coordinator-merged workflow sends one message, and only once CI is green even without a ci_green step", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["open_pr", { id: "merge", mergeBy: "coordinator" }] });
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, headSha: "abcdef1234567", ci: "pending" }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("merge");
    expect(toCoord(t)).toEqual([]);
    t.prs[0].ci = "passing";
    await t.svc.evaluate("X-1");
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(1);
    expect(toCoord(t)[0].body).toMatch(/走到「合并」.*PR #7 CI 全绿（head abcdef1）/);
    // 流程后来去掉了（回到默认流程：用户合）：不再送第二条
    t.svc.setLayer({ kind: "global" }, null);
    await t.svc.evaluate("X-1");
    expect(toCoord(t)).toHaveLength(1);
  });

  it("evaluateAll covers tickets at startup (catches a green PR read while closed)", async () => {
    const t = coordFlow();
    t.prs.push(pr({ id: 7, ticketKey: "X-1", repoId: 1, ci: "passing" }));
    await t.svc.evaluateAll();
    expect(toCoord(t)).toHaveLength(1);
  });
});

describe("WorkflowService: gate", () => {
  const strictUpToPr = { steps: ["implement", "self_review", { id: "open_pr", draft: true }, "ci_green", "merge"] };

  it("blocks gh pr create until the steps before it are done, and wants --draft when the workflow says so", () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, strictUpToPr);
    const req = { ticketKey: "X-1", draft: true };
    expect(t.svc.prCreate(req)).toContain("「自我 review」");
    t.svc.markStep("X-1", "self_review", null);
    expect(t.svc.prCreate({ ...req, draft: false })).toContain("--draft");
    expect(t.svc.prCreate(req)).toBeNull();
  });

  it("a user-merged workflow blocks every session, the coordinator included", () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, presetWorkflow("strict"));
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("用户自己合");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "sess-1" })).toContain("用户自己合");
  });

  it("a workflow without a merge step leaves the merge to the user", () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["implement", "open_pr", "ci_green"] });
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("用户自己合");
  });

  it("the default workflow lets the global and this epic's coordinator merge, with no step checks (BTL-322)", async () => {
    const t = setup();
    t.sessions.set("global", session({ id: "global", shipherd: true }));
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    // CI 还在跑也放行：默认流程的闸门只看是不是总控，用户说了可以合才合靠总控的说明。
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "pending" }));
    await t.svc.evaluate("X-1");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "global" })).toBeNull();
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
  });

  it("the default workflow still blocks ticket, other-epic, fix and unknown sessions, telling them to wait (BTL-322)", () => {
    const t = setup();
    t.sessions.set("sess-1", session({ id: "sess-1", ticketKey: "X-1", featureId: 4 }));
    t.sessions.set("coord-9", session({ id: "coord-9", featureId: 9 }));
    t.sessions.set("fix-4", session({ id: "fix-4", featureId: 4, fixesSession: "sess-1" }));
    for (const sessionId of ["sess-1", "coord-9", "fix-4", "gone", null]) {
      const msg = t.svc.merge({ ticketKey: "X-1", sessionId });
      expect(msg, String(sessionId)).toContain("等用户或总控来合");
      expect(msg, String(sessionId)).not.toContain("工作流程定了");
    }
  });

  it("the default workflow lets only the epic's current coordinator merge, not one the user replaced (BTL-322)", () => {
    const t = setup();
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    t.sessions.set("coord-4b", session({ id: "coord-4b", featureId: 4 }));
    t.sessions.set("global", session({ id: "global", shipherd: true }));
    t.setCurrent("coord-4b");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("现任总控");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4b" })).toBeNull();
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "global" })).toBeNull();
    t.setCurrent(null);
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4b" })).not.toBeNull();
  });

  it("a workflow the user set doesn't check which coordinator is current: same as before (BTL-322)", async () => {
    const t = setup();
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    t.setCurrent("coord-4b");
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing" }));
    await t.svc.evaluate("X-1");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
  });

  it("a set layer that can't be read isn't taken for the default workflow at the merge gate (BTL-322)", () => {
    const scopes = [
      { kind: "global" }, { kind: "product", productId: 9 }, { kind: "repo", slug: "o/a" }, { kind: "feature", featureId: 4 }, { kind: "ticket", ticketKey: "X-1" },
    ] as const;
    for (const scope of scopes) {
      const t = setup();
      t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
      t.sessions.set("global", session({ id: "global", shipherd: true }));
      t.svc.setLayer(scope, presetWorkflow("strict"));
      t.db.prepare(`UPDATE workflow_layers SET workflow = 'not json'`).run();
      for (const sessionId of ["coord-4", "global"]) expect(t.svc.merge({ ticketKey: "X-1", sessionId }), `${scope.kind} ${sessionId}`).toContain("读不出");
    }
    // 别的 epic 的坏层和这个 ticket 无关
    const t = setup();
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    t.svc.setLayer({ kind: "feature", featureId: 9 }, presetWorkflow("strict"));
    t.db.prepare(`UPDATE workflow_layers SET workflow = 'not json'`).run();
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
  });

  it("when the ticket's repo can't be identified right now, a repo or product workflow may be hidden, so the coordinator waits (BTL-322)", () => {
    for (const scope of [{ kind: "repo", slug: "o/a" }, { kind: "product", productId: 9 }] as const) {
      const t = setup();
      t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
      t.unread.add("/r/a");
      // 没有任何仓库、产品层：认不出仓库也不影响，就是默认流程
      expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
      t.svc.setLayer(scope, presetWorkflow("strict"));
      expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" }), scope.kind).toContain("读不出");
      t.unread.clear();
      expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" }), scope.kind).toContain("用户自己合");
    }
  });

  it("a workflow set on the ticket's second repo keeps the merge from being taken for the default (BTL-322 review)", () => {
    const t = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1"), repoRow(2, "X-1", "/r/b", "feature/X-1")])] });
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
    t.svc.setLayer({ kind: "repo", slug: "o/b" }, presetWorkflow("strict"));
    expect(t.svc.effective("X-1").scope.kind).toBe("default");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("先别合并");
  });

  it("a workflow stored under another name of the repo (before a rename, upstream) isn't missed at the merge gate (BTL-322 review)", () => {
    const t = setup();
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    t.svc.setLayer({ kind: "repo", slug: "o/old" }, presetWorkflow("strict"));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
    t.otherNames.push("o/old");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("先别合并");
  });

  it("when origin can't be read but upstream can, a workflow set on origin still holds the merge (BTL-322 review)", () => {
    const t = setup();
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    t.partial.add("/r/a");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
    t.svc.setLayer({ kind: "repo", slug: "o/a" }, presetWorkflow("strict"));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("读不出");
    t.partial.clear();
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("用户自己合");
  });

  it("without a GitHub remote the default also lets the coordinator merge locally (BTL-322)", () => {
    const t = setup({ tickets: [ticket("Z-1", [repoRow(3, "Z-1", "/r/none", "feature/Z-1")])] });
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    expect(t.svc.effective("Z-1")?.workflow.steps.map((s) => s.id)).toEqual(["implement", "self_review"]);
    expect(t.svc.merge({ ticketKey: "Z-1", sessionId: "coord-4" })).toBeNull();
    expect(t.svc.merge({ ticketKey: "Z-1", sessionId: null })).toContain("等用户或总控来合");
  });

  it("a coordinator-merged workflow lets only a coordinator merge, and only once CI is green now", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    t.sessions.set("sess-1", session({ id: "sess-1", ticketKey: "X-1", featureId: 4 }));
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing" }));
    await t.svc.evaluate("X-1");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "sess-1" })).toContain("由总控来合");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
    // 记下过 CI 绿，但新 push 以后 CI 又在跑：按现在的状态拦
    t.prs[0].ci = "pending";
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("「CI 通过」");
  });
});

describe("WorkflowService: review fixes (BTL-273)", () => {
  const coordMerge = { id: "merge", mergeBy: "coordinator" };
  const queuedNotice = (t: ReturnType<typeof setup>) => [...t.queued.entries()].filter(([ref]) => ref.includes("X-1"));

  it("the stack's own PR opening uses the hook's judgment: blocked before the self-review, draft when the workflow wants one (review 11)", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["implement", "self_review", { id: "open_pr", draft: true }, "merge"] });
    expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toEqual({ mode: "blocked", reason: expect.stringContaining("「自我 review」") });
    t.svc.markStep("X-1", "self_review", null);
    expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toEqual({ mode: "draft" });
    t.svc.setLayer({ kind: "global" }, { steps: ["implement", "open_pr", "merge"] });
    expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toEqual({ mode: "open" });
    // 清掉以后是默认流程：自审标过了，照常开
    t.svc.setLayer({ kind: "global" }, null);
    expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toEqual({ mode: "open" });
  });

  it("a finished ticket gets no more reminders: a queued one is withdrawn, and evaluateAll / layer changes skip it", async () => {
    const t = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1")]), ticket("X-2", [repoRow(2, "X-2", "/r/a", "feature/X-2")])] });
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    await t.svc.evaluate("X-1");
    expect(queuedNotice(t)).toHaveLength(1);
    // 手动标成 done（status 还是进行中）：实际状态按手动的算
    t.tickets[0].statusManual = "done";
    await t.svc.evaluate("X-1");
    expect(queuedNotice(t)).toEqual([]);
    const n = t.sent.length;
    t.svc.setLayer({ kind: "global" }, presetWorkflow("strict"));
    await t.svc.evaluateAll();
    expect(t.sent.slice(n).some((m) => m.body.includes("X-1"))).toBe(false);
    expect(t.sent.slice(n).some((m) => m.body.includes("X-2"))).toBe(true);
    // 归档了也一样
    t.tickets[1].archivedAt = 5;
    await t.svc.evaluate("X-2");
    expect([...t.queued.keys()].filter((r) => r.includes("X-2"))).toEqual([]);
  });

  it("a closed ticket (BTL-270) is finished too: its reminder is withdrawn and layer changes skip it, needs_decision still gets them", async () => {
    const t = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1")]), ticket("X-2", [repoRow(2, "X-2", "/r/a", "feature/X-2")])] });
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    await t.svc.evaluate("X-1");
    expect(queuedNotice(t)).toHaveLength(1);
    t.tickets[0].status = "closed";
    await t.svc.evaluate("X-1");
    expect(queuedNotice(t)).toEqual([]);
    t.tickets[1].status = "needs_decision";
    const n = t.sent.length;
    t.svc.setLayer({ kind: "global" }, presetWorkflow("strict"));
    await Promise.resolve();
    await t.svc.evaluateAll();
    expect(t.sent.slice(n).some((m) => m.body.includes("X-1"))).toBe(false);
    expect(t.sent.slice(n).some((m) => m.body.includes("X-2"))).toBe(true);
  });

  it("all PRs merged: the workflow counts as finished and the reminder is withdrawn, even mid comment loop", async () => {
    const t = setup();
    const botFlow = { steps: ["implement", "open_pr", { id: "bot_review", bot: "copilot" }, "address_comments", "re_review", { id: "merge", mergeBy: "user" }] };
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "review", at: t.now() + 5, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    t.events.push(ev({ kind: "comment", at: t.now() + 5, data: { id: 8, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("address_comments");
    expect(queuedNotice(t)).toHaveLength(1);
    t.prs[0].state = "merged";
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBeNull();
    expect(queuedNotice(t)).toEqual([]);
    // 不记进库：只有 implement 这类真做过的才在库里
    expect(t.repo.done("X-1").map((d) => d.step)).not.toContain("address_comments");
  });

  it("a workflow with no merge step says in the guide that the user merges", () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["implement", "open_pr", "ci_green"] });
    expect(t.svc.guideLines("X-1").join("\n")).toContain("没有合并这一步：由用户自己合");
    t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
    expect(t.svc.guideLines("X-1").join("\n")).not.toContain("没有合并这一步");
  });

  it("only the global coordinator or the ticket's own epic coordinator counts as the coordinator who merges", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["implement", "open_pr", coordMerge] });
    t.svc.markStep("X-1", "implement", null);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    t.sessions.set("coord-5", session({ id: "coord-5", featureId: 5 }));
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    t.sessions.set("global", session({ id: "global", shipherd: true }));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-5" })).toContain("由总控来合");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toBeNull();
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "global" })).toBeNull();
  });

});

describe("WorkflowService: bot review", () => {
  const botFlow = { steps: ["implement", "open_pr", { id: "bot_review", bot: "copilot" }, "address_comments", { id: "re_review", maxRounds: 1 }, { id: "merge", mergeBy: "user" }] };
  const coordFlow = { steps: [...botFlow.steps.slice(0, -1), { id: "merge", mergeBy: "coordinator" }] };

  it("asks once even when two evaluations race, and waits for the bot", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    let release!: () => void;
    t.bot.gate = new Promise<void>((r) => (release = r));
    const a = t.svc.evaluate("X-1");
    // 另一个实例（另一个入口）同时判断：行已经占了，不再请
    const b = t.mk().evaluate("X-1");
    release();
    await Promise.all([a, b]);
    expect(t.bot.calls).toBe(1);
    expect(t.repo.botRequests("X-1")).toMatchObject([{ round: 1, status: "requested" }]);
    expect(t.svc.view("X-1").current).toBe("bot_review");
    expect(t.queued.get("workflow:X-1")?.body).toContain("已经请了 Copilot review");
  });

  it("in a workflow the coordinator merges, a failed request is not done and hands the command to the session", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, coordFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    t.bot.result = { ok: false, error: "HTTP 422: not eligible" };
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("bot_review");
    const body = t.queued.get("workflow:X-1")!.body;
    expect(body).toContain("HTTP 422");
    expect(body).toContain("gh api -X POST repos/o/a/pulls/1/copilot-code-review");
    // session 自己请了，bot 回来：照样认
    t.events.push(ev({ kind: "review", at: t.now() + 10, data: { id: 1, who: "copilot", author: "copilot-pull-request-reviewer", state: "COMMENTED", body: "x" } }));
    t.events.push(ev({ kind: "comment", at: t.now() + 10, data: { id: 2, reviewId: 1, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("address_comments");
  });

  it("with the external-action switch off, the session asks and is told where the switch is (BTL-273)", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    t.bot.result = { ok: false, off: true, error: "outward action pr_review_request is off" };
    await t.svc.evaluate("X-1");
    expect(t.repo.botRequests("X-1")).toMatchObject([{ status: "asked_session" }]);
    const body = t.queued.get("workflow:X-1")!.body;
    expect(body).toContain("设置 → 工作流程 → 请 Copilot / Codex review");
    expect(body).toContain("gh api -X POST repos/o/a/pulls/1/copilot-code-review");
    // 不算失败：不会再去请第二次
    await t.svc.evaluate("X-1");
    expect(t.bot.calls).toBe(1);
  });

  it("asks again after the fixes are pushed, and stops at the round limit", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, headSha: "s1" }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "review", at: t.now() + 10, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    t.events.push(ev({ kind: "comment", at: t.now() + 10, data: { id: 8, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("address_comments");
    t.svc.markStep("X-1", "address_comments", null);
    await t.svc.evaluate("X-1");
    // 还没 push：不再请
    expect(t.bot.calls).toBe(1);
    expect(t.svc.view("X-1").current).toBe("re_review");
    t.prs[0].headSha = "s2";
    t.tick(1000);
    await t.svc.evaluate("X-1");
    expect(t.bot.calls).toBe(2);
    expect(t.repo.botRequests("X-1").map((r) => [r.round, r.sha])).toEqual([[1, "s1"], [2, "s2"]]);
    // 第二轮又有意见，但已经到上限（再请 1 轮）：re_review 结束
    t.tick(1000);
    t.events.push(ev({ kind: "comment", at: t.now(), data: { id: 9, reviewId: 10, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("merge");
  });

  it("the last round's review landing just before the next request isn't taken as the new round's answer", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, headSha: "s1" }));
    await t.svc.evaluate("X-1");
    // 第 1 轮的 review 很晚才到：离第 2 轮请求不到 60 秒
    t.tick(5 * 60_000);
    t.events.push(ev({ kind: "review", at: t.now(), data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    t.events.push(ev({ kind: "comment", at: t.now(), data: { id: 8, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    t.svc.markStep("X-1", "address_comments", null);
    t.prs[0].headSha = "s2";
    t.tick(20_000);
    await t.svc.evaluate("X-1");
    expect(t.bot.calls).toBe(2);
    // 第 1 轮 review 的行内评论晚到（在第 2 轮请求之后），仍算第 1 轮的
    t.tick(1000);
    t.events.push(ev({ kind: "comment", at: t.now(), data: { id: 9, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    const [r1, r2] = t.repo.botRequests("X-1");
    expect(r2.round).toBe(2);
    expect(r2.reviewedAt).toBeNull();
    expect(r1.reviewComments).toBe(2);
    expect(t.svc.view("X-1").current).toBe("re_review");
    // 第 2 轮真的回来了
    t.tick(1000);
    t.events.push(ev({ kind: "review", at: t.now(), data: { id: 10, who: "copilot", author: "copilot-pull-request-reviewer", body: "no comments" } }));
    t.events.push(ev({ kind: "comment", at: t.now(), data: { id: 11, reviewId: 10, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.repo.botRequests("X-1")[1].reviewedAt).toBe(t.now());
    expect(t.repo.botRequests("X-1")[1].reviewComments).toBe(1);
  });

  it("a Codex workflow isn't advanced by a Copilot review on the same PR", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["open_pr", { id: "bot_review", bot: "codex" }, "address_comments", "merge"] });
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "review", at: t.now() + 5, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer", body: "no comments" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("bot_review");
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: null })).not.toBeNull();
    t.events.push(ev({ kind: "comment", at: t.now() + 6, data: { id: 8, who: "copilot", author: "chatgpt-codex-connector", body: "Didn't find any major issues." } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("merge");
  });

  it("without an address-comments step, a clean bot answer completes re-review on its own", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["open_pr", "bot_review", "re_review", "merge"] });
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "review", at: t.now() + 5, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer", body: "no comments" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("merge");
  });

  it("a first round with no comments skips addressing and re-review", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "review", at: t.now() + 5, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer", body: "no comments" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("merge");
    expect(t.bot.calls).toBe(1);
  });

  it("a review whose inline comments couldn't be fetched stays open until gh counts them", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    // PR 监视拉行内评论失败：只记下了 review，没有行内评论
    t.events.push(ev({ kind: "review", at: t.now() + 5, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer", state: "COMMENTED" } }));
    t.counts.result = null;
    await t.svc.evaluate("X-1");
    expect(t.counts.calls).toEqual([["7"]]);
    expect(t.svc.view("X-1").current).toBe("bot_review");
    expect(t.repo.botRequests("X-1")[0].reviewedAt).toBeNull();
    // 流程没走到合并：合并照样被拦
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: null })).not.toBeNull();
    // gh 数到了 3 条：要处理意见
    t.counts.result = 3;
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("address_comments");
    expect(t.repo.botRequests("X-1")[0]).toMatchObject({ reviewComments: 3 });
  });

  it("inline comments that show up after the round was settled raise its count", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "review", at: t.now() + 5, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    t.events.push(ev({ kind: "comment", at: t.now() + 5, data: { id: 8, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "comment", at: t.now() + 6, data: { id: 9, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.repo.botRequests("X-1")[0]).toMatchObject({ reviewComments: 2 });
  });

  it("a request cut off by a quit is asked again after a restart", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    // 上次退出时 gh 还没回来：行停在 requesting
    t.repo.claimBotRequest("X-1", 1, 1, "copilot", "s1", t.now());
    await t.svc.evaluate("X-1");
    expect(t.bot.calls).toBe(0);
    const again = t.mk();
    again.recoverInterrupted();
    await again.evaluate("X-1");
    expect(t.bot.calls).toBe(1);
    expect(t.repo.botRequests("X-1")).toMatchObject([{ round: 1, status: "requested" }]);
  });

  it("won't take a session's step while an automatic step before it is still open", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    // bot 还没 review：不能先标「处理意见」
    expect(t.svc.markStep("X-1", "address_comments", null)).toMatchObject({ ok: false, message: expect.stringContaining("bot review") });
    expect(t.repo.done("X-1").map((d) => d.step)).not.toContain("address_comments");
    // 说明超长：拒绝，不截断
    t.events.push(ev({ kind: "review", at: t.now() + 5, data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    t.events.push(ev({ kind: "comment", at: t.now() + 5, data: { id: 8, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.markStep("X-1", "address_comments", "x".repeat(501))).toMatchObject({ ok: false, message: expect.stringContaining("500") });
    expect(t.svc.markStep("X-1", "address_comments", "改好了")).toMatchObject({ ok: true });
  });

  it("a human comment isn't the bot's answer", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, botFlow);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1 }));
    await t.svc.evaluate("X-1");
    t.events.push(ev({ kind: "comment", at: t.now() + 5, data: { id: 3, reviewId: null, who: "human" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("bot_review");
  });
});

describe("WorkflowService: a bot that can't be asked is skipped (BTL-324)", () => {
  const OFF: BotReviewResult = { ok: false, off: true, error: "outward action pr_review_request is off" };
  const review = (at: number, id = 7) => ev({ kind: "review", at, data: { id, who: "copilot", author: "copilot-pull-request-reviewer" } });
  const inline = (at: number, id = 8, reviewId = 7) => ev({ kind: "comment", at, data: { id, reviewId, who: "copilot", author: "copilot-pull-request-reviewer" } });
  /** 默认流程走到 bot review：自审标过、PR 开着、CI 绿。 */
  const atBot = async (result: BotReviewResult, layer?: unknown) => {
    const t = setup();
    if (layer) t.svc.setLayer({ kind: "global" }, layer);
    t.svc.markStep("X-1", "self_review", null);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing", checkedAt: t.now() }));
    t.bot.result = result;
    await t.svc.evaluate("X-1");
    return t;
  };
  /** 过了 ms，PR 又读了一次。 */
  const readAfter = async (t: Awaited<ReturnType<typeof atBot>>, ms: number) => {
    t.tick(ms);
    for (const p of t.prs) p.checkedAt = t.now();
    await t.svc.evaluate("X-1");
  };
  const step = (t: ReturnType<typeof setup>, id: string) => t.svc.view("X-1").steps.find((s) => s.id === id)!;

  it("a failed request is skipped with its reason, and the default workflow reaches the user", async () => {
    const t = await atBot({ ok: false, error: "HTTP 422: not eligible" });
    expect(t.svc.view("X-1").current).toBe("human_review");
    expect(step(t, "bot_review")).toMatchObject({ state: "done", skipped: expect.stringContaining("HTTP 422: not eligible") });
    expect(step(t, "address_comments")).toMatchObject({ state: "done", skipped: expect.any(String) });
    // 同一次判断里提醒就跟上，不会先叫 session 去请一次
    expect(t.queued.get("workflow:X-1")?.body).toContain("「人工 review」");
  });

  it("missing evidence is reported once the bot step is skipped", async () => {
    const t = await atBot({ ok: false, error: "HTTP 422" });
    t.dod.missing = { items: [{ id: 7, text: "table", updatedAt: 1, met: false, stale: false, evidence: [], noPr: [] }], met: 0, total: 1 };
    await t.svc.evaluate("X-1");
    expect(t.queued.get("workflow:X-1")?.body).toContain("[7] table");
  });

  it("when the session was told to ask, it can skip with a reason", async () => {
    const t = await atBot(OFF);
    expect(t.svc.view("X-1").current).toBe("bot_review");
    expect(t.queued.get("workflow:X-1")?.body).toContain("step: bot_review");
    expect(t.svc.markStep("X-1", "bot_review", "  ")).toMatchObject({ ok: false, message: expect.stringContaining("note") });
    expect(t.svc.markStep("X-1", "bot_review", "no Copilot on this repo")).toMatchObject({ ok: true, message: expect.stringContaining("跳过") });
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("human_review");
    expect(step(t, "bot_review").skipped).toContain("no Copilot on this repo");
  });

  it("the session can't skip a review Shipherd asked for, or one nobody asked for yet", async () => {
    const t = await atBot({ ok: true, via: "api" });
    expect(t.svc.markStep("X-1", "bot_review", "bored")).toMatchObject({ ok: false });
    const none = setup();
    expect(none.svc.markStep("X-1", "bot_review", "bored")).toMatchObject({ ok: false });
    expect(none.svc.view("X-1").steps.find((s) => s.id === "bot_review")!.state).toBe("todo");
  });

  it("no review for long enough counts as skipped, whether the session or Shipherd asked", async () => {
    for (const result of [OFF, { ok: true, via: "api" } as BotReviewResult]) {
      const t = await atBot(result);
      await readAfter(t, BOT_REVIEW_WAIT_MS - 1);
      expect(t.svc.view("X-1").current).toBe("bot_review");
      // 时间到了、PR 还没再读过（刚打开 Shipherd）：review 可能已经在 GitHub 上，先不跳
      t.tick(1);
      expect(t.svc.view("X-1").current).toBe("bot_review");
      const n = t.changes.n;
      await readAfter(t, 0);
      expect(t.svc.view("X-1").current).toBe("human_review");
      // 什么都没记进库，界面也要跟着刷新
      expect(t.changes.n).toBeGreaterThan(n);
      expect(step(t, "bot_review").skipped).toContain("60");
    }
  });

  it("a review that came but whose comments couldn't be counted is not skipped", async () => {
    const t = await atBot({ ok: false, error: "HTTP 500" });
    t.counts.result = null;
    t.events.push(review(t.now() + 5));
    await readAfter(t, BOT_REVIEW_WAIT_MS);
    expect(t.svc.view("X-1").current).toBe("bot_review");
  });

  it("a review that comes after the skip brings the ticket back to its comments", async () => {
    for (const how of ["failed", "session"] as const) {
      const t = await atBot(how === "failed" ? { ok: false, error: "HTTP 422" } : OFF);
      if (how === "session") t.svc.markStep("X-1", "bot_review", "not available");
      // 跳过的时候标「处理意见」不算数：那时还没有意见
      t.svc.markStep("X-1", "address_comments", null);
      await t.svc.evaluate("X-1");
      expect(t.svc.view("X-1").current).toBe("human_review");
      t.events.push(review(t.now() + 5), inline(t.now() + 5));
      await readAfter(t, 10);
      expect(t.svc.view("X-1").current, how).toBe("address_comments");
      expect(step(t, "bot_review").skipped, how).toBeUndefined();
      expect(t.queued.get("workflow:X-1")?.body).toContain("「处理意见」");
      t.svc.markStep("X-1", "address_comments", null);
      expect(t.svc.view("X-1").current).toBe("human_review");
      expect(step(t, "address_comments").skipped).toBeUndefined();
    }
  });

  it("with two PRs, one reviewed and one skipped: its comments still have to be handled, and a late review reopens the step", async () => {
    const t = await atBot({ ok: false, error: "HTTP 422" });
    t.bot.result = { ok: true, via: "api" };
    t.prs.push(pr({ id: 2, ticketKey: "X-1", repoId: 1, ci: "passing", checkedAt: t.now() }));
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("bot_review");
    t.events.push({ ...review(t.now() + 5, 20), prId: 2 }, { ...inline(t.now() + 5, 21, 20), prId: 2 });
    await readAfter(t, 10);
    expect(t.svc.view("X-1").current).toBe("address_comments");
    t.svc.markStep("X-1", "address_comments", null);
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("human_review");
    // PR 1 的 review 这时才来
    t.tick(1000);
    t.events.push(review(t.now()), inline(t.now()));
    await readAfter(t, 10);
    expect(t.svc.view("X-1").current).toBe("address_comments");
  });

  it("a late review on one PR reopens the step even when it was posted before the other PR's comments were marked handled", async () => {
    // skew：本机的钟比 GitHub 慢时，标的时间比意见早，也不能误撤
    for (const late of [true, false]) {
      const t = await atBot({ ok: false, error: "HTTP 422" });
      t.bot.result = { ok: true, via: "api" };
      t.prs.push(pr({ id: 2, ticketKey: "X-1", repoId: 1, ci: "passing", checkedAt: t.now() }));
      await t.svc.evaluate("X-1");
      const ahead = t.now() + (late ? 5 : 120_000);
      t.events.push({ ...review(ahead, 20), prId: 2 }, { ...inline(ahead, 21, 20), prId: 2 });
      await readAfter(t, 10);
      const posted = t.now() + 5;
      t.tick(1000);
      expect(t.svc.markStep("X-1", "address_comments", null)).toMatchObject({ ok: true });
      await readAfter(t, 10);
      expect(t.svc.view("X-1").current).toBe("human_review");
      if (!late) continue;
      // PR 1 的意见在标之前就发了，Shipherd 现在才读到
      t.events.push(review(posted), inline(posted));
      await readAfter(t, 10);
      expect(t.svc.view("X-1").current).toBe("address_comments");
      t.svc.markStep("X-1", "address_comments", null);
      await readAfter(t, 10);
      expect(t.svc.view("X-1").current).toBe("human_review");
    }
  });

  it("the session's skip covers only the requests it was told to make: a later PR is asked for again, and can be skipped again", async () => {
    const t = await atBot(OFF);
    t.svc.markStep("X-1", "bot_review", "no Copilot in o/a");
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("human_review");
    t.tick(1000);
    t.prs.push(pr({ id: 2, ticketKey: "X-1", repoId: 1, ci: "passing", checkedAt: t.now() }));
    await t.svc.evaluate("X-1");
    expect(t.bot.calls).toBe(2);
    expect(t.svc.view("X-1").current).toBe("bot_review");
    t.tick(1000);
    expect(t.svc.markStep("X-1", "bot_review", "none in o/b either")).toMatchObject({ ok: true });
    expect(t.svc.view("X-1").current).toBe("human_review");
    expect(step(t, "bot_review").skipped).toContain("none in o/b either");
  });

  it("comments the bot left before the request that failed still have to be handled", async () => {
    const t = setup();
    t.svc.markStep("X-1", "self_review", null);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing", checkedAt: t.now() }));
    t.events.push(review(1000), inline(1000));
    t.bot.result = { ok: false, error: "HTTP 422" };
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("address_comments");
    t.svc.markStep("X-1", "address_comments", null);
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("human_review");
  });

  it("the strict preset gets past the bot steps too, up to the user's merge", async () => {
    const t = await atBot({ ok: false, error: "HTTP 422" }, presetWorkflow("strict"));
    expect(t.svc.view("X-1").current).toBe("merge");
    expect(step(t, "re_review").skipped).toEqual(expect.any(String));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: null })).toContain("用户自己合");
  });

  it("a second round that can't be asked is skipped as well", async () => {
    const t = await atBot({ ok: true, via: "api" }, presetWorkflow("strict"));
    t.events.push(review(t.now() + 5), inline(t.now() + 5));
    await readAfter(t, 10);
    t.svc.markStep("X-1", "address_comments", null);
    t.bot.result = { ok: false, error: "HTTP 422" };
    t.prs[0].headSha = "s2";
    await readAfter(t, 10);
    expect(t.bot.calls).toBe(2);
    expect(t.svc.view("X-1").current).toBe("merge");
    expect(step(t, "bot_review").skipped).toBeUndefined();
    expect(step(t, "re_review").skipped).toContain("HTTP 422");
  });

  it("a workflow the coordinator merges never skips the review: that would let the merge through without it", async () => {
    const flow = { steps: ["self_review", "open_pr", "ci_green", "bot_review", "address_comments", "merge"] };
    const t = await atBot({ ok: false, error: "HTTP 422" }, flow);
    await readAfter(t, BOT_REVIEW_WAIT_MS);
    expect(t.svc.view("X-1").current).toBe("bot_review");
    expect(t.svc.markStep("X-1", "bot_review", "not available")).toMatchObject({ ok: false });
    t.sessions.set("coord-4", session({ id: "coord-4", featureId: 4 }));
    expect(t.svc.merge({ ticketKey: "X-1", sessionId: "coord-4" })).toContain("bot review");
  });
});

describe("WorkflowService: guide", () => {
  it("lists the steps, notes and the current step", () => {
    const t = setup();
    t.svc.setLayer({ kind: "feature", featureId: 4 }, { steps: ["implement", { id: "open_pr", note: "标题写 ticket 号" }, "ci_green", "merge"], notes: "别改版本号" });
    const g = t.svc.guideLines("X-1");
    expect(g[0]).toContain("epic「4.3.0」");
    expect(g).toContain("2. 开 PR：标题写 ticket 号");
    expect(g).toContain("4. 合并（总控来合）");
    expect(g).toContain("补充说明：别改版本号");
    expect(g.at(-1)).toBe("现在是「写代码」。");
    expect(t.svc.guideLines("NOPE-1")).toEqual([]);
  });
});

describe("splitBotRounds (BTL-273)", () => {
  const cp = (at: number[]) => at.map((requestedAt) => ({ requestedAt, bot: "copilot" as const }));
  const bot = (kind: "review" | "comment", at: number, data: Record<string, unknown>) => ev({ kind, at, data: { who: "copilot", author: "copilot-pull-request-reviewer", ...data } });

  it("a review within the slack before the next request belongs to the round that had no answer yet", () => {
    const [r1, r2] = splitBotRounds(cp([0, 100_000]), [bot("review", 70_000, { id: 1 })]);
    expect(r1.map((e) => e.data.id)).toEqual([1]);
    expect(r2).toEqual([]);
  });

  it("once the earlier round was answered, a review just before the next request (review on push) is the next round's", () => {
    const [r1, r2] = splitBotRounds(cp([0, 600_000]), [bot("review", 10_000, { id: 1 }), bot("review", 590_000, { id: 2 })]);
    expect(r1.map((e) => e.data.id)).toEqual([1]);
    expect(r2.map((e) => e.data.id)).toEqual([2]);
  });

  it("inline comments follow their review across round boundaries; humans are left out", () => {
    const [r1, r2] = splitBotRounds(
      cp([0, 600_000]),
      [bot("review", 10_000, { id: 1 }), bot("comment", 700_000, { id: 5, reviewId: 1 }), bot("comment", 700_000, { id: 6, reviewId: 2 }), ev({ kind: "review", at: 700_000, data: { id: 3, who: "human" } })],
    );
    expect(r1.map((e) => e.data.id)).toEqual([1, 5]);
    expect(r2.map((e) => e.data.id)).toEqual([6]);
  });

  it("each round only takes replies from the bot it asked: Copilot's review doesn't answer a Codex round", () => {
    const codex = (kind: "review" | "comment", at: number, data: Record<string, unknown>) => ev({ kind, at, data: { who: "copilot", author: "chatgpt-codex-connector", ...data } });
    const [c1, x1] = splitBotRounds(
      [{ requestedAt: 0, bot: "copilot" }, { requestedAt: 0, bot: "codex" }],
      [bot("review", 10_000, { id: 1 }), codex("comment", 20_000, { id: 2 })],
    );
    expect(c1.map((e) => e.data.id)).toEqual([1]);
    expect(x1.map((e) => e.data.id)).toEqual([2]);
    const [onlyCodex] = splitBotRounds([{ requestedAt: 0, bot: "codex" }], [bot("review", 10_000, { id: 1 })]);
    expect(onlyCodex).toEqual([]);
  });
});

describe("WorkflowService: the default workflow on upgrade and without a GitHub remote (BTL-320)", () => {
  it("a ticket from before the default isn't reminded until it moves to another step", async () => {
    const t = setup();
    t.db.prepare(`INSERT INTO tickets (key, title, repo_path, work_mode, branch, status, created_at, workflow_quiet) VALUES ('X-1', 'x', '/r/a', 'branch', 'feature/X-1', 'active', 1, '')`).run();
    await t.svc.evaluate("X-1");
    await t.mk().evaluate("X-1");
    expect(t.sent).toEqual([]);
    expect(t.svc.markStep("X-1", "implement", null).ok).toBe(true);
    await t.svc.evaluate("X-1");
    expect(t.queued.get("workflow:X-1")?.body).toContain("「自我 review」");
    expect(t.repo.quiet("X-1")).toBeNull();
  });

  it("with no GitHub remote the default stops at self-review", () => {
    const t = setup({ tickets: [ticket("L-1", [repoRow(9, "L-1", "/r/local", "feature/L-1")])] });
    expect(t.svc.view("L-1").steps.map((s) => s.id)).toEqual(["implement", "self_review"]);
    expect(t.svc.prCreate({ ticketKey: "L-1", draft: false })).toBeNull();
    expect(t.svc.merge({ ticketKey: "L-1", sessionId: null })).toContain("等用户或总控来合");
  });
});

describe("WorkflowService: when the repo or a layer can't be read (BTL-324)", () => {
  const draftFlow = { steps: ["implement", "self_review", { id: "open_pr", draft: true }, "ci_green"] };

  it("a repo that can't be identified right now follows the full default workflow, not the one without a remote", async () => {
    const t = setup();
    t.unread.add("/r/a");
    expect(t.svc.view("X-1").steps).toHaveLength(8);
    expect(t.svc.prCreate({ ticketKey: "X-1", draft: false })).toContain("「自我 review」");
    expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toMatchObject({ mode: "blocked" });
    t.svc.markStep("X-1", "self_review", null);
    // 没有任何仓库、产品层：不会漏掉什么，自审过了就能开
    expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toEqual({ mode: "open" });
  });

  it("holds the PR while a repo or product workflow may be hidden, then applies it", async () => {
    for (const scope of [{ kind: "repo", slug: "o/a" }, { kind: "product", productId: 9 }] as const) {
      const t = setup();
      t.svc.markStep("X-1", "self_review", null);
      t.svc.setLayer({ kind: "global" }, presetWorkflow("fast"));
      t.svc.setLayer(scope, draftFlow);
      t.unread.add("/r/a");
      expect(t.svc.prCreate({ ticketKey: "X-1", draft: false }), scope.kind).toContain("/r/a");
      expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toMatchObject({ mode: "blocked" });
      t.unread.clear();
      expect(await t.svc.prOpenMode({ ticketKey: "X-1" })).toEqual({ mode: "draft" });
    }
  });

  it("an epic or ticket workflow decides on its own, whether or not the repo can be read", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "repo", slug: "o/a" }, presetWorkflow("strict"));
    t.svc.setLayer({ kind: "feature", featureId: 4 }, { steps: ["implement", "open_pr"] });
    t.unread.add("/r/a");
    expect(t.svc.prCreate({ ticketKey: "X-1", draft: false })).toBeNull();
    await t.svc.evaluate("X-1");
    expect(t.queued.get("workflow:X-1")?.body).toContain("1/2");
  });

  it("a layer whose content can't be read holds the PR instead of falling back to the layer above", async () => {
    const scopes = [{ kind: "global" }, { kind: "product", productId: 9 }, { kind: "repo", slug: "o/a" }, { kind: "feature", featureId: 4 }, { kind: "ticket", ticketKey: "X-1" }] as const;
    for (const scope of scopes) {
      const t = setup();
      t.svc.markStep("X-1", "self_review", null);
      t.svc.setLayer(scope, draftFlow);
      t.db.prepare(`UPDATE workflow_layers SET workflow = 'not json'`).run();
      expect(t.svc.prCreate({ ticketKey: "X-1", draft: true }), scope.kind).toContain("读不出");
      // 重新设一份就好了
      t.svc.setLayer(scope, draftFlow);
      expect(await t.svc.prOpenMode({ ticketKey: "X-1" }), scope.kind).toEqual({ mode: "draft" });
    }
  });

  it("answers the PR gate after one failed lookup, however many repos can't be read: each may take seconds and the gate allows late answers", async () => {
    for (const layered of [false, true]) {
      const t = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1"), repoRow(2, "X-1", "/r/b", "feature/X-1")])] });
      if (layered) t.svc.setLayer({ kind: "repo", slug: "o/a" }, draftFlow);
      // 设流程会在后台判断一次，先等它跑完，别算进下面的次数。
      await t.svc.evaluate("X-1");
      t.unread.add("/r/a").add("/r/b");
      for (const ask of [() => t.svc.prCreate({ ticketKey: "X-1", draft: false }), () => t.svc.prOpenMode({ ticketKey: "X-1" })]) {
        t.lookups.length = 0;
        expect(await ask()).not.toBeNull();
        expect(t.lookups.length).toBe(1);
      }
    }
  });

  it("a broken layer that a deeper one replaces doesn't matter", () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, draftFlow);
    t.db.prepare(`UPDATE workflow_layers SET workflow = 'not json'`).run();
    t.svc.setLayer({ kind: "feature", featureId: 4 }, { steps: ["implement", "open_pr"] });
    expect(t.svc.prCreate({ ticketKey: "X-1", draft: false })).toBeNull();
  });

  it("skips the evaluation while the repo can't be identified: no reminder is withdrawn or resent, and an old ticket stays quiet", async () => {
    const t = setup();
    await t.svc.evaluate("X-1");
    const sent = t.sent.length;
    for (const off of [true, false]) {
      if (off) t.unread.add("/r/a");
      else t.unread.clear();
      await t.svc.evaluate("X-1");
      expect(t.queued.get("workflow:X-1")?.body).toContain("1/8");
    }
    expect(t.sent).toHaveLength(sent);

    const old = setup();
    old.db.prepare(`INSERT INTO tickets (key, title, repo_path, work_mode, branch, status, created_at, workflow_quiet) VALUES ('X-1', 'x', '/r/a', 'branch', 'feature/X-1', 'active', 1, 'bot_review')`).run();
    for (const s of ["implement", "self_review"] as const) old.repo.markDone("X-1", s, 1, "session", null);
    old.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing" }));
    old.unread.add("/r/a");
    await old.svc.evaluate("X-1");
    old.unread.clear();
    await old.svc.evaluate("X-1");
    expect(old.repo.quiet("X-1")).toBe("bot_review");
    expect(old.sent).toEqual([]);
  });

  it("with a second repo that can be read, an unreadable first one only matters when a repo or product workflow is set", async () => {
    const t = setup({ tickets: [ticket("X-1", [repoRow(1, "X-1", "/r/a", "feature/X-1"), repoRow(2, "X-1", "/r/b", "feature/X-1")])] });
    t.unread.add("/r/a");
    await t.svc.evaluate("X-1");
    expect(t.sent).toHaveLength(1);
    t.svc.markStep("X-1", "self_review", null);
    await t.svc.evaluate("X-1");
    expect(t.svc.prCreate({ ticketKey: "X-1", draft: false })).toBeNull();
    t.svc.setLayer({ kind: "repo", slug: "o/a" }, draftFlow);
    expect(t.svc.prCreate({ ticketKey: "X-1", draft: false })).toContain("/r/a");
  });
});

describe("WorkflowService: marking address_comments while CI runs again (BTL-324)", () => {
  it("the push that fixes the comments doesn't block marking them handled, but nothing else gets past CI", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["open_pr", "ci_green", "bot_review", "address_comments", "re_review", { id: "merge", mergeBy: "user" }] });
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, ci: "passing" }));
    await t.svc.evaluate("X-1");
    t.prs[0].ci = "pending";
    // bot 还没回：照旧不收
    expect(t.svc.markStep("X-1", "address_comments", null)).toMatchObject({ ok: false, message: expect.stringContaining("bot review") });
    t.events.push(ev({ kind: "review", at: t.now(), data: { id: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    t.events.push(ev({ kind: "comment", at: t.now(), data: { id: 8, reviewId: 7, who: "copilot", author: "copilot-pull-request-reviewer" } }));
    await t.svc.evaluate("X-1");
    expect(t.svc.markStep("X-1", "address_comments", "fixed")).toMatchObject({ ok: true });
    expect(t.svc.view("X-1").current).toBe("ci_green");
    expect(t.svc.markStep("X-1", "re_review", null)).toMatchObject({ ok: false, message: expect.stringContaining("CI 通过") });
  });
});

describe("WorkflowService: acceptance-criteria evidence (BTL-318)", () => {
  /** 默认流程上线前的老 ticket，停在 at 那一步。 */
  const oldTicket = (at: string) => {
    const t = setup();
    t.db.prepare(`INSERT INTO tickets (key, title, repo_path, work_mode, branch, status, created_at, workflow_quiet) VALUES ('X-1', 'x', '/r/a', 'branch', 'feature/X-1', 'active', 1, ?)`).run(at);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }));
    return t;
  };
  const notice = (t: ReturnType<typeof setup>) => t.queued.get("workflow:X-1")?.body;

  it("on an old ticket, handing in the evidence withdraws the reminder, and the same gap after a push is told again (BTL-324)", async () => {
    const t = oldTicket("human_review");
    for (const step of ["self_review", "address_comments"] as const) t.repo.markDone("X-1", step, 1, "session", null);
    t.repo.markDone("X-1", "bot_review", 1, "shipherd", null);
    t.dod.missing = lacking;
    await t.svc.evaluate("X-1");
    expect(notice(t)).toContain("[7]");
    t.dod.missing = null;
    await t.svc.evaluate("X-1");
    expect(notice(t)).toBeUndefined();
    expect(t.repo.quiet("X-1")).toBe("human_review");
    t.dod.missing = lacking;
    await t.svc.evaluate("X-1");
    expect(notice(t)).toContain("[7]");
    expect(t.sent).toHaveLength(2);
  });

  it("an old ticket still missing the same evidence is not told again each time CI reruns (BTL-324)", async () => {
    const t = oldTicket("self_review");
    t.dod.missing = lacking;
    for (const ci of ["passing", "pending", "passing", "pending", "passing"] as const) {
      t.prs[0].ci = ci;
      await t.svc.evaluate("X-1");
    }
    expect(t.sent).toHaveLength(1);
    expect(notice(t)).toContain("[7]");
  });

  it("an old ticket quiet at an earlier step is told about missing evidence once its PR's CI is green (BTL-324)", async () => {
    for (const at of ["self_review", "bot_review"]) {
      const t = oldTicket(at);
      if (at === "bot_review") t.repo.markDone("X-1", "self_review", 1, "session", null);
      await t.svc.evaluate("X-1");
      expect(t.sent).toEqual([]);
      t.dod.missing = lacking;
      // CI 还没过：先不说（停在 bot_review 的，CI 一重跑就算走到别的步骤了，不在这里测）
      if (at === "self_review") {
        t.prs[0].ci = "pending";
        await t.svc.evaluate("X-1");
        expect(t.sent).toEqual([]);
        t.prs[0].ci = "passing";
      }
      await t.svc.evaluate("X-1");
      expect(notice(t), at).toContain("[7]");
      expect(t.repo.quiet("X-1")).toBe(at);
      expect(t.bot.calls).toBe(0);
    }
  });

  const lacking: DodView = { items: [{ id: 7, text: "screenshot of the table", updatedAt: 1, met: false, stale: false, evidence: [], noPr: [] }], met: 0, total: 1 };

  it("tells the session which criteria lack evidence instead of waiting for the user, and again once resolved and broken", async () => {
    const t = setup();
    for (const step of ["self_review", "address_comments"] as const) t.repo.markDone("X-1", step, 1, "session", null);
    t.repo.markDone("X-1", "bot_review", 1, "shipherd", null);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }));
    t.dod.missing = lacking;
    await t.svc.evaluate("X-1");
    expect(t.svc.view("X-1").current).toBe("human_review");
    expect(t.sent.at(-1)?.body).toContain("[7] screenshot of the table");
    expect(t.sent.at(-1)?.body).toContain("submit_evidence");
    const n = t.sent.length;
    await t.svc.evaluate("X-1");
    expect(t.sent).toHaveLength(n);
    t.dod.missing = null;
    await t.svc.evaluate("X-1");
    expect(t.sent.at(-1)?.body).not.toContain("[7]");
  });

  it("says nothing about evidence before the pull request is up to ready", async () => {
    const t = setup();
    t.dod.missing = lacking;
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "pending" }));
    await t.svc.evaluate("X-1");
    expect(t.sent.every((m) => !m.body.includes("[7]"))).toBe(true);
  });

  it("does not tell the coordinator to merge while evidence is missing", async () => {
    const t = setup();
    expect(t.svc.setLayer({ kind: "global" }, { steps: ["open_pr", "ci_green", { id: "merge", mergeBy: "coordinator" }] }).ok).toBe(true);
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }));
    t.dod.missing = lacking;
    await t.svc.evaluate("X-1");
    expect(t.sent.filter((m) => m.to === "coord-4")).toEqual([]);
    t.dod.missing = null;
    await t.svc.evaluate("X-1");
    expect(t.sent.filter((m) => m.to === "coord-4")).toHaveLength(1);
  });

  it("tells the coordinator again once a criterion added after the merge notice is proven", async () => {
    const t = setup();
    t.svc.setLayer({ kind: "global" }, { steps: ["open_pr", "ci_green", { id: "merge", mergeBy: "coordinator" }] });
    t.prs.push(pr({ id: 1, ticketKey: "X-1", repoId: 1, headSha: "aaaaaaa1", ci: "passing" }));
    const toCoordinator = () => t.sent.filter((m) => m.to === "coord-4").length;
    await t.svc.evaluate("X-1");
    expect(toCoordinator()).toBe(1);
    // 已经送到了（撤不回）。
    t.queued.clear();
    t.dod.missing = lacking;
    await t.svc.evaluate("X-1");
    t.dod.missing = null;
    await t.svc.evaluate("X-1");
    expect(toCoordinator()).toBe(2);
  });
});
