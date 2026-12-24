import { describe, expect, it } from "vitest";
import { TASK_MODELS, isModelName } from "./model-routing";

describe("background task models", () => {
  it("keeps today's model for every call site", () => {
    expect(TASK_MODELS.needs_you).toBe("haiku");
    expect(TASK_MODELS.stuck_judge).toBe("haiku");
    expect(TASK_MODELS.conv_qa).toBe("haiku");
    expect(TASK_MODELS.handoff_refresh).toBe("sonnet");
    expect(TASK_MODELS.comment_classify).toBeNull();
    expect(TASK_MODELS.handoff).toBe("session");
    expect(TASK_MODELS.feature_summary).toBe("session");
  });

  it("model names", () => {
    for (const ok of ["opus", "claude-opus-5-5", "us.anthropic.claude-x-v1:0", "claude-sonnet-5-5[1m]", "vendor/model@2026"]) expect(isModelName(ok), ok).toBe(true);
    for (const bad of ["", " opus", "-x", "a b", "x;rm", "x".repeat(101), 3, null]) expect(isModelName(bad), String(bad)).toBe(false);
  });
});
