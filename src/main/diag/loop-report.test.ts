import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptLoopReport, eldOf, isLoopReport, LoopMonitor, LOOP_REPORT, startLoopReporter, type LoopReportMessage } from "./loop-report";
import { PerfStats, setPerfStats } from "./perf-stats";

afterEach(() => {
  vi.useRealTimers();
  setPerfStats(null);
});

const hist = (count: number, p50ns: number, p99ns: number, maxNs: number) => ({
  count, max: maxNs, percentile: (p: number) => (p >= 99 ? p99ns : p50ns), reset: vi.fn(), enable: vi.fn(), disable: vi.fn(),
});

describe("eldOf", () => {
  it("turns a histogram into milliseconds without the sampling interval, and null when it saw nothing", () => {
    expect(eldOf(hist(10, 21e6, 120e6, 520e6), 20)).toEqual({ p50: 1, p99: 100, max: 500 });
    expect(eldOf(hist(0, 1, 1, 1), 20)).toBeNull();
    expect(eldOf(null, 20)).toBeNull();
  });
});

describe("LoopMonitor (BTL-309: any process or worker)", () => {
  it("rolls a window of its event-loop delay and blocks, then starts over", () => {
    let t = 1000;
    const h = hist(5, 22e6, 60e6, 300e6);
    const m = new LoopMonitor({ now: () => t, histogram: () => h });
    m.block({ ms: 250, doing: "db.query", span: null });
    t = 61_000;
    const w = m.roll();
    expect(w).toMatchObject({ start: 1000, end: 61_000, eld: { p50: 2, p99: 40, max: 280 }, blocks: { n: 1, maxMs: 250 } });
    expect(h.reset).toHaveBeenCalled();
    t = 121_000;
    expect(m.roll().blocks).toBeUndefined();
    m.stop();
    expect(h.disable).toHaveBeenCalled();
  });

  it("still reports blocks where the histogram is not available", () => {
    const m = new LoopMonitor({ now: () => 0, histogram: () => {
      throw new Error("no perf_hooks here");
    } });
    m.block({ ms: 300, doing: null, span: null });
    expect(m.roll()).toMatchObject({ eld: null, blocks: { n: 1 } });
  });
});

describe("startLoopReporter / acceptLoopReport", () => {
  it("posts one report a minute that the receiving side files under the process name", () => {
    vi.useFakeTimers();
    const posted: LoopReportMessage[] = [];
    const r = startLoopReporter({ name: "core", kind: "utility", post: (m) => void posted.push(m), histogram: () => hist(3, 21e6, 25e6, 30e6) });
    r.block({ ms: 400, doing: "tick.mailbox", span: null });
    vi.advanceTimersByTime(60_000);
    r.stop();
    vi.advanceTimersByTime(120_000);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: LOOP_REPORT, v: 1, name: "core", kind: "utility", eld: { p50: 1, p99: 5, max: 10 }, blocks: { n: 1, maxMs: 400 } });
    expect(isLoopReport(posted[0])).toBe(true);
    // 收的一方（主进程，或者把 worker 的报告转给主进程的核心进程）。
    const stats = new PerfStats({ now: () => 0, log: () => undefined, mode: "on" });
    setPerfStats(stats);
    expect(acceptLoopReport(JSON.parse(JSON.stringify(posted[0])))).toBe(true);
    expect(stats.roll(null).procs?.core).toMatchObject({ kind: "utility", eld: { p99: 5 }, blocks: { n: 1 } });
  });

  it("a post that throws (the parent went away) does not take the process down", () => {
    vi.useFakeTimers();
    const r = startLoopReporter({ name: "pool-1", kind: "worker", post: () => {
      throw new Error("port closed");
    }, histogram: () => hist(1, 1, 1, 1) });
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
    r.stop();
  });

  it("is a loop report only with the right envelope; without stats installed it is still swallowed", () => {
    expect(isLoopReport({ type: LOOP_REPORT, v: 1, name: "x", kind: "worker", start: 0, end: 0, eld: null })).toBe(true);
    for (const bad of [null, 1, "x", {}, { type: LOOP_REPORT }, { type: LOOP_REPORT, v: 2, name: "x", kind: "worker" }, { type: LOOP_REPORT, v: 1, name: 3, kind: "worker" }]) {
      expect(isLoopReport(bad)).toBe(false);
    }
    expect(acceptLoopReport({ type: LOOP_REPORT, v: 1, name: "x", kind: "worker", start: 0, end: 0, eld: null })).toBe(true);
  });
});
