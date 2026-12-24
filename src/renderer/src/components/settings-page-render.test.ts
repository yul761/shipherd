import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { SETTINGS_TABS } from "../../../shared/settings-layout";
import { S, setUiLang } from "../strings";
import { FlakyRows } from "./FlakyList";
import { ProfileRules } from "./PermissionProfile";
import { SettingsPage } from "./SettingsPage";

afterEach(() => setUiLang("zh"));

const HAN = /[一-鿿]/;
const settings = (section?: "mobile" | "about") => renderToStaticMarkup(createElement(SettingsPage, { onRerunWizard: () => {}, section }));

describe("settings tabs", () => {
  it("lists basic, workflow and health only, and nothing about background tasks", () => {
    const html = settings();
    expect(html.match(/role="tab"/g)).toHaveLength(3);
    for (const t of ["basic", "workflow", "health"]) expect(html).toContain(`data-testid="settings-tab-${t}"`);
    expect(html).not.toContain("后台任务");
  });

  it("names every tab in both languages", () => {
    for (const lang of ["zh", "en"] as const) {
      setUiLang(lang);
      expect(Object.keys(S.set.tabs).sort()).toEqual([...SETTINGS_TABS].sort());
      if (lang === "en") for (const t of SETTINGS_TABS) expect(HAN.test(S.set.tabs[t])).toBe(false);
    }
  });

  it("lands the check-for-updates link on basic", () => {
    expect(settings("about")).toMatch(/data-testid="settings-tab-basic" aria-selected="true"/);
  });

  // BTL-307：内部开关关着时没有「手机」。
  it("has no phone tab, and a link to it lands on basic", () => {
    for (const html of [settings(), settings("mobile")]) {
      expect(html).not.toContain("settings-tab-mobile");
      expect(html).not.toContain(S.set.tabs.mobile);
    }
    expect(settings("mobile")).toMatch(/data-testid="settings-tab-basic" aria-selected="true"/);
  });
});

describe("permission profile rules", () => {
  it("lists pending and decided rules, each removable", () => {
    const rules = [
      { slug: "a/b", rule: "Bash(ls:*)", status: "pending" },
      { slug: "a/b", rule: "Bash(pwd:*)", status: "confirmed" },
    ] as unknown as Parameters<typeof ProfileRules>[0]["rules"];
    const html = renderToStaticMarkup(createElement(ProfileRules, { rules, act: () => {} }));
    expect(html).toContain('data-testid="profile-pending"');
    expect(html).toContain('data-testid="profile-rule-Bash(pwd:*)"');
    expect(html.split(`>${S.ij.remove}<`)).toHaveLength(3);
  });
});

describe("flaky list", () => {
  const rows = [
    { repoSlug: "a/b", kind: "check" as const, name: "e2e" },
    { repoSlug: "a/b", kind: "test" as const, name: "x > y" },
  ];
  const render = (r: typeof rows) => renderToStaticMarkup(createElement(FlakyRows, { rows: r, onRemove: () => {} }));

  it("renders nothing while the list is empty", () => {
    expect(render([])).toBe("");
  });

  it("lists each entry with only a remove button", () => {
    const html = render(rows);
    expect(html.match(/data-testid="flaky-row"/g)).toHaveLength(2);
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html).not.toMatch(/<input|<select|<textarea/);
    expect(html).toContain("e2e");
    expect(html).toContain("x &gt; y");
  });

  it("has English copy with no Chinese", () => {
    setUiLang("en");
    expect(HAN.test(render(rows))).toBe(false);
  });
});
