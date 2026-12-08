// BTL-309：各进程的事件循环上报。纯 Node，不 import electron：主进程、utilityProcess（终端宿主、核心进程）、worker_threads 里都能用。
//
// 子进程 / worker 这一边：
//   const r = startLoopReporter({ name: "core", kind: "utility", post: (m) => process.parentPort.postMessage(m) });
//   // 想知道这个进程卡在哪：照样跑一个 Watchdog（watchdog.ts），onBlock: (b) => r.block(b)，logFile、label 换成自己的。
// 收消息的一边（主进程；核心进程收到自己 worker 的报告可以原样转给主进程）：
//   child.on("message", (m) => { if (acceptLoopReport(m)) return; ... });
// 每 60 秒一条，进当前 perf 窗口的 procs[name]，跟着 perf-YYYY-MM-DD.jsonl 和「导出诊断」的 perf.eventLoop 出去。
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { BlockSummary, EventLoopDelay, ProcKind } from "../../shared/diag";
import { addBlock, emptyBlocks } from "./blocks";
import { perfStats, perfTick } from "./perf-stats";
import type { BlockReport } from "./watchdog";

export const LOOP_REPORT = "shipherd:loop-report";
/** 和主进程 DiagService 一样：每分钟一个窗口、直方图 20ms 采一次。 */
export const LOOP_WINDOW_MS = 60_000;
export const LOOP_RESOLUTION_MS = 20;

export interface LoopReportMessage {
  type: typeof LOOP_REPORT;
  v: 1;
  /** 稳定的短名：terminal-host、core、pool-1……（同一个名字的报告记在一起）。 */
  name: string;
  kind: Exclude<ProcKind, "renderer">;
  start: number;
  end: number;
  eld: EventLoopDelay | null;
  blocks?: BlockSummary;
}

/** monitorEventLoopDelay 的直方图（测试里换成替身）。 */
export interface LoopHistogram {
  readonly count: number;
  readonly max: number;
  percentile(p: number): number;
  reset(): void;
  enable(): void;
  disable(): void;
}

/**
 * 直方图（纳秒）换成毫秒的 p50 / p99 / max。量的是定时器实际的间隔，里面包含采样间隔本身：减掉它，剩下的才是事件循环被占住的时间。
 * 一个样本都没有为 null。主进程的 DiagService 也用这一个。
 */
export function eldOf(h: Pick<LoopHistogram, "count" | "max" | "percentile"> | null, resolutionMs: number): EventLoopDelay | null {
  if (!h || h.count === 0) return null;
  const ms = (ns: number): number => (Number.isFinite(ns) ? Math.max(0, Math.round(ns / 1e5 - resolutionMs * 10) / 10) : 0);
  return { p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max) };
}

export const realHistogram = (resolutionMs = LOOP_RESOLUTION_MS): LoopHistogram => {
  const h = monitorEventLoopDelay({ resolution: resolutionMs });
  h.enable();
  return h;
};

export interface LoopMonitorDeps {
  now?: () => number;
  histogram?: () => LoopHistogram;
}

/** 一个进程（或 worker）自己的事件循环：直方图加阻塞，roll 一次出一个窗口。 */
export class LoopMonitor {
  private readonly now: () => number;
  private readonly hist: LoopHistogram | null;
  private start: number;
  private blocks: BlockSummary | null = null;

  constructor(d: LoopMonitorDeps = {}) {
    this.now = d.now ?? Date.now;
    let h: LoopHistogram | null;
    try {
      h = (d.histogram ?? realHistogram)();
    } catch {
      // 拿不到直方图：只报阻塞。
      h = null;
    }
    this.hist = h;
    this.start = this.now();
  }

  /** Watchdog 的 onBlock。 */
  block(b: BlockReport): void {
    addBlock((this.blocks ??= emptyBlocks()), { at: this.now(), ms: b.ms, doing: b.doing });
  }

  roll(): { start: number; end: number; eld: EventLoopDelay | null; blocks?: BlockSummary } {
    const end = this.now();
    const w = { start: this.start, end, eld: eldOf(this.hist, LOOP_RESOLUTION_MS), ...(this.blocks ? { blocks: this.blocks } : {}) };
    this.hist?.reset();
    this.blocks = null;
    this.start = end;
    return w;
  }

  stop(): void {
    this.hist?.disable();
  }
}

export interface LoopReporterOptions extends LoopMonitorDeps {
  name: string;
  kind: Exclude<ProcKind, "renderer">;
  /** 发给父进程：process.parentPort.postMessage、parentPort.postMessage、MessagePort.postMessage…… */
  post: (m: LoopReportMessage) => void;
  intervalMs?: number;
}

/** 在子进程或 worker 里开始每分钟上报一次。返回的 block 接 Watchdog 的 onBlock；stop 停掉。 */
export function startLoopReporter(o: LoopReporterOptions): { block: LoopMonitor["block"]; stop: () => void } {
  const m = new LoopMonitor(o);
  const send = () => {
    const w = m.roll();
    try {
      o.post({ type: LOOP_REPORT, v: 1, name: o.name, kind: o.kind, ...w });
    } catch {
      // 父进程那边没了（端口关了）：诊断不能把进程带倒。
    }
  };
  const timer = setInterval(() => perfTick("tick.loopReport", send), o.intervalMs ?? LOOP_WINDOW_MS);
  timer.unref?.();
  return {
    block: (b) => m.block(b),
    stop: () => {
      clearInterval(timer);
      m.stop();
    },
  };
}

export function isLoopReport(m: unknown): m is LoopReportMessage {
  if (!m || typeof m !== "object") return false;
  const r = m as Partial<LoopReportMessage>;
  return r.type === LOOP_REPORT && r.v === 1 && typeof r.name === "string" && (r.kind === "main" || r.kind === "utility" || r.kind === "worker");
}

/**
 * 收到的消息是事件循环报告就记进当前 perf 窗口（没装 PerfStats 时丢掉）并返回 true，不是返回 false（调用方接着当自己的消息处理）。
 * 内容不信：名字、数字在 PerfStats.loop 里再查一遍。
 */
export function acceptLoopReport(m: unknown): boolean {
  if (!isLoopReport(m)) return false;
  perfStats()?.loop(m.name, { kind: m.kind, eld: m.eld ?? null, start: m.start, ...(m.blocks ? { blocks: m.blocks } : {}) });
  return true;
}
