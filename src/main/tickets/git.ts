import { execFile } from "node:child_process";
import { readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ScanResult } from "../../shared/types";
import { GIT_SAFE_ARGS, gitBinary } from "../util/git-path";

export class GitError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
  }
}

/**
 * git 的报错消息用英文：gitErrorSummary 按 fatal: / error: 前缀解析。只改 LC_MESSAGES，
 * 其他分类（钩子、凭据助手等）保持用户自己的 locale；LANGUAGE 会被 gettext 优先采用，所以去掉。
 * 不碰用户自己设置的 LC_ALL。
 */
export function gitEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, LC_MESSAGES: "C" };
  delete env.LANGUAGE;
  return env;
}

/** timeoutMs：到点杀掉、当失败；0 不限。env：另外加的环境变量。 */
export function git(cwd: string, args: string[], timeoutMs = 0, env: Record<string, string> = {}): Promise<string> {
  return new Promise((done, fail) => {
    let bin: string;
    try {
      bin = gitBinary();
    } catch (e) {
      fail(new GitError((e as Error).message, ""));
      return;
    }
    execFile(bin, [...GIT_SAFE_ARGS, ...args], { cwd, env: { ...gitEnv(process.env), ...env }, windowsHide: true, maxBuffer: 10 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) fail(new GitError(`git ${args.join(" ")} failed: ${String(stderr).trim() || err.message}`, String(stderr)));
      else done(String(stdout).trim());
    });
  });
}

/** git 在 Windows 上返回正斜杠路径，resolve 统一成本平台格式。 */
export async function repoRoot(dir: string): Promise<string> {
  return resolve(await git(dir, ["rev-parse", "--show-toplevel"]));
}

/** dir 自己就是 git 仓库的根目录（不是在别的仓库里面的普通目录）。 */
async function isRepoRoot(dir: string): Promise<boolean> {
  try {
    // git 给的是真实路径：经过 symlink 的目录要先展开再比。
    return (await repoRoot(dir)) === resolve(await realpath(dir));
  } catch {
    return false;
  }
}

/**
 * 选目录时用（设计文档 2026-10-26）：dir 在仓库里 → 那个仓库的根目录；不在 → 它下一层里的仓库（不进隐藏目录，按名字排序）；
 * 下一层也没有 → none。
 */
export async function scanRepos(dir: string): Promise<ScanResult> {
  try {
    return { kind: "repo", root: await repoRoot(dir) };
  } catch {
    // 不是仓库：往下找一层。
  }
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  } catch {
    return { kind: "none" };
  }
  const repos: string[] = [];
  for (const name of names.sort()) {
    const child = join(resolve(dir), name);
    if (await isRepoRoot(child)) repos.push(child);
  }
  return repos.length > 0 ? { kind: "parent", repos } : { kind: "none" };
}

export function currentBranch(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  try {
    await git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export async function isDirty(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain"])).length > 0;
}

/**
 * 新建分支时从 start 开始（省略就是当前 HEAD）。给了 start 时不设上游（--no-track）：start 常是 origin/main，
 * 设成上游的话 session 里的 git push / pull 会对着 main（BTL-255）。
 */
export async function addWorktree(repo: string, path: string, branch: string, createBranch: boolean, start?: string): Promise<void> {
  await git(repo, createBranch ? ["worktree", "add", ...(start ? ["--no-track"] : []), "-b", branch, path, ...(start ? [start] : [])] : ["worktree", "add", path, branch]);
}

/** 让 worktree 离开它的分支（HEAD 停在同一个提交上），分支就能在别处检出；目录和里面的文件原样保留。 */
export async function detachHead(cwd: string): Promise<void> {
  await git(cwd, ["checkout", "--detach"]);
}

/**
 * 有没有未提交的改动或未跟踪的文件，不管用户的 status.showUntrackedFiles 怎么设（设成 no 时普通的 status 看不到未跟踪文件）。
 * 被 .gitignore 忽略的不算。
 */
export async function hasLocalChanges(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain", "--untracked-files=all"])).length > 0;
}

/**
 * 删掉一个 worktree（目录和登记）。不加 --force：有改动或未跟踪文件时 git 会拒绝；git 自己的这道检查也读 status.showUntrackedFiles，
 * 这里强制成 normal，免得未跟踪文件被当成干净的一起删掉。分支保留。
 */
export async function removeWorktree(repo: string, path: string): Promise<void> {
  await git(repo, ["-c", "status.showUntrackedFiles=normal", "worktree", "remove", path]);
}

/** 清掉目录已经不在了的 worktree 登记，否则在同一路径上重新 add 会被 git 拒绝。 */
export async function pruneWorktrees(repo: string): Promise<void> {
  await git(repo, ["worktree", "prune"]);
}

/** 在 cwd 里切到 branch；分支不存在时从 start（省略就是当前 HEAD）新建，不设上游。 */
export async function switchTo(cwd: string, branch: string, create: boolean, start?: string): Promise<void> {
  await git(cwd, create ? ["checkout", ...(start ? ["--no-track"] : []), "-b", branch, ...(start ? [start] : [])] : ["checkout", branch]);
}

/** HEAD 上不属于任何分支的提交数（游离 HEAD 上新做的提交）。离开这个 HEAD 之后它们只剩 reflog 能找到。 */
export async function unbranchedCommits(cwd: string): Promise<number> {
  const out = await git(cwd, ["rev-list", "--count", "HEAD", "--not", "--branches"]);
  return Number(out) || 0;
}

/**
 * path 是不是 repo 登记过的 worktree（不含主工作区）。git 在 Windows 上给的是正斜杠路径，resolve 后再比；
 * Windows 的路径不分大小写。
 */
export async function isWorktreeOf(repo: string, path: string): Promise<boolean> {
  const out = await git(repo, ["worktree", "list", "--porcelain"]);
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const want = norm(path);
  return out
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .slice(1)
    .some((l) => norm(l.slice("worktree ".length)) === want);
}

/** 从 start（省略就是当前 HEAD）新建分支，不设上游。 */
export async function createBranch(cwd: string, branch: string, start?: string): Promise<void> {
  await git(cwd, ["branch", ...(start ? ["--no-track"] : []), branch, ...(start ? [start] : [])]);
}

export async function checkout(cwd: string, branch: string): Promise<void> {
  await git(cwd, ["checkout", branch]);
}

/** 仓库是否至少有一个提交。空仓库没有 HEAD，建分支和 worktree 都会失败。 */
export async function hasCommits(cwd: string): Promise<boolean> {
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 用 git 自己的规则校验分支名。`git check-ref-format --branch` 会把 `@{-1}` 这类写法展开成别的分支，
 * 所以输出必须和输入完全相同才算合法；以 `-` 开头的名字会被当成选项，直接拒绝。
 */
export async function isValidBranchName(cwd: string, name: string): Promise<boolean> {
  if (!name || name.startsWith("-")) return false;
  try {
    return (await git(cwd, ["check-ref-format", "--branch", name])) === name;
  } catch {
    return false;
  }
}

export const GIT_SUMMARY_LIMIT = 300;

/** git 报错里给用户看的那一句：第一行 fatal:/error: 的原因，去掉前缀，最多 300 字符。 */
export function gitErrorSummary(e: GitError): string {
  const lines = e.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? e.message;
  return line.replace(/^(fatal|error):\s*/i, "").slice(0, GIT_SUMMARY_LIMIT);
}

/** 不抛错的 git：连退出码一起返回（merge-tree 有冲突时退出码是 1，输出在 stdout 里）。超时会杀掉子进程。从不弹凭据提示（终端和 Git Credential Manager 的窗口都不弹）。 */
function gitRaw(cwd: string, args: string[], timeoutMs?: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    let bin: string;
    try {
      bin = gitBinary();
    } catch (e) {
      done({ code: null, stdout: "", stderr: (e as Error).message });
      return;
    }
    execFile(
      bin,
      [...GIT_SAFE_ARGS, ...args],
      { cwd, env: { ...gitEnv(process.env), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }, windowsHide: true, maxBuffer: 10 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : null) : 0;
        done({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** 主仓库目录：在 worktree 里也一样（--git-common-dir 的上一层）。 */
export async function mainRepoRoot(dir: string): Promise<string> {
  // 老版本 git 返回相对 dir 的路径，resolve 统一成绝对路径。
  return dirname(resolve(dir, await git(dir, ["rev-parse", "--git-common-dir"])));
}

/** `git merge-tree --write-tree` 要 git >= 2.38；调用方在 false 时记一次日志。 */
export async function mergeTreeSupported(repo: string): Promise<boolean> {
  const r = await gitRaw(repo, ["--version"]);
  const m = /(\d+)\.(\d+)/.exec(r.stdout);
  return !!m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
}

/**
 * ours 和 theirs 合并会冲突的文件（不动工作区）。无冲突返回 []；git 太老或命令失败也返回 []（放行，不能因此挡住合并）。
 * 输出格式：第一行 tree OID，接着是冲突文件名，空行之后是提示信息。
 */
export async function mergeConflicts(repo: string, ours: string, theirs: string): Promise<string[]> {
  const r = await gitRaw(repo, ["merge-tree", "--write-tree", "--name-only", ours, theirs]);
  if (r.code !== 1) return [];
  const files: string[] = [];
  for (const line of r.stdout.split("\n").slice(1)) {
    if (line === "") break;
    if (!files.includes(line)) files.push(line);
  }
  return files;
}

/** a 是不是 b 的祖先（a 已经合进 b）。命令失败按 false。 */
export async function isAncestor(repo: string, a: string, b: string): Promise<boolean> {
  return (await gitRaw(repo, ["merge-base", "--is-ancestor", a, b])).code === 0;
}

/** 拉一下远端分支：失败或超时返回 false，从不抛错。 */
export async function fetchQuiet(repo: string, remoteBranch: string, timeoutMs: number, remote = "origin"): Promise<boolean> {
  return (await gitRaw(repo, ["fetch", "--quiet", remote, remoteBranch], timeoutMs)).code === 0;
}

/** 有 <remote>/<branch>（默认 origin）就用它，否则用本地 <branch>。 */
export async function upstreamRef(repo: string, branch: string, remote = "origin"): Promise<string> {
  const r = await gitRaw(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`]);
  return r.code === 0 ? `${remote}/${branch}` : branch;
}

/** 默认分支：origin/HEAD 指向的分支；没有 origin/HEAD 时当作 main。 */
export async function defaultBranch(repo: string): Promise<string> {
  const r = await gitRaw(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const ref = r.code === 0 ? r.stdout.trim() : "";
  return ref.startsWith("refs/remotes/origin/") ? ref.slice("refs/remotes/origin/".length) : "main";
}

export const BASE_FETCH_TIMEOUT_MS = 20_000;

/**
 * 新 ticket 分支的起点（BTL-255）：远端的默认分支，不看 checkout 现在停在哪个分支，也不动它的工作区。
 * - 有 origin：本地先看默认分支叫什么（origin/HEAD 指向、且还在的那个，否则 origin/main、origin/master）；
 *   本地看不出来（比如单分支或浅克隆）就 `ls-remote --symref` 问远端。然后用明确的 refspec 只 fetch 那一个分支
 *   （不受 remote.origin.fetch 的限制）。fetch 失败照样用本地的 origin/<name>，在日志里写明。
 * - 没有 origin 或远端上没有默认分支：本地默认分支（init.defaultBranch、main、master），都没有才用 HEAD（写日志）。
 */
export async function newBranchBase(repo: string, log: (msg: string) => void, timeoutMs = BASE_FETCH_TIMEOUT_MS): Promise<string> {
  const exists = async (ref: string) => (await gitRaw(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0;
  const remotes = (await gitRaw(repo, ["remote"])).stdout.split(/\r?\n/).map((s) => s.trim());
  if (remotes.includes("origin")) {
    let name: string | null = null;
    const head = await gitRaw(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    const target = head.code === 0 ? head.stdout.trim() : "";
    // origin/HEAD 可能还指着远端已经删掉（fetch.prune 删了本地这份）的分支：只信还在的。
    if (target.startsWith("refs/remotes/origin/") && (await exists(target))) name = target.slice("refs/remotes/origin/".length);
    for (const b of ["main", "master"]) if (!name && (await exists(`refs/remotes/origin/${b}`))) name = b;
    let reachable = true;
    if (!name) {
      const r = await gitRaw(repo, ["ls-remote", "--symref", "origin", "HEAD"], timeoutMs);
      reachable = r.code === 0;
      const m = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(r.stdout);
      if (m) name = m[1];
    }
    if (name) {
      const fetched = (await gitRaw(repo, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${name}:refs/remotes/origin/${name}`], timeoutMs)).code === 0;
      if (await exists(`refs/remotes/origin/${name}`)) {
        if (!fetched) log(`new branch base: fetch from origin failed in ${repo}; using the local origin/${name}, which may be out of date`);
        return `origin/${name}`;
      }
    }
    log(`new branch base: ${reachable ? "no default branch found on origin" : "origin can't be reached"} in ${repo}; using the local default branch`);
  }
  const def = (await gitRaw(repo, ["config", "--get", "init.defaultBranch"])).stdout.trim();
  for (const b of [def, "main", "master"].filter(Boolean)) if (await exists(`refs/heads/${b}`)) return b;
  log(`new branch base: no default branch on origin or locally (main/master) in ${repo}; using HEAD`);
  return "HEAD";
}

/**
 * 分支上比 origin/<默认分支> 新的 commit 里最早的作者时间（毫秒）；没有或出错返回 null。
 * afterMs：只看提交时间晚于它的 commit（这个分支上一个 PR 结束之后的，下一个 PR 的开始）。用提交时间筛、作者时间取：rebase 不改作者时间。
 */
export async function firstCommitAt(cwd: string, branch: string, afterMs: number | null = null): Promise<number | null> {
  const base = await defaultBranch(cwd);
  const r = await gitRaw(cwd, ["log", "--format=%at %ct", `origin/${base}..${branch}`]);
  if (r.code !== 0) return null;
  let first: number | null = null;
  for (const line of r.stdout.split("\n")) {
    const [at, ct] = line.trim().split(" ").map(Number);
    if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(ct)) continue;
    if (afterMs !== null && ct * 1000 <= afterMs) continue;
    if (first === null || at * 1000 < first) first = at * 1000;
  }
  return first;
}
