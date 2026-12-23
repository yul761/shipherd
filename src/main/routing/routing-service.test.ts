import { afterEach, describe, expect, it } from "vitest";
import type { RegistryModel, Tier } from "../../shared/model-routing";
import { classifyLimitDetailed } from "../claude/limits";
import { migrate } from "../db/database";
import { RoutingRepo } from "../db/routing-repo";
import { UsageRepo } from "../db/usage-repo";
import { memDb } from "../test-utils";
import { compileRules, setActiveRules } from "./rules";
import { RoutingService, parseEffort, parseMaxConcurrent, type ProbeOutcome, type RoutingSettings } from "./routing-service";

const reg = (name: string, tier: Tier, over: Partial<RegistryModel> = {}): RegistryModel => ({
  name, tier, enabled: true, account: "default", priceIn: null, priceOut: null, note: "", ...over,
});

function setup(models: RegistryModel[] = [], settings: Partial<RoutingSettings> = {}) {
  const db = memDb();
  migrate(db);
  const repo = new RoutingRepo(db);
  for (const m of models) repo.upsertModel(m);
  const usage = new UsageRepo(db);
  let now = Date.UTC(2026, 10, 17, 12);
  const probes: string[] = [];
  let probeResult: ProbeOutcome = { ok: true };
  const s = new RoutingService({
    repo, usage, now: () => now,
    settings: () => ({ quotas: "", thresholds: "70,90", periodStartDay: 1, effort: "", maxConcurrent: "", autoSwitch: false, ...settings }),
    flags: () => ({ model: true, effort: true }),
    probe: async (m) => {
      probes.push(m);
      return probeResult;
    },
    setTimer: () => 0, clearTimer: () => undefined,
  });
  return { s, repo, usage, probes, setProbe: (r: ProbeOutcome) => void (probeResult = r), tick: (ms: number) => void (now += ms), now: () => now };
}

afterEach(() => setActiveRules(compileRules([])));

describe("RoutingService", () => {
  it("unconfigured: legacy plans, generic signals only recorded", () => {
    const { s, repo } = setup();
    expect(s.configured()).toBe(false);
    expect(s.plan("needs_you")).toMatchObject({ mode: "legacy", model: "haiku" });
    expect(s.onFailure(null, "API Error: 402 Payment Required", 402, "needs_you")).toBeNull();
    expect(repo.unrecognized()).toHaveLength(1);
    expect(s.lessonsBlockedUntil()).toBeNull();
  });

  it("an unknown error: suspected → listed → confirmed → recognised next time (acceptance 2)", async () => {
    const { s, repo } = setup([reg("M1", "mid"), reg("M2", "mid")]);
    const text = "Gateway: team allotment exhausted for org 42 (billing)";
    expect(classifyLimitDetailed({ text, apiStatus: null, now: 0 })).toBeNull();
    const hit = s.onFailure("M1", text, null, "lesson_analyze");
    expect(hit).toMatchObject({ kind: "usage_limit" });
    expect(s.health.get("M1")).toMatchObject({ state: "limited", suspected: true });
    const [u] = repo.unrecognized();
    expect(u).toMatchObject({ status: "open", signal: "generic", models: ["M1"] });
    expect(await s.act({ op: "confirmError", id: u!.id, category: "usage_limit", accountLevel: true })).toBeNull();
    expect(classifyLimitDetailed({ text: "Gateway: team allotment exhausted for org 7 (billing)", apiStatus: null, now: 0 })).toMatchObject({
      ruleId: `learned:${u!.id}`, accountLevel: true, hit: { kind: "usage_limit" },
    });
    expect(s.view().rules.some((r) => r.source === "learned")).toBe(true);
  });

  it("correlated: the same model failing three times while another succeeds", () => {
    const { s, repo, tick } = setup([reg("M1", "mid"), reg("M2", "mid")]);
    const text = "something odd happened";
    expect(s.onFailure("M1", text, null, "lesson_analyze")).toBeNull();
    tick(10);
    s.onSuccess("M2", Date.now());
    tick(10);
    expect(s.onFailure("M1", text, null, "lesson_analyze")).toBeNull();
    expect(s.onFailure("M1", text, null, "lesson_analyze")).toMatchObject({ kind: "usage_limit" });
    expect(repo.unrecognized()[0]).toMatchObject({ signal: "correlated" });
  });

  it("dismissing clears the suspicion and stops the signal for that error", async () => {
    const { s, repo } = setup([reg("M1", "mid")]);
    const text = "billing hiccup at the proxy";
    s.onFailure("M1", text, null, null);
    expect(s.health.usable("M1")).toBe(false);
    await s.act({ op: "dismissError", id: repo.unrecognized()[0]!.id });
    expect(s.health.usable("M1")).toBe(true);
    expect(s.onFailure("M1", text, null, null)).toBeNull();
    expect(s.health.usable("M1")).toBe(true);
  });

  it("dismissing one error leaves a suspicion raised by a different error", async () => {
    const { s, repo, tick } = setup([reg("M1", "mid")]);
    s.onFailure("M1", "billing hiccup at the proxy", null, null);
    tick(1000);
    s.onFailure("M1", "API Error: 402 credits gone", null, null);
    const first = repo.unrecognized().find((u) => u.sample.startsWith("billing"))!;
    await s.act({ op: "dismissError", id: first.id });
    expect(s.health.usable("M1")).toBe(false);
  });

  it("account-level limits mark same-account models of the same or a higher tier", () => {
    const { s } = setup([reg("H", "high"), reg("M", "mid"), reg("L", "low"), reg("X", "high", { account: "other" })]);
    const marked = s.onLimit("M", { kind: "usage_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: true });
    expect(marked.sort()).toEqual(["H", "M"]);
    expect(s.health.usable("L")).toBe(true);
    expect(s.health.usable("X")).toBe(true);
    s.onLimit("L", { kind: "rate_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    expect(s.health.usable("M")).toBe(false);
  });

  it("lessons gate closes only when lesson_analyze can run nowhere", () => {
    const { s } = setup([reg("M", "mid"), reg("L", "low")]);
    s.onLimit("M", { kind: "rate_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    expect(s.lessonsBlockedUntil()).toBeNull();
    s.onLimit("L", { kind: "rate_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    expect(s.lessonsBlockedUntil()).not.toBeNull();
  });

  it("Now-page attention: limited models and fallbacks in the last hour, only when configured", () => {
    expect(setup().s.attention()).toBeNull();
    const { s, tick } = setup([reg("H", "high"), reg("M", "mid")]);
    expect(s.attention()).toBeNull();
    s.event("fallback", { task: "pr_brief", model: "H", toModel: "M" });
    tick(2 * 3_600_000);
    s.event("fallback", { task: "pr_brief", model: "H", toModel: "M" });
    s.onLimit("H", { kind: "rate_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    expect(s.attention()).toEqual({ limited: ["H"], fallbacks: 1 });
  });

  it("automatic probes only for registered, enabled models; removing a model clears its health", async () => {
    const db = memDb();
    migrate(db);
    const repo = new RoutingRepo(db);
    repo.upsertModel(reg("M", "mid"));
    repo.upsertModel(reg("GONE", "mid", { enabled: false }));
    const timers: (() => void)[] = [];
    const probes: string[] = [];
    let now = 0;
    const s = new RoutingService({
      repo, usage: new UsageRepo(db), now: () => now,
      settings: () => ({ quotas: "", thresholds: "70,90", periodStartDay: 1, effort: "", maxConcurrent: "", autoSwitch: false }),
      flags: () => ({ model: true, effort: true }),
      probe: async (m) => {
        probes.push(m);
        return { ok: true };
      },
      setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: () => undefined,
    });
    s.onLimit("M", { kind: "model_unavailable", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    s.onLimit("GONE", { kind: "model_unavailable", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    now = 2 * 3_600_000;
    for (const t of timers.splice(0)) t();
    await new Promise((r) => setTimeout(r, 0));
    expect(probes).toEqual(["M"]);
    expect(s.health.get("GONE").state).toBe("ok");
    expect([s.knows("GONE"), s.registered("GONE"), s.registered("NOPE")]).toEqual([false, true, false]);
    s.onLimit("M", { kind: "rate_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    await s.act({ op: "removeModel", name: "M" });
    expect(s.health.get("M").state).toBe("ok");
  });

  it("a quota wait wakes up when the period ends", () => {
    const db = memDb();
    migrate(db);
    const repo = new RoutingRepo(db);
    repo.upsertModel(reg("M", "mid"));
    const usage = new UsageRepo(db);
    let now = Date.UTC(2026, 10, 30, 12);
    usage.record([{ messageId: "a", at: now - 1000, sessionId: null, agentId: null, source: "headless", job: "lessons", model: "M", task: "lesson_analyze", input: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 1, context: 0, costUsd: 50 }]);
    const timers: { fn: () => void; ms: number }[] = [];
    let changes = 0;
    const s = new RoutingService({
      repo, usage, now: () => now,
      settings: () => ({ quotas: JSON.stringify([{ target: "model:M", unit: "usd", monthly: 10 }]), thresholds: "70,90", periodStartDay: 1, effort: "", maxConcurrent: "", autoSwitch: false }),
      flags: () => ({ model: true, effort: true }),
      probe: async () => ({ ok: true }),
      setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimer: () => undefined,
      onChange: () => void changes++,
    });
    const end = s.spend().periodEnd; // 周期按本地时间算
    expect(s.plan("lesson_analyze")).toMatchObject({ mode: "wait", until: end });
    const t = timers.at(-1)!;
    expect(t.ms).toBeLessThanOrEqual(86_400_000);
    now = end + 2_000;
    const before = changes;
    t.fn();
    expect(changes).toBeGreaterThan(before);
    expect(s.plan("lesson_analyze")).toMatchObject({ mode: "routed" });
  });

  it("manual probe recovers a model", async () => {
    const { s, probes } = setup([reg("M", "mid")]);
    s.onLimit("M", { kind: "rate_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    await s.act({ op: "probe", model: "M" });
    expect(probes).toEqual(["M"]);
    expect(s.health.usable("M")).toBe(true);
    expect(s.view().events.map((e) => e.kind)).toContain("probe_ok");
  });

  it("session models: tiers, names, old aliases, next healthy, refusal", () => {
    const none = setup().s;
    expect(none.sessionModel("high")).toMatchObject({ ok: true, model: "opus" });
    expect(none.sessionModel("sonnet")).toMatchObject({ ok: true, model: "sonnet" });
    expect(none.sessionModel("claude-whatever-9")).toMatchObject({ ok: true, model: "claude-whatever-9" });
    expect(none.sessionModel("bad name!")).toMatchObject({ ok: false });

    const { s } = setup([reg("H1", "high"), reg("H2", "high"), reg("M1", "mid")]);
    expect(s.sessionModel("high")).toMatchObject({ ok: true, model: "H1", note: "routed" });
    s.onLimit("H1", { kind: "rate_limit", resetsAt: null, message: "x" }, { task: null, accountLevel: false });
    expect(s.sessionModel("high")).toMatchObject({ model: "H2", note: "next_healthy" });
    expect(s.sessionModel("H1")).toMatchObject({ model: "H2", note: "next_healthy" });
    expect(s.sessionModel("opus")).toMatchObject({ ok: true, model: "opus", note: "legacy" });
    expect(s.sessionModel("nope-model")).toMatchObject({ ok: false });
    expect(s.nextModel("H1")).toBe("H2");
    expect(s.nextModel("M1")).toBeNull();
  });

  it("without --model support the session gets no model flag", () => {
    const db = memDb();
    migrate(db);
    const s = new RoutingService({
      repo: new RoutingRepo(db), usage: new UsageRepo(db), now: () => 0, probe: async () => ({ ok: true }),
      settings: () => ({ quotas: "", thresholds: "", periodStartDay: 1, effort: "", maxConcurrent: "", autoSwitch: false }),
      flags: () => ({ model: false, effort: false }), setTimer: () => 0, clearTimer: () => undefined,
    });
    expect(s.sessionModel("high")).toMatchObject({ ok: true, model: null, note: "no_flag" });
    expect(s.effortFor("needs_you", "low")).toBeNull();
    expect(s.effortFor("model_probe", null)).toBeNull();
  });

  it("unconfigured, falls back from a full model name too", () => {
    const { s } = setup();
    expect(s.nextModel("claude-sonnet-5-5")).toBe("haiku");
    expect(s.nextModel("claude-opus-5-5")).toBe("sonnet");
    expect(s.nextModel("sonnet[1m]")).toBe("haiku");
    expect(s.nextModel("my-own-model")).toBeNull();
  });

  it("validates settings-page actions", async () => {
    const { s } = setup();
    expect(await s.act({ op: "addModel", model: reg("bad name", "high") })).not.toBeNull();
    expect(await s.act({ op: "addModel", model: reg("ok-1", "high") })).toBeNull();
    expect(await s.act({ op: "addModel", model: reg("ok-1", "high") })).not.toBeNull();
    expect(s.configured()).toBe(true);
    expect(await s.act({ op: "addRule", rule: { kind: "regex", pattern: "(", category: "usage_limit", accountLevel: false, note: "" } })).not.toBeNull();
    expect(await s.act({ op: "addRule", rule: { kind: "regex", pattern: "seat cap", category: "usage_limit", accountLevel: true, note: "" } })).toBeNull();
    expect(classifyLimitDetailed({ text: "seat cap hit", apiStatus: null, now: 0 })?.accountLevel).toBe(true);
    expect(await s.act({ op: "toggleRule", id: "builtin:overloaded", enabled: false })).toBeNull();
    expect(classifyLimitDetailed({ text: "overloaded_error", apiStatus: null, now: 0 })).toBeNull();
    expect(await s.act({ op: "removeRule", id: "builtin:overloaded" })).not.toBeNull();
  });

  it("effort and concurrency settings", async () => {
    expect(parseEffort('{"needs_you":"low","high":"max","bogus":"low","mid":"ultra"}')).toEqual({ needs_you: "low", high: "max" });
    expect(parseMaxConcurrent('{"high":1,"mid":0,"low":2.5}')).toEqual({ high: 1 });
    const { s } = setup([], { effort: '{"needs_you":"low","mid":"medium"}', maxConcurrent: '{"high":1}' });
    expect(s.effortFor("needs_you", "low")).toBe("low");
    expect(s.effortFor("pr_brief", "mid")).toBe("medium");
    expect(s.effortFor("model_probe", null)).toBe("low");
    const r1 = await s.acquire("high");
    let second = false;
    const p = s.acquire("high").then((r) => {
      second = true;
      return r;
    });
    await Promise.resolve();
    expect(second).toBe(false);
    r1();
    (await p)();
    expect(second).toBe(true);
  });
});

describe("RoutingService.plan minLevel (workstream L)", () => {
  it("treats only the requested tier as soft, so fallback tasks step down one tier", () => {
    const { s } = setup([reg("H1", "high"), reg("M1", "mid"), reg("L1", "low")]);
    expect(s.plan("lesson_analyze")).toMatchObject({ mode: "routed", candidates: [{ model: "M1" }, { model: "L1" }] });
    const p = s.plan("lesson_analyze", { minLevel: "soft" });
    expect(p).toMatchObject({ mode: "routed", requestedTier: "mid" });
    expect(p.mode === "routed" && p.candidates.map((c) => c.model)).toEqual(["L1"]);
  });

  it("keeps the plain plan when stepping down would leave nothing to run", () => {
    const { s } = setup([reg("L1", "low")]);
    expect(s.plan("needs_you", { minLevel: "soft" })).toMatchObject({ mode: "routed", candidates: [{ model: "L1" }] });
  });
  it("without a registry: full model names step down the ladder, skipping limited ones (BTL-312)", () => {
    const { s } = setup();
    expect(s.nextModel("claude-opus-5-6")).toBe("sonnet");
    expect(s.nextModel("claude-fable-5-2")).toBe("opus");
    expect(s.nextModel(null)).toBe("sonnet");
    expect(s.nextModel("some-gateway-model")).toBeNull();
    s.onSessionLimit("claude-sonnet-5-6", { kind: "usage_limit", resetsAt: null, message: "You've hit your Sonnet limit" }, false);
    expect(s.nextModel("claude-opus-5-6")).toBe("haiku");
    s.onSessionLimit("haiku", { kind: "usage_limit", resetsAt: null, message: "You've hit your Haiku limit" }, false);
    expect(s.nextModel("claude-opus-5-6")).toBeNull();
  });

  it("with a registry: a full name is matched to its entry before stepping down (BTL-312)", () => {
    const { s } = setup([reg("opus", "high"), reg("sonnet", "mid")]);
    expect(s.nextModel("claude-opus-5-6")).toBe("sonnet");
  });
});
