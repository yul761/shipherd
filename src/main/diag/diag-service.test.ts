import { afterEach, describe, expect, it } from "vitest";
import { DiagService } from "./diag-service";
import { perfStats } from "./perf-stats";
import { acceptLoopReport, LOOP_REPORT } from "./loop-report";

const info = () => ({
  version: "0", versions: {}, platform: "darwin", arch: "arm64", osRelease: "x", cpus: { model: "m", count: 1 },
  memory: { totalMb: 1, freeMb: 1 }, appMetrics: [], mainMemory: {},
});

let svc: DiagService | null = null;
afterEach(() => {
  svc?.stop();
  svc = null;
});

describe("DiagService", () => {
  it("off mode records nothing and installs no global stats", () => {
    svc = new DiagService({ mode: "off", now: () => 0, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined });
    svc.start();
    svc.send("state:changed", []);
    expect(svc.snapshot()).toBeNull();
    expect(perfStats()).toBeNull();
  });

  it("counts pty:data bytes from the data argument", () => {
    svc = new DiagService({ mode: "on", now: () => 0, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined });
    svc.start();
    svc.send("pty:data", ["t1", "abcd"]);
    svc.send("state:changed", [{ scopes: ["data"] }]);
    expect(svc.snapshot()?.current.sends).toEqual({ "pty:data": { n: 1, bytes: 4 }, "state:changed": { n: 1, bytes: 0 } });
    expect(perfStats()).toBe(svc.stats);
  });

  it("export writes JSON to the picked path, and a cancel writes nothing", async () => {
    const written: Array<[string, string]> = [];
    let pick: string | null = null;
    svc = new DiagService({ mode: "on", now: () => 0, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => pick, writeFile: async (p, t) => void written.push([p, t]) });
    expect(await svc.export()).toBeNull();
    expect(written).toHaveLength(0);
    pick = "/x/diag.json";
    expect(await svc.export()).toBe("/x/diag.json");
    expect(JSON.parse(written[0][1]).kind).toBe("shipherd-diagnostics");
  });

  it("the exported file carries the renderer's crash / hang records (BTL-262), also in off mode", async () => {
    const written: string[] = [];
    const events = [{ at: "2026-11-23T00:00:00.000Z", kind: "gone", reason: "oom", exitCode: -536870904, action: "reload" }];
    svc = new DiagService({ mode: "off", now: () => 0, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => "/x.json", writeFile: async (_p, t) => void written.push(t), rendererEvents: () => events });
    await svc.export();
    expect(JSON.parse(written[0]).renderer).toEqual({ events });
  });

  it("the exported file carries the mailbox's state read at export time (BTL-279)", async () => {
    const written: string[] = [];
    let state = { queued: [{ id: "m1" }] };
    svc = new DiagService({ mode: "off", now: () => 0, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => "/x.json", writeFile: async (_p, t) => void written.push(t), mailbox: () => state });
    state = { queued: [{ id: "m2" }] };
    await svc.export();
    expect(JSON.parse(written[0]).mailbox).toEqual({ queued: [{ id: "m2" }] });
  });
});

describe("DiagService measure", () => {
  it("snapshot(true) starts a fresh measurement of sends", () => {
    let t = 0;
    svc = new DiagService({ mode: "on", now: () => t, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined });
    svc.start();
    svc.send("state:changed", []);
    svc.snapshot(true);
    t = 5000;
    svc.send("state:changed", []);
    svc.send("state:changed", []);
    const m = svc.snapshot()!.measure;
    expect(m.sinceMs).toBe(5000);
    expect(m.sends["state:changed"].n).toBe(2);
  });
});

describe("DiagService measure: invokes and CPU", () => {
  it("counts invokes and CPU seconds since the last reset", () => {
    let cpu = { Browser: 1, Tab: 2 };
    svc = new DiagService({ mode: "on", now: () => 0, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined, cpuTimes: () => cpu });
    svc.start();
    svc.invoke("a", 3);
    svc.snapshot(true);
    svc.invoke("a", 4);
    svc.invoke("b", 6);
    cpu = { Browser: 1.5, Tab: 4.25 };
    const m = svc.snapshot()!.measure;
    expect(m.invokes).toEqual({ n: 2, totalMs: 10 });
    expect(m.cpuSec).toEqual({ Browser: 0.5, Tab: 2.25 });
    expect(svc.snapshot()!.current.invokes.a.n).toBe(2);
  });
});

// BTL-299：每个窗口写进 perf-YYYY-MM-DD.jsonl；系统睡眠、整个进程被停的时间不算进事件循环延迟。
describe("DiagService: perf log and sleep (BTL-299)", () => {
  const block = (ms: number) => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      // 占住事件循环。
    }
  };
  const tick = () => new Promise((r) => setTimeout(r, 60));

  it("appends every rolled window with a system sample to the perf log", () => {
    const records: unknown[] = [];
    let t = 1000;
    svc = new DiagService({ mode: "on", now: () => t, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined, perfLog: (r) => void records.push(r), sample: () => ({ freeMb: 512 }) });
    svc.start();
    svc.send("state:changed", []);
    t = 61_000;
    svc.roll();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ start: 1000, end: 61_000, sends: { "state:changed": { n: 1, bytes: 0 } }, sys: { freeMb: 512 } });
  });

  it("pause() with no system sleep reported marks the window and keeps the event-loop evidence (it may be the OS starving the process)", async () => {
    const lines: string[] = [];
    svc = new DiagService({ mode: "on", now: () => 0, log: (l) => void lines.push(l), logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined });
    svc.start();
    await tick();
    block(400);
    await tick();
    svc.pause(20_000);
    const w = svc.stats!.roll(svc.snapshot()!.eld);
    expect(w.eld?.max ?? 0).toBeGreaterThan(300);
    expect(w.paused).toEqual({ ms: 20_000, n: 1 });
    expect(lines.filter((l) => /^perf: the whole app stopped for 20s, the watchdog thread too, with no system sleep reported/.test(l))).toHaveLength(1);
  });

  it("one sleep is recorded once, whichever comes first: the watchdog's pause or powerMonitor's resume", () => {
    const records: Array<{ paused?: { ms: number; n: number } }> = [];
    const lines: string[] = [];
    let t = 0;
    svc = new DiagService({ mode: "on", now: () => t, log: (l) => void lines.push(l), logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined, perfLog: (r) => void records.push(r as (typeof records)[number]) });
    svc.start();
    // 先 resume、看门狗后报。
    t = 10_000;
    svc.suspend();
    t = 910_000;
    svc.resume();
    t = 910_400;
    svc.pause(900_400);
    // 看门狗先报（还没收到 resume）、resume 后到。
    t = 950_000;
    svc.suspend();
    t = 1_550_000;
    svc.pause(600_000);
    t = 1_550_200;
    svc.resume();
    t = 1_600_000;
    svc.roll();
    expect(records.map((r) => r.paused)).toEqual([undefined, { ms: 900_000, n: 1 }, { ms: 600_200, n: 1 }]);
    expect(lines.filter((l) => /no system sleep reported/.test(l))).toEqual([]);
  });

  it("a suspend that never gets its resume stops measuring for one window at most; the running window timer brings it back", () => {
    const records: unknown[] = [];
    const lines: string[] = [];
    let t = 0;
    svc = new DiagService({ mode: "on", now: () => t, log: (l) => void lines.push(l), logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined, perfLog: (r) => void records.push(r) });
    svc.start();
    t = 10_000;
    svc.suspend(); // 睡眠被否决：没有 resume
    expect(records).toHaveLength(1);
    t = 60_000;
    svc.roll();
    expect(records).toHaveLength(1);
    t = 120_000;
    svc.roll();
    expect(lines.some((l) => /^perf: measuring again 110s after the suspend: no resume event came/.test(l))).toBe(true);
    t = 180_000;
    svc.roll();
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ start: 120_000, end: 180_000 });
  });

  it("suspend() closes the window and stops measuring; resume() starts a fresh window without the asleep time", async () => {
    const records: Array<{ start: number; end: number; paused?: unknown; eld: { max: number } | null }> = [];
    const lines: string[] = [];
    let t = 0;
    svc = new DiagService({ mode: "on", now: () => t, log: (l) => void lines.push(l), logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined, perfLog: (r) => void records.push(r as (typeof records)[number]) });
    svc.start();
    t = 10_000;
    svc.suspend();
    expect(records).toHaveLength(1);
    expect(records[0].end).toBe(10_000);
    block(400); // 「睡着」的时候
    t = 910_000;
    svc.resume();
    expect(lines.some((l) => /^perf: system resumed after 900s asleep/.test(l))).toBe(true);
    await tick();
    t = 970_000;
    svc.roll();
    expect(records).toHaveLength(2);
    expect(records[1].start).toBe(910_000);
    expect(records[1].eld?.max ?? 0).toBeLessThan(300);
    expect(records[1].paused).toEqual({ ms: 900_000, n: 1 });
  });

  it("asks the watchdog to check for a whole-app pause before every roll", () => {
    const order: string[] = [];
    svc = new DiagService({ mode: "on", now: () => 0, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined, beforeRoll: () => void order.push("check"), perfLog: () => void order.push("log") });
    svc.start();
    svc.roll();
    expect(order).toEqual(["check", "log"]);
  });
});

describe("DiagService: blocks and other processes (BTL-309)", () => {
  const make = (t: { v: number }, records: unknown[]) =>
    new DiagService({ mode: "on", now: () => t.v, log: () => undefined, logFile: "/nope", info, pickSavePath: async () => null, writeFile: async () => undefined, perfLog: (r) => void records.push(r) });

  it("records main-thread blocks in the window, but not while asleep or for the gap a resume explains", () => {
    const t = { v: 0 };
    const records: Array<{ blocks?: { n: number; maxMs: number } }> = [];
    svc = make(t, records);
    svc.start();
    svc.block({ ms: 400, doing: "tick.mailbox", span: null });
    t.v = 10_000;
    svc.suspend();
    svc.block({ ms: 5_000, doing: null, span: null });
    t.v = 900_000;
    svc.resume();
    // 醒来后的第一次心跳：晚到的那一段就是睡眠。
    t.v = 900_100;
    svc.block({ ms: 890_000, doing: null, span: null });
    t.v = 930_000;
    svc.block({ ms: 300, doing: "ipc turn:board", span: null });
    t.v = 960_000;
    svc.roll();
    expect(records.map((r) => r.blocks && { n: r.blocks.n, maxMs: r.blocks.maxMs })).toEqual([{ n: 1, maxMs: 400 }, { n: 1, maxMs: 300 }]);
  });

  it("windows carry what other processes reported", () => {
    const t = { v: 0 };
    const records: Array<{ procs?: Record<string, unknown> }> = [];
    svc = make(t, records);
    svc.start();
    expect(acceptLoopReport({ type: LOOP_REPORT, v: 1, name: "core", kind: "utility", start: 0, end: 60_000, eld: { p50: 1, p99: 2, max: 3 } })).toBe(true);
    expect(acceptLoopReport({ type: "something-else" })).toBe(false);
    t.v = 60_000;
    svc.roll();
    expect(records[0].procs).toEqual({ core: { kind: "utility", eld: { p50: 1, p99: 2, max: 3 }, reports: 1 } });
  });

  it("a child's report whose window covers a system sleep is dropped", () => {
    const t = { v: 0 };
    const records: Array<{ procs?: Record<string, unknown> }> = [];
    svc = make(t, records);
    svc.start();
    t.v = 30_000;
    svc.suspend();
    expect(acceptLoopReport({ type: LOOP_REPORT, v: 1, name: "core", kind: "utility", start: 0, end: 40_000, eld: { p50: 1, p99: 2, max: 3 } })).toBe(true);
    t.v = 3_600_000;
    svc.resume();
    acceptLoopReport({ type: LOOP_REPORT, v: 1, name: "core", kind: "utility", start: 0, end: 3_600_010, eld: { p50: 1, p99: 3_500_000, max: 3_500_000 } });
    acceptLoopReport({ type: LOOP_REPORT, v: 1, name: "pool-1", kind: "worker", start: 3_600_200, end: 3_650_000, eld: { p50: 1, p99: 2, max: 3 } });
    t.v = 3_660_000;
    svc.roll();
    expect(Object.keys(records.at(-1)?.procs ?? {})).toEqual(["pool-1"]);
  });
});
