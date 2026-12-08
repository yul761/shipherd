import { describe, expect, it } from "vitest";
import { reviewLessonsEnabled } from "./review-lessons-flag";

describe("pre-review and lessons internal switch (BTL-308)", () => {
  it("is off unless SHIPHERD_REVIEW_LESSONS is exactly 1", () => {
    for (const v of [undefined, "", "0", "true", "yes"]) expect(reviewLessonsEnabled({ SHIPHERD_REVIEW_LESSONS: v })).toBe(false);
    expect(reviewLessonsEnabled({})).toBe(false);
    expect(reviewLessonsEnabled({ SHIPHERD_REVIEW_LESSONS: "1" })).toBe(true);
  });
});
