// StackService：改写分支之前的守卫（下半：冲突交给 session、rerere、推迟与退避）。
// BTL-281：原来和别的组一起在 stack-service.test.ts 里，按 describe 拆开好让它们分到不同 worker 并行跑；夹具在 stack-service.fixture.ts。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseRemoteSlug } from "../../shared/repo-slug";
import { tempDir } from "../test-utils";
import { StackService } from "./stack-service";
import { g, commit, BRANCHES, NO_BASE, world, rerereFile, upgraded, defineAll, openPr } from "./stack-service.fixture";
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
  it("hands a conflict over once: no rerun every tick, the session's own moves are not triggers, an unrelated trunk change does not resend it", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.delivered).toHaveLength(1);
    for (let n = 0; n < 3; n++) {
      w.advance(60_000);
      await w.svc.tick();
    }
    await w.svc.sessionStopped("B");
    expect(w.delivered).toHaveLength(1);
    expect(w.repoT.runs(id, 10)).toHaveLength(1);
    // session 在自己的分支上接着干活，没照提示 rebase（或者决定不 rebase）：不算「有新提交」，也不去改写它
    g(w.repo, "checkout", "-q", "b");
    const mine = commit(w.repo, "b2.txt", "more\n", "b more");
    g(w.repo, "checkout", "-q", "main");
    w.advance(60_000);
    await w.svc.tick();
    await w.svc.sessionStopped("B");
    expect(w.repoT.runs(id, 10)).toHaveLength(1);
    // trunk 动了、但没动冲突的文件：还是同一个冲突，不再发，b 不动
    w.pushMain("x.txt", "x\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    await w.svc.sessionStopped("B");
    expect(w.delivered).toHaveLength(1);
    expect(w.repoT.runs(id, 10)).toHaveLength(1);
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "conflict" });
    expect(w.tip("b")).toBe(mine);
    // trunk 又改了冲突的那个文件：是新的冲突，发一次
    w.pushMain("b.txt", "main's b, again\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.delivered).toHaveLength(2);
    expect(w.tip("b")).toBe(mine);
    expect(w.external.filter((e) => e.kind === "force_push")).toEqual([]);
  });

  it("a conflict handed to a session stays the session's: a clean auto run asks first, and a manual rebase takes it back", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.delivered).toHaveLength(1);
    expect(w.repoT.layers(id)[1]!.conflictKey).not.toBeNull();
    // trunk 又把 b.txt 删了：现在干净地 rebase 得过去，但 b 的冲突在 session 手里
    g(w.hub, "fetch", "-q", "origin");
    g(w.hub, "rm", "-q", "b.txt");
    g(w.hub, "commit", "-q", "-m", "main drops b.txt");
    g(w.hub, "push", "-q", "origin", "main");
    const before = w.tips(BRANCHES);
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "needs_confirm", detail: { confirm: { why: "handoff", branches: ["b", "c", "d"] } } });
    expect(w.tips(BRANCHES)).toEqual(before);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "confirm", branch: "b", detail: "handoff" }));
    expect((await w.svc.rebaseNow(id)).ok).toBe(true);
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", outcome: "rebased" });
    expect(w.repoT.layers(id)[1]!.conflictKey).toBeNull();
    // 层收回来了：还排在 session 信箱里没送的那条旧冲突要撤回
    expect(w.withdrawn).toEqual(["B:b"]);
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
  });

  it("asks before handing a new conflict above a layer whose conflict is still in a session's hands", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(w.delivered).toHaveLength(1);
    // trunk 把 b.txt 删了（b 干净了），又加了一个和 d 冲突的 d.txt：冲突在 d，b 的冲突还在 session 手里
    g(w.hub, "fetch", "-q", "origin");
    g(w.hub, "rm", "-q", "b.txt");
    writeFileSync(join(w.hub, "d.txt"), "main's d\n");
    g(w.hub, "add", "d.txt");
    g(w.hub, "commit", "-q", "-m", "main drops b.txt, adds d.txt");
    g(w.hub, "push", "-q", "origin", "main");
    const before = w.tips(BRANCHES);
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "needs_confirm", detail: { confirm: { why: "handoff", branches: ["b", "c", "d"] } } });
    expect(w.delivered).toHaveLength(1);
    expect(w.tips(BRANCHES)).toEqual(before);
    // 确认了：d 的冲突交给 D
    await w.svc.rebaseNow(id);
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "manual", outcome: "conflict" });
    expect(w.delivered.at(-1)!.ticketKey).toBe("D");
  });

  it("turns off the rerere an older Shipherd enabled, once; the session's command reuses no old resolution even with rerere on", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      await defineAll(w);
      // 旧版留下的：栈、local 层的 rerere.enabled=true 和共用的 rr-cache；然后升级成这一版
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      const rr = join(w.repo, ".git", "rr-cache");
      mkdirSync(join(rr, "old"), { recursive: true });
      w.svc = upgraded(w);
      w.pushMain("b.txt", "main's b\n");
      await w.svc.tick();
      expect(() => g(w.repo, "config", "--local", "--get", "rerere.enabled")).toThrow();
      expect(existsSync(rr)).toBe(false);
      expect(readdirSync(join(w.repo, ".git")).some((f) => f.startsWith("rr-cache.shipherd-off-"))).toBe(true);
      expect(JSON.parse(readFileSync(rerereFile(w), "utf8"))).toEqual({ candidates: [w.repo], done: [w.repo] });
      // session 开着 rerere 解过一次、记下解法又放弃了；之后就算 rerere 又开着，照提示的命令 rebase 也不会套用
      const cmd = /git -c rerere\.enabled=false rebase --onto (\S+) (\S+)/.exec(w.delivered[0]!.text)!;
      const wt = join(tempDir(), "wt-b");
      g(w.repo, "worktree", "add", "-q", wt, "b");
      try {
        g(wt, "-c", "rerere.enabled=true", "rebase", "-q", "--onto", cmd[1]!, cmd[2]!);
      } catch {
        // 冲突
      }
      writeFileSync(join(wt, "b.txt"), "abandoned\n");
      g(wt, "-c", "rerere.enabled=true", "rerere");
      g(wt, "rebase", "--abort");
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      const r = spawnSync("git", ["-c", "rerere.enabled=false", "rebase", "--onto", cmd[1]!, cmd[2]!], { cwd: wt, encoding: "utf8" });
      expect(`${r.stdout}${r.stderr}`).not.toContain("previous resolution");
      expect(readFileSync(join(wt, "b.txt"), "utf8")).toContain("<<<<<<<");
      g(wt, "rebase", "--abort");
      g(w.repo, "worktree", "remove", "--force", wt);
      // 用户自己又开了：只清一次，重启以后也不再动
      const again = new StackService(w.deps);
      w.pushMain("x.txt", "x\n");
      w.advance(5 * 60_000);
      await again.tick();
      expect(g(w.repo, "config", "--local", "--get", "rerere.enabled")).toBe("true");
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it.each([
    ["the user set rerere globally", (repo: string, globalFile: string) => writeFileSync(globalFile, "[rerere]\n\tenabled = true\n")],
    ["the local config also has autoUpdate", (repo: string) => g(repo, "config", "--local", "rerere.autoUpdate", "true")],
    ["the local value is not Shipherd's \"true\"", (repo: string) => g(repo, "config", "--local", "rerere.enabled", "yes")],
  ])("leaves rerere alone when %s", async (_label, setup) => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      await defineAll(w);
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      setup(w.repo, globalFile);
      const before = g(w.repo, "config", "--local", "--get", "rerere.enabled");
      await upgraded(w).tick();
      expect(g(w.repo, "config", "--local", "--get", "rerere.enabled")).toBe(before);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("cleans a repository whose old stack was deleted and only ever had no-change runs (BTL-278)", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      // 旧版在这里建过栈、跑过（没变化的 run 不留行），后来删了；升级以后又建了一个
      const old = await defineAll(w);
      w.repoT.remove(old);
      expect(w.repoT.runs(old)).toEqual([]);
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      w.svc = upgraded(w);
      await defineAll(w);
      w.pushMain("x.txt", "x\n");
      await w.svc.tick();
      expect(() => g(w.repo, "config", "--local", "--get", "rerere.enabled")).toThrow();
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("cleans a repository whose stacks were all deleted after the upgrade and never came back (BTL-278)", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      const old = await defineAll(w);
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      // 升级时栈还在（算候选），还没跑过一轮就删了，之后这个仓库再没有栈
      w.svc = upgraded(w);
      w.repoT.remove(old);
      expect(w.repoT.list()).toEqual([]);
      await w.svc.tick();
      expect(() => g(w.repo, "config", "--local", "--get", "rerere.enabled")).toThrow();
      expect(JSON.parse(readFileSync(rerereFile(w), "utf8"))).toEqual({ candidates: [w.repo], done: [w.repo] });
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("keeps the rerere candidates in memory when the record can't be written, instead of recomputing them from later stacks (BTL-278)", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      // 升级时没有栈：没有候选。记录读不了也写不进去（那个路径是个目录）
      rmSync(rerereFile(w), { force: true });
      mkdirSync(rerereFile(w), { recursive: true });
      const svc = new StackService(w.deps);
      w.svc = svc;
      // 之后建的栈、用户自己开的 rerere：不能因为重读不到记录就把它当成旧版留下的
      await defineAll(w);
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      w.pushMain("x.txt", "x\n");
      await svc.tick();
      expect(g(w.repo, "config", "--local", "--get", "rerere.enabled")).toBe("true");
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("leaves the rerere a user turned on in a repository that got its first stack after the upgrade (BTL-278)", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      await defineAll(w);
      // 这一版启动以后才建的栈：local 层的 rerere 是用户自己开的
      g(w.repo, "config", "--local", "rerere.enabled", "true");
      w.pushMain("x.txt", "x\n");
      await w.svc.tick();
      expect(w.repoT.lastRun(w.repoT.list()[0]!.id)).toMatchObject({ outcome: "rebased" });
      expect(g(w.repo, "config", "--local", "--get", "rerere.enabled")).toBe("true");
      // 跑过一次以后也不再算候选（候选只在第一次建文件时定）
      const again = new StackService(w.deps);
      w.pushMain("y.txt", "y\n");
      w.advance(5 * 60_000);
      await again.tick();
      expect(g(w.repo, "config", "--local", "--get", "rerere.enabled")).toBe("true");
      expect(JSON.parse(readFileSync(rerereFile(w), "utf8"))).toEqual({ candidates: [], done: [w.repo] });
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("records a failed --unset (several values) once instead of retrying every tick (BTL-278)", async () => {
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const globalFile = join(tempDir(), "gitconfig");
    writeFileSync(globalFile, "");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      const w = world({ policy: { dailyRebase: false } });
      await defineAll(w);
      g(w.repo, "config", "--local", "--add", "rerere.enabled", "true");
      g(w.repo, "config", "--local", "--add", "rerere.enabled", "true");
      const record = vi.fn();
      w.deps.record = record;
      await upgraded(w).tick();
      w.advance(5 * 60_000);
      await new StackService(w.deps).tick();
      const calls = record.mock.calls.filter((c) => c[0] === "stack.rerere_cleanup");
      expect(calls).toEqual([["stack.rerere_cleanup", { cleaned: false, failed: true }]]);
      expect(g(w.repo, "config", "--local", "--get-all", "rerere.enabled").split("\n")).toEqual(["true", "true"]);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("never turns rerere on, and never pushes a resolution its session threw away", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("b.txt", "main's b\n");
    await w.svc.tick();
    expect(() => g(w.repo, "config", "--local", "--get", "rerere.enabled")).toThrow();
    const cmd = /git -c rerere\.enabled=false rebase --onto (\S+) (\S+)/.exec(w.delivered[0]!.text)!;
    // session 在自己的 worktree 里开着 rerere 试了一次、记下了一个解法，又放弃了
    const wt = join(tempDir(), "wt-b");
    g(w.repo, "worktree", "add", "-q", wt, "b");
    try {
      g(wt, "-c", "rerere.enabled=true", "rebase", "-q", "--onto", cmd[1]!, cmd[2]!);
    } catch {
      // 冲突
    }
    writeFileSync(join(wt, "b.txt"), "b\n");
    g(wt, "-c", "rerere.enabled=true", "rerere");
    g(wt, "rebase", "--abort");
    g(w.repo, "worktree", "remove", "--force", wt);
    const before = w.tips(BRANCHES);
    const remote = w.remoteTips(BRANCHES);
    w.pushMain("x.txt", "x\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    await w.svc.rebaseNow(id);
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "conflict" });
    expect(w.tips(BRANCHES)).toEqual(before);
    expect(w.remoteTips(BRANCHES)).toEqual(remote);
    expect(w.external.filter((e) => e.kind === "force_push")).toEqual([]);
  });

  it("after rewriting layers on its own, asks each layer's session to build and test, and says so on the Now page until someone takes over", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.delivered).toEqual([]);
    expect(w.verify.map((v) => v.ticketKey)).toEqual(["A", "B", "C", "D"]);
    const vb = w.verify.find((v) => v.ticketKey === "B")!.text;
    expect(vb).toContain(w.tip("b").slice(0, 7));
    expect(vb).toMatch(/没有编译|didn't build/);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "rewritten", branches: ["a", "b", "c", "d"] }));
    // b 的 session 接手提交了：b 不再算「没人看过」
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b-fix.txt", "fix\n", "b fix");
    g(w.repo, "checkout", "-q", "main");
    w.advance(60_000);
    await w.svc.tick();
    expect(w.svc.notices().filter((n) => n.reason === "rewritten").flatMap((n) => n.branches ?? [])).not.toContain("b");
    // 一天以后不再提醒
    w.advance(25 * 3600_000);
    expect(w.svc.notices().filter((n) => n.reason === "rewritten")).toEqual([]);
  });

  it("withdraws a queued verify request when the layer then gets a conflict", async () => {
    const w = world({ policy: { dailyRebase: false } });
    await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.verify).toHaveLength(4);
    w.pushMain("b.txt", "main's b\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.delivered.map((d) => d.ticketKey)).toEqual(["B"]);
    expect(w.verifyWithdrawn).toContain("B:b");
  });

  it("withdraws the verify request on a conflict even when conflicts aren't handed to sessions", async () => {
    const w = world({ policy: { dailyRebase: false } });
    await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.verify).toHaveLength(4);
    w.policy.setLayer({ kind: "global" }, { autoRebase: true, dailyRebase: false, conflictToSession: false });
    w.pushMain("b.txt", "main's b\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(w.repoT.list()[0]!.id)).toMatchObject({ outcome: "conflict" });
    expect(w.delivered).toEqual([]);
    expect(w.verifyWithdrawn).toContain("B:b");
  });

  it("does not catch up a push of a tip that gained conflict markers; a git error skips the push too", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    const remote = w.remoteTips(BRANCHES);
    // 旧版留下的、还没推出去的 b：文件里有冲突标记
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "<<<<<<< ours\nb\n=======\nmain's b\n>>>>>>> theirs\n");
    g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
    g(w.repo, "checkout", "-q", "main");
    const lb = w.repoT.layers(id)[1]!;
    w.repoT.updateLayer(lb.id, { tipSha: w.tip("b") });
    // d 记下的起点 git 里没有：检查做不了，也不推
    w.repoT.updateLayer(w.repoT.layers(id)[3]!.id, { baseSha: "f".repeat(40) });
    on = true;
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTip("a")).toBe(w.tip("a"));
    expect(w.remoteTip("c")).toBe(w.tip("c"));
    expect(w.remoteTip("b")).toBe(remote[1]);
    expect(w.repoT.layers(id)[1]!.remoteOkSha).toBe(remote[1]);
    expect(w.remoteTip("d")).toBe(remote[3]);
  });

  it("checks a held-back push for conflict markers before reading PRs, once per pair of tips, and says so on the Now page (BTL-278)", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const logs: string[] = [];
    w.deps.log = (m: string) => void logs.push(m);
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    const remote = w.remoteTips(BRANCHES);
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "<<<<<<< ours\nb\n=======\nmain's b\n>>>>>>> theirs\n");
    g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
    g(w.repo, "checkout", "-q", "main");
    const lb = w.repoT.layers(id)[1]!;
    w.repoT.updateLayer(lb.id, { tipSha: w.tip("b") });
    on = true;
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTip("c")).toBe(w.tip("c"));
    expect(w.remoteTip("b")).toBe(remote[1]);
    const gh = await import("./gh-stack");
    const n0 = vi.mocked(gh.openPrs).mock.calls.length;
    for (let i = 0; i < 3; i++) {
      w.advance(60_000);
      await w.svc.tick();
    }
    // 只剩 b 等着补推、b 又有标记：不读 PR，也不重查、不重复记
    expect(vi.mocked(gh.openPrs).mock.calls.length).toBe(n0);
    expect(logs.filter((m) => m.includes("conflict markers in b.txt"))).toHaveLength(1);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b", files: ["b.txt"], ticketKey: "B" }));
    // 标记解掉、顶端换了：重查，推出去，提醒没了
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "b\n");
    g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
    g(w.repo, "checkout", "-q", "main");
    w.repoT.updateLayer(lb.id, { tipSha: w.tip("b") });
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTip("b")).toBe(w.tip("b"));
    expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([]);
  });

  it("the next automatic run doesn't push the conflict markers a held-back push was stopped for (BTL-278)", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    // 改写后没推出去的 b 里有冲突标记（比如旧版套用 rerere 留下的），远端那份没有
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "<<<<<<< ours\nb\n=======\nmain's b\n>>>>>>> theirs\n");
    g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
    g(w.repo, "checkout", "-q", "main");
    const lb = w.repoT.layers(id)[1]!;
    w.repoT.updateLayer(lb.id, { tipSha: w.tip("b") });
    on = true;
    w.advance(60_000);
    await w.svc.tick();
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b" }));
    const held = w.remoteTip("b");
    // trunk 又动了：自动 run 改写整个栈（引擎按改写前的本地顶端比，标记当成层自己的放过去），推之前按远端那份再查一次
    w.pushMain("y.txt", "y\n");
    w.advance(5 * 60_000);
    w.verify.length = 0;
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "rebased" });
    expect(w.remoteTip("b")).toBe(held);
    expect(g(w.remote, "show", "b:b.txt")).not.toContain("<<<<<<<");
    // 它下面的 a 照推；叠在它上面的 c、d 先不推（不然 c、d 会把 b 的标记带上远端）
    expect(w.remoteTip("a")).toBe(w.tip("a"));
    for (const b of ["c", "d"]) expect(w.remoteTip(b)).not.toBe(w.tip(b));
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b", files: ["b.txt"] }));
    // b 的 session 收到的核对请求说的是推之前查出了问题，不是「强推开关关着」
    const vb = w.verify.find((v) => v.ticketKey === "B")!.text;
    expect(vb).toMatch(/推之前查出了问题|found a problem before pushing/);
    expect(vb).not.toMatch(/开关关着|switch is off/);
    // 手动 rebase 也不推它
    await w.svc.rebaseNow(id);
    expect(w.remoteTip("b")).toBe(held);
    expect(g(w.remote, "show", "b:b.txt")).not.toContain("<<<<<<<");
  });

  it("checks again in a while when the conflict-marker check itself failed, instead of holding the push for good (BTL-278)", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    const remote = w.remoteTips(BRANCHES);
    // git grep 出错（这里是坏掉的配置）：查不了，先不推
    g(w.repo, "config", "grep.threads", "abc");
    on = true;
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTips(BRANCHES)).toEqual(remote);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", files: [] }));
    // 好了以后：过一会儿（5 分钟）再查，干净就推，提醒没了
    g(w.repo, "config", "--unset", "grep.threads");
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTips(BRANCHES)).toEqual(remote);
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
    expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([]);
  });

  it("doesn't force-push the layers above a layer held back for conflict markers; pushes them all once it's fixed (BTL-278)", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    // b 改写过、没推出去，又被改成带冲突标记的样子；force_push 打开以后 b 被拦下
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "<<<<<<< ours\nb\n=======\nmain's b\n>>>>>>> theirs\n");
    g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
    g(w.repo, "checkout", "-q", "main");
    const lb = w.repoT.layers(id)[1]!;
    w.repoT.updateLayer(lb.id, { tipSha: w.tip("b") });
    on = true;
    w.advance(60_000);
    await w.svc.tick();
    const held = w.remoteTips(BRANCHES);
    // trunk 又动了：这一轮改写了 c、d（它们叠在带标记的 b 上），b 不推，c、d 也不推
    w.pushMain("y.txt", "y\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.remoteTip("b")).toBe(held[1]);
    expect(w.remoteTips(["c", "d"])).toEqual(held.slice(2));
    expect(w.remoteTip("c")).not.toBe(w.tip("c"));
    for (const b of ["b", "c", "d"]) expect(g(w.remote, "show", `${b}:b.txt`)).not.toContain("<<<<<<<");
    // 也不在补推里推上去，补推也不为它们去读 PR（每分钟一次 gh）
    const readPrs = vi.spyOn(w.svc as unknown as { readPrs: (...a: unknown[]) => Promise<boolean> }, "readPrs");
    for (let i = 0; i < 3; i++) {
      w.advance(60_000);
      await w.svc.tick();
    }
    expect(w.remoteTips(["c", "d"])).toEqual(held.slice(2));
    expect(readPrs).not.toHaveBeenCalled();
    readPrs.mockRestore();
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b", files: ["b.txt"] }));
    // session 去掉标记、提交：b、c、d 都推上去
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "b fixed\n");
    g(w.repo, "commit", "-q", "-a", "-m", "fix markers");
    g(w.repo, "checkout", "-q", "main");
    for (let i = 0; i < 3; i++) {
      w.advance(60_000);
      await w.svc.tick();
    }
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
    for (const b of ["b", "c", "d"]) expect(g(w.remote, "show", `${b}:b.txt`)).not.toContain("<<<<<<<");
    expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([]);
  });

  it("doesn't push a never-pushed new bottom that carries conflict markers, nor open its PR; does both once it's fixed (BTL-278)", async () => {
    const w = world();
    const id = await defineAll(w);
    for (const b of ["b", "c", "d"]) {
      g(w.remote, "branch", "-D", b);
      g(w.repo, "update-ref", "-d", `refs/remotes/origin/${b}`);
    }
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "<<<<<<< ours\nb\n=======\nmain's b\n>>>>>>> theirs\n");
    g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
    g(w.repo, "checkout", "-q", "main");
    for (const b of ["c", "d"]) {
      g(w.repo, "checkout", "-q", b);
      g(w.repo, "rebase", "-q", "--onto", b === "c" ? "b" : "c", `${b}~1`);
    }
    g(w.repo, "checkout", "-q", "main");
    for (const l of w.repoT.layers(id)) w.repoT.updateLayer(l.id, { tipSha: w.tip(l.branch) });
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    await w.svc.tick();
    expect(g(w.remote, "for-each-ref", "refs/heads/b")).toBe("");
    expect(w.external.filter((e) => e.kind === "branch_push")).toEqual([]);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b", files: ["b.txt"], where: "new_bottom" }));
    // 去掉标记、提交：下一轮推上去、开 PR
    g(w.repo, "checkout", "-q", "b");
    writeFileSync(join(w.repo, "b.txt"), "b fixed\n");
    g(w.repo, "commit", "-q", "-a", "-m", "fix markers");
    g(w.repo, "checkout", "-q", "main");
    for (let i = 0; i < 3; i++) {
      w.advance(60_000);
      await w.svc.tick();
    }
    expect(g(w.remote, "show", "b:b.txt")).toBe("b fixed");
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toHaveLength(1);
    expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([]);
  });

  it("in a reverse fork (layers on the fork, the stack on origin) doesn't create an unconfigured new bottom on origin; says how to name its remote (BTL-278)", async () => {
    const w = world();
    const id = await defineAll(w);
    const fork = join(tempDir(), "fork.git");
    g(tempDir(), "clone", "-q", "--bare", w.remote, fork);
    g(w.repo, "remote", "add", "fork", fork);
    g(w.repo, "fetch", "-q", "fork");
    for (const b of ["b", "c", "d"]) {
      g(w.remote, "branch", "-D", b);
      g(w.repo, "update-ref", "-d", `refs/remotes/origin/${b}`);
    }
    g(fork, "branch", "-D", "b");
    g(w.repo, "update-ref", "-d", "refs/remotes/fork/b");
    g(w.repo, "config", "branch.c.pushRemote", "fork");
    g(w.repo, "config", "branch.d.pushRemote", "fork");
    const head = w.mergeOnHub("a", "squash");
    await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
    await w.svc.tick();
    expect(g(w.remote, "for-each-ref", "refs/heads/b")).toBe("");
    expect(g(fork, "for-each-ref", "refs/heads/b")).toBe("");
    expect(w.external.filter((e) => e.kind === "branch_push")).toEqual([]);
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
    const n = w.svc.notices().find((x) => x.reason === "no_push_remote");
    expect(n).toMatchObject({ stackId: id, branch: "b" });
    // 指定了推到 fork：下一轮在 fork 上建、开 PR，origin 上照旧没有
    g(w.repo, "config", "branch.b.pushRemote", "fork");
    w.advance(60_000);
    await w.svc.tick();
    expect(g(fork, "rev-parse", "b")).toBe(w.tip("b"));
    expect(g(w.remote, "for-each-ref", "refs/heads/b")).toBe("");
    expect(fake.calls.filter((c) => c.fn === "prCreate")).toHaveLength(1);
    expect(w.svc.notices().filter((x) => x.reason === "no_push_remote")).toEqual([]);
  });

  it("an automatic run doesn't force-push a layer whose conflict-marker check couldn't be done (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const svc = w.svc as unknown as { markersVsRemote: (s: unknown, l: { branch: string }, ...rest: unknown[]) => Promise<string[] | null> };
    const real = svc.markersVsRemote.bind(w.svc);
    vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (l.branch === "b" ? real(s, l, rest[0], rest[1], NO_BASE) : real(s, l, ...rest)));
    const remoteB = w.remoteTip("b");
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.tip("b")).not.toBe(remoteB);
    expect(w.remoteTip("b")).toBe(remoteB);
    expect(w.remoteTip("a")).toBe(w.tip("a"));
    expect(w.repoT.layers(id)[1]!.remoteOkSha).toBe(remoteB);
  });

  it("pushes a layer whose own commits carry marker-like lines after the trunk adds more to the same file (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const body = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const block = (n: string) => `<<<<<<< example ${n}\n>>>>>>> example ${n}\n`;
    w.pushMain("doc.md", body);
    await w.svc.tick();
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
    // b 自己的提交在 doc.md 开头写了一段像冲突标记的例子，已经推上去了
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "doc.md", block("b") + body, "b: doc example");
    g(w.repo, "checkout", "-q", "main");
    g(w.repo, "push", "-q", "origin", "b");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
    // trunk 在 doc.md 末尾也加了一段：改写后的 b 有两段，一段是它自己的（远端那份就有），一段来自新起点，都不算新冒出来的
    w.pushMain("doc.md", body + block("main"));
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "rebased" });
    expect(g(w.repo, "show", "b:doc.md")).toBe((block("b") + body + block("main")).trimEnd());
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
  });

  it("records which layers' sessions got the verify request, and tells each why its rewrite wasn't pushed (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" });
    const id = await defineAll(w);
    // d 从没推过
    g(w.remote, "branch", "-D", "d");
    g(w.repo, "update-ref", "-d", "refs/remotes/origin/d");
    const deliver = w.deps.deliver;
    w.deps.deliver = vi.fn(async (...a: Parameters<typeof deliver>) => (a[2] === "verify" && a[0].ticketKey === "C" ? false : deliver(...a)));
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    const lr = w.repoT.lastRun(id)!;
    expect(lr).toMatchObject({ outcome: "rebased" });
    expect(lr.detail.verifyAsked).toEqual(["a", "b", "d"]);
    expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "rewritten", branches: BRANCHES, asked: ["a", "b", "d"] }));
    const text = (k: string) => w.verify.find((v) => v.ticketKey === k)!.text;
    expect(text("A")).toMatch(/「强推」开关关着|Force push switch is off/);
    expect(text("D")).toMatch(/远端还没有这个分支|the remote doesn't have this branch yet/);
    expect(text("D")).not.toMatch(/开关关着|switch is off/);
  });

  it("works out each layer's push remote once per round (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    const spy = vi.spyOn(w.svc as unknown as { pushTargetNow: (repo: string, r: string, b: string, h: string | null) => Promise<unknown> }, "pushTargetNow");
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
    const per = new Map<string, number>();
    for (const c of spy.mock.calls) per.set(c[2], (per.get(c[2]) ?? 0) + 1);
    expect([...per.values()].every((n) => n === 1)).toBe(true);
    // 下一轮重新认（用户可能刚改了 pushRemote）：哪怕离上一轮没多久（b 有了新提交）
    w.advance(10_000);
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b2.txt", "b2\n", "b two");
    g(w.repo, "checkout", "-q", "main");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "layer_commits", outcome: "rebased" });
    expect(Math.max(...[...new Map(spy.mock.calls.map((c) => [c[2], spy.mock.calls.filter((x) => x[2] === c[2]).length])).values()])).toBe(2);
  });

  it("backs off reading PRs for a held-back push when they can't be read (BTL-278)", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    const remote = w.remoteTips(BRANCHES);
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    vi.mocked(gh.openPrs).mockResolvedValue(null);
    try {
      on = true;
      const n0 = vi.mocked(gh.openPrs).mock.calls.length;
      for (let i = 0; i < 4; i++) {
        w.advance(60_000);
        await w.svc.tick();
      }
      // 第一次读不到，之后 5 分钟内不再读
      expect(vi.mocked(gh.openPrs).mock.calls.length - n0).toBe(1);
      expect(w.remoteTips(BRANCHES)).toEqual(remote);
      vi.mocked(gh.openPrs).mockImplementation(impl);
      w.advance(2 * 60_000);
      await w.svc.tick();
      expect(w.remoteTip("b")).toBe(w.tip("b"));
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });

  it("after a day of unreadable PRs on an unknown host, says why and how to sign gh in (BTL-278)", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const url = "https://git.mycorp.com/acme/app.git";
    const slug = parseRemoteSlug(url);
    w.deps.slugOf = async () => slug;
    w.deps.remoteSlugs = async () => [slug!];
    g(w.repo, "remote", "set-url", "origin", url);
    g(w.repo, "config", `url.${w.remote}.insteadOf`, url);
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    vi.mocked(gh.openPrs).mockResolvedValue(null);
    try {
      const id = await defineAll(w);
      w.pushMain("x.txt", "x\n");
      await w.svc.tick();
      expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred" });
      expect(w.svc.notices().filter((n) => n.reason === "prs_unreadable")).toEqual([]);
      for (let i = 0; i < 30; i++) {
        w.advance(60 * 60_000);
        await w.svc.tick();
      }
      expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "prs_unreadable", host: "git.mycorp.com" }));
      expect(w.svc.notices().filter((n) => n.reason === "stuck")).toEqual([]);
    } finally {
      vi.mocked(gh.openPrs).mockImplementation(impl);
    }
  });

  it("does not catch up a push while a run of the same stack is still going", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    const remote = w.remoteTips(BRANCHES);
    on = true;
    // 一次手动 run 停在读 PR 上
    const gh = await import("./gh-stack");
    const impl = vi.mocked(gh.openPrs).getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.mocked(gh.openPrs).mockImplementationOnce(async (...a) => (await gate, impl(...a)));
    const n0 = vi.mocked(gh.openPrs).mock.calls.length;
    const manual = w.svc.rebaseNow(id);
    await vi.waitFor(() => expect(vi.mocked(gh.openPrs).mock.calls.length).toBeGreaterThan(n0));
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTips(BRANCHES)).toEqual(remote);
    release();
    await manual;
  });

  it("does not catch up a push onto a layer under review until someone confirms", async () => {
    let on = false;
    const w = world({ policy: { dailyRebase: false }, allow: (k) => k !== "force_push" || on });
    const id = await defineAll(w);
    w.pushMain("x.txt", "x\n");
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(w.remoteTip("a")).not.toBe(w.tip("a"));
    // 这期间有人把 a 开成了 PR、在 review
    openPr(1, "a", "main", false);
    on = true;
    w.advance(60_000);
    await w.svc.tick();
    expect(w.remoteTip("a")).not.toBe(w.tip("a"));
    expect(w.remoteTips(["b", "c", "d"])).toEqual(w.tips(["b", "c", "d"]));
    expect((await w.svc.rebaseNow(id)).ok).toBe(true);
    expect(w.remoteTip("a")).toBe(w.tip("a"));
  });

  it("asks before an autosquash rewrites a layer under review, and the confirm does the autosquash", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    await w.svc.tick();
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b-fix.txt", "fix\n", "fixup! b one");
    g(w.repo, "checkout", "-q", "main");
    await w.svc.tick(); // layer_commits：c、d 接上去
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "layer_commits", outcome: "rebased" });
    openPr(2, "b", "a", false);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "autosquash", outcome: "needs_confirm" });
    expect(g(w.repo, "log", "--format=%s", "main..b")).toBe("fixup! b one\nb one\na one");
    await w.svc.rebaseNow(id);
    expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
    expect(g(w.repo, "log", "--format=%s", "main..b")).toBe("b one\na one");
  });

  it("does not fold a trunk-update confirm into an autosquash one: the confirm then moves the stack onto trunk", async () => {
    const w = world({ policy: { dailyRebase: false } });
    const id = await defineAll(w);
    await w.svc.tick();
    g(w.repo, "checkout", "-q", "b");
    commit(w.repo, "b-fix.txt", "fix\n", "fixup! b one");
    g(w.repo, "checkout", "-q", "main");
    await w.svc.tick();
    openPr(2, "b", "a", false);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "autosquash", outcome: "needs_confirm", detail: { autosquash: true } });
    w.pushMain("x.txt", "x\n");
    w.advance(5 * 60_000);
    await w.svc.tick();
    expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "needs_confirm" });
    expect(w.repoT.lastRun(id)!.detail.autosquash).toBeUndefined();
    await w.svc.rebaseNow(id);
    expect(g(w.repo, "merge-base", "--is-ancestor", "origin/main", "d") === "").toBe(true);
  });

  it("an explicit repo-level off beats a semi epic, a global off does not, and the view says which", async () => {
    const w = world({ autoRebase: false });
    const id = await defineAll(w);
    const name = w.repoT.get(id)!.name;
    const card = async () => (await w.svc.view({ featureId: null })).stacks[0]!;
    w.deps.overlay = (base) => ({ ...base, autoRebase: true });
    expect(w.svc.policyOf(w.repoT.get(id)!).autoRebase).toBe(true);
    expect(await card()).toMatchObject({ autoRebase: true, autoRebaseBy: "epic" });
    expect(w.svc.epicNote({ kind: "global" })).toEqual({ on: [name], ignored: [] });
    w.policy.setLayer({ kind: "repo", slug: "acme/app" }, { autoRebase: false });
    expect(w.svc.policyOf(w.repoT.get(id)!).autoRebase).toBe(false);
    expect(await card()).toMatchObject({ autoRebase: false, autoRebaseBy: "explicit_off" });
    expect(w.svc.epicNote({ kind: "repo", slug: "acme/app" })).toEqual({ on: [], ignored: [name] });
    expect(w.svc.epicNote({ kind: "repo", slug: "other/repo" })).toEqual({ on: [], ignored: [] });
    w.policy.setLayer({ kind: "repo", slug: "acme/app" }, {});
    w.deps.overlay = undefined;
    expect(await card()).toMatchObject({ autoRebase: false, autoRebaseBy: "policy" });
  });
});
