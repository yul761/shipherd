import { envValue } from "../../shared/legacy-env";
// 性能诊断（BTL-242）：默认开着、开销很低的计数。每 60 秒一个窗口，滚进最近一小时的环里；
// 窗口不闲（有 long task、事件循环 p99 高、有慢操作）时往 main.log 写一行 perf:，「导出诊断」把整个环导出去。
import { performance } from "node:perf_hooks";

import type { BlockSummary, DiagMode, EventLoopDelay, PerfWindow, ProcKind, ProcLoop, Timing } from "../../shared/diag";
import { addBlock, emptyBlocks, mergeBlocks, ownValue, putOwn } from "./blocks";

export type { BlockSummary, DiagMode, EventLoopDelay, PerfWindow, ProcKind, ProcLoop, Timing };

/** SHIPHERD_PERF_DIAG：0 / off 关掉；verbose 每个窗口都写一行；其余（默认）开着、闲的窗口不写。 */
export function diagMode(env: Record<string, string | undefined>): DiagMode {
  const v = (envValue(env, "PERF_DIAG") ?? "").trim().toLowerCase();
  if (v === "0" || v === "off" || v === "false") return "off";
  if (v === "verbose") return "verbose";
  return "on";
}

export interface RendererReport {
  longTasks: number;
  totalMs: number;
  maxMs: number;
  /** 终端用的是哪种渲染器（webgl / dom）；没有终端时不报。 */
  xterm?: string | null;
  /** BTL-309：渲染进程这一分钟的事件循环延迟（定时器晚了多久）。 */
  eld?: EventLoopDelay | null;
}

/** BTL-309：别的进程报上来的一个窗口（loop-report.ts 的消息去掉信封）。 */
export interface LoopReport {
  kind: ProcKind;
  eld: EventLoopDelay | null;
  blocks?: BlockSummary;
  /** 这份报告的窗口从什么时候开始（墙钟毫秒；子进程报的有，渲染进程的没有）：盖住醒来时刻的不算（里面是睡眠）。 */
  start?: number;
}

/** 渲染进程的报告不带起点：醒来后这么久以内收到的，可能盖住了睡眠。 */
const REPORT_WINDOW_MS = 60_000;

/** 一个窗口里最多记这么多个进程（线程池再大也不让窗口无限长）；进程名最长这么多字。 */
const MAX_PROCS = 32;
const MAX_PROC_NAME = 64;
const PROC_KINDS: readonly ProcKind[] = ["renderer", "main", "utility", "worker"];

/** 别的进程报来的 eld：每个数都得是非负的有限数，不然当没有。 */
function cleanEld(e: unknown): EventLoopDelay | null {
  if (!e || typeof e !== "object") return null;
  const { p50, p99, max } = e as Record<string, unknown>;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  return ok(p50) && ok(p99) && ok(max) ? { p50: round(p50), p99: round(p99), max: round(max) } : null;
}

export interface PerfStatsDeps {
  now: () => number;
  log: (line: string) => void;
  mode: DiagMode;
  /** IPC handler 超过这么久记一次日志（每个窗口每个通道一次）。 */
  slowIpcMs?: number;
  /** 命名的重活超过这么久记一次日志。 */
  slowOpMs?: number;
  /** 环里留几个窗口。 */
  keep?: number;
}

/** 闲的窗口：没有 long task、事件循环 p99 不高、没有慢的 IPC 和操作。 */
const BUSY_ELD_P99_MS = 50;

const round = (n: number): number => Math.round(n * 10) / 10;

function bump(map: Record<string, Timing>, key: string, ms: number): Timing {
  const t = (map[key] ??= { n: 0, totalMs: 0, maxMs: 0 });
  t.n += 1;
  t.totalMs = round(t.totalMs + ms);
  t.maxMs = Math.max(t.maxMs, round(ms));
  return t;
}

const kb = (bytes: number): string => (bytes >= 1024 * 1024 ? `${round(bytes / 1024 / 1024)}MB` : `${Math.round(bytes / 1024)}KB`);

export class PerfStats {
  private win: PerfWindow;
  private readonly ring: PerfWindow[] = [];
  /** 这个窗口里已经记过「慢」的通道和操作。 */
  private readonly slowLogged = new Set<string>();
  private readonly slowIpcMs: number;
  private readonly slowOpMs: number;
  private readonly keep: number;
  /** 系统睡着（suspend 之后还没 resume）：别的进程报上来的事件循环和阻塞都不收。 */
  private asleep = false;
  /** 最近一次醒来（墙钟）：起点早于它的报告里有睡着的那段，事件循环和阻塞不收。 */
  private wokeAt: number | null = null;

  constructor(private readonly d: PerfStatsDeps) {
    this.slowIpcMs = d.slowIpcMs ?? 20;
    this.slowOpMs = d.slowOpMs ?? 50;
    this.keep = d.keep ?? 60;
    this.win = this.fresh();
  }

  private fresh(): PerfWindow {
    return { start: this.d.now(), end: 0, eld: null, sends: {}, invokes: {}, ops: {}, renderer: { longTasks: 0, totalMs: 0, maxMs: 0, xterm: null } };
  }

  send(channel: string, bytes = 0): void {
    const s = (this.win.sends[channel] ??= { n: 0, bytes: 0 });
    s.n += 1;
    s.bytes += bytes;
  }

  invoke(channel: string, ms: number): void {
    bump(this.win.invokes, channel, ms);
    if (ms >= this.slowIpcMs) this.slow(`ipc ${channel}`, ms);
  }

  op(name: string, ms: number): void {
    bump(this.win.ops, name, ms);
    if (ms >= this.slowOpMs) this.slow(`op ${name}`, ms);
  }

  private slow(what: string, ms: number): void {
    if (this.slowLogged.has(what)) return;
    this.slowLogged.add(what);
    this.d.log(`perf-slow: ${what} ${Math.round(ms)}ms`);
  }

  renderer(r: RendererReport): void {
    if (!r || typeof r !== "object") return;
    const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
    const w = this.win.renderer;
    if (ok(r.longTasks)) w.longTasks += Math.round(r.longTasks);
    if (ok(r.totalMs)) w.totalMs = round(w.totalMs + r.totalMs);
    if (ok(r.maxMs)) w.maxMs = Math.max(w.maxMs, round(r.maxMs));
    if (typeof r.xterm === "string" && r.xterm.length <= 16) w.xterm = r.xterm;
    if (r.eld) this.loop("renderer", { kind: "renderer", eld: r.eld });
  }

  /** DiagService.suspend / resume 调：睡着时、以及盖住醒来时刻的报告，别的进程的事件循环和阻塞不收（主进程自己的阻塞在 DiagService.block 里挡）。 */
  sleeping(asleep: boolean): void {
    this.asleep = asleep;
    if (!asleep) this.wokeAt = this.d.now();
  }

  /** 这份报告的窗口里有没有睡着的时候。 */
  private spansSleep(start: number | undefined): boolean {
    if (this.asleep) return true;
    if (this.wokeAt === null) return false;
    return typeof start === "number" && Number.isFinite(start) ? start < this.wokeAt : this.d.now() - this.wokeAt <= REPORT_WINDOW_MS;
  }

  /** BTL-309：主线程的一次阻塞（看门狗量到心跳晚了 BLOCK_MS 以上）：多久、当时在跑什么。 */
  block(e: { ms: number; doing: string | null }): void {
    addBlock((this.win.blocks ??= emptyBlocks()), { at: this.d.now(), ms: e.ms, doing: e.doing });
  }

  /**
   * BTL-309：别的进程（渲染进程、终端宿主、核心进程、worker）这一分钟的事件循环。两边的分钟没对齐、一个窗口收到同一个进程两份时，
   * 合起来取大的（宁可报高，不把卡顿藏起来）。
   */
  loop(name: string, r: LoopReport): void {
    if (typeof name !== "string" || !name || name.length > MAX_PROC_NAME || !r || !PROC_KINDS.includes(r.kind)) return;
    // 「renderer」这个名字只给渲染进程（别的进程冒用会把数字并进渲染进程那一行）。
    if ((name === "renderer") !== (r.kind === "renderer")) return;
    // 「main」同理：只给主进程（BTL-310：主进程的报告经 notice 送到装着 DiagService 的核心进程）。
    if ((name === "main") !== (r.kind === "main")) return;
    if (this.spansSleep(r.start)) return;
    // 名字是子进程报的（可能是 __proto__）：按自己的属性读写（见 blocks.ts 的 ownValue）。
    const procs = (this.win.procs ??= {});
    const eld = cleanEld(r.eld);
    const cur = ownValue(procs, name);
    if (!cur) {
      if (Object.keys(procs).length >= MAX_PROCS) return;
      const p: ProcLoop = { kind: r.kind, eld, reports: 1 };
      if (r.blocks) mergeBlocks((p.blocks = emptyBlocks()), r.blocks);
      putOwn(procs, name, p);
      return;
    }
    cur.reports += 1;
    cur.eld = cur.eld && eld ? { p50: Math.max(cur.eld.p50, eld.p50), p99: Math.max(cur.eld.p99, eld.p99), max: Math.max(cur.eld.max, eld.max) } : (cur.eld ?? eld);
    if (r.blocks) mergeBlocks((cur.blocks ??= emptyBlocks()), r.blocks);
  }

  /** BTL-299：这个窗口里整个进程停过（系统睡眠等）：停了多久、几次。 */
  notePause(ms: number): void {
    const p = (this.win.paused ??= { ms: 0, n: 0 });
    p.ms += Math.round(ms);
    p.n += 1;
  }

  /** 丢掉当前窗口，从现在重新开始（系统睡醒：睡之前的已经滚过了）。 */
  restart(): void {
    this.win = this.fresh();
    this.slowLogged.clear();
  }

  /** 当前窗口（还没结束）的一份拷贝。 */
  current(): PerfWindow {
    return structuredClone({ ...this.win, end: this.d.now() });
  }

  history(): PerfWindow[] {
    return structuredClone(this.ring);
  }

  /** 结束当前窗口：放进环里，不闲（或 verbose）时写一行 perf:，再开一个新窗口。 */
  roll(eld: EventLoopDelay | null): PerfWindow {
    const w = this.win;
    w.end = this.d.now();
    w.eld = eld;
    this.ring.push(w);
    while (this.ring.length > this.keep) this.ring.shift();
    if (this.d.mode === "verbose" || this.busy(w)) this.d.log(this.line(w));
    this.win = this.fresh();
    this.slowLogged.clear();
    return w;
  }

  private busy(w: PerfWindow): boolean {
    if (w.renderer.longTasks > 0) return true;
    if (w.eld && w.eld.p99 >= BUSY_ELD_P99_MS) return true;
    if (w.blocks && w.blocks.n > 0) return true;
    if (Object.values(w.procs ?? {}).some((p) => (p.eld && p.eld.p99 >= BUSY_ELD_P99_MS) || (p.blocks?.n ?? 0) > 0)) return true;
    return Object.values(w.ops).some((t) => t.maxMs >= this.slowOpMs) || Object.values(w.invokes).some((t) => t.maxMs >= this.slowIpcMs);
  }

  line(w: PerfWindow): string {
    const secs = Math.round((w.end - w.start) / 1000);
    const eld = w.eld ? `eld p50=${round(w.eld.p50)} p99=${round(w.eld.p99)} max=${round(w.eld.max)}` : "eld -";
    const sends = Object.entries(w.sends)
      .sort((a, b) => b[1].n - a[1].n)
      .map(([c, s]) => (s.bytes > 0 ? `${c}=${s.n}/${kb(s.bytes)}` : `${c}=${s.n}`))
      .join(" ");
    const invokeN = Object.values(w.invokes).reduce((a, t) => a + t.n, 0);
    const topInvokes = Object.entries(w.invokes)
      .sort((a, b) => b[1].totalMs - a[1].totalMs)
      .slice(0, 5)
      .map(([c, t]) => `${c} n=${t.n} t=${Math.round(t.totalMs)} max=${Math.round(t.maxMs)}`)
      .join(", ");
    const ops = Object.entries(w.ops)
      .sort((a, b) => b[1].totalMs - a[1].totalMs)
      .map(([c, t]) => `${c} n=${t.n} t=${Math.round(t.totalMs)} max=${Math.round(t.maxMs)}`)
      .join(", ");
    const r = w.renderer;
    const b = w.blocks;
    const blocks = b && b.n > 0 ? [`blocks n=${b.n} t=${Math.round(b.totalMs)} max=${Math.round(b.maxMs)} top ${b.top.slice(0, 3).map((t) => `${t.ms}ms ${t.doing ?? "-"}`).join(", ")}`] : [];
    const procs = Object.entries(w.procs ?? {}).map(([name, p]) => `${name} ${p.eld ? `p99=${round(p.eld.p99)} max=${round(p.eld.max)}` : "eld -"}${p.blocks?.n ? ` blocks=${p.blocks.n}` : ""}`);
    return [
      `perf: ${secs}s ${eld}`,
      `send ${sends || "-"}`,
      `ipc n=${invokeN}${topInvokes ? ` top ${topInvokes}` : ""}`,
      `ops ${ops || "-"}`,
      `renderer longtask n=${r.longTasks} t=${Math.round(r.totalMs)} max=${Math.round(r.maxMs)} xterm=${r.xterm ?? "-"}`,
      ...(w.paused ? [`paused ${Math.round(w.paused.ms / 1000)}s n=${w.paused.n}`] : []),
      ...blocks,
      ...(procs.length ? [`procs ${procs.join(", ")}`] : []),
    ].join(" | ");
  }
}

/** 全局的那一份（index.ts 装上）：深处的模块（discovery、conv）不用一路传进去。没装时 perfOp 只是直接调用。 */
let active: PerfStats | null = null;

export function setPerfStats(s: PerfStats | null): void {
  active = s;
}

export function perfStats(): PerfStats | null {
  return active;
}

/**
 * 主线程正在做什么（BTL-299）：同步的一层套一层（ipc、op、op 的部分），和还没结束的异步 op。
 * 装了 sink（看门狗）才记；每次进出拼一个短字符串交给它，看门狗 worker 在主线程卡住时把它写进日志。
 */
let activitySink: ((text: string) => void) | null = null;
const syncStack: string[] = [];
/** 和 syncStack 一一对应：每一层开始的时刻（BTL-309 量最长的一段）。 */
const syncStart: number[] = [];
const asyncRunning = new Map<string, number>();

export function setActivitySink(fn: ((text: string) => void) | null): void {
  activitySink = fn;
  syncStack.length = 0;
  syncStart.length = 0;
  asyncRunning.clear();
}

/** BTL-309：短于这个的同步活不记成「最长的一段」（看门狗只关心 200ms 以上的阻塞）。 */
export const LONG_SPAN_MIN_MS = 50;
let spanTracking = false;
let longest: { text: string; ms: number } | null = null;

/** BTL-309：看门狗开着时打开：每段计时的同步活结束时比一下长短，留下最长的一段（和它所在的那一串）。 */
export function setSpanTracking(on: boolean): void {
  spanTracking = on;
  longest = null;
  syncStack.length = 0;
  syncStart.length = 0;
}

/** BTL-309：上次取之后结束的最长一段同步活（至少 LONG_SPAN_MIN_MS），取完清空。看门狗每次心跳取一次。 */
export function takeLongestSpan(): { text: string; ms: number } | null {
  const l = longest;
  longest = null;
  return l;
}

function publishActivity(): void {
  const sync = syncStack.join(" > ");
  const running = [...asyncRunning.keys()].join(", ");
  activitySink?.([sync, running ? `async ${running}` : ""].filter(Boolean).join("; "));
}

function enter(name: string): boolean {
  if (!activitySink && !spanTracking) return false;
  syncStack.push(name);
  syncStart.push(performance.now());
  if (activitySink) publishActivity();
  return true;
}

function leave(entered: boolean): void {
  if (!entered) return;
  const t0 = syncStart.pop();
  if (spanTracking && t0 !== undefined) {
    const ms = performance.now() - t0;
    // 外层包着内层，一样长时外层后结束、留外层（同一次阻塞里最外面那个名字最好认）。
    if (ms >= LONG_SPAN_MIN_MS && (!longest || ms >= longest.ms)) longest = { text: syncStack.join(" > "), ms: round(ms) };
  }
  syncStack.pop();
  if (activitySink) publishActivity();
}

/** 只报名字、不计时（IPC handler 有自己的计时）。 */
export function perfActivity<T>(name: string, fn: () => T): T {
  const entered = enter(name);
  try {
    return fn();
  } finally {
    leave(entered);
  }
}

/** 计时一段同步的重活（出错也记上）。 */
export function perfOp<T>(name: string, fn: () => T): T {
  const s = active;
  const entered = enter(name);
  if (!s) {
    try {
      return fn();
    } finally {
      leave(entered);
    }
  }
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    s.op(name, performance.now() - t0);
    leave(entered);
  }
}

export interface PerfParts {
  /** 计时一部分；同一部分可以进出多次（循环里每个 ticket 一次），时间累加。 */
  run<T>(part: string, fn: () => T): T;
  /** 每个部分记一次 op，名字是 `前缀.部分`（导出诊断的 ops 里能看到一次重活里时间花在哪）。 */
  done(): void;
}

const NO_PARTS: PerfParts = { run: (_part, fn) => fn(), done: () => undefined };
const namedParts = (prefix: string): PerfParts => ({ run: (part, fn) => perfActivity(`${prefix}.${part}`, fn), done: () => undefined });

/**
 * 把一段重活拆成几部分计时（BTL-265）：循环里每次进出只是两次 performance.now()，结束时每部分记一次 op。
 * 没装 PerfStats 时什么都不记。部分里套部分时外层的时间包含内层的。
 */
export function perfParts(prefix: string): PerfParts {
  const s = active;
  if (!s) return activitySink || spanTracking ? namedParts(prefix) : NO_PARTS;
  const totals = new Map<string, number>();
  return {
    run(part, fn) {
      const t0 = performance.now();
      const entered = enter(`${prefix}.${part}`);
      try {
        return fn();
      } finally {
        totals.set(part, (totals.get(part) ?? 0) + performance.now() - t0);
        leave(entered);
      }
    },
    done() {
      for (const [part, ms] of totals) s.op(`${prefix}.${part}`, ms);
      totals.clear();
    },
  };
}

/** 一个异步的活开始了：「正在做」里带上它，直到返回的 leave 被调。没装 sink 时什么都不做。 */
function enterAsync(name: string): () => void {
  if (!activitySink) return () => undefined;
  asyncRunning.set(name, (asyncRunning.get(name) ?? 0) + 1);
  publishActivity();
  return () => {
    if (!activitySink) return;
    const n = (asyncRunning.get(name) ?? 1) - 1;
    if (n > 0) asyncRunning.set(name, n);
    else asyncRunning.delete(name);
    publishActivity();
  };
}

/** 计时一段异步的活（从开始到结束的墙钟时间，含等待）。 */
export async function perfOpAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const s = active;
  const leaveAsync = enterAsync(name);
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    s?.op(name, performance.now() - t0);
    leaveAsync();
  }
}

/**
 * 定时器、后台的一拍（BTL-299）：同步的那一段按 perfOp 计时；返回 promise 的，结束之前「正在做」里一直带着它（async 名字），
 * 后面某段续体卡住主线程时，看门狗写的那一行至少知道是谁的。
 * 返回的 promise 和原来的一样结束（失败的照样失败）：调用方 `void perfTick(...)` 时，没接住的失败照旧走到
 * unhandledRejection、写进日志。不能在原 promise 上挂一对处理函数再交回原 promise：那样失败就算被「处理」了，悄悄没了。
 */
export function perfTick<T>(name: string, fn: () => T): T {
  const r = perfOp(name, fn);
  if (!(r instanceof Promise)) return r;
  const leaveAsync = enterAsync(name);
  return r.then(
    (v: unknown) => {
      leaveAsync();
      return v;
    },
    (e: unknown) => {
      leaveAsync();
      throw e;
    },
  ) as T;
}
