import { describe, expect, it } from "vitest";
import { isSettingsTab, sectionTab, visibleSettingsTabs } from "./settings-layout";

describe("settings layout", () => {
  it("lists three tabs, plus phone when the internal switch is on", () => {
    expect(visibleSettingsTabs(false)).toEqual(["basic", "workflow", "health"]);
    expect(visibleSettingsTabs(true)).toEqual(["basic", "workflow", "mobile", "health"]);
  });

  it("lands a section on its tab; about and nothing are basic", () => {
    expect(sectionTab(undefined)).toBe("basic");
    expect(sectionTab("about")).toBe("basic");
    expect(sectionTab("health")).toBe("health");
    expect(sectionTab("workflow")).toBe("workflow");
  });

  it("treats remembered tabs that no longer exist as unknown", () => {
    for (const old of ["features", "advanced", "about"]) expect(isSettingsTab(old)).toBe(false);
  });
});
