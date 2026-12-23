import { describe, expect, it } from "vitest";
import { ProductsRepo } from "../db/products-repo";
import { memDb } from "../test-utils";
import { BUILTIN_RISK_PATHS, checkPrValue, defaultPrPolicy, expandPrPolicy, PR_POLICY_DEFAULTS, PrPolicyError } from "../../shared/pr-policy";
import { PrPolicies } from "./policies";

function setup() {
  const db = memDb();
  const products = new ProductsRepo(db);
  const pol = new PrPolicies({ db, products, now: () => 5 });
  /** 一个挂了仓库 a/b 的产品（产品管理页已删，测试直接写表）。 */
  const product = (name: string): number => {
    db.prepare(`INSERT INTO lesson_repos (slug, local_path, created_at) VALUES ('a/b', '/r', 1)`).run();
    const id = Number(db.prepare(`INSERT INTO lesson_products (name, created_at) VALUES (?, 1)`).run(name).lastInsertRowid);
    db.prepare(`INSERT INTO lesson_product_repos (product_id, repo_slug) VALUES (?, 'a/b')`).run(id);
    return id;
  };
  return { db, product, pol };
}

describe("pr policy keys", () => {
  it("defaults: readiness on, builtin risk paths and ticket type floors", () => {
    const p = defaultPrPolicy();
    expect(Object.values(p.readiness.enabled).every(Boolean)).toBe(true);
    expect(p.risk.paths.migration).toEqual([...BUILTIN_RISK_PATHS.migration]);
    expect(p.risk.types.floors).toMatchObject({ hotfix: "high", security: "high", bug: "medium" });
  });

  it("rejects unknown keys, out-of-range values and malformed type mappings", () => {
    expect(() => checkPrValue("nope", true)).toThrow(PrPolicyError);
    expect(() => checkPrValue("readiness.descriptionMinChars", -1)).toThrow(PrPolicyError);
    expect(() => checkPrValue("evidence.rerun", "all")).toThrow(PrPolicyError);
    expect(() => checkPrValue("risk.types.floors", ["hotfix=urgent"])).toThrow(PrPolicyError);
    expect(() => checkPrValue("risk.types.labels", ["noequals"])).toThrow(PrPolicyError);
    expect(checkPrValue("risk.types.labels", [" p0=hotfix ", "p0=hotfix"])).toEqual(["p0=hotfix"]);
  });

  it("migration paths cannot lose their builtin list; other classes can", () => {
    const flat = { ...PR_POLICY_DEFAULTS, "risk.paths.auth.builtin": false } as typeof PR_POLICY_DEFAULTS;
    const p = expandPrPolicy(flat, { migration: ["db/changes/**"] });
    expect(p.risk.paths.auth).toEqual([]);
    expect(p.risk.paths.migration).toEqual([...BUILTIN_RISK_PATHS.migration, "db/changes/**"]);
    expect(() => checkPrValue("risk.paths.migration.builtin", false)).toThrow(PrPolicyError);
  });

  it("type mappings merge over the defaults", () => {
    const p = expandPrPolicy({ ...PR_POLICY_DEFAULTS, "risk.types.labels": ["P0=hotfix"], "risk.types.floors": ["bug=high"] } as typeof PR_POLICY_DEFAULTS);
    expect(p.risk.types.labels.p0).toBe("hotfix");
    expect(p.risk.types.labels.bug).toBe("bug");
    expect(p.risk.types.floors.bug).toBe("high");
  });
});

describe("PrPolicies", () => {
  it("three layers: repo overrides product overrides global; path lists union across layers", () => {
    const { product, pol } = setup();
    const pid = product("shop");
    pol.setLayer({ kind: "global" }, { "readiness.descriptionMinChars": 10, "risk.paths.auth": ["g/**"] });
    pol.setLayer({ kind: "product", productId: pid }, { "readiness.descriptionMinChars": 20, "risk.paths.auth": ["p/**"] });
    pol.setLayer({ kind: "repo", slug: "a/b" }, { "risk.paths.auth": ["r/**"] });
    const p = pol.forSlug("a/b");
    expect(p.readiness.descriptionMinChars).toBe(20);
    expect(p.risk.paths.auth).toEqual([...BUILTIN_RISK_PATHS.auth, "g/**", "p/**", "r/**"]);
    expect(pol.forSlug("x/y").risk.paths.auth).toEqual([...BUILTIN_RISK_PATHS.auth, "g/**"]);
    expect(pol.forSlug(null).readiness.descriptionMinChars).toBe(10);
    const v = pol.view({ kind: "repo", slug: "a/b" });
    expect(v.keys.find((k) => k.key === "readiness.descriptionMinChars")?.origin).toEqual({ kind: "product", productId: pid, name: "shop" });
    expect(v.unions.auth).toEqual(["g/**", "p/**", "r/**"]);
  });

  it("setLayer validates, notifies listeners, and an empty layer is not created", () => {
    const { db, pol } = setup();
    let n = 0;
    pol.onChange(() => n++);
    expect(() => pol.setLayer({ kind: "global" }, { "readiness.descriptionMinChars": "bad" })).toThrow(PrPolicyError);
    pol.setLayer({ kind: "repo", slug: "a/b" }, {});
    expect((db.prepare(`SELECT COUNT(*) AS c FROM pr_policies`).get() as { c: number }).c).toBe(0);
    expect(n).toBe(0);
    pol.setLayer({ kind: "global" }, { "readiness.checks.enabled": false });
    expect(n).toBe(1);
    expect(pol.forSlug(null).readiness.enabled.checks).toBe(false);
  });

  it("ignores stored keys that no longer exist (pre-review and evidence)", () => {
    const { db, pol } = setup();
    db.prepare(`INSERT INTO pr_policies (scope_kind, overrides, updated_at) VALUES ('global', ?, 1)`).run(
      JSON.stringify({ "readiness.shouldBlocks": true, "evidence.rerun": "fast", "readiness.descriptionMinChars": 7 }),
    );
    expect(pol.overrides({ kind: "global" })).toEqual({ "readiness.descriptionMinChars": 7 });
    expect(pol.forSlug(null).readiness.descriptionMinChars).toBe(7);
  });
});
