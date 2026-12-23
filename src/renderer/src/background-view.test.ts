import { describe, expect, it } from "vitest";
import { withKindOverride } from "./background-view";

describe("withKindOverride", () => {
  it("merges a per-kind change into the bgKinds JSON and drops empty entries", () => {
    expect(withKindOverride("", "backtest", { priority: "high" })).toBe('{"backtest":{"priority":"high"}}');
    expect(withKindOverride('{"backtest":{"priority":"high","paused":true}}', "backtest", { priority: undefined })).toBe('{"backtest":{"paused":true}}');
    expect(withKindOverride('{"backtest":{"window":"idle"}}', "backtest", { window: undefined })).toBe("");
    expect(withKindOverride("not json", "repo_scan", { window: "hours" })).toBe('{"repo_scan":{"window":"hours"}}');
  });
});
