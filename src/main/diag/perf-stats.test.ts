import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { diagMode, LONG_SPAN_MIN_MS, PerfStats, perfActivity, perfOp, perfOpAsync, perfParts, perfTick, setActivitySink, setPerfStats, setSpanTracking, takeLongestSpan } from "./perf-stats";

function make(mode: "on" | "verbose" = "on") {
  let t = 0;
  const lines: string[] = [];
  const s = new PerfStats({ now: () => t, log: (l) => lines.push(l), mode });
  return { s, lines, at: (v: number) => (t = v) };
}

describe("diagMode", () => {
  it("is on by default, off with 0, verbose with verbose", () => {
    expect(diagMode({})).toBe("on");
    expect(diagMode({ SHIPHERD_PERF_DIAG: "0" })).toBe("off");
    expect(diagMode({ SHIPHERD_PERF_DIAG: "off" })).toBe("off");
    expect(diagMode({ SHIPHERD_PERF_DIAG: "verbose" })).toBe("verbose");
  });
});

describe("PerfStats", () => {
  it("counts sends per channel with bytes", () => {
    const { s } = make();
    s.send("state:changed");
    s.send("state:changed");
    s.send("pty:data", 100);
    s.send("pty:data", 50);
    expect(s.current().sends).toEqual({ "state:changed": { n: 2, bytes: 0 }, "pty:data": { n: 2, bytes: 150 } });
  });

  it("times invokes and logs a slow one once per channel per window", () => {
    const { s, lines } = make();
    s.invoke("turn:board", 5);
    s.invoke("turn:board", 30);
    s.invoke("turn:board", 40);
    expect(s.current().invokes["turn:board"]).toEqual({ n: 3, totalMs: 75, maxMs: 40 });
    expect(lines.filter((l) => l.includes("perf-slow: ipc turn:board"))).toHaveLength(1);
  });

  it("times ops and logs a slow one once per name per window", () => {
    const { s, lines } = make();
    s.op("findTranscript", 10);
    s.op("findTranscript", 80);
    s.op("findTranscript", 90);
    expect(s.current().ops.findTranscript).toEqual({ n: 3, totalMs: 180, maxMs: 90 });
    expect(lines.filter((l) => l.includes("perf-slow: op findTranscript"))).toHaveLength(1);
  });

  it("adds renderer reports up", () => {
    const { s } = make();
    s.renderer({ longTasks: 2, totalMs: 120, maxMs: 80, xterm: "webgl" });
    s.renderer({ longTasks: 1, totalMs: 60, maxMs: 60 });
    expect(s.current().renderer).toEqual({ longTasks: 3, totalMs: 180, maxMs: 80, xterm: "webgl" });
  });

  it("ignores malformed renderer reports", () => {
    const { s } = make();
    s.renderer({ longTasks: "x", totalMs: -1 } as never);
    s.renderer(null as never);
    expect(s.current().renderer).toEqual({ longTasks: 0, totalMs: 0, maxMs: 0, xterm: null });
  });

  it("roll closes the window into history, keeps at most keep windows, and starts a fresh one", () => {
    const { s, at } = make();
    for (let i = 0; i < 65; i++) {
      s.send("state:changed");
      at((i + 1) * 60_000);
      s.roll({ p50: 1, p99: 2, max: 3 });
    }
    const h = s.history();
    expect(h).toHaveLength(60);
    expect(h[h.length - 1].end).toBe(65 * 60_000);
    expect(h[h.length - 1].eld).toEqual({ p50: 1, p99: 2, max: 3 });
    expect(s.current().sends).toEqual({});
  });

  it("an idle window writes no perf line unless verbose", () => {
    const quiet = make();
    quiet.s.send("state:changed");
    quiet.s.roll({ p50: 1, p99: 10, max: 20 });
    expect(quiet.lines.filter((l) => l.startsWith("perf:"))).toHaveLength(0);

    const verbose = make("verbose");
    verbose.s.roll({ p50: 1, p99: 10, max: 20 });
    expect(verbose.lines.filter((l) => l.startsWith("perf:"))).toHaveLength(1);
  });

  it("a busy window writes one perf line with the numbers", () => {
    const { s, lines } = make();
    s.send("state:changed");
    s.send("pty:data", 2048);
    s.op("turn.board", 60);
    s.renderer({ longTasks: 1, totalMs: 70, maxMs: 70 });
    s.roll({ p50: 2, p99: 80, max: 120 });
    const line = lines.find((l) => l.startsWith("perf:"));
    expect(line).toContain("eld p50=2 p99=80 max=120");
    expect(line).toContain("state:changed=1");
    expect(line).toContain("pty:data=1/2KB");
    expect(line).toContain("turn.board n=1 t=60 max=60");
    expect(line).toContain("longtask n=1 t=70 max=70");
  });

  it("windows with a high event loop p99 alone count as busy", () => {
    const { s, lines } = make();
    s.roll({ p50: 2, p99: 60, max: 70 });
    expect(lines.filter((l) => l.startsWith("perf:"))).toHaveLength(1);
  });
});

describe("perfOp", () => {
  it("is a pass-through without stats and records with stats", async () => {
    setPerfStats(null);
    expect(perfOp("x", () => 3)).toBe(3);
    const { s } = make();
    setPerfStats(s);
    try {
      expect(perfOp("x", () => 4)).toBe(4);
      expect(await perfOpAsync("y", async () => 5)).toBe(5);
      expect(() => perfOp("z", () => {
        throw new Error("boom");
      })).toThrow("boom");
      expect(s.current().ops.x.n).toBe(1);
      expect(s.current().ops.y.n).toBe(1);
      expect(s.current().ops.z.n).toBe(1);
    } finally {
      setPerfStats(null);
    }
  });
});

describe("perfParts (BTL-265)", () => {
  it("adds each part up and records one op per part on done", () => {
    setPerfStats(null);
    const off = perfParts("v");
    expect(off.run("a", () => 1)).toBe(1);
    off.done();
    const { s } = make();
    setPerfStats(s);
    try {
      const p = perfParts("v");
      expect(p.run("a", () => 2)).toBe(2);
      p.run("a", () => 3);
      p.run("b", () => 4);
      expect(() => p.run("c", () => {
        throw new Error("boom");
      })).toThrow("boom");
      expect(s.current().ops["v.a"]).toBeUndefined();
      p.done();
      expect(s.current().ops["v.a"].n).toBe(1);
      expect(s.current().ops["v.b"].n).toBe(1);
      expect(s.current().ops["v.c"].n).toBe(1);
      p.done();
      expect(s.current().ops["v.a"].n).toBe(1);
    } finally {
      setPerfStats(null);
    }
  });
});

// BTL-299：看门狗要知道主线程卡住的时候正在做什么：perfOp、perfParts、IPC handler 进出时把名字报给它。
describe("activity (BTL-299)", () => {
  it("reports the nesting of sync ops and the async ops still running, also with PerfStats off", async () => {
    setPerfStats(null);
    const seen: string[] = [];
    setActivitySink((t) => seen.push(t));
    try {
      let release!: () => void;
      const slow = perfOpAsync("procs.sample", () => new Promise<void>((r) => (release = r)));
      perfActivity("ipc state:get", () =>
        perfOp("view", () => {
          const p = perfParts("v");
          p.run("tickets", () => undefined);
          p.done();
        }),
      );
      expect(seen).toEqual([
        "async procs.sample",
        "ipc state:get; async procs.sample",
        "ipc state:get > view; async procs.sample",
        "ipc state:get > view > v.tickets; async procs.sample",
        "ipc state:get > view; async procs.sample",
        "ipc state:get; async procs.sample",
        "async procs.sample",
      ]);
      release();
      await slow;
      expect(seen[seen.length - 1]).toBe("");
      expect(() => perfOp("boom", () => {
        throw new Error("x");
      })).toThrow("x");
      expect(seen[seen.length - 1]).toBe("");
    } finally {
      setActivitySink(null);
    }
  });

  it("perfTick times the sync part of a timer callback and keeps its name in the activity until a returned promise settles", async () => {
    const stats = new PerfStats({ now: () => 0, log: () => undefined, mode: "on" });
    setPerfStats(stats);
    const seen: string[] = [];
    setActivitySink((t) => seen.push(t));
    try {
      let release!: () => void;
      const r = perfTick("tick.mailbox", () => new Promise<void>((res) => (release = res)));
      expect(seen).toEqual(["tick.mailbox", "", "async tick.mailbox"]);
      expect(stats.current().ops["tick.mailbox"]?.n).toBe(1);
      release();
      await r;
      await Promise.resolve();
      expect(seen.at(-1)).toBe("");
      // 同步的：只计时，不留 async。
      expect(perfTick("tick.sync", () => 7)).toBe(7);
      expect(seen.at(-1)).toBe("");
      // 失败的 promise 照样清掉名字，原样交给调用方。
      const bad = perfTick("tick.bad", () => Promise.reject(new Error("x")));
      await expect(bad).rejects.toThrow("x");
      await Promise.resolve();
      expect(seen.at(-1)).toBe("");
    } finally {
      setActivitySink(null);
      setPerfStats(null);
    }
  });

  it("perfTick keeps a rejection nobody handles unhandled, so it still reaches the unhandledRejection log", async () => {
    const activity: string[] = [];
    setActivitySink((t) => activity.push(t));
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown): void => void seen.push(e);
    const prior = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", onUnhandled);
    try {
      void perfTick("tick.discovery", () => Promise.reject(new Error("discover failed")));
      await new Promise((r) => setTimeout(r, 20));
      expect(seen.map((e) => (e as Error).message)).toEqual(["discover failed"]);
      expect(activity.at(-1)).toBe("");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      for (const l of prior) process.on("unhandledRejection", l);
      setActivitySink(null);
    }
  });
});

// BTL-309：看门狗量到一次 200ms 以上的阻塞时要知道是谁：最长的那段计时的同步活（perfTick、perfOp、IPC handler、perfParts 的部分）。
describe("longest span (BTL-309)", () => {
  const clock = () => {
    let t = 1000;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => t);
    return { advance: (ms: number) => (t += ms), restore: () => spy.mockRestore() };
  };

  it("remembers the longest sync span since the last take, with the nesting it ran in", () => {
    const c = clock();
    setSpanTracking(true);
    try {
      takeLongestSpan();
      perfActivity("ipc turn:board", () => {
        perfOp("views.tickets.all", () => c.advance(300));
        c.advance(20);
      });
      perfTick("tick.mailbox", () => c.advance(LONG_SPAN_MIN_MS + 10));
      expect(takeLongestSpan()).toEqual({ text: "ipc turn:board", ms: 320 });
      expect(takeLongestSpan()).toBeNull();
      // 太短的不记。
      perfOp("tiny", () => c.advance(LONG_SPAN_MIN_MS - 1));
      expect(takeLongestSpan()).toBeNull();
      perfOp("inner", () => c.advance(LONG_SPAN_MIN_MS));
      expect(takeLongestSpan()).toEqual({ text: "inner", ms: LONG_SPAN_MIN_MS });
    } finally {
      setSpanTracking(false);
      c.restore();
    }
  });

  it("records nothing while tracking is off, and a throw still closes the span", () => {
    const c = clock();
    try {
      perfOp("off", () => c.advance(500));
      expect(takeLongestSpan()).toBeNull();
      setSpanTracking(true);
      expect(() => perfOp("boom", () => {
        c.advance(400);
        throw new Error("x");
      })).toThrow("x");
      expect(takeLongestSpan()).toEqual({ text: "boom", ms: 400 });
    } finally {
      setSpanTracking(false);
      c.restore();
    }
  });

  it("keeps the activity sink working alongside tracking", () => {
    const c = clock();
    const seen: string[] = [];
    setActivitySink((t) => seen.push(t));
    setSpanTracking(true);
    try {
      perfOp("a", () => perfOp("b", () => c.advance(100)));
      expect(seen).toEqual(["a", "a > b", "a", ""]);
      expect(takeLongestSpan()).toEqual({ text: "a", ms: 100 });
    } finally {
      setSpanTracking(false);
      setActivitySink(null);
      c.restore();
    }
  });
});

describe("blocks and other processes in the window (BTL-309)", () => {
  it("adds main-thread blocks to the window, marks it busy and writes them in the perf line", () => {
    const { s, lines, at } = make();
    at(5000);
    s.block({ ms: 850, doing: "tick.mailbox > mailbox.flush" });
    s.block({ ms: 240, doing: null });
    const w = s.roll(null);
    expect(w.blocks).toMatchObject({ n: 2, totalMs: 1090, maxMs: 850 });
    expect(w.blocks?.top[0]).toEqual({ at: 5000, ms: 850, doing: "tick.mailbox > mailbox.flush" });
    const line = lines.find((l) => l.startsWith("perf:")) ?? "";
    expect(line).toContain("blocks n=2 t=1090 max=850 top 850ms tick.mailbox > mailbox.flush");
    // 下一个窗口从零开始。
    expect(s.roll(null).blocks).toBeUndefined();
  });

  it("keeps each process's event loop under its name and merges two reports from the same process", () => {
    const { s, lines } = make();
    s.loop("core", { kind: "utility", eld: { p50: 2, p99: 40, max: 90 } });
    s.loop("core", { kind: "utility", eld: { p50: 3, p99: 30, max: 400 }, blocks: { n: 1, totalMs: 400, maxMs: 400, top: [{ at: 1, ms: 400, doing: "db.query" }], by: { "db.query": { n: 1, totalMs: 400, maxMs: 400 } } } });
    s.loop("pool-1", { kind: "worker", eld: null });
    const w = s.roll(null);
    expect(w.procs?.core).toEqual({ kind: "utility", eld: { p50: 3, p99: 40, max: 400 }, blocks: expect.objectContaining({ n: 1, maxMs: 400 }), reports: 2 });
    expect(w.procs?.["pool-1"]).toEqual({ kind: "worker", eld: null, reports: 1 });
    const line = lines.find((l) => l.startsWith("perf:")) ?? "";
    expect(line).toContain("core p99=40 max=400 blocks=1");
  });

  it("ignores reports it cannot use and caps how many processes one window holds", () => {
    const { s } = make();
    s.loop("", { kind: "utility", eld: null });
    s.loop("x".repeat(200), { kind: "utility", eld: null });
    s.loop("bad", { kind: "nope" as never, eld: null });
    s.loop("bad-eld", { kind: "worker", eld: { p50: "a", p99: -1, max: Infinity } as never });
    for (let i = 0; i < 100; i++) s.loop(`pool-${i}`, { kind: "worker", eld: { p50: 1, p99: 1, max: 1 } });
    const procs = s.roll(null).procs ?? {};
    expect(procs[""]).toBeUndefined();
    expect(procs.bad).toBeUndefined();
    expect(procs["bad-eld"]).toEqual({ kind: "worker", eld: null, reports: 1 });
    expect(Object.keys(procs).length).toBeLessThanOrEqual(32);
  });

  it("a report named __proto__ or constructor stays its own entry and pollutes nothing (names come from child processes)", () => {
    const { s } = make();
    const evil = { n: 1, totalMs: 300, maxMs: 300, top: [], by: JSON.parse('{"__proto__": {"n": 1, "totalMs": 300, "maxMs": 300}, "constructor": {"n": 2, "totalMs": 10, "maxMs": 5}}') };
    s.loop("__proto__", { kind: "utility", eld: { p50: 1, p99: 2, max: 3 }, blocks: evil });
    s.loop("__proto__", { kind: "utility", eld: { p50: 1, p99: 2, max: 3 }, blocks: evil });
    s.loop("constructor", { kind: "worker", eld: null, blocks: evil });
    s.block({ ms: 250, doing: "__proto__" });
    const w = s.roll(null);
    expect(Object.prototype).not.toHaveProperty("n");
    expect(Object.prototype).not.toHaveProperty("reports");
    expect(Object.prototype).not.toHaveProperty("blocks");
    expect(({} as Record<string, unknown>).blocks).toBeUndefined();
    expect(Object.hasOwn(w.procs!, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(w.procs!, "__proto__")?.value).toMatchObject({ kind: "utility", reports: 2, blocks: { n: 2 } });
    expect(Object.getOwnPropertyDescriptor(w.procs!, "constructor")?.value).toMatchObject({ kind: "worker", reports: 1 });
    const by = Object.getOwnPropertyDescriptor(w.procs!, "__proto__")?.value.blocks.by;
    expect(Object.getOwnPropertyDescriptor(by, "__proto__")?.value).toEqual({ n: 2, totalMs: 600, maxMs: 300 });
    expect(Object.getOwnPropertyDescriptor(w.blocks!.by, "__proto__")?.value).toEqual({ n: 1, totalMs: 250, maxMs: 250 });
    // 下一个窗口的主线程阻塞记在它自己的 blocks 里（没有从原型上继承来的那一份）。
    s.block({ ms: 300, doing: null });
    expect(Object.hasOwn(s.roll(null), "blocks")).toBe(true);
  });

  it("only the renderer may report as renderer", () => {
    const { s } = make();
    s.loop("renderer", { kind: "utility", eld: { p50: 1, p99: 999, max: 999 } });
    s.loop("core", { kind: "renderer", eld: { p50: 1, p99: 999, max: 999 } });
    expect(s.roll(null).procs).toBeUndefined();
  });

  it("drops other processes' event loop while asleep and reports whose window covers the wake-up", () => {
    const { s, at } = make();
    at(10_000);
    s.sleeping(true);
    s.loop("core", { kind: "utility", eld: { p50: 1, p99: 5_000, max: 5_000 }, start: 0 });
    at(3_600_000);
    s.sleeping(false);
    // 子进程睡之前开始的那个窗口：里面是睡眠。
    s.loop("core", { kind: "utility", eld: { p50: 1, p99: 3_000_000, max: 3_000_000 }, start: 0 });
    // 渲染进程的不带起点：醒来一分钟以内的不收事件循环（long task 照收）。
    at(3_630_000);
    s.renderer({ longTasks: 1, totalMs: 80, maxMs: 80, eld: { p50: 1, p99: 3_000_000, max: 3_000_000 } });
    expect(s.current().procs).toBeUndefined();
    expect(s.current().renderer.longTasks).toBe(1);
    // 醒来以后开始的窗口、醒来一分钟以后的渲染进程报告照收。
    s.loop("core", { kind: "utility", eld: { p50: 1, p99: 2, max: 3 }, start: 3_600_500 });
    at(3_700_000);
    s.renderer({ longTasks: 0, totalMs: 0, maxMs: 0, eld: { p50: 1, p99: 4, max: 6 } });
    expect(Object.keys(s.current().procs ?? {}).sort()).toEqual(["core", "renderer"]);
  });

  it("the renderer's event loop delay goes under procs.renderer", () => {
    const { s } = make();
    s.renderer({ longTasks: 0, totalMs: 0, maxMs: 0, eld: { p50: 4, p99: 20, max: 60 } });
    expect(s.roll(null).procs?.renderer).toEqual({ kind: "renderer", eld: { p50: 4, p99: 20, max: 60 }, reports: 1 });
  });
});
