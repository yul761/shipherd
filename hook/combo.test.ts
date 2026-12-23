import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const gate = vi.fn<(raw: string) => Promise<string>>();
const ship = vi.fn<(raw: string) => void>();
vi.mock("./gate", () => ({ runGate: (raw: string) => (calls.push("gate"), gate(raw)) }));
vi.mock("./shipherd-hook", () => ({ ship: (raw: string) => (calls.push("ship"), ship(raw)) }));

const { mergeHookOutputs, outsOnCrash, parseCombo, runCombo } = await import("./combo");
const { POST_BASH_COMBO } = await import("../src/shared/hook-modes");

const deny = (reason: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
const hint = (text: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } });
const deps = { gate: {} as never, now: () => 1 };
const parse = (s: string) => JSON.parse(s).hookSpecificOutput as Record<string, unknown>;

beforeEach(() => {
  calls.length = 0;
  gate.mockReset().mockResolvedValue("");
  ship.mockReset();
});

describe("parseCombo (BTL-292)", () => {
  it("reads steps joined by +, and nothing else", () => {
    expect(parseCombo("gate+ship")).toEqual(["gate", "ship"]);
    // project-mcp 写进 settings 的。
    expect(parseCombo(POST_BASH_COMBO)).toEqual(["gate", "ship"]);
    // 升级前开着的 session 的 settings 里还写着 gate+check-push（BTL-314 删掉了 check-push）：照样认，闸门不能跟着丢。
    expect(parseCombo("gate+check-push")).toEqual(["gate", "check-push"]);
    // 单独模式不是组合：照旧走原来的分支。
    for (const m of [undefined, "", "gate", "mailbox"]) expect(parseCombo(m), String(m)).toBeNull();
    // 认不出的步骤、重复的、空的步骤：不当组合模式。
    for (const m of ["gate+check", "gate+readonly", "gate+gate", "gate+", "+gate", "gate++ship"]) expect(parseCombo(m), m).toBeNull();
  });
});

describe("runCombo (BTL-292)", () => {
  it("runs every step with the same stdin", async () => {
    expect(await runCombo(["gate", "ship"], "POST", {}, deps, [])).toBe("");
    expect(calls).toEqual(["gate", "ship"]);
    expect(gate).toHaveBeenCalledWith("POST");
    expect(ship).toHaveBeenCalledWith("POST");
  });

  it("answers with the gate's deny; the retired check-push step says nothing", async () => {
    gate.mockResolvedValue(deny("wait for DMS-1"));
    expect(await runCombo(["gate", "check-push"], "RAW", {}, deps, [])).toBe(deny("wait for DMS-1"));
    expect(calls).toEqual(["gate"]);
  });

  it("treats a step that throws as silent and still runs (and honours) the others", async () => {
    gate.mockResolvedValue(deny("wait for DMS-1"));
    ship.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(parse(await runCombo(["ship", "gate"], "RAW", {}, deps, []))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1" });
  });
});

describe("outsOnCrash (BTL-292 follow-up)", () => {
  it("waits for a gate that has not answered yet", async () => {
    let releaseGate!: (v: string) => void;
    gate.mockReturnValue(new Promise((r) => (releaseGate = r)));
    const outs: string[] = [];
    const pending: Promise<void>[] = [];
    const run = runCombo(["gate", "ship"], "RAW", {}, deps, outs, pending);
    const crash = outsOnCrash(["gate", "ship"], outs, pending, 60_000);
    releaseGate(deny("wait for DMS-1"));
    expect(parse(mergeHookOutputs(await crash))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1" });
    await run;
  });

  it("gives up on a gate that never answers after the wait", async () => {
    vi.useFakeTimers();
    try {
      gate.mockReturnValue(new Promise(() => {}));
      const outs: string[] = [];
      const pending: Promise<void>[] = [];
      void runCombo(["gate", "ship"], "RAW", {}, deps, outs, pending);
      const crash = outsOnCrash(["gate", "ship"], outs, pending, 6000);
      await vi.advanceTimersByTimeAsync(6000);
      expect(await crash).toEqual(["", ""]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait when there is no gate step or it has not started", async () => {
    const outs: string[] = [];
    const pending: Promise<void>[] = [];
    await runCombo(["ship"], "RAW", {}, deps, outs, pending);
    expect(await outsOnCrash(["ship"], outs, pending, 60_000)).toEqual([""]);
    expect(await outsOnCrash(["gate", "ship"], [], [], 60_000)).toEqual([]);
  });
});

describe("mergeHookOutputs", () => {
  it("returns nothing for nothing and a single output verbatim", () => {
    expect(mergeHookOutputs([])).toBe("");
    expect(mergeHookOutputs(["", "  "])).toBe("");
    expect(mergeHookOutputs(["", deny("x")])).toBe(deny("x"));
  });

  it("ranks deny over ask over allow, and drops outputs it cannot read", () => {
    const ask = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "sure?" } });
    const allow = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
    expect(parse(mergeHookOutputs([allow, ask]))).toEqual({ hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "sure?" });
    expect(parse(mergeHookOutputs([ask, deny("no"), allow]))).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" });
    expect(parse(mergeHookOutputs(["not json", deny("no")]))).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" });
  });

  it("keeps a top-level block and every system message when several steps speak", () => {
    const block = (r: string) => JSON.stringify({ decision: "block", reason: r, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `ctx ${r}` } });
    expect(JSON.parse(mergeHookOutputs([block("a"), hint("h"), JSON.stringify({ systemMessage: "note" })]))).toEqual({
      decision: "block", reason: "a", systemMessage: "note", hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "ctx a\n\nh" },
    });
    expect(JSON.parse(mergeHookOutputs([block("a"), block("b")]))).toMatchObject({ decision: "block", reason: "a\n\nb" });
    expect(mergeHookOutputs(["not json", "{also not"])).toBe("");
  });
});
