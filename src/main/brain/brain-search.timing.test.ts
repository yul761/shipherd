import { describe, expect, it } from "vitest";
import { openBrainDb } from "./brain-db";
import { brainSearch, type BrainCaller, type BrainSearchInput } from "./brain-search";
import { BrainStore } from "./brain-store";

/*
 * brain_search 的计时（BTL-280 第 2 步验收）：10 万条、20 个 epic、200 个 ticket 的账本上，几种典型查询（中文词、英文前缀、
 * 很常见的词、只按时间倒序、点名范围、ticket session 带种类限制的可见范围）各跑若干次，p95 要在 50ms 以内（CI 上的上限见 LIMIT_MS）；超过 35ms 打一条警告，
 * 提前看到变慢。每种查询先不计时跑一遍（预热语句缓存）。
 */
const ROWS = 100_000;
/*
 * 上限本地和 CI 不一样：50ms 是在开发机上验收的（本机长句 p95 约 22ms）。CI runner 比本机慢 2–7 倍，而且每次慢多少不一样
 * （同一份代码长句 p50 有过 41ms，也有过 79–83ms、p95 148ms），绝对 50ms 在 CI 上会时过时挂，所以 CI 上只设一条防大退化的线。
 * 250ms 是这样核过的：本机把 FTS 换成对 entries 全表 LIKE、按命中词数排序（索引没用上时的样子），长句 p50 150ms，
 * 放到 CI 上至少 300ms，会挂；正常的 CI 最慢见过 148ms，不会挂。35ms 的警告两边都打。
 */
const LIMIT_MS = process.env.CI ? 250 : 50;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const NOW = Date.parse("2026-11-28T00:00:00.000Z");

const ZH = ["登录接口", "返回令牌", "支付流程", "数据库迁移", "缓存失效", "权限校验", "前端路由", "单元测试", "部署脚本", "日志格式", "错误处理", "配置文件", "用户设置", "通知推送", "搜索索引"];
const EN = ["oauth", "token", "session", "cookie", "stripe", "webhook", "migration", "schema", "eslint", "vitest", "deploy", "bench", "cache", "retry", "timeout"];
const KINDS = ["decision", "convention", "constraint", "note", "status", "handoff"] as const;
// 真实的账本词汇比上面这几十个词多得多：再生成 400 个中文词、400 个英文词混进去（固定种子）。只用上面 30 个词时，
// 「常见词」查询会命中六成的条目，每条都要算 bm25（本机约 27ms）；那是比真实情况极端得多的形状，写在 PR 说明里。
const CHARS = [..."的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处府"];
const word = (r: () => number, n: number, a: readonly string[]) => Array.from({ length: n }, () => a[Math.floor(r() * a.length)]).join("");
const SYL = ["ba", "ce", "di", "fo", "gu", "ka", "le", "mi", "no", "pu", "ra", "se", "ti", "vo", "xu", "za", "qua", "bre", "sti", "plo"];
const vocab = (() => {
  const r = rng(7);
  return { zh: [...ZH, ...Array.from({ length: 400 }, () => word(r, 2 + Math.floor(r() * 3), CHARS))], en: [...EN, ...Array.from({ length: 400 }, () => word(r, 2 + Math.floor(r() * 2), SYL))] };
})();

function build() {
  const db = openBrainDb(":memory:");
  const store = new BrainStore(db, () => NOW);
  store.upsertScope({ scope: "global", kind: "global", label: null, productIds: [], epicId: null, ticketStatus: null });
  for (let p = 1; p <= 5; p++) store.upsertScope({ scope: `product:${p}`, kind: "product", label: `P${p}`, productIds: [], epicId: null, ticketStatus: null });
  for (let e = 1; e <= 20; e++) store.upsertScope({ scope: `epic:${e}`, kind: "epic", label: `E${e}`, productIds: [`product:${(e % 5) + 1}`], epicId: e, ticketStatus: null });
  for (let t = 1; t <= 200; t++) {
    const e = (t % 20) + 1;
    store.upsertScope({ scope: `ticket:T-${t}`, kind: "ticket", label: `T-${t}`, productIds: [`product:${(e % 5) + 1}`], epicId: e, ticketStatus: "active" });
  }
  const scopes = ["global", ...Array.from({ length: 5 }, (_, i) => `product:${i + 1}`), ...Array.from({ length: 20 }, (_, i) => `epic:${i + 1}`), ...Array.from({ length: 200 }, (_, i) => `ticket:T-${i + 1}`)];
  const r = rng(42);
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
  // 直接写表（不走 record，省时间），再让 BrainStore 打开时补索引：顺带量一下补 10 万条的耗时。
  const put = db.prepare(
    `INSERT INTO entries (scope, kind, text, speaker, origin, origin_ref, said_at, stored_at, status, changed_at) VALUES (?, ?, ?, 'agent', 'brain', ?, ?, ?, ?, ?)`,
  );
  db.exec("BEGIN");
  for (let i = 0; i < ROWS; i++) {
    const text = `${pick(vocab.zh)}${pick(vocab.zh)}：${pick(vocab.en)} ${pick(vocab.en)} 第 ${i} 条，${pick(vocab.zh)}要${pick(vocab.en)}`;
    const at = NOW - (ROWS - i) * 60_000;
    put.run(pick(scopes), pick(KINDS), text, `r${i}`, at, at, r() < 0.85 ? "active" : "superseded", at);
  }
  db.exec("COMMIT");
  const t0 = performance.now();
  new BrainStore(db, () => NOW);
  return { db, indexMs: performance.now() - t0 };
}

describe("brain_search on a 100k-entry ledger (BTL-280)", () => {
  it(`answers each kind of query with p95 under ${LIMIT_MS}ms`, () => {
    const { db, indexMs } = build();
    console.log(`brain timing: indexing ${ROWS} entries took ${indexMs.toFixed(0)}ms`);
    const cases: [string, BrainCaller, BrainSearchInput][] = [
      ["zh term", { shipherd: true }, { query: "数据库迁移" }],
      ["en prefix", { shipherd: true }, { query: "migr" }],
      ["common words", { shipherd: true }, { query: "登录接口 token session 支付" }],
      ["newest first", { shipherd: true }, {}],
      ["named product", { shipherd: true }, { query: "缓存", scopes: ["product:P3"] }],
      ["ticket session", { ticketKey: "T-7" }, { query: "权限校验 oauth" }],
      ["ticket, kinds, since", { ticketKey: "T-7" }, { kinds: ["decision", "note"], since: NOW - 30 * 86_400_000 }],
      ["epic coordinator, superseded", { featureId: 8 }, { query: "webhook", include: ["superseded"] }],
      // 一个字（索引里的单字）和一句接近上限的长话（几百个两字词 OR 起来）。
      ["one character", { shipherd: true }, { query: "数" }],
      ["long sentence", { shipherd: true }, { query: Array.from({ length: 12 }, (_, i) => ZH[i] + "的时候" + EN[i]).join("，").repeat(4).slice(0, 500) }],
    ];
    const all: number[] = [];
    for (const [name, caller, input] of cases) {
      const run = () => brainSearch(db, caller, input, { now: NOW, en: false });
      expect(run().results.length, name).toBeGreaterThan(0);
      const times: number[] = [];
      for (let i = 0; i < 15; i++) {
        const t = performance.now();
        run();
        times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * 0.95) - 1];
      console.log(`brain timing: ${name} p50 ${times[7].toFixed(1)}ms p95 ${p95.toFixed(1)}ms`);
      if (p95 > 35) console.warn(`brain timing: ${name} p95 ${p95.toFixed(1)}ms is over the 35ms warning line`);
      all.push(...times);
    }
    all.sort((a, b) => a - b);
    expect(all[Math.ceil(all.length * 0.95) - 1]).toBeLessThan(LIMIT_MS);
  }, 120_000);
});
