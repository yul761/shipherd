/**
 * stack-service*.test.ts 共用的夹具（BTL-281：原来都在 stack-service.test.ts 里，拆成几个文件好让 vitest 分到不同 worker 并行跑）。
 * 真的 git 仓库 + 本地 bare 远端；GitHub 是假的，见 stack-service.gh-fake.ts。每个测试文件各有一份 worldTemplates（模块按文件隔离）。
 */
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, vi } from "vitest";
import type { ExternalActionKind } from "../../shared/external";
import type { StackRunMode } from "../../shared/stacks";
import { StacksRepo } from "../db/stacks-repo";
import type { ExternalDetail } from "../external/actions";
import { copyRepo, makeRepo, memDb, setOriginUrl, tempDir } from "../test-utils";
import type { PrSnapshot } from "./gh-stack";
import { StackPolicyService } from "./stack-policy";
import { StackService, type StackServiceDeps } from "./stack-service";
import { fake } from "./stack-service.gh-fake";

export const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function commit(repo: string, file: string, text: string, msg: string): string {
  writeFileSync(join(repo, file), text);
  g(repo, "add", file);
  g(repo, "commit", "-q", "-m", msg);
  return g(repo, "rev-parse", "HEAD");
}

export const BRANCHES = ["a", "b", "c", "d"];

/**
 * 不存在的提交：markersVsRemote 拿它当新起点就真的查不了（git 出错，和真的一样记成 null、按退避重查），
 * 「现在」页和 heldBy 照真实情况认。不要让 spy 直接返回 null：那样什么都没记下。
 */
export const NO_BASE = "0".repeat(40);

/**
 * 从 main 起一条链：每个分支在上一个后面加一个提交（文件 <b>.txt，内容 "<b>\n"，信息 "<b> one"）。
 * 用一次 git fast-import 建完，不 checkout：层数多时（40 层的用例）每层 checkout、add、commit 在 Windows 上要起很多进程。
 */
export function chain(repo: string, branches: readonly string[]): void {
  const when = `${Math.floor(Date.now() / 1000)} +0000`;
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  let from = g(repo, "rev-parse", "main");
  let script = "";
  for (const [i, b] of branches.entries()) {
    script += `commit refs/heads/${b}\nmark :${i + 1}\nauthor Test <test@example.com> ${when}\ncommitter Test <test@example.com> ${when}\n`;
    script += data(`${b} one`) + `from ${from}\nM 100644 inline ${b}.txt\n` + data(`${b}\n`);
    from = `:${i + 1}`;
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input: script, stdio: ["pipe", "ignore", "pipe"] });
}

/** 每种层的组合只真的建一次仓库：git 部分见 gitWorld。 */
export const worldTemplates = new Map<string, { remote: string; repo: string; hub: string }>();

/**
 * 栈的 git 部分：bare 远端、推好全部分支的本地仓库、「GitHub」克隆。每种层的组合在每个测试文件里只建一次，
 * 之后每个用例复制一份（copyRepo）再把 origin 指到自己的远端：建一次要十几个 git 进程，push / clone 自己还要再起
 * 好几个，Windows runner 上这些加起来是这个文件 30 秒超时的一大块（BTL-240）。
 */
export function gitWorld(branches: readonly string[]) {
  const key = branches.join(",");
  let t = worldTemplates.get(key);
  if (!t) {
    const remote = tempDir("shipherd-remote-");
    g(remote, "init", "-q", "--bare", "-b", "main");
    const repo = makeRepo();
    g(repo, "remote", "add", "origin", remote);
    chain(repo, branches);
    // 一次推完：每次 push 都要起好几个进程，40 层的栈在 Windows 上一层一次推会慢很多。
    g(repo, "push", "-q", "origin", "main", ...branches);
    g(repo, "fetch", "-q", "origin");
    const hub = tempDir("shipherd-hub-");
    g(hub, "clone", "-q", remote, ".");
    g(hub, "config", "user.email", "hub@example.com");
    g(hub, "config", "user.name", "Hub");
    g(hub, "config", "commit.gpgsign", "false");
    t = { remote, repo, hub };
    worldTemplates.set(key, t);
  }
  const remote = copyRepo(t.remote, "shipherd-remote-");
  const repo = copyRepo(t.repo);
  const hub = copyRepo(t.hub, "shipherd-hub-");
  setOriginUrl(repo, remote);
  setOriginUrl(hub, remote);
  return { remote, repo, hub };
}

/** 4 层的栈 a ← b ← c ← d，每层一个提交、各改各的文件；全部推到远端。另有一个「GitHub」克隆用来合并。 */
export function world(o: { mode?: StackRunMode; allow?: (k: ExternalActionKind, scope?: ExternalDetail["scope"]) => boolean; autoRebase?: boolean; policy?: Record<string, unknown>; branches?: string[] } = {}) {
  const branches = o.branches ?? BRANCHES;
  const { remote, repo, hub } = gitWorld(branches);

  const db = memDb();
  let clock = Date.parse("2026-11-18T10:00:00");
  const policy = new StackPolicyService({ db, productsOf: () => [], productName: () => null, now: () => clock });
  policy.setLayer({ kind: "global" }, { autoRebase: o.autoRebase ?? true, ...o.policy });
  const repoT = new StacksRepo(db, () => clock);
  const external: { kind: ExternalActionKind; detail: ExternalDetail; ran: boolean }[] = [];
  const allow = o.allow ?? (() => true);
  const delivered: { ticketKey: string; text: string }[] = [];
  const verify: { ticketKey: string; text: string }[] = [];
  const verifyWithdrawn: string[] = [];
  const withdrawn: string[] = [];
  const posted: string[] = [];
  const deps: StackServiceDeps = {
    repo: repoT,
    policy,
    external: {
      async attempt<T>(kind: ExternalActionKind, detail: ExternalDetail, run: () => Promise<T>) {
        const ran = allow(kind, detail.scope);
        external.push({ kind, detail, ran });
        if (!ran) return { ran: false as const, auditId: 1 };
        return { ran: true as const, value: await run(), auditId: 1 };
      },
      allowed: (k, scope) => allow(k, scope),
    },
    workRoot: join(tempDir("shipherd-stackwork-"), "stack-work"),
    execPath: process.execPath,
    now: () => clock,
    log: () => undefined,
    owned: (_r, b) => (branches.includes(b) || b === "e" ? { ticketKey: b.toUpperCase(), ticketRepoId: 1, ticketTitle: `title ${b}`, worktree: null } : null),
    slugOf: async () => "acme/app",
    sessionBusy: () => false,
    gateHeld: () => false,
    trunkBusy: () => false,
    deliver: vi.fn(async (to: { ticketKey: string }, text: string, topic?: "verify") =>
      (topic === "verify" ? verify.push({ ticketKey: to.ticketKey, text }) : delivered.push({ ticketKey: to.ticketKey, text }), true)),
    withdraw: vi.fn((to: { ticketKey: string; branch: string }, topic?: "verify") => void (topic ? verifyWithdrawn : withdrawn).push(`${to.ticketKey}:${to.branch}`)),
    briefProvider: (l) => ({ markdown: `<!-- shipherd:brief -->brief for ${l.branch}<!-- /shipherd:brief -->`, posted: (url) => posted.push(url) }),
    forceMode: o.mode,
  };
  const svc = new StackService(deps);
  return {
    repo, remote, hub, db, svc, deps, repoT, policy, external, delivered, withdrawn, posted, verify, verifyWithdrawn,
    tip: (b: string) => g(repo, "rev-parse", b),
    remoteTip: (b: string) => g(remote, "rev-parse", b),
    /** 几个分支的提交，一个 git 进程。 */
    tips: (bs: readonly string[]) => g(repo, "rev-parse", ...bs).split(/\r?\n/),
    remoteTips: (bs: readonly string[]) => g(remote, "rev-parse", ...bs).split(/\r?\n/),
    advance: (ms: number) => (clock += ms),
    /** 在「GitHub」上把 a 合进 main。 */
    mergeOnHub(branch: string, how: "squash" | "merge") {
      g(hub, "fetch", "-q", "origin");
      g(hub, "checkout", "-q", "main");
      g(hub, "reset", "-q", "--hard", "origin/main");
      const head = g(hub, "rev-parse", `origin/${branch}`);
      if (how === "squash") {
        g(hub, "merge", "-q", "--squash", `origin/${branch}`);
        g(hub, "commit", "-q", "-m", `${branch} (squashed)`);
      } else {
        g(hub, "merge", "-q", "--no-ff", "-m", `Merge ${branch}`, `origin/${branch}`);
      }
      g(hub, "push", "-q", "origin", "main");
      return head;
    },
    /** 别人往 main 推了一个提交。 */
    pushMain(file: string, text: string) {
      g(hub, "fetch", "-q", "origin");
      g(hub, "checkout", "-q", "main");
      g(hub, "reset", "-q", "--hard", "origin/main");
      commit(hub, file, text, `main ${file}`);
      g(hub, "push", "-q", "origin", "main");
    },
  };
}

export type World = ReturnType<typeof world>;

/** rerere 清理的记录（workRoot 旁边：cleanupWork 清 workRoot）。 */
export const rerereFile = (w: World) => join(dirname(w.deps.workRoot), "stack-rerere-cleaned.json");

/** 从旧版升级：旧版没有 stack-rerere-cleaned.json，这一版启动时才建（候选 = 那时已有的栈）。 */
export function upgraded(w: World): StackService {
  rmSync(rerereFile(w), { force: true });
  return new StackService(w.deps);
}

/**
 * 一条栈整体的形状：fetch 一次、git 两次（不随层数增长）。返回每层的 shape()（从 trunk 数起几个提交、是不是接在 trunk 上），
 * 前提是每层都是上一层（第一层是 origin/main）后面直接跟的单父提交；不是的层 count 记 -1、onTrunk 记 false。
 */
export function chainShape(w: World, branches: readonly string[]) {
  g(w.repo, "fetch", "-q", "origin");
  const trunk = g(w.repo, "rev-parse", "origin/main");
  const tips = new Map(
    g(w.repo, "for-each-ref", "--format=%(refname:short) %(objectname)", ...branches.map((b) => `refs/heads/${b}`))
      .split("\n").map((l) => l.split(" ") as [string, string]),
  );
  const parents = new Map(
    g(w.repo, "rev-list", "--parents", ...branches.map((b) => tips.get(b) ?? b), "^origin/main")
      .split("\n").filter(Boolean).map((l) => { const [c, ...ps] = l.split(" "); return [c!, ps] as const; }),
  );
  let below = trunk;
  let count = 0;
  return branches.map((b) => {
    const tip = tips.get(b);
    const ps = tip === undefined ? undefined : parents.get(tip);
    if (count < 0 || tip === undefined || ps === undefined || ps.length !== 1 || ps[0] !== below) count = -1;
    else count++;
    below = tip ?? below;
    return count < 0 ? { count: -1, onTrunk: false } : { count, onTrunk: true };
  });
}

export async function defineAll(w: World) {
  const r = await w.svc.define({ repoPath: w.repo, branches: BRANCHES, source: "mcp" });
  expect(r.ok).toBe(true);
  return r.stackId!;
}

/**
 * 每个分支从 trunk 起一共有几个提交、是不是直接接在 trunk 上。几个分支一起看只 fetch 一次：一次 fetch 自己还要起
 * upload-pack、pack-objects、rev-list 等好几个进程，Windows runner 上每个都不便宜（见文件头）。
 */
export function shapes(w: World, branches: readonly string[]) {
  g(w.repo, "fetch", "-q", "origin");
  return branches.map((branch) => ({
    count: Number(g(w.repo, "rev-list", "--count", `origin/main..${branch}`)),
    onTrunk: (() => {
      try {
        g(w.repo, "merge-base", "--is-ancestor", "origin/main", branch);
        return true;
      } catch {
        return false;
      }
    })(),
  }));
}

export function shape(w: World, branch: string) {
  return shapes(w, [branch])[0]!;
}

/** 数这之后起了几个 git（换成一个记次数的包装脚本）。只在非 Windows 上用。 */
export async function countGits(): Promise<{ n: () => number; done: () => void }> {
  const { setGitBinary, resetGitBinary } = await import("../util/git-path");
  const dir = tempDir("shipherd-gitcount-");
  const log = join(dir, "calls");
  const wrapper = join(dir, "git");
  writeFileSync(log, "");
  writeFileSync(wrapper, `#!/bin/sh\necho x >> "${log}"\nexec /usr/bin/env git "$@"\n`, { mode: 0o755 });
  setGitBinary(wrapper);
  const { readFileSync } = await import("node:fs");
  return { n: () => readFileSync(log, "utf8").split("\n").filter(Boolean).length, done: resetGitBinary };
}

/** 「GitHub」上开着的一个 PR（openPrs、prView 都看得到）。 */
export function openPr(n: number, head: string, base: string, draft: boolean): PrSnapshot {
  const p: PrSnapshot = { number: n, url: `https://github.com/acme/app/pull/${n}`, state: "OPEN", isDraft: draft, title: `PR ${n}`, body: "", base, head, headSha: null, labels: [] };
  fake.prs.set(n, p);
  return p;
}

/** 冲突标记那组用例（stack-service.markers*.test.ts）共用：原来写在 describe("StackService checks every push for conflict markers …") 里。 */
export const MARK = "<<<<<<< ours\nb\n=======\nmain's b\n>>>>>>> theirs\n";
/** b 的 session 往 b 里 amend 进一个带冲突标记的解法，没推。 */
export function amendB(w: World, text = MARK): void {
  g(w.repo, "checkout", "-q", "b");
  writeFileSync(join(w.repo, "b.txt"), text);
  g(w.repo, "commit", "-q", "-a", "--amend", "--no-edit");
  g(w.repo, "checkout", "-q", "main");
}
export function fixB(w: World): void {
  g(w.repo, "checkout", "-q", "b");
  writeFileSync(join(w.repo, "b.txt"), "b fixed\n");
  g(w.repo, "commit", "-q", "-a", "-m", "fix markers");
  g(w.repo, "checkout", "-q", "main");
}
export const onRemote = (w: World, b: string) => g(w.remote, "for-each-ref", `refs/heads/${b}`) !== "";
/** b、c、d 从远端删掉（从没推过的层）。 */
export function unpushBCD(w: World): void {
  for (const b of ["b", "c", "d"]) {
    g(w.remote, "branch", "-D", b);
    g(w.repo, "update-ref", "-d", `refs/remotes/origin/${b}`);
  }
}
export type Spy = { markersVsRemote: (s: unknown, l: { branch: string }, ...rest: unknown[]) => Promise<string[] | null> };
