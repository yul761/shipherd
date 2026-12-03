import { locateInRoots } from "../../shared/lesson-drip";

/** ticket 的一个仓库：对 session 的 cwd 时只用这三项。 */
export interface RepoPlace {
  id: number;
  repoPath: string;
  worktreePath: string | null;
}

/**
 * session 在这个 ticket 的哪个仓库干活：session 自己记了 repoId 就用它；没记（ticket 级启动、没选仓库）时用 cwd 对 ticket 各仓库的
 * worktree / 仓库路径（和 lessons 的 locateInRoots 同一套：先折叠 . 和 ..，最长前缀，macOS、Windows 不分大小写）。
 * 对不上就是 null，不能当成「任何仓库」，也不因为 ticket 只有一个仓库就归给它。
 */
export function sessionRepoId(s: { repoId: number | null; cwd: string }, repos: readonly RepoPlace[], platform: NodeJS.Platform = process.platform): number | null {
  if (s.repoId !== null) return s.repoId;
  const roots = repos.map((r) => ({ slug: String(r.id), dirs: [r.worktreePath, r.repoPath].filter((d): d is string => !!d) }));
  // locateInRoots 只认目录里面的文件：给 cwd 接一个文件名，cwd 正好是根目录时也算在里面。
  const hit = locateInRoots(`${s.cwd}/.`, roots, platform) ?? locateInRoots(`${s.cwd}/x`, roots, platform);
  return hit ? Number(hit.slug) : null;
}
