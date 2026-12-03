// 预审挑规矩（BTL-297）：「适用于改动的文件」（lessonApplies，和补送 hook 同一份判断）的规矩全部给，
// 按和这次改动的相关度排序，再切成每批 PRE_REVIEW_BATCH 条，一批调一次模型。
// 纯函数，不读库、不碰磁盘：回测脚本和单测直接用。
//
// 用 27 条「给了没报」的例子回测（hits 只数预审之前的出处）：只给前 100 条时，按 hits 排能留 16 条，
// 按 hits + 标识符 + 层排能留 17 条（前 40 条：10 → 13）。只按路径的信号（glob 有多具体、出处评论离改动多近）只留 9 条，比 hits 还差，所以不用。
import { normalizePath } from "../../shared/glob";
import type { Lesson } from "../../shared/lessons";

/** 每次模型调用最多给多少条规矩（再多就分批，串行调）。 */
export const PRE_REVIEW_BATCH = 80;

/** 排序要用到的规矩字段。 */
export type RankLesson = Pick<Lesson, "id" | "text" | "hits" | "lastSeenAt" | "scopeLayer">;

export interface RankContext {
  /** 这次改动的文件（相对仓库根）。 */
  files: readonly string[];
  /** diff 正文（可以没有）：从改动的行里取标识符，和规矩里提到的标识符对。 */
  diffText?: string;
}

export interface RankParts {
  /** log2(1 + 出现次数)：被 reviewer 反复指出的规矩更容易再犯。 */
  hits: number;
  /** 规矩里提到的标识符在改动里出现的分（越少见的词分越高，有上限）。 */
  terms: number;
  /** 规矩的层（ui、api、db、test…）和改动的文件对得上。 */
  layer: boolean;
  score: number;
}

export interface RankedLesson<L extends RankLesson = RankLesson> {
  lesson: L;
  parts: RankParts;
}

const W_HITS = 3;
const W_TERMS = 0.5;
const W_LAYER = 1;
const CAP_TERMS = 6;

/** 文件属于哪些层（和规矩分析时写的 scopeLayer 同一套名字）。 */
const LAYER_RULES: readonly [string, RegExp][] = [
  ["test", /(^|\/)(tests?|__tests__|specs?|e2e|tests_[^/]+)\/|\.(test|spec)\.[^/.]+$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/i],
  ["ui", /\.(tsx|jsx|vue|svelte|css|scss|sass|less|html)$|(^|\/)(components|pages|views|ui)\//i],
  ["db", /(^|\/)(migrations?|alembic|daos?|models?|repositories|schema|db|datastore)\/|\.sql$/i],
  ["api", /(^|\/)(controllers?|routes?|api|endpoints?|handlers?)\/|(^|\/)(swagger|openapi)[^/]*$/i],
  ["docs", /\.(md|mdx|rst)$|(^|\/)docs?\//i],
  ["build", /(^|\/)(package\.json|pnpm-lock\.yaml|Dockerfile|Makefile|pyproject\.toml|requirements[^/]*\.txt|setup\.(py|cfg)|tsconfig[^/]*\.json)$|(^|\/)(\.github|scripts|ci)\//i],
  ["storage", /(^|\/)storage\//i],
  ["deploy", /(^|\/)(deploy|helm|k8s|kubernetes|terraform|charts)\//i],
  ["auth", /(^|\/)(auth|authz|authn|permissions?)[^/]*(\/|$)/i],
];

export function layersOf(files: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const f of files) {
    const p = normalizePath(f);
    for (const [name, re] of LAYER_RULES) if (re.test(p)) out.add(name);
  }
  return out;
}

/** 太常见、在规矩和代码里到处出现的词：不算相关性。 */
const STOP = new Set([
  "the", "and", "for", "not", "with", "this", "that", "from", "into", "when", "then", "else", "true", "false", "null", "none", "undefined",
  "return", "const", "let", "var", "function", "class", "import", "export", "default", "new", "def", "self", "async", "await", "type",
  "test", "tests", "file", "files", "code", "data", "value", "values", "string", "number", "use", "get", "set", "add",
  "api", "tsx", "json", "ids", "todo", "src", "lib", "app", "main", "index", "http", "https", "www", "com",
]);

const IDENT = /[A-Za-z_][A-Za-z0-9_]*(?:[.-][A-Za-z_][A-Za-z0-9_]*)*/g;

/** 一段文字里的标识符：整个（小写）加上按 camelCase、snake_case、kebab-case、点拆开的部分，三个字符以上，去掉常见词。 */
export function termsOf(text: string): Set<string> {
  const out = new Set<string>();
  const add = (t: string) => {
    const w = t.toLowerCase();
    if (w.length >= 3 && !STOP.has(w)) out.add(w);
  };
  for (const m of text.matchAll(IDENT)) {
    const whole = m[0];
    add(whole);
    for (const part of whole.split(/[._-]+/)) {
      add(part);
      for (const sub of part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" ")) add(sub);
    }
  }
  return out;
}

/** diff 里改动的行（+、- 开头，不算 +++、--- 文件头）。 */
function changedLines(diff: string): string {
  const out: string[] = [];
  for (const line of diff.split("\n")) {
    if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) out.push(line.slice(1));
  }
  return out.join("\n");
}

/**
 * 按和这次改动的相关度从高到低排（调用方先用 lessonApplies 筛过）。不丢任何一条。
 * 分数 = 3·log2(1+hits) + 0.5·标识符分 + 层对得上 1；同分按出现次数、最近出现时间、id。
 */
export function rankLessons<L extends RankLesson>(lessons: readonly L[], ctx: RankContext): RankedLesson<L>[] {
  const files = ctx.files.map(normalizePath);
  const layers = layersOf(files);
  const context = termsOf(`${files.join("\n")}\n${ctx.diffText ? changedLines(ctx.diffText) : ""}`);
  const termSets = lessons.map((l) => termsOf(l.text));
  // 文档频率：在多少条候选规矩里出现过。到处都有的词（比如每条都提到的 component）分很低。
  const df = new Map<string, number>();
  for (const s of termSets) for (const t of s) df.set(t, (df.get(t) ?? 0) + 1);
  const n = lessons.length;
  const ranked = lessons.map((lesson, i): RankedLesson<L> => {
    let terms = 0;
    for (const t of termSets[i]!) if (context.has(t)) terms += Math.log(1 + n / df.get(t)!);
    terms = Math.min(terms, CAP_TERMS);
    const hits = Math.log2(1 + Math.max(0, lesson.hits));
    const layer = !!lesson.scopeLayer && layers.has(lesson.scopeLayer);
    const score = W_HITS * hits + W_TERMS * terms + (layer ? W_LAYER : 0);
    return { lesson, parts: { hits, terms, layer, score } };
  });
  return ranked.sort((a, b) => b.parts.score - a.parts.score || b.lesson.hits - a.lesson.hits || b.lesson.lastSeenAt - a.lesson.lastSeenAt || a.lesson.id - b.lesson.id);
}

/** 按顺序切成每批最多 size 条；没有规矩时也有一批（空的），检查结果和仓库规矩照样要审。 */
export function batchesOf<T>(items: readonly T[], size = PRE_REVIEW_BATCH): T[][] {
  const n = Math.max(1, Math.floor(size));
  if (items.length === 0) return [[]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}
