// StackService：空闲 tick、每次推之前查冲突标记（不含按复核轮次分组的用例）。
// BTL-281：原来和别的组一起在 stack-service.test.ts 里，按 describe 拆开好让它们分到不同 worker 并行跑；夹具在 stack-service.fixture.ts。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalActionKind } from "../../shared/external";
import { tempDir } from "../test-utils";
import { T } from "./pr-text";
import { StackService } from "./stack-service";
import { g, commit, NO_BASE, world, type World, rerereFile, defineAll, countGits, MARK, amendB, fixB, onRemote, unpushBCD, type Spy } from "./stack-service.fixture";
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

/**
 * 空闲时栈 tick 的开销（BTL-275 基准，只在 SHIPHERD_PERF_BENCH=1 时跑）：栈什么都没变，每分钟一次 tick，
 * 发了几次 onChange（每次都是整个界面重取）、起了几个 git、每次多久。git 经一个包装脚本数次数。
 */
describe.skipIf(process.platform === "win32")("an idle tick (BTL-275)", () => {
  it("with nothing changed sends no onChange and asks git once per stack; a trunk that moved notifies", async () => {
    const w = world({ autoRebase: false });
    await defineAll(w);
    let changes = 0;
    w.deps.onChange = () => void changes++;
    await w.svc.tick();
    expect(changes).toBe(1); // 第一次 tick 总是发
    changes = 0;
    const gits = await countGits();
    try {
      for (let i = 0; i < 3; i++) {
        w.advance(60_000);
        await w.svc.tick();
      }
      expect(changes).toBe(0);
      expect(gits.n()).toBe(3);
    } finally {
      gits.done();
    }
    w.pushMain("x.txt", "x\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(changes).toBe(1);
    expect((await w.svc.view({ featureId: null })).stacks[0]!.layers[0]!.behind).toBe(1);
  });

  it("with autoRebase on and nothing to do: no onChange, one git per tick; a new commit on a layer still rebases and notifies", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    let changes = 0;
    w.deps.onChange = () => void changes++;
    await w.svc.tick();
    w.advance(60_000);
    await w.svc.tick();
    changes = 0;
    const gits = await countGits();
    try {
      for (let i = 0; i < 3; i++) {
        w.advance(60_000);
        await w.svc.tick();
      }
      expect(changes).toBe(0);
      expect(gits.n()).toBe(3);
    } finally {
      gits.done();
    }
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b-more.txt", "more\n", "b more");
    g(w.repo, "checkout", "-q", "main");
    w.advance(60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "layer_commits", outcome: "rebased" });
    expect(changes).toBeGreaterThan(0);
  });

  it("a notice that appears only because time passed still notifies", async () => {
    const w = world({ autoRebase: false, policy: { behindCommits: 100, behindDays: 1 } });
    await defineAll(w);
    w.pushMain("x.txt", "x\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    const behindNow = () => w.svc.notices().some((n) => n.reason === "behind");
    let changes = 0;
    w.deps.onChange = () => void changes++;
    // 一直往后推：落后天数一跨过 behindDays，提醒出来的那次 tick 要发
    for (let i = 0; i < 40 && !behindNow(); i++) {
      w.advance(86_400_000);
      changes = 0;
      await w.svc.tick();
    }
    expect(behindNow()).toBe(true);
    expect(changes).toBe(1);
  });
});

describe.skipIf(process.env.SHIPHERD_PERF_BENCH !== "1" || process.platform === "win32")("idle tick bench (BTL-275)", () => {
  it.each([["autoRebase on", true], ["autoRebase off", false]] as const)("an unchanged 4-layer stack (%s)", async (_n, autoRebase) => {
    const { setGitBinary, resetGitBinary } = await import("../util/git-path");
    const dir = tempDir("shipherd-gitcount-");
    const log = join(dir, "calls");
    const wrapper = join(dir, "git");
    writeFileSync(wrapper, `#!/bin/sh\necho x >> "${log}"\nexec /usr/bin/env git "$@"\n`, { mode: 0o755 });
    const w = world({ autoRebase });
    await defineAll(w);
    let changes = 0;
    w.deps.onChange = () => void changes++;
    await w.svc.tick(); // 第一次：建基线
    setGitBinary(wrapper);
    try {
      changes = 0;
      writeFileSync(log, "");
      const n = 10;
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        w.advance(60_000);
        await w.svc.tick();
      }
      const ms = (performance.now() - t0) / n;
      const gits = (await import("node:fs")).readFileSync(log, "utf8").split("\n").filter(Boolean).length;
      console.log(`[idle-bench] stack tick (${_n}): ${changes}/${n} ticks sent onChange, ${(gits / n).toFixed(1)} git per tick, ${ms.toFixed(1)} ms per tick`);
    } finally {
      resetGitBinary();
    }
  });
});

describe("StackService checks every push for conflict markers (BTL-278, seventh review)", () => {
  it("opening a draft doesn't push a never-pushed layer that carries conflict markers; does once it's fixed", async () => {
    const w = world();
    const id = await defineAll(w);
    unpushBCD(w);
    amendB(w);
    const lb = w.repoT.layers(id)[1]!;
    w.repoT.updateLayer(lb.id, { tipSha: w.tip("b") });
    const r = await w.svc.setLayerMode(lb.id, "draft");
    expect(r).toEqual({ ok: false, message: T().errors.markers("b", "b.txt") });
    expect(onRemote(w, "b")).toBe(false);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b", files: ["b.txt"], where: "new_layer" }));
    fixB(w);
    expect(await w.svc.setLayerMode(lb.id, "draft")).toEqual({ ok: true });
    expect(w.remoteTip("b")).toBe(w.tip("b"));
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toHaveLength(1);
  });

  it("opening a draft for a layer doesn't push its never-pushed parent that carries conflict markers", async () => {
    const w = world();
    const id = await defineAll(w);
    unpushBCD(w);
    amendB(w);
    g(w.repo, "checkout", "-q", "c");
    g(w.repo, "rebase", "-q", "--onto", "b", "c~1");
    g(w.repo, "checkout", "-q", "main");
    for (const l of w.repoT.layers(id)) w.repoT.updateLayer(l.id, { tipSha: w.tip(l.branch) });
    const r = await w.svc.setLayerMode(w.repoT.layers(id)[2]!.id, "draft");
    expect(r).toEqual({ ok: false, message: T().errors.markers("b", "b.txt") });
    expect(onRemote(w, "b")).toBe(false);
    expect(onRemote(w, "c")).toBe(false);
    expect(w.external.filter((e) => e.kind === "branch_push")).toEqual([]);
  });

  it("opening a draft doesn't push a layer that sits on a parent's unpushed commit with conflict markers", async () => {
    const w = world();
    const id = await defineAll(w);
    // b 在远端，本地多了一个带标记、没推的提交；c 从没推过，叠在它上面
    for (const b of ["c", "d"]) {
      g(w.remote, "branch", "-D", b);
      g(w.repo, "update-ref", "-d", `refs/remotes/origin/${b}`);
    }
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), MARK);
    g(w.repo, "commit", "-q", "-a", "-m", "resolve (badly)");
    g(w.repo, "checkout", "-q", "c");
    g(w.repo, "rebase", "-q", "--onto", "b", "c~1");
    g(w.repo, "checkout", "-q", "main");
    const remoteB = w.remoteTip("b");
    const r = await w.svc.setLayerMode(w.repoT.layers(id)[2]!.id, "draft");
    expect(r).toEqual({ ok: false, message: T().errors.heldBelow("c", "b") });
    expect(onRemote(w, "c")).toBe(false);
    expect(w.remoteTip("b")).toBe(remoteB);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
  });

  it("opening a draft doesn't push a never-pushed layer whose conflict-marker check couldn't be done", async () => {
    const w = world();
    const id = await defineAll(w);
    unpushBCD(w);
    const svc = w.svc as unknown as Spy;
    const real = svc.markersVsRemote.bind(w.svc);
    vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (l.branch === "b" ? real(s, l, rest[0], rest[1], NO_BASE) : real(s, l, ...rest)));
    const r = await w.svc.setLayerMode(w.repoT.layers(id)[1]!.id, "draft");
    expect(r).toEqual({ ok: false, message: T().errors.markersUnchecked("b") });
    expect(onRemote(w, "b")).toBe(false);
  });

  it("opening a draft pushes the commit it checked, not what the branch points at by the time it pushes", async () => {
    let moved = "";
    const w = world({
      allow: (k) => {
        // 查完、真推之前 b 的 session 又提交了一个带标记的解法
        if (k === "branch_push" && !moved) {
          g(w.repo, "checkout", "-q", "b");
          writeFileSync(join(w.repo, "b.txt"), MARK);
          g(w.repo, "commit", "-q", "-a", "-m", "resolve (badly)");
          g(w.repo, "checkout", "-q", "main");
          moved = w.tip("b");
        }
        return true;
      },
    });
    const id = await defineAll(w);
    unpushBCD(w);
    const checked = w.tip("b");
    expect(await w.svc.setLayerMode(w.repoT.layers(id)[1]!.id, "draft")).toEqual({ ok: true });
    expect(moved).not.toBe("");
    expect(w.remoteTip("b")).toBe(checked);
    expect(g(w.remote, "show", "b:b.txt")).not.toContain("<<<<<<<");
    // 第一次推也设好了上游（session 之后 git push 直接能用）
    expect(g(w.repo, "config", "--get", "branch.b.remote")).toBe("origin");
    expect(g(w.repo, "config", "--get", "branch.b.merge")).toBe("refs/heads/b");
  });

  it("says on the Now page which layer holds the layers above back, when the markers are in the session's own unpushed commit; pushes them once it's fixed", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    // b 的 session amend 进带标记的解法、没推：c、d 不再叠在 b 上，run 只改写 c、d（b 不是 Shipherd 改写的，remoteOkSha 为空）
    amendB(w);
    const remote = w.remoteTips(["c", "d"]);
    for (let i = 0; i < 3; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.repoT.layers(id)[1]!.remoteOkSha).toBeNull();
    expect(w.remoteTips(["c", "d"])).toEqual(remote);
    // 过了「刚改写」那段时间也还在
    w.advance(3 * 3600_000);
    await w.svc.tick();
    const ns = w.svc.notices();
    expect(ns).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b", files: ["b.txt"], where: "local" }));
    expect(ns).toContainEqual(expect.objectContaining({ reason: "held_below", branch: "c", branches: ["c", "d"], by: "b" }));
    fixB(w);
    for (let i = 0; i < 3; i++) {
      w.advance(60_000);
      await w.svc.tick();
    }
    expect(g(w.remote, "show", "d:b.txt")).not.toContain("<<<<<<<");
    expect(w.svc.notices().filter((n) => n.reason === "markers" || n.reason === "held_below")).toEqual([]);
  });

  it("the held-back notice is about the tip that was held: once the layer has another tip, it's not listed until checked again", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    amendB(w);
    for (let i = 0; i < 3; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    const held = () => w.svc.notices().find((n) => n.reason === "held_below");
    expect(held()).toMatchObject({ branches: ["c", "d"], by: "b" });
    const lc = w.repoT.layers(id)[2]!;
    w.repoT.updateLayer(lc.id, { tipSha: w.tip("main") });
    expect(held()).toMatchObject({ branches: ["d"], by: "b" });
  });

  it.each([false, true])("once the session pushes the layer with the markers itself, its markers notice and the held-back notice go on the next tick (force_push off above: %s)", async (offAbove) => {
    let off = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k, scope) => !(k === "force_push" && off && (scope?.ticketKey === "C" || scope?.ticketKey === "D")) });
    await defineAll(w);
    amendB(w);
    for (let i = 0; i < 3; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    const ours = () => w.svc.notices().filter((n) => n.reason === "markers" || n.reason === "held_below");
    expect(ours().map((n) => n.reason).sort()).toEqual(["held_below", "markers"]);
    // 上面的层不会再推（不会再替它们查谁拦着）时，也不能一直提
    off = offAbove;
    // b 的 session 自己（强）推了上去：远端现在就是这样，Shipherd 不再拦，也不再提它
    g(w.repo, "push", "-q", "-f", "origin", "b");
    w.advance(60_000);
    await w.svc.tick();
    expect(ours()).toEqual([]);
  });

  it("drops the held-back notice when the layer holding it back is pushed by its session, even if the held layer won't be pushed again (V6)", async () => {
    let on = false;
    let cOff = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k, scope) => (k !== "force_push" || on) && !(k === "force_push" && cOff && (scope?.ticketKey === "C" || scope?.ticketKey === "D")) });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    // b 改写后的顶端带上了标记（像旧版 rerere 套用的那样），c、d 接在它上面
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), MARK);
    g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
    g(w.repo, "checkout", "-q", "main");
    for (const [b, base] of [["c", "b"], ["d", "c"]] as const) {
      g(w.repo, "checkout", "-q", b);
      g(w.repo, "rebase", "-q", "--onto", base, `${b}~1`);
      g(w.repo, "checkout", "-q", "main");
    }
    const ls = w.repoT.layers(id);
    ls.forEach((l, i) => w.repoT.updateLayer(l.id, { tipSha: w.tip(l.branch), baseSha: i === 0 ? l.baseSha : w.tip(ls[i - 1]!.branch) }));
    on = true;
    w.advance(60_000);
    await w.svc.tick();
    expect(w.svc.notices().find((n) => n.reason === "held_below")).toMatchObject({ branches: ["c", "d"], by: "b" });
    // c、d 的 force_push 关掉了（之后不会再替它们查谁拦着）；b 的 session 自己把 b 推了上去
    cOff = true;
    g(w.repo, "push", "-q", "-f", "origin", "b");
    w.advance(60_000);
    await w.svc.tick();
    const ns = w.svc.notices().filter((n) => n.reason === "markers" || n.reason === "held_below");
    expect(ns.filter((n) => n.reason === "markers")).toEqual([]);
    expect(ns.filter((n) => n.reason === "held_below")).toEqual([]);
  });

  it("a held-back layer its session pushed itself isn't listed as held any more, even with its force_push off", async () => {
    let cOff = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k, scope) => !(k === "force_push" && cOff && scope?.ticketKey === "C") });
    await defineAll(w);
    amendB(w);
    for (let i = 0; i < 3; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.svc.notices().find((n) => n.reason === "held_below")).toMatchObject({ branches: ["c", "d"], by: "b" });
    cOff = true;
    g(w.repo, "push", "-q", "-f", "origin", "c");
    w.advance(60_000);
    await w.svc.tick();
    expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([expect.objectContaining({ branches: ["d"], by: "b" })]);
  });

  it("a layer held back because the check below couldn't be done stops being listed once the check passes, even if its push then fails", async () => {
    const w = world({ policy: { dailyRebase: false } });
    await defineAll(w);
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b2.txt", "b2\n", "b two");
    g(w.repo, "checkout", "-q", "main");
    const svc = w.svc as unknown as Spy;
    const real = svc.markersVsRemote.bind(w.svc);
    let broken = true;
    vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (broken && l.branch === "b" ? real(s, l, rest[0], rest[1], NO_BASE) : real(s, l, ...rest)));
    for (let i = 0; i < 3; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.svc.notices().find((n) => n.reason === "held_below")).toMatchObject({ branches: ["c", "d"], by: "b" });
    const tips = w.tips(["c", "d"]);
    // 查得了了：b 干净，c、d 不再被拦；可是推 c、d 失败了
    broken = false;
    const attempt = w.deps.external.attempt.bind(w.deps.external);
    w.deps.external.attempt = (async (kind, detail, run) =>
      attempt(kind, detail, async () => {
        if (kind === "force_push" && (detail.target === "c" || detail.target === "d")) throw new Error("network down");
        return run();
      })) as typeof attempt;
    w.advance(60 * 60_000);
    await w.svc.tick();
    expect(w.tips(["c", "d"])).toEqual(tips);
    expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([]);
  });

  it("doesn't show a markers notice for a tip the layer has moved off, until the new tip is checked", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    amendB(w);
    for (let i = 0; i < 3; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b" }));
    const lb = w.repoT.layers(id)[1]!;
    w.repoT.updateLayer(lb.id, { tipSha: w.tip("main") });
    expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([]);
  });

  it("the markers notice goes by the latest check of the layer's tip, not an older one against another remote tip", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const lb = w.repoT.layers(id)[1]!;
    const tip = w.tip("b");
    const m = (w.svc as unknown as { markersOf: Map<string, unknown> }).markersOf;
    m.set(`${lb.id}:${tip}:null`, { layerId: lb.id, local: tip, remote: null, files: ["old.txt"], at: 1, n: 1 });
    m.set(`${lb.id}:${tip}:r2`, { layerId: lb.id, local: tip, remote: "r2", files: ["b.txt"], at: 2, n: 1 });
    expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([expect.objectContaining({ branch: "b", files: ["b.txt"], where: "local" })]);
    // 最近一次查是干净的：不提醒
    m.set(`${lb.id}:${tip}:r3`, { layerId: lb.id, local: tip, remote: "r3", files: [], at: 3, n: 1 });
    expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([]);
  });

  it("promoting a new bottom pushes the commit it checked even when the branch moves right before the push", async () => {
    const w = world();
    await defineAll(w);
    unpushBCD(w);
    let moved = "";
    const attempt = w.deps.external.attempt.bind(w.deps.external);
    w.deps.external.attempt = (async (kind, detail, run) =>
      attempt(kind, detail, async () => {
        if (kind === "branch_push" && detail.target === "b" && !moved) {
          g(w.repo, "checkout", "-q", "b");
          writeFileSync(join(w.repo, "b.txt"), MARK);
          g(w.repo, "commit", "-q", "-a", "-m", "resolve (badly)");
          g(w.repo, "checkout", "-q", "main");
          moved = w.tip("b");
        }
        return run();
      })) as typeof attempt;
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    await w.svc.tick();
    expect(moved).not.toBe("");
    expect(w.remoteTip("b")).not.toBe(moved);
    expect(g(w.remote, "show", "b:b.txt")).not.toContain("<<<<<<<");
  });

  it("holds the layers above when the conflict-marker check of the layer below couldn't be done", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    // b 本地多了一个（干净的）没推的提交，可是查不了它
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b2.txt", "b2\n", "b two");
    g(w.repo, "checkout", "-q", "main");
    const svc = w.svc as unknown as Spy;
    const real = svc.markersVsRemote.bind(w.svc);
    vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (l.branch === "b" ? real(s, l, rest[0], rest[1], NO_BASE) : real(s, l, ...rest)));
    const remote = w.remoteTips(["c", "d"]);
    for (let i = 0; i < 3; i++) {
      w.advance(5 * 60_000);
      await w.svc.tick();
    }
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.tip("c")).not.toBe(remote[0]);
    expect(w.remoteTips(["c", "d"])).toEqual(remote);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "held_below", by: "b" }));
  });

  it("a catch-up push doesn't push what a session committed while the PRs were read", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.layers(id)[3]!.remoteOkSha).not.toBeNull();
    const held = w.remoteTip("d");
    on = true;
    const svc = w.svc as unknown as { readPrs: (...a: unknown[]) => Promise<boolean> };
    const real = svc.readPrs.bind(w.svc);
    vi.spyOn(svc, "readPrs").mockImplementation(async (...a) => {
      const r = await real(...a);
      g(w.repo, "checkout", "-q", "d");
      writeFileSync(join(w.repo, "d.txt"), "<<<<<<< ours\nd\n=======\nother d\n>>>>>>> theirs\n");
      g(w.repo, "commit", "-q", "-a", "-m", "resolve (badly)");
      g(w.repo, "checkout", "-q", "main");
      return r;
    });
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTip("d")).toBe(held);
    expect(g(w.remote, "show", "d:d.txt")).not.toContain("<<<<<<<");
  });

  it("a force push pushes the tip it checked even when the branch moves right before the push", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    const checked = w.repoT.layers(id)[3]!.tipSha;
    expect(w.remoteTip("d")).not.toBe(checked);
    on = true;
    // 补推：查完、复查完以后，git push 跑起来之前 d 的 session 又提交了带标记的解法
    let moved = "";
    const attempt = w.deps.external.attempt.bind(w.deps.external);
    w.deps.external.attempt = (async (kind, detail, run) =>
      attempt(kind, detail, async () => {
        if (kind === "force_push" && detail.target === "d" && !moved) {
          g(w.repo, "checkout", "-q", "d");
          writeFileSync(join(w.repo, "d.txt"), "<<<<<<< ours\nd\n=======\nother d\n>>>>>>> theirs\n");
          g(w.repo, "commit", "-q", "-a", "-m", "resolve (badly)");
          g(w.repo, "checkout", "-q", "main");
          moved = w.tip("d");
        }
        return run();
      })) as typeof attempt;
    w.advance(60_000);
    await w.svc.tick();
    expect(moved).not.toBe("");
    expect(w.remoteTip("d")).toBe(checked);
    expect(g(w.remote, "show", "d:d.txt")).not.toContain("<<<<<<<");
  });

  it("doesn't push a never-pushed new bottom whose conflict-marker check couldn't be done, nor open its PR", async () => {
    const w = world();
    await defineAll(w);
    unpushBCD(w);
    const svc = w.svc as unknown as Spy;
    const real = svc.markersVsRemote.bind(w.svc);
    vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (l.branch === "b" ? real(s, l, rest[0], rest[1], NO_BASE) : real(s, l, ...rest)));
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    await w.svc.tick();
    expect(onRemote(w, "b")).toBe(false);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
  });

  it("doesn't push a new bottom that moved to a commit with conflict markers while it was checked, nor open its PR", async () => {
    const w = world();
    await defineAll(w);
    unpushBCD(w);
    const svc = w.svc as unknown as Spy;
    const real = svc.markersVsRemote.bind(w.svc);
    let moved = "";
    vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => {
      const r = await real(s, l, ...rest);
      // 查的是干净的那个提交；查完、复查之前 b 的 session 提交了带标记的解法
      if (l.branch === "b" && !moved) {
        g(w.repo, "checkout", "-q", "b");
        writeFileSync(join(w.repo, "b.txt"), MARK);
        g(w.repo, "commit", "-q", "-a", "-m", "resolve (badly)");
        g(w.repo, "checkout", "-q", "main");
        moved = w.tip("b");
      }
      return r;
    });
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    for (let i = 0; i < 2; i++) {
      await w.svc.tick();
      w.advance(60_000);
    }
    expect(moved).not.toBe("");
    expect(onRemote(w, "b")).toBe(false);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b", files: ["b.txt"], where: "new_bottom" }));
  });

  it("restoring a backup doesn't push the layers above a lower layer it couldn't push that carries conflict markers", async () => {
    let restoring = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k, scope) => !(restoring && k === "force_push" && scope?.ticketKey === "B") });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    const rebased = w.remoteTips(["b", "c", "d"]);
    // 恢复时 b 推不了（force_push 对 B 关了），它恢复后的那份查出冲突标记
    restoring = true;
    const svc = w.svc as unknown as Spy;
    const real = svc.markersVsRemote.bind(w.svc);
    vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (l.branch === "b" ? ["b.txt"] : real(s, l, ...rest)));
    const n0 = w.external.length;
    expect(await w.svc.restore(id)).toEqual({ ok: true });
    expect(w.remoteTips(["b", "c", "d"])).toEqual(rebased);
    expect(w.external.slice(n0).filter((e) => e.kind === "force_push" && e.ran).map((e) => e.detail.target)).toEqual(["a"]);
  });

  describe("reverse fork: a sibling on another remote", () => {
    type PT = { pushTargetNow: (repo: string, stackRemote: string, branch: string, headRepo: string | null, siblings?: string[]) => Promise<{ remote: string | null; ambiguous: boolean }> };
    function forked(w: World) {
      const fork = join(tempDir(), "fork.git");
      g(tempDir(), "clone", "-q", "--bare", w.remote, fork);
      g(w.repo, "remote", "add", "fork", fork);
      return fork;
    }
    it("counts a sibling whose config names the other remote, with no refs anywhere", async () => {
      const w = world();
      forked(w);
      for (const b of ["b", "c"]) g(w.repo, "update-ref", "-d", `refs/remotes/origin/${b}`);
      g(w.repo, "config", "branch.c.pushRemote", "fork");
      const pt = w.svc as unknown as PT;
      expect(await pt.pushTargetNow(w.repo, "origin", "b", null, ["c"])).toEqual({ remote: null, ambiguous: false });
      expect(await pt.pushTargetNow(w.repo, "origin", "b", null, [])).toEqual({ remote: "origin", ambiguous: false });
    });
    it("counts a sibling that is only on the other remote's refs, with no config", async () => {
      const w = world();
      forked(w);
      g(w.repo, "fetch", "-q", "fork");
      for (const b of ["b", "c"]) g(w.repo, "update-ref", "-d", `refs/remotes/origin/${b}`);
      g(w.repo, "update-ref", "-d", "refs/remotes/fork/b");
      const pt = w.svc as unknown as PT;
      expect(await pt.pushTargetNow(w.repo, "origin", "b", null, ["c"])).toEqual({ remote: null, ambiguous: false });
      // 同一个兄弟层 origin 上也有：不算在别处
      g(w.repo, "update-ref", "refs/remotes/origin/c", w.tip("c"));
      expect(await pt.pushTargetNow(w.repo, "origin", "b", null, ["c"])).toEqual({ remote: "origin", ambiguous: false });
    });
  });

  describe("the no-push-remote notice", () => {
    /** 反向 fork：c、d 推在 fork 上，新栈底 b 哪儿都没有、没配置：开 PR 前认不出推到哪。 */
    async function stuckBottom(o: { allow?: (k: ExternalActionKind) => boolean; policy?: Record<string, unknown> } = {}) {
      const w = world(o);
      const id = await defineAll(w);
      const fork = join(tempDir(), "fork.git");
      g(tempDir(), "clone", "-q", "--bare", w.remote, fork);
      g(w.repo, "remote", "add", "fork", fork);
      g(w.repo, "fetch", "-q", "fork");
      unpushBCD(w);
      g(fork, "branch", "-D", "b");
      g(w.repo, "update-ref", "-d", "refs/remotes/fork/b");
      g(w.repo, "config", "branch.c.pushRemote", "fork");
      g(w.repo, "config", "branch.d.pushRemote", "fork");
      const head = w.mergeOnHub("a", "squash");
      await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
      await w.svc.tick();
      expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "no_push_remote", branch: "b" }));
      return { w, id, fork };
    }
    const np = (w: World) => w.svc.notices().filter((n) => n.reason === "no_push_remote");

    it("goes away once the remote is named, even while opening PRs is switched off", async () => {
      let prOpen = true;
      const { w, fork } = await stuckBottom({ allow: (k) => k !== "pr_open" || prOpen });
      prOpen = false;
      g(w.repo, "config", "branch.b.pushRemote", "fork");
      w.advance(60_000);
      await w.svc.tick();
      expect(np(w)).toEqual([]);
      expect(g(fork, "for-each-ref", "refs/heads/b")).toBe("");
      expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    });

    it("goes away once the bottom no longer needs promoting (autoOpenBottomPr turned off)", async () => {
      const { w } = await stuckBottom();
      w.policy.setLayer({ kind: "global" }, { autoRebase: true, autoOpenBottomPr: false });
      w.advance(60_000);
      await w.svc.tick();
      expect(np(w)).toEqual([]);
    });

    it("is only about the bottom while it has no PR", async () => {
      const { w, id } = await stuckBottom();
      const lb = w.repoT.layers(id)[1]!;
      w.repoT.updateLayer(lb.id, { prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" });
      expect(np(w)).toEqual([]);
      w.repoT.updateLayer(lb.id, { prNumber: null, prUrl: null, state: "merged" });
      expect(np(w)).toEqual([]);
    });
  });

  it("keeps the rerere record across the startup cleanup and restarts, and moves the old one out of the work folder", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      // 上一版的记录在 workRoot 里（升级时没有栈：没有候选）
      rmSync(rerereFile(w), { force: true });
      mkdirSync(w.deps.workRoot, { recursive: true });
      const legacy = join(w.deps.workRoot, "rerere-cleaned.json");
      writeFileSync(legacy, JSON.stringify({ candidates: [], done: [] }));
      await defineAll(w);
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      // 两次重启：每次 index.ts 先建 StackService，再 cleanupWork（清空 workRoot）
      for (let i = 0; i < 2; i++) {
        w.svc = new StackService(w.deps);
        w.svc.cleanupWork();
        expect(existsSync(legacy)).toBe(false);
        expect(JSON.parse(readFileSync(rerereFile(w), "utf8")).candidates).toEqual([]);
        w.advance(60_000);
        await w.svc.tick();
        expect(g(w.repo, "config", "--local", "--get", "rerere.enabled")).toBe("true");
      }
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("uses the old rerere record from memory when it can't be written to the new place, instead of recomputing the candidates", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      // 栈已经在了；上一版的记录说没有候选（这个仓库的 rerere 是用户自己开的）
      await defineAll(w);
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      mkdirSync(w.deps.workRoot, { recursive: true });
      const legacy = join(w.deps.workRoot, "rerere-cleaned.json");
      writeFileSync(legacy, JSON.stringify({ candidates: [], done: [] }));
      // 新位置写不进去（是个目录）
      rmSync(rerereFile(w), { force: true });
      mkdirSync(rerereFile(w), { recursive: true });
      w.svc = new StackService(w.deps);
      w.svc.cleanupWork();
      expect(existsSync(legacy)).toBe(false);
      w.pushMain("x.txt", "x\n");
      w.advance(60_000);
      await w.svc.tick();
      expect(w.repoT.lastRun(w.repoT.list()[0]!.id)).toMatchObject({ outcome: "rebased" });
      expect(g(w.repo, "config", "--local", "--get", "rerere.enabled")).toBe("true");
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });
});
