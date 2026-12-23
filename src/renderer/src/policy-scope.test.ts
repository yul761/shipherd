import { describe, expect, it } from "vitest";
import { policyScopeFromKey, policyScopeKey } from "./policy-scope";

describe("层下拉框的值", () => {
  it("global / product / repo 能来回转", () => {
    for (const s of [{ kind: "global" }, { kind: "product", productId: 3 }, { kind: "repo", slug: "o/web" }] as const) expect(policyScopeFromKey(policyScopeKey(s))).toEqual(s);
  });
});
