import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { S } from "../strings";
import { AuditEmptyNote, ExternalAudit } from "./AuditPage";
import { EffectAutomationTab } from "./EffectPage";

describe("AuditEmptyNote", () => {
  it("explains that Shipherd does nothing outside by default", () => {
    expect(renderToStaticMarkup(createElement(AuditEmptyNote))).toContain("Shipherd 默认不替你对外做任何事");
  });
});

describe("ExternalAudit", () => {
  it("keeps its section, heading and the none note when the list is empty", () => {
    const html = renderToStaticMarkup(createElement(ExternalAudit, { entries: [] }));
    expect(html).toContain('data-testid="external-audit"');
    expect(html).toContain(S.externalAuditHeading);
    expect(html).toContain(S.externalAuditNone);
  });
  it("shows only the heading while loading", () => {
    const html = renderToStaticMarkup(createElement(ExternalAudit, { entries: null }));
    expect(html).toContain(S.externalAuditHeading);
    expect(html).not.toContain(S.externalAuditNone);
  });
});

describe("EffectAutomationTab", () => {
  it("shows loading until either section has data", () => {
    expect(renderToStaticMarkup(createElement(EffectAutomationTab, { loop: null, intake: null }))).toContain(S.loading);
  });
});
