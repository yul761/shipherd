import { describe, expect, it } from "vitest";
import type { LimitHit } from "../../shared/availability";
import { BACKOFF_MINUTES, MODEL_RETRY_MS, RESUME_SLACK_MS } from "../claude/availability";
import { ModelFallback, sessionModelChoice } from "./model-fallback";

const NOW = 1_700_000_000_000;
const hit = (kind: LimitHit["kind"], resetsAt: number | null = null): LimitHit => ({ kind, resetsAt, message: kind });

const make = () => {
  let now = NOW;
  return { f: new ModelFallback(() => now), at: (t: number) => (now = t) };
};

describe("ModelFallback", () => {
  it("steps down fable → opus → sonnet → haiku", () => {
    const { f } = make();
    expect(f.nextModel("claude-fable-5")).toBe("opus");
    expect(f.nextModel("opus")).toBe("sonnet");
    expect(f.nextModel("claude-sonnet-5-6")).toBe("haiku");
    expect(f.nextModel("haiku")).toBeNull();
  });

  it("treats a session without a model as opus, and leaves unknown models alone", () => {
    const { f } = make();
    expect(f.nextModel(null)).toBe("sonnet");
    expect(f.nextModel("gpt-9")).toBeNull();
  });

  it("skips a model that hit its own limit until it resets", () => {
    const { f, at } = make();
    f.onSessionLimit("claude-sonnet-5-6", hit("usage_limit", NOW + 3_600_000), false);
    expect(f.nextModel("opus")).toBe("haiku");
    at(NOW + 3_600_000 + RESUME_SLACK_MS);
    expect(f.nextModel("opus")).toBe("sonnet");
  });

  it("retries after the first backoff step when the reset time is unknown", () => {
    const { f, at } = make();
    f.onSessionLimit("sonnet", hit("usage_limit"), false);
    expect(f.nextModel("opus")).toBe("haiku");
    at(NOW + BACKOFF_MINUTES[0]! * 60_000);
    expect(f.nextModel("opus")).toBe("sonnet");
  });

  it("skips an unavailable model for the model retry window", () => {
    const { f, at } = make();
    f.onSessionLimit("sonnet", hit("model_unavailable"), false);
    at(NOW + MODEL_RETRY_MS - 1);
    expect(f.nextModel("opus")).toBe("haiku");
    at(NOW + MODEL_RETRY_MS);
    expect(f.nextModel("opus")).toBe("sonnet");
  });

  it("does not mark a model for account limits, other errors, or an unknown model", () => {
    const { f } = make();
    f.onSessionLimit("sonnet", hit("usage_limit"), true);
    f.onSessionLimit("sonnet", hit("rate_limit"), false);
    f.onSessionLimit("sonnet", hit("overloaded"), false);
    f.onSessionLimit(null, hit("usage_limit"), false);
    expect(f.nextModel("opus")).toBe("sonnet");
  });
});

describe("sessionModelChoice (start_session model)", () => {
  it("passes aliases and full model names through to --model", () => {
    for (const m of ["opus", "sonnet", "haiku", "fable", "claude-sonnet-5-6"]) expect(sessionModelChoice(m, true)).toEqual({ ok: true, model: m });
  });

  it("uses the default when nothing is asked", () => {
    expect(sessionModelChoice(undefined, true)).toEqual({ ok: true, model: null });
    expect(sessionModelChoice("", true)).toEqual({ ok: true, model: null });
  });

  it("uses the default when claude has no --model flag", () => {
    expect(sessionModelChoice("sonnet", false)).toEqual({ ok: true, model: null });
  });

  it("rejects the removed tier words and anything that is not a model name", () => {
    for (const bad of ["high", "mid", "low", "--help", "a b"]) {
      const r = sessionModelChoice(bad, true);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(bad);
    }
  });
});
