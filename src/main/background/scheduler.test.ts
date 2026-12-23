import { describe, expect, it, vi } from "vitest";
import type { SpendLevel } from "../../shared/model-routing";
import { readBgSettings } from "./bg-settings";
import { fakeIdleSignal } from "./idle";
import { BackgroundScheduler, type BgQuota } from "./scheduler";
import { HIGH, LOW, LOW_PAIR, NORMAL, UNLISTED } from "./test-kinds.testkit";

const at = (h: number, m = 0) => new Date(2026, 10, 18, h, m).getTime();

function setup(o: { settings?: Record<string, string>; idleSeconds?: number; locked?: boolean; now?: number; level?: SpendLevel; maxRatio?: number | null; cost?: Set<string> } = {}) {
  const settings: Record<string, string> = { ...o.settings };
  const idle = fakeIdleSignal({ idleSeconds: o.idleSeconds ?? 0, locked: o.locked ?? false });
  let now = o.now ?? at(12);
  let level: SpendLevel = o.level ?? "ok";
  let maxRatio: number | null = o.maxRatio === undefined ? null : o.maxRatio;
  const cost = o.cost ?? new Set<string>();
  const quota: BgQuota = { level: () => level, maxRatio: () => maxRatio, until: () => at(23, 59) };
  const events: string[] = [];
  const s = new BackgroundScheduler({
    settings: () => readBgSettings({ get: (k) => settings[k] ?? "" }),
    setSetting: (k, v) => { settings[k] = v; },
    idle, quota: () => quota, costBlocked: (key) => cost.has(key), now: () => now,
    onEvent: (kind, refs) => events.push(`${kind}:${refs.kind}`), log: () => undefined,
    setInterval: () => 1, clearInterval: () => undefined,
  });
  s.start();
  return {
    s, idle, settings, events, cost,
    setNow: (t: number) => { now = t; },
    setLevel: (l: SpendLevel) => { level = l; },
    setRatio: (r: number | null) => { maxRatio = r; },
  };
}

describe("background scheduler gate", () => {
  it("lets everything run by default, like 2.1.0", () => {
    const { s } = setup();
    expect(s.gate(LOW_PAIR)).toEqual({ run: true });
    expect(s.gate(NORMAL)).toEqual({ run: true });
  });

  it("only-when-idle waits while the user is active and runs when idle or locked", () => {
    const t = setup({ settings: { bgWindow: "idle", bgIdleMinutes: "10" }, idleSeconds: 30 });
    expect(t.s.gate(LOW_PAIR)).toEqual({ run: false, reason: "user_active", until: null });
    t.idle.set({ idleSeconds: 600 });
    expect(t.s.gate(LOW_PAIR)).toEqual({ run: true });
    t.idle.set({ idleSeconds: 0, locked: true });
    expect(t.s.gate(LOW_PAIR)).toEqual({ run: true });
  });

  it("these-hours runs inside the hours and says when the next window starts", () => {
    const t = setup({ settings: { bgWindow: "hours", bgHours: "22:00-07:00" }, now: at(12) });
    expect(t.s.gate(LOW)).toEqual({ run: false, reason: "outside_hours", until: at(22) });
    t.setNow(at(23));
    expect(t.s.gate(LOW)).toEqual({ run: true });
  });

  it("idle-or-hours runs on either", () => {
    const t = setup({ settings: { bgWindow: "idle_or_hours", bgHours: "22:00-07:00" }, now: at(12), idleSeconds: 0 });
    expect(t.s.gate(LOW).run).toBe(false);
    t.idle.set({ idleSeconds: 3600 });
    expect(t.s.gate(LOW).run).toBe(true);
    t.idle.set({ idleSeconds: 0 });
    t.setNow(at(2));
    expect(t.s.gate(LOW).run).toBe(true);
  });

  it("does not hold high-priority or not-idle-eligible kinds to the window", () => {
    const t = setup({ settings: { bgWindow: "idle" }, idleSeconds: 0 });
    expect(t.s.gate("intake")).toEqual({ run: true });
    t.settings.bgKinds = JSON.stringify({ [LOW]: { priority: "high" } });
    expect(t.s.gate(LOW)).toEqual({ run: true });
  });

  it("uses a per-kind window over the global one", () => {
    const t = setup({ settings: { bgWindow: "anytime", bgKinds: JSON.stringify({ [LOW_PAIR]: { window: "idle" } }) }, idleSeconds: 0 });
    expect(t.s.gate(LOW_PAIR).run).toBe(false);
    expect(t.s.gate(NORMAL).run).toBe(true);
  });

  it("pause-first: soft stops low priority, hard stops normal too, high keeps running", () => {
    const t = setup({ level: "soft" });
    expect(t.s.gate(LOW_PAIR)).toEqual({ run: false, reason: "quota", until: at(23, 59) });
    expect(t.s.gate(NORMAL)).toEqual({ run: true });
    t.setLevel("hard");
    expect(t.s.gate(NORMAL).run).toBe(false);
    expect(t.s.gate("intake")).toEqual({ run: true });
  });

  it("downgrade-first: soft stops nothing, hard stops only low priority", () => {
    const t = setup({ settings: { bgQuotaOrder: "downgrade_first" }, level: "soft" });
    expect(t.s.gate(LOW_PAIR).run).toBe(true);
    t.setLevel("hard");
    expect(t.s.gate(LOW_PAIR).run).toBe(false);
    expect(t.s.gate(NORMAL).run).toBe(true);
  });

  it("plentiful quota lifts the window but not the quota or cost checks", () => {
    const t = setup({ settings: { bgWindow: "idle", bgPlentifulPercent: "30" }, idleSeconds: 0, maxRatio: 0.1 });
    expect(t.s.gate(LOW_PAIR).run).toBe(true);
    t.setRatio(0.5);
    expect(t.s.gate(LOW_PAIR).run).toBe(false);
    t.setRatio(null);
    expect(t.s.gate(LOW_PAIR).run).toBe(false);
  });

  it("manual pause and cost pause come first", () => {
    const t = setup({ cost: new Set(["T-1"]) });
    expect(t.s.gate(HIGH, { ticketKey: "T-1" })).toEqual({ run: false, reason: "cost", until: null });
    expect(t.s.gate(HIGH, { ticketKey: "T-2" })).toEqual({ run: true });
    t.s.setKindPaused(HIGH, true);
    expect(t.s.gate(HIGH, { ticketKey: "T-2" })).toEqual({ run: false, reason: "manual", until: null });
    expect(JSON.parse(t.settings.bgKinds)).toEqual({ [HIGH]: { paused: true } });
    t.s.setKindPaused(HIGH, false);
    expect(t.settings.bgKinds).toBe("");
  });
});

describe("background scheduler changes", () => {
  it("tells subscribers when a gate flips, and asks interruptible kinds to yield only in interrupt mode", () => {
    const t = setup({ settings: { bgWindow: "idle" }, idleSeconds: 3600 });
    const changed = vi.fn();
    const yielded = vi.fn();
    t.s.subscribe(changed);
    t.s.onYield(yielded);
    t.s.tick();
    expect(changed).not.toHaveBeenCalled();
    t.idle.set({ idleSeconds: 0 });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(yielded).not.toHaveBeenCalled();
    t.settings.bgYield = "interrupt";
    t.idle.set({ idleSeconds: 3600 });
    t.idle.set({ idleSeconds: 0 });
    expect(yielded).toHaveBeenCalledWith({ kinds: expect.arrayContaining([NORMAL, LOW_PAIR, LOW]) });
    expect(yielded.mock.calls[0][0].kinds).not.toContain("intake");
    expect(t.events).toContain(`yield:${LOW_PAIR}`);
    expect(t.events).toContain(`resume:${LOW_PAIR}`);
  });

  it("notices hours passing on the poll tick", () => {
    const t = setup({ settings: { bgWindow: "hours", bgHours: "22:00-07:00" }, now: at(21, 59) });
    const changed = vi.fn();
    t.s.subscribe(changed);
    t.s.tick();
    expect(changed).not.toHaveBeenCalled();
    t.setNow(at(22));
    t.s.tick();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("asks a ticket's tasks to yield when its background is cost-paused", () => {
    const t = setup();
    const yielded = vi.fn();
    t.s.onYield(yielded);
    t.s.yieldTicket("T-9");
    expect(yielded).toHaveBeenCalledWith({ ticketKey: "T-9" });
  });

  it("reports counts from registered sources in the status view", () => {
    const t = setup({ settings: { bgWindow: "idle" } });
    t.s.registerSource(() => ({ [LOW_PAIR]: { queued: 3, running: 1 } }));
    const v = t.s.status();
    const row = v.kinds.find((k) => k.kind === LOW_PAIR)!;
    expect(row).toMatchObject({ queued: 3, running: 1, window: "idle", priority: "low", gate: { run: false, reason: "user_active" } });
    expect(v.idle).toEqual({ idle: false, idleSeconds: 0, locked: false });
  });

  it("does not list a kind marked unlisted, so no row suggests the gate holds it (workstream R, L5)", () => {
    const kinds = setup().s.status().kinds.map((k) => k.kind);
    expect(kinds).not.toContain(UNLISTED);
    expect(kinds).toContain(NORMAL);
    expect(kinds).toContain("intake");
  });
});
