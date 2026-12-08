// 主线程看门狗（BTL-299）两边共用的部分：一块 SharedArrayBuffer（主线程的心跳、正在做什么；worker 自己的心跳和停顿），
// 和不碰 IO 的判断（主线程卡住了没有、是不是整个进程都停了）。worker 线程不跑任何业务代码，主线程卡死时它照样醒着，
// 把「卡在哪」写进日志文件；强退以后也看得到。

/** 主线程超过这么久没心跳，算卡住，写一条。 */
export const STALL_MS = 3_000;
/** 不到 STALL_MS、但超过这么久的阻塞：恢复时写一条（每分钟一次的 2–3 秒阻塞就是这种，要知道是谁）。 */
export const BLOCKED_MS = 1_000;
/** 卡住期间，正在做的事变了、或者又过了这么久，再写一条（强退前最后一条就是卡在哪）。 */
export const STALL_UPDATE_MS = 10_000;
/** worker 自己隔这么久没醒：整个进程都停了（系统睡眠、DarkWake、被系统挂起），不是主线程卡。 */
export const PAUSE_MS = 10_000;
/**
 * 看门狗用的钟：单调的毫秒数，主线程和 worker 是同一个钟。不用 Date.now：醒来后系统往回校时间会让「卡了多久」变成负数、
 * 看门狗一直看不见，往前跳 10 秒以上又会误报成整个进程停了。
 */
export const monotonicMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);
/**
 * BTL-309：心跳和 worker 都是 100ms 一次，才量得出 200ms 的阻塞（BLOCK_MS）。主线程这边每次只是读一次单调钟、写一个数，
 * worker 在自己的线程上读共享内存：一秒十次加起来不到 0.1ms。
 */
export const WORKER_TICK_MS = 100;
export const MAIN_BEAT_MS = 100;
/** BTL-309：心跳晚到这么久（扣掉心跳本身的间隔）算一次阻塞，记进当前 perf 窗口（卡了多久、在跑什么）。 */
export const BLOCK_MS = 200;
/** worker 看到心跳已经这么久没来，就把主线程正在做的事记下来（阻塞结束时主线程按这次阻塞的起点取回）。 */
export const BLOCK_SNAPSHOT_AGE_MS = MAIN_BEAT_MS + BLOCK_MS / 2;

const F64 = 8;
const MAIN_BEAT = 0;
const WORKER_TICK = 1;
const WORKER_GAP_MS = 2;
const WORKER_GAP_END = 3;
/** worker 记下的那次阻塞是从哪个心跳开始的。 */
const BLOCK_SINCE = 4;
/** BTL-309：worker 自己最近一次没按时醒（2 个 tick 以上）的间隔和结束时刻：主线程据此分清「只有主线程卡」和「整个进程都停了」。 */
const WORKER_LAST_GAP_MS = 6;
const WORKER_LAST_GAP_END = 7;
const I32_OFFSET = F64 * 8;
const TEXT_BYTES = 512;
/** 两段文字：主线程写的「正在做什么」、worker 写的「这次阻塞时在做什么」。每段前面两个 Int32：序号和长度。 */
const TEXT_HEAD = 8;
const ACTIVITY_OFFSET = I32_OFFSET;
const BLOCK_TEXT_OFFSET = ACTIVITY_OFFSET + TEXT_HEAD + TEXT_BYTES;
const SIZE = BLOCK_TEXT_OFFSET + TEXT_HEAD + TEXT_BYTES;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 一段只有一方写、另一方读的 UTF-8：用序号（写之前、写完各加一）防止读到写了一半的。 */
class SharedText {
  private readonly i: Int32Array;
  private readonly bytes: Uint8Array;

  constructor(sab: SharedArrayBuffer, offset: number) {
    this.i = new Int32Array(sab, offset, 2);
    this.bytes = new Uint8Array(sab, offset + TEXT_HEAD, TEXT_BYTES);
  }

  write(s: string): void {
    Atomics.add(this.i, 0, 1);
    const { written } = encoder.encodeInto(s, this.bytes);
    Atomics.store(this.i, 1, written);
    Atomics.add(this.i, 0, 1);
  }

  /** 正好在写就重读，几次都没读到完整的就返回 null。 */
  read(): string | null {
    for (let k = 0; k < 5; k++) {
      const a = Atomics.load(this.i, 0);
      // 序号是 Int32，加到头会变成负数：用位运算看奇偶（负的奇数 % 2 是 -1）。
      if ((a & 1) === 1) continue;
      const len = Math.min(Atomics.load(this.i, 1), TEXT_BYTES);
      const s = decoder.decode(this.bytes.slice(0, len));
      if (Atomics.load(this.i, 0) === a) return s;
    }
    return null;
  }
}

/**
 * 共享内存的读写。数字用 Float64Array（8 字节对齐的写在 x64、arm64 上不会读到半个）；
 * 「正在做什么」和「阻塞时在做什么」各是一段 UTF-8（SharedText）。
 */
export class WatchdogMemory {
  readonly sab: SharedArrayBuffer;
  private readonly f: Float64Array;
  private readonly text: SharedText;
  private readonly blockText: SharedText;
  private last = "";

  constructor(sab?: SharedArrayBuffer) {
    this.sab = sab ?? new SharedArrayBuffer(SIZE);
    this.f = new Float64Array(this.sab, 0, F64);
    this.text = new SharedText(this.sab, ACTIVITY_OFFSET);
    this.blockText = new SharedText(this.sab, BLOCK_TEXT_OFFSET);
  }

  beat(now: number): void {
    this.f[MAIN_BEAT] = now;
  }
  mainBeat(): number {
    return this.f[MAIN_BEAT];
  }

  /** gapMs：这次是整个进程停过（≥ PAUSE_MS）；sinceLast：离 worker 上次醒的间隔（没按时醒的记下来）。 */
  workerTick(now: number, gapMs?: number, sinceLast?: number): void {
    if (gapMs !== undefined) {
      this.f[WORKER_GAP_MS] = gapMs;
      this.f[WORKER_GAP_END] = now;
    }
    if (sinceLast !== undefined && sinceLast >= WORKER_LATE_MS) {
      this.f[WORKER_LAST_GAP_MS] = sinceLast;
      this.f[WORKER_LAST_GAP_END] = now;
    }
    this.f[WORKER_TICK] = now;
  }
  worker(): WorkerState {
    return { tick: this.f[WORKER_TICK], gapMs: this.f[WORKER_GAP_MS], gapEnd: this.f[WORKER_GAP_END], lastGapMs: this.f[WORKER_LAST_GAP_MS], lastGapEnd: this.f[WORKER_LAST_GAP_END] };
  }

  /** 主线程：正在做的事（和上次一样就不写）。 */
  setActivity(s: string): void {
    if (s === this.last) return;
    this.last = s;
    this.text.write(s);
  }

  /** worker：读正在做的事；正好在写就重读，几次都没读到完整的就返回 null。 */
  activity(): string | null {
    return this.text.read();
  }

  /** worker（BTL-309）：从心跳 since 开始的这次阻塞，主线程正在做 doing。先写文字再写起点，读的一方先读起点。 */
  setBlockDoing(since: number, doing: string): void {
    this.f[BLOCK_SINCE] = Number.NaN;
    this.blockText.write(doing);
    this.f[BLOCK_SINCE] = since;
  }

  /** 主线程（BTL-309）：从心跳 since 开始的那次阻塞，worker 看到的在做什么；worker 没看到（或看到的是别的一次）为 null。 */
  blockDoing(since: number): string | null {
    if (this.f[BLOCK_SINCE] !== since) return null;
    const s = this.blockText.read();
    return this.f[BLOCK_SINCE] === since ? s : null;
  }
}

/** worker 这么久没醒（两个 tick）才算它也没按时醒。 */
export const WORKER_LATE_MS = 2 * WORKER_TICK_MS;

export interface WorkerState {
  tick: number;
  gapMs: number;
  gapEnd: number;
  lastGapMs: number;
  lastGapEnd: number;
}

/**
 * BTL-309：主线程这次晚到的心跳（gapStart → now，不到 PAUSE_MS）里，worker 是不是也一样没醒？是的话是整个进程停了
 * （系统把进程饿住、换页、定时器被合并），不是主线程自己卡住。worker 没醒的时间占到这段的四分之三以上才算。
 */
export function workerStalledToo(w: WorkerState, gapStart: number, now: number): boolean {
  if (w.tick === 0) return false;
  const need = Math.max(WORKER_LATE_MS, 0.75 * (now - gapStart));
  // worker 还没醒（它上次醒在这段开头附近），或者刚醒、已经记下了自己晚了多久。
  if (now - w.tick >= need) return true;
  return w.lastGapEnd >= gapStart && w.lastGapMs >= need;
}

/**
 * 主线程这次心跳离上次 gapMs：是整个进程都停了（worker 也一样没醒）吗？
 * worker 可能还没醒（它上次心跳也停在差不多同一时刻），也可能刚醒、已经记下了自己的停顿。
 */
export function wholeProcessPaused(w: Pick<WorkerState, "tick" | "gapMs" | "gapEnd">, gapStart: number, now: number): boolean {
  if (now - gapStart < PAUSE_MS) return false;
  // worker 还从来没醒过（没起来）：什么都说明不了。
  if (w.tick === 0) return false;
  if (now - w.tick >= PAUSE_MS) return true;
  return w.gapMs >= PAUSE_MS && w.gapEnd >= gapStart;
}

export type StallEvent =
  | { kind: "stuck"; ms: number; doing: string | null }
  | { kind: "still"; ms: number; doing: string | null }
  | { kind: "recovered"; ms: number; doing: string | null }
  | { kind: "blocked"; ms: number; doing: string | null }
  | { kind: "paused"; ms: number };

/** worker 每次醒来调一次：看主线程有没有卡住、自己是不是停过（整个进程停了）。不碰 IO，返回要写的事件。 */
export class StallDetector {
  private lastTick: number | null = null;
  /** 主线程卡住的那一段：从什么时候算起、上次写的时候在做什么、什么时候写的。 */
  private stall: { since: number; doing: string | null; wroteAt: number } | null = null;
  /** 超过 BLOCKED_MS、还没到 STALL_MS 的那一段：从什么时候算起、看到它在做什么（恢复时写）。 */
  private short: { since: number; doing: string | null } | null = null;
  /** 整个进程停过：卡住的时间从醒来那一刻重新算，不把睡着的时间算成主线程卡住。 */
  private resumedAt = 0;

  constructor(private readonly mem: WatchdogMemory) {}

  tick(now: number): StallEvent[] {
    const out: StallEvent[] = [];
    const gap = this.lastTick === null ? 0 : now - this.lastTick;
    this.lastTick = now;
    if (gap >= PAUSE_MS) {
      this.mem.workerTick(now, gap);
      out.push({ kind: "paused", ms: gap });
      this.short = null;
      const beat = this.mem.mainBeat();
      if (this.stall && beat <= this.stall.since) {
        // 停之前主线程就卡着，到现在也还没有新心跳：多半是同一次卡死（内存紧张时这个线程也一起被饿住），
        // 接着从原来的起点算，不从醒来重新算（不然最后报的时长会少掉前面那段）。
        return out;
      }
      if (this.stall) {
        // 停的时候主线程已经缓过来了：那一段到它的新心跳为止。
        out.push({ kind: "recovered", ms: Math.max(0, beat - this.stall.since), doing: this.stall.doing });
        this.stall = null;
      }
      this.resumedAt = now;
      return out;
    }
    this.mem.workerTick(now, undefined, gap);
    const since = Math.max(this.mem.mainBeat(), this.resumedAt);
    const age = now - since;
    // BTL-309：心跳晚了：记下这一刻主线程在做什么（卡着时换了事就记最新的），主线程缓过来以后取回去。
    if (age >= BLOCK_SNAPSHOT_AGE_MS && since === this.mem.mainBeat()) {
      const doing = this.mem.activity();
      if (doing !== null) this.mem.setBlockDoing(since, doing);
    }
    if (age < STALL_MS) {
      if (this.stall) {
        out.push({ kind: "recovered", ms: Math.max(0, this.mem.mainBeat() - this.stall.since), doing: this.stall.doing });
        this.stall = null;
        this.short = null;
      } else if (this.short && this.short.since !== since) {
        // 恢复了（有了新心跳）：这一段到新心跳为止。
        out.push({ kind: "blocked", ms: Math.max(0, this.mem.mainBeat() - this.short.since), doing: this.short.doing });
        this.short = null;
      }
      if (age >= BLOCKED_MS && (!this.short || this.short.since !== since)) this.short = { since, doing: this.mem.activity() };
      return out;
    }
    this.short = null;
    const doing = this.mem.activity();
    if (!this.stall || this.stall.since !== since) {
      this.stall = { since, doing, wroteAt: now };
      out.push({ kind: "stuck", ms: age, doing });
    } else if (doing !== this.stall.doing || now - this.stall.wroteAt >= STALL_UPDATE_MS) {
      this.stall.doing = doing;
      this.stall.wroteAt = now;
      out.push({ kind: "still", ms: age, doing });
    }
    return out;
  }
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/**
 * 写进日志文件的一行（和 main.log 同样的格式：ISO 时间 + 内容）。
 * label：不是应用主进程时写上是哪个进程（BTL-309：核心进程、终端宿主也跑看门狗），比如 watchdog[core]。
 */
export function stallLine(e: StallEvent, now: number, label?: string): string {
  const at = new Date(now).toISOString();
  const watchdog = label ? `watchdog[${label}]` : "watchdog";
  return line(e, at).replace(" watchdog:", ` ${watchdog}:`);
}

function line(e: StallEvent, at: string): string {
  switch (e.kind) {
    case "stuck":
      return `${at} watchdog: main thread not responding for ${secs(e.ms)}; doing: ${e.doing || "-"}`;
    case "still":
      return `${at} watchdog: main thread still not responding after ${secs(e.ms)}; doing: ${e.doing || "-"}`;
    case "recovered":
      return `${at} watchdog: main thread responding again after ${secs(e.ms)} (was doing: ${e.doing || "-"})`;
    case "blocked":
      return `${at} watchdog: main thread blocked for ${secs(e.ms)} (doing: ${e.doing || "- (untimed work)"})`;
    case "paused":
      // 这个线程自己也没醒：系统睡眠，或者系统把整个进程饿住了（内存紧张、换页）。分不清，两种都写上；主线程那边再对一下有没有报过睡眠。
      return `${at} watchdog: the whole app, this watchdog thread too, did not run for ${secs(e.ms)} (system sleep, or the OS starved the process)`;
  }
}
