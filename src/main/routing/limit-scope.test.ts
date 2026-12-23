import { describe, expect, it } from "vitest";
import { limitedFamily, limitScope, modelFamily } from "./limit-scope";

describe("limitScope", () => {
  it.each([
    "You've hit your 5-hour limit · resets 2:20am (America/Vancouver)",
    "You've hit your weekly limit · resets 9am (America/Vancouver)",
    "You've hit your limit · resets 3pm",
    "Claude AI usage limit reached|1794819600",
    "Your org is out of usage · add funds to continue",
    "Session limit reached",
  ])("the whole account is limited: %s", (m) => expect(limitScope(m)).toBe("account"));

  it.each([
    ["You've hit your Opus weekly limit · resets Nov 20, 5am", "opus"],
    ["Opus weekly limit reached", "opus"],
    ["You've hit your Sonnet limit", "sonnet"],
    ["You've reached your Fable limit for this week. Switch models?", "fable"],
  ])("one model is limited: %s", (m, family) => {
    expect(limitScope(m)).toBe("model");
    expect(limitedFamily(m)).toBe(family);
  });

  // 用量额度（extra usage / credits / spend）用完：别的模型可能还在套餐里，值得换着试。
  it.each([
    "You've hit your monthly spend limit · /usage-credits to raise it",
    "You're out of usage credits. Run /usage-credits to continue or switch models with /model.",
    "You're out of extra usage",
    "Credit balance is too low",
  ])("credits ran out, another model may still work: %s", (m) => expect(limitScope(m)).toBe("model"));

  it("modelFamily reads aliases and full names", () => {
    expect(modelFamily("opus")).toBe("opus");
    expect(modelFamily("claude-opus-5-6")).toBe("opus");
    expect(modelFamily("us.anthropic.claude-sonnet-5-6")).toBe("sonnet");
    expect(modelFamily("claude-haiku-5-5[1m]")).toBe("haiku");
    expect(modelFamily("gpt-x")).toBeNull();
    expect(modelFamily(null)).toBeNull();
  });
});
