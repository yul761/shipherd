// 文件属于哪个仓库：按目录前缀认。

import { normalizePath } from "./glob";

/** 一个仓库：它的 slug 和能碰到它的目录（worktree、仓库本身）。 */
export interface PathRoot {
  slug: string;
  dirs: string[];
}

/** Windows、macOS 的文件系统默认不分大小写。 */
export const pathsFoldCase = (platform: NodeJS.Platform): boolean => platform === "win32" || platform === "darwin";

/**
 * 统一斜杠，并展开 . 和 ..（/wt/web/../api/a.ts → /wt/api/a.ts）：不展开的话前缀比较会把它算进 web。
 * 跑出开头的 .. 原样留着（这样的路径对不上任何仓库）；Windows 的盘符（c:）不会被 .. 吃掉。
 */
export function collapsePath(p: string): string {
  const out: string[] = [];
  for (const seg of normalizePath(p).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === ".." && out.length && out[out.length - 1] !== ".." && !/^[a-zA-Z]:$/.test(out[out.length - 1])) out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

/**
 * 文件属于哪个仓库、相对路径是什么：最长的目录优先（嵌套的 worktree）；Windows、macOS 上不分大小写，反斜杠当斜杠，. 和 .. 先展开。
 */
export function locateInRoots(file: string, roots: readonly PathRoot[], platform: NodeJS.Platform): { slug: string; rel: string } | null {
  const fold = pathsFoldCase(platform);
  const key = (p: string) => (fold ? p.toLowerCase() : p);
  const f = collapsePath(file);
  let best: { slug: string; rel: string; len: number } | null = null;
  for (const r of roots) {
    for (const dir of r.dirs) {
      const d = collapsePath(dir);
      if (!d || !key(f).startsWith(`${key(d)}/`) || (best && best.len >= d.length)) continue;
      best = { slug: r.slug, rel: f.slice(d.length + 1), len: d.length };
    }
  }
  return best && { slug: best.slug, rel: best.rel };
}
