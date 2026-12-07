import { describe, expect, it } from "vitest";
import { mobileUiEnabled } from "./mobile-flag";

describe("phone internal switch (BTL-307)", () => {
  it("is off unless SHIPHERD_MOBILE_UI is exactly 1", () => {
    for (const v of [undefined, "", "0", "true"]) expect(mobileUiEnabled({ SHIPHERD_MOBILE_UI: v })).toBe(false);
    expect(mobileUiEnabled({})).toBe(false);
    expect(mobileUiEnabled({ SHIPHERD_MOBILE_UI: "1" })).toBe(true);
  });
});
