import { describe, expect, it } from "vitest";
import type { HealthReport } from "../../shared/types";
import { adoptLoadedClaudePath, canAdvance, needsOnboarding, nextStep, onboardingReducer, type OnboardingState, prevStep, stepNumber, WIZARD_STEPS } from "./wizard";

const report = (claude: Partial<HealthReport["claude"]>): HealthReport => ({
  claude: { path: "/usr/local/bin/claude", version: "2.1.306", flags: {}, missingFlags: [], error: null, ...claude },
  claudeLogin: "ok",
  gh: "ok",
  hooks: "missing",
  hookBinInstalled: false,
  handoffCommand: "missing",
  shipherdHome: "/h/.shipherd",
  claudeSettingsPath: "/h/.claude/settings.json",
  memory: { enabled: true, dataDir: "/h/.shipherd/statecore", mcpBundle: true, statecorePlugin: false },
});

describe("first-run wizard (design 9, 10)", () => {
  it("walks the steps in the design's order", () => {
    // BTL-249：tracker 和权限档案移出了第一次的向导，只剩检查 claude、装 hook、完成。
    expect(WIZARD_STEPS).toEqual(["claude", "hooks", "done"]);
    expect(nextStep("claude")).toBe("hooks");
    expect(nextStep("hooks")).toBe("done");
    expect(nextStep("done")).toBe("done");
    expect(prevStep("hooks")).toBe("claude");
    expect(prevStep("claude")).toBe("claude");
    expect(stepNumber("claude")).toEqual({ n: 1, total: 2 });
    expect(stepNumber("hooks")).toEqual({ n: 2, total: 2 });
  });

  it("blocks the first step until a working claude is found", () => {
    expect(canAdvance("claude", null)).toBe(false);
    expect(canAdvance("claude", report({ path: null, error: "claude_not_found" }))).toBe(false);
    expect(canAdvance("claude", report({ error: "spawn failed" }))).toBe(false);
    expect(canAdvance("claude", report({}))).toBe(true);
    // 其余步骤都可以先跳过。
    expect(canAdvance("hooks", null)).toBe(true);
    expect(canAdvance("done", report({}))).toBe(false);
  });

  it("shows the wizard only once settings are loaded and onboarding is not done", () => {
    expect(needsOnboarding(null)).toBe(false);
    expect(needsOnboarding({ onboardingDone: "0" })).toBe(true);
    expect(needsOnboarding({ onboardingDone: "1" })).toBe(false);
  });
});

describe("onboarding state (App-level decision)", () => {
  const start = null as OnboardingState;
  it("is unknown until the first settings read, then follows onboardingDone", () => {
    expect(onboardingReducer(start, { type: "loaded", settings: { onboardingDone: "0" } })).toBe(true);
    expect(onboardingReducer(start, { type: "loaded", settings: { onboardingDone: "1" } })).toBe(false);
  });
  it("fails open to the wizard when the initial read fails", () => {
    expect(onboardingReducer(start, { type: "loadFailed" })).toBe(true);
  });
  it("rerun shows the wizard at once and finish hides it", () => {
    expect(onboardingReducer(false, { type: "rerun" })).toBe(true);
    expect(onboardingReducer(true, { type: "finished" })).toBe(false);
  });
  it("a late initial read never overrides rerun or finish", () => {
    expect(onboardingReducer(true, { type: "loaded", settings: { onboardingDone: "1" } })).toBe(true);
    expect(onboardingReducer(false, { type: "loaded", settings: { onboardingDone: "0" } })).toBe(false);
    expect(onboardingReducer(false, { type: "loadFailed" })).toBe(false);
  });
  it("treats an unexpected value as not done", () => {
    expect(needsOnboarding({ onboardingDone: "" })).toBe(true);
  });
});

describe("the claude path read at startup arrives late (core busy)", () => {
  it("fills the box and the saved value when the user has not touched it", () => {
    expect(adoptLoadedClaudePath("/a/claude", { edited: false, saved: false })).toEqual({ input: "/a/claude", saved: "/a/claude" });
  });

  it("keeps what the user typed, but still learns the saved value so Save stays enabled", () => {
    expect(adoptLoadedClaudePath("", { edited: true, saved: false })).toEqual({ input: null, saved: "" });
  });

  it("after a save, neither the box nor the saved value goes back to the old setting", () => {
    expect(adoptLoadedClaudePath("", { edited: true, saved: true })).toEqual({ input: null, saved: null });
    expect(adoptLoadedClaudePath("", { edited: false, saved: true })).toEqual({ input: null, saved: null });
  });
});
