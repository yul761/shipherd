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
}

export interface DodView {
  items: DodItemStatus[];
  met: number;
  total: number;
}

/** 编号后面紧跟数字的不是编号（「1.5 s」）。 */
const BULLET = /^\s*(?:[-*+•]\s+(?:\[[ xX]?\]\s*)?|\d{1,3}(?:[.)](?!\d)\s*|、\s*)|\[[ xX]?\]\s*)/;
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

const place = (t: ReviewTarget): string => `${t.repoSlug.toLowerCase()}\n${t.branch}`;

/** 这条证据本身能证明做到了吗：存下来的截图，或者通过、有输出的检查。文字说明和失败的检查不算。 */
export function proves(e: EvidenceItem): boolean {
  if (e.kind === "ui") return !!e.image;
  return e.kind === "check" && e.claimed === "pass" && e.summary.trim().length > 0;
}

/**
 * 逐条对照。heads：这个 ticket 现在各个 PR 的头提交；某个分支还没有 PR 时，以它最近一次交证据的提交为准。
 * 每一条在每个分支上取覆盖它的最近一次提交（同一个 session、同一个时刻）。
 */
export function computeDod(items: readonly DodItem[], evidence: readonly EvidenceItem[], heads: readonly ReviewTarget[]): DodView {
  const head = new Map<string, string>();
  const newest = [...evidence].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  for (const e of newest) head.set(place(e.target), e.target.headSha);
  for (const h of heads) head.set(place(h), h.headSha);

  const repoName = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  /** 有相关的 PR 时证据要对着 PR 的提交：同仓库同分支优先，其次同仓库、或同名仓库的同名分支（fork）。 */
  const isCurrent = (t: ReviewTarget): boolean => {
    const exact = heads.filter((h) => place(h) === place(t));
    const related = exact.length
      ? exact
      : heads.filter((h) => h.repoSlug.toLowerCase() === t.repoSlug.toLowerCase() || (h.branch === t.branch && repoName(h.repoSlug) === repoName(t.repoSlug)));
    return related.length ? related.some((h) => h.headSha === t.headSha) : head.get(place(t)) === t.headSha;
  };

  const out = items.map((item): DodItemStatus => {
    const mine = newest.filter((e) => e.dodId === item.id && (e.kind === "ui" || e.kind === "check"));
    const current = mine.filter((e) => e.createdAt >= item.updatedAt && isCurrent(e.target));
    const last = new Map<string, EvidenceItem>();
    for (const e of current) last.set(place(e.target), e);
    const picked = current.filter((e) => {
      const l = last.get(place(e.target))!;
      return e.sessionId === l.sessionId && e.createdAt === l.createdAt;
    });
    // 最近一次里有没通过的检查：这一条不算做到，别的证据盖不过去。
    const failed = picked.some((e) => e.kind === "check" && e.claimed === "fail");
    return { ...item, met: !failed && picked.some(proves), stale: current.length === 0 && mine.length > 0, evidence: picked };
  });
  return { items: out, met: out.filter((i) => i.met).length, total: out.length };
}

/** 给 session 看的缺口清单，每条带编号（submit_evidence 用它指认）。 */
export function missingLines(view: DodView): string {
  return view.items.filter((i) => !i.met).map((i) => `[${i.id}] ${i.text.replace(/\s+/g, " ")}`).join("\n");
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
