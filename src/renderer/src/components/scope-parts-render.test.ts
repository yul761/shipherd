import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WhoTag } from "./ScopeParts";

describe("scope parts", () => {
  it("WhoTag shows the label with the turn tone", () => {
    const html = renderToStaticMarkup(createElement(WhoTag, { turn: { owner: "you", kind: "merge", risk: null } }));
    expect(html).toContain('class="who turn-tag turn-merge"');
    expect(html).toContain("你");
  });
});
