import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../test-utils";
import { BRAIN_MIGRATIONS, openBrainDb, type BrainDb } from "./brain-db";
import { closeBrainReaders, readBrain } from "./brain-reader";
import { brainAge, brainIndexText, brainMatchExpr, brainSearch, brainTerms, brainWhy, parseBrainSince, type BrainCaller, type BrainSearchInput } from "./brain-search";
import { BrainService, type BrainServiceDeps } from "./brain-service";
import { BrainStore, type BrainKind, type BrainScopeRow } from "./brain-store";

const TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const MIN = 60_000;

const A1: BrainCaller = { ticketKey: "A-1" };
const LEAD7: BrainCaller = { featureId: 7 };
const SHIPHERD: BrainCaller = { shipherd: true };

const row = (scope: string, kind: BrainScopeRow["kind"], label: string | null, productIds: string[] = [], epicId: number | null = null): BrainScopeRow => ({ scope, kind, label, productIds, epicId, ticketStatus: kind === "ticket" ? "active" : null });

/**
 * 两个产品、两个同名 epic（Auth）：
 * - Web（product:1）：epic:7 Auth → A-1、A-2；A-1 还用了一个没归进产品的仓库 repo:o/lib（这个仓库那一层也算 A-1 的「产品」），
 *   A-2 有一个还没读到身份的仓库（repo:?）。
 * - Mobile（product:2）：epic:8 Pay → B-1；epic:9 也叫 Auth → C-1（也挂着 repo:?：不能靠它和 A-2 连起来）。
 */
function ledger(db: BrainDb = openBrainDb(":memory:")) {
  let t = NOW - 60 * MIN;
  const store = new BrainStore(db, () => t);
  for (const r of [
    row("global", "global", null),
    row("product:1", "product", "Web"),
    row("product:2", "product", "Mobile"),
    row("repo:o/lib", "repo", "o/lib"),
    row("epic:7", "epic", "Auth", ["product:1", "repo:o/lib", "repo:?"], 7),
    row("epic:8", "epic", "Pay", ["product:2"], 8),
    row("epic:9", "epic", "Auth", ["product:2", "repo:?"], 9),
    row("ticket:A-1", "ticket", "A-1 login", ["product:1", "repo:o/lib"], 7),
    row("ticket:A-2", "ticket", "A-2 session", ["product:1", "repo:?"], 7),
    row("ticket:B-1", "ticket", "B-1 checkout", ["product:2"], 8),
    row("ticket:C-1", "ticket", "C-1 sso", ["product:2", "repo:?"], 9),
  ]) store.upsertScope(r);
  const ids: Record<string, number> = {};
  const add = (name: string, scope: string, kind: BrainKind, text: string, saidAt = t) => {
    t += MIN;
    ids[name] = store.record({ scope, kind, text, speaker: "agent", sourceSession: `s-${name}`, sourceTicket: scope.startsWith("ticket:") ? scope.slice(7) : null, origin: "brain", originRef: name, saidAt }).entry.id;
    return ids[name];
  };
  add("pnpm", "global", "convention", "用 pnpm，不用 npm");
  add("token", "ticket:A-1", "note", "登录接口先返回 token，进度一半");
  add("cookie", "ticket:A-2", "decision", "登录接口改成返回 session cookie");
  add("a2note", "ticket:A-2", "note", "A-2 自己的进度：登录接口写了一半");
  add("lib", "ticket:A-1", "constraint", "o/lib 的 parse 不能改签名");
  add("oauth", "epic:7", "decision", "Auth 用 OAuth 登录");
  add("safari", "product:1", "constraint", "Web 必须支持 Safari 15");
  add("ios", "product:2", "constraint", "Mobile 最低 iOS 16，登录接口走 PKCE");
  add("stripe", "ticket:B-1", "decision", "支付走 Stripe");
  add("sso", "ticket:C-1", "decision", "SSO 登录接口用 SAML");
  add("libLayer", "repo:o/lib", "convention", "o/lib 发版前跑 bench");
  return { db, store, ids, tick: (ms: number) => (t += ms) };
}

const search = (db: BrainDb, caller: BrainCaller, input: BrainSearchInput = {}) => brainSearch(db, caller, input, { now: NOW, en: false });
const texts = (db: BrainDb, caller: BrainCaller, input: BrainSearchInput = {}) => search(db, caller, input).results.map((r) => r.text).sort();
const idsOf = (db: BrainDb, caller: BrainCaller, input: BrainSearchInput = {}) => search(db, caller, input).results.map((r) => r.id).sort((a, b) => a - b);

describe("brain terms", () => {
  it("cuts Chinese into neighbouring pairs and everything else into words, after NFKC and lower-casing", () => {
    expect(brainTerms("登录接口 brain_search ＡＰＩ v2")).toEqual(["登录", "录接", "接口", "brain", "search", "api", "v2"]);
    expect(brainTerms("改 X")).toEqual(["改", "x"]);
    expect(brainMatchExpr("cook 登录 a\"b")).toBe('"cook"* OR "登录" OR "a" OR "b"');
    expect(brainMatchExpr("  ，。 ")).toBeNull();
    // 索引里中文还多存每个单字，查一个字也查得到；查询只用两字词，不多拿单字去配。
    expect(brainIndexText("加锁 x")).toBe("加锁 加 锁 x");
    expect(brainTerms("加锁")).toEqual(["加锁"]);
  });
});

describe("brainSearch", () => {
  it("shows a ticket session its ticket, its epic, its products, global, and only the decisions of its sibling tickets", () => {
    const { db, ids } = ledger();
    expect(idsOf(db, A1)).toEqual([ids.pnpm, ids.token, ids.cookie, ids.lib, ids.oauth, ids.safari, ids.libLayer].sort((a, b) => a - b));
    // 同 epic 的 A-2：决定看得到，它自己的进度笔记看不到；另一个产品、另一个同名 epic 都看不到。
    expect(texts(db, A1, { query: "登录接口" })).toEqual(["登录接口先返回 token，进度一半", "登录接口改成返回 session cookie", "Auth 用 OAuth 登录"].sort());
  });

  it("finds one Chinese character wherever it sits, and a word at the end of a long sentence", () => {
    const { db, store } = ledger();
    store.record({ scope: "global", kind: "decision", text: "数据库加锁机制改成行锁", speaker: "agent", origin: "brain", originRef: "lock", saidAt: NOW });
    for (const q of ["锁", "数", "制", "行"]) expect(texts(db, SHIPHERD, { query: q }), q).toEqual(["数据库加锁机制改成行锁"]);
    const filler = "春夏秋冬东南西北上下左右前后里外天地日月山川河海风雨雷电金木水火土石竹";
    expect(texts(db, SHIPHERD, { query: `${filler} 行锁` })).toEqual(["数据库加锁机制改成行锁"]);
  });

  it("shows an epic coordinator its epic and every kind in its tickets, but not another epic", () => {
    const { db, ids } = ledger();
    expect(idsOf(db, LEAD7)).toEqual([ids.pnpm, ids.token, ids.cookie, ids.a2note, ids.lib, ids.oauth, ids.safari, ids.libLayer].sort((a, b) => a - b));
    expect(search(db, LEAD7).scopesSearched).toEqual(expect.arrayContaining(["epic:7", "ticket:A-1", "ticket:A-2", "product:1", "global"]));
  });

  it("shows the Shipherd coordinator everything, also scopes no longer in the directory", () => {
    const { db, store, ids } = ledger();
    store.record({ scope: "ticket:GONE-1", kind: "decision", text: "旧 ticket 的决定", speaker: "user", origin: "brain", originRef: "gone", saidAt: NOW });
    const r = search(db, SHIPHERD);
    expect(r.scopesSearched).toBe("all");
    expect(r.results.map((x) => x.id)).toEqual(expect.arrayContaining(Object.values(ids)));
    expect(r.results.map((x) => x.text)).toContain("旧 ticket 的决定");
  });

  it("finds by every scope form, expands products and epics to their tickets, and says why a scope was not searched", () => {
    const { db, ids } = ledger();
    const sorted = (...n: number[]) => n.sort((a, b) => a - b);
    // 按名字、按 id：同一组（产品这一层 + 它的 epic 和 ticket；A-2 的进度不给 ticket session）。
    for (const ref of ["product:Web", "PRODUCT:web", "product:1"]) {
      expect(idsOf(db, A1, { scopes: [ref] }), ref).toEqual(sorted(ids.safari, ids.token, ids.cookie, ids.lib, ids.oauth));
    }
    expect(idsOf(db, A1, { scopes: ["ticket"] })).toEqual(sorted(ids.token, ids.lib));
    expect(idsOf(db, A1, { scopes: ["ticket:a-2"] })).toEqual([ids.cookie]);
    expect(idsOf(db, A1, { scopes: ["epic"] })).toEqual(sorted(ids.oauth, ids.token, ids.cookie, ids.lib));
    expect(idsOf(db, A1, { scopes: ["epic:7"] })).toEqual(idsOf(db, A1, { scopes: ["epic"] }));
    expect(idsOf(db, A1, { scopes: ["global", "all"] })).toEqual(idsOf(db, A1));
    // A-1 有两个「产品」（Web 和没归进产品的 o/lib）：不猜，要点名。
    expect(search(db, A1, { scopes: ["product"] }).notSearched).toEqual([{ scope: "product", why: "several", choices: ["product:1", "repo:o/lib"] }]);
    // 仓库这一层展开到用了它的 epic 和 ticket（A-2 没用 o/lib，不算进来）。
    expect(idsOf(db, A1, { scopes: ["repo:o/lib"] })).toEqual(sorted(ids.libLayer, ids.token, ids.lib, ids.oauth));

    const r = search(db, A1, { scopes: ["global", "epic:Auth", "product:Mobile", "ticket:B-1", "ticket:NOPE-9", "repo:?", "bogus", "ticket:A-1"] });
    expect(r.results.map((x) => x.id).sort((a, b) => a - b)).toEqual(sorted(ids.pnpm, ids.token, ids.lib));
    expect(r.scopesSearched).toEqual(["global", "ticket:A-1"]);
    expect(r.notSearched).toEqual([
      { scope: "epic:Auth", why: "ambiguous", choices: ["epic:7", "epic:9"] },
      { scope: "product:Mobile", why: "not_visible" },
      { scope: "ticket:B-1", why: "not_visible" },
      { scope: "ticket:NOPE-9", why: "unknown" },
      { scope: "repo:?", why: "unknown" },
      { scope: "bogus", why: "unknown" },
    ]);

    // 全局总控按名字点产品：产品这一层、它的 epic 和 ticket，repo:? 不会把 A-2 和 C-1 连起来。
    expect(idsOf(db, SHIPHERD, { scopes: ["product:Mobile"] })).toEqual(sorted(ids.ios, ids.stripe, ids.sso));
    expect(idsOf(db, SHIPHERD, { scopes: ["repo:o/lib"] })).toEqual(sorted(ids.libLayer, ids.token, ids.lib, ids.oauth));
    expect(search(db, SHIPHERD, { scopes: ["product"] }).notSearched).toEqual([{ scope: "product", why: "needs_name" }]);
  });

  it("ranks by how many words match, then newest first, and matches English words by prefix", () => {
    const { db, ids } = ledger();
    const r = search(db, SHIPHERD, { query: "登录接口 cook" });
    expect(r.results[0].id).toBe(ids.cookie);
    expect(search(db, SHIPHERD, { query: "Safa" }).results.map((x) => x.id)).toEqual([ids.safari]);
    // 没有关键词：按说出口的时间倒序。
    expect(search(db, A1).results.map((x) => x.id)).toEqual([ids.libLayer, ids.safari, ids.oauth, ids.lib, ids.cookie, ids.token, ids.pnpm]);

    // 两个词都出现在一半以上的条目里时，bm25 的分数只有 1e-6 这个量级：命中两个词的旧条目仍要排在只命中一个词的新条目前面。
    const many = ledger();
    for (let i = 0; i < 110; i++) many.store.record({ scope: "global", kind: "note", text: `session token rotation ${i}`, speaker: "agent", sourceSession: "s", sourceTicket: null, origin: "brain", originRef: `both-${i}`, saidAt: NOW - 1000 * MIN + i });
    for (let i = 0; i < 95; i++) many.store.record({ scope: "global", kind: "note", text: `session cleanup ${i}`, speaker: "agent", sourceSession: "s", sourceTicket: null, origin: "brain", originRef: `one-${i}`, saidAt: NOW - i });
    expect(search(many.db, SHIPHERD, { query: "session token" }).results[0].text).toContain("token");
  });

  it("filters by kind and time, and a kind the caller may not see in a scope stays hidden", () => {
    const { db, ids } = ledger();
    expect(idsOf(db, A1, { kinds: ["note"] })).toEqual([ids.token]);
    expect(idsOf(db, A1, { kinds: ["note"], scopes: ["ticket:A-2"] })).toEqual([]);
    expect(idsOf(db, SHIPHERD, { kinds: ["decision"], since: NOW - 55 * MIN })).toEqual([ids.oauth, ids.stripe, ids.sso]);
  });

  it("returns superseded and retracted entries only when asked, with what replaced them when the caller can see it", () => {
    const { db, store, ids, tick } = ledger();
    tick(MIN);
    const newer = store.record({ scope: "ticket:A-2", kind: "decision", text: "登录接口还是返回 token", speaker: "user", origin: "brain", originRef: "newer", saidAt: NOW - MIN }).entry.id;
    store.supersede(ids.cookie, newer, "model");
    store.retract(ids.pnpm, "user");
    expect(idsOf(db, A1)).not.toContain(ids.cookie);
    expect(idsOf(db, A1)).not.toContain(ids.pnpm);
    const old = search(db, A1, { include: ["superseded"], query: "cookie" }).results;
    expect(old).toMatchObject([{ id: ids.cookie, status: "superseded", supersededBy: { id: newer, text: "登录接口还是返回 token" } }]);
    expect(search(db, A1, { include: ["retracted"], query: "pnpm" }).results).toMatchObject([{ id: ids.pnpm, status: "retracted" }]);

    // 取代它的那条在调用者看不到的地方：只给 id，不给原文。
    const hidden = store.record({ scope: "ticket:B-1", kind: "decision", text: "B-1 的秘密说法", speaker: "user", origin: "brain", originRef: "hid", saidAt: NOW }).entry.id;
    store.supersede(ids.oauth, hidden, "model");
    expect(search(db, A1, { include: ["superseded"], query: "OAuth" }).results).toMatchObject([{ id: ids.oauth, supersededBy: { id: hidden } }]);
    expect(search(db, A1, { include: ["superseded"], query: "OAuth" }).results[0].supersededBy).toEqual({ id: hidden });
  });

  it("fits maxChars, says how many did not fit, cuts a long entry, and never finds a secret", () => {
    const { db, store, tick } = ledger();
    for (let i = 0; i < 30; i++) {
      tick(MIN);
      store.record({ scope: "global", kind: "note", text: `批量笔记 ${i} ${"x".repeat(100)}`, speaker: "agent", origin: "brain", originRef: `bulk-${i}`, saidAt: NOW - 30 * MIN + i * MIN });
    }
    const r = search(db, SHIPHERD, { query: "批量笔记", maxChars: 1000 });
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.results.length).toBeLessThan(30);
    expect(JSON.stringify(r.results).length).toBeLessThanOrEqual(1000);
    expect(r.omitted).toEqual({ count: 30 - r.results.length, why: "已经装满 maxChars（1000）" });
    expect(r.freshness.newestStoredAt).toBe(new Date(NOW - 60 * MIN + 41 * MIN).toISOString());

    store.record({ scope: "global", kind: "note", text: `长 ${"y".repeat(3000)} ${TOKEN}`, speaker: "agent", origin: "brain", originRef: "long", saidAt: NOW });
    const long = search(db, SHIPHERD, { query: "长", maxChars: 32000 }).results[0];
    expect(long).toMatchObject({ truncated: true });
    expect(long.text.length).toBe(1501);
    expect(search(db, SHIPHERD, { query: TOKEN.slice(4, 20) }).results).toEqual([]);
    expect(JSON.stringify(search(db, SHIPHERD, { maxChars: 32000 }))).not.toContain(TOKEN);
  });

  it("labels each result with its scope and products, and how long ago it was said", () => {
    const { db, ids } = ledger();
    const r = search(db, A1, { query: "parse" }).results;
    expect(r).toMatchObject([{ id: ids.lib, scope: { id: "ticket:A-1", label: "A-1 login", products: ["Web", "o/lib"] }, source: { session: "s-lib", ticket: "A-1" }, kind: "constraint" }]);
    expect(r[0].age).toBe("56 分钟前");
    expect(brainAge(NOW - 3 * 86_400_000, NOW, true)).toBe("3d ago");
    expect(brainAge(NOW - 5 * MIN, NOW, true)).toBe("5 min ago");
  });
});

describe("brainWhy", () => {
  it("walks the chain both ways, counts what the caller cannot see, and does not admit an entry exists outside what it can see", () => {
    const { db, store, ids } = ledger();
    const v2 = store.record({ scope: "ticket:A-1", kind: "note", text: "登录接口返回 token v2", speaker: "agent", origin: "brain", originRef: "v2", saidAt: NOW }).entry.id;
    const v3 = store.record({ scope: "ticket:B-1", kind: "note", text: "挪到 B-1", speaker: "agent", origin: "brain", originRef: "v3", saidAt: NOW }).entry.id;
    store.supersede(ids.token, v2, "model");
    store.supersede(v2, v3, "statecore_revision");
    const w = brainWhy(db, A1, v2)!;
    expect(w.entry).toMatchObject({ id: v2, status: "superseded", reason: "statecore_revision", source: { session: null, ticket: null, epic: null } });
    expect(w.replaced.map((e) => e.id)).toEqual([ids.token]);
    expect(w.replacedBy).toEqual([]);
    expect(w.hidden).toBe(1);
    expect(brainWhy(db, SHIPHERD, ids.token)!.replacedBy.map((e) => e.id)).toEqual([v2, v3]);
    expect(brainWhy(db, A1, v3)).toBeNull();
    expect(brainWhy(db, A1, ids.a2note)).toBeNull();
    expect(brainWhy(db, A1, 999_999)).toBeNull();
  });
});

describe("parseBrainSince", () => {
  it("reads 30m / 24h / 7d and ISO times, and nothing else", () => {
    expect(parseBrainSince("30m", NOW)).toBe(NOW - 30 * MIN);
    expect(parseBrainSince(" 7D ", NOW)).toBe(NOW - 7 * 86_400_000);
    expect(parseBrainSince("2026-11-01", NOW)).toBe(Date.parse("2026-11-01"));
    expect(parseBrainSince("yesterday", NOW)).toBeNull();
    expect(parseBrainSince("12", NOW)).toBeNull();
    expect(parseBrainSince("2026-13-45T99", NOW)).toBeNull();
  });
});

describe("the full-text index", () => {
  it("fills in entries recorded before it existed, and rebuilds when the word rules change", () => {
    const db = openBrainDb(":memory:");
    const store = new BrainStore(db, () => 1);
    store.upsertScope(row("global", "global", null));
    store.record({ scope: "global", kind: "note", text: "早期的决定", speaker: "agent", origin: "brain", originRef: "a", saidAt: 1 });
    store.record({ scope: "global", kind: "note", text: "第二条笔记", speaker: "agent", origin: "brain", originRef: "b", saidAt: 2 });
    // 第 2 步之前的库：条目在，索引是空的（或只有一部分）。
    db.exec(`DELETE FROM entries_fts WHERE rowid = 1`);
    expect(search(db, SHIPHERD, { query: "早期" }).results).toEqual([]);
    new BrainStore(db, () => 1);
    expect(search(db, SHIPHERD, { query: "早期" }).results.map((r) => r.text)).toEqual(["早期的决定"]);

    db.exec(`UPDATE entries_fts SET terms = 'stale' WHERE rowid = 2`);
    new BrainStore(db, () => 1);
    expect(search(db, SHIPHERD, { query: "笔记" }).results).toEqual([]);
    db.exec(`UPDATE meta SET value = 'old' WHERE key = 'fts_version'`);
    new BrainStore(db, () => 1);
    expect(search(db, SHIPHERD, { query: "笔记" }).results.map((r) => r.text)).toEqual(["第二条笔记"]);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM entries_fts`).get() as { n: number }).n).toBe(2);
  });
});

describe("BrainService.remember", () => {
  function service() {
    const l = ledger();
    let now = NOW;
    const heads = new Map([
      ["s-a1", { id: "s-a1", ticketKey: "A-1", featureId: null }],
      ["s-lead", { id: "s-lead", ticketKey: null, featureId: 7 }],
      ["s-boss", { id: "s-boss", ticketKey: null, featureId: null }],
    ]);
    const deps = {
      store: l.store, head: (id: string) => heads.get(id) ?? null, ticketFeature: (k: string) => (k === "A-1" ? 7 : null), now: () => now, log: () => undefined,
    } as unknown as BrainServiceDeps;
    return { ...l, brain: new BrainService(deps), later: () => (now += MIN) };
  }

  it("lets a ticket session write its ticket, epic and product, but not global or another product", () => {
    const { brain, store } = service();
    for (const scope of ["ticket", "epic", "product:Web", "ticket:A-1"]) {
      const r = brain.remember(A1, { text: `约定 ${scope}`, scope, kind: "convention" }, "s-a1");
      expect(r, scope).toMatchObject({ ok: true, duplicate: false });
    }
    expect(brain.remember(A1, { text: "x", scope: "global" }, "s-a1")).toEqual({ ok: false, why: "not_writable" });
    expect(brain.remember(A1, { text: "x", scope: "product:Mobile" }, "s-a1")).toEqual({ ok: false, why: "not_writable" });
    expect(brain.remember(A1, { text: "x", scope: "ticket:A-2" }, "s-a1")).toEqual({ ok: false, why: "not_writable" });
    expect(brain.remember(A1, { text: "x", scope: "epic:Auth" }, "s-a1")).toEqual({ ok: false, why: "ambiguous", choices: ["epic:7", "epic:9"] });
    // A-1 有一个真正的产品和一个没归进产品的仓库：「product」要点名。
    expect(brain.remember(A1, { text: "x", scope: "product" }, "s-a1")).toEqual({ ok: false, why: "several", choices: ["product:1", "repo:o/lib"] });
    const e = store.active("ticket:A-1").find((x) => x.text === "约定 ticket")!;
    expect(e).toMatchObject({ kind: "convention", speaker: "agent", origin: "brain", sourceSession: "s-a1", sourceTicket: "A-1" });
  });

  it("lets an epic coordinator write global and its tickets, and the Shipherd coordinator any named scope", () => {
    const { brain } = service();
    expect(brain.remember(LEAD7, { text: "全局约定", scope: "global" }, "s-lead")).toMatchObject({ ok: true, scope: "global" });
    expect(brain.remember(LEAD7, { text: "给 A-2", scope: "ticket:A-2" }, "s-lead")).toMatchObject({ ok: true, scope: "ticket:A-2", label: "A-2 session" });
    expect(brain.remember(LEAD7, { text: "x", scope: "ticket:B-1" }, "s-lead")).toEqual({ ok: false, why: "not_writable" });
    expect(brain.remember(SHIPHERD, { text: "Mobile 的约定", scope: "product:Mobile" }, "s-boss")).toMatchObject({ ok: true, scope: "product:2", label: "Mobile" });
    expect(brain.remember(SHIPHERD, { text: "x", scope: "ticket" }, "s-boss")).toEqual({ ok: false, why: "needs_name" });
    expect(brain.remember(SHIPHERD, { text: "x", scope: "ticket:NOPE-1" }, "s-boss")).toEqual({ ok: false, why: "unknown" });
  });

  it("returns the entry already there for the same words (even short, or with a secret), and records again after it was retracted", () => {
    const { brain, store, later } = service();
    const first = brain.remember(A1, { text: "ok", scope: "ticket" }, "s-a1");
    expect(brain.remember(A1, { text: "  ok ", scope: "ticket" }, "s-a1")).toEqual({ ...first, duplicate: true });
    const secret = brain.remember(A1, { text: `key ${TOKEN}`, scope: "ticket" }, "s-a1");
    expect(brain.remember(A1, { text: `key ${TOKEN}`, scope: "ticket" }, "s-a1")).toEqual({ ...secret, duplicate: true });
    expect(store.active("ticket:A-1").map((e) => e.text).join("\n")).not.toContain(TOKEN);
    // 只差末尾的编号是两件事，不是重复（#12 不是 StateCore 的变体后缀）。
    const i12 = brain.remember(A1, { text: "发版卡在 issue #12", scope: "ticket" }, "s-a1");
    const i13 = brain.remember(A1, { text: "发版卡在 issue #13", scope: "ticket" }, "s-a1");
    expect(i13).toMatchObject({ ok: true, duplicate: false });
    expect(i13.ok && i12.ok && i13.id).not.toBe(i12.ok && i12.id);
    expect(store.active("ticket:A-1").map((e) => e.text)).toEqual(expect.arrayContaining(["发版卡在 issue #12", "发版卡在 issue #13"]));
    // 同一句话写到别的层不算重复。
    expect(brain.remember(A1, { text: "ok", scope: "epic" }, "s-a1")).toMatchObject({ ok: true, duplicate: false });

    if (!first.ok) throw new Error("first remember failed");
    store.retract(first.id, "user");
    later();
    const again = brain.remember(A1, { text: "ok", scope: "ticket" }, "s-a1");
    expect(again).toMatchObject({ ok: true, duplicate: false });
    expect(again.ok && again.id).not.toBe(first.id);
    expect(store.active("ticket:A-1").filter((e) => e.text === "ok")).toHaveLength(1);
  });

  it("refuses bad input and is unavailable without a ledger", () => {
    const { brain } = service();
    expect(brain.remember(A1, { text: "   ", scope: "ticket" }, "s-a1")).toEqual({ ok: false, why: "bad_text" });
    expect(brain.remember(A1, { text: "x".repeat(501), scope: "ticket" }, "s-a1")).toEqual({ ok: false, why: "bad_text" });
    expect(brain.remember(A1, { text: "x", scope: "ticket", kind: "status" }, "s-a1")).toEqual({ ok: false, why: "bad_kind" });
    const none = new BrainService({ store: null, now: () => NOW, log: () => undefined } as unknown as BrainServiceDeps);
    expect(none.remember(A1, { text: "x", scope: "ticket" }, "s-a1")).toEqual({ ok: false, why: "unavailable" });
  });

  it("is found by brain_search right away", () => {
    const { brain, db } = service();
    brain.remember(A1, { text: "接口统一用 snake_case", scope: "epic", kind: "convention" }, "s-a1");
    expect(texts(db, LEAD7, { query: "snake" })).toEqual(["接口统一用 snake_case"]);
  });
});

describe("readBrain (the MCP process's read-only connection)", () => {
  afterEach(() => closeBrainReaders());

  it("reads what main committed while main holds a write open, and never creates or migrates the file", () => {
    const dir = tempDir("brain-read-");
    const file = join(dir, "brain.db");
    expect(readBrain(file, () => 1)).toEqual({ ok: false, why: "missing" });
    expect(existsSync(file)).toBe(false);

    const main = openBrainDb(file);
    const { store } = ledger(main);
    const q = (db: BrainDb) => brainSearch(db, A1, { query: "登录接口" }, { now: NOW, en: false }).results.length;
    expect(readBrain(file, q)).toEqual({ ok: true, value: 3 });

    main.exec("BEGIN IMMEDIATE");
    store.record({ scope: "ticket:A-1", kind: "note", text: "登录接口还没提交", speaker: "agent", origin: "brain", originRef: "uncommitted", saidAt: NOW });
    expect(readBrain(file, q)).toEqual({ ok: true, value: 3 });
    main.exec("COMMIT");
    expect(readBrain(file, q)).toEqual({ ok: true, value: 4 });

    // 别的版本的库（主进程升级了、或装回了旧版本）：软失败，不当成空结果。
    main.exec("PRAGMA user_version = 99");
    expect(readBrain(file, q)).toEqual({ ok: false, why: "version" });
    main.exec(`PRAGMA user_version = ${BRAIN_MIGRATIONS.length}`);
    expect(readBrain(file, q)).toEqual({ ok: true, value: 4 });
    // 只读连接写不了。
    expect(readBrain(file, (db) => db.exec("DELETE FROM entries"))).toMatchObject({ ok: false, why: "error" });
    expect(readBrain(file, q)).toEqual({ ok: true, value: 4 });
    main.close();
  });
});
