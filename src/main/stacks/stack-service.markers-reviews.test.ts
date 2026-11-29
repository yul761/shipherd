// StackService：每次推之前查冲突标记：按复核轮次（a69fa1d7、d00ad481、494027cc）分组的用例。
// BTL-281：原来和别的组一起在 stack-service.test.ts 里，按 describe 拆开好让它们分到不同 worker 并行跑；夹具在 stack-service.fixture.ts。
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalActionKind } from "../../shared/external";
import type { ExternalDetail } from "../external/actions";
import * as gh from "./gh-stack";
import type { CreatePr } from "./gh-stack";
import { T } from "./pr-text";
import { g, commit, BRANCHES, NO_BASE, gitWorld, world, type World, defineAll, openPr, MARK, amendB, fixB, onRemote, unpushBCD, type Spy } from "./stack-service.fixture";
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

describe("StackService checks every push for conflict markers (BTL-278, seventh review)", () => {
  describe("review of a69fa1d7", () => {
    it("a closed ticket's layer stops the whole stack: nothing is rewritten, pushed or opened as a draft, and the notice names it", async () => {
      const w = world({ policy: { dailyRebase: false } });
      const id = await defineAll(w);
      const owned = w.deps.owned;
      let closed = true;
      w.deps.owned = (r, b) => (closed && b === "c" ? null : owned(r, b));
      const before = w.tips(BRANCHES);
      const remoteBefore = w.remoteTips(BRANCHES);
      w.pushMain("x.txt", "x\n");
      w.advance(60_000);
      await w.svc.tick();
      expect(w.tips(BRANCHES)).toEqual(before);
      expect(w.remoteTips(BRANCHES)).toEqual(remoteBefore);
      expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: "ticket closed or archived: c" });
      expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([expect.objectContaining({ stackId: id, branch: "c", branches: ["c"], ticketKey: "C" })]);
      // 不会过一天变成一条「卡住了」：ticket_closed 那条已经说了
      w.advance(25 * 3600_000);
      await w.svc.tick();
      expect(w.svc.notices().filter((n) => n.reason === "stuck")).toEqual([]);
      expect(w.tips(BRANCHES)).toEqual(before);
      // 「马上 rebase」也不改写，说清楚为什么
      const now = await w.svc.rebaseNow(id);
      expect(now.ok).toBe(false);
      expect(now.message).toContain("c");
      expect(w.tips(BRANCHES)).toEqual(before);
      // 开 draft：这一层关掉的、要先推的父层关掉的，都不推、不开
      unpushBCD(w);
      const [, , lc, ld] = w.repoT.layers(id);
      for (const l of [lc!, ld!]) {
        const r = await w.svc.setLayerMode(l.id, "draft");
        expect(r).toMatchObject({ ok: false });
        expect(r.message).toContain("c ");
      }
      expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
      expect(w.external.filter((e) => e.kind === "branch_push")).toEqual([]);
      expect(onRemote(w, "c") || onRemote(w, "d")).toBe(false);
      // ticket 又打开了：下一轮就 rebase，提醒也没了
      closed = false;
      for (const b of ["b", "c", "d"]) g(w.repo, "push", "-q", "origin", b);
      w.advance(60_000);
      await w.svc.tick();
      expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
      expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([]);
    });

    it("restoring the backups doesn't rewrite a closed ticket's branch", async () => {
      const w = world({ policy: { dailyRebase: false } });
      const id = await defineAll(w);
      w.pushMain("m.txt", "m\n");
      await w.svc.tick();
      const after = w.tips(BRANCHES);
      const owned = w.deps.owned;
      w.deps.owned = (r, b) => (b === "c" ? null : owned(r, b));
      const r = await w.svc.restore(id);
      expect(r).toMatchObject({ ok: false });
      expect(r.message).toContain("c ");
      expect(w.tips(BRANCHES)).toEqual(after);
    });

    it("a closed ticket's layer becoming the bottom isn't opened as a PR", async () => {
      const w = world({ policy: { dailyRebase: false } });
      await defineAll(w);
      const owned = w.deps.owned;
      w.deps.owned = (r, b) => (b === "b" ? null : owned(r, b));
      const head = w.mergeOnHub("a", "squash");
      await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
      w.advance(60_000);
      await w.svc.tick();
      expect(fake.calls.filter((c) => c.fn === "prCreate")).toEqual([]);
      expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([expect.objectContaining({ branch: "b" })]);
    });

    it("a merged layer whose ticket is closed doesn't hold the stack up", async () => {
      const w = world({ policy: { dailyRebase: false } });
      const id = await defineAll(w);
      const head = w.mergeOnHub("a", "squash");
      await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
      const owned = w.deps.owned;
      w.deps.owned = (r, b) => (b === "a" ? null : owned(r, b));
      w.pushMain("x.txt", "x\n");
      w.advance(10 * 60_000);
      await w.svc.tick();
      // 跑到了引擎（新栈底 b 已经开成 ready PR，所以等确认），没因为 a 推迟
      expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "needs_confirm" });
      expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([]);
    });

    it("held-back notice goes once Shipherd itself pushes the holding layer after its check passes, force_push off above", async () => {
      let cOff = false;
      const w = world({ policy: { dailyRebase: false }, allow: (k, scope) => !(k === "force_push" && cOff && (scope?.ticketKey === "C" || scope?.ticketKey === "D")) });
      await defineAll(w);
      const svc = w.svc as unknown as Spy;
      const real = svc.markersVsRemote.bind(w.svc);
      let broken = true;
      vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (broken && l.branch === "b" ? real(s, l, rest[0], rest[1], NO_BASE) : real(s, l, ...rest)));
      w.pushMain("x.txt", "x\n");
      w.advance(60_000);
      await w.svc.tick();
      expect(w.svc.notices().find((n) => n.reason === "held_below")).toMatchObject({ branches: ["c", "d"], by: "b" });
      const before = w.remoteTip("b");
      cOff = true;
      broken = false;
      w.advance(60 * 60_000);
      await w.svc.tick();
      expect(w.remoteTip("b")).not.toBe(before);
      expect(w.remoteTip("b")).toBe(w.tip("b"));
      w.advance(60_000);
      await w.svc.tick();
      expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([]);
    });

    /** b 带着标记没推，c、d 因此被拦（「c、d 被 b 拦」），之后 c、d 的 force_push 关掉（不会再替它们查谁拦着）。 */
    async function heldByB(w: World): Promise<number> {
      const id = await defineAll(w);
      amendB(w);
      for (let i = 0; i < 3; i++) {
        w.advance(5 * 60_000);
        await w.svc.tick();
      }
      expect(w.svc.notices().find((n) => n.reason === "held_below")).toMatchObject({ branches: ["c", "d"], by: "b" });
      return id;
    }
    const offAbove = () => {
      const st = { cOff: false };
      return { st, allow: (k: ExternalActionKind, scope?: ExternalDetail["scope"]) => !(k === "force_push" && st.cOff && (scope?.ticketKey === "C" || scope?.ticketKey === "D")) };
    };

    it("removing the holding layer from the stack doesn't leave a held-back notice naming it", async () => {
      const { st, allow } = offAbove();
      const w = world({ policy: { dailyRebase: false }, allow });
      const id = await heldByB(w);
      st.cOff = true;
      expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
      for (let i = 0; i < 2; i++) {
        w.advance(5 * 60_000);
        await w.svc.tick();
      }
      expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([]);
    });

    it("a merged holding layer doesn't hold anything", async () => {
      const w = world({ policy: { dailyRebase: false } });
      const id = await heldByB(w);
      w.repoT.updateLayer(w.repoT.layers(id)[1]!.id, { state: "merged" });
      expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([]);
    });

    it("a tick doesn't touch the notices of a stack that's running; it does once the run is done", async () => {
      const { st, allow } = offAbove();
      const w = world({ policy: { dailyRebase: false }, allow });
      const id = await heldByB(w);
      st.cOff = true;
      g(w.repo, "push", "-q", "-f", "origin", "b");
      // 手动 rebase 停在 fetch 上（栈在跑）的时候来一个 tick
      const svc = w.svc as unknown as { fetch: (r: string, remote: string, force: boolean) => Promise<boolean> };
      const real = svc.fetch.bind(w.svc);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let blocked = false;
      vi.spyOn(svc, "fetch").mockImplementation(async (r, remote, force) => {
        if (force && !blocked) {
          blocked = true;
          await gate;
        }
        return real(r, remote, force);
      });
      const manual = w.svc.rebaseNow(id);
      await vi.waitFor(() => expect(blocked).toBe(true));
      w.advance(60_000);
      await w.svc.tick();
      expect(w.svc.notices().filter((n) => n.reason === "held_below")).not.toEqual([]);
      release();
      await manual;
      w.advance(60_000);
      await w.svc.tick();
      expect(w.svc.notices().filter((n) => n.reason === "held_below" || n.reason === "markers")).toEqual([]);
    });

    it("after a reorder only the layers still above the holding layer are listed as held", async () => {
      const { st, allow } = offAbove();
      const w = world({ policy: { dailyRebase: false }, allow });
      const id = await heldByB(w);
      st.cOff = true;
      expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "c", "b", "d"], source: "mcp", stackId: id })).ok).toBe(true);
      expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([expect.objectContaining({ branches: ["d"], by: "b" })]);
    });

    it("a layer with the same branch name in another repo's stack being pushed doesn't release this stack's held layers", async () => {
      const { st, allow } = offAbove();
      const w = world({ policy: { dailyRebase: false }, allow });
      await heldByB(w);
      // 另一个仓库里同样 a ← b ← c ← d 的栈：它的 b 也带着标记，然后它的 session 把 b 推了上去
      const other = gitWorld(BRANCHES);
      expect((await w.svc.define({ repoPath: other.repo, branches: BRANCHES, source: "mcp" })).ok).toBe(true);
      g(other.repo, "checkout", "-q", "b");
      writeFileSync(join(other.repo, "b.txt"), MARK);
      g(other.repo, "commit", "-q", "-a", "--amend", "--no-edit");
      g(other.repo, "checkout", "-q", "main");
      for (let i = 0; i < 2; i++) {
        w.advance(5 * 60_000);
        await w.svc.tick();
      }
      const otherId = w.repoT.list().find((s) => s.repoPath !== resolve(w.repo))!.id;
      expect(w.svc.notices().filter((n) => n.reason === "markers" && n.stackId === otherId)).not.toEqual([]);
      st.cOff = true;
      g(other.repo, "push", "-q", "-f", "origin", "b");
      w.advance(60_000);
      await w.svc.tick();
      expect(w.svc.notices().filter((n) => n.reason === "markers" && n.stackId === otherId)).toEqual([]);
      expect(w.svc.notices().filter((n) => n.reason === "held_below" && n.stackId !== otherId)).toEqual([expect.objectContaining({ branches: ["c", "d"], by: "b" })]);
    });

    it("with autoRebase off, a markers notice from opening a draft goes once the session pushes the layer itself", async () => {
      const w = world({ autoRebase: false });
      const id = await defineAll(w);
      unpushBCD(w);
      amendB(w);
      const lb = w.repoT.layers(id)[1]!;
      w.repoT.updateLayer(lb.id, { tipSha: w.tip("b") });
      expect((await w.svc.setLayerMode(lb.id, "draft")).ok).toBe(false);
      expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "b" }));
      g(w.repo, "push", "-q", "origin", "b");
      w.advance(5 * 60_000);
      await w.svc.tick();
      expect(w.svc.notices().filter((n) => n.reason === "markers")).toEqual([]);
    });

    it("logs when the layer was pushed with the very markers Shipherd found, not when the session fixed them first", async () => {
      for (const fixFirst of [false, true]) {
        const { st, allow } = offAbove();
        const w = world({ policy: { dailyRebase: false }, allow });
        await heldByB(w);
        const logs: string[] = [];
        w.deps.log = (m) => void logs.push(m);
        st.cOff = true;
        if (fixFirst) fixB(w);
        g(w.repo, "push", "-q", "-f", "origin", "b");
        w.advance(60_000);
        await w.svc.tick();
        expect(w.svc.notices().filter((n) => n.reason === "markers" || n.reason === "held_below")).toEqual([]);
        const hit = logs.filter((m) => m.includes("with the conflict markers Shipherd found"));
        expect(hit, `fixFirst ${fixFirst}`).toEqual(fixFirst ? [] : [expect.stringContaining("b was pushed at")]);
        if (!fixFirst) expect(hit[0]).toContain("b.txt");
      }
    });

    describe("review of d00ad481", () => {
      const prCreates = () => fake.calls.filter((c) => c.fn === "prCreate").map((c) => (c.args[0] as CreatePr).head);
      const prTouches = (n: number) => fake.calls.filter((c) => ["prEditBase", "prReady", "prEditTitle", "prEditBody", "prLabel"].includes(c.fn) && c.args[0] === n);

      it("a closed ticket's new bottom isn't pushed, opened, retargeted or marked ready when autoRebase is switched on after the merge; it is once the ticket reopens (P1, P1b)", async () => {
        for (const kind of ["pushed", "never pushed", "draft"] as const) {
          fake.prs.clear();
          fake.calls.length = 0;
          fake.next = 100;
          const w = world({ policy: { dailyRebase: false } });
          const id = await defineAll(w);
          const [la, lb] = w.repoT.layers(id);
          if (kind === "draft") {
            fake.prs.set(1, { number: 1, url: "https://github.com/acme/app/pull/1", state: "OPEN", isDraft: false, title: "A", body: "", base: "main", head: "a", headSha: null, labels: [] });
            w.repoT.updateLayer(la!.id, { prNumber: 1, prUrl: "https://github.com/acme/app/pull/1", state: "ready" });
            expect(await w.svc.setLayerMode(lb!.id, "draft")).toEqual({ ok: true });
            fake.calls.length = 0;
          }
          w.advance(60_000);
          await w.svc.tick();
          w.policy.setLayer({ kind: "global" }, { autoRebase: false, dailyRebase: false });
          if (kind === "never pushed") {
            g(w.remote, "branch", "-D", "b");
            g(w.repo, "update-ref", "-d", "refs/remotes/origin/b");
          }
          const owned = w.deps.owned;
          let closed = true;
          w.deps.owned = (r, b) => (closed && b === "b" ? null : owned(r, b));
          const head = w.mergeOnHub("a", "squash");
          await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
          w.policy.setLayer({ kind: "global" }, { autoRebase: true, dailyRebase: false });
          w.external.length = 0;
          for (let i = 0; i < 2; i++) {
            w.advance(60_000);
            await w.svc.tick();
          }
          expect(prCreates(), kind).toEqual([]);
          expect(prTouches(100), kind).toEqual([]);
          expect(w.external.filter((e) => e.kind === "branch_push" || e.kind === "pr_open"), kind).toEqual([]);
          expect(onRemote(w, "b"), kind).toBe(kind !== "never pushed");
          expect(w.repoT.layer(lb!.id)!.state, kind).toBe(kind === "draft" ? "draft" : "branch_only");
          // ticket 又打开了：这才提升
          closed = false;
          for (let i = 0; i < 2; i++) {
            w.advance(60_000);
            await w.svc.tick();
          }
          if (kind === "draft") expect(fake.calls.filter((c) => c.fn === "prReady"), kind).toEqual([expect.objectContaining({ args: [100] })]);
          else expect(prCreates(), kind).toEqual(["b"]);
          expect(w.repoT.layer(lb!.id)!.state, kind).toBe("ready");
        }
      });

      it("a closed ticket's new bottom isn't opened as a PR when pr_open is switched on after the merge (P1c)", async () => {
        let prOff = true;
        const w = world({ policy: { dailyRebase: false }, allow: (k) => !(k === "pr_open" && prOff) });
        const id = await defineAll(w);
        const head = w.mergeOnHub("a", "squash");
        await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: head, headBranch: "a" }, w.repo);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
        const owned = w.deps.owned;
        let closed = true;
        w.deps.owned = (r, b) => (closed && b === "b" ? null : owned(r, b));
        prOff = false;
        w.advance(60_000);
        await w.svc.tick();
        expect(prCreates()).toEqual([]);
        closed = false;
        w.advance(60_000);
        await w.svc.tick();
        expect(prCreates()).toEqual(["b"]);
      });

      it("a branch whose owner is now a different ticket counts as not live (stack held, no draft, no PR)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const owned = w.deps.owned;
        // c 的分支名被别的 ticket 拿去用了
        w.deps.owned = (r, b) => (b === "c" ? { ticketKey: "X", ticketRepoId: 9, ticketTitle: "other", worktree: null } : owned(r, b));
        const before = w.tips(BRANCHES);
        w.pushMain("x.txt", "x\n");
        w.advance(60_000);
        await w.svc.tick();
        expect(w.tips(BRANCHES)).toEqual(before);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", reason: "ticket closed or archived: c" });
        expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([expect.objectContaining({ branches: ["c"] })]);
        unpushBCD(w);
        expect(await w.svc.setLayerMode(w.repoT.layers(id)[2]!.id, "draft")).toMatchObject({ ok: false });
        expect(prCreates()).toEqual([]);
      });

      it("restoring after taking the closed layer out of the stack restores the rest and says which it skipped (P2)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const before = w.tips(BRANCHES);
        w.pushMain("m.txt", "m\n");
        await w.svc.tick();
        const after = w.tips(BRANCHES);
        expect(after).not.toEqual(before);
        const owned = w.deps.owned;
        w.deps.owned = (r, b) => (b === "c" ? null : owned(r, b));
        const r1 = await w.svc.restore(id);
        expect(r1).toMatchObject({ ok: false });
        expect(r1.message).toContain("c ");
        expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "b", "d"], source: "mcp", stackId: id })).ok).toBe(true);
        const r2 = await w.svc.restore(id);
        expect(r2).toMatchObject({ ok: true });
        expect(r2.message).toContain("c");
        // a、b、d 回到备份；c 不动（栈服务不再管它）
        expect(w.tips(BRANCHES)).toEqual([before[0], before[1], after[2], before[3]]);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "restored" });
      });

      it("restoring when every rewritten layer has left the stack does nothing and says so", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        w.pushMain("m.txt", "m\n");
        await w.svc.tick();
        const after = w.tips(BRANCHES);
        // 那次 run 改写的层全不在了：栈换成两个新分支
        g(w.repo, "branch", "e", "a");
        g(w.repo, "branch", "f", "e");
        const owned = w.deps.owned;
        w.deps.owned = (r, b) => (b === "f" ? { ticketKey: "F", ticketRepoId: 1, ticketTitle: null, worktree: null } : owned(r, b));
        expect((await w.svc.define({ repoPath: w.repo, branches: ["e", "f"], source: "mcp", stackId: id })).ok).toBe(true);
        const r = await w.svc.restore(id);
        expect(r).toMatchObject({ ok: false });
        expect(r.message).toContain("a, b, c, d");
        expect(w.tips(BRANCHES)).toEqual(after);
      });

      /** b 带着标记没推，c、d 被它拦住；b 是栈里 id 最大的那层（stack_layers 没有 AUTOINCREMENT，删掉后新层会复用它的 id）。 */
      async function heldByNewestB(w: World): Promise<number> {
        const id = (await w.svc.define({ repoPath: w.repo, branches: ["a", "c", "d"], source: "mcp" })).stackId!;
        expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "b", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
        w.repoT.updateLayer(w.repoT.layers(id).find((l) => l.branch === "c")!.id, { baseSha: w.tip("b") });
        amendB(w);
        for (let i = 0; i < 3; i++) {
          w.advance(5 * 60_000);
          await w.svc.tick();
        }
        expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([expect.objectContaining({ branches: ["c", "d"], by: "b" })]);
        return id;
      }

      it("a new layer that reuses the holding layer's id isn't named as holding anything (P3)", async () => {
        // peek：移出 b 以后先看一眼「现在」页（不作数的记录当场删掉）；不看的话旧记录还在，要靠 id + 分支名、markerBlocked 认出来不作数
        for (const [dirty, peek] of [[false, true], [true, true], [false, false], [true, false]] as const) {
          const { st, allow } = offAbove();
          const w = world({ policy: { dailyRebase: false }, allow });
          const id = await heldByNewestB(w);
          const bId = w.repoT.layers(id).find((l) => l.branch === "b")!.id;
          st.cOff = true;
          expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
          if (peek) expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([]);
          // 新分支 e 从 a 开出来，加到 c 下面；dirty 时 e 自己也带着标记（开 draft 时查出来、没推）
          g(w.repo, "branch", "e", "a");
          if (dirty) {
            g(w.repo, "checkout", "-q", "e");
            writeFileSync(join(w.repo, "e.txt"), MARK);
            g(w.repo, "add", "e.txt");
            g(w.repo, "commit", "-q", "-m", "e with markers");
            g(w.repo, "checkout", "-q", "main");
          }
          expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "e", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
          const le = w.repoT.layers(id).find((l) => l.branch === "e")!;
          expect(le.id, "e reuses b's id").toBe(bId);
          if (dirty) {
            expect(await w.svc.setLayerMode(le.id, "draft")).toMatchObject({ ok: false });
            expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "e" }));
          }
          expect(w.svc.notices().filter((n) => n.reason === "held_below"), `dirty ${dirty} peek ${peek}`).toEqual([]);
        }
      });

      it("a held-back record written while the holder is being taken out of the stack doesn't count once a layer reuses its id, or it comes back fixed (A12, A13)", async () => {
        for (const back of ["e with markers", "b fixed"] as const) {
          const w = world({ policy: { dailyRebase: false } });
          const id = await heldByNewestB(w);
          const bId = w.repoT.layers(id).find((l) => l.branch === "b")!.id;
          const svc = w.svc as unknown as Spy;
          const real = svc.markersVsRemote.bind(w.svc);
          let raced = false;
          // 补推 c 时查它下面的 b：查的同时 b 被移出栈（清记录在前），又有一层加回来——复用 b 的 id 的 e（带着标记，开 draft 时查出来），
          // 或者修好了的 b 自己。查完的结果「c 被 b 拦住」在这之后才记下：只能靠 heldBy 认出它不作数
          vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => {
            const r = await real(s, l, ...rest);
            if (l.branch === "b" && !raced) {
              raced = true;
              expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
              if (back === "e with markers") {
                g(w.repo, "branch", "e", "a");
                g(w.repo, "checkout", "-q", "e");
                writeFileSync(join(w.repo, "e.txt"), MARK);
                g(w.repo, "add", "e.txt");
                g(w.repo, "commit", "-q", "-m", "e with markers");
                g(w.repo, "checkout", "-q", "main");
                expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "e", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
                const le = w.repoT.layers(id).find((x) => x.branch === "e")!;
                expect(le.id, "e reuses b's id").toBe(bId);
                expect(await w.svc.setLayerMode(le.id, "draft")).toMatchObject({ ok: false });
              } else {
                amendB(w, "b clean\n");
                expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "b", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
                expect(w.repoT.layers(id).find((x) => x.branch === "b")!.id).toBe(bId);
              }
            }
            return r;
          });
          w.advance(5 * 60_000);
          await w.svc.tick();
          expect(raced, back).toBe(true);
          if (back === "e with markers") expect(w.svc.notices()).toContainEqual(expect.objectContaining({ reason: "markers", branch: "e" }));
          // 拦着的只能是现在真被标记拦着、而且就是记下的那一层
          expect(w.svc.notices().filter((n) => n.reason === "held_below" && (n.by === "b" || n.by === "e")), back).toEqual([]);
        }
      });

      it("the holding layer fixed while out of the stack and added back isn't named as holding anything (P3b)", async () => {
        for (const peek of [true, false]) {
          const { st, allow } = offAbove();
          const w = world({ policy: { dailyRebase: false }, allow });
          const id = await heldByNewestB(w);
          const bId = w.repoT.layers(id).find((l) => l.branch === "b")!.id;
          st.cOff = true;
          expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
          if (peek) w.svc.notices();
          amendB(w, "b clean\n");
          expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "b", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
          // 加回来的 b 复用了原来的 id、分支名也一样：只有「b 现在没被标记拦着」能认出旧记录不作数
          expect(w.repoT.layers(id).find((l) => l.branch === "b")!.id).toBe(bId);
          const n = w.svc.notices();
          expect(n.filter((x) => x.reason === "held_below"), `peek ${peek}`).toEqual([]);
          expect(n.filter((x) => x.reason === "markers"), `peek ${peek}`).toEqual([]);
        }
      });

      it("a held-back record made during a run survives the Now page being read before the run writes the new tips back", async () => {
        // run 刚结束 c、d 的 force_push 就关了：补推不会再查、再记一次，「被 b 拦住」只能靠 run 里记下的那条
        const { st, allow } = offAbove();
        const w = world({ policy: { dailyRebase: false }, allow });
        const id = await defineAll(w);
        const svc = w.svc as unknown as Spy;
        const real = svc.markersVsRemote.bind(w.svc);
        const running = () => (w.svc as unknown as { running: Set<number> }).running.has(id);
        const calls: string[] = [];
        // run 里每查一层就有人打开一次「现在」页（被拦的层已经记下、新顶端还没写回）
        vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => {
          if (running()) {
            calls.push(l.branch);
            w.svc.notices();
          }
          return real(s, l, ...rest);
        });
        const finish = w.repoT.finishRun.bind(w.repoT);
        vi.spyOn(w.repoT, "finishRun").mockImplementation((...a) => {
          st.cOff = true;
          return finish(...a);
        });
        amendB(w);
        w.advance(5 * 60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
        expect(calls).toEqual(expect.arrayContaining(["c", "d"]));
        expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([expect.objectContaining({ branches: ["c", "d"], by: "b" })]);
      });

      it("a layer whose ticket closes in the middle of a run isn't pushed", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const owned = w.deps.owned;
        let closed = false;
        w.deps.owned = (r, b) => (closed && b === "d" ? null : owned(r, b));
        const svc = w.svc as unknown as Spy;
        const real = svc.markersVsRemote.bind(w.svc);
        // run 开始时还 live（整次推迟的检查过了）；推 b 之前 d 的 ticket 关掉了
        vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => {
          if (l.branch === "b") closed = true;
          return real(s, l, ...rest);
        });
        const remoteD = w.remoteTip("d");
        w.pushMain("x.txt", "x\n");
        w.advance(60_000);
        await w.svc.tick();
        expect(closed).toBe(true);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
        expect(w.tip("d")).not.toBe(remoteD);
        expect(w.remoteTip("d")).toBe(remoteD);
        expect(w.remoteTip("c")).toBe(w.tip("c"));
      });

      it("restoring isn't refused because a merged layer's ticket is closed, and the merged layer itself isn't restored (N1)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const before = w.tips(BRANCHES);
        w.pushMain("m.txt", "m\n");
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
        const aRebased = w.tip("a");
        expect(aRebased).not.toBe(before[0]);
        // a 合并了，它的 ticket 跟着关了
        w.repoT.updateLayer(w.repoT.layers(id)[0]!.id, { state: "merged" });
        const owned = w.deps.owned;
        w.deps.owned = (r, b) => (b === "a" ? null : owned(r, b));
        expect(await w.svc.restore(id)).toEqual({ ok: true, message: T().errors.restoreSkipped("a") });
        expect(w.tips(["b", "c", "d"])).toEqual(before.slice(1));
        // 合并了的层不改回备份：本地留在改写后的顶端，和远端一致
        expect(w.tip("a")).toBe(aRebased);
        expect(w.remoteTip("a")).toBe(aRebased);
      });

      it("a held-back entry that stopped counting is gone: putting the stack back the way it was doesn't bring the notice back", async () => {
        const { st, allow } = offAbove();
        const w = world({ policy: { dailyRebase: false }, allow });
        const id = await heldByB(w);
        st.cOff = true;
        // c 挪到 b 下面：c 不再算被拦；再挪回来，b 没变、c 没变，也不能凭旧记录又说「c 被 b 拦住」（得重新查过才算）
        expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "c", "b", "d"], source: "mcp", stackId: id })).ok).toBe(true);
        expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([expect.objectContaining({ branches: ["d"], by: "b" })]);
        expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "b", "c", "d"], source: "mcp", stackId: id })).ok).toBe(true);
        expect(w.svc.notices().filter((n) => n.reason === "held_below")).toEqual([expect.objectContaining({ branches: ["d"], by: "b" })]);
      });

      it("a ticket reopened after a deferred daily run resumes at once: the held-back pushes go out (P7)", async () => {
        let off = true;
        const w = world({ policy: { dailyRebase: true }, allow: (k) => !(k === "force_push" && off) });
        const id = await defineAll(w);
        w.pushMain("x.txt", "x\n");
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
        expect(w.repoT.layers(id).every((l) => l.remoteOkSha !== null)).toBe(true);
        const owned = w.deps.owned;
        let closed = true;
        w.deps.owned = (r, b) => (closed && b === "d" ? null : owned(r, b));
        w.advance(24 * 3600_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", trigger: "daily", reason: "ticket closed or archived: d" });
        closed = false;
        off = false;
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "daily" });
        expect(w.repoT.lastRun(id)!.outcome).not.toBe("deferred");
        expect(w.remoteTips(BRANCHES)).toEqual(w.tips(BRANCHES));
      });

      it("a manual rebase deferred for a closed ticket reruns as an automatic one once it reopens", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const owned = w.deps.owned;
        let closed = true;
        w.deps.owned = (r, b) => (closed && b === "d" ? null : owned(r, b));
        // 没有别的触发（trunk、各层都没动）：只有手动点的那一次
        expect((await w.svc.rebaseNow(id)).ok).toBe(false);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", trigger: "manual" });
        closed = false;
        w.advance(60_000);
        await w.svc.tick();
        const lr = w.repoT.lastRun(id)!;
        expect(lr.trigger).toBe("layer_commits");
        expect(lr.outcome).not.toBe("deferred");
      });

      it("the deferred run records its inputs, and with two closed layers reopening one doesn't rerun it (M3, M5)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const owned = w.deps.owned;
        const closed = new Set(["c", "d"]);
        w.deps.owned = (r, b) => (closed.has(b) ? null : owned(r, b));
        w.pushMain("x.txt", "x\n");
        w.advance(60_000);
        await w.svc.tick();
        const lr = w.repoT.lastRun(id)!;
        expect(lr).toMatchObject({ outcome: "deferred", reason: "ticket closed or archived: c, d" });
        expect(lr.detail.inputs).toEqual(expect.any(String));
        // 退避时间内、什么都没变：不重跑
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)!.id).toBe(lr.id);
        expect(w.repoT.lastRun(id)!.detail.repeats ?? 1).toBe(1);
        closed.delete("c");
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)!.id).toBe(lr.id);
        expect(w.repoT.lastRun(id)!.detail.repeats ?? 1).toBe(1);
        expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([expect.objectContaining({ branches: ["d"] })]);
        closed.delete("d");
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
      });

      it("the ticket_closed notice lists every closed layer, and shows only with autoRebase on (M23, P4)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const owned = w.deps.owned;
        w.deps.owned = (r, b) => (b === "b" || b === "d" ? null : owned(r, b));
        expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([expect.objectContaining({ stackId: id, branch: "b", branches: ["b", "d"], ticketKey: "B" })]);
        w.policy.setLayer({ kind: "global" }, { autoRebase: false, dailyRebase: false });
        expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([]);
        // 手动的被拒时，拒绝的提示说原因
        unpushBCD(w);
        const r = await w.svc.setLayerMode(w.repoT.layers(id)[3]!.id, "draft");
        expect(r).toEqual({ ok: false, message: T().errors.notLive("d") });
      });

      it("a closed layer has only the ticket_closed notice: not its markers, being held, or being rewritten (P5)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await heldByB(w);
        // 刚自动改写过的层（rewritten 提醒）
        w.pushMain("x.txt", "x\n");
        const before = w.svc.notices().map((n) => `${n.reason}:${n.branch}`);
        expect(before).toEqual(expect.arrayContaining(["markers:b", "held_below:c"]));
        const owned = w.deps.owned;
        for (const dead of ["b", "c"]) {
          w.deps.owned = (r, b) => (b === dead ? null : owned(r, b));
          const n = w.svc.notices().filter((x) => x.stackId === id);
          const ofDead = n.filter((x) => x.reason !== "ticket_closed" && ((x.branches ?? [x.branch]).includes(dead) || x.by === dead));
          expect(ofDead, dead).toEqual([]);
          expect(n.filter((x) => x.reason === "ticket_closed"), dead).toEqual([expect.objectContaining({ branches: [dead] })]);
        }
      });
    });

    describe("review of 494027cc", () => {
      const prReads = () => vi.mocked(gh.openPrsForHeads).mock.calls.length + vi.mocked(gh.openPrs).mock.calls.length;
      /** b 上加一个 fixup 提交（autosquash 会把它折进 b one）。 */
      function fixupB(w: World): void {
        g(w.repo, "checkout", "-q", "b");
        commit(w.repo, "b-fix.txt", "fix\n", "fixup! b one");
        g(w.repo, "checkout", "-q", "main");
      }
      const bLog = (w: World) => g(w.repo, "log", "--format=%s", "a..b");

      it("restoring is refused while any open layer's ticket is closed, not only the layers that run rewrote (N9)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        await w.svc.tick();
        // 只有 c 动了：这次 run 只改写 d（a、b 没有备份）
        g(w.repo, "checkout", "-q", "c");
        commit(w.repo, "c2.txt", "c2\n", "c two");
        g(w.repo, "checkout", "-q", "main");
        w.advance(60_000);
        await w.svc.tick();
        const lr = w.repoT.lastRun(id)!;
        expect((lr.detail.layers ?? []).filter((l) => l.backupRef).map((l) => l.branch)).toEqual(["d"]);
        const d = w.tip("d");
        const remoteD = w.remoteTip("d");
        const owned = w.deps.owned;
        w.deps.owned = (r, b) => (b === "b" ? null : owned(r, b));
        expect(await w.svc.restore(id)).toEqual({ ok: false, message: T().errors.notLive("b") });
        expect(w.tip("d")).toBe(d);
        expect(w.remoteTip("d")).toBe(remoteD);
        expect(w.repoT.lastRun(id)!.id).toBe(lr.id);
      });

      it("an autosquash deferred for a closed ticket reruns as an autosquash once it reopens: the fixup is folded (N2)", async () => {
        const w = world({ policy: { dailyRebase: false, autosquash: true } });
        const id = await defineAll(w);
        await w.svc.tick();
        fixupB(w);
        await w.svc.tick();
        const owned = w.deps.owned;
        const closed = new Set(["d"]);
        w.deps.owned = (r, b) => (closed.has(b) ? null : owned(r, b));
        await w.svc.tick();
        const first = w.repoT.lastRun(id)!;
        expect(first).toMatchObject({ outcome: "deferred", trigger: "autosquash", reason: "ticket closed or archived: d" });
        // 推迟期间又来了别的触发（trunk 动了），c 也关了：另记一条推迟（触发、原因都变了），autosquash 的记号跟着带过去
        closed.add("c");
        w.pushMain("x.txt", "x\n");
        w.advance(5 * 60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)!.id).not.toBe(first.id);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", trigger: "main_updated", reason: "ticket closed or archived: c, d", detail: expect.objectContaining({ autosquash: true }) });
        closed.clear();
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "main_updated", outcome: "rebased" });
        expect(bLog(w)).toBe("b one");
      });

      it("an autosquash deferred for a closed ticket stays an autosquash when the bottom merges meanwhile (the merge's run is deferred too), and folds the fixup once it reopens (N2)", async () => {
        const w = world({ policy: { dailyRebase: false, autosquash: true } });
        const id = await defineAll(w);
        await w.svc.tick();
        fixupB(w);
        await w.svc.tick();
        const owned = w.deps.owned;
        const closed = new Set(["d"]);
        w.deps.owned = (r, b) => (closed.has(b) ? null : owned(r, b));
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", trigger: "autosquash" });
        // 合并的那次 run 不经过 tick、不带 autosquash 的选项；c 也关了，原因变了，另记一条推迟：靠推迟时带上上一次的记号
        closed.add("c");
        const head = w.mergeOnHub("a", "squash");
        await w.svc.onMerged({ url: "u1", number: 1, headSha: head, headBranch: "a" }, w.repo);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "deferred", trigger: "bottom_merged", reason: "ticket closed or archived: c, d", detail: expect.objectContaining({ autosquash: true }) });
        closed.clear();
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ trigger: "bottom_merged", outcome: "rebased" });
        expect(bLog(w)).toBe("b one");
      });

      it("a manual autosquash confirm deferred for a closed ticket reruns as an autosquash once it reopens (tick or session stop); so does clicking rebase again (N2)", async () => {
        for (const how of ["tick", "stop", "click"] as const) {
          const w = world({ policy: { dailyRebase: false } });
          const id = await defineAll(w);
          await w.svc.tick();
          fixupB(w);
          // c、d 先接到带 fixup 的 b 上（autosquash 不改各层的内容）
          w.advance(60_000);
          await w.svc.tick();
          expect(bLog(w), how).toBe("fixup! b one\nb one");
          // 上一次 autosquash 停在等确认（正在 review 的 PR）
          const asked = w.repoT.startRun(id, "autosquash", null);
          w.repoT.finishRun(asked, { outcome: "needs_confirm", reason: "review", detail: { autosquash: true, confirm: { why: "ready_pr", branches: ["b"], push: false, toSession: false } } });
          const owned = w.deps.owned;
          let closed = true;
          w.deps.owned = (r, b) => (closed && b === "d" ? null : owned(r, b));
          expect((await w.svc.rebaseNow(id)).ok, how).toBe(false);
          expect(w.repoT.lastRun(id), how).toMatchObject({ outcome: "deferred", trigger: "manual", detail: expect.objectContaining({ autosquash: true }) });
          closed = false;
          if (how === "tick" || how === "stop") {
            w.advance(60_000);
            if (how === "tick") await w.svc.tick();
            else await w.svc.sessionStopped("B");
            expect(w.repoT.lastRun(id), how).toMatchObject({ trigger: "layer_commits", outcome: "rebased" });
          } else {
            expect((await w.svc.rebaseNow(id)).ok, how).toBe(true);
            expect(w.repoT.lastRun(id), how).toMatchObject({ trigger: "manual", outcome: "rebased" });
          }
          expect(bLog(w), how).toBe("b one");
        }
      });

      it("a closed layer's held-back push isn't checked or tried every tick, and doesn't read PRs (N4)", async () => {
        let off = true;
        const w = world({ policy: { dailyRebase: false }, allow: (k) => !(k === "force_push" && off) });
        const id = await defineAll(w);
        w.pushMain("x.txt", "x\n");
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.layers(id).every((l) => l.remoteOkSha !== null)).toBe(true);
        const owned = w.deps.owned;
        w.deps.owned = (r, b) => (b === "d" ? null : owned(r, b));
        off = false;
        // 第一轮补推 a、b、c（读一次 PR）
        w.advance(60_000);
        await w.svc.tick();
        expect(w.remoteTips(["a", "b", "c"])).toEqual(w.tips(["a", "b", "c"]));
        const svc = w.svc as unknown as Spy;
        const real = svc.markersVsRemote.bind(w.svc);
        const checked: string[] = [];
        vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => (checked.push(l.branch), real(s, l, ...rest)));
        const reads = prReads();
        for (let i = 0; i < 4; i++) {
          w.advance(60_000);
          await w.svc.tick();
        }
        expect(prReads() - reads).toBe(0);
        expect(checked).toEqual([]);
        expect(w.remoteTip("d")).not.toBe(w.tip("d"));
        expect(w.repoT.layers(id)[3]!.remoteOkSha).not.toBeNull();
      });

      it("a layer whose branch another ticket takes in the middle of a run isn't pushed (A3)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const owned = w.deps.owned;
        let taken = false;
        w.deps.owned = (r, b) => (taken && b === "d" ? { ticketKey: "X", ticketRepoId: 1, ticketTitle: "other", worktree: null } : owned(r, b));
        const svc = w.svc as unknown as Spy;
        const real = svc.markersVsRemote.bind(w.svc);
        vi.spyOn(svc, "markersVsRemote").mockImplementation(async (s, l, ...rest) => {
          if (l.branch === "b") taken = true;
          return real(s, l, ...rest);
        });
        const remoteD = w.remoteTip("d");
        w.pushMain("x.txt", "x\n");
        w.advance(60_000);
        await w.svc.tick();
        expect(taken).toBe(true);
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
        expect(w.tip("d")).not.toBe(remoteD);
        expect(w.remoteTip("d")).toBe(remoteD);
        expect(w.remoteTip("c")).toBe(w.tip("c"));
      });

      it("a deferred run doesn't resume when the closed layer's branch now belongs to another ticket (A22)", async () => {
        const w = world({ policy: { dailyRebase: false } });
        const id = await defineAll(w);
        const owned = w.deps.owned;
        let owner: "none" | "other" | "own" = "none";
        w.deps.owned = (r, b) => (b !== "d" || owner === "own" ? owned(r, b) : owner === "other" ? { ticketKey: "X", ticketRepoId: 1, ticketTitle: "other", worktree: null } : null);
        w.pushMain("x.txt", "x\n");
        w.advance(60_000);
        await w.svc.tick();
        const lr = w.repoT.lastRun(id)!;
        expect(lr).toMatchObject({ outcome: "deferred", reason: "ticket closed or archived: d" });
        owner = "other";
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)!.id).toBe(lr.id);
        expect(w.repoT.lastRun(id)!.detail.repeats ?? 1).toBe(1);
        expect(w.svc.notices().filter((n) => n.reason === "ticket_closed")).toEqual([expect.objectContaining({ branches: ["d"] })]);
        owner = "own";
        w.advance(60_000);
        await w.svc.tick();
        expect(w.repoT.lastRun(id)).toMatchObject({ outcome: "rebased" });
      });

      it("with autoRebase off, the bottom merging doesn't touch a closed layer's draft PR title or body", async () => {
        const w = world({ autoRebase: false });
        openPr(1, "a", "main", false);
        openPr(2, "b", "a", true);
        openPr(3, "c", "b", true);
        const [id] = await w.svc.detect(w.repo);
        expect(w.repoT.layers(id!).filter((l) => l.mode === "draft").map((l) => l.branch)).toEqual(["b", "c"]);
        const owned = w.deps.owned;
        w.deps.owned = (r, b) => (b === "c" ? null : owned(r, b));
        fake.calls.length = 0;
        await w.svc.onMerged({ url: "https://github.com/acme/app/pull/1", number: 1, headSha: w.tip("a"), headBranch: "a" }, w.repo);
        const edits = (n: number) => fake.calls.filter((c) => (c.fn === "prEditTitle" || c.fn === "prEditBody") && c.args[0] === n);
        expect(edits(2)).not.toEqual([]);
        expect(edits(3)).toEqual([]);
        expect(fake.prs.get(3)!.title).toBe("PR 3");
      });

      it("held-back records of layers taken out of the stack, or of a stack no longer managed, are dropped", async () => {
        const { st, allow } = offAbove();
        const w = world({ policy: { dailyRebase: false }, allow });
        const id = await heldByB(w);
        st.cOff = true;
        const heldOf = (w.svc as unknown as { heldOf: Map<number, { byId: number }> }).heldOf;
        const idOf = (b: string) => w.repoT.layers(id).find((l) => l.branch === b)!.id;
        const [c, d] = [idOf("c"), idOf("d")];
        expect([...heldOf.keys()].sort()).toEqual([c, d].sort());
        // c 移出栈：它自己的记录清掉；d 还被 b 拦着，留着
        expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "b", "d"], source: "mcp", stackId: id })).ok).toBe(true);
        expect([...heldOf.keys()]).toEqual([d]);
        // b 移出栈：被它拦住的 d 的记录也清掉
        expect((await w.svc.define({ repoPath: w.repo, branches: ["a", "d"], source: "mcp", stackId: id })).ok).toBe(true);
        expect(heldOf.size).toBe(0);
        // 栈不再管：全部清掉
        const w2 = world({ policy: { dailyRebase: false }, allow: offAbove().allow });
        const id2 = await heldByB(w2);
        const heldOf2 = (w2.svc as unknown as { heldOf: Map<number, unknown> }).heldOf;
        expect(heldOf2.size).toBeGreaterThan(0);
        expect(w2.svc.remove(id2).ok).toBe(true);
        expect(heldOf2.size).toBe(0);
      });
    });
  });
});
