import type { DatabaseSync } from "node:sqlite";
import { BRAIN_KINDS, BRAIN_REMEMBER_KINDS, BRAIN_REMEMBER_MAX, type BrainKind } from "../../shared/brain";
import type { BrainEntry, BrainScopeRow, BrainStatus } from "./brain-store";

/**
 * 跨范围查询（BTL-280 第 2 步，设计 §2.3、§2.6）。主进程（brain_remember 选写到哪一层）和 MCP 进程（brain_search、brain_why，只读打开 brain.db）
 * 共用这一份：分词、范围写法的解析、谁能看到什么、谁能写到哪，都只有这里一套规则。
 * 这个文件不引用 Electron 和主进程的别的模块：会被打进 shipherd-sessions 的 MCP bundle。
 */

export { BRAIN_KINDS, BRAIN_REMEMBER_KINDS, BRAIN_REMEMBER_MAX };
/** ticket session 看同一个 epic 里别的 ticket 时只看这几种（设计 §2.6）。 */
export const BRAIN_SHARED_KINDS: readonly BrainKind[] = ["decision", "convention", "constraint"];

export const BRAIN_SEARCH_DEFAULT_CHARS = 6000;
export const BRAIN_SEARCH_MAX_CHARS = 32000;
export const BRAIN_QUERY_MAX = 500;
export const BRAIN_SCOPES_MAX = 20;
/** 一条结果的原文最多带这么多字，全文用 brain_why 看。 */
export const BRAIN_RESULT_TEXT_MAX = 1500;
/** 一次最多取这么多条（再按 maxChars 装）。 */
const FETCH_LIMIT = 200;
/** 一次结果里最多列这么多个查过的范围（其余给个数）。 */
const SCOPES_LISTED_MAX = 30;
/** brain_why 的作废链最多走这么多步（链不会成环，这是兜底）。 */
const CHAIN_MAX = 50;

/** 分词规则的版本：改了 brainTerms 就加一，BrainStore 打开时按它重建索引。 */
export const BRAIN_INDEX_VERSION = "2";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])+/gu;

/**
 * 原文 → 查询用的词：NFKC、小写；中日韩的字连成一段的按相邻两字切（一个字的段就是那个字），
 * 其余按字母数字连成的词切（brain_search → brain、search）。FTS5 的 unicode61 只认空格分开的整词，中文没有空格，所以自己切。
 */
export function brainTerms(text: string): string[] {
  return terms(text, false);
}

/** 写进 entries_fts 的那一列：查询用的词，再加上中文段里的每个单字（查一个字时也查得到「加锁」里的「锁」）。 */
export const brainIndexText = (text: string): string => terms(text, true).join(" ");

function terms(text: string, unigrams: boolean): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").toLowerCase().matchAll(TOKEN)) {
    const t = m[0];
    if (!CJK.test(t)) {
      out.push(t);
      continue;
    }
    const chars = [...t];
    if (chars.length === 1) out.push(t);
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
    if (unigrams && chars.length > 1) out.push(...chars);
  }
  return out;
}

/**
 * 查询 → FTS5 的 MATCH 表达式：各词 OR 起来按 bm25 排（命中的词越多越靠前）；三个字母以上的英文词按前缀匹配。没有词时为 null。
 * 词不设上限：query 最多 BRAIN_QUERY_MAX 字，一句话里靠后的词也要查（截掉就会查不到）。
 */
export function brainMatchExpr(query: string): string | null {
  const terms = [...new Set(brainTerms(query))];
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t.replace(/"/g, '""')}"${!CJK.test(t) && t.length >= 3 ? "*" : ""}`).join(" OR ");
}

// ---- 范围目录 ----

/** 账本的范围目录（主进程写，两边读）：每次查询现读一遍（几十行），不缓存，不会和主进程写的对不上。 */
export class BrainDirectory {
  private readonly byScope = new Map<string, BrainScopeRow>();
  constructor(readonly rows: readonly BrainScopeRow[]) {
    for (const r of rows) this.byScope.set(r.scope, r);
  }

  static read(db: DatabaseSync): BrainDirectory {
    const rows = db.prepare(`SELECT * FROM scopes ORDER BY scope`).all() as unknown as ScopeDbRow[];
    return new BrainDirectory(rows.map(toScopeRow));
  }

  get(scope: string): BrainScopeRow | null {
    return this.byScope.get(scope) ?? null;
  }

  ofKind(kind: BrainScopeRow["kind"]): BrainScopeRow[] {
    return this.rows.filter((r) => r.kind === kind);
  }
}

export interface ScopeDbRow {
  scope: string;
  kind: BrainScopeRow["kind"];
  label: string | null;
  product_ids: string;
  epic_id: number | null;
  ticket_status: string | null;
}

export const toScopeRow = (r: ScopeDbRow): BrainScopeRow => ({
  scope: r.scope,
  kind: r.kind,
  label: r.label,
  productIds: JSON.parse(r.product_ids) as string[],
  epicId: r.epic_id === null ? null : Number(r.epic_id),
  ticketStatus: r.ticket_status,
});

// ---- 调用者、范围写法 ----

/** 调用者：和 shipherd-sessions 的作用域同一个形状（来自 Shipherd 写的 MCP 配置，模型改不了）。 */
export type BrainCaller = { ticketKey: string } | { featureId: number } | { shipherd: true };

/** 还没读到仓库身份的仓库都记成 repo:?：它不是一个真正的产品，不能拿它把不相干的 ticket 连起来。 */
const UNKNOWN_REPO = "repo:?";
const realProducts = (ids: readonly string[]): string[] => ids.filter((p) => p !== UNKNOWN_REPO);

/** 一种范围写法指到的那一层（还没展开、还没过权限）。 */
export type BrainTarget = { ok: true; scope: string } | { ok: false; why: "unknown" | "ambiguous" | "needs_name" | "none" | "several"; choices?: string[] };

const lower = (s: string) => s.trim().toLowerCase();

/** 名字或 id 找一行：先按 id（scope 名完全相同），再按名字（不分大小写）；同名的几个不猜，返回 ambiguous。 */
function findRow(dir: BrainDirectory, kinds: readonly BrainScopeRow["kind"][], prefix: string, ref: string): BrainTarget {
  const exact = dir.get(`${prefix}:${ref.trim()}`);
  if (exact && kinds.includes(exact.kind)) return { ok: true, scope: exact.scope };
  const want = lower(ref);
  const hits = dir.rows.filter((r) => kinds.includes(r.kind) && (lower(r.scope.slice(r.scope.indexOf(":") + 1)) === want || (r.label !== null && lower(r.label) === want)));
  // ticket 的 label 是「key 标题」：按名字时只认 key。
  const named = prefix === "ticket" ? hits.filter((r) => lower(r.scope.slice("ticket:".length)) === want) : hits;
  if (named.length === 1) return { ok: true, scope: named[0].scope };
  if (named.length > 1) return { ok: false, why: "ambiguous", choices: named.map((r) => r.scope) };
  return { ok: false, why: "unknown" };
}

/** 调用者自己的 ticket、epic 和产品（产品不含 repo:?）。 */
function own(dir: BrainDirectory, caller: BrainCaller): { ticket: string | null; epic: string | null; products: string[] } {
  if ("shipherd" in caller) return { ticket: null, epic: null, products: [] };
  if ("featureId" in caller) {
    const epic = `epic:${caller.featureId}`;
    return { ticket: null, epic, products: realProducts(dir.get(epic)?.productIds ?? []) };
  }
  const ticket = `ticket:${caller.ticketKey}`;
  const row = dir.get(ticket);
  return { ticket, epic: row?.epicId != null ? `epic:${row.epicId}` : null, products: realProducts(row?.productIds ?? []) };
}

/**
 * 一种范围写法 → 那一层：global；ticket、epic、product（调用者自己的）；product:<id 或名字>、repo:<owner/repo>、epic:<id 或名字>、ticket:<key>。
 * brain_search 和 brain_remember 都走这里。
 */
export function brainTarget(dir: BrainDirectory, caller: BrainCaller, ref: string): BrainTarget {
  const r = ref.trim();
  const mine = own(dir, caller);
  switch (lower(r)) {
    case "global":
      return { ok: true, scope: "global" };
    case "ticket":
      return mine.ticket ? { ok: true, scope: mine.ticket } : { ok: false, why: "needs_name" };
    case "epic":
      if (mine.epic) return { ok: true, scope: mine.epic };
      return { ok: false, why: "shipherd" in caller ? "needs_name" : "none" };
    case "product":
      if ("shipherd" in caller) return { ok: false, why: "needs_name" };
      if (mine.products.length === 1) return { ok: true, scope: mine.products[0] };
      return mine.products.length === 0 ? { ok: false, why: "none" } : { ok: false, why: "several", choices: mine.products };
  }
  const colon = r.indexOf(":");
  if (colon <= 0 || colon === r.length - 1) return { ok: false, why: "unknown" };
  const prefix = lower(r.slice(0, colon));
  const name = r.slice(colon + 1);
  if (prefix === "product") return findRow(dir, ["product"], "product", name);
  if (prefix === "repo") return name.trim() === "?" ? { ok: false, why: "unknown" } : findRow(dir, ["repo"], "repo", name);
  if (prefix === "epic") return findRow(dir, ["epic"], "epic", name);
  if (prefix === "ticket") {
    const t = findRow(dir, ["ticket"], "ticket", name);
    // 自己的 ticket 刚建、范围目录还没写到：照样认。
    if (!t.ok && t.why === "unknown" && mine.ticket && lower(mine.ticket) === lower(`ticket:${name}`)) return { ok: true, scope: mine.ticket };
    return t;
  }
  return { ok: false, why: "unknown" };
}

/** 一层往下展开成账本里的范围：产品 = 产品这一层 + 属于它的 epic 和 ticket；epic = epic + 它的 ticket；其余就是它自己。 */
function expand(dir: BrainDirectory, scope: string): string[] {
  if (scope.startsWith("product:") || scope.startsWith("repo:")) {
    return [scope, ...dir.rows.filter((r) => (r.kind === "epic" || r.kind === "ticket") && r.productIds.includes(scope)).map((r) => r.scope)];
  }
  const row = dir.get(scope);
  if (row?.kind === "epic") return [scope, ...dir.ofKind("ticket").filter((t) => t.epicId === row.epicId).map((t) => t.scope)];
  return [scope];
}

/**
 * 调用者默认能看的（设计 §2.6）：值是只能看的种类，null 是全部。全局总控是 "all"（包括目录里已经没有的范围）。
 * - ticket session：自己的 ticket、自己的 epic、同一个 epic 里别的 ticket 的决定 / 约定 / 限制、自己的产品这一层、全局。
 * - epic 总控（和挂在 epic 上的修复 session）：这个 epic、它的 ticket、它涉及的产品这一层、全局。
 */
export type BrainVisibility = "all" | Map<string, readonly BrainKind[] | null>;

export function brainVisibility(dir: BrainDirectory, caller: BrainCaller): BrainVisibility {
  if ("shipherd" in caller) return "all";
  const mine = own(dir, caller);
  const v = new Map<string, readonly BrainKind[] | null>([["global", null]]);
  for (const p of mine.products) v.set(p, null);
  if ("featureId" in caller) {
    for (const s of expand(dir, `epic:${caller.featureId}`)) v.set(s, null);
    v.set(`epic:${caller.featureId}`, null);
    return v;
  }
  if (mine.epic) {
    v.set(mine.epic, null);
    for (const s of expand(dir, mine.epic)) if (s !== mine.epic) v.set(s, BRAIN_SHARED_KINDS);
  }
  v.set(mine.ticket as string, null);
  return v;
}

const allowedKinds = (vis: BrainVisibility, scope: string): readonly BrainKind[] | null | undefined => (vis === "all" ? null : vis.get(scope));

/** 这条调用者看不看得到。 */
export function brainVisible(vis: BrainVisibility, e: Pick<BrainEntry, "scope" | "kind">): boolean {
  const k = allowedKinds(vis, e.scope);
  return k === null || (k !== undefined && k.includes(e.kind));
}

/** 调用者能写到的层（brain_remember）：ticket session 只能写自己的 ticket、epic 和产品，不能写全局（仓库内容可能让 agent 写进奇怪的东西，不能流到别的产品）。 */
export function brainWritable(dir: BrainDirectory, caller: BrainCaller, scope: string): boolean {
  if ("shipherd" in caller) return scope === "global" || dir.get(scope) !== null;
  const mine = own(dir, caller);
  if (mine.products.includes(scope)) return true;
  if ("featureId" in caller) return scope === "global" || expand(dir, `epic:${caller.featureId}`).includes(scope);
  return scope === mine.ticket || scope === mine.epic;
}

export interface NotSearched {
  scope: string;
  why: "unknown" | "ambiguous" | "needs_name" | "none" | "several" | "not_visible";
  choices?: string[];
}

/** 要查的范围：all，或者一组范围 → 各自能看的种类。 */
export interface BrainSearchScopes {
  scopes: "all" | Map<string, readonly BrainKind[] | null>;
  notSearched: NotSearched[];
}

/** 参数里的范围写法 → 实际要查的范围（展开后和可见范围取交集）。不给、或者给了 all：调用者能看的全部。超出权限的去掉，列在 notSearched 里。 */
export function brainSearchScopes(dir: BrainDirectory, caller: BrainCaller, refs: readonly string[] | undefined): BrainSearchScopes {
  const vis = brainVisibility(dir, caller);
  if (!refs || refs.length === 0 || refs.some((r) => lower(r) === "all")) return { scopes: vis, notSearched: [] };
  const out = new Map<string, readonly BrainKind[] | null>();
  const notSearched: NotSearched[] = [];
  for (const ref of refs) {
    const t = brainTarget(dir, caller, ref);
    if (!t.ok) {
      notSearched.push({ scope: ref, why: t.why, ...(t.choices && { choices: t.choices }) });
      continue;
    }
    let any = false;
    for (const s of expand(dir, t.scope)) {
      const k = allowedKinds(vis, s);
      if (k === undefined) continue;
      any = true;
      const had = out.get(s);
      // 同一个范围被两种写法点到：取宽的那个。
      out.set(s, had === null || k === null ? null : had ? [...new Set([...had, ...k])] : k);
    }
    if (!any) notSearched.push({ scope: ref, why: "not_visible" });
  }
  return { scopes: out, notSearched };
}

// ---- 查询 ----

export interface BrainSearchInput {
  query?: string;
  scopes?: string[];
  kinds?: BrainKind[];
  /** 毫秒时间戳：只要这之后说的。 */
  since?: number;
  include?: ("superseded" | "retracted")[];
  maxChars?: number;
}

export interface BrainResultScope {
  id: string;
  label: string | null;
  products: string[];
}

export interface BrainSearchResult {
  id: number;
  text: string;
  truncated?: true;
  kind: BrainKind;
  speaker: BrainEntry["speaker"];
  scope: BrainResultScope;
  saidAt: string;
  age: string;
  source: { session: string | null; ticket: string | null };
  status: BrainStatus;
  supersededBy?: { id: number; text?: string; saidAt?: string };
}

export interface BrainSearchOutput {
  results: BrainSearchResult[];
  scopesSearched: string[] | "all";
  /** scopesSearched 只列了前 30 个时，还有几个。 */
  scopesSearchedMore?: number;
  notSearched?: NotSearched[];
  omitted: { count: number; why: string } | null;
  freshness: { newestStoredAt: string | null };
}

interface EntryRow {
  id: number;
  scope: string;
  kind: BrainKind;
  text: string;
  speaker: BrainEntry["speaker"];
  source_session: string | null;
  source_ticket: string | null;
  source_epic: number | null;
  origin: BrainEntry["origin"];
  origin_ref: string;
  said_at: number;
  stored_at: number;
  status: BrainStatus;
  superseded_by: number | null;
  supersede_reason: string | null;
  changed_at: number;
  seq: number;
  seq_at: number;
  important: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** 「3 分钟前」：给模型判断多新。 */
export function brainAge(ms: number, now: number, en: boolean): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  const [n, unitZh, unitEn] =
    s < 60 ? [s, "秒", "s"] : s < 3600 ? [Math.floor(s / 60), "分钟", "min"] : s < 86400 ? [Math.floor(s / 3600), "小时", "h"] : [Math.floor(s / 86400), "天", "d"];
  return en ? `${n}${unitEn === "min" ? " min" : unitEn} ago` : `${n} ${unitZh}前`;
}

const statusesOf = (include: BrainSearchInput["include"]): BrainStatus[] => ["active", ...new Set(include ?? [])];

/** 按 kinds 分组的范围条件：(scope IN (...)) OR (scope IN (...) AND kind IN (...))。 */
function scopeCondition(scopes: Map<string, readonly BrainKind[] | null>, kinds: readonly BrainKind[] | undefined): { sql: string; args: string[] } | null {
  const groups = new Map<string, { kinds: readonly BrainKind[] | null; scopes: string[] }>();
  for (const [s, k] of scopes) {
    // 调用者自己要的种类和能看的种类取交集；交集是空的那个范围就不查。
    const eff = kinds ? (k === null ? kinds : k.filter((x) => kinds.includes(x))) : k;
    if (eff !== null && eff.length === 0) continue;
    const key = eff === null ? "*" : [...eff].sort().join(",");
    const g = groups.get(key) ?? { kinds: eff, scopes: [] };
    g.scopes.push(s);
    groups.set(key, g);
  }
  if (groups.size === 0) return null;
  const parts: string[] = [];
  const args: string[] = [];
  for (const g of groups.values()) {
    const inScopes = `e.scope IN (${g.scopes.map(() => "?").join(",")})`;
    args.push(...g.scopes);
    if (g.kinds === null) {
      parts.push(inScopes);
    } else {
      parts.push(`(${inScopes} AND e.kind IN (${g.kinds.map(() => "?").join(",")}))`);
      args.push(...g.kinds);
    }
  }
  return { sql: `(${parts.join(" OR ")})`, args };
}

/**
 * 查账本（只读；db 可以是主进程的连接，也可以是 MCP 进程只读打开的）。有 query 时按相关度排、同样相关的新的在前；没有 query 时按说出口的时间倒序。
 * 结果按 maxChars 装（每条按它 JSON 的长度算），装不下的条数和原因写在 omitted 里。
 */
/**
 * brain_search、brain_changes 和总控摘要共用的取数条件：调用者能看的范围（和 scopes 取交集）、种类、状态。
 * where 为 null：交集是空的，什么都不用查。
 */
function brainFilter(
  db: DatabaseSync, caller: BrainCaller, f: { scopes?: string[]; kinds?: readonly BrainKind[]; statuses: readonly BrainStatus[] },
): { dir: BrainDirectory; vis: BrainVisibility; where: string[] | null; args: (string | number)[]; head: Pick<BrainSearchOutput, "scopesSearched" | "scopesSearchedMore" | "notSearched"> } {
  const dir = BrainDirectory.read(db);
  const { scopes, notSearched } = brainSearchScopes(dir, caller, f.scopes);
  const vis = brainVisibility(dir, caller);
  const scopesSearched = scopes === "all" ? ("all" as const) : [...scopes.keys()].sort();
  const head = {
    scopesSearched: scopesSearched === "all" ? ("all" as const) : scopesSearched.slice(0, SCOPES_LISTED_MAX),
    ...(scopesSearched !== "all" && scopesSearched.length > SCOPES_LISTED_MAX && { scopesSearchedMore: scopesSearched.length - SCOPES_LISTED_MAX }),
    ...(notSearched.length > 0 && { notSearched }),
  };
  const where: string[] = [`e.status IN (${f.statuses.map(() => "?").join(",")})`];
  const args: (string | number)[] = [...f.statuses];
  if (scopes !== "all") {
    const c = scopeCondition(scopes, f.kinds);
    if (!c) return { dir, vis, where: null, args, head };
    where.push(c.sql);
    args.push(...c.args);
  } else if (f.kinds) {
    where.push(`e.kind IN (${f.kinds.map(() => "?").join(",")})`);
    args.push(...f.kinds);
  }
  return { dir, vis, where, args, head };
}

const newestStored = (db: DatabaseSync) => {
  const newest = db.prepare(`SELECT MAX(stored_at) AS m FROM entries`).get() as { m: number | null };
  return { newestStoredAt: newest.m === null ? null : iso(Number(newest.m)) };
};

export function brainSearch(db: DatabaseSync, caller: BrainCaller, input: BrainSearchInput, o: { now: number; en: boolean }): BrainSearchOutput {
  const { dir, vis, where, args, head } = brainFilter(db, caller, { scopes: input.scopes, kinds: input.kinds, statuses: statusesOf(input.include) });
  const freshness = newestStored(db);
  if (!where) return { results: [], ...head, omitted: null, freshness };
  if (input.since !== undefined) {
    where.push(`e.said_at >= ?`);
    args.push(input.since);
  }
  const match = input.query ? brainMatchExpr(input.query) : null;
  const rows = (match
    ? db.prepare(
        // 相关度按和最相关那条的比值取一位小数：差不多相关的几条按说出口的时间新的在前（同一件事改过口，最新的说法排前面）。
        // 用比值不用绝对值：词出现在一半以上的条目里时 bm25 只有 1e-6 这个量级，直接取小数会全变成 0，命中词数就不起作用了。
        // 排序只带 id、时间和分数，排出前几条再回表取整行。
        `SELECT e.* FROM (
           SELECT id, said_at, ROUND(score / MIN(score) OVER (), 1) AS band FROM (
             SELECT e.id, e.said_at, bm25(entries_fts) AS score FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid
             WHERE entries_fts MATCH ? AND ${where.join(" AND ")})
           ORDER BY band DESC, said_at DESC, id DESC LIMIT ${FETCH_LIMIT + 1}) top
         JOIN entries e ON e.id = top.id ORDER BY top.band DESC, top.said_at DESC, top.id DESC`,
      ).all(match, ...args)
    : db.prepare(`SELECT e.* FROM entries e WHERE ${where.join(" AND ")} ORDER BY e.said_at DESC, e.id DESC LIMIT ${FETCH_LIMIT + 1}`).all(...args)) as unknown as EntryRow[];

  const more = rows.length > FETCH_LIMIT;
  const budget = Math.min(Math.max(input.maxChars ?? BRAIN_SEARCH_DEFAULT_CHARS, 500), BRAIN_SEARCH_MAX_CHARS);
  const results: BrainSearchResult[] = [];
  let used = 0;
  let full = false;
  for (const r of rows.slice(0, FETCH_LIMIT)) {
    const item = toResult(db, dir, vis, r, o);
    const size = JSON.stringify(item).length;
    if (used + size > budget) {
      full = true;
      break;
    }
    used += size;
    results.push(item);
  }
  const left = Math.min(rows.length, FETCH_LIMIT) - results.length;
  const omitted =
    left > 0 || more
      ? {
          count: left,
          why: o.en
            ? `${full ? `maxChars (${budget}) is full` : ""}${full && more ? "; " : ""}${more ? `more than ${FETCH_LIMIT} matched, narrow scopes, kinds, since or the query` : ""}`
            : `${full ? `已经装满 maxChars（${budget}）` : ""}${full && more ? "；" : ""}${more ? `命中超过 ${FETCH_LIMIT} 条，缩小 scopes、kinds、since 或换关键词` : ""}`,
        }
      : null;
  return { results, ...head, omitted, freshness };
}

// ---- 变化流（第 3 步）----

/** 变化流的游标：c<序号>（brain_changes 的 nextCursor、总控摘要里写的起点）。 */
export const brainCursor = (seq: number): string => `c${seq}`;

/** brain_changes 的 since：游标 c<序号>，或者 ISO 时间、30m / 24h / 7d。认不出为 null。 */
export function parseBrainChangesSince(s: string, now: number): { afterSeq: number } | { since: number } | null {
  const m = /^\s*c(\d{1,15})\s*$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    return Number.isSafeInteger(n) ? { afterSeq: n } : null;
  }
  const t = parseBrainSince(s, now);
  return t === null ? null : { since: t };
}

/** 不给 since 时看多久以内的变化。 */
export const BRAIN_CHANGES_DEFAULT_MS = 24 * 3_600_000;

export interface BrainChangesInput {
  /** 这个序号之后的（不含）。 */
  afterSeq?: number;
  /** 毫秒时间戳：这之后发生的变化（按变化真正写进账本的时间，不按 forget 的 hook 时间）。 */
  since?: number;
  scopes?: string[];
  kinds?: readonly BrainKind[];
  maxChars?: number;
}

export interface BrainChange extends BrainSearchResult {
  /** 这次变化写进账本的时间。 */
  changedAt: string;
  /** 要点是 high 的。 */
  important?: true;
}

export interface BrainChangesOutput {
  /** 按变化的先后，早的在前。 */
  changes: BrainChange[];
  /** 下次从这里接着看（since 传它）：后面还有没装下的时是最后一条的位置，否则是现在账本的末尾。 */
  nextCursor: string;
  scopesSearched: string[] | "all";
  scopesSearchedMore?: number;
  notSearched?: NotSearched[];
  omitted: { count: number; why: string } | null;
  freshness: { newestStoredAt: string | null };
}

/** 一条变化（摘要要看来源和存进来的时间，所以带着原始的行）。 */
export interface BrainChangeRow {
  row: { seq: number; storedAt: number; sourceSession: string | null; sourceEpic: number | null; origin: BrainEntry["origin"]; originRef: string };
  change: BrainChange;
}

/**
 * 序号 afterSeq 之后、调用者能看的变化，按序号正序，最多 FETCH_LIMIT 条。brain_changes 和总控摘要共用（可见范围、种类和 brain_search 同一套）。
 * top 是开始查时账本末尾的序号：只取到它为止，查的时候新写进来的留给下一次（游标不会跳过它们）。
 * excludeOrigins：不要的来源（摘要不推 epic 存档回填的旧笔记）。urgent：只要更正、撤回和重要的（摘要看一页之后还有没有要叫醒总控的）。
 */
export function brainChangeRows(
  db: DatabaseSync, caller: BrainCaller,
  input: Omit<BrainChangesInput, "maxChars"> & { excludeOrigins?: readonly BrainEntry["origin"][]; urgent?: boolean; excludeHistory?: boolean },
  o: { now: number; en: boolean },
): { rows: BrainChangeRow[]; more: boolean; top: number; head: ReturnType<typeof brainFilter>["head"] } {
  const top = Number((db.prepare(`SELECT COALESCE(MAX(seq), 0) AS n FROM entries`).get() as { n: number }).n);
  const { dir, vis, where, args, head } = brainFilter(db, caller, { scopes: input.scopes, kinds: input.kinds, statuses: ["active", "superseded", "retracted"] });
  if (!where) return { rows: [], more: false, top, head };
  where.push(`e.seq <= ?`);
  args.push(top);
  if (input.afterSeq !== undefined) {
    where.push(`e.seq > ?`);
    args.push(input.afterSeq);
  }
  if (input.since !== undefined) {
    where.push(`e.seq_at >= ?`);
    args.push(input.since);
  }
  if (input.excludeOrigins && input.excludeOrigins.length > 0) {
    where.push(`e.origin NOT IN (${input.excludeOrigins.map(() => "?").join(",")})`);
    args.push(...input.excludeOrigins);
  }
  if (input.urgent) where.push(`(e.status <> 'active' OR e.important = 1)`);
  // 读进来的历史（摘要起点以前就在 StateCore 里、之后没再变过的）：总控的摘要不推。
  if (input.excludeHistory) where.push(`(e.history_seq IS NULL OR e.history_seq <> e.seq)`);
  const rows = db.prepare(`SELECT e.* FROM entries e WHERE ${where.join(" AND ")} ORDER BY e.seq LIMIT ${FETCH_LIMIT + 1}`).all(...args) as unknown as EntryRow[];
  return {
    more: rows.length > FETCH_LIMIT,
    top,
    head,
    rows: rows.slice(0, FETCH_LIMIT).map((r) => ({
      row: { seq: Number(r.seq), storedAt: Number(r.stored_at), sourceSession: r.source_session, sourceEpic: r.source_epic === null ? null : Number(r.source_epic), origin: r.origin, originRef: r.origin_ref },
      change: { ...toResult(db, dir, vis, r, o), changedAt: iso(Number(r.seq_at)), ...(Number(r.important) === 1 && { important: true as const }) },
    })),
  };
}

/** brain_changes：自上次以来的变化（总控补课用），按 maxChars 装，带 nextCursor。不给 since 时是最近 24 小时的。 */
export function brainChanges(db: DatabaseSync, caller: BrainCaller, input: BrainChangesInput, o: { now: number; en: boolean }): BrainChangesOutput {
  const since = input.afterSeq === undefined && input.since === undefined ? o.now - BRAIN_CHANGES_DEFAULT_MS : input.since;
  const { rows, more, top, head } = brainChangeRows(db, caller, { ...input, since }, o);
  const budget = Math.min(Math.max(input.maxChars ?? BRAIN_SEARCH_DEFAULT_CHARS, 500), BRAIN_SEARCH_MAX_CHARS);
  const changes: BrainChange[] = [];
  let used = 0;
  let last: number | null = null;
  for (const r of rows) {
    const size = JSON.stringify(r.change).length;
    // 第一条总要给：不然一条就超过 maxChars 时游标永远停在原地。
    if (changes.length > 0 && used + size > budget) break;
    used += size;
    changes.push(r.change);
    last = r.row.seq;
  }
  const left = rows.length - changes.length;
  const full = left > 0;
  // 都装下了、后面也没有：游标指到查的那一刻账本的末尾（看不到的变化不用再翻一遍）。
  const nextCursor = brainCursor(full || more ? (last ?? input.afterSeq ?? 0) : Math.max(top, input.afterSeq ?? 0));
  const omitted =
    full || more
      ? {
          count: left,
          why: o.en
            ? `${full ? `maxChars (${budget}) is full` : `more than ${FETCH_LIMIT} changes`}; call again with since: "${nextCursor}"`
            : `${full ? `已经装满 maxChars（${budget}）` : `变化超过 ${FETCH_LIMIT} 条`}；用 since: "${nextCursor}" 接着看`,
        }
      : null;
  return { changes, nextCursor, ...head, omitted, freshness: newestStored(db) };
}

function scopeInfo(dir: BrainDirectory, scope: string): BrainResultScope {
  const row = dir.get(scope);
  const products = realProducts(row?.productIds ?? []).map((p) => dir.get(p)?.label ?? p);
  return { id: scope, label: row?.label ?? null, products };
}

function toResult(db: DatabaseSync, dir: BrainDirectory, vis: BrainVisibility, r: EntryRow, o: { now: number; en: boolean }): BrainSearchResult {
  const long = r.text.length > BRAIN_RESULT_TEXT_MAX;
  const out: BrainSearchResult = {
    id: Number(r.id),
    text: long ? `${r.text.slice(0, BRAIN_RESULT_TEXT_MAX)}…` : r.text,
    ...(long && { truncated: true as const }),
    kind: r.kind,
    speaker: r.speaker,
    scope: scopeInfo(dir, r.scope),
    saidAt: iso(Number(r.said_at)),
    age: brainAge(Number(r.said_at), o.now, o.en),
    source: { session: r.source_session, ticket: r.source_ticket },
    status: r.status,
  };
  if (r.superseded_by !== null) {
    const by = db.prepare(`SELECT id, scope, kind, text, said_at FROM entries WHERE id = ?`).get(r.superseded_by) as Pick<EntryRow, "id" | "scope" | "kind" | "text" | "said_at"> | undefined;
    // 取代它的那条调用者看不到时只给 id。
    out.supersededBy = by && brainVisible(vis, by)
      ? { id: Number(by.id), text: by.text.length > 300 ? `${by.text.slice(0, 300)}…` : by.text, saidAt: iso(Number(by.said_at)) }
      : { id: Number(r.superseded_by) };
  }
  return out;
}

export interface BrainWhyEntry {
  id: number;
  text: string;
  kind: BrainKind;
  speaker: BrainEntry["speaker"];
  scope: BrainResultScope;
  saidAt: string;
  storedAt: string;
  status: BrainStatus;
  /** 作废、撤回的原因（model | statecore_revision | user | undo …）。 */
  reason: string | null;
  changedAt: string;
  origin: BrainEntry["origin"];
  source: { session: string | null; ticket: string | null; epic: number | null };
}

export interface BrainWhyOutput {
  entry: BrainWhyEntry;
  /** 它取代了的（由近到远）。 */
  replaced: BrainWhyEntry[];
  /** 取代它的（由近到远，最后一条是现在的说法）。 */
  replacedBy: BrainWhyEntry[];
  /** 链上调用者看不到的条数（只给个数）。 */
  hidden: number;
}

/** 一条的整条作废链（往前、往后，跨范围）。调用者看不到这条时为 null（和没有这条一样，不泄露存在与否）。 */
export function brainWhy(db: DatabaseSync, caller: BrainCaller, id: number): BrainWhyOutput | null {
  const dir = BrainDirectory.read(db);
  const vis = brainVisibility(dir, caller);
  const get = (n: number) => db.prepare(`SELECT * FROM entries WHERE id = ?`).get(n) as EntryRow | undefined;
  const start = get(id);
  if (!start || !brainVisible(vis, start)) return null;
  const view = (r: EntryRow): BrainWhyEntry => ({
    id: Number(r.id), text: r.text, kind: r.kind, speaker: r.speaker, scope: scopeInfo(dir, r.scope),
    saidAt: iso(Number(r.said_at)), storedAt: iso(Number(r.stored_at)), status: r.status, reason: r.supersede_reason, changedAt: iso(Number(r.changed_at)),
    origin: r.origin, source: { session: r.source_session, ticket: r.source_ticket, epic: r.source_epic === null ? null : Number(r.source_epic) },
  });
  let hidden = 0;
  const seen = new Set<number>([Number(start.id)]);
  const replacedBy: BrainWhyEntry[] = [];
  for (let cur = start; cur.superseded_by !== null && replacedBy.length + hidden < CHAIN_MAX; ) {
    const next = get(Number(cur.superseded_by));
    if (!next || seen.has(Number(next.id))) break;
    seen.add(Number(next.id));
    if (brainVisible(vis, next)) replacedBy.push(view(next));
    else hidden++;
    cur = next;
  }
  const replaced: BrainWhyEntry[] = [];
  let frontier = [Number(start.id)];
  while (frontier.length > 0 && replaced.length + hidden < CHAIN_MAX) {
    const older = frontier.flatMap((n) => db.prepare(`SELECT * FROM entries WHERE superseded_by = ? ORDER BY said_at DESC, id DESC`).all(n) as unknown as EntryRow[]);
    frontier = [];
    for (const r of older) {
      if (seen.has(Number(r.id))) continue;
      seen.add(Number(r.id));
      frontier.push(Number(r.id));
      if (brainVisible(vis, r)) replaced.push(view(r));
      else hidden++;
    }
  }
  return { entry: view(start), replaced, replacedBy, hidden };
}

/** since：ISO 时间，或者 30m / 24h / 7d。认不出为 null。 */
export function parseBrainSince(s: string, now: number): number | null {
  const m = /^\s*(\d{1,6})\s*([mhd])\s*$/i.exec(s);
  if (m) return now - Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase() as "m" | "h" | "d"];
  if (!/^\d{4}-\d{2}-\d{2}/.test(s.trim())) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
