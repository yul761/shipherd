// StackService：define、栈底合并、深度、工作流、draft、开关、触发、restore、其他工作流。
// BTL-281：原来和别的组一起在 stack-service.test.ts 里，按 describe 拆开好让它们分到不同 worker 并行跑；夹具在 stack-service.fixture.ts。
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoLockKey, repoLocks } from "../tickets/repo-lock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StackRunMode } from "../../shared/stacks";
import { JOB_STACKS_DAILY, JobsRepo } from "../db/jobs-repo";
import { tempDir } from "../test-utils";
import type { CreatePr } from "./gh-stack";
import { stackMailRef, stackMailRepoIdOf, type StackServiceDeps } from "./stack-service";
import { g, commit, BRANCHES, world, type World, chainShape, defineAll, shapes, shape } from "./stack-service.fixture";
import { fake } from "./stack-service.gh-fake";

// 真的 git 仓库、每次 rebase 还要起一次 node（sequence editor）：整套并行跑时 5 秒不够。
// 夹具已经按文件共享（BTL-240），剩下的是被测代码自己的 git 调用（一个用例几十到上百个进程）：Windows runner 上
// 起一个进程是 macOS 的好几倍、整套并行跑时再翻倍，这里的用例那边常要 10～20 秒，偶尔贴着 30 秒，所以只在 Windows 上给 60 秒。
vi.setConfig({ testTimeout: process.platform === "win32" ? 60_000 : 30_000 });

// vi.mock 只对写它的文件生效：每个 stack-service*.test.ts 都要写这一行（见 stack-service.gh-fake.ts）。
vi.mock("./gh-stack", async (orig) => (await import("./stack-service.gh-fake")).fakeGhStack(await orig<typeof import("./gh-stack")>()));

beforeEach(() => {
  fake.prs.clear();
  fake.issues.clear();
  fake.calls.length = 0;
  fake.next = 100;
});

describe("StackService.define", () => {
  it("records layers with their tips and bases", async () => {
    const w = world();
    const id = await defineAll(w);
    const layers = w.repoT.layers(id);
    expect(layers.map((l) => l.branch)).toEqual(BRANCHES);
    expect(layers[1]!.baseSha).toBe(w.tip("a"));
    expect(layers[3]!.tipSha).toBe(w.tip("d"));
    expect(w.repoT.get(id)).toMatchObject({ trunk: "main", remote: "origin", repoSlug: "acme/app", name: "A → B → C → D" });
  });

  it("refuses too few, foreign, duplicate and already-stacked branches", async () => {
    const w = world();
    expect((await w.svc.define({ repoPath: w.repo, branches: ["a"], source: "mcp" })).ok).toBe(false);
    expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "main"], source: "mcp" })).ok).toBe(false);
    expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "a"], source: "mcp" })).ok).toBe(false);
    await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" });
    expect((await w.svc.define({ repoPath: w.repo, branches: ["b", "c"], source: "mcp" })).ok).toBe(false);
  });

  it("stacks a new branch only on the top", async () => {
    const w = world();
    const r = await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" });
    expect(w.svc.canStackOn(w.repo, "a").ok).toBe(false);
    expect(w.svc.canStackOn(w.repo, "b").ok).toBe(true);
    g(w.repo, "branch", "e", "b");
    const s = await w.svc.stackOn({ repoPath: w.repo, parentBranch: "b", branch: "e", featureId: null });
    expect(s).toMatchObject({ ok: true, stackId: r.stackId });
    expect(w.repoT.layers(r.stackId!).map((l) => l.branch)).toEqual(["a", "b", "e"]);
  });

  it("detects chains of Shipherd PRs", async () => {
    const w = world();
    for (const [i, b] of BRANCHES.entries()) {
      fake.prs.set(10 + i, { number: 10 + i, url: `https://github.com/acme/app/pull/${10 + i}`, state: "OPEN", isDraft: i > 0, title: b, body: "", base: i ? BRANCHES[i - 1]! : "main", head: b, headSha: null, labels: [] });
    }
    const ids = await w.svc.detect(w.repo);
    expect(ids).toHaveLength(1);
    const layers = w.repoT.layers(ids[0]!);
    expect(layers.map((l) => [l.branch, l.prNumber, l.state])).toEqual([["a", 10, "ready"], ["b", 11, "draft"], ["c", 12, "draft"], ["d", 13, "draft"]]);
    expect(await w.svc.detect(w.repo)).toEqual([]);
    // 用户删掉的栈不会被自动检测建回来
    expect(w.svc.remove(ids[0]!).ok).toBe(true);
    expect(await w.svc.detect(w.repo)).toEqual([]);
  });

  it("detects stacks on tick in a repo of a semi epic even with autoRebase off everywhere (BTL-247)", async () => {
    const w = world({ autoRebase: false });
    for (const [i, b] of BRANCHES.entries()) {
      fake.prs.set(10 + i, { number: 10 + i, url: `https://github.com/acme/app/pull/${10 + i}`, state: "OPEN", isDraft: i > 0, title: b, body: "", base: i ? BRANCHES[i - 1]! : "main", head: b, headSha: null, labels: [] });
    }
    w.deps.repos = () => [w.repo];
    await w.svc.tick();
    expect(w.repoT.list()).toEqual([]);
    w.deps.autoRebaseRepos = () => [w.repo];
    w.advance(24 * 3_600_000);
    await w.svc.tick();
    expect(w.repoT.list()).toHaveLength(1);
  });
});

describe.each<[string, StackRunMode | undefined]>([["--update-refs", undefined], ["per-layer fallback", "per_layer"]])("bottom merged (%s)", (_n, mode) => {
  it.each(["squash", "merge"] as const)("rebases the top three layers after a %s merge and opens the new bottom as a ready PR", async (how) => {
    const w = world({ mode });
    const id = await defineAll(w);
    const head = w.mergeOnHub("a", how);
    const old = w.tips(["b", "c", "d"]);
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);

    expect(w.repoT.get(id)!.mergeMethod).toBe(how);
    expect(shapes(w, ["b", "c", "d"])).toEqual([1, 2, 3].map((count) => ({ count, onTrunk: true })));
    const now = w.tips(["b", "c", "d"]);
    for (const i of [0, 1, 2]) expect(now[i]).not.toBe(old[i]);
    expect(w.remoteTips(["b", "c", "d"])).toEqual(now);
    const run = w.repoT.lastRun(id)!;
    expect(run).toMatchObject({ trigger: "bottom_merged", outcome: "rebased" });
    expect(run.detail.mergeMethod).toBe(how);
    expect(run.detail.pushed).toEqual(["b", "c", "d"]);
    // 备份引用留着
    expect(w.tips(run.detail.layers!.map((l) => l.backupRef!))).toEqual(run.detail.layers!.map((l) => l.oldTip));
    expect(w.external.filter((e) => e.kind === "force_push").map((e) => e.detail.target)).toEqual(["b", "c", "d"]);

    const create = fake.calls.find((c) => c.fn === "prCreate")!.args[0] as CreatePr;
    expect(create).toMatchObject({ base: "main", head: "b", draft: false, title: "B title b" });
    expect(create.body.indexOf("brief for b")).toBeLessThan(create.body.indexOf("b one"));
    expect(w.posted).toEqual(["https://github.com/acme/app/pull/100"]);
    const layers = w.repoT.layers(id);
    expect(layers.map((l) => l.state)).toEqual(["merged", "ready", "branch_only", "branch_only"]);
    expect(layers[1]!.prNumber).toBe(100);
  });
});

describe("StackService depth", () => {
  it("has no layer limit: a 40-layer stack is defined, and after the bottom merges every layer above is rebased (workstream R, K8)", async () => {
    const branches = Array.from({ length: 40 }, (_, i) => `l${String(i).padStart(2, "0")}`);
    const w = world({ mode: "per_layer", branches });
    const r = await w.svc.define({ repoPath: w.repo, branches, source: "mcp" });
    expect(r.ok).toBe(true);
    const head = w.mergeOnHub(branches[0]!, "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: branches[0]! }, w.repo);
    expect(chainShape(w, branches.slice(1))).toEqual(branches.slice(1).map((_, i) => ({ count: i + 1, onTrunk: true })));
    expect(w.repoT.lastRun(r.stackId!)).toMatchObject({ trigger: "bottom_merged", outcome: "rebased" });
    // 39 层逐层 rebase，上千个 git 进程：Windows CI 上通常 70 秒左右，负载高时到过 135 秒（BTL-240）
  }, process.platform === "win32" ? 240_000 : 120_000);
});

describe("StackService bottom merged during a run", () => {
  it("waits for the run in flight instead of promoting an un-rebased layer", async () => {
    const w = world();
    const id = await defineAll(w);
    const head = w.mergeOnHub("a", "squash");
    // tick 的 rebase 正在跑（还没看到合并）时 PR 合并了
    const ticking = w.svc.rebaseNow(id);
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    await ticking;
    expect(shape(w, "b")).toEqual({ count: 1, onTrunk: true });
    // 合并后自己又跑了一次（正在跑的那次已经把 b 挪到了新的 main 上时是 noop），然后才开 PR
    const last = w.repoT.lastRun(id)!;
    expect(last.trigger).toBe("bottom_merged");
    expect(["rebased", "noop"]).toContain(last.outcome);
    const create = fake.calls.find((c) => c.fn === "prCreate")!.args[0] as CreatePr;
    expect(create).toMatchObject({ base: "main", head: "b" });
    expect(w.remoteTip("b")).toBe(w.tip("b"));
  });
});

describe("StackService and the ticket workflow (BTL-273 review 11)", () => {
  type Gate = Awaited<ReturnType<NonNullable<StackServiceDeps["workflowGate"]>>>;
  function gated(w: World, gate: { now: Gate }) {
    const asked: { ticketKey: string; repoPath: string; branch: string }[] = [];
    w.deps.workflowGate = async (i) => (asked.push(i), gate.now);
    return asked;
  }

  it("doesn't open the new bottom PR while the workflow blocks it, and opens it once the workflow allows", async () => {
    const w = world();
    const id = await defineAll(w);
    const gate = { now: { mode: "blocked", reason: "pre-review" } as Gate };
    const asked = gated(w, gate);
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    expect(asked).toContainEqual({ ticketKey: "B", repoPath: w.repo, branch: "b" });
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    expect(w.repoT.layers(id).find((l) => l.branch === "b")).toMatchObject({ prNumber: null });
    gate.now = { mode: "open" };
    await w.svc.promoteBottom(w.repoT.get(id)!);
    expect((fake.calls.find((c) => c.fn === "prCreate")!.args[0] as CreatePr)).toMatchObject({ head: "b", draft: false });
    expect(w.repoT.layers(id).find((l) => l.branch === "b")).toMatchObject({ state: "ready" });
  });

  it("opens it as a draft when the workflow wants a draft, without the stack's do-not-review prefix", async () => {
    const w = world();
    const id = await defineAll(w);
    gated(w, { now: { mode: "draft" } });
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    const create = fake.calls.find((c) => c.fn === "prCreate")!.args[0] as CreatePr;
    expect(create).toMatchObject({ head: "b", draft: true });
    expect(create.title).not.toMatch(/^\[stack/);
    const b = w.repoT.layers(id).find((l) => l.branch === "b")!;
    expect(b).toMatchObject({ state: "ready", prNumber: expect.any(Number) });
    await w.svc.promoteBottom(w.repoT.get(id)!);
    await w.svc.tick();
    expect(fake.calls.filter((c) => c.fn === "prReady")).toEqual([]);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.fn === "prEditTitle")).toEqual([]);
  });

  it("a workflow draft stays promoted through rounds of reconciling: no flip back to a draft layer, no re-promotion, the PR isn't rewritten again", async () => {
    const w = world();
    const id = await defineAll(w);
    gated(w, { now: { mode: "draft" } });
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    const b = () => w.repoT.layers(id).find((l) => l.branch === "b")!;
    expect(b()).toMatchObject({ state: "ready", mode: "branch", workflowDraftAt: expect.any(Number) });
    const pr = b().prNumber!;
    expect(fake.prs.get(pr)).toMatchObject({ isDraft: true });
    const writes = () => fake.calls.filter((c) => ["prCreate", "prReady", "prEditTitle", "prEditBody", "prLabel", "prEditBase"].includes(c.fn)).length;
    const n = writes();
    for (let i = 0; i < 3; i++) {
      await w.svc.tick();
      await w.svc.detect(w.repo);
      await w.svc.promoteBottom(w.repoT.get(id)!);
      expect(b(), `round ${i}`).toMatchObject({ state: "ready", mode: "branch", draftSince: null, workflowDraftAt: expect.any(Number) });
    }
    expect(writes()).toBe(n);
    // session 按流程把 PR 改成可以 review：标记清掉，层还是 ready
    fake.prs.set(pr, { ...fake.prs.get(pr)!, isDraft: false });
    await w.svc.detect(w.repo);
    expect(b()).toMatchObject({ state: "ready", workflowDraftAt: null });
  });

  it("checks the workflow gate after live, and leaves it alone when the ticket closes while the gate is being asked", async () => {
    const w = world();
    const id = await defineAll(w);
    let closed = false;
    const owned = w.deps.owned;
    w.deps.owned = (r, br) => (closed && br === "b" ? null : owned(r, br));
    const asked: string[] = [];
    w.deps.workflowGate = async (i) => (asked.push(i.branch), (closed = true), { mode: "draft" });
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    expect(asked).toContain("b");
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    expect(w.repoT.layers(id).find((l) => l.branch === "b")).toMatchObject({ prNumber: null, workflowDraftAt: null });
    // 关掉的 ticket 不再问闸门、不提升
    asked.length = 0;
    await w.svc.promoteBottom(w.repoT.get(id)!);
    expect(asked).toEqual([]);
  });

  it("an existing stack draft loses its prefix but stays a draft when the workflow wants one", async () => {
    const w = world();
    const id = await defineAll(w);
    const [la, lb] = w.repoT.layers(id);
    fake.prs.set(1, { number: 1, url: "https://github.com/acme/app/pull/1", state: "OPEN", isDraft: false, title: "A", body: "", base: "main", head: "a", headSha: null, labels: [] });
    w.repoT.updateLayer(la!.id, { prNumber: 1, prUrl: "https://github.com/acme/app/pull/1", state: "ready" });
    expect(await w.svc.setLayerMode(lb!.id, "draft")).toEqual({ ok: true });
    gated(w, { now: { mode: "draft" } });
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    expect(fake.prs.get(100)).toMatchObject({ isDraft: true, base: "main", labels: [], title: "B title b" });
    expect(w.repoT.layer(lb!.id)).toMatchObject({ state: "ready" });
    expect(fake.calls.filter((c) => c.fn === "prReady")).toEqual([]);
  });

  it("doesn't mark an existing draft ready before the workflow allows it", async () => {
    const w = world();
    const id = await defineAll(w);
    const [la, lb] = w.repoT.layers(id);
    fake.prs.set(1, { number: 1, url: "https://github.com/acme/app/pull/1", state: "OPEN", isDraft: false, title: "A", body: "", base: "main", head: "a", headSha: null, labels: [] });
    w.repoT.updateLayer(la!.id, { prNumber: 1, prUrl: "https://github.com/acme/app/pull/1", state: "ready" });
    expect(await w.svc.setLayerMode(lb!.id, "draft")).toEqual({ ok: true });
    const gate = { now: { mode: "blocked", reason: "pre-review" } as Gate };
    gated(w, gate);
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    // base 照样改到 main（下面那层合了），但还是 draft
    expect(fake.prs.get(100)).toMatchObject({ isDraft: true, base: "main" });
    expect(w.repoT.layer(lb!.id)).toMatchObject({ state: "draft" });
    gate.now = { mode: "open" };
    await w.svc.promoteBottom(w.repoT.get(id)!);
    expect(fake.prs.get(100)).toMatchObject({ isDraft: false });
    expect(w.repoT.layer(lb!.id)).toMatchObject({ state: "ready" });
  });
});

describe("StackService draft layers", () => {
  it("opens drafts with the prefix, label and depends line, and promotes them when their turn comes", async () => {
    const w = world();
    const id = await defineAll(w);
    const [la, lb, lc] = w.repoT.layers(id);
    // 栈底开着 PR；b、c 开 draft
    fake.prs.set(1, { number: 1, url: "https://github.com/acme/app/pull/1", state: "OPEN", isDraft: false, title: "A", body: "", base: "main", head: "a", headSha: null, labels: [] });
    w.repoT.updateLayer(la!.id, { prNumber: 1, prUrl: "https://github.com/acme/app/pull/1", state: "ready" });
    expect((await w.svc.setLayerMode(la!.id, "draft")).ok).toBe(false);
    expect(await w.svc.setLayerMode(lb!.id, "draft")).toEqual({ ok: true });
    expect(await w.svc.setLayerMode(lc!.id, "draft")).toEqual({ ok: true });
    const b = fake.prs.get(100)!;
    expect(b).toMatchObject({ isDraft: true, base: "a", labels: ["stacked"] });
    expect(b.title).toMatch(/^\[stack 2\/4 · (勿 review|do not review)\] B title b$/);
    expect(b.body.split("\n")[0]).toMatch(/#1/);
    expect(fake.prs.get(101)!.body.split("\n")[0]).toMatch(/#100/);

    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    const nb = fake.prs.get(100)!;
    expect(nb).toMatchObject({ isDraft: false, base: "main", labels: [], title: "B title b" });
    expect(nb.body).toContain("brief for b");
    expect(nb.body.split("\n")[0]).not.toMatch(/#1\b/);
    expect(w.repoT.layer(lb!.id)).toMatchObject({ state: "ready", mode: "branch", draftSince: null });
    // c 仍是 draft，k/n 和依赖行跟着变：现在是 3/4，依赖 #100
    expect(fake.prs.get(101)!.title).toMatch(/^\[stack 3\/4 /);
    expect(fake.prs.get(101)!.body.split("\n")[0]).toMatch(/#100/);
  });

  it("demotes a draft back to a plain branch", async () => {
    const w = world();
    const id = await defineAll(w);
    const lc = w.repoT.layers(id)[2]!;
    await w.svc.setLayerMode(lc.id, "draft");
    expect(await w.svc.setLayerMode(lc.id, "branch")).toEqual({ ok: true });
    expect(fake.prs.get(100)!.state).toBe("CLOSED");
    expect(w.repoT.layer(lc.id)).toMatchObject({ mode: "branch", state: "branch_only", prNumber: null });
  });

  it("marks the draft it closed as closed by Shipherd, and only when it really closed it (BTL-270)", async () => {
    const w = world();
    const closed: string[] = [];
    w.deps.closedByShipherd = (url) => closed.push(url);
    const id = await defineAll(w);
    const lc = w.repoT.layers(id)[2]!;
    await w.svc.setLayerMode(lc.id, "draft");
    const url = w.repoT.layer(lc.id)!.prUrl;
    expect(url).toMatch(/\/pull\/100$/);
    await w.svc.setLayerMode(lc.id, "branch");
    expect(closed).toEqual([url]);

    // 对外动作开关关着、没关成：不记。
    let allowClose = true;
    const w2 = world({ allow: (k) => k !== "pr_open" || allowClose });
    const closed2: string[] = [];
    w2.deps.closedByShipherd = (u) => closed2.push(u);
    const id2 = await defineAll(w2);
    const l2 = w2.repoT.layers(id2)[2]!;
    await w2.svc.setLayerMode(l2.id, "draft");
    allowClose = false;
    expect((await w2.svc.setLayerMode(l2.id, "branch")).ok).toBe(false);
    expect(closed2).toEqual([]);
  });

  it("reminds about stale drafts", async () => {
    const w = world();
    const id = await defineAll(w);
    await w.svc.setLayerMode(w.repoT.layers(id)[2]!.id, "draft");
    expect(w.svc.notices().filter((n) => n.reason === "draft_stale")).toEqual([]);
    w.advance(15 * 24 * 3600_000);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "draft_stale", branch: "c", days: 15, prNumber: 100, ticketKey: "C" }));
  });
});

describe("StackService switches", () => {
  it("does not touch branches with autoRebase off", async () => {
    const w = world({ autoRebase: false });
    const id = await defineAll(w);
    const before = w.tips(BRANCHES);
    expect((await w.svc.rebaseNow(id)).ok).toBe(false);
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "u1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    w.pushMain("m.txt", "m\n");
    w.advance(10 * 60_000);
    await w.svc.tick();
    expect(w.tips(BRANCHES)).toEqual(before);
    expect(w.repoT.layers(id)[0]!.state).toBe("merged");
    expect(w.external.filter((e) => e.kind === "force_push")).toEqual([]);
  });

  it("lets an epic's own automation level decide autoRebase from the unmerged layers' tickets (BTL-247)", async () => {
    const w = world({ autoRebase: false });
    const id = await defineAll(w);
    const seen: (string | null)[][] = [];
    let level: "semi" | "manual" | null = "semi";
    w.deps.overlay = (base, keys) => (seen.push(keys), level === null ? base : { ...base, autoRebase: level === "semi" });
    expect(w.svc.policyOf(w.repoT.get(id)!).autoRebase).toBe(true);
    expect(seen.at(-1)).toEqual(["A", "B", "C", "D"]);
    level = "manual";
    expect(w.svc.policyOf(w.repoT.get(id)!).autoRebase).toBe(false);
    w.deps.overlay = () => {
      throw new Error("boom");
    };
    expect(w.svc.policyOf(w.repoT.get(id)!).autoRebase).toBe(false);
  });

  it("rebases locally but neither pushes nor opens PRs with the outward switches off, then catches up", async () => {
    let on = false;
    const w = world({ allow: () => on });
    const id = await defineAll(w);
    const oldRemote = w.remoteTip("b");
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "u1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    expect(shape(w, "b")).toEqual({ count: 1, onTrunk: true });
    expect(w.remoteTip("b")).toBe(oldRemote);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    const lr = w.repoT.lastRun(id)!;
    expect(lr.detail.unpushed).toEqual(["b", "c", "d"]);
    expect(w.repoT.layers(id)[1]).toMatchObject({ state: "branch_only", remoteOkSha: oldRemote });
    // 再改一次（layer_commits）：远端还停在 Shipherd 上次替换掉的提交，照样能改
    g(w.repo, "checkout", "-q", "c");
    commit(w.repo, "c2.txt", "c2\n", "c two");
    g(w.repo, "checkout", "-q", "main");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "layer_commits", outcome: "rebased" });
    // 开关打开后：下一次跑会推上去，再开 PR
    on = true;
    await w.svc.rebaseNow(id);
    await w.svc.tick();
    expect(w.remoteTip("b")).toBe(w.tip("b"));
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toHaveLength(1);
  });
});

describe("StackService per-ticket switches (BTL-247)", () => {
  it("catches up pushes and the bottom PR when only the layers' tickets are allowed", async () => {
    let on = false;
    // 全局关着；只有带 ticket 的判断（epic 档位盖上去的）放行。
    const w = world({ policy: { dailyRebase: false }, allow: (_k, scope) => on && !!scope?.ticketKey });
    const id = await defineAll(w);
    const oldRemote = w.remoteTip("b");
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "u1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    expect(w.remoteTip("b")).toBe(oldRemote);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    on = true;
    w.advance(10 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)?.trigger).toBe("bottom_merged");
    expect(w.remoteTip("b")).toBe(w.tip("b"));
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toHaveLength(1);
  });
});

describe("StackService triggers", () => {
  it("rebases the whole stack once a day and keeps it current", async () => {
    const w = world({ policy: { rebaseOnMainUpdate: false } });
    const id = await defineAll(w);
    await w.svc.tick(); // 今天的第一次：没东西可做
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "daily", outcome: "noop" });
    w.pushMain("m.txt", "m\n");
    w.advance(10 * 60_000);
    await w.svc.tick();
    expect(shape(w, "a")).toEqual({ count: 1, onTrunk: false }); // 同一天不再跑
    w.advance(24 * 3600_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "daily", outcome: "rebased" });
    expect(shapes(w, BRANCHES)).toEqual([1, 2, 3, 4].map((count) => ({ count, onTrunk: true })));
  });

  it("follows main when it moves", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("m.txt", "m\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "rebased" });
    expect(shape(w, "d")).toEqual({ count: 4, onTrunk: true });
  });

  it("fetches and adds its temporary worktree only while holding the repo lock (BTL-264)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("m.txt", "m\n");
    let release: (() => void) | undefined;
    const held = repoLocks.run(await repoLockKey(w.repo), () => new Promise<void>((r) => (release = r)), "test holder");
    while (!release) await new Promise((r) => setImmediate(r));
    let finished = false;
    const t = w.svc.tick().then(() => (finished = true));
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10));
    expect(finished).toBe(false);
    expect(w.repoT.lastRun(id)?.trigger).not.toBe("main_updated");
    release();
    await held;
    await t;
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "rebased" });
  });

  it("defers when a layer is checked out somewhere Shipherd does not manage and collapses repeats", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const wt = join(tempDir(), "wt");
    g(w.repo, "worktree", "add", "-q", wt, "c");
    const before = w.tips(BRANCHES);
    w.pushMain("m.txt", "m\n");
    await w.svc.tick();
    await w.svc.rebaseNow(id);
    expect(w.tips(BRANCHES)).toEqual(before);
    const runs = w.repoT.runs(id);
    expect(runs[0]).toMatchObject({ outcome: "deferred" });
    expect(runs[0]!.detail.repeats).toBe(2);
    expect(runs.filter((r) => r.outcome === "deferred")).toHaveLength(1);
    w.advance(25 * 3600_000);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "stuck", branch: "a" }));
  });

  it("defers while review comments are being checked or the merge gate is held", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.deps.gateHeld = (_r, b) => b === "b";
    w.pushMain("m.txt", "m\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred" });
    expect(w.repoT.lastRun(id)!.reason).toMatch(/merge gate/);
  });

  it("sends a conflict to that layer's session once and leaves every branch alone", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    const before = w.tips(BRANCHES);
    await w.svc.tick();
    expect(w.tips(BRANCHES)).toEqual(before);
    const run = w.repoT.lastRun(id)!;
    expect(run).toMatchObject({ outcome: "conflict" });
    expect(run.detail.conflict).toMatchObject({ branch: "b", files: ["b.txt"] });
    expect(w.delivered).toHaveLength(1);
    expect(w.delivered[0]!.ticketKey).toBe("B");
    expect(w.delivered[0]!.text).toContain("git -c rerere.enabled=false rebase --onto");
    // 强推命令锁定交出去时远端的完整 sha（BTL-278）
    const remoteB = w.remoteTips(["b"])[0];
    expect(remoteB).toMatch(/^[0-9a-f]{40}$/);
    expect(w.delivered[0]!.text).toContain(`--force-with-lease=refs/heads/b:${remoteB} --force-if-includes origin HEAD:refs/heads/b`);
    await w.svc.rebaseNow(id);
    expect(w.delivered).toHaveLength(1);
    expect(w.svc.notices().filter((n) => n.reason === "conflict")).toEqual([]);
    expect(g(w.repo, "for-each-ref", "refs/heads/shipherd-stack/")).toBe("");
    expect(g(w.repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("doesn't hand out a force push over a reviewer's commit: auto asks first, and the confirmed handoff has no push command (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    // reviewer 在 GitHub 上往 b 推了一个 suggestion（本地 b 没有）
    g(w.hub, "fetch", "-q", "origin");
    g(w.hub, "checkout", "-q", "-B", "b", "origin/b");
    commit(w.hub, "suggestion.txt", "s\n", "Apply suggestion");
    g(w.hub, "push", "-q", "origin", "b");
    const x = g(w.hub, "rev-parse", "HEAD");
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm", detail: { confirm: { why: "remote_ahead", branches: ["b"], push: true, toSession: true } } });
    expect(w.delivered).toEqual([]);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "confirm", detail: "remote_ahead", branches: ["b"], push: true, toSession: true }));
    // 用户确认：交给 session，但不给推送命令
    await w.svc.rebaseNow(id);
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "conflict" });
    expect(w.delivered).toHaveLength(1);
    expect(w.delivered[0]!.text).not.toContain("--force-with-lease");
    expect(w.delivered[0]!.text).toContain(x.slice(0, 7));
    expect(w.delivered[0]!.text).toMatch(/先不要推/);
    expect(g(w.remote, "rev-parse", "b")).toBe(x);
  });

  it("the remote-ahead confirm records that pushing is off and conflicts stay with the user, for its text (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false, conflictToSession: false }, allow: (k) => k !== "force_push" });
    const id = await defineAll(w);
    g(w.hub, "fetch", "-q", "origin");
    g(w.hub, "checkout", "-q", "-B", "b", "origin/b");
    commit(w.hub, "suggestion.txt", "s\n", "Apply suggestion");
    g(w.hub, "push", "-q", "origin", "b");
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm", detail: { confirm: { why: "remote_ahead", push: false, toSession: false } } });
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "confirm", detail: "remote_ahead", push: false, toSession: false }));
  });

  it("a resent conflict keeps the lease it was handed with, even after the remote moved (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    vi.mocked(w.deps.deliver).mockResolvedValueOnce(false);
    const remoteB = w.remoteTips(["b"])[0]!;
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "conflict", detail: { conflict: { lease: { remote: "origin", sha: remoteB, ahead: false } } } });
    // 送出去之前 reviewer 推了提交，Shipherd 也 fetch 到了
    g(w.hub, "fetch", "-q", "origin");
    g(w.hub, "checkout", "-q", "-B", "b", "origin/b");
    commit(w.hub, "suggestion.txt", "s\n", "Apply suggestion");
    g(w.hub, "push", "-q", "origin", "b");
    g(w.repo, "fetch", "-q", "origin");
    await w.svc.sessionStopped("B");
    expect(w.delivered).toHaveLength(1);
    // 还是锁交出去时的那个 sha：照着推会被拒，不会冲掉 reviewer 的提交
    expect(w.delivered[0]!.text).toContain(`--force-with-lease=refs/heads/b:${remoteB} `);
  });

  it("after the session follows the conflict instructions, the next run carries on from its resolution", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "conflict" });
    const cmd = /git -c rerere\.enabled=false rebase --onto (\S+) (\S+)/.exec(w.delivered[0]!.text)!;
    // session 在自己的 worktree 里照做、解决冲突（这里做完把 worktree 拿掉，免得算成 Shipherd 不管的检出）
    const wt = join(tempDir(), "wt-b");
    g(w.repo, "worktree", "add", "-q", wt, "b");
    try {
      g(wt, "rebase", "-q", "--onto", cmd[1]!, cmd[2]!);
    } catch {
      writeFileSync(join(wt, "b.txt"), "b\n");
      g(wt, "add", "b.txt");
      execFileSync("git", ["rebase", "--continue"], { cwd: wt, stdio: "ignore", env: { ...process.env, GIT_EDITOR: "true" } });
    }
    g(wt, "push", "-q", "--force-with-lease", "origin", "b");
    g(w.repo, "worktree", "remove", "--force", wt);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "layer_commits", outcome: "rebased" });
    expect(shapes(w, ["b", "c", "d"])).toEqual([2, 3, 4].map((count) => ({ count, onTrunk: true })));
    expect(w.repoT.layers(id).map((l) => l.conflictKey)).toEqual([null, null, null, null]);
    expect(w.svc.notices().filter((n) => n.reason === "conflict")).toEqual([]);
    // 两次整栈 rebase 加一次解冲突，全是真 git 调用：Windows CI 上贴着 30 秒的默认上限，放宽到 120 秒
  }, 120_000);

  it("tells the session not to push when Force push is off", async () => {
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" });
    await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.delivered[0]!.text).not.toContain("git push");
  });

  it("shows the conflict on the Now page when it should not go to the session", async () => {
    const w = world({ policy: { dailyRebase: false, conflictToSession: false } });
    await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.delivered).toEqual([]);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "conflict", branch: "b", files: ["b.txt"], ticketKey: "B" }));
  });

  it("warns when the bottom falls behind main", async () => {
    const w = world({ autoRebase: false, policy: { behindCommits: 2 } });
    await defineAll(w);
    for (const f of ["x", "y", "z"]) w.pushMain(`${f}.txt`, `${f}\n`);
    await w.svc.tick();
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "behind", branch: "a", commits: 3 }));
  });

  it("folds fixup commits in with autosquash", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    await w.svc.tick();
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b-fix.txt", "fix\n", "fixup! b one");
    g(w.repo, "checkout", "-q", "main");
    await w.svc.tick(); // layer_commits：b 有新提交，先把上面的层接上去
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "layer_commits", outcome: "rebased" });
    await w.svc.tick(); // 栈是新的、有 fixup：autosquash
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "autosquash", outcome: "rebased" });
    expect(g(w.repo, "log", "--format=%s", "main..b")).toBe("b one\na one");
    expect(g(w.repo, "log", "--format=%s", "main..d")).toBe("d one\nc one\nb one\na one");
  });

  it("tries an autosquash that changes nothing only once", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    await w.svc.tick();
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b-fix.txt", "fix\n", "fixup! something outside the stack");
    g(w.repo, "checkout", "-q", "main");
    for (let n = 0; n < 4; n++) await w.svc.tick();
    expect(w.repoT.runs(id, 50).filter((r) => r.trigger === "autosquash")).toHaveLength(1);
  });

  it("does not autosquash while comments are being checked", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.repoT.updateLayer(w.repoT.layers(id)[1]!.id, { prUrl: "pr-b" });
    w.deps.awaitingCheck = (u) => u === "pr-b";
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b-fix.txt", "fix\n", "fixup! b one");
    g(w.repo, "checkout", "-q", "main");
    await w.svc.tick();
    await w.svc.tick();
    expect(g(w.repo, "log", "--format=%s", "main..b")).toBe("fixup! b one\nb one\na one");
  });
});

describe("StackService restore", () => {
  it("puts every branch back from the backups of the last rebase", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const before = w.tips(BRANCHES);
    w.pushMain("m.txt", "m\n");
    await w.svc.tick();
    expect(w.tips(BRANCHES)).not.toEqual(before);
    expect(await w.svc.restore(id)).toEqual({ ok: true });
    expect(w.tips(BRANCHES)).toEqual(before);
    expect(BRANCHES.map(w.remoteTip)).toEqual(before);
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "restore", outcome: "restored" });
    expect((await w.svc.restore(id)).ok).toBe(false);
  });

  it("addresses a layer's mail by ticket, repository and branch: the same ticket and branch in another repository is another letter (BTL-278)", async () => {
    // 同一个 ticket 跨两个仓库、分支同名
    const repos = [
      { id: 1, repoPath: "/w/api", branch: "feature/X-1" },
      { id: 2, repoPath: "/w/web", branch: "feature/X-1" },
    ];
    const same = (a: string, b: string) => a === b;
    const web = { ticketKey: "X-1", ticketRepoId: null, repoPath: "/w/web", branch: "feature/X-1" };
    expect(stackMailRepoIdOf(web, repos, same)).toBe(2);
    expect(stackMailRepoIdOf({ ...web, repoPath: "/w/other" }, repos, same)).toBeNull();
    expect(stackMailRepoIdOf({ ...web, ticketRepoId: 1 }, repos, same)).toBe(1);
    // 一边的新信、撤回用的 ref 和另一边的不一样
    expect(stackMailRef(web, 1)).not.toBe(stackMailRef(web, 2));
    expect(stackMailRef(web, 1, "verify")).not.toBe(stackMailRef(web, 2, "verify"));
    expect(stackMailRef(web, 1)).not.toBe(stackMailRef(web, 1, "verify"));
    // 栈服务递信时带上自己的仓库
    const w = world({ policy: { dailyRebase: false } });
    await defineAll(w);
    w.pushMain("m.txt", "m\n");
    await w.svc.tick();
    expect(vi.mocked(w.deps.deliver).mock.calls.map((c) => c[0].repoPath)).toEqual(expect.arrayContaining([w.repo]));
    expect(vi.mocked(w.deps.deliver).mock.calls.every((c) => c[0].repoPath === w.repo)).toBe(true);
  });

  it("withdraws the verify requests of the rewrite it undoes (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("m.txt", "m\n");
    await w.svc.tick();
    expect(w.verify.map((v) => v.ticketKey)).toEqual(["A", "B", "C", "D"]);
    expect(w.verifyWithdrawn).toEqual([]);
    expect(await w.svc.restore(id)).toEqual({ ok: true });
    expect(w.verifyWithdrawn).toEqual(["A:a", "B:b", "C:c", "D:d"]);
  });

  it("deletes backups after 30 days", async () => {
    const w = world({ policy: { dailyRebase: false } });
    await defineAll(w);
    w.pushMain("m.txt", "m\n");
    await w.svc.tick();
    expect(g(w.repo, "for-each-ref", "refs/shipherd/stack-backup/")).not.toBe("");
    w.advance(31 * 24 * 3600_000);
    await w.svc.daily();
    expect(g(w.repo, "for-each-ref", "refs/shipherd/stack-backup/")).toBe("");
  });

  it("runs the daily job once a day and retries a failure after 30 minutes", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const jobs = new JobsRepo(w.db);
    w.deps.jobs = jobs;
    const daily = vi.spyOn(w.svc, "daily");
    expect(await w.svc.dailyJob()).toBe(true);
    expect(await w.svc.dailyJob()).toBe(false);
    expect(jobs.get(JOB_STACKS_DAILY).lastStatus).toBe("ok");
    w.advance(24 * 3600_000);
    daily.mockRejectedValueOnce(new Error("boom"));
    expect(await w.svc.dailyJob()).toBe(true);
    expect(jobs.get(JOB_STACKS_DAILY)).toMatchObject({ lastStatus: "failed", lastError: "boom" });
    w.advance(10 * 60_000);
    expect(await w.svc.dailyJob()).toBe(false);
    w.advance(25 * 60_000);
    expect(await w.svc.dailyJob()).toBe(true);
    expect(daily).toHaveBeenCalledTimes(3);
  });
});

describe("StackService for other workstreams", () => {
  it("adds a stack note to review comments on a layer", async () => {
    const w = world();
    const id = await defineAll(w);
    w.repoT.updateLayer(w.repoT.layers(id)[1]!.id, { prUrl: "https://github.com/acme/app/pull/7", prNumber: 7 });
    const note = w.svc.stackNote("https://github.com/acme/app/pull/7", "b");
    expect(note).toMatch(/2\/4/);
    expect(note).toContain("--fixup");
    expect(w.svc.stackNote("https://github.com/acme/app/pull/9", "zzz")).toBeNull();
  });

  it("stackBelow names the nearest unmerged layer below, for the turn board (UI redesign layer 1)", async () => {
    const w = world();
    const id = await defineAll(w);
    const layers = w.repoT.layers(id);
    w.repoT.updateLayer(layers[2]!.id, { prUrl: "https://github.com/acme/app/pull/8", prNumber: 8 });
    expect(w.svc.stackBelow("https://github.com/Acme/App/pull/8", layers[2]!.branch)).toBe(layers[1]!.branch);
    w.repoT.updateLayer(layers[1]!.id, { state: "merged" });
    expect(w.svc.stackBelow("https://github.com/acme/app/pull/8", layers[2]!.branch)).toBe(layers[0]!.branch);
    w.repoT.updateLayer(layers[0]!.id, { state: "merged" });
    expect(w.svc.stackBelow("https://github.com/acme/app/pull/8", layers[2]!.branch)).toBeNull();
    expect(w.svc.stackBelow("https://github.com/acme/app/pull/1", layers[0]!.branch)).toBeNull();
    expect(w.svc.stackBelow("https://github.com/acme/app/pull/9", "zzz")).toBeNull();
  });

  it("stackBelow by branch name alone only matches a layer with no PR yet, in the same repo", async () => {
    const w = world();
    const id = await defineAll(w);
    const layers = w.repoT.layers(id);
    // 还没记 PR 的层：同仓库按分支兜底
    expect(w.svc.stackBelow("https://github.com/acme/app/pull/8", layers[2]!.branch)).toBe(layers[1]!.branch);
    // 多仓库 ticket 在别的仓库起了同名分支：不在栈里
    expect(w.svc.stackBelow("https://github.com/acme/other/pull/3", layers[2]!.branch)).toBeNull();
    // 这一层已经记了别的 PR：同名分支的另一个 PR 不是它
    w.repoT.updateLayer(layers[2]!.id, { prUrl: "https://github.com/acme/app/pull/8", prNumber: 8 });
    expect(w.svc.stackBelow("https://github.com/acme/app/pull/30", layers[2]!.branch)).toBeNull();
  });

  it("posts the stack overview as an issue only when asked to", async () => {
    const w = world({ policy: { overview: "issue", dailyRebase: false } });
    await defineAll(w);
    await w.svc.tick();
    expect(fake.calls.filter((c) => c.fn === "issueCreate")).toHaveLength(1);
    await w.svc.tick();
    expect(fake.calls.filter((c) => c.fn.startsWith("issue"))).toHaveLength(1);
  });

  it("builds the progress view", async () => {
    const w = world();
    const id = await defineAll(w);
    const v = await w.svc.view({ featureId: null });
    expect(v.stacks).toHaveLength(1);
    expect(v.stacks[0]).toMatchObject({ id, autoRebase: true, layers: [{ branch: "a", ticketTitle: "title a" }, {}, {}, {}] });
  });
});
