import { describe, expect, it } from "vitest";
import { assessmentTitle } from "./review-view";

describe("review queue helpers", () => {
  it("titles a PR with and without a title", () => {
    expect(assessmentTitle({ number: 7, title: "Fix it" })).toBe("#7 Fix it");
    expect(assessmentTitle({ number: 8, title: null })).toBe("#8");
  });
});
