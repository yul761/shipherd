import { describe, expect, it } from "vitest";
import { LIMIT_NOW, LIMIT_SAMPLES } from "../claude/__fixtures__/limit-samples";
import { classifyDetailed } from "./rules";

describe("limit rules", () => {
  it("classifies every sample like 2.1.0", () => {
    for (const s of LIMIT_SAMPLES) {
      const d = classifyDetailed({ text: s.text, apiStatus: s.apiStatus, now: LIMIT_NOW, timeZone: s.timeZone });
      expect(d?.hit.kind ?? null, s.name).toBe(s.expect);
      if (s.resetsAt !== undefined) expect(d?.hit.resetsAt ?? null, s.name).toBe(s.resetsAt);
    }
  });

  it("usage limits are account level, the others per model", () => {
    expect(classifyDetailed({ text: "Weekly limit reached", apiStatus: null, now: LIMIT_NOW })).toMatchObject({ hit: { kind: "usage_limit" }, accountLevel: true });
    expect(classifyDetailed({ text: "rate_limit_error", apiStatus: null, now: LIMIT_NOW })).toMatchObject({ hit: { kind: "rate_limit" }, accountLevel: false });
  });
});
