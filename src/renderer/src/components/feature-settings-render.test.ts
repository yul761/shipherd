import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTING_DEFAULTS } from "../../../main/db/settings-repo";
import { FEATURE_IDS, featureRows, type FeatureRow } from "../../../shared/feature-rows";
import { S, STRINGS, setUiLang } from "../strings";
import { FeatureList } from "./FeatureSettings";

afterEach(() => {
  setUiLang("zh");
  vi.unstubAllGlobals();
});

const HAN = /[一-鿿]/;
const EMPTY = { globals: {}, overrides: [] };
const defaults = () => featureRows(SETTING_DEFAULTS, EMPTY);
const render = (rows: FeatureRow[]) =>
  renderToStaticMarkup(createElement(FeatureList, { rows, busyId: null, onToggle: () => undefined, onOpenAdvanced: () => undefined }));
const patch = (id: FeatureRow["id"], p: Partial<FeatureRow>) => defaults().map((r) => (r.id === id ? { ...r, ...p } : r));
/** 一行的 HTML（从它的 testid 到下一行的 testid）。 */
function rowHtml(html: string, id: string): string {
  const start = html.indexOf(`data-testid="feature-row-${id}"`);
  const next = html.indexOf('data-testid="feature-row-', start + 1);
  return html.slice(start, next < 0 ? undefined : next);
}

describe("settings › features", () => {
  it("disables every row's controls while any row is writing", () => {
    // fewer_interrupts 连写几个键时去点别的行：别的行也禁用，不会点了弹回原样。
    const rows = patch("ci_triage", { state: "partial", on: 1, total: 2 });
    const html = renderToStaticMarkup(createElement(FeatureList, { rows, busyId: "fewer_interrupts", onToggle: () => undefined, onOpenAdvanced: () => undefined }));
    const controls = html.match(/<(input|button)[^>]*data-testid="feature-(toggle|all-on|all-off)-[^"]*"[^>]*>/g) ?? [];
    expect(controls.length).toBeGreaterThanOrEqual(10);
    for (const c of controls) expect(c).toContain('disabled=""');
  });

  it("renders 9 rows, all switches off but switching on a usage limit, each with the 3.0 mark", () => {
    const html = render(defaults());
    for (const id of FEATURE_IDS) {
      const row = rowHtml(html, id);
      expect(row, id).toContain(id === "routing_switch" ? 'data-state="on"' : 'data-state="off"');
      expect(row, id).toContain(S.set.new3);
    }
    expect(html.match(/data-testid="feature-row-/g)).toHaveLength(9);
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toContain('data-testid="feature-toggle-ci_triage"');
    expect(html).toContain('data-testid="feature-toggle-fewer_interrupts"');
  });

  it("shows a half-on row as partial with two buttons, not as a switch", () => {
    const html = render(patch("fewer_interrupts", { state: "partial", on: 1, total: 2 }));
    const row = rowHtml(html, "fewer_interrupts");
    expect(row).toContain('data-state="partial"');
    expect(row).toContain("1/2");
    expect(row).toContain('data-testid="feature-all-on-fewer_interrupts"');
    expect(row).toContain('data-testid="feature-all-off-fewer_interrupts"');
    expect(row).not.toContain('data-testid="feature-toggle-fewer_interrupts"');
  });

  it("says the feature is off but running somewhere", () => {
    const html = render(patch("ci_triage", { otherScopes: { repos: 2, products: 0, differing: 2 } }));
    const row = rowHtml(html, "ci_triage");
    expect(row).toContain(S.set.offButElsewhere(2));
    expect(row).toContain('data-testid="feature-others-ci_triage"');
  });

  it("links to advanced when other scopes exist, and not otherwise", () => {
    const plain = render(defaults());
    for (const id of FEATURE_IDS) expect(plain).not.toContain(`data-testid="feature-others-${id}"`);
    const html = render(patch("stacks", { state: "on", on: 1, otherScopes: { repos: 1, products: 1, differing: 0 } }));
    const row = rowHtml(html, "stacks");
    expect(row).toContain('data-testid="feature-others-stacks"');
    expect(row).toContain(S.set.otherRepos(1));
    expect(row).toContain(S.set.otherProducts(1));
    expect(row).not.toContain(S.set.offButElsewhere(0));
  });

  it("warns that intake is on but has no source", () => {
    const html = render(patch("intake", { state: "on", on: 1, needsSetup: "intake_source" }));
    expect(rowHtml(html, "intake")).toContain('data-testid="feature-setup-intake"');
    expect(rowHtml(html, "intake")).toContain(S.set.needsIntakeSource);
    expect(render(defaults())).not.toContain("feature-setup-");
  });

  it("leaves every row enabled when nothing is being written", () => {
    expect(render(defaults())).not.toContain("disabled");
  });

  it("has no text in the row state: titles come from S", () => {
    setUiLang("en");
    const en = render(patch("fewer_interrupts", { state: "partial", on: 1, total: 2, otherScopes: { repos: 1, products: 0, differing: 1 } }));
    expect(HAN.test(en.replace(/<[^>]+>/g, ""))).toBe(false);
    setUiLang("zh");
    expect(render(defaults())).toContain(S.set.feat.ci_triage.title);
    for (const lang of ["zh", "en"] as const) expect(Object.keys(STRINGS[lang].set.feat).sort()).toEqual([...FEATURE_IDS].sort());
  });

  it("says review comments never post anything outside", () => {
    expect(STRINGS.zh.set.feat.review_comments.desc).toContain("不对外发任何东西");
    expect(STRINGS.en.set.feat.review_comments.desc).toContain("does not post anything outside");
  });
});
