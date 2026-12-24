import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { AutoChoice } from "../../../shared/interrupts";
import { S, setUiLang } from "../strings";
import { AutoChoicesFold } from "./AutoChoices";

afterEach(() => setUiLang("zh"));

const choice = (id: number, reviewedAt: number | null): AutoChoice => ({ id, ticketKey: "ABC-1", sessionId: null, source: "rule", text: `picked ${id}`, createdAt: 1_700_000_000_000, reviewedAt });
const render = (choices: AutoChoice[], unreviewed: number) => renderToStaticMarkup(createElement(AutoChoicesFold, { choices, unreviewed, onReview: () => {} }));

describe("替你做的选择", () => {
  it("draws nothing when there is no record", () => {
    expect(render([], 0)).toBe("");
  });

  it("is open while something is unreviewed, with one button per unread item and one for all", () => {
    const html = render([choice(1, null), choice(2, 5)], 1);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("picked 1");
    expect(html).toContain("ABC-1");
    expect(html).toContain(S.ij.autoUnreviewed(1));
    expect(html).toContain(S.ij.markAllReviewed);
    expect(html.split(`>${S.ij.markReviewed}<`)).toHaveLength(2);
  });

  it("is collapsed when everything has been seen", () => {
    const html = render([choice(2, 5)], 0);
    expect(html).toContain(S.ij.autoHeading);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("picked 2");
  });

  it("has no Chinese in English", () => {
    setUiLang("en");
    expect(/[一-鿿]/.test(render([choice(1, null)], 1))).toBe(false);
  });
});
