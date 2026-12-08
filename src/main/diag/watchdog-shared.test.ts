import { describe, expect, it } from "vitest";
import { BLOCK_MS, BLOCK_SNAPSHOT_AGE_MS, BLOCKED_MS, MAIN_BEAT_MS, PAUSE_MS, StallDetector, STALL_MS, STALL_UPDATE_MS, WatchdogMemory, WORKER_TICK_MS, stallLine, wholeProcessPaused, workerStalledToo } from "./watchdog-shared";

const T = 1_000_000;

describe("WatchdogMemory", () => {
  it("shares beats and the current activity through one SharedArrayBuffer", () => {
    const main = new WatchdogMemory();
    const worker = new WatchdogMemory(main.sab);
    main.beat(T);
    main.setActivity("op procs.sample > ipc 读 state:get");
    expect(worker.mainBeat()).toBe(T);
    expect(worker.activity()).toBe("op procs.sample > ipc 读 state:get");
    main.setActivity("");
    expect(worker.activity()).toBe("");
  });

  it("cuts an over-long activity instead of overflowing", () => {
    const m = new WatchdogMemory();
    m.setActivity("x".repeat(5000));
    expect(m.activity()?.length).toBe(512);
  });
});

describe("StallDetector", () => {
  const setup = () => {
    const mem = new WatchdogMemory();
    return { mem, det: new StallDetector(mem) };
  };

  it("reports nothing while the main thread keeps beating", () => {
    const { mem, det } = setup();
    for (let t = T; t < T + 10_000; t += 500) {
      mem.beat(t);
      expect(det.tick(t + 100)).toEqual([]);
    }
  });

  it("writes what the main thread is doing once it misses beats for STALL_MS, again when that changes, and when it recovers", () => {
    const { mem, det } = setup();
    mem.beat(T);
    det.tick(T);
    mem.setActivity("op procs.sample");
    expect(det.tick(T + STALL_MS - 1)).toEqual([]);
    expect(det.tick(T + STALL_MS)).toEqual([{ kind: "stuck", ms: STALL_MS, doing: "op procs.sample" }]);
    expect(det.tick(T + STALL_MS + 500)).toEqual([]);
    mem.setActivity("op procs.sample > table");
    expect(det.tick(T + STALL_MS + 1000)).toEqual([{ kind: "still", ms: STALL_MS + 1000, doing: "op procs.sample > table" }]);
    // 没变也每隔 STALL_UPDATE_MS 写一条：强退前最后一条在日志里。
    expect(det.tick(T + STALL_MS + 1000 + STALL_UPDATE_MS - 500)).toEqual([]);
    // worker 每 500ms 醒一次（中间不能停 PAUSE_MS 那么久，否则算整个进程停了）。
    for (let t = T + STALL_MS + 1500; t < T + STALL_MS + 1000 + STALL_UPDATE_MS; t += 500) det.tick(t);
    expect(det.tick(T + STALL_MS + 1000 + STALL_UPDATE_MS)).toEqual([{ kind: "still", ms: STALL_MS + 1000 + STALL_UPDATE_MS, doing: "op procs.sample > table" }]);
    mem.beat(T + 20_000);
    expect(det.tick(T + 20_100)).toEqual([{ kind: "recovered", ms: 20_000, doing: "op procs.sample > table" }]);
    expect(det.tick(T + 20_200)).toEqual([]);
  });

  it("a block shorter than STALL_MS but at least BLOCKED_MS is written once, when it ends, with what was running", () => {
    const { mem, det } = setup();
    mem.beat(T);
    det.tick(T);
    mem.setActivity("op procs.table");
    expect(det.tick(T + BLOCKED_MS - 1)).toEqual([]);
    expect(det.tick(T + BLOCKED_MS + 500)).toEqual([]);
    // 别的事开始以后才恢复：写的是卡着时看到的那个。
    mem.setActivity("");
    mem.beat(T + 2_400);
    expect(det.tick(T + 2_500)).toEqual([{ kind: "blocked", ms: 2_400, doing: "op procs.table" }]);
    expect(det.tick(T + 3_000)).toEqual([]);
    // 不到 BLOCKED_MS 的不写。
    mem.beat(T + 3_000);
    det.tick(T + 3_100);
    expect(det.tick(T + 3_000 + BLOCKED_MS - 100)).toEqual([]);
    mem.beat(T + 3_900);
    expect(det.tick(T + 4_000)).toEqual([]);
  });

  it("a main-thread stall that this thread is starved through too keeps its start: the final length covers the whole freeze", () => {
    const { mem, det } = setup();
    mem.beat(T);
    det.tick(T);
    mem.setActivity("op procs.sample");
    for (let t = T + 500; t <= T + 5_000; t += 500) det.tick(t);
    // 这个线程也停了 15 秒，主线程一直没有心跳。
    expect(det.tick(T + 20_000)).toEqual([{ kind: "paused", ms: 15_000 }]);
    expect(det.tick(T + 20_500)).toEqual([{ kind: "still", ms: 20_500, doing: "op procs.sample" }]);
    for (let t = T + 21_000; t < T + 58_000; t += 500) det.tick(t);
    mem.beat(T + 58_000);
    expect(det.tick(T + 58_100)).toEqual([{ kind: "recovered", ms: 58_000, doing: "op procs.sample" }]);
  });

  it("a stall the main thread got out of before the pause ends at its new heartbeat, not at the pause", () => {
    const { mem, det } = setup();
    mem.beat(T);
    det.tick(T);
    mem.setActivity("op procs.sample");
    for (let t = T + 500; t <= T + 5_000; t += 500) det.tick(t);
    mem.beat(T + 5_200);
    expect(det.tick(T + 905_000)).toEqual([
      { kind: "paused", ms: 900_000 },
      { kind: "recovered", ms: 5_200, doing: "op procs.sample" },
    ]);
    // 醒来以后从醒来那一刻算。
    expect(det.tick(T + 905_000 + STALL_MS - 500)).toEqual([]);
  });

  it("a gap in its own ticks is the whole process not running (sleep or starved), and is recorded for the main thread", () => {
    const { mem, det } = setup();
    mem.beat(T);
    det.tick(T);
    expect(det.tick(T + 900_000)).toEqual([{ kind: "paused", ms: 900_000 }]);
    expect(mem.worker()).toMatchObject({ tick: T + 900_000, gapMs: 900_000, gapEnd: T + 900_000 });
    // 醒来以后主线程马上就有心跳：什么都不报。
    mem.beat(T + 900_200);
    expect(det.tick(T + 900_500)).toEqual([]);
  });

  it("after a pause, a main thread that stays stuck is timed from the wake-up, not from before the sleep", () => {
    const { mem, det } = setup();
    mem.beat(T);
    det.tick(T);
    det.tick(T + 600_000);
    mem.setActivity("ipc state:get");
    expect(det.tick(T + 600_000 + STALL_MS - 500)).toEqual([]);
    expect(det.tick(T + 600_000 + STALL_MS)).toEqual([{ kind: "stuck", ms: STALL_MS, doing: "ipc state:get" }]);
  });
});

describe("wholeProcessPaused", () => {
  it("is true when the worker also missed its ticks (not woken yet, or woken and recorded the same gap)", () => {
    // worker 还没醒：上次心跳和主线程一样停在 gap 开始的时候。
    expect(wholeProcessPaused({ tick: T, gapMs: 0, gapEnd: 0 }, T, T + 900_000)).toBe(true);
    // worker 先醒了，记下了自己的停顿。
    expect(wholeProcessPaused({ tick: T + 900_000, gapMs: 899_800, gapEnd: T + 900_000 }, T + 200, T + 900_100)).toBe(true);
  });

  it("is false when the worker kept ticking through the main thread's gap (a real main-thread stall), or the gap is short", () => {
    expect(wholeProcessPaused({ tick: T + 59_800, gapMs: 0, gapEnd: 0 }, T, T + 60_000)).toBe(false);
    // 很久以前的一次停顿不算这一次。
    expect(wholeProcessPaused({ tick: T + 59_800, gapMs: 900_000, gapEnd: T - 10 }, T, T + 60_000)).toBe(false);
    expect(wholeProcessPaused({ tick: T, gapMs: 0, gapEnd: 0 }, T, T + PAUSE_MS - 1)).toBe(false);
    // worker 根本没起来过。
    expect(wholeProcessPaused({ tick: 0, gapMs: 0, gapEnd: 0 }, T, T + 900_000)).toBe(false);
  });
});

describe("stallLine", () => {
  it("formats like main.log lines", () => {
    expect(stallLine({ kind: "stuck", ms: 3200, doing: "op x" }, Date.parse("2026-12-04T10:00:00.000Z"))).toBe("2026-12-04T10:00:00.000Z watchdog: main thread not responding for 3.2s; doing: op x");
    expect(stallLine({ kind: "stuck", ms: 3200, doing: "" }, 0)).toMatch(/doing: -$/);
    expect(stallLine({ kind: "blocked", ms: 2400, doing: "op procs.table" }, 0)).toMatch(/watchdog: main thread blocked for 2\.4s \(doing: op procs\.table\)$/);
    // 没有包起来的代码：说清楚是没计时的活，去加计时。
    expect(stallLine({ kind: "blocked", ms: 2400, doing: "" }, 0)).toMatch(/\(doing: - \(untimed work\)\)$/);
  });
});

// BTL-309：200ms 以上的阻塞也要知道当时在跑什么：worker 看到主线程的心跳晚了，就把那一刻正在做的事记进共享内存，
// 主线程缓过来以后按「这次阻塞是从哪个心跳开始的」取回来。
describe("block snapshots (BTL-309)", () => {
  it("the worker records what the main thread was doing once a beat is BLOCK_SNAPSHOT_AGE_MS late, keyed by the beat it started from", () => {
    const mem = new WatchdogMemory();
    const det = new StallDetector(mem);
    mem.beat(T);
    det.tick(T);
    mem.setActivity("tick.mailbox > mailbox.flush");
    expect(det.tick(T + BLOCK_SNAPSHOT_AGE_MS - 1)).toEqual([]);
    expect(mem.blockDoing(T)).toBeNull();
    det.tick(T + BLOCK_SNAPSHOT_AGE_MS);
    expect(mem.blockDoing(T)).toBe("tick.mailbox > mailbox.flush");
    // 卡着的时候换了一件事：记最新的。
    mem.setActivity("tick.mailbox > mailbox.block");
    det.tick(T + BLOCK_SNAPSHOT_AGE_MS + WORKER_TICK_MS);
    expect(mem.blockDoing(T)).toBe("tick.mailbox > mailbox.block");
    // 别的心跳开始的阻塞不是这一次。
    expect(mem.blockDoing(T + MAIN_BEAT_MS)).toBeNull();
  });

  it("a beat that is on time records nothing", () => {
    const mem = new WatchdogMemory();
    const det = new StallDetector(mem);
    for (let t = T; t < T + 5_000; t += MAIN_BEAT_MS) {
      mem.beat(t);
      det.tick(t + MAIN_BEAT_MS - 1);
    }
    for (let t = T; t < T + 5_000; t += MAIN_BEAT_MS) expect(mem.blockDoing(t)).toBeNull();
  });

  it("the block text and the activity text do not overwrite each other", () => {
    const mem = new WatchdogMemory();
    mem.setActivity("a".repeat(600));
    mem.setBlockDoing(T, "b".repeat(600));
    expect(mem.activity()).toBe("a".repeat(512));
    expect(mem.blockDoing(T)).toBe("b".repeat(512));
  });

  it("detects blocks of BLOCK_MS: the main beat and the worker tick are short enough", () => {
    expect(BLOCK_MS).toBe(200);
    expect(MAIN_BEAT_MS).toBeLessThanOrEqual(BLOCK_MS / 2);
    expect(WORKER_TICK_MS).toBeLessThanOrEqual(BLOCK_MS / 2);
    expect(BLOCK_SNAPSHOT_AGE_MS).toBeLessThan(MAIN_BEAT_MS + BLOCK_MS);
  });

  it("names the process in its lines when it is not the app's main process", () => {
    expect(stallLine({ kind: "stuck", ms: 3200, doing: "op x" }, 0, "core")).toMatch(/watchdog\[core\]: main thread not responding for 3\.2s; doing: op x$/);
  });
});

describe("worker's own late ticks (BTL-309)", () => {
  it("records only gaps of two ticks or more, and workerStalledToo needs the worker out for most of the main thread's gap", () => {
    const mem = new WatchdogMemory();
    mem.workerTick(1_000, undefined, WORKER_TICK_MS);
    expect(mem.worker()).toMatchObject({ lastGapMs: 0, lastGapEnd: 0 });
    mem.workerTick(1_500, undefined, 500);
    expect(mem.worker()).toMatchObject({ tick: 1_500, lastGapMs: 500, lastGapEnd: 1_500 });
    // 主线程 1_000 → 1_600 没心跳，worker 1_000 → 1_500 也没醒：整个进程停了。
    expect(workerStalledToo(mem.worker(), 1_000, 1_600)).toBe(true);
    // 之后 worker 按时醒着，它那段晚醒早于主线程这段的开头：主线程自己卡住。
    for (let t = 1_600; t <= 1_900; t += 100) mem.workerTick(t, undefined, 100);
    expect(workerStalledToo(mem.worker(), 1_550, 1_950)).toBe(false);
    // 从来没醒过的 worker 说明不了什么。
    expect(workerStalledToo(new WatchdogMemory().worker(), 0, 5_000)).toBe(false);
  });

  it("reads text whose sequence number has wrapped to a negative value", () => {
    const mem = new WatchdogMemory();
    new Int32Array(mem.sab, 8 * 8, 1)[0] = -2;
    mem.setActivity("after the wrap");
    expect(mem.activity()).toBe("after the wrap");
    // 写到一半（负的奇数）：不当成读完。
    new Int32Array(mem.sab, 8 * 8, 1)[0] = -3;
    expect(mem.activity()).toBeNull();
  });
});
