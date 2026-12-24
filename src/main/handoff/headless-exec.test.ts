import { capModel } from "../../shared/default-model";
import { describe, expect, it, vi } from "vitest";
import type { ClaudeResult, HeadlessOutcome } from "../claude/headless";
import { SessionsRepo } from "../db/sessions-repo";
import { memDb } from "../test-utils";
import { execHeadlessJson, jobOf, withModel, type HeadlessExecDeps } from "./headless-exec";
import { DEV_BASE_MODEL_USAGE, F1, FORK_OPUS, T1, T3 } from "../../shared/__fixtures__/cli-cost";
import { cumulativeWeight } from "../../shared/run-cost";
import type { CostBase } from "./cost-base";
import { parseClaudeJson } from "../claude/headless";

const USAGE = { input: 1, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 4, output: 5 };
const result = (over: Partial<ClaudeResult> = {}): ClaudeResult => ({
  sessionId: "s1", isError: false, subtype: "success", resultText: "{}", structured: {}, permissionDenials: [], apiErrorStatus: null, costUsd: 0,
  usage: USAGE, model: "claude-sonnet-5-5", durationMs: 1200, ...over,
});

function setup(out: HeadlessOutcome) {
  const onUsage = vi.fn();
  const d: HeadlessExecDeps = {
    run: async () => out,
    ready: async () => undefined,
    claude: () => ({ path: "/bin/claude", pathValue: "/p" }),
    baseEnv: {},
    sessions: new SessionsRepo(memDb()),
    now: () => 99,
    newRunId: () => "run-7",
    onUsage,
  };
  return { d, onUsage };
}
const o = { task: "handoff" as const, label: "handoff BTL-1", args: [], prompt: "p", cwd: "/r" };

describe("execHeadlessJson usage", () => {
  it("reports usage of a successful run", async () => {
    const { d, onUsage } = setup({ ok: true, result: result() });
    await execHeadlessJson(d, o);
    expect(onUsage).toHaveBeenCalledWith({ runId: "run-7", label: "handoff BTL-1", at: 99, model: "claude-sonnet-5-5", usage: USAGE, task: "handoff", costUsd: 0 });
  });

  it("carries the ticket the call was made for", async () => {
    const { d, onUsage } = setup({ ok: true, result: result() });
    await execHeadlessJson(d, { ...o, ticketKey: "BTL-1" });
    expect(onUsage.mock.calls[0]![0]).toMatchObject({ ticketKey: "BTL-1" });
  });
});

describe("execHeadlessJson usage of failed runs", () => {
  it("records usage of a failed run", async () => {
    const { d, onUsage } = setup({ ok: false, reason: "claude_error", message: "x", result: result({ isError: true }), limit: null, stderr: "" });
    const r = await execHeadlessJson(d, o);
    expect(r.ok).toBe(false);
    expect(onUsage).toHaveBeenCalledTimes(1);
  });

  it("does not call onUsage when the result has no usage", async () => {
    const a = setup({ ok: true, result: result({ usage: null }) });
    await execHeadlessJson(a.d, o);
    const b = setup({ ok: false, reason: "timeout", message: "x", result: null, limit: null, stderr: "" });
    await execHeadlessJson(b.d, o);
    expect(a.onUsage).not.toHaveBeenCalled();
    expect(b.onUsage).not.toHaveBeenCalled();
  });
});

describe("execHeadlessJson hooks and failure detail", () => {
  const hit = { kind: "usage_limit" as const, resetsAt: 5, message: "limit" };
  const limited = { ok: false as const, reason: "rate_limited" as const, message: "m", result: result({ isError: true, resultText: "raw" }), limit: hit, stderr: "err" };

  it("calls onLimit with the job and the hit", async () => {
    const { d } = setup(limited);
    const onLimit = vi.fn();
    await execHeadlessJson({ ...d, onLimit }, o);
    expect(onLimit).toHaveBeenCalledTimes(1);
    expect(onLimit).toHaveBeenCalledWith(hit, "handoff");
  });

  it("calls onSuccess once on success", async () => {
    const { d } = setup({ ok: true, result: result() });
    const onSuccess = vi.fn();
    const onLimit = vi.fn();
    const r = await execHeadlessJson({ ...d, onSuccess, onLimit }, o);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith(99, "handoff");
    expect(onLimit).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: true, result: { sessionId: "s1" } });
  });

  it("onSuccess gets the time the run started, not when it ended", async () => {
    const { d } = setup({ ok: true, result: result() });
    let t = 10;
    const onSuccess = vi.fn();
    await execHeadlessJson({ ...d, now: () => t, run: async () => { t = 500; return { ok: true, result: result() }; }, onSuccess }, o);
    expect(onSuccess).toHaveBeenCalledWith(10, "handoff");
  });

  it("a throwing onLimit does not change the result", async () => {
    const { d } = setup(limited);
    const log = vi.fn();
    const r = await execHeadlessJson({ ...d, log, onLimit: () => { throw new Error("x"); } }, o);
    expect(r).toMatchObject({ ok: false, reason: "rate_limited", limit: hit });
    expect(log.mock.calls.some((c) => String(c[0]).includes("onLimit threw"))).toBe(true);
    const s = setup({ ok: true, result: result() });
    const log2 = vi.fn();
    expect(await execHeadlessJson({ ...s.d, log: log2, onSuccess: () => { throw new Error("y"); } }, o)).toMatchObject({ ok: true });
    expect(log2.mock.calls.some((c) => String(c[0]).includes("onSuccess threw"))).toBe(true);
  });

  it("failure carries stderr, result and rawText", async () => {
    const { d } = setup(limited);
    const r = await execHeadlessJson(d, o);
    expect(r).toMatchObject({ ok: false, stderr: "err", rawText: "raw", result: { sessionId: "s1" } });
    const t = await execHeadlessJson(setup({ ok: false, reason: "timeout", message: "x", result: null, limit: null, stderr: "" }).d, o);
    expect(t).toMatchObject({ ok: false, rawText: null, result: null, limit: null });
  });
});

describe("jobOf", () => {
  it("strips a trailing ticket key or number", () => {
    expect(jobOf("handoff BTL-1")).toBe("handoff");
    expect(jobOf("feature summary 3")).toBe("feature summary");
    expect(jobOf("stuck judge")).toBe("stuck judge");
  });
});

describe("execHeadlessJson models and cost", () => {
  function runner(runs: () => HeadlessOutcome) {
    const argv: string[][] = [];
    const reports: unknown[] = [];
    const d: HeadlessExecDeps = {
      run: async (spec) => {
        argv.push(spec.args);
        return runs();
      },
      ready: async () => undefined,
      claude: () => ({ path: "/bin/claude", pathValue: "/p" }),
      baseEnv: {}, sessions: new SessionsRepo(memDb()), now: () => 1000, newRunId: () => "r",
      onUsage: (u) => reports.push(u),
    };
    return { d, argv, reports };
  }
  const lo = { task: "comment_classify" as const, label: "comments", args: ["-p", "--output-format", "json"], prompt: "p", cwd: "/r" };

  it("each task uses its own model, and the usage row carries the task and this run's cost", async () => {
    const { d, argv, reports } = runner(() => ({ ok: true, result: result() }));
    await execHeadlessJson(d, { ...lo, task: "needs_you" });
    await execHeadlessJson(d, { ...lo, task: "handoff_refresh" });
    await execHeadlessJson(d, lo);
    await execHeadlessJson(d, { ...o, args: ["-p"], sessionModel: "opus" });
    expect(argv).toEqual([
      ["-p", "--model", "haiku", "--output-format", "json"],
      ["-p", "--model", "sonnet", "--output-format", "json"],
      ["-p", "--output-format", "json"],
      ["-p", "--model", "opus"],
    ]);
    expect(reports[0]).toEqual({ runId: "r", label: "comments", at: 1000, model: "claude-sonnet-5-5", usage: USAGE, task: "needs_you", costUsd: 0 });
  });

  it("claude without --model: no --model is passed", async () => {
    const { d, argv } = runner(() => ({ ok: true, result: result() }));
    await execHeadlessJson({ ...d, modelFlag: () => false }, { ...lo, task: "needs_you" });
    expect(argv).toEqual([["-p", "--output-format", "json"]]);
  });

  // BTL-239：--resume X --fork-session 时 CLI 的 total_cost_usd 带着 X 以前的全部花费，用量行要记的是这一轮自己的：
  // 跟分叉讨论一样取 T1 − X 存下的累计（base，起跑前读、跑完核对没变）；用不上就不记金额（用量页按价格表估），绝不记累计，也不把份额约数当准数记。
  describe("a forked run (handoff, feature summary)", () => {
    const args = ["-p", "--resume", "dev-1", "--fork-session", "--output-format", "json"];
    const devBase = { totalUsd: 4, weight: cumulativeWeight(DEV_BASE_MODEL_USAGE)! };
    const fork = parseClaudeJson(JSON.stringify(FORK_OPUS), args)!;
    const withBase = (bases: (CostBase | null)[]) => {
      const calls: string[] = [];
      const costBase = async (id: string) => {
        calls.push(id);
        return bases.length > 1 ? bases.shift()! : bases[0]!;
      };
      return { costBase, calls };
    };

    it("records T1 minus the dev session's saved total, read before the run and checked after", async () => {
      const { d, reports } = runner(() => ({ ok: true, result: fork }));
      const b = withBase([devBase]);
      await execHeadlessJson({ ...d, costBase: b.costBase }, { ...o, args, resumedId: "dev-1" });
      expect((reports[0] as { costUsd: number }).costUsd).toBeCloseTo(0.3, 9);
      expect(b.calls).toEqual(["dev-1", "dev-1"]);
    });
    it("the real CLI's numbers: a fork taken after t3 records F1 − T3, never the cumulative", async () => {
      const f1 = parseClaudeJson(JSON.stringify(F1), args)!;
      const { d, reports } = runner(() => ({ ok: true, result: f1 }));
      const b = withBase([{ totalUsd: T3.total_cost_usd, weight: cumulativeWeight(T3.modelUsage)! }]);
      await execHeadlessJson({ ...d, costBase: b.costBase }, { ...o, args, resumedId: "dev-1" });
      expect((reports[0] as { costUsd: number }).costUsd).toBeCloseTo(F1.total_cost_usd - T3.total_cost_usd, 12);
    });
    it("no saved total (no transcript, no cost-state line): no amount, not the share split", async () => {
      const { d, reports } = runner(() => ({ ok: true, result: fork }));
      await execHeadlessJson({ ...d, costBase: withBase([null]).costBase }, { ...o, args, resumedId: "dev-1" });
      expect(reports[0]).toMatchObject({ costUsd: null });
    });
    it("the saved total changed during the run (the dev session exited): no amount", async () => {
      const { d, reports } = runner(() => ({ ok: true, result: fork }));
      const b = withBase([devBase, { totalUsd: 4.2, weight: devBase.weight + 1 }]);
      await execHeadlessJson({ ...d, costBase: b.costBase }, { ...o, args, resumedId: "dev-1" });
      expect(reports[0]).toMatchObject({ costUsd: null });
    });
    it("reading the saved total throws: logged, no amount, the run itself is unaffected", async () => {
      const { d, reports } = runner(() => ({ ok: true, result: fork }));
      const log = vi.fn();
      const r = await execHeadlessJson({ ...d, log, costBase: async () => { throw new Error("EACCES"); } }, { ...o, args, resumedId: "dev-1" });
      expect(r.ok).toBe(true);
      expect(reports[0]).toMatchObject({ costUsd: null });
      expect(log).toHaveBeenCalledWith(expect.stringContaining("cost base"), expect.any(Error));
    });
    it("no costBase wired: no amount", async () => {
      const { d, reports } = runner(() => ({ ok: true, result: fork }));
      await execHeadlessJson(d, { ...o, args, resumedId: "dev-1" });
      expect(reports[0]).toMatchObject({ costUsd: null });
    });
    it("no modelUsage to check the base against: no amount", async () => {
      const { d, reports } = runner(() => ({ ok: true, result: result({ costUsd: 5 }) }));
      await execHeadlessJson({ ...d, costBase: withBase([devBase]).costBase }, { ...o, args, resumedId: "dev-1" });
      expect(reports[0]).toMatchObject({ costUsd: null });
    });
    it("a failed forked run is recorded the same way", async () => {
      const failed = { ...fork, isError: true };
      const { d, reports } = runner(() => ({ ok: false, reason: "claude_error", message: "x", limit: null, stderr: "", result: failed }));
      await execHeadlessJson({ ...d, costBase: withBase([devBase]).costBase }, { ...o, args, resumedId: "dev-1" });
      expect((reports[0] as { costUsd: number }).costUsd).toBeCloseTo(0.3, 9);
    });
  });
  it("a fresh run's total is this run's cost and is recorded as is; no saved total is read", async () => {
    const args = ["-p", "--output-format", "json"];
    const fresh = parseClaudeJson(JSON.stringify(T1), args)!;
    const { d, reports } = runner(() => ({ ok: true, result: fresh }));
    const costBase = vi.fn(async () => null);
    await execHeadlessJson({ ...d, costBase }, { ...lo, args });
    expect((reports[0] as { costUsd: number }).costUsd).toBe(T1.total_cost_usd);
    expect(costBase).not.toHaveBeenCalled();
  });

  it("a limit goes to the account-wide hooks and nothing retries", async () => {
    const limited: HeadlessOutcome = { ok: false, reason: "rate_limited", message: "m", result: result({ isError: true }), limit: { kind: "rate_limit", resetsAt: null, message: "x" }, stderr: "" };
    const { d, argv } = runner(() => limited);
    const onLimit = vi.fn();
    const r = await execHeadlessJson({ ...d, onLimit }, lo);
    expect(argv).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(onLimit).toHaveBeenCalledWith(expect.objectContaining({ kind: "rate_limit" }), "comments");
  });

  it("withModel puts --model after -p and drops stale flags", () => {
    expect(withModel(["-p", "--model", "old", "--x"], "new")).toEqual(["-p", "--model", "new", "--x"]);
    expect(withModel(["-p", "--x"], null)).toEqual(["-p", "--x"]);
  });
});

describe("execHeadlessJson and the default model (BTL-311)", () => {
  const modelOf = async (def: string, task: "handoff" | "needs_you", sessionModel?: string) => {
    const { d } = setup({ ok: true, result: result() });
    const run = vi.fn(d.run);
    await execHeadlessJson({ ...d, run, capModel: (m) => capModel(m, def) }, { ...o, task, sessionModel, args: ["-p"] });
    const args = (run.mock.calls[0]![0] as { args: string[] }).args;
    return args.includes("--model") ? args[args.indexOf("--model") + 1] : null;
  };

  it("keeps each call's own tier but never goes above the default", async () => {
    expect(await modelOf("sonnet", "needs_you")).toBe("haiku");
    expect(await modelOf("sonnet", "handoff", "opus")).toBe("sonnet");
    expect(await modelOf("sonnet", "handoff")).toBe("sonnet");
    expect(await modelOf("", "handoff")).toBeNull();
  });
});
