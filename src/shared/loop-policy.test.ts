import { describe, expect, it } from "vitest";
import { LOOP_POLICY_DEFAULTS, LOOP_POLICY_KEYS, compilePattern } from "./loop-policy";

describe("loop policy", () => {
  it("keeps the design defaults", () => {
    expect(LOOP_POLICY_DEFAULTS).not.toHaveProperty("comments.enabled");
    expect(LOOP_POLICY_DEFAULTS).not.toHaveProperty("ci.enabled");
    expect(LOOP_POLICY_DEFAULTS["comments.copilot"]).toBe("auto");
    expect(LOOP_POLICY_DEFAULTS["comments.human"]).toBe("auto");
    expect(LOOP_POLICY_DEFAULTS["comments.questions"]).toBe("session");
    expect(LOOP_POLICY_DEFAULTS["ci.maxReruns"]).toBe(2);
    expect(LOOP_POLICY_DEFAULTS["ci.flakyTests"]).toEqual([]);
    expect(new Set(LOOP_POLICY_KEYS.map((k) => k.key)).size).toBe(LOOP_POLICY_KEYS.length);
  });

  it("compiles substring and regex patterns, case-insensitively", () => {
    expect(compilePattern("nit:")?.("NIT: rename")).toBe(true);
    expect(compilePattern("/^typo/")?.("Typo here")).toBe(true);
    expect(compilePattern("/^typo/")?.("a typo")).toBe(false);
    expect(compilePattern("/[/")).toBeNull();
  });
});
