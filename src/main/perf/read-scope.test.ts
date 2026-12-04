import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { cacheStatements, type Db } from "../db/database";
import { TableWatch } from "../db/table-watch";
import { ReadScope } from "./read-scope";

describe("ReadScope", () => {
  it("computes once inside run and fresh outside it", () => {
    const scope = new ReadScope();
    let n = 0;
    const f = scope.memo(() => ++n);
    expect(scope.run(() => [f(), f(), f()])).toEqual([1, 1, 1]);
    // run 外：每次现读。
    expect([f(), f()]).toEqual([2, 3]);
    // 下一次 run 重新算。
    expect(scope.run(() => [f(), f()])).toEqual([4, 4]);
  });

  it("drops the memos when run throws, and does not cache a throw", () => {
    const scope = new ReadScope();
    let n = 0;
    let fail = true;
    const f = scope.memo(() => {
      if (fail) throw new Error("x");
      return ++n;
    });
    expect(() => scope.run(() => f())).toThrow("x");
    fail = false;
    expect(scope.run(() => [f(), f()])).toEqual([1, 1]);
    expect(() =>
      scope.run(() => {
        f();
        throw new Error("y");
      }),
    ).toThrow("y");
    expect(scope.run(() => f())).toBe(3);
  });

  it("a nested run shares the outer scope", () => {
    const scope = new ReadScope();
    let n = 0;
    const f = scope.memo(() => ++n);
    expect(scope.run(() => [f(), scope.run(() => f()), f()])).toEqual([1, 1, 1]);
    expect(f()).toBe(2);
  });

  it("keeps separate memos apart", () => {
    const scope = new ReadScope();
    const a = scope.memo(() => "a");
    const b = scope.memo(() => "b");
    expect(scope.run(() => [a(), b(), a()])).toEqual(["a", "b", "a"]);
  });

  // BTL-298 审查 2：一次构建里两份视图共用一个 memo，第二份命中时也要依赖 memo 读过的表，不然写这张表不会作废它。
  it("a memo hit inside another build still records the tables the memo read", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY)`);
    const watch = new TableWatch(() => undefined);
    const db = cacheStatements(watch.attach(raw as Db));
    const scope = new ReadScope(watch);
    const shared = scope.memo(() => db.prepare(`SELECT * FROM a`).all().length);
    const byId = scope.memoKey((id: number) => db.prepare(`SELECT * FROM b WHERE id = ?`).get(id) ?? null);
    const seen = scope.run(() => {
      const first = watch.collect(() => [shared(), byId(1)]);
      const second = watch.collect(() => [shared(), byId(1)]);
      return [[...first.tables].sort(), [...second.tables].sort()];
    });
    expect(seen).toEqual([["a", "b"], ["a", "b"]]);
  });

  it("memoKey computes once per key inside run and fresh outside it", () => {
    const scope = new ReadScope();
    const calls: number[] = [];
    const f = scope.memoKey((k: number) => {
      calls.push(k);
      return k * 10;
    });
    expect(scope.run(() => [f(1), f(2), f(1)])).toEqual([10, 20, 10]);
    expect(calls).toEqual([1, 2]);
    expect(f(1)).toBe(10);
    expect(calls).toEqual([1, 2, 1]);
  });
});
