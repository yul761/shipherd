import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { cacheStatements, type Db } from "../db/database";
import { TableWatch } from "../db/table-watch";
import { VIEW_TTL_MS, ViewCache } from "./view-cache";

function make(ttlMs = 1000) {
  let t = 0;
  const c = new ViewCache({ now: () => t, ttlMs });
  return { c, at: (v: number) => (t = v) };
}

describe("ViewCache", () => {
  it("builds once until invalidated", () => {
    const { c } = make();
    let n = 0;
    const v = c.wrap("tickets", () => ++n);
    expect(v()).toBe(1);
    expect(v()).toBe(1);
    c.invalidate();
    expect(v()).toBe(2);
  });

  it("expires after the ttl", () => {
    const { c, at } = make(1000);
    let n = 0;
    const v = c.wrap("tickets", () => ++n);
    v();
    at(999);
    expect(v()).toBe(1);
    at(1000);
    expect(v()).toBe(2);
  });

  it("does not cache a build that threw", () => {
    const { c } = make();
    let n = 0;
    const v = c.wrap("x", () => {
      n++;
      if (n === 1) throw new Error("boom");
      return n;
    });
    expect(() => v()).toThrow("boom");
    expect(v()).toBe(2);
  });

  it("an invalidate during a build does not keep the stale result", () => {
    const { c } = make();
    let n = 0;
    const v = c.wrap("x", () => {
      n++;
      if (n === 1) c.invalidate();
      return n;
    });
    expect(v()).toBe(1);
    expect(v()).toBe(2);
  });

  it("keys are independent", () => {
    const { c } = make();
    let a = 0;
    let b = 0;
    const va = c.wrap("a", () => ++a);
    const vb = c.wrap("b", () => ++b);
    va();
    vb();
    va();
    expect([a, b]).toEqual([1, 1]);
  });

  it("invalidating some keys keeps the others (BTL-265)", () => {
    const { c } = make();
    let a = 0;
    let b = 0;
    const va = c.wrap("a", () => ++a);
    const vb = c.wrap("b", () => ++b);
    va();
    vb();
    c.invalidate(["a"]);
    expect([va(), vb()]).toEqual([2, 1]);
    c.invalidate([]);
    expect([va(), vb()]).toEqual([2, 1]);
    c.invalidate();
    expect([va(), vb()]).toEqual([3, 2]);
  });

  it("a keyed invalidate during a build does not keep that key's stale result, and others still cache", () => {
    const { c } = make();
    let n = 0;
    let m = 0;
    const vb = c.wrap("b", () => ++m);
    const v = c.wrap("x", () => {
      n++;
      if (n === 1) c.invalidate(["x"]);
      return vb() + n * 10;
    });
    expect(v()).toBe(11);
    expect(v()).toBe(21);
    expect(m).toBe(1);
  });
});

describe("ViewCache.getFor (BTL-275): a view that also depends on its argument", () => {
  it("reuses the cached one only for the same argument, and rebuilds when it changes", () => {
    const { c } = make();
    let n = 0;
    const get = (arg: string) => c.getFor("now", arg, () => `${arg}:${++n}`);
    expect(get("a")).toBe("a:1");
    expect(get("a")).toBe("a:1");
    expect(get("b")).toBe("b:2");
    expect(get("b")).toBe("b:2");
    c.invalidate(["now"]);
    expect(get("b")).toBe("b:3");
  });

  it("still expires after the ttl and on a full invalidation", () => {
    const { c, at } = make(1000);
    let n = 0;
    const get = () => c.getFor("now", "x", () => ++n);
    expect(get()).toBe(1);
    at(999);
    expect(get()).toBe(1);
    at(1000);
    expect(get()).toBe(2);
    c.invalidate();
    expect(get()).toBe(3);
  });
});

describe("ViewCache by table (BTL-298)", () => {
  function withTables() {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY); CREATE TABLE c (id INTEGER PRIMARY KEY)`);
    const written: Set<string>[] = [];
    const watch = new TableWatch((t) => written.push(new Set(t)));
    const db = cacheStatements(watch.attach(raw as Db));
    const c = new ViewCache({ now: () => 0, tables: watch });
    return { db, c, written };
  }
  const flush = () => new Promise<void>((r) => queueMicrotask(r));

  it("defaults to a long ceiling instead of 1 second", () => {
    let t = 0;
    const c = new ViewCache({ now: () => t });
    let n = 0;
    const v = c.wrap("x", () => ++n);
    v();
    t = VIEW_TTL_MS - 1;
    expect(v()).toBe(1);
    t = VIEW_TTL_MS;
    expect(v()).toBe(2);
  });

  it("a write invalidates exactly the views that read the table, including views built on them", async () => {
    const { db, c, written } = withTables();
    let inner = 0;
    let outer = 0;
    let other = 0;
    const vInner = c.wrap("inner", () => (db.prepare(`SELECT * FROM a`).all(), ++inner));
    const vOuter = c.wrap("outer", () => (db.prepare(`SELECT * FROM b`).all(), vInner(), ++outer));
    const vOther = c.wrap("other", () => (db.prepare(`SELECT * FROM c`).all(), ++other));
    vOuter();
    vOther();
    // 外层第二次拼的时候 inner 是缓存命中：它读的表照样算外层的依赖。
    c.invalidate(["outer"]);
    vOuter();
    expect([inner, outer, other]).toEqual([1, 2, 1]);
    db.prepare(`INSERT INTO a (id) VALUES (1)`).run();
    await flush();
    expect(c.invalidateTables(written.pop()!)).toEqual(["inner", "outer"]);
    vOuter();
    vOther();
    expect([inner, outer, other]).toEqual([2, 3, 1]);
    // 只有 b 变了：inner 留着。
    db.prepare(`INSERT INTO b (id) VALUES (1)`).run();
    await flush();
    expect(c.invalidateTables(written.pop()!)).toEqual(["outer"]);
    vOuter();
    expect([inner, outer]).toEqual([2, 4]);
    // 没有视图读的表：什么都不作废。
    expect(c.invalidateTables(new Set(["zzz"]))).toEqual([]);
    // 作废了、还没人来取的视图：它读的表又写了，照样算（界面上的东西变了，要推）。
    expect(c.invalidateTables(new Set(["c"]))).toEqual(["other"]);
    expect(c.invalidateTables(new Set(["c"]))).toEqual(["other"]);
    expect(other).toBe(1);
  });

  it("a write during a build does not keep the stale result", async () => {
    const { db, c, written } = withTables();
    let n = 0;
    const v = c.wrap("x", () => {
      db.prepare(`SELECT * FROM a`).all();
      if (++n === 1) c.invalidateTables(new Set(["a"]));
      return n;
    });
    expect(v()).toBe(1);
    expect(v()).toBe(2);
    expect(v()).toBe(2);
    expect(written).toEqual([]);
  });

});
