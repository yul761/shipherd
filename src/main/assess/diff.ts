import { git as realGit } from "../tickets/git";
import { normalizePath } from "../../shared/glob";
import type { DiffFile } from "../../shared/assess";

export type GitRun = (cwd: string, args: string[]) => Promise<string>;

/** `git diff --numstat -z` 的输出：`added\tdeleted\tpath\0`，改名时 `added\tdeleted\t\0old\0new\0`；二进制文件两个数是 `-`。 */
export function parseNumstatZ(out: string): DiffFile[] {
  const parts = out.split("\0");
  const files: DiffFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i]!.replace(/^\n+/, "");
    if (!head) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head);
    if (!m) continue;
    let path = m[3]!;
    if (path === "") {
      // 改名：后面两段是旧路径和新路径，取新的。
      i += 2;
      path = parts[i] ?? "";
    }
    if (!path) continue;
    const binary = m[1] === "-" && m[2] === "-";
    files.push({ path: normalizePath(path), added: binary ? 0 : Number(m[1]), deleted: binary ? 0 : Number(m[2]), binary });
  }
  return files;
}

/**
 * 这次 PR 改了哪些文件（风险用）：在 worktree 里 `git merge-base <sha> origin/<base>`（没有远端分支时用本地 `<base>`），再 numstat。
 * 取不到返回 null（调用方退回 GitHub 的 compare）。
 */
export async function localChangedFiles(cwd: string, sha: string, base: string, run: GitRun = realGit): Promise<DiffFile[] | null> {
  let mb: string | null = null;
  for (const ref of [`origin/${base}`, base]) {
    try {
      mb = (await run(cwd, ["merge-base", sha, ref])).trim();
      if (mb) break;
    } catch {
      // 换下一个。
    }
  }
  if (!mb) return null;
  try {
    return parseNumstatZ(await run(cwd, ["diff", "--numstat", "-z", "--no-color", "-M", mb, sha]));
  } catch {
    return null;
  }
}

/** GitHub compare 的结果（`compareFiles`）转成同样的形状：行数从 patch 里数。 */
export function filesFromCompare(rows: { filename: string; patch: string }[]): DiffFile[] {
  return rows.map((r) => {
    let added = 0;
    let deleted = 0;
    for (const l of r.patch.split("\n")) {
      if (l.startsWith("+") && !l.startsWith("+++")) added++;
      else if (l.startsWith("-") && !l.startsWith("---")) deleted++;
    }
    return { path: normalizePath(r.filename), added, deleted, binary: r.patch === "" };
  });
}
