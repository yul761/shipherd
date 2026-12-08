import { readFileSync, rmSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../test-utils";
import { perfOp } from "./perf-stats";
import { runWatchdogLoop, Watchdog, type BlockReport, type WorkerLike } from "./watchdog";
import { BLOCK_MS, MAIN_BEAT_MS, monotonicMs, STALL_MS, WatchdogMemory, WORKER_TICK_MS } from "./watchdog-shared";

/** worker 醒几次才到 STALL_MS。 */
const TICKS_TO_STALL = Math.ceil(STALL_MS / WORKER_TICK_MS);

const T = 1_000_000;

afterEach(() => {
  vi.useRealTimers();
});

const fakeWorker = () => {
  const handlers: Record<string, (x: never) => void> = {};
  const w: WorkerLike & { fire(ev: string, x: unknown): void } = {
    on: ((ev: string, fn: (x: never) => void) => {
      handlers[ev] = fn;
      return w;
    }) as WorkerLike["on"],
    unref: () => undefined,
    terminate: async () => 0,
    fire: (ev, x) => handlers[ev]?.(x as never),
  };
  return w;
};

describe("runWatchdogLoop", () => {
  it("appends a line to the log file when the main thread stops beating, naming what it was doing", () => {
    vi.useFakeTimers();
    let now = T;
    const file = join(tempDir(), "logs", "main.log");
    const main = new WatchdogMemory();
    main.beat(T);
    main.setActivity("op procs.sample");
    const stop = runWatchdogLoop({ sab: main.sab, logFile: file }, () => now);
    for (let i = 0; i < TICKS_TO_STALL + 2; i++) {
      now += WORKER_TICK_MS;
      vi.advanceTimersByTime(WORKER_TICK_MS);
    }
    stop();
    const text = readFileSync(file, "utf8");
    expect(text).toMatch(/watchdog: main thread not responding for 3\.0s; doing: op procs\.sample\n$/);
  });
});

describe("runWatchdogLoop clocks and file", () => {
  it("times stalls on the monotonic clock and stamps lines with the wall clock, so a clock change neither hides nor fakes a stall", () => {
    vi.useFakeTimers();
    let mono = T;
    let wall = Date.UTC(2026, 11, 4, 12);
    const lines: string[] = [];
    const main = new WatchdogMemory();
    main.beat(T);
    const stop = runWatchdogLoop({ sab: main.sab, logFile: "/nope" }, () => mono, (l) => void lines.push(l), () => wall);
    // 系统时间往回调了一小时、又往前跳了一天：单调时钟只走了 1.5 秒，什么都不报。
    for (let i = 0; i < 3; i++) {
      mono += WORKER_TICK_MS;
      wall += i === 0 ? -3_600_000 : 86_400_000;
      main.beat(mono);
      vi.advanceTimersByTime(WORKER_TICK_MS);
    }
    expect(lines).toEqual([]);
    // 主线程真卡住：照常报，时刻用墙钟。
    for (let i = 0; i < TICKS_TO_STALL + 2; i++) {
      mono += WORKER_TICK_MS;
      vi.advanceTimersByTime(WORKER_TICK_MS);
    }
    stop();
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith(new Date(wall).toISOString())).toBe(true);
    expect(lines[0]).toMatch(/main thread not responding for 3\.0s/);
  });

  it("monotonicMs never goes backwards", () => {
    const a = monotonicMs();
    const b = monotonicMs();
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it("recreates the log folder if it disappears between two lines", () => {
    vi.useFakeTimers();
    let now = T;
    const dir = join(tempDir(), "logs");
    const file = join(dir, "main.log");
    const main = new WatchdogMemory();
    main.beat(T);
    const stop = runWatchdogLoop({ sab: main.sab, logFile: file }, () => now);
    const stallOnce = () => {
      for (let i = 0; i < TICKS_TO_STALL + 1; i++) {
        now += WORKER_TICK_MS;
        vi.advanceTimersByTime(WORKER_TICK_MS);
      }
      main.beat(now);
      now += WORKER_TICK_MS;
      vi.advanceTimersByTime(WORKER_TICK_MS);
    };
    stallOnce();
    rmSync(dir, { recursive: true, force: true });
    stallOnce(); // 这一行写失败（目录没了）
    stallOnce();
    stop();
    expect(readFileSync(file, "utf8")).toMatch(/main thread not responding/);
  });
});

describe("Watchdog (main side)", () => {
  it("beats, publishes what the main thread is doing, and stops cleanly", () => {
    let now = T;
    const w = fakeWorker();
    const dog = new Watchdog({ now: () => now, logFile: "/nope", spawn: () => w, onPause: () => undefined, log: () => undefined });
    dog.start();
    try {
      const reader = new WatchdogMemory(dog.mem.sab);
      expect(reader.mainBeat()).toBe(T);
      perfOp("heavy", () => expect(reader.activity()).toBe("heavy"));
      expect(reader.activity()).toBe("");
      now += MAIN_BEAT_MS;
      dog.check();
      expect(reader.mainBeat()).toBe(T + MAIN_BEAT_MS);
    } finally {
      dog.stop();
    }
  });

  it("a long gap is a pause only when the worker missed it too; a main-thread stall stays in the stats", () => {
    let now = T;
    const pauses: number[] = [];
    const dog = new Watchdog({ now: () => now, logFile: "/nope", spawn: () => fakeWorker(), onPause: (ms) => void pauses.push(ms), log: () => undefined });
    dog.start();
    try {
      const worker = new WatchdogMemory(dog.mem.sab);
      worker.workerTick(T);
      // 主线程自己卡了 60 秒，worker 一直在醒。
      worker.workerTick(T + 59_800);
      now = T + 60_000;
      dog.check();
      expect(pauses).toEqual([]);
      // 整个进程睡了 900 秒：worker 也停在睡之前。
      worker.workerTick(now);
      now += 900_000;
      dog.check();
      expect(pauses).toEqual([900_000]);
    } finally {
      dog.stop();
    }
  });

  it("without a live worker it never calls a gap a pause, and says once that the worker stopped", () => {
    let now = T;
    const pauses: number[] = [];
    const lines: string[] = [];
    const w = fakeWorker();
    const dog = new Watchdog({ now: () => now, logFile: "/nope", spawn: () => w, onPause: (ms) => void pauses.push(ms), log: (l) => void lines.push(l) });
    dog.start();
    try {
      new WatchdogMemory(dog.mem.sab).workerTick(T);
      w.fire("exit", 1);
      w.fire("error", new Error("x"));
      now += 900_000;
      dog.check();
      expect(pauses).toEqual([]);
      expect(lines).toEqual(["watchdog: the worker stopped (exit 1); main-thread stalls are no longer recorded"]);
      // 没人读了：不再往共享内存里写正在做什么。
      const during = perfOp("op.after.exit", () => dog.mem.activity());
      expect(during).not.toContain("op.after.exit");
    } finally {
      dog.stop();
    }
    const failing = new Watchdog({ now: () => now, logFile: "/nope", spawn: () => {
      throw new Error("no workers");
    }, onPause: () => undefined, log: (l) => void lines.push(l) });
    failing.start();
    failing.stop();
    expect(lines.at(-1)).toBe("watchdog: could not start the worker: no workers");
  });
});

// BTL-309：心跳晚了 BLOCK_MS 以上就是一次阻塞：交给 onBlock，带上 worker 当时看到的在做什么，没看到就用最长的那段计时的活。
describe("Watchdog blocks (BTL-309)", () => {
  const setup = () => {
    let now = T;
    const blocks: BlockReport[] = [];
    const pauses: number[] = [];
    const dog = new Watchdog({ now: () => now, logFile: "/nope", spawn: () => fakeWorker(), onPause: (ms) => void pauses.push(ms), onBlock: (b) => void blocks.push(b), log: () => undefined });
    dog.start();
    return { dog, blocks, pauses, at: (t: number) => (now = t), worker: new WatchdogMemory(dog.mem.sab) };
  };

  it("an on-time beat is not a block; a beat late by BLOCK_MS or more is, timed without the beat interval", () => {
    const { dog, blocks, at } = setup();
    try {
      at(T + MAIN_BEAT_MS + BLOCK_MS - 1);
      dog.check();
      expect(blocks).toEqual([]);
      const last = T + MAIN_BEAT_MS + BLOCK_MS - 1;
      at(last + MAIN_BEAT_MS + 850);
      dog.check();
      expect(blocks).toEqual([{ ms: 850, doing: null, span: null }]);
    } finally {
      dog.stop();
    }
  });

  it("names what the worker saw during the block, else the longest timed span", () => {
    const { dog, blocks, at, worker } = setup();
    try {
      worker.setBlockDoing(T, "tick.mailbox > mailbox.flush");
      at(T + MAIN_BEAT_MS + 400);
      dog.check();
      expect(blocks.at(-1)?.doing).toBe("tick.mailbox > mailbox.flush");
      // worker 没看到这一次（它记的是上一次）：用这段时间里最长的那段同步活。
      const busy = T + MAIN_BEAT_MS + 400;
      const spy = vi.spyOn(performance, "now");
      let p = 0;
      spy.mockImplementation(() => p);
      perfOp("ipc turn:board", () => void (p += 380));
      spy.mockRestore();
      at(busy + MAIN_BEAT_MS + 380);
      dog.check();
      expect(blocks.at(-1)).toEqual({ ms: 380, doing: "ipc turn:board", span: { text: "ipc turn:board", ms: 380 } });
    } finally {
      dog.stop();
    }
  });

  it("a whole-process pause is not a block", () => {
    const { dog, blocks, pauses, at, worker } = setup();
    try {
      worker.workerTick(T);
      at(T + 900_000);
      dog.check();
      expect(pauses).toEqual([900_000]);
      expect(blocks).toEqual([]);
    } finally {
      dog.stop();
    }
  });

  it("the beat itself costs next to nothing on the main thread", () => {
    const dog = new Watchdog({ now: monotonicMs, logFile: "/nope", spawn: () => fakeWorker(), onPause: () => undefined, onBlock: () => undefined, log: () => undefined });
    dog.start();
    try {
      const t0 = performance.now();
      for (let i = 0; i < 10_000; i++) dog.check();
      // 一秒十次：一万次是 1000 秒的量。宽松的上限（CI 慢机器），实际在 Mac 上约 2ms。
      expect(performance.now() - t0).toBeLessThan(100);
    } finally {
      dog.stop();
    }
  });
});
