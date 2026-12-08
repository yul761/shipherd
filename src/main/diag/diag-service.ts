// 性能诊断的装配（BTL-242）：PerfStats、事件循环延迟直方图、每 60 秒滚一个窗口、渲染进程的报告、快照和导出。
import { monitorEventLoopDelay } from "node:perf_hooks";

type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>;
import { buildDiagnostics, readLogTail, type DiagnosticsFile } from "./diag-export";
import type { DiagSnapshot } from "../../shared/diag";
import { eldOf } from "./loop-report";
import type { BlockReport } from "./watchdog";
import { PerfStats, setPerfStats, type DiagMode, type EventLoopDelay, type RendererReport } from "./perf-stats";

export type { DiagSnapshot };

export const WINDOW_MS = 60_000;

export interface DiagServiceDeps {
  mode: DiagMode;
  now: () => number;
  log: (line: string) => void;
  logFile: string;
  /** 读日志尾巴之前把还攒着的行写进去（BTL-242 起日志是攒一会儿再写的）。 */
  flushLog?: () => Promise<void>;
  /** 导出时要的其他信息（版本、进程指标……）。 */
  info: () => Omit<Parameters<typeof buildDiagnostics>[0], "now" | "mode" | "current" | "history" | "logTail" | "rendererEvents" | "mailbox">;
  /** 弹保存对话框，返回选的路径（取消为 null）。 */
  pickSavePath: (defaultName: string) => Promise<string | null>;
  writeFile: (path: string, text: string) => Promise<void>;
  /** 每类进程累计用过的 CPU 秒数（app.getAppMetrics 的 cumulativeCPUUsage 按 type 加起来）。 */
  cpuTimes?: () => Record<string, number>;
  /** 渲染进程最近的崩溃、卡住、恢复（BTL-262）。 */
  rendererEvents?: () => unknown[] | Promise<unknown[]>;
  /** 信箱现在的状态（BTL-279）：导出时才读。 */
  mailbox?: () => unknown;
  /** BTL-299：每个窗口结束时的完整记录交给它（写进 perf-YYYY-MM-DD.jsonl）。 */
  perfLog?: (record: unknown) => void;
  /** 跟窗口一起记下的系统状态（空闲内存、主进程内存、CPU……）。 */
  sample?: () => Record<string, unknown>;
  /** 滚窗口之前先让看门狗查一下刚才是不是整个进程都停了（停了会调 pause，不把那段算进这个窗口）。 */
  beforeRoll?: () => void;
}

/** 直方图量的是定时器实际的间隔，里面包含采样间隔本身：减掉它，剩下的才是事件循环被占住的时间。 */
const WINDOW_RESOLUTION_MS = 20;
const MEASURE_RESOLUTION_MS = 10;

export class DiagService {
  readonly stats: PerfStats | null;
  private hist: IntervalHistogram | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 一段测量（snapshot(true) 重新开始）：自己的直方图和推送计数，跟 60 秒的窗口无关。 */
  private measureHist: IntervalHistogram | null = null;
  private measureStart: number | null = null;
  private measureSends: Record<string, { n: number; bytes: number }> = {};
  private measureInvokes = { n: 0, totalMs: 0 };
  private measureCpu: Record<string, number> = {};
  /** 系统睡着了（powerMonitor suspend 之后、resume 之前）：什么时候睡的。 */
  private suspendedAt: number | null = null;
  /** 上次醒来（resume）是什么时候：看门狗随后报的那次「整个进程停了」就是这次睡眠，不再记第二遍。 */
  private resumedAt: number | null = null;

  constructor(private readonly d: DiagServiceDeps) {
    this.stats = d.mode === "off" ? null : new PerfStats({ now: d.now, log: d.log, mode: d.mode });
  }

  start(): void {
    if (!this.stats || this.timer) return;
    setPerfStats(this.stats);
    try {
      this.hist = monitorEventLoopDelay({ resolution: WINDOW_RESOLUTION_MS });
      this.hist.enable();
    } catch (e) {
      this.d.log(`perf: event loop delay monitor unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.timer = setInterval(() => this.roll(), WINDOW_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.hist?.disable();
    this.hist = null;
    this.measureHist?.disable();
    this.measureHist = null;
    setPerfStats(null);
  }

  private eld(h: IntervalHistogram | null = this.hist, resolution = WINDOW_RESOLUTION_MS): EventLoopDelay | null {
    return eldOf(h, resolution);
  }

  /** register.ts 的 handle 包装里调：invoke 的同步时间（也算进当前测量段）。 */
  invoke(channel: string, ms: number): void {
    this.stats?.invoke(channel, ms);
    this.measureInvokes.n += 1;
    this.measureInvokes.totalMs += ms;
  }

  roll(): void {
    if (!this.stats) return;
    if (this.suspendedAt !== null) {
      // 说了要睡（suspend）却一直没有 resume（睡眠被否决、Windows 的 Modern Standby）：窗口定时器还在走，说明进程醒着，
      // 超过一个窗口就当醒了，不然性能记录会一直停到重启。
      if (this.d.now() - this.suspendedAt <= WINDOW_MS) return;
      this.resume("no resume event came after the suspend, but the app is running");
      return;
    }
    this.d.beforeRoll?.();
    const w = this.stats.roll(this.eld());
    this.hist?.reset();
    if (!this.d.perfLog) return;
    let sys: Record<string, unknown> | undefined;
    try {
      sys = this.d.sample?.();
    } catch {
      sys = undefined;
    }
    this.d.perfLog(sys ? { ...w, sys } : w);
  }

  /**
   * BTL-299：看门狗说整个进程停了 ms 毫秒（它自己的线程也一样没醒）。
   * 系统报过睡眠（suspend 之后还没醒，或者刚醒、醒来的时刻落在这段里）：同一次睡眠，resume 那边记过了，这里不再记。
   * 没报过：可能是没打招呼的睡眠，也可能是系统把整个进程饿住了（内存紧张、换页）——后者正是要查的卡死，
   * 所以窗口上记一笔，事件循环的统计照留，日志里两种可能都写上。
   */
  pause(ms: number): void {
    if (!this.stats) return;
    if (this.suspendedAt !== null) return;
    if (this.resumedAt !== null && this.d.now() - this.resumedAt <= ms) return;
    this.stats.notePause(ms);
    this.d.log(
      `perf: the whole app stopped for ${Math.round(ms / 1000)}s, the watchdog thread too, with no system sleep reported: ` +
        "either an unannounced sleep, or the OS starved the process (memory pressure, paging); kept in the event-loop stats",
    );
  }

  /**
   * BTL-309：看门狗量到主线程的一次阻塞（心跳晚了 200ms 以上）。睡着的时候（suspend 之后还没 resume）不算；
   * 刚醒、这段晚到的时间盖住了醒来的时刻的，是睡眠本身，也不算。
   */
  block(b: BlockReport): void {
    if (!this.stats || this.suspendedAt !== null) return;
    if (this.resumedAt !== null && this.d.now() - this.resumedAt <= b.ms) return;
    this.stats.block(b);
  }

  /** 系统要睡了（powerMonitor suspend）：先把这个窗口结了，睡着的时候不量。 */
  suspend(): void {
    if (!this.stats || this.suspendedAt !== null) return;
    this.roll();
    this.suspendedAt = this.d.now();
    this.stats.sleeping(true);
    this.hist?.disable();
    this.measureHist?.disable();
  }

  /** 醒了（powerMonitor resume，或者 roll 发现说了要睡却一直醒着）：从现在起开一个新窗口，睡着的那段不算。 */
  resume(why?: string): void {
    if (!this.stats || this.suspendedAt === null) return;
    const now = this.d.now();
    const asleep = Math.max(0, now - this.suspendedAt);
    this.suspendedAt = null;
    this.resumedAt = now;
    for (const h of [this.hist, this.measureHist]) {
      h?.reset();
      h?.enable();
    }
    this.stats.restart();
    this.stats.sleeping(false);
    this.stats.notePause(asleep);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = setInterval(() => this.roll(), WINDOW_MS);
      this.timer.unref?.();
    }
    this.d.log(
      why
        ? `perf: measuring again ${Math.round(asleep / 1000)}s after the suspend: ${why}`
        : `perf: system resumed after ${Math.round(asleep / 1000)}s asleep; that time is left out of the event-loop stats`,
    );
  }

  send(channel: string, args: readonly unknown[]): void {
    if (!this.stats) return;
    const data = args[1];
    const bytes = typeof data === "string" && channel === "pty:data" ? data.length : 0;
    this.stats.send(channel, bytes);
    const m = (this.measureSends[channel] ??= { n: 0, bytes: 0 });
    m.n += 1;
    m.bytes += bytes;
  }

  private cpuSince(): Record<string, number> {
    const now = this.d.cpuTimes?.() ?? {};
    const out: Record<string, number> = {};
    for (const [type, sec] of Object.entries(now)) out[type] = Math.round((sec - (this.measureCpu[type] ?? 0)) * 100) / 100;
    return out;
  }

  report(r: unknown): void {
    this.stats?.renderer(r as RendererReport);
  }

  /** resetMeasure：读完以后重新开始一段测量。 */
  snapshot(resetMeasure = false): DiagSnapshot | null {
    if (!this.stats) return null;
    const now = this.d.now();
    const snap: DiagSnapshot = {
      mode: this.d.mode, current: this.stats.current(), history: this.stats.history(), eld: this.eld(),
      measure: {
        sinceMs: this.measureStart === null ? 0 : now - this.measureStart,
        eld: this.eld(this.measureHist, MEASURE_RESOLUTION_MS),
        sends: structuredClone(this.measureSends),
        invokes: { n: this.measureInvokes.n, totalMs: Math.round(this.measureInvokes.totalMs) },
        cpuSec: this.cpuSince(),
      },
    };
    if (resetMeasure) {
      this.measureStart = now;
      this.measureSends = {};
      this.measureInvokes = { n: 0, totalMs: 0 };
      this.measureCpu = this.d.cpuTimes?.() ?? {};
      if (!this.measureHist) {
        try {
          this.measureHist = monitorEventLoopDelay({ resolution: MEASURE_RESOLUTION_MS });
          this.measureHist.enable();
        } catch {
          this.measureHist = null;
        }
      } else this.measureHist.reset();
    }
    return snap;
  }

  async build(): Promise<DiagnosticsFile> {
    const now = this.d.now();
    await this.d.flushLog?.();
    return buildDiagnostics({
      ...this.d.info(),
      now, mode: this.d.mode,
      // 还没结束的这一分钟也带上到现在为止的事件循环延迟（BTL-309：perf.eventLoop 的最后一项）。
      current: this.stats ? { ...this.stats.current(), eld: this.eld() } : { start: now, end: now, eld: null, sends: {}, invokes: {}, ops: {}, renderer: { longTasks: 0, totalMs: 0, maxMs: 0, xterm: null } },
      history: this.stats?.history() ?? [],
      rendererEvents: await this.rendererEvents(),
      mailbox: this.mailboxState(),
      logTail: await readLogTail(this.d.logFile),
    });
  }

  /** 渲染进程的事件在主进程里（BTL-310）：拿不到也照样导出。 */
  private async rendererEvents(): Promise<unknown[]> {
    try {
      return (await this.d.rendererEvents?.()) ?? [];
    } catch (e) {
      this.d.log(`diag: reading renderer events failed: ${String(e)}`);
      return [];
    }
  }

  /** 读信箱状态出错不该让整份诊断导不出来。 */
  private mailboxState(): unknown {
    try {
      return this.d.mailbox?.() ?? null;
    } catch (e) {
      this.d.log(`diag: reading the mailbox state failed: ${String(e)}`);
      return { error: String(e) };
    }
  }

  /** 导出：选了路径就写进去，返回路径；取消返回 null。 */
  async export(): Promise<string | null> {
    const stamp = new Date(this.d.now()).toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const path = await this.d.pickSavePath(`shipherd-diagnostics-${stamp}.json`);
    if (!path) return null;
    await this.d.writeFile(path, `${JSON.stringify(await this.build(), null, 2)}\n`);
    this.d.log(`perf: diagnostics exported to ${path}`);
    return path;
  }
}
