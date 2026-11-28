// StackService：改写分支之前的守卫（上半：读 review PR、fork 远端、draft 归属、过期的冲突投递）。
// BTL-281：原来和别的组一起在 stack-service.test.ts 里，按 describe 拆开好让它们分到不同 worker 并行跑；夹具在 stack-service.fixture.ts。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseRemoteSlug } from "../../shared/repo-slug";
import { tempDir } from "../test-utils";
import type { PrSnapshot } from "./gh-stack";
import { T } from "./pr-text";
import { reasonKey, remoteKind } from "./stack-service";
import { g, commit, BRANCHES, world, type World, chainShape, defineAll, openPr } from "./stack-service.fixture";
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

describe("StackService guards before rewriting branches (BTL-278)", () => {
  it.each(["mcp", "ticket", "detected"] as const)("reads the open review PR of a %s stack and asks before rewriting that layer", async (source) => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    let id: number;
    if (source === "detected") {
      openPr(2, "b", "a", true);
      id = (await w.svc.detect(w.repo))[0]!;
    } else if (source === "ticket") {
      id = (await w.svc.stackOn({ repoPath: w.repo, parentBranch: "a", branch: "b", featureId: null })).stackId!;
    } else {
      id = (await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" })).stackId!;
    }
    expect(w.repoT.layers(id)[0]).toMatchObject({ state: "ready", mode: "branch", prNumber: 1 });
    w.pushMain("x.txt", "x\n");
    const local = w.tips(["a", "b"]);
    const remote = w.remoteTips(["a", "b"]);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm" });
    expect(w.tips(["a", "b"])).toEqual(local);
    expect(w.remoteTips(["a", "b"])).toEqual(remote);
    expect(w.external.filter((e) => e.kind === "force_push")).toEqual([]);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "confirm", branch: "a", prNumber: 1, detail: "ready_pr" }));
    // 不每分钟再问一次
    for (let n = 0; n < 3; n++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.repoT.runs(id, 10)).toHaveLength(1);
    // 用户确认：手动 rebase 才改写、推上去
    expect((await w.svc.rebaseNow(id)).ok).toBe(true);
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", outcome: "rebased" });
    expect(w.remoteTips(["a", "b"])).toEqual(w.tips(["a", "b"]));
    expect(w.svc.notices().filter((n) => n.reason === "confirm")).toEqual([]);
  });

  it("records who confirmed: a click in the app or the coordinator's stack_rebase", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    const id = (await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" })).stackId!;
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    const asked = w.repoT.lastRun(id)!;
    expect(asked.outcome).toBe("needs_confirm");
    expect((await w.svc.rebaseNow(id, "coordinator")).ok).toBe(true);
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", outcome: "rebased", detail: { actor: "coordinator", confirms: asked.id } });
    // 没有等确认的时候点「马上 rebase」：记下是谁点的，但不算确认了什么
    w.pushMain("y.txt", "y\n");
    expect((await w.svc.rebaseNow(id)).ok).toBe(true);
    expect(w.repoT.lastRun(id)!.detail).toMatchObject({ actor: "user" });
    expect(w.repoT.lastRun(id)!.detail.confirms).toBeUndefined();
  });

  it("drops the confirm notice once the layer is no longer under review, and the next auto run goes ahead", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    const id = (await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" })).stackId!;
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "confirm" }));
    // PR 转回 draft：读到的层状态变了
    fake.prs.get(1)!.isDraft = true;
    await w.svc.detect(w.repo);
    expect(w.repoT.layers(id)[0]!.state).toBe("draft");
    expect(w.svc.notices().filter((n) => n.reason === "confirm")).toEqual([]);
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.remoteTips(["a", "b"])).toEqual(w.tips(["a", "b"]));
  });

  it("a manual confirm still runs the checks before the force push, even when the PRs can't be read", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    const id = (await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" })).stackId!;
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)!.outcome).toBe("needs_confirm");
    // 别人刚往 a 的 PR 推了一个提交：手动确认也不能盖掉它；GitHub 读不到也一样（手动跑不因此推迟，git 上的检查照做）
    g(w.hub, "fetch", "-q", "origin");
    g(w.hub, "checkout", "-q", "-B", "a", "origin/a");
    g(w.hub, "commit", "-q", "--allow-empty", "-m", "reviewer fix");
    g(w.hub, "push", "-q", "origin", "a");
    const theirs = w.remoteTip("a");
    const gh = await import("./gh-stack");
    for (const unreadable of [true, false]) {
      if (unreadable) vi.mocked(gh.openPrs).mockResolvedValueOnce(null);
      await w.svc.rebaseNow(id);
      expect(w.remoteTip("a")).toBe(theirs);
      expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", reason: "the remote a has commits that are not local" });
    }
  });

  it("a manual run goes ahead when the open PRs can't be read; an automatic one waits (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    vi.mocked(gh.openPrs).mockResolvedValue(null);
    try {
      w.pushMain("x.txt", "x\n");
      const before = w.tips(BRANCHES);
      await w.svc.tick();
      expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringMatching(/^can't read the open PRs/) });
      expect(w.tips(BRANCHES)).toEqual(before);
      await w.svc.rebaseNow(id);
      expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", outcome: "rebased" });
      expect(chainShape(w, BRANCHES).every((x) => x.onTrunk)).toBe(true);
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });

  it("backs off while the open PRs can't be read: 5 minutes, doubling, at most an hour; a manual run still tries", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    let calls = 0;
    vi.mocked(gh.openPrs).mockImplementation(async () => (calls++, null));
    w.deps.slugOf = async () => "acme/app";
    w.repoT.updateStack(id, { repoSlug: "acme/app" });
    try {
      w.pushMain("x.txt", "x\n");
      await w.svc.tick();
      expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringMatching(/^can't read the open PRs/) });
      const tries = () => calls;
      const at: number[] = [];
      // 一分钟一个 tick，跑三个小时：每次读不到都等更久
      for (let m = 1; m <= 180; m++) {
        const before = tries();
        w.advance(60_000);
        await w.svc.tick();
        if (tries() > before) at.push(m);
      }
      const gaps = at.map((m, k) => m - (k === 0 ? 0 : at[k - 1]!));
      expect(gaps.slice(0, 4)).toEqual([5, 10, 20, 40]);
      expect(Math.max(...gaps)).toBe(60);
      expect(w.repoT.lastRun(id)!.detail.repeats).toBe(at.length + 1);
      const before = tries();
      await w.svc.rebaseNow(id);
      expect(tries()).toBeGreaterThan(before);
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });

  it("finds the layer's PR even when the repo has more open PRs than one page holds", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    for (let n = 0; n < 200; n++) openPr(1000 + n, `other-${n}`, "main", false);
    const id = (await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" })).stackId!;
    expect(w.repoT.layers(id)[0]).toMatchObject({ state: "ready", prNumber: 1 });
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm" });
    // 逐层查也查不到：不改写
    const gh = await import("./gh-stack");
    vi.mocked(gh.openPrsForHeads).mockResolvedValueOnce(null);
    w.pushMain("y.txt", "y\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringMatching(/^can't read the open PRs/) });
  });

  it("asks before handing a conflict on a layer under review to its session", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    openPr(2, "b", "a", false);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm", detail: { confirm: { why: "ready_pr" } } });
    expect(w.repoT.lastRun(id)!.detail.confirm!.branches).toContain("b");
    expect(w.delivered).toEqual([]);
    expect(w.repoT.layers(id)[1]!.conflictKey).toBeNull();
    // 确认了就交给 session
    await w.svc.rebaseNow(id);
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", outcome: "conflict" });
    expect(w.delivered).toHaveLength(1);
  });

  it("asks before handing a conflict over when a ready layer below it is rewritten", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    const id = await defineAll(w);
    expect(w.repoT.layers(id)[0]).toMatchObject({ state: "ready", prNumber: 1 });
    // main 动了：a 被挪到新 main 上（要改写），b 冲突
    w.pushMain("b.txt", "main's b\n");
    const remote = w.remoteTips(BRANCHES);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm", detail: { confirm: { why: "ready_pr" } } });
    expect(w.repoT.lastRun(id)!.detail.confirm!.branches).toContain("a");
    expect(w.delivered).toEqual([]);
    expect(w.remoteTips(BRANCHES)).toEqual(remote);
  });

  it("hands a conflict to its session when the ready layer below it is not rewritten", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    const id = await defineAll(w);
    expect(w.repoT.layers(id)[0]).toMatchObject({ state: "ready", prNumber: 1 });
    // a 的作者推了 review 修改（a 还在 main 上），b 叠上去冲突：a 不会被改写，冲突直接交给 b
    g(w.repo, "checkout", "-q", "a");
    commit(w.repo, "b.txt", "a's b\n", "a review fix");
    g(w.repo, "checkout", "-q", "--detach");
    const a = w.tip("a");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "conflict", detail: { conflict: { branch: "b" } } });
    expect(w.delivered.map((d) => d.ticketKey)).toEqual(["B"]);
    expect(w.tip("a")).toBe(a);
  });

  it("retries a failed run after a while even when nothing changed (a git timeout is not a verdict)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    g(w.repo, "fetch", "-q", "origin");
    const stack = w.repoT.get(id)!;
    const inputs = await (w.svc as unknown as { inputsOf(s: typeof stack): Promise<string> }).inputsOf(stack);
    const runId = w.repoT.startRun(id, "main_updated", "update_refs");
    w.repoT.finishRun(runId, { outcome: "failed", reason: "git rebase timed out", detail: { inputs } });
    await w.svc.tick();
    expect(w.repoT.lastRun(id)!.id).toBe(runId);
    w.advance(61 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
  });

  it("backs off when the same failure repeats on the same inputs", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    g(w.repo, "fetch", "-q", "origin");
    const stack = w.repoT.get(id)!;
    const inputs = await (w.svc as unknown as { inputsOf(s: typeof stack): Promise<string> }).inputsOf(stack);
    for (let n = 0; n < 2; n++) {
      const r = w.repoT.startRun(id, "main_updated", "update_refs");
      w.repoT.finishRun(r, { outcome: "failed", reason: "conflict markers left in a.txt", detail: { inputs } });
    }
    const last = w.repoT.lastRun(id)!.id;
    // 连着两次：等两小时
    w.advance(61 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)!.id).toBe(last);
    w.advance(60 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
  });

  it("caps the back-off at a day, and starts over at an hour when the failure changes", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    g(w.repo, "fetch", "-q", "origin");
    const stack = w.repoT.get(id)!;
    const inputs = await (w.svc as unknown as { inputsOf(s: typeof stack): Promise<string> }).inputsOf(stack);
    const fail = (reason: string): number => {
      const r = w.repoT.startRun(id, "main_updated", "update_refs");
      w.repoT.finishRun(r, { outcome: "failed", reason, detail: { inputs } });
      return r;
    };
    // 同一个原因连着 8 次（2^7 小时远超一天）：等满一天就重试；原因里的 run 目录号不同也算同一个原因
    for (let n = 0; n < 8; n++) fail(`git worktree add failed: /tmp/work/run-${100 + n} already exists`);
    let last = w.repoT.lastRun(id)!.id;
    w.advance(23 * 3600_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)!.id).toBe(last);
    w.advance(3600_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    // 换了原因：从一小时重新算
    w.pushMain("y.txt", "y\n");
    g(w.repo, "fetch", "-q", "origin");
    // 和上面一样让下一次 tick 去对 trunk（fetch 已经手动做过）
    w.repoT.updateStack(id, { trunkSha: null });
    const s2 = w.repoT.get(id)!;
    const inputs2 = await (w.svc as unknown as { inputsOf(s: typeof s2): Promise<string> }).inputsOf(s2);
    for (const reason of ["git rebase timed out", "git rebase timed out", "conflict markers left in a.txt"]) {
      const r = w.repoT.startRun(id, "main_updated", "update_refs");
      w.repoT.finishRun(r, { outcome: "failed", reason, detail: { inputs: inputs2 } });
    }
    last = w.repoT.lastRun(id)!.id;
    w.advance(59 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)!.id).toBe(last);
    w.advance(2 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
  });

  it.each([
    ["a github.com remote", true],
    ["a remote on another host", false],
  ])("without a known slug, an unreadable PR list on %s defers: %s", async (_label, github) => {
    const w = world({ policy: { dailyRebase: false } });
    w.deps.slugOf = async () => null;
    if (github) {
      // remote 写成 github.com 的地址，git 照旧走本地的 bare 仓库
      g(w.repo, "remote", "set-url", "origin", "https://github.com/acme/app.git");
      g(w.repo, "config", `url.${w.remote}.insteadOf`, "https://github.com/acme/app.git");
    }
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    vi.mocked(gh.openPrs).mockResolvedValue(null);
    try {
      const id = await defineAll(w);
      w.pushMain("x.txt", "x\n");
      await w.svc.tick();
      if (github) expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringMatching(/^can't read the open PRs/) });
      else expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });

  it("in a fork workflow reads the layers' PRs on upstream, by head repository; a same-named branch in someone else's fork is not ours (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    // origin 是自己的 fork（git 照旧走本地的 bare 仓库），PR 开在 upstream（acme/app）上
    g(w.repo, "remote", "set-url", "origin", "https://github.com/me/app.git");
    g(w.repo, "config", `url.${w.remote}.insteadOf`, "https://github.com/me/app.git");
    w.deps.slugOf = async () => "me/app";
    w.deps.remoteSlugs = async () => ["me/app", "acme/app"];
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    const up: PrSnapshot[] = [
      { ...openPr(5, "b", "a", false), url: "https://github.com/acme/app/pull/5", crossRepo: true, headRepo: "me/app" },
      { ...openPr(6, "c", "b", false), url: "https://github.com/acme/app/pull/6", crossRepo: true, headRepo: "someone/app" },
    ];
    fake.prs.clear();
    let upstreamOk = true;
    const seen: (string | null)[] = [];
    vi.mocked(gh.openPrs).mockImplementation(async (_c, slug) => (seen.push(slug), slug === "acme/app" ? (upstreamOk ? up : null) : []));
    try {
      const id = await defineAll(w);
      expect(seen).toEqual(expect.arrayContaining(["me/app", "acme/app"]));
      const ls = w.repoT.layers(id);
      expect(ls.find((l) => l.branch === "b")).toMatchObject({ state: "ready", prNumber: 5 });
      expect(ls.find((l) => l.branch === "c")!.prNumber).toBeNull();
      // trunk 跟着 upstream（栈的 remote 是 upstream）：fork 上的分支照样认得出
      g(w.repo, "remote", "add", "upstream", w.remote);
      w.repoT.updateStack(id, { remote: "upstream" });
      w.repoT.updateLayer(w.repoT.layers(id).find((l) => l.branch === "b")!.id, { prNumber: null, prUrl: null, state: "branch_only" });
      await w.svc.stackOn({ repoPath: w.repo, parentBranch: "d", branch: "e", featureId: null }).catch(() => undefined);
      expect(w.repoT.layers(id).find((l) => l.branch === "b")).toMatchObject({ state: "ready", prNumber: 5 });
      w.repoT.updateStack(id, { remote: "origin" });
      // upstream 读不到：不当作没有 PR
      upstreamOk = false;
      w.pushMain("x.txt", "x\n");
      await w.svc.tick();
      expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringMatching(/^can't read the open PRs/) });
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });

  /** fork 工作流：upstream 只有 main，层都在 origin（自己的 fork）上，栈跟着 upstream 的 main。 */
  async function forkWorld() {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const up = join(tempDir(), "up.git");
    g(tempDir(), "clone", "-q", "--bare", w.remote, up);
    for (const b of BRANCHES) g(up, "branch", "-D", b);
    g(w.repo, "remote", "add", "upstream", up);
    g(w.repo, "fetch", "-q", "upstream");
    w.repoT.updateStack(id, { remote: "upstream" });
    const trunk = (file: string) => {
      w.pushMain(file, `${file}\n`);
      g(w.remote, "push", "-q", up, "main");
    };
    return { w, id, up, trunk };
  }

  /** fork 工作流里 c 只在第三个 remote（other）上：origin、upstream 都没有。 */
  function cOnlyOnOther(w: World): string {
    g(w.remote, "branch", "-D", "c");
    g(w.repo, "update-ref", "-d", "refs/remotes/origin/c");
    const other = join(tempDir(), "other.git");
    g(tempDir(), "init", "-q", "--bare", other);
    g(w.repo, "remote", "add", "other", other);
    g(w.repo, "push", "-q", "other", "c");
    g(w.repo, "fetch", "-q", "other");
    return other;
  }

  function countStarts(w: World): { n: number } {
    const c = { n: 0 };
    const start = w.repoT.startRun.bind(w.repoT);
    w.repoT.startRun = ((...a: Parameters<typeof start>) => (c.n++, start(...a))) as typeof start;
    return c;
  }

  it("in a fork workflow pushes the layers to the fork they live on, never creates them on upstream; a never-pushed layer doesn't hold up the stack (BTL-278)", async () => {
    const { w, id, up, trunk } = await forkWorld();
    trunk("x.txt");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
    expect(g(up, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    // c 在哪个 remote 上都还没有（从没推过）：照样改写、推别的层，c 不推，哪儿都不新建（不因为它把整个栈一直推迟）
    g(w.remote, "branch", "-D", "c");
    g(w.repo, "update-ref", "-d", "refs/remotes/origin/c");
    const starts = countStarts(w);
    trunk("y.txt");
    for (let i = 0; i < 6; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(starts.n).toBe(1);
    expect(w.remoteTips(["a", "b", "d"])).toEqual(w.tips(["a", "b", "d"]));
    expect(g(w.remote, "for-each-ref", "refs/heads/c")).toBe("");
    expect(g(up, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
  });

  it("in a fork workflow defers an automatic run when a layer is only on a third remote, once per trunk (BTL-278)", async () => {
    const { w, id, trunk } = await forkWorld();
    cOnlyOnOther(w);
    const starts = countStarts(w);
    const local = w.tips(BRANCHES);
    trunk("z.txt");
    for (let i = 0; i < 6; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringContaining("can't tell which remote c is pushed to") });
    expect(w.repoT.lastRun(id)!.reason).toContain("git config branch.c.pushRemote <remote>");
    expect(starts.n).toBe(1);
    expect(w.tips(BRANCHES)).toEqual(local);
    // 手动 rebase 也推迟（改写了也推不出去）：不算成功，给本地化的提示
    expect(await w.svc.rebaseNow(id)).toEqual({ ok: false, message: T("zh").errors.pushRemoteAmbiguous("c") });
    expect(w.tips(BRANCHES)).toEqual(local);
  });

  it("in a fork workflow picks a deferred run up again once the push remote is configured (BTL-278)", async () => {
    const { w, id, up, trunk } = await forkWorld();
    const other = cOnlyOnOther(w);
    trunk("z.txt");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred" });
    // 用户说了推到哪里（branch.c.pushRemote）：一小时后重试时接着跑，c 推到 other 上
    g(w.repo, "config", "branch.c.pushRemote", "other");
    w.advance(30 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred" });
    w.advance(30 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(g(other, "rev-parse", "c")).toBe(w.tip("c"));
    expect(g(w.remote, "for-each-ref", "refs/heads/c")).toBe("");
    expect(g(up, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
  });

  it("defers when the remote branch.<b>.pushRemote names doesn't have the layer but another remote does; a new trunk is tried once, and fixing the config takes effect at once (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    // c 在 origin 上，配置却说推到 fork（fork 上没有 c）：认不出该推哪个
    const fork = join(tempDir(), "fork.git");
    g(tempDir(), "init", "-q", "--bare", fork);
    g(w.repo, "remote", "add", "fork", fork);
    g(w.repo, "config", "branch.c.pushRemote", "fork");
    const remote = w.remoteTips(BRANCHES);
    const local = w.tips(BRANCHES);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringContaining("can't tell which remote c is pushed to") });
    expect(w.tips(BRANCHES)).toEqual(local);
    expect(w.remoteTips(BRANCHES)).toEqual(remote);
    expect(g(fork, "for-each-ref")).toBe("");
    // trunk 又动了：按新的输入跑一次，还是推迟，并记下新的输入，之后同一个 trunk 不再每轮重跑
    let starts = 0;
    const start = w.repoT.startRun.bind(w.repoT);
    w.repoT.startRun = ((...a: Parameters<typeof start>) => (starts++, start(...a))) as typeof start;
    w.pushMain("y.txt", "y\n");
    for (let i = 0; i < 6; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(starts).toBe(1);
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", detail: { repeats: 2 } });
    // 刚推迟过（这一轮已经认过推到哪里），用户马上改好配置、点「马上 rebase」：按新配置认，c 推到 origin
    w.pushMain("z.txt", "z\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(starts).toBe(2);
    g(w.repo, "config", "branch.c.pushRemote", "origin");
    await w.svc.rebaseNow(id);
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", outcome: "rebased" });
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
    expect(g(fork, "for-each-ref")).toBe("");
  });

  it("in a reverse fork (origin is the main repository, the layer lives on a fork remote) never creates the layer on origin (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const fork = join(tempDir(), "fork.git");
    g(tempDir(), "clone", "-q", "--bare", w.remote, fork);
    g(w.repo, "remote", "add", "fork", fork);
    g(w.repo, "fetch", "-q", "fork");
    g(w.remote, "branch", "-D", "b");
    g(w.repo, "update-ref", "-d", "refs/remotes/origin/b");
    // b 冲突：交给 session 的提示里不给推送命令（推到 origin 会在主仓库里新建 b），说清楚为什么
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)!.detail.conflict).toMatchObject({ branch: "b", lease: { remote: null } });
    expect(w.delivered[0]!.text).not.toMatch(/git push/);
    expect(w.delivered[0]!.text).toMatch(/认不出这个分支该推到哪个 remote|can't tell which remote this branch goes to/);
    // 开 draft 也不在 origin 上建 b
    const lb = w.repoT.layers(id).find((l) => l.branch === "b")!;
    expect(await w.svc.setLayerMode(lb.id, "draft")).toMatchObject({ ok: false });
    expect(w.external.filter((e) => e.kind === "branch_push")).toEqual([]);
    expect(g(w.remote, "for-each-ref", "refs/heads/b")).toBe("");
  });

  it("in a reverse fork the new bottom is not pushed to origin to open its PR (BTL-278)", async () => {
    const w = world();
    const id = await defineAll(w);
    const fork = join(tempDir(), "fork.git");
    g(tempDir(), "clone", "-q", "--bare", w.remote, fork);
    g(w.repo, "remote", "add", "fork", fork);
    g(w.repo, "fetch", "-q", "fork");
    g(w.remote, "branch", "-D", "b");
    g(w.repo, "update-ref", "-d", "refs/remotes/origin/b");
    const logs: string[] = [];
    w.deps.log = (m: string) => void logs.push(m);
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    await w.svc.tick();
    // 改写推迟（认不出 b 推到哪里）；新栈底开 PR 那一步也不在 origin 上建 b
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "bottom_merged", outcome: "deferred", reason: expect.stringContaining("can't tell which remote b is pushed to") });
    expect(w.repoT.layers(id)[0]).toMatchObject({ state: "merged" });
    await w.svc.promoteBottom(w.repoT.get(id)!);
    expect(logs).toContain("stacks: not opening the PR of b: can't tell which remote it is pushed to");
    expect(w.external.filter((e) => e.kind === "branch_push")).toEqual([]);
    expect(g(w.remote, "for-each-ref", "refs/heads/b")).toBe("");
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
  });

  it("pushes a never-pushed new bottom to the remote branch.<b>.pushRemote names to open its PR, not to the trunk's remote (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const fork = join(tempDir(), "fork.git");
    g(tempDir(), "init", "-q", "--bare", fork);
    g(w.repo, "remote", "add", "fork", fork);
    g(w.repo, "config", "branch.b.pushRemote", "fork");
    g(w.remote, "branch", "-D", "b");
    g(w.repo, "update-ref", "-d", "refs/remotes/origin/b");
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "bottom_merged", outcome: "rebased" });
    expect(g(fork, "rev-parse", "b")).toBe(w.tip("b"));
    expect(g(w.remote, "for-each-ref", "refs/heads/b")).toBe("");
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toHaveLength(1);
  });

  it("pushes a layer to the remote of its PR's head repository, even when origin has a branch of that name too (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    // fork 工作流：origin 是自己的 fork（me/app），trunk 跟着 upstream（acme/app）；b 是直接推在 upstream 上开的 PR，
    // origin 上还留着一个同名的旧 b。git 照旧走本地的 bare 仓库（insteadOf），仓库名只在配置里原样的地址上
    const up = join(tempDir(), "up.git");
    g(tempDir(), "clone", "-q", "--bare", w.remote, up);
    g(w.repo, "remote", "set-url", "origin", "https://github.com/me/app.git");
    g(w.repo, "config", `url.${w.remote}.insteadOf`, "https://github.com/me/app.git");
    g(w.repo, "remote", "add", "upstream", "https://github.com/acme/app.git");
    g(w.repo, "config", `url.${up}.insteadOf`, "https://github.com/acme/app.git");
    g(w.repo, "fetch", "-q", "upstream");
    openPr(5, "b", "a", true).headRepo = "acme/app";
    const id = await defineAll(w);
    w.repoT.updateStack(id, { remote: "upstream" });
    expect(w.repoT.layers(id)[1]).toMatchObject({ prNumber: 5 });
    const originB = w.remoteTip("b");
    w.pushMain("x.txt", "x\n");
    g(w.remote, "push", "-q", up, "main");
    await w.svc.rebaseNow(id);
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(g(up, "rev-parse", "b")).toBe(w.tip("b"));
    expect(w.remoteTip("b")).toBe(originB);
    expect(w.remoteTips(["a", "c", "d"])).toEqual(w.tips(["a", "c", "d"]));
  });

  it("without a head repository from gh, falls back to: a PR from a fork is not ours", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(5, "b", "a", false).crossRepo = true;
    openPr(6, "c", "b", false);
    const id = await defineAll(w);
    const ls = w.repoT.layers(id);
    expect(ls.find((l) => l.branch === "b")!.prNumber).toBeNull();
    expect(ls.find((l) => l.branch === "c")).toMatchObject({ prNumber: 6 });
  });

  it.each(["mcp", "ticket"] as const)("on a %s stack, a draft PR the user opened is not Shipherd's draft: its title and body are left alone", async (source) => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(2, "b", "a", true);
    const id = (await w.svc.define({ repoPath: w.repo, branches: BRANCHES, source })).stackId!;
    expect(w.repoT.layers(id)[1]).toMatchObject({ state: "draft", prNumber: 2, mode: "branch" });
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    await w.svc.syncDrafts(w.repoT.get(id)!);
    expect(fake.calls.filter((c) => c.fn === "prEditTitle" || c.fn === "prEditBody")).toEqual([]);
    expect(fake.prs.get(2)!.title).toBe("PR 2");
  });

  it("on a detected stack the drafts are Shipherd's: their mode follows the PR and their titles get k/n", async () => {
    const w = world({ policy: { dailyRebase: false } });
    openPr(1, "a", "main", false);
    openPr(2, "b", "a", true);
    openPr(3, "c", "b", true);
    const [id] = await w.svc.detect(w.repo);
    expect(w.repoT.layers(id!).find((l) => l.branch === "b")).toMatchObject({ state: "draft", mode: "draft" });
    await w.svc.syncDrafts(w.repoT.get(id!)!);
    expect(fake.calls.some((c) => c.fn === "prEditTitle")).toBe(true);
  });

  it("reads the PR of a layer added to an existing stack", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = (await w.svc.define({ repoPath: w.repo, branches: ["a", "b"], source: "mcp" })).stackId!;
    openPr(3, "c", "b", false);
    const r = await w.svc.stackOn({ repoPath: w.repo, parentBranch: "b", branch: "c", featureId: null });
    expect(r.stackId).toBe(id);
    expect(w.repoT.layers(id).find((l) => l.branch === "c")).toMatchObject({ state: "ready", prNumber: 3 });
  });

  it("reads a PR opened after the stack was defined before pushing anything", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    expect(w.repoT.layers(id).map((l) => l.state)).toEqual(["branch_only", "branch_only", "branch_only", "branch_only"]);
    openPr(7, "b", "a", false);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.layers(id)[1]).toMatchObject({ state: "ready", prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" });
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm" });
    expect(w.external.filter((e) => e.kind === "force_push")).toEqual([]);
  });

  it("fills in a missing repo slug before reading PRs, and defers an auto run when GitHub can't be read", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.repoT.updateStack(id, { repoSlug: null });
    openPr(1, "a", "main", false);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.get(id)!.repoSlug).toBe("acme/app");
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm" });
    const gh = await import("./gh-stack");
    vi.mocked(gh.openPrs).mockResolvedValueOnce(null);
    w.pushMain("y.txt", "y\n");
    w.advance(5 * 60_000);
    const remote = w.remoteTips(BRANCHES);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringMatching(/^can't read the open PRs/) });
    expect(w.remoteTips(BRANCHES)).toEqual(remote);
  });

  it("withdraws a conflict it queued for a run that a newer run replaced while it was being delivered", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    // 第一次没递进去（收件人认不出）
    vi.mocked(w.deps.deliver).mockResolvedValueOnce(false);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    const old = w.repoT.lastRun(id)!;
    expect(old).toMatchObject({ outcome: "conflict" });
    expect(old.detail.delivered).toBeFalsy();
    // session 停下来时补递；排进信箱的同时又跑了一次新的 run
    vi.mocked(w.deps.deliver).mockImplementationOnce(async (to, text) => {
      w.delivered.push({ ticketKey: to.ticketKey, text });
      const newer = w.repoT.startRun(id, "manual", "update_refs");
      w.repoT.finishRun(newer, { outcome: "deferred", reason: "busy" });
      return true;
    });
    await w.svc.sessionStopped("B");
    expect(w.delivered).toHaveLength(1);
    expect(w.withdrawn).toEqual(["B:b"]);
    expect(w.repoT.run(old.id)!.detail.delivered).toBeFalsy();
    expect(w.repoT.layers(id)[1]!.conflictKey).toBeNull();
  });

  it("resends the newer run's conflict on the same layer when it withdraws a stale one", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    vi.mocked(w.deps.deliver).mockResolvedValueOnce(false);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    const old = w.repoT.lastRun(id)!;
    let newer = 0;
    vi.mocked(w.deps.deliver).mockImplementationOnce(async (to, text) => {
      w.delivered.push({ ticketKey: to.ticketKey, text });
      // 同一层又冲突了一次，而且已经送过（同一个 ref，信箱里那条是它的）
      newer = w.repoT.startRun(id, "manual", "update_refs");
      w.repoT.finishRun(newer, { outcome: "conflict", reason: old.reason, detail: { ...old.detail, delivered: true } });
      return true;
    });
    await w.svc.sessionStopped("B");
    expect(w.withdrawn).toEqual(["B:b"]);
    expect(w.delivered).toHaveLength(2);
    expect(w.repoT.run(old.id)!.detail.delivered).toBeFalsy();
    expect(w.repoT.lastRun(id)!.id).toBe(newer);
    expect(w.repoT.layers(id)[1]!.conflictKey).toBe(old.detail.conflict!.key);
  });

  it("does not withdraw a newer delivery that started while a stale one was still being delivered", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    vi.mocked(w.deps.deliver).mockResolvedValueOnce(false);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    const old = w.repoT.lastRun(id)!;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let newer = 0;
    let second: Promise<void> | null = null;
    let secondStarted!: () => void;
    const started = new Promise<void>((r) => (secondStarted = r));
    // A 递送途中：同一层又冲突了一次（B），B 也开始递送、排进信箱换掉 A；A 先回来，B 后回来
    vi.mocked(w.deps.deliver)
      .mockImplementationOnce(async (to, text) => {
        w.delivered.push({ ticketKey: to.ticketKey, text });
        newer = w.repoT.startRun(id, "manual", "update_refs");
        w.repoT.finishRun(newer, { outcome: "conflict", reason: old.reason, detail: { ...old.detail, delivered: false } });
        second = w.svc.sessionStopped("B");
        await started;
        return true;
      })
      .mockImplementationOnce(async (to, text) => {
        w.delivered.push({ ticketKey: to.ticketKey, text });
        secondStarted();
        await gate;
        return true;
      });
    await w.svc.sessionStopped("B");
    release();
    await second;
    expect(w.withdrawn).toEqual([]);
    expect(w.delivered).toHaveLength(2);
    expect(w.repoT.run(old.id)!.detail.delivered).toBeFalsy();
    expect(w.repoT.run(newer)!.detail.delivered).toBe(true);
    expect(w.repoT.layers(id)[1]!.conflictKey).toBe(old.detail.conflict!.key);
  });

  it.each([
    ["git -C /w/stack-work/run-12/wt rebase failed", "git -C /w/stack-work/run-13/wt rebase failed"],
    ["git update-ref refs/heads/shipherd-stack/12/0 abc failed: x", "git update-ref refs/heads/shipherd-stack/13/0 abc failed: x"],
    [
      "gave up after 30s waiting for lock /r to add stack run 12's temporary worktree; still held by remove stack run 11's temporary worktree",
      "gave up after 31s waiting for lock /r to add stack run 13's temporary worktree; still held by remove stack run 12's temporary worktree",
    ],
    ["error: cannot open /w/stack-work/run-12/seq-editor.js", "error: cannot open /w/stack-work/run-99/seq-editor.js"],
  ])("a failure that only differs by its run reads as the same reason: %s", (a, b) => {
    expect(reasonKey(a, "/w/stack-work")).toBe(reasonKey(b, "/w/stack-work"));
    expect(reasonKey(a, "/w/stack-work")).not.toBe(reasonKey("conflict markers left in a.txt", "/w/stack-work"));
  });

  it.each([
    ["https://github.com/acme/app.git", "github"],
    ["git@github.com:acme/app.git", "github"],
    ["ssh://git@github.example.com/acme/app.git", "github"],
    ["https://github.mycorp.internal/acme/app", "github"],
    ["/Users/me/remote.git", "none"],
    ["../remote.git", "none"],
    ["file:///srv/remote.git", "none"],
    ["C:\\repos\\remote.git", "none"],
    ["https://gitlab.com/acme/app.git", "other"],
    ["git@gitlab.mycorp.com:acme/app.git", "other"],
    ["https://bitbucket.org/acme/app.git", "other"],
    ["https://codeberg.org/acme/app.git", "other"],
    ["https://dev.azure.com/acme/app/_git/app", "other"],
    ["work:acme/app.git", "unknown"],
    ["https://git.mycorp.com/acme/app.git", "unknown"],
    ["", "unknown"],
  ])("classifies the remote %s as %s", (url, kind) => {
    expect(remoteKind(url)).toBe(kind);
  });

  it("without a remote, or when git can't read it, an unreadable PR list without a slug is: no PRs / unreadable", async () => {
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    vi.mocked(gh.openPrs).mockResolvedValue(null);
    try {
      // 栈记的 remote 在仓库里没配：确定不在 GitHub 上，当作没有 PR
      const w = world({ policy: { dailyRebase: false } });
      w.deps.slugOf = async () => null;
      const id = await defineAll(w);
      w.repoT.updateStack(id, { remote: "nowhere" });
      const svc = w.svc as unknown as { remoteInfo(s: unknown): Promise<{ kind: string }> };
      expect((await svc.remoteInfo(w.repoT.get(id)!)).kind).toBe("none");
      // git 出错（配置文件坏了）：不知道，当作读不到
      writeFileSync(join(w.repo, ".git", "config"), "[remote \"origin\"\n\turl = broken\n");
      expect((await svc.remoteInfo({ ...w.repoT.get(id)!, remote: "origin" })).kind).toBe("unknown");
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });

  it.each([
    ["a github.com remote", "https://github.com/acme/app.git", true],
    ["an SSH alias", "work:acme/app.git", true],
    ["a GitLab remote", "https://gitlab.com/acme/app.git", false],
    ["a GitLab subgroup", "git@gitlab.com:grp/sub/app.git", false],
    ["a Bitbucket remote", "https://bitbucket.org/acme/app.git", false],
    ["an unknown host", "https://git.mycorp.com/acme/app.git", true],
  ])("with the slug slugOf really gives, an unreadable PR list on %s defers: %s", async (_label, url, defers) => {
    const w = world({ policy: { dailyRebase: false } });
    // 和真的 slugOf 一样：github.com 是 owner/name，别的主机带主机名（BTL-278：GitLab 的 slug 不能交给 gh）
    const slug = parseRemoteSlug(url);
    w.deps.slugOf = async () => slug;
    w.deps.remoteSlugs = async () => (slug ? [slug] : []);
    g(w.repo, "remote", "set-url", "origin", url);
    // git 照旧走本地的 bare 仓库
    g(w.repo, "config", `url.${w.remote}.insteadOf`, url);
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    vi.mocked(gh.openPrs).mockResolvedValue(null);
    try {
      const id = await defineAll(w);
      w.pushMain("x.txt", "x\n");
      await w.svc.tick();
      if (defers) expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: expect.stringMatching(/^can't read the open PRs/) });
      else expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
      // 别家主机的 slug 不交给 gh
      expect(vi.mocked(gh.openPrs).mock.calls.map((c) => c[1])).not.toContainEqual(expect.stringMatching(/gitlab|bitbucket/));
      // GitHub Enterprise 这类主机：原因里写上主机和怎么登录
      if (url.includes("mycorp")) expect(w.repoT.lastRun(id)!.reason).toContain("gh auth login --hostname git.mycorp.com");
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });
});
