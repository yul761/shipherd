import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { migrate } from "../db/database";
import { LoopPolicies } from "./policies";

const make = () => {
  const db = memDb();
  migrate(db);
  const products = new Map([[1, "Alpha"], [2, "Beta"]]);
  const membership: Record<string, number[]> = { "o/r": [1, 2], "o/s": [1] };
  return new LoopPolicies({
    db, now: () => 5,
    products: {
      productsOf: (slug) => (membership[slug] ?? []).map((id) => ({ id, name: products.get(id)! })),
      product: (id) => (products.has(id) ? { name: products.get(id)! } : null),
    },
  });
};

describe("LoopPolicies", () => {
  it("has no switch for the comment and CI loop: it is always on (BTL-320)", () => {
    const p = make();
    expect(p.forSlug("o/r")).not.toHaveProperty("comments.enabled");
    expect(p.forSlug(null)).not.toHaveProperty("ci.enabled");
  });

  it("layers global, product and repo overrides", () => {
    const p = make();
    p.setLayer({ kind: "global" }, { "ci.useModel": false, "ci.maxReruns": 1 });
    p.setLayer({ kind: "product", productId: 1 }, { "ci.maxReruns": 3, "comments.reply": false });
    p.setLayer({ kind: "repo", slug: "o/s" }, { "comments.reply": true, "ci.flakyTests": ["e2e"] });
    expect(p.forSlug("o/r")).toMatchObject({ "ci.useModel": false, "ci.maxReruns": 3, "comments.reply": false });
    expect(p.forSlug("o/s")).toMatchObject({ "ci.maxReruns": 3, "comments.reply": true, "ci.flakyTests": ["e2e"] });
    expect(p.forSlug("x/y")).toMatchObject({ "ci.maxReruns": 1, "comments.reply": true });
    const v = p.view({ kind: "repo", slug: "o/s" });
    expect(v.keys.find((k) => k.key === "ci.maxReruns")).toMatchObject({ effective: 3, origin: { kind: "product", productId: 1, name: "Alpha" }, override: null });
    expect(v.keys.find((k) => k.key === "comments.reply")).toMatchObject({ effective: true, origin: { kind: "repo", slug: "o/s" }, override: true });
    expect(v.keys.find((k) => k.key === "comments.human")).toMatchObject({ effective: "review", origin: { kind: "default" } });
  });

  it("reports product conflicts on a repo and rejects bad input", () => {
    const p = make();
    p.setLayer({ kind: "product", productId: 1 }, { "ci.maxReruns": 3 });
    p.setLayer({ kind: "product", productId: 2 }, { "ci.maxReruns": 1 });
    expect(p.view({ kind: "repo", slug: "o/r" }).conflicts).toEqual([{ key: "ci.maxReruns", products: [{ id: 1, name: "Alpha", value: 3 }, { id: 2, name: "Beta", value: 1 }] }]);
    expect(() => p.setLayer({ kind: "global" }, { "ci.maxReruns": 99 })).toThrow();
    expect(() => p.setLayer({ kind: "product", productId: 9 }, {})).toThrow(/product not found/);
    p.setLayer({ kind: "product", productId: 1 }, {});
    expect(p.overrides({ kind: "product", productId: 1 })).toEqual({});
  });
});
