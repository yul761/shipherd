import { describe, expect, it } from "vitest";
import { EDITABLE_SETTINGS } from "../../shared/settings";
import { EXTERNAL_ACTION_SETTINGS } from "../../shared/external";
import { memDb } from "../test-utils";
import { SETTING_DEFAULTS, SettingsRepo } from "../db/settings-repo";
import { defaultHandoffPrompt } from "../handoff/templates";
import { currentLang } from "../i18n";
import { PINNED_SETTINGS } from "./pinned";

describe("PINNED_SETTINGS", () => {
  it("ignores stored rows for pinned keys and keeps them in the database", () => {
    const db = memDb();
    const raw = new SettingsRepo(db);
    raw.set("hibernateEnabled", "1");
    raw.set("handoffPrompt", "mine");
    raw.set("externalCiRerun", "1");
    const s = new SettingsRepo(db, PINNED_SETTINGS);
    expect(s.get("hibernateEnabled")).toBe(SETTING_DEFAULTS.hibernateEnabled);
    expect(s.get("handoffPrompt")).toBe(defaultHandoffPrompt(currentLang()));
    expect(s.get("externalCiRerun")).toBe("1");
    expect(raw.get("hibernateEnabled")).toBe("1");
  });

  it("has nothing the user can still edit", () => {
    expect(EDITABLE_SETTINGS.filter((k) => PINNED_SETTINGS.has(k))).toEqual([]);
  });

  it("keeps every outward-action switch except push notifications editable", () => {
    for (const [kind, key] of Object.entries(EXTERNAL_ACTION_SETTINGS)) expect(PINNED_SETTINGS.has(key), kind).toBe(kind === "push_notification");
  });
});
