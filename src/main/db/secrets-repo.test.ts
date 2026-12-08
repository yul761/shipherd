import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { SecretsRepo } from "./secrets-repo";

describe("SecretsRepo.values", () => {
  it("lists every stored ciphertext (the core process warms the older safeStorage ones in one batch)", () => {
    const r = new SecretsRepo(memDb());
    expect(r.values()).toEqual([]);
    r.set("a", new Uint8Array([1, 2]), 1);
    r.set("b", new Uint8Array([3]), 1);
    expect(r.values().map((v) => [...v]).sort()).toEqual([[1, 2], [3]]);
  });
});
