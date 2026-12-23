import { describe, expect, it } from "vitest";
import { limitDialog } from "./limit-dialog";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const menu = ["❯ 1. Stop and wait for limit to reset", "  2. Switch model"];

describe("limitDialog", () => {
  it("reads the limit from the lines right above the open menu", () => {
    const lines = ["You've hit your Opus limit · resets 3pm", "", "What do you want to do?", "", ...menu, "", "Enter to confirm · Esc to cancel"];
    expect(limitDialog(lines, NOW)?.message).toBe("You've hit your Opus limit · resets 3pm");
    expect(limitDialog(lines.map((l) => `│ ${l} │`), NOW)).not.toBeNull();
  });

  it("knows the switch-models question", () => {
    expect(limitDialog(["You've reached your Fable limit for this week. Switch models?", "❯ 1. Yes", "  2. No"], NOW)).not.toBeNull();
  });

  it("is not fooled by a permission prompt whose diff quotes the menu", () => {
    const lines = [
      '  1. Stop and wait for limit to reset" // You\'ve hit your Opus limit',
      "Do you want to make this edit to limit-samples.ts?",
      "❯ 1. Yes",
      "  2. No",
    ];
    expect(limitDialog(lines, NOW)).toBeNull();
  });

  it("ignores the same text typed into the input box", () => {
    const rule = "─".repeat(40);
    expect(limitDialog(["output", rule, "❯ 1. Stop and wait for limit to reset", rule, "? for shortcuts"], NOW)).toBeNull();
  });

  it("ignores a menu that has scrolled up", () => {
    expect(limitDialog([...menu, "a", "b", "c", "d"], NOW)).toBeNull();
  });
});
