// 主线程看门狗（BTL-299）：主线程这边的心跳和「整个进程停过没有」的判断，worker 那边的循环。
// worker 本身（watchdog-worker.ts）只是把 runWatchdogLoop 跑起来；起 worker 的 ?nodeWorker 引用在 watchdog-host.ts（vitest 不认识）。
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setActivitySink } from "./perf-stats";
import { MAIN_BEAT_MS, monotonicMs, PAUSE_MS, StallDetector, stallLine, WatchdogMemory, wholeProcessPaused, WORKER_TICK_MS } from "./watchdog-shared";

export interface WatchdogData {
  sab: SharedArrayBuffer;
  /** 卡住的记录追加到这个文件（main.log：用户导出的诊断里就有）。 */
  logFile: string;
}

/**
 * worker 里跑的循环：每 WORKER_TICK_MS 醒一次，看主线程，有事就同步追加一行（主线程卡死、强退之前已经在盘上）。
 * now 是单调时钟（和主线程的心跳同一个钟，系统改时间不影响）；写进日志的时刻用 wallNow。
 */
export function runWatchdogLoop(
  data: WatchdogData,
  now: () => number = monotonicMs,
  write: (line: string) => void = appendLine(data.logFile),
  wallNow: () => number = Date.now,
): () => void {
  const mem = new WatchdogMemory(data.sab);
  const det = new StallDetector(mem);
  const tick = () => {
    for (const e of det.tick(now())) write(stallLine(e, wallNow()));
  };
  tick();
  const timer = setInterval(tick, WORKER_TICK_MS);
  return () => clearInterval(timer);
}

function appendLine(file: string): (line: string) => void {
  let dirReady = false;
  return (line) => {
    try {
      if (!dirReady) {
        mkdirSync(dirname(file), { recursive: true });
        dirReady = true;
      }
      appendFileSync(file, `${line}\n`);
    } catch {
      // 看门狗自己不能出事。目录可能被删了：下次重新建。
      dirReady = false;
    }
  };
}

export interface WorkerLike {
  on(event: "error", fn: (e: Error) => void): unknown;
  on(event: "exit", fn: (code: number) => void): unknown;
  unref(): void;
  terminate(): Promise<number>;
}

export interface WatchdogDeps {
  /** 单调时钟（monotonicMs）：worker 那边用同一个钟比心跳；系统往回、往前调时间都不会误报。 */
  now: () => number;
  logFile: string;
  /** 起 worker（应用里用 ?nodeWorker；测试里给替身或 null）。 */
  spawn: (data: WatchdogData) => WorkerLike | null;
  /** 主线程发现自己和 worker 一起停了 ms（整个进程停了）：DiagService.pause。 */
  onPause: (ms: number) => void;
  log: (msg: string) => void;
}

export class Watchdog {
  readonly mem = new WatchdogMemory();
  private worker: WorkerLike | null = null;
  private alive = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastBeat: number | null = null;

  constructor(private readonly d: WatchdogDeps) {}

  start(): void {
    if (this.timer) return;
    this.check();
    try {
      this.worker = this.d.spawn({ sab: this.mem.sab, logFile: this.d.logFile });
    } catch (e) {
      this.d.log(`watchdog: could not start the worker: ${e instanceof Error ? e.message : String(e)}`);
      this.worker = null;
    }
    if (this.worker) {
      this.alive = true;
      const down = (why: string) => {
        if (!this.alive) return;
        this.alive = false;
        setActivitySink(null);
        this.d.log(`watchdog: the worker stopped (${why}); main-thread stalls are no longer recorded`);
      };
      this.worker.on("error", (e) => down(e.message));
      this.worker.on("exit", (code) => down(`exit ${code}`));
      this.worker.unref();
      setActivitySink((text) => this.mem.setActivity(text));
    }
    this.timer = setInterval(() => this.check(), MAIN_BEAT_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    setActivitySink(null);
    this.alive = false;
    void this.worker?.terminate().catch(() => undefined);
    this.worker = null;
  }

  /**
   * 心跳；离上次心跳很久、worker 也一样没醒，就是整个进程停了（睡眠），交给 onPause。
   * worker 一直醒着的话是主线程自己卡住了：那是真的卡顿，worker 已经写了日志，这里不管。
   */
  check(): void {
    const now = this.d.now();
    const last = this.lastBeat;
    this.lastBeat = now;
    this.mem.beat(now);
    if (last === null || now - last < PAUSE_MS || !this.alive) return;
    if (wholeProcessPaused(this.mem.worker(), last, now)) this.d.onPause(now - last);
  }
}
