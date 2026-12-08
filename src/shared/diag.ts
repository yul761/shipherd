// 性能诊断（BTL-242）：主进程和渲染进程共用的类型。
export type DiagMode = "off" | "on" | "verbose";

export interface Timing {
  n: number;
  totalMs: number;
  maxMs: number;
}

export interface EventLoopDelay {
  p50: number;
  p99: number;
  max: number;
}

/**
 * BTL-309：一个窗口里心跳晚了 200ms 以上的阻塞。top：最长的几次（at 是墙钟毫秒）；by：按当时在跑的事（perfTick、IPC、op 的那一串）累加，
 * 没有计时包着的记成 (untimed)。
 */
export interface BlockSummary {
  n: number;
  totalMs: number;
  maxMs: number;
  top: { at: number; ms: number; doing: string | null }[];
  by: Record<string, Timing>;
}

/** BTL-309：别的进程（渲染进程、终端宿主、核心进程、worker）这个窗口里的事件循环。 */
/** main：Electron 主进程（BTL-310 以后它只管窗口、托盘、菜单；perf 窗口本身量的是装着 DiagService 的核心进程）。 */
export type ProcKind = "renderer" | "main" | "utility" | "worker";
export interface ProcLoop {
  kind: ProcKind;
  eld: EventLoopDelay | null;
  blocks?: BlockSummary;
  /** 这个窗口收到了几份报告（两边的分钟没对齐时可能是 2）。 */
  reports: number;
}

export interface PerfWindow {
  start: number;
  end: number;
  eld: EventLoopDelay | null;
  sends: Record<string, { n: number; bytes: number }>;
  invokes: Record<string, Timing>;
  ops: Record<string, Timing>;
  renderer: { longTasks: number; totalMs: number; maxMs: number; xterm: string | null };
  /** BTL-299：这个窗口里整个进程停过（系统睡眠、被系统挂起）多久、几次；那段时间不在 eld 里。 */
  paused?: { ms: number; n: number };
  /** BTL-309：主进程的阻塞（心跳晚了 200ms 以上），带当时在跑什么。 */
  blocks?: BlockSummary;
  /** BTL-309：别的进程报上来的事件循环，键是进程名（renderer、terminal-host、core、pool-1……）。 */
  procs?: Record<string, ProcLoop>;
}

export interface DiagSnapshot {
  mode: DiagMode;
  current: PerfWindow;
  history: PerfWindow[];
  /** 当前窗口到现在的事件循环延迟（不重置直方图）。 */
  eld: EventLoopDelay | null;
  /** 从上一次 snapshot(true) 到现在（测量用，e2e 的性能场景读它）。 */
  measure: {
    sinceMs: number;
    eld: EventLoopDelay | null;
    sends: Record<string, { n: number; bytes: number }>;
    /** 渲染进程调了多少次 invoke、handler 同步跑了多久。 */
    invokes: { n: number; totalMs: number };
    /** 每类进程（Browser = 主进程、Tab = 界面、GPU…）这段时间用的 CPU 秒数。 */
    cpuSec: Record<string, number>;
  };
}
