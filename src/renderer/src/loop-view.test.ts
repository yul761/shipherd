import { describe, expect, it } from "vitest";
import { canCategorize, commentActions, commentSnippet, commentWhere } from "./loop-view";

describe("comment rows", () => {
  it("shows where a comment is", () => {
    expect(commentWhere({ path: "a.ts", line: 3 }, "PR")).toBe("a.ts:3");
    expect(commentWhere({ path: "a.ts", line: null }, "PR")).toBe("a.ts");
    expect(commentWhere({ path: null, line: null }, "PR")).toBe("PR");
  });

  it("offers the actions that make sense in each state", () => {
    expect(commentActions({ state: "review", repliedAt: null })).toEqual(["send", "dismiss"]);
    expect(commentActions({ state: "queued", repliedAt: null })).toEqual(["dismiss"]);
    expect(commentActions({ state: "dismissed", repliedAt: null })).toEqual(["send"]);
    expect(commentActions({ state: "delivered", repliedAt: null })).toEqual(["dismiss"]);
    expect(commentActions({ state: "addressed", repliedAt: null })).toEqual(["reply"]);
    expect(commentActions({ state: "addressed", repliedAt: 5 })).toEqual([]);
    expect(commentActions({ state: "closed", repliedAt: null })).toEqual([]);
    expect(canCategorize({ state: "review" })).toBe(true);
    expect(canCategorize({ state: "delivered" })).toBe(false);
  });

  it("takes the first non-empty line, shortened", () => {
    expect(commentSnippet("\n  hello\nworld")).toBe("hello");
    expect(commentSnippet("x".repeat(200), 10)).toBe(`${"x".repeat(9)}…`);
  });
});
