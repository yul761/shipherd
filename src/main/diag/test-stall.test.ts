import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { busyWait, handleTestStall, installTestHooks, isTestStall, StallTargets, stallMessage, TEST_STALL, testHooksEnabled } from "./test-stall";

const g = globalThis as { __shipherdTest?: unknown };
afterEach(() => {
  delete g.__shipherdTest;
});

describe("test-only stall hooks (BTL-309)", () => {
  it("are on only with SHIPHERD_TEST_HOOKS=1 in an unpackaged build", () => {
    expect(testHooksEnabled({ SHIPHERD_TEST_HOOKS: "1" }, false)).toBe(true);
    expect(testHooksEnabled({ SHIPHERD_TEST_HOOKS: "1" }, true)).toBe(false);
    expect(testHooksEnabled({}, false)).toBe(false);
    expect(testHooksEnabled({ SHIPHERD_TEST_HOOKS: "true" }, false)).toBe(false);
  });

  it("busyWait holds the thread for the asked time", () => {
    const t0 = performance.now();
    busyWait(30);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(30);
  });

  it("stall(name, ms) goes to the process registered under that name; unknown names and silly durations are refused", () => {
    const t = new StallTargets();
    const got: Array<[string, number]> = [];
    const off = t.register("core", (ms) => void got.push(["core", ms]));
    t.register("terminal-host", (ms) => void got.push(["terminal-host", ms]));
    expect(t.names()).toEqual(["core", "terminal-host"]);
    t.stall("core", 5_000);
    expect(got).toEqual([["core", 5_000]]);
    expect(() => t.stall("nope", 10)).toThrow(/no stall target "nope".*core, terminal-host/);
    expect(() => t.stall("core", 0)).toThrow(/ms/);
    expect(() => t.stall("core", 120_001)).toThrow(/ms/);
    off();
    expect(t.names()).toEqual(["terminal-host"]);
    // 子进程重启：同名重新登记，用新的那个。
    t.register("terminal-host", (ms) => void got.push(["terminal-host#2", ms]));
    t.stall("terminal-host", 7);
    expect(got.at(-1)).toEqual(["terminal-host#2", 7]);
  });

  it("an unregister from an old process does not drop the one that replaced it", () => {
    const t = new StallTargets();
    const offOld = t.register("core", () => undefined);
    t.register("core", () => undefined);
    offOld();
    expect(t.names()).toEqual(["core"]);
  });

  it("installTestHooks puts stall / targets on globalThis (for Playwright's app.evaluate) and registers main", async () => {
    const t = new StallTargets();
    installTestHooks(t);
    const hooks = g.__shipherdTest as { stall: (n: string, ms: number) => void; targets: () => string[] };
    expect(hooks.targets()).toEqual(["main"]);
    // 先返回（evaluate 才能回来），下一轮事件循环再卡住。
    const t0 = performance.now();
    hooks.stall("main", 40);
    expect(performance.now() - t0).toBeLessThan(20);
    await new Promise((r) => setImmediate(r));
    expect(performance.now() - t0).toBeGreaterThanOrEqual(40);
  });

  // 主进程卡住时 app.evaluate 未必排在卡住之后（Node 的 inspector 能插进来），测试不能拿下一次 evaluate 的时刻当「放开的时刻」：
  // 钩子自己记下真正卡住的那一段。
  it("records when the stall really started and ended (lastStall), for the typing stress to measure against", async () => {
    const t = new StallTargets();
    installTestHooks(t);
    const hooks = g.__shipherdTest as { stall: (n: string, ms: number) => void; lastStall: () => { start: number; end: number } | null };
    const asked = Date.now();
    hooks.stall("main", 40);
    await new Promise((r) => setImmediate(r));
    const w = hooks.lastStall();
    expect(w).not.toBeNull();
    expect(w!.start).toBeGreaterThanOrEqual(asked);
    expect(w!.end - w!.start).toBeGreaterThanOrEqual(40);
  });

  it("a child process stalls itself on the message, but only with the hooks on", async () => {
    const m = stallMessage(40);
    expect(m).toEqual({ type: TEST_STALL, v: 1, ms: 40 });
    expect(isTestStall(m)).toBe(true);
    expect(isTestStall({ type: TEST_STALL, v: 1, ms: "40" })).toBe(false);
    expect(isTestStall({ type: TEST_STALL, v: 1, ms: 999_999 })).toBe(false);
    expect(handleTestStall({ type: "other" }, true)).toBe(false);
    // 钩子没开：吞掉（是这类消息），但不卡。
    let t0 = performance.now();
    expect(handleTestStall(m, false)).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(performance.now() - t0).toBeLessThan(30);
    t0 = performance.now();
    expect(handleTestStall(m, true)).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(performance.now() - t0).toBeGreaterThanOrEqual(40);
  });
});
