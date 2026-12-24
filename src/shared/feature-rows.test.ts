import { describe, expect, it } from "vitest";
import { SETTING_DEFAULTS } from "../main/db/settings-repo";
import {
  applyFeatureToggle,
  FEATURE_IDS,
  FEATURE_POLICY_KEYS,
  FEATURES,
  featureRows,
  type FeaturePolicyState,
  type FeatureRow,
  type PolicyOverrideEntry,
} from "./feature-rows";
import { EDITABLE_SETTINGS, type EditableSettings } from "./settings";
import { STACK_POLICY_DEFAULTS, STACK_POLICY_KEYS } from "./stacks";

const defaults = (): EditableSettings =>
  Object.fromEntries(EDITABLE_SETTINGS.map((k) => [k, String(SETTING_DEFAULTS[k])])) as EditableSettings;
const empty: FeaturePolicyState = { globals: {}, overrides: [] };
const row = (rows: FeatureRow[], id: string): FeatureRow => {
  const r = rows.find((x) => x.id === id);
  if (!r) throw new Error(`no row ${id}`);
  return r;
};
const repo = (slug: string, family: PolicyOverrideEntry["family"], key: string, value: boolean): PolicyOverrideEntry => ({
  family, key, scope: { kind: "repo", slug }, label: slug, value,
});

describe("feature rows", () => {
  it("has a row for every feature and every key is real", () => {
    expect([...FEATURE_IDS].sort()).toEqual(Object.keys(FEATURES).sort());
    const policyKeys: Record<string, Set<string>> = { stacks: new Set() };
    for (const id of FEATURE_IDS) {
      for (const sw of FEATURES[id].switches) {
        if (sw.kind === "setting") {
          expect(EDITABLE_SETTINGS as readonly string[]).toContain(sw.key);
          continue;
        }
        policyKeys[sw.family].add(sw.key);
        expect(STACK_POLICY_KEYS as readonly string[]).toContain(sw.key);
        expect((STACK_POLICY_DEFAULTS as unknown as Record<string, unknown>)[sw.key]).toBe(false);
      }
    }
    for (const fam of ["stacks"] as const) {
      expect([...FEATURE_POLICY_KEYS[fam]].sort()).toEqual([...policyKeys[fam]].sort());
    }
  });

  it("shows every row off for a user who changed nothing, except switching on a usage limit (BTL-312)", () => {
    const rows = featureRows(defaults(), empty);
    expect(rows.map((r) => r.id)).toEqual([...FEATURE_IDS]);
    for (const r of rows) {
      const byDefault = r.id === "routing_switch";
      expect(r.state, r.id).toBe(byDefault ? "on" : "off");
      expect(r.on, r.id).toBe(byDefault ? 1 : 0);
      expect(r.otherScopes, r.id).toEqual({ repos: 0, products: 0, differing: 0 });
    }
  });

  it("never turns on an outward action", () => {
    for (const id of FEATURE_IDS) {
      for (const w of applyFeatureToggle(id, true)) {
        if (w.kind === "setting") expect(w.key.startsWith("external"), `${id}:${w.key}`).toBe(false);
      }
    }
    expect(applyFeatureToggle("stacks", true)).toEqual([{ kind: "policy", family: "stacks", key: "autoRebase", value: true }]);
  });

  it("writes all keys of a multi-key row together", () => {
    expect(applyFeatureToggle("fewer_interrupts", false).map((w) => w.kind === "setting" && w.value)).toEqual(["0", "0"]);
    const fewer = applyFeatureToggle("fewer_interrupts", true).map((w) => (w.kind === "setting" ? w.key : w.key));
    expect(fewer).toEqual(["interruptChoiceRule", "interruptSelfServe"]);
    expect(fewer).not.toContain("interruptChoiceDefaults");
  });

  it("reports a half-enabled row as partial, with the count", () => {
    let r = row(featureRows({ ...defaults(), interruptChoiceRule: "1", interruptSelfServe: "1" }, empty), "fewer_interrupts");
    expect(r).toMatchObject({ state: "on", on: 2, total: 2 });
    r = row(featureRows({ ...defaults(), interruptSelfServe: "1" }, empty), "fewer_interrupts");
    expect(r).toMatchObject({ state: "partial", on: 1, total: 2 });
  });

  it("counts layers that override, and notes the ones that disagree with the global value", () => {
    const policy: FeaturePolicyState = {
      globals: { "stacks:autoRebase": false },
      overrides: [
        repo("a/one", "stacks", "autoRebase", true),
        repo("a/two", "stacks", "autoRebase", true),
        repo("a/three", "stacks", "autoRebase", false),
        { family: "stacks", key: "autoRebase", scope: { kind: "product", productId: 7 }, label: "P", value: true },
      ],
    };
    const r = row(featureRows(defaults(), policy), "stacks");
    expect(r.otherScopes).toEqual({ repos: 3, products: 1, differing: 3 });
    expect(r.state).toBe("off");
  });

  it("counts the same scope once per row", () => {
    const policy: FeaturePolicyState = { globals: {}, overrides: [repo("a/one", "stacks", "autoRebase", true), repo("a/one", "stacks", "autoRebase", true)] };
    expect(row(featureRows(defaults(), policy), "stacks").otherScopes).toEqual({ repos: 1, products: 0, differing: 1 });
  });

  it("handles hundreds of overrides", () => {
    const overrides = Array.from({ length: 500 }, (_, i) => repo(`o/r${i}`, "stacks", "autoRebase", i % 2 === 0));
    const r = row(featureRows(defaults(), { globals: {}, overrides }), "stacks");
    expect(r.otherScopes.repos).toBe(500);
    expect(r.otherScopes.differing).toBe(250);
  });

  it("treats a policy global as off when the state has no entry for it", () => {
    expect(row(featureRows(defaults(), empty), "stacks").state).toBe("off");
    expect(row(featureRows(defaults(), { globals: { "stacks:autoRebase": true }, overrides: [] }), "stacks").state).toBe("on");
  });
});
