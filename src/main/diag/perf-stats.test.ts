import { describe, expect, it } from "vitest";
import { diagMode, PerfStats, perfActivity, perfOp, perfOpAsync, perfParts, perfTick, setActivitySink, setPerfStats } from "./perf-stats";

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
