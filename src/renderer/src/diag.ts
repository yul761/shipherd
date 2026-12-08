// 性能诊断（BTL-242）：渲染进程的 long task 加起来，每分钟报给主进程一次（主进程写进 main.log 的 perf: 行）。
// BTL-309：再加上渲染进程自己的事件循环延迟（采样定时器晚了多久），和主进程、子进程的放在一起（导出诊断的 perf.eventLoop）。
import type { EventLoopDelay } from "../../shared/diag";

export interface LongTaskTotals {
  longTasks: number;
  totalMs: number;
  maxMs: number;
  xterm: string | null;
  /** 这一分钟窗口可见时的事件循环延迟；没采到样本为 null。 */
  eld?: EventLoopDelay | null;
}

/** 采样间隔：一秒十次，每次只是读一下时钟。 */
export const ELD_SAMPLE_MS = 100;
/** 一分钟最多 600 个样本；留点余量，超出的不记（不会发生，防的是定时器乱跑）。 */
const MAX_SAMPLES = 1_000;

export interface LongTaskReporterDeps {
  /** 订阅 long task；返回取消订阅。环境不支持时返回 null。 */
  observe: (onTask: (durationMs: number) => void) => (() => void) | null;
  send: (totals: LongTaskTotals) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (h: unknown) => void;
  intervalMs?: number;
  /** 单调时钟（performance.now）。 */
  now?: () => number;
  /** 窗口不可见：浏览器会把定时器压到一秒一次，这时的「晚」不是卡。 */
  hidden?: () => boolean;
  /** 订阅可见性变化（visibilitychange）；返回取消订阅。藏起来又很快露出来、中间一次采样都没跑到时，靠它把基准清掉。 */
  onVisibilityChange?: (fn: () => void) => () => void;
}

/** 终端现在用的渲染器（webgl / dom）：TerminalPane 设，随报告一起发。 */
let xtermRenderer: string | null = null;
export function setXtermRenderer(name: string | null): void {
  xtermRenderer = name;
}
export function currentXtermRenderer(): string | null {
  return xtermRenderer;
}

const pct = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

/** 样本（毫秒）换成 p50 / p99 / max；一个都没有为 null。 */
export function eldOfSamples(samples: number[]): EventLoopDelay | null {
  if (samples.length === 0) return null;
  const s = [...samples].sort((a, b) => a - b);
  const r = (v: number) => Math.round(v * 10) / 10;
  return { p50: r(pct(s, 50)), p99: r(pct(s, 99)), max: r(s[s.length - 1]) };
}

export function startLongTaskReporter(d: LongTaskReporterDeps): () => void {
  let acc = { longTasks: 0, totalMs: 0, maxMs: 0 };
  const now = d.now ?? (() => performance.now());
  let samples: number[] = [];
  let last: number | null = null;
  const sample = () => {
    const t = now();
    if (d.hidden?.()) {
      last = null;
      return;
    }
    if (last !== null && samples.length < MAX_SAMPLES) samples.push(Math.max(0, t - last - ELD_SAMPLE_MS));
    last = t;
  };
  const sampler = d.setInterval(sample, ELD_SAMPLE_MS);
  // 藏起来、露出来都从下一次采样重新算：藏着的时候定时器被压慢，那段「晚」不是卡。
  const unwatch = d.onVisibilityChange?.(() => (last = null));
  const unobserve = d.observe((ms) => {
    acc.longTasks += 1;
    acc.totalMs += ms;
    acc.maxMs = Math.max(acc.maxMs, ms);
  });
  const flush = () => {
    const x = xtermRenderer;
    const eld = eldOfSamples(samples);
    samples = [];
    // 什么都没有时不发（窗口一直藏着的时候）：闲着的 Shipherd 不多一次 IPC。
    if (acc.longTasks === 0 && x === null && eld === null) return;
    d.send({ longTasks: acc.longTasks, totalMs: Math.round(acc.totalMs), maxMs: Math.round(acc.maxMs), xterm: x, eld });
    acc = { longTasks: 0, totalMs: 0, maxMs: 0 };
  };
  const h = d.setInterval(flush, d.intervalMs ?? 60_000);
  return () => {
    d.clearInterval(h);
    d.clearInterval(sampler);
    unobserve?.();
    unwatch?.();
  };
}

/** 浏览器里的 PerformanceObserver（longtask）。 */
export function browserLongTaskObserver(onTask: (durationMs: number) => void): (() => void) | null {
  if (typeof PerformanceObserver === "undefined" || !PerformanceObserver.supportedEntryTypes?.includes("longtask")) return null;
  const o = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) onTask(e.duration);
  });
  o.observe({ type: "longtask", buffered: false });
  return () => o.disconnect();
}
