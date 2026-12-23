import { describe, expect, it } from "vitest";
import type { PrPolicyView } from "../../shared/pr-policy";
import { assessmentTitle, parsePrInput, pathClassOf, prGroups, prInputValue, prOverridesFromDraft } from "./review-view";

const view = (overrides: Record<string, unknown>): PrPolicyView => ({
  scope: { kind: "global" },
  conflicts: [],
  builtinPaths: {} as PrPolicyView["builtinPaths"],
  unions: {} as PrPolicyView["unions"],
  keys: (["readiness.checks.enabled", "readiness.descriptionMinChars", "risk.paths.auth", "risk.types.floors"] as const).map((key) => ({
    key, group: key.split(".")[0], effective: overrides[key] ?? null, origin: { kind: "default" }, override: (overrides[key] ?? null) as never,
  })) as unknown as PrPolicyView["keys"],
});

describe("readiness and risk policy editor", () => {
  it("parses each kind of input", () => {
    expect(parsePrInput("readiness.checks.enabled", "true")).toBe(true);
    expect(parsePrInput("readiness.checks.enabled", "")).toBeNull();
    expect(parsePrInput("readiness.descriptionMinChars", "120")).toBe(120);
    expect(parsePrInput("readiness.descriptionMinChars", "-1")).toBeUndefined();
    expect(parsePrInput("readiness.checks.enabled", "sometimes")).toBeUndefined();
    expect(parsePrInput("risk.paths.auth", "src/iam/**\n\nsrc/iam/**")).toEqual(["src/iam/**"]);
    expect(parsePrInput("risk.types.floors", "spike=low")).toEqual(["spike=low"]);
    expect(parsePrInput("risk.types.floors", "spike=urgent")).toBeUndefined();
    expect(parsePrInput("nope", "1")).toBeUndefined();
    expect(prInputValue(["a", "b"])).toBe("a\nb");
    expect(prInputValue(null)).toBe("");
  });

  it("builds the whole layer from overrides and the draft", () => {
    const v = view({ "readiness.checks.enabled": true, "risk.paths.auth": ["x/**"] });
    expect(prOverridesFromDraft(v, {})).toEqual({ ok: true, overrides: { "readiness.checks.enabled": true, "risk.paths.auth": ["x/**"] }, changed: false });
    expect(prOverridesFromDraft(v, { "readiness.checks.enabled": "", "readiness.descriptionMinChars": "10" })).toEqual({ ok: true, overrides: { "readiness.descriptionMinChars": 10, "risk.paths.auth": ["x/**"] }, changed: true });
    expect(prOverridesFromDraft(v, { "readiness.descriptionMinChars": "abc" })).toEqual({ ok: false, badKey: "readiness.descriptionMinChars" });
  });

  it("groups readiness then risk keys and names path classes", () => {
    expect(prGroups(view({})).map((g) => [g.group, g.keys.length])).toEqual([["readiness", 2], ["risk", 2]]);
    expect(pathClassOf("risk.paths.publicApi")).toBe("publicApi");
    expect(pathClassOf("risk.paths.auth.builtin")).toBeNull();
  });
});

describe("review queue helpers", () => {
  it("titles a PR with and without a title", () => {
    expect(assessmentTitle({ number: 7, title: "Fix it" })).toBe("#7 Fix it");
    expect(assessmentTitle({ number: 8, title: null })).toBe("#8");
  });
});
