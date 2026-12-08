import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADVANCED_GROUPS, SETTINGS_TABS, visibleSettingsTabs } from "../../../shared/settings-layout";
import { S, setUiLang } from "../strings";
import { AdvancedSettings, advancedGroupTitle } from "./AdvancedSettings";
import { stubReviewLessons } from "../review-lessons-switch.testkit";
import { AuditBody } from "./AuditPage";
import { SettingsPage } from "./SettingsPage";

afterEach(() => {
  setUiLang("zh");
  vi.unstubAllGlobals();
});

const HAN = /[一-鿿]/;
const render = (openGroup: (typeof ADVANCED_GROUPS)[number] | null) => renderToStaticMarkup(createElement(AdvancedSettings, { openGroup }));

describe("settings › advanced", () => {
  it("starts with every group collapsed and mounts no group body", () => {
    const html = render(null);
    for (const g of ADVANCED_GROUPS) {
      expect(html).toContain(`data-testid="adv-group-${g}"`);
      expect(html).not.toContain(`data-testid="adv-body-${g}"`);
    }
    expect(html).not.toContain('aria-expanded="true"');
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(ADVANCED_GROUPS.length);
  });

  it("opens the group a link points at, and only that one", () => {
    const html = render("loop");
    expect(html).toMatch(/data-testid="adv-group-loop"[^>]*aria-expanded="true"|aria-expanded="true"[^>]*data-testid="adv-group-loop"/);
    expect(html).toContain('data-testid="adv-body-loop"');
    for (const g of ADVANCED_GROUPS) if (g !== "loop") expect(html).not.toContain(`data-testid="adv-body-${g}"`);
  });

  it("lists the groups in order with their names", () => {
    stubReviewLessons(true);
    const html = render(null);
    let at = -1;
    for (const g of ADVANCED_GROUPS) {
      const i = html.indexOf(S.set.groups[g]);
      expect(i, g).toBeGreaterThan(at);
      at = i;
    }
  });

  it("has English group names without Chinese", () => {
    setUiLang("en");
    const html = render(null);
    for (const g of ADVANCED_GROUPS) expect(HAN.test(S.set.groups[g]), g).toBe(false);
    expect(HAN.test(html.replace(/<[^>]+>/g, ""))).toBe(false);
  });

  it("names every tab in both languages", () => {
    for (const lang of ["zh", "en"] as const) {
      setUiLang(lang);
      for (const t of SETTINGS_TABS) expect(S.set.tabs[t], `${lang}:${t}`).toBeTruthy();
      if (lang === "en") for (const t of SETTINGS_TABS) expect(HAN.test(S.set.tabs[t])).toBe(false);
    }
  });
});

describe("phone entry points behind the internal switch (BTL-307)", () => {
  const settings = (section?: "mobile") => renderToStaticMarkup(createElement(SettingsPage, { onRerunWizard: () => {}, section }));
  const entry = { id: 1, ts: 1, kind: "mobile_bridge", repoSlug: null, ticketKey: null, target: "relay", summary: "connect", payload: null, outcome: "done", error: null } as const;
  const audit = (showMobile: boolean) => renderToStaticMarkup(createElement(AuditBody, { external: [], mobile: [{ ...entry }], showMobile }));

  it("lists the phone tab only with the switch on", () => {
    expect(visibleSettingsTabs(false)).toEqual(SETTINGS_TABS.filter((t) => t !== "mobile"));
    expect(visibleSettingsTabs(true)).toEqual([...SETTINGS_TABS]);
  });

  it("settings has no phone tab, and a link to it lands on basics", () => {
    for (const html of [settings(), settings("mobile")]) {
      expect(html).not.toContain("settings-tab-mobile");
      expect(html).not.toContain(S.set.tabs.mobile);
    }
    expect(settings("mobile")).toMatch(/data-testid="settings-tab-basic" aria-selected="true"/);
  });

  it("the audit page has no phone section, even with old records, and says it is empty", () => {
    expect(audit(false)).not.toContain("mobile-audit");
    expect(audit(false)).not.toContain(S.mobile.auditKind);
    expect(audit(false)).toContain('data-testid="audit-empty-note"');
    expect(audit(true)).toContain('data-testid="mobile-audit"');
    expect(audit(true)).not.toContain('data-testid="audit-empty-note"');
  });
});

describe("pre-review and lessons settings behind the internal switch (BTL-308)", () => {
  it("renames the review and lessons groups so they no longer name pre-review or lessons; every group is still there", () => {
    stubReviewLessons(false);
    const html = render(null);
    for (const g of ADVANCED_GROUPS) expect(html).toContain(`data-testid="adv-group-${g}"`);
    expect(html).not.toContain(S.set.groups.review);
    expect(html).not.toContain(S.set.groups.lessons);
    expect(html).toContain(S.set.groupsBare.review);
    expect(html).toContain(S.set.groupsBare.lessons);
  });

  it("the review group keeps only readiness and risk; the lessons group only backups", () => {
    stubReviewLessons(false);
    const review = render("review");
    expect(review).toContain(S.rv.titleBare);
    expect(review).toContain(S.rv.introBare);
    expect(review).not.toContain(S.rv.intro);
    expect(review).toContain('data-testid="review-policy-editor"');
    const lessons = render("lessons");
    expect(lessons).toContain(S.lessonsSettingsNoteBare);
    expect(lessons).not.toContain(S.lessonsSettingsNote);
    expect(lessons).not.toContain('data-testid="principles"');
    expect(lessons).not.toContain('data-testid="policy-editor"');
  });

  it("with the switch on both groups are as before", () => {
    stubReviewLessons(true);
    const review = render("review");
    expect(review).toContain(S.rv.intro);
    expect(review).not.toContain(S.rv.introBare);
    const lessons = render("lessons");
    expect(lessons).toContain(S.lessonsSettingsNote);
    expect(lessons).toContain('data-testid="principles"');
    expect(lessons).toContain('data-testid="policy-editor"');
  });

  it("keeps the usual names with the switch on, in both languages", () => {
    for (const lang of ["zh", "en"] as const) {
      setUiLang(lang);
      for (const g of ADVANCED_GROUPS) expect(advancedGroupTitle(g, true)).toBe(S.set.groups[g]);
      expect(advancedGroupTitle("loop", false)).toBe(S.set.groups.loop);
      if (lang === "en") for (const g of ["review", "lessons"] as const) expect(HAN.test(advancedGroupTitle(g, false))).toBe(false);
    }
  });
});
