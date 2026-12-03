// 预审的「仓库规矩」（BTL-297）：仓库自己写的 CLAUDE.md（根目录和改动文件所在目录往上的各级）和 .claude/rules/*.md 里的条目，
// 拆成一条条带 id 的规矩给模型引用（「CLAUDE.md#16」这种，和 reviewer 说的 directive 16 对得上）。
// 只读；符号链接解析以后必须还在仓库里，不读出 worktree 之外的文件。
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { inScope, normalizePath } from "../../shared/glob";

export interface RepoRule {
  /** 给模型引用的 id：编号条目是「文件#编号」，其余是「文件:行号」。 */
  id: string;
  /** 来自哪个文件（相对仓库根）。 */
  source: string;
  text: string;
  /**
   * 只管这些路径（相对仓库根的 glob）；空 = 整个仓库。.claude/rules 的 frontmatter paths、子目录 CLAUDE.md 的「目录/**」。
   * 给模型时写在条目后面，filterViolations 也按它丢掉报在范围外文件上的。
   */
  paths: string[];
}

export interface RepoRules {
  rules: RepoRule[];
  /** 超出字数预算没给的条数。 */
  omitted: number;
}

/** 给模型的仓库规矩总字数（不算 id）。 */
export const REPO_RULES_CHARS = 12_000;
/** 一条最多这么多字。 */
const RULE_CHARS = 600;
/** 单个文件最多读这么大（再大就不是写给人看的规矩了）。 */
const FILE_BYTES = 256 * 1024;
const RULES_DIR_FILES = 50;
const RULES_DIR_DEPTH = 3;

const NUMBERED = /^(\s*)(\d+)[.)]\s+(.*)$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(```|~~~)/;
/** 分隔线（---、* * *、___）：不是条目。 */
const RULE_LINE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/**
 * Markdown 里的列表条目：顶层的编号或圆点条目算一条，缩进的子条目和续行（包括紧跟着、没缩进的折行）并进它；
 * 标题、分隔线、代码块、空行之后没缩进的正文结束它。HTML 注释里的不算。
 */
export function parseRuleItems(source: string, text: string, paths: readonly string[] = []): RepoRule[] {
  const out: RepoRule[] = [];
  const used = new Set<string>();
  let cur: { id: string; parts: string[]; indent: number } | null = null;
  let inFence = false;
  const flush = () => {
    if (!cur) return;
    const t = cur.parts.join(" ").replace(/\s+/g, " ").trim();
    if (t) out.push({ id: cur.id, source, text: t.length > RULE_CHARS ? `${t.slice(0, RULE_CHARS)}…` : t, paths: [...paths] });
    cur = null;
  };
  // 注释换成空行：行号（条目 id）不变。
  const lines = text.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, "")).split("\n");
  let blank = false;
  lines.forEach((line, i) => {
    const wasBlank = blank;
    blank = false;
    if (FENCE.test(line)) {
      flush();
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    if (HEADING.test(line) || RULE_LINE.test(line)) return flush();
    if (line.trim() === "") {
      blank = true;
      return;
    }
    const num = NUMBERED.exec(line);
    const bul = num ? null : BULLET.exec(line);
    const indent = (num?.[1] ?? bul?.[1] ?? /^\s*/.exec(line)![0]).length;
    if ((num || bul) && (!cur || indent <= cur.indent)) {
      flush();
      // 一个文件里有几段编号列表时编号会重复：重复的退回用行号。
      let id = num ? `${source}#${num[2]}` : `${source}:${i + 1}`;
      if (used.has(id)) id = `${source}:${i + 1}`;
      used.add(id);
      cur = { id, parts: [num ? num[3]! : bul![2]!], indent };
      return;
    }
    // 缩进的接着算；紧跟在条目后面（中间没空行）的折行也接着算。
    if (cur && (indent > cur.indent || (!wasBlank && !num && !bul))) cur.parts.push(line.trim());
    else flush();
  });
  flush();
  return out;
}

// 按逗号拆 YAML 行内列表，但不拆引号里和 {} 里的逗号（比如 src/**/*.{ts,tsx}）。
function splitFlow(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** .claude/rules 文件开头 frontmatter 里的 paths（Claude Code 的写法：只在碰到这些文件时适用）。没有为 null。 */
export function frontmatterPaths(text: string): string[] | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const lines = m[1]!.split(/\r?\n/);
  const at = lines.findIndex((l) => /^paths\s*:/.test(l));
  if (at < 0) return null;
  const unq = (s: string) => s.trim().replace(/^["']|["']$/g, "").trim();
  const inline = lines[at]!.replace(/^paths\s*:/, "").trim();
  const out: string[] = [];
  if (inline) {
    for (const p of splitFlow(inline.replace(/^\[|\]$/g, ""))) if (unq(p)) out.push(unq(p));
  } else {
    for (const l of lines.slice(at + 1)) {
      const b = /^\s*-\s+(.*)$/.exec(l);
      if (!b) break;
      if (unq(b[1]!)) out.push(unq(b[1]!));
    }
  }
  return out;
}

const inside = (rootReal: string, real: string) => real === rootReal || real.startsWith(rootReal + sep);

/**
 * 读仓库里的文件：解析符号链接以后还在仓库里才读（CLAUDE.md -> AGENTS.md 这种仓库内的链接照读，指到仓库外的不读）。
 * 不是普通文件、太大的不读。
 */
async function readInside(rootReal: string, path: string): Promise<string | null> {
  try {
    const real = await realpath(path);
    if (!inside(rootReal, real)) return null;
    const st = await stat(real);
    if (!st.isFile() || st.size > FILE_BYTES) return null;
    return await readFile(real, "utf8");
  } catch {
    return null;
  }
}

/** 目录（解析符号链接以后）在仓库里。 */
async function dirInside(rootReal: string, path: string): Promise<boolean> {
  try {
    const real = await realpath(path);
    if (!inside(rootReal, real)) return false;
    return (await stat(real)).isDirectory();
  } catch {
    return false;
  }
}

async function rulesDirFiles(rootReal: string, dir: string, depth: number, out: string[]): Promise<void> {
  if (depth > RULES_DIR_DEPTH || out.length >= RULES_DIR_FILES || !(await dirInside(rootReal, dir))) return;
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return;
  }
  for (const n of names) {
    if (out.length >= RULES_DIR_FILES) return;
    const p = join(dir, n);
    if (n.toLowerCase().endsWith(".md")) out.push(p);
    else await rulesDirFiles(rootReal, p, depth + 1, out);
  }
}

/** 改动文件所在目录往上（不含根目录）有哪些目录，按路径排。 */
function ancestorDirs(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = normalizePath(f).split("/").slice(0, -1);
    if (parts.some((p) => p === ".." || p === "." || p === "")) continue;
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return [...dirs].sort();
}

/**
 * 读仓库规矩：根目录的 CLAUDE.md，改动文件往上各级目录的 CLAUDE.md，.claude/rules 下的 .md（frontmatter 写了 paths 的，
 * 只在改动碰到这些路径时给）。按这个顺序放，总字数到 REPO_RULES_CHARS 为止，超出的记进 omitted。
 */
export async function readRepoRules(root: string, files: readonly string[], budget = REPO_RULES_CHARS): Promise<RepoRules> {
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return { rules: [], omitted: 0 };
  }
  // scope：这份文件只管哪些路径（子目录的 CLAUDE.md 只管它那个目录）；.claude/rules 的在读到 frontmatter 后再定。
  const docs: { source: string; path: string; scope: string[] }[] = [{ source: "CLAUDE.md", path: join(root, "CLAUDE.md"), scope: [] }];
  for (const d of ancestorDirs(files)) docs.push({ source: `${d}/CLAUDE.md`, path: join(root, ...d.split("/"), "CLAUDE.md"), scope: [`${d}/**`] });
  const ruleFiles: string[] = [];
  await rulesDirFiles(rootReal, join(root, ".claude", "rules"), 0, ruleFiles);
  for (const p of ruleFiles) docs.push({ source: normalizePath(relative(root, p)), path: p, scope: [] });

  const rules: RepoRule[] = [];
  let omitted = 0;
  let used = 0;
  for (const doc of docs) {
    const text = await readInside(rootReal, doc.path);
    if (text === null) continue;
    const fm = doc.source.startsWith(".claude/") ? frontmatterPaths(text) : null;
    const scope = fm && fm.length > 0 ? fm : doc.scope;
    if (scope.length > 0 && !files.some((f) => inScope(f, scope))) continue;
    // frontmatter 换成空行：行号（条目 id）和文件里的对得上。
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---/, (m) => m.replace(/[^\n]/g, ""));
    for (const r of parseRuleItems(doc.source, body, scope)) {
      if (used + r.text.length > budget) {
        omitted++;
        continue;
      }
      used += r.text.length;
      rules.push(r);
    }
  }
  return { rules, omitted };
}
