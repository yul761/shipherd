import { describe, expect, it, vi } from "vitest";
import { InterruptsFacade, interruptsActionArg } from "./facade";

describe("interruptsActionArg", () => {
  it("accepts each action and rejects malformed or removed ones", () => {
    expect(interruptsActionArg({ op: "profile_decide", slug: "a/b", confirm: ["Bash(gh pr view:*)"], dismiss: [] })).toEqual({ op: "profile_decide", slug: "a/b", confirm: ["Bash(gh pr view:*)"], dismiss: [] });
    expect(interruptsActionArg({ op: "profile_remove", slug: "a/b", rule: "x" })).toEqual({ op: "profile_remove", slug: "a/b", rule: "x" });
    expect(interruptsActionArg({ op: "choices_review", ids: null })).toEqual({ op: "choices_review", ids: null });
    for (const bad of [null, {}, { op: "nope" }, { op: "profile_decide", slug: "a/b", confirm: "x", dismiss: [] }, { op: "choices_review", ids: [1.5] }, { op: "webhook_save", url: "https://x" }, { op: "default_delete", id: 1 }, { op: "notify_test" }])
      expect(() => interruptsActionArg(bad)).toThrow();
  });
});

describe("InterruptsFacade", () => {
  it("runs the action and returns the fresh state", async () => {
    const decide = vi.fn();
    const review = vi.fn();
    const f = new InterruptsFacade({
      profiles: { rules: () => [], state: () => ({ scannedAt: null, candidates: [], pending: [] }), scan: vi.fn(), explain: vi.fn(), decide, remove: vi.fn() },
      choices: { list: () => [], unreviewed: () => 2, review },
    });
    const r = await f.act({ op: "profile_decide", slug: "a/b", confirm: ["x"], dismiss: [] });
    expect(decide).toHaveBeenCalledWith("a/b", ["x"], []);
    expect(r.state).toEqual({ profiles: [], autoChoices: [], unreviewed: 2 });
    await f.act({ op: "choices_review", ids: [3] });
    expect(review).toHaveBeenCalledWith([3]);
  });
});
