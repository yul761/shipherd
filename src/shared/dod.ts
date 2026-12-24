// ticket 的验收条件（DoD，BTL-318）和「哪一条有证据」的判断。主进程、渲染进程、MCP server 共用。
import type { EvidenceItem, ReviewTarget } from "./evidence";

export const DOD_LIMITS = { items: 50, text: 2000 } as const;

export interface DodItem {
  id: number;
  text: string;
  /** 文字最后一次改的时间：比它早的证据是对着旧说法交的，不算。 */
  updatedAt: number;
}

export interface DodItemStatus extends DodItem {
  met: boolean;
  /** 交过证据，但对着的是旧提交或改之前的条目。 */
  stale: boolean;
  /** 这一条现在认的证据（含失败的检查，给人看）。 */
  evidence: EvidenceItem[];
  /** 上面这些证据里，仓库现在还没有 PR 的（slug）：没有对着 PR，按最近一次交的提交算。 */
  noPr: string[];
}

/** ticket 的一个 PR（各种状态都给）。headSha 为 null = 刚关联、还没读到。 */
export interface DodPr {
  repoSlug: string;
  branch: string | null;
  headSha: string | null;
  state: "open" | "merged" | "closed";
}

export interface DodView {
  items: DodItemStatus[];
  met: number;
  total: number;
}

/** 「1.」后面要是空白、行尾、中日文之类的非 ASCII 字符或左引号、左括号才算编号：「1.5 s」「3.x 插件」不是。 */
const BULLET = /^\s*(?:[-*+•]\s+(?:\[[ xX]?\]\s*)?|\d{1,3}(?:\.(?=\s|$|[^ -~]|["'`([])|\)(?!\d)|、)\s*|\[[ xX]?\]\s*)/;
/** 列表前面的标题行：markdown 标题，或以冒号结尾。 */
const HEADING = /^\s*#|[:：]\s*$/;

/** 一段话拆成条目：有项目符号、编号、勾选框的按它们拆（续行接在上一条后面，前面的标题行丢掉，别的行各算一条）；一个都没有就整段当一条。 */
function split(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (!lines.some((l) => BULLET.test(l))) return [text.trim()];
  const out: string[] = [];
  for (const line of lines) {
    if (BULLET.test(line)) out.push(line.replace(BULLET, "").trim());
    else if (!line.trim()) continue;
    else if (out.length) out[out.length - 1] = `${out[out.length - 1]} ${line.trim()}`;
    else if (!HEADING.test(line)) out.push(line.trim());
  }
  return out;
}

/** create_ticket 之类收到的 dod：字符串按上面拆，数组一项一条。超过上限返回 null（不悄悄截掉用户的要求）。 */
export function parseDodInput(raw: unknown): string[] | null {
  const list = typeof raw === "string" ? split(raw) : Array.isArray(raw) ? raw.map((x) => (typeof x === "string" ? x.trim() : "")) : [];
  const out = list.filter(Boolean);
  return out.length > DOD_LIMITS.items || out.some((s) => s.length > DOD_LIMITS.text) ? null : out;
}

/** 「一行一条」的输入框（新建 ticket）。 */
export function parseDodLines(raw: string): string[] | null {
  return parseDodInput(raw.split(/\r?\n/).map((l) => l.replace(BULLET, "")));
}

const slugKey = (slug: string): string => slug.toLowerCase();
const place = (t: { repoSlug: string; branch: string | null }): string => `${slugKey(t.repoSlug)}\n${t.branch ?? ""}`;
const repoName = (slug: string): string => slugKey(slug.slice(slug.lastIndexOf("/") + 1));

/** 这条证据本身能证明做到了吗：存下来的截图，或者通过、有输出的检查。文字说明和失败的检查不算。 */
export function proves(e: EvidenceItem): boolean {
  if (e.kind === "ui") return !!e.image;
  return e.kind === "check" && e.claimed === "pass" && e.summary.trim().length > 0;
}

type Standing = "counts" | "no_pr" | "void";

/**
 * 一份证据现在算不算数，看它那个仓库的 PR（这个仓库自己没有 PR 时，看从 fork 开的：同名仓库、同名分支）：
 * - 有开着的 PR：只认开着的 PR 的当前提交，已合并的不再认；还没读到提交的 PR 什么都不认；
 * - 没有开着的、有合并了的：认合并时的提交；
 * - 只剩关掉没合的：那个分支上的一律不算；
 * - 没有 PR（或者只有别的分支关掉的 PR）：认这个分支最近一次交证据的提交。
 */
function standing(t: ReviewTarget, prs: readonly DodPr[], newestSha: ReadonlyMap<string, string>): Standing {
  const own = prs.filter((p) => slugKey(p.repoSlug) === slugKey(t.repoSlug));
  const upstream = new Set(prs.filter((p) => p.branch === t.branch && repoName(p.repoSlug) === repoName(t.repoSlug)).map((p) => slugKey(p.repoSlug)));
  const mine = own.length ? own : prs.filter((p) => upstream.has(slugKey(p.repoSlug)));
  const open = mine.filter((p) => p.state === "open");
  const live = open.length ? open : mine.filter((p) => p.state === "merged");
  if (live.length) {
    // 这个分支自己有 PR 就只对照它；没有时，提交和哪个 PR 的一样都行。
    const exact = live.filter((p) => place(p) === place(t));
    return (exact.length ? exact : live).some((p) => p.headSha === t.headSha) ? "counts" : "void";
  }
  if (mine.some((p) => p.branch === t.branch)) return "void";
  return newestSha.get(place(t)) === t.headSha ? "no_pr" : "void";
}

/**
 * 逐条对照。每一条先在每个分支上取覆盖它的最近一次提交（同一个 session、同一个时刻），任何一个分支上能证明的都算；
 * 但交过没通过的检查以后，要有比它更晚的证明才算做到：没输出的检查、文字说明清不掉失败，更早的证明也不行。
 */
export function computeDod(items: readonly DodItem[], evidence: readonly EvidenceItem[], prs: readonly DodPr[]): DodView {
  const sorted = [...evidence].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  const newestSha = new Map(sorted.map((e) => [place(e.target), e.target.headSha]));
  const standings = new Map(sorted.map((e) => [e, standing(e.target, prs, newestSha)]));

  const out = items.map((item): DodItemStatus => {
    const mine = sorted.filter((e) => e.dodId === item.id && (e.kind === "ui" || e.kind === "check"));
    const current = mine.filter((e) => e.createdAt >= item.updatedAt && standings.get(e) !== "void");
    const last = new Map(current.map((e) => [place(e.target), e]));
    const submissions = [...last.values()].map((l) =>
      current.filter((e) => place(e.target) === place(l.target) && e.sessionId === l.sessionId && e.createdAt === l.createdAt));
    const failed = (list: EvidenceItem[]) => list.some((e) => e.kind === "check" && e.claimed === "fail");
    const lastFail = current.map((e) => failed([e])).lastIndexOf(true);
    const met = submissions.some((l) => !failed(l) && l.some(proves) && current.indexOf(l[l.length - 1]) > lastFail);
    // 没做到时把挡着的那次失败也列出来，不然看不出为什么。
    const picked = current.filter((e, i) => submissions.some((l) => l.includes(e)) || (!met && i === lastFail));
    return {
      ...item,
      met,
      stale: current.length === 0 && mine.length > 0,
      evidence: picked,
      noPr: [...new Set(picked.filter((e) => standings.get(e) === "no_pr").map((e) => e.target.repoSlug))],
    };
  });
  return { items: out, met: out.filter((i) => i.met).length, total: out.length };
}

/** 缺口清单默认最多这么多字：加上前面的说明还在信箱一条消息的上限（TASK_LIMIT，8000）以内。 */
const MISSING_BUDGET = 7000;

/** 截到 max 个字符（含省略号），不切开 emoji。 */
const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

/**
 * 给 session 看的缺口清单，每条带编号（submit_evidence 用它指认）。
 * 放得下就给全文；放不下时只截长的，短的省下来的字数分给长的。
 */
export function missingLines(view: DodView, budget = MISSING_BUDGET): string {
  const rows = view.items.filter((i) => !i.met).map((i) => ({ tag: `[${i.id}] `, text: i.text.replace(/\s+/g, " ") }));
  let left = budget - rows.reduce((n, r) => n + r.tag.length + 1, 0);
  let max = Infinity;
  const lengths = rows.map((r) => r.text.length).sort((a, b) => a - b);
  for (const [k, n] of lengths.entries()) {
    const share = Math.floor(left / (lengths.length - k));
    if (n > share) { max = Math.max(share, 1); break; }
    left -= n;
  }
  return rows.map((r) => r.tag + clip(r.text, max)).join("\n");
}

/** 对验收条件的一次增改（界面和总控共用）。 */
export interface DodEdit {
  add?: readonly string[];
  update?: readonly { id: number; text: string }[];
  remove?: readonly number[];
}

/** 这个对象是不是一次合法的增改（IPC 和总控请求文件都用它把关）。 */
export function isDodEdit(v: unknown): v is DodEdit {
  const o = v as { add?: unknown; update?: unknown; remove?: unknown } | null;
  if (!o || typeof o !== "object") return false;
  const id = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0;
  const text = (x: unknown) => typeof x === "string" && x.trim().length > 0 && x.length <= DOD_LIMITS.text;
  const list = (x: unknown, ok: (i: unknown) => boolean) => x === undefined || (Array.isArray(x) && x.length <= DOD_LIMITS.items && x.every(ok));
  return list(o.add, text) && list(o.remove, id)
    && list(o.update, (u) => !!u && id((u as { id: unknown }).id) && text((u as { text: unknown }).text));
}
