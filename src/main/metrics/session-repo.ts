/** ticket 的一个仓库：对 session 的 cwd 时只用这三项。 */
export interface RepoPlace {
  id: number;
  repoPath: string;
  worktreePath: string | null;
}

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
const inside = (cwd: string, root: string): boolean => cwd === root || cwd.startsWith(`${root}/`);

/**
 * session 在这个 ticket 的哪个仓库干活：session 自己记了 repoId 就用它；没记（ticket 级启动、没选仓库）时用 cwd 对 ticket 各仓库的
 * worktree / 仓库路径（最长的先对上），都对不上才看 ticket 是不是只有一个仓库；还是不知道就返回 null（不能当成「任何仓库」）。
 */
export function sessionRepoId(s: { repoId: number | null; cwd: string }, repos: readonly RepoPlace[]): number | null {
  if (s.repoId !== null) return s.repoId;
  const cwd = norm(s.cwd);
  let best: { id: number; len: number } | null = null;
  for (const r of repos) {
    for (const root of [r.worktreePath, r.repoPath]) {
      if (!root) continue;
      const n = norm(root);
      if (n && inside(cwd, n) && (!best || n.length > best.len)) best = { id: r.id, len: n.length };
    }
  }
  if (best) return best.id;
  return repos.length === 1 ? repos[0].id : null;
}
