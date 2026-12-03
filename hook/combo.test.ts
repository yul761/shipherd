import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const gate = vi.fn<(raw: string) => Promise<string>>();
const pushCheck = vi.fn<(raw: string, opts: unknown) => Promise<string>>();
const ship = vi.fn<(raw: string) => void>();
vi.mock("./gate", () => ({ runGate: (raw: string) => (calls.push("gate"), gate(raw)) }));
vi.mock("./check", () => ({ runPushCheck: (raw: string, _env: unknown, _d: unknown, opts: unknown) => (calls.push("check-push"), pushCheck(raw, opts)) }));
vi.mock("./shipherd-hook", () => ({ ship: (raw: string) => (calls.push("ship"), ship(raw)) }));

const { mergeHookOutputs, outsOnCrash, parseCombo, runCombo } = await import("./combo");
const { POST_BASH_COMBO, PRE_BASH_COMBO } = await import("../src/shared/hook-modes");

const deny = (reason: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
const hint = (text: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } });
const deps = { gate: {} as never, check: {} as never, now: () => 1 };
const parse = (s: string) => JSON.parse(s).hookSpecificOutput as Record<string, unknown>;

beforeEach(() => {
  calls.length = 0;
  gate.mockReset().mockResolvedValue("");
  pushCheck.mockReset().mockResolvedValue("");
  ship.mockReset();
});

describe("parseCombo (BTL-292)", () => {
  it("reads steps joined by +, and nothing else", () => {
    expect(parseCombo("gate+check-push")).toEqual(["gate", "check-push"]);
    expect(parseCombo("gate+ship")).toEqual(["gate", "ship"]);
    // project-mcp 写进 settings 的就是这两个。
    expect(parseCombo(PRE_BASH_COMBO)).toEqual(["gate", "check-push"]);
    expect(parseCombo(POST_BASH_COMBO)).toEqual(["gate", "ship"]);
    // 单独模式不是组合：照旧走原来的分支。
    for (const m of [undefined, "", "gate", "check-push", "check", "mailbox"]) expect(parseCombo(m), String(m)).toBeNull();
    // 认不出的步骤、重复的、空的步骤：不当组合模式。
    for (const m of ["gate+check", "gate+readonly", "gate+gate", "gate+", "+gate", "gate++ship"]) expect(parseCombo(m), m).toBeNull();
  });
});

describe("runCombo (BTL-292)", () => {
  it("runs every step with the same stdin and passes the budget to check-push", async () => {
    const outs: string[] = [];
    expect(await runCombo(["gate", "check-push"], "RAW", {}, deps, { budgetMs: 600_000 }, outs)).toBe("");
    expect(calls).toEqual(["gate", "check-push"]);
    expect(gate).toHaveBeenCalledWith("RAW");
    expect(pushCheck).toHaveBeenCalledWith("RAW", { budgetMs: 600_000 });
    await runCombo(["gate", "ship"], "POST", {}, deps, {}, []);
    expect(calls.slice(2)).toEqual(["gate", "ship"]);
    expect(ship).toHaveBeenCalledWith("POST");
  });

  it("blocks when only the gate blocks, and still runs the push check (its records and bypasses as before)", async () => {
    gate.mockResolvedValue(deny("wait for DMS-1"));
    const out = parse(await runCombo(["gate", "check-push"], "RAW", {}, deps, {}, []));
    expect(out).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1" });
    expect(pushCheck).toHaveBeenCalledTimes(1);
  });

  it("blocks when only the push check blocks", async () => {
    pushCheck.mockResolvedValue(deny("PUSH BLOCKED"));
    expect(parse(await runCombo(["gate", "check-push"], "RAW", {}, deps, {}, []))).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "PUSH BLOCKED" });
  });

  it("keeps both reasons when both block, and the push check's hint next to the gate's deny", async () => {
    gate.mockResolvedValue(deny("wait for DMS-1"));
    pushCheck.mockResolvedValue(deny("PUSH BLOCKED"));
    expect(parse(await runCombo(["gate", "check-push"], "RAW", {}, deps, {}, []))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1\n\nPUSH BLOCKED" });
    pushCheck.mockResolvedValue(hint("tests (trial) failed"));
    expect(parse(await runCombo(["gate", "check-push"], "RAW", {}, deps, {}, []))).toEqual({
      hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1", additionalContext: "tests (trial) failed",
    });
  });

  it("passes a lone hint through unchanged", async () => {
    pushCheck.mockResolvedValue(hint("tests (trial) failed"));
    expect(await runCombo(["gate", "check-push"], "RAW", {}, deps, {}, [])).toBe(hint("tests (trial) failed"));
  });

  it("treats a step that throws as silent and still runs (and honours) the others", async () => {
    gate.mockRejectedValue(new Error("boom"));
    pushCheck.mockResolvedValue(deny("PUSH BLOCKED"));
    expect(parse(await runCombo(["gate", "check-push"], "RAW", {}, deps, {}, []))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "PUSH BLOCKED" });
    gate.mockResolvedValue(deny("wait for DMS-1"));
    pushCheck.mockRejectedValue(new Error("boom"));
    expect(parse(await runCombo(["gate", "check-push"], "RAW", {}, deps, {}, []))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1" });
  });

  it("runs the steps at the same time: a gate that hangs does not hold back the push check, and reasons keep step order", async () => {
    let releaseGate!: (v: string) => void;
    gate.mockReturnValue(new Promise((r) => (releaseGate = r)));
    pushCheck.mockResolvedValue(deny("PUSH BLOCKED"));
    const outs: string[] = [];
    const run = runCombo(["gate", "check-push"], "RAW", {}, deps, {}, outs);
    // 闸门还没回答，push 前检查已经跑完、结果已经能写出去。
    await vi.waitFor(() => expect(parse(mergeHookOutputs(outs))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "PUSH BLOCKED" }));
    releaseGate(deny("wait for DMS-1"));
    // 后完成的闸门理由仍排在前面（按步骤顺序）。
    expect(parse(await run)).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1\n\nPUSH BLOCKED" });
  });

  it("records the gate's deny before the push check finishes, so a crash or kill mid-check can still write it", async () => {
    gate.mockResolvedValue(deny("wait for DMS-1"));
    let release!: (v: string) => void;
    pushCheck.mockReturnValue(new Promise((r) => (release = r)));
    const outs: string[] = [];
    const run = runCombo(["gate", "check-push"], "RAW", {}, deps, {}, outs);
    await vi.waitFor(() => expect(pushCheck).toHaveBeenCalled());
    expect(parse(mergeHookOutputs(outs))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1" });
    release("");
    await run;
  });
});

describe("outsOnCrash (BTL-292 follow-up)", () => {
  it("waits for a gate that has not answered yet, and leaves out what the push check says after the crash", async () => {
    let releaseGate!: (v: string) => void;
    let releaseCheck!: (v: string) => void;
    gate.mockReturnValue(new Promise((r) => (releaseGate = r)));
    pushCheck.mockReturnValue(new Promise((r) => (releaseCheck = r)));
    const outs: string[] = [];
    const pending: Promise<void>[] = [];
    const run = runCombo(["gate", "check-push"], "RAW", {}, deps, {}, outs, pending);
    await vi.waitFor(() => expect(pushCheck).toHaveBeenCalled());
    // 这时 check-push 那边出了没接住的异常：闸门还没回答。
    const crash = outsOnCrash(["gate", "check-push"], outs, pending, 60_000);
    // 检查命令被杀以后 check-push 才回答的「失败」不算。
    releaseCheck(deny("PUSH CHECK KILLED"));
    await Promise.resolve();
    releaseGate(deny("wait for DMS-1"));
    expect(parse(mergeHookOutputs(await crash))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "wait for DMS-1" });
    await run;
  });

  it("keeps what was already there, and gives up on a gate that never answers after the wait", async () => {
    vi.useFakeTimers();
    try {
      gate.mockReturnValue(new Promise(() => {}));
      pushCheck.mockResolvedValue(hint("lint is slow"));
      const outs: string[] = [];
      const pending: Promise<void>[] = [];
      void runCombo(["gate", "check-push"], "RAW", {}, deps, {}, outs, pending);
      await vi.waitFor(() => expect(outs[1]).not.toBe(""));
      const crash = outsOnCrash(["gate", "check-push"], outs, pending, 6000);
      await vi.advanceTimersByTimeAsync(6000);
      expect(await crash).toEqual(["", hint("lint is slow")]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait when there is no gate step or it has not started", async () => {
    const outs: string[] = [];
    const pending: Promise<void>[] = [];
    await runCombo(["ship"], "RAW", {}, deps, {}, outs, pending);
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
