// 主线程看门狗（BTL-299）：主线程这边的心跳和「整个进程停过没有」的判断，worker 那边的循环。
// worker 本身（watchdog-worker.ts）只是把 runWatchdogLoop 跑起来；起 worker 的 ?nodeWorker 引用在 watchdog-host.ts（vitest 不认识）。
// BTL-309：心跳 100ms 一次，晚了 200ms 以上就是一次阻塞，交给 onBlock（记进当前 perf 窗口，带当时在跑什么）。
// 这个文件不 import electron：核心进程、终端宿主（utilityProcess）里也能照样跑一份，logFile 和 label 换成自己的。
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setActivitySink, setSpanTracking, takeLongestSpan } from "./perf-stats";
import { BLOCK_MS, MAIN_BEAT_MS, monotonicMs, PAUSE_MS, StallDetector, stallLine, WatchdogMemory, wholeProcessPaused, workerStalledToo, WORKER_TICK_MS } from "./watchdog-shared";

export interface WatchdogData {
  sab: SharedArrayBuffer;
  /** 卡住的记录追加到这个文件（main.log：用户导出的诊断里就有）。 */
  logFile: string;
  /** 不是应用主进程时：进程名（core、terminal-host），写进每一行。 */
  label?: string;
}

/** BTL-309：整个进程都停了（看门狗线程也没醒），不是主线程自己卡住：记成一次阻塞，在做什么写这个。 */
export const WHOLE_PROCESS = "(whole process stalled: OS starvation, paging or sleep)";

/**
 * BTL-309：一次阻塞。doing：最长那段计时的同步活（占这次阻塞一半以上时）；不然是 worker 卡着时看到的在做什么，
 * 再不然是最长那段；都没有为 null（没计时的活）。整个进程都停了的是 WHOLE_PROCESS。
 */
export interface BlockReport {
  ms: number;
  doing: string | null;
  /** 这段时间里最长的一段计时的同步活。 */
  span: { text: string; ms: number } | null;
}

/**
 * 这次阻塞算在谁头上。worker 的快照每 100ms 换一次，是卡着的最后那一刻在做什么；最长的那段计时的活才是主因：
 * 它占了这次阻塞一半以上就用它，不然（大半是没计时的活）用 worker 看到的。
 */
export function blameBlock(lateMs: number, seen: string | null, span: { text: string; ms: number } | null): string | null {
  if (span && span.ms * 2 >= lateMs) return span.text;
  return seen || span?.text || null;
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
    for (const e of det.tick(now())) write(stallLine(e, wallNow(), data.label));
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
  /** BTL-309：一次阻塞（心跳晚了 BLOCK_MS 以上）：DiagService.block，或者子进程里的 LoopMonitor.block。 */
  onBlock?: (b: BlockReport) => void;
  log: (msg: string) => void;
  /** 不是应用主进程时：进程名（写进 worker 的日志行）。 */
  label?: string;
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
    setSpanTracking(true);
    this.check();
    try {
      this.worker = this.d.spawn({ sab: this.mem.sab, logFile: this.d.logFile, ...(this.d.label ? { label: this.d.label } : {}) });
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
    setSpanTracking(false);
    this.alive = false;
    void this.worker?.terminate().catch(() => undefined);
    this.worker = null;
  }

  /**
   * 心跳；离上次心跳很久、worker 也一样没醒，就是整个进程停了（睡眠），交给 onPause。
   * worker 一直醒着的话是主线程自己卡住了：那是真的卡顿（≥1 秒的 worker 已经写了日志）；
   * BTL-309：心跳晚了 BLOCK_MS 以上都算一次阻塞，交给 onBlock。
   */
  check(): void {
    const now = this.d.now();
    const last = this.lastBeat;
    this.lastBeat = now;
    this.mem.beat(now);
    const span = takeLongestSpan();
    if (last === null) return;
    const gap = now - last;
    if (gap >= PAUSE_MS) {
      // worker 没在跑：分不清是睡眠还是卡住，不记（睡眠被当成一次很长的阻塞更糟）。
      if (!this.alive) return;
      if (wholeProcessPaused(this.mem.worker(), last, now)) {
        this.d.onPause(gap);
        return;
      }
    }
    const late = gap - MAIN_BEAT_MS;
    if (late < BLOCK_MS || !this.d.onBlock) return;
    if (this.alive && workerStalledToo(this.mem.worker(), last, now)) {
      this.d.onBlock({ ms: Math.round(late), doing: WHOLE_PROCESS, span });
      return;
    }
    const seen = this.alive ? this.mem.blockDoing(last) : null;
    this.d.onBlock({ ms: Math.round(late), doing: blameBlock(late, seen, span), span });
  }
}
