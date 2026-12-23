import { describe, expect, it } from "vitest";
import type { Db } from "../db/database";
import { memDb } from "../test-utils";
import { readFeaturePolicy } from "./feature-policy";

type Table = "loop_policies" | "stack_policies" | "intake_policies";

function layer(db: Db, table: Table, scope: { kind: "global" } | { kind: "product"; id: number } | { kind: "repo"; slug: string }, overrides: unknown): void {
  db.prepare(`INSERT INTO ${table} (scope_kind, product_id, repo_slug, overrides, updated_at) VALUES (?, ?, ?, ?, 1)`).run(
    scope.kind,
    scope.kind === "product" ? scope.id : null,
    scope.kind === "repo" ? scope.slug : null,
    typeof overrides === "string" ? overrides : JSON.stringify(overrides),
  );
}

const noName = (): string | null => null;

describe("readFeaturePolicy", () => {
  it("reads the global value from the global layer and falls back to the default", () => {
    const db = memDb();
    let s = readFeaturePolicy(db, noName);
    expect(s.globals).toEqual({ "stacks:autoRebase": false });
    expect(s.overrides).toEqual([]);
    layer(db, "stack_policies", { kind: "global" }, { autoRebase: true });
    s = readFeaturePolicy(db, noName);
    expect(s.globals["stacks:autoRebase"]).toBe(true);
    expect(s.overrides).toEqual([]);
  });

  it("lists non-global layers that set a feature key, with labels", () => {
    const db = memDb();
    layer(db, "stack_policies", { kind: "repo", slug: "acme/web" }, { autoRebase: true, behindCommits: 3 });
    layer(db, "stack_policies", { kind: "product", id: 9 }, { autoRebase: false });
    const s = readFeaturePolicy(db, (id) => (id === 4 ? "Shop" : null));
    expect(s.overrides).toEqual(
      expect.arrayContaining([
        { family: "stacks", key: "autoRebase", scope: { kind: "repo", slug: "acme/web" }, label: "acme/web", value: true },
        { family: "stacks", key: "autoRebase", scope: { kind: "product", productId: 9 }, label: "#9", value: false },
      ]),
    );
    expect(s.overrides).toHaveLength(2);
  });

  it("ignores what the removed automatic intake left in intake_policies (BTL-315)", () => {
    const db = memDb();
    layer(db, "intake_policies", { kind: "global" }, { enabled: true, autoStart: true });
    layer(db, "intake_policies", { kind: "product", id: 4 }, "{not json");
    expect(readFeaturePolicy(db, noName).overrides).toEqual([]);
  });

  it("drops garbage in stored overrides instead of throwing", () => {
    const db = memDb();
    layer(db, "stack_policies", { kind: "repo", slug: "a/bad" }, "{not json");
    layer(db, "stack_policies", { kind: "repo", slug: "a/odd" }, { autoRebase: "yes", nonsense: true });
    layer(db, "stack_policies", { kind: "global" }, "[]");
    const s = readFeaturePolicy(db, noName);
    expect(s.overrides).toEqual([]);
    expect(s.globals["stacks:autoRebase"]).toBe(false);
  });

  it("reads 500 repo layers with a single pass", () => {
    const db = memDb();
    for (let i = 0; i < 500; i++) layer(db, "stack_policies", { kind: "repo", slug: `o/r${i}` }, { autoRebase: i % 2 === 0 });
    const prepared: string[] = [];
    const counting = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") return (sql: string) => {
          prepared.push(sql);
          return target.prepare(sql);
        };
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const s = readFeaturePolicy(counting, noName);
    expect(s.overrides).toHaveLength(500);
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toContain("stack_policies");
  });
});

