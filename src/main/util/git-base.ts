import { git as realGit } from "../tickets/git";

export type GitRun = (cwd: string, args: string[]) => Promise<string>;

/**
 * 还没有 PR 时拿什么当 base：origin 的默认分支，没有就看 main、master 在不在。都没有为 null。
 */
export async function defaultBase(cwd: string, run: GitRun = realGit): Promise<string | null> {
  try {
    const head = (await run(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])).trim();
    if (head.startsWith("origin/") && head.length > 7) return head.slice(7);
  } catch {
    // 没有 origin/HEAD：往下猜。
  }
  for (const name of ["main", "master"]) {
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
      try {
        await run(cwd, ["rev-parse", "--verify", "--quiet", ref]);
        return name;
      } catch {
        // 换下一个。
      }
    }
  }
  return null;
}
