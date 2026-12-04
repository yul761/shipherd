// Windows 读进程表挪到 worker 线程（BTL-299）。koffi 调系统接口是同步的：NtQuerySystemInformation 加上几十个
// OpenProcess + 读命令行，内存紧张、杀毒软件扫描时一次要几秒，以前就在主线程上，整个界面跟着卡。
// 这里是两边的协议和不依赖 Electron 的部分；worker 入口是 proc-table-worker.ts，起 worker 的 ?nodeWorker 引用在
// proc-table-worker-host.ts（只有 index.ts 引用，vitest 不认识）。
import type { ProcTable } from "./proc-table";
import type { ProcReadOptions, WinNative } from "./win-native";

export interface TableRequest {
  id: number;
  full: boolean;
  /** 除了主进程自己，这次还要命令行的 pid（主线程登记的 setCmdlineScope 加上这次的 extraPids）。 */
  pids: number[];
}

/** load：原生读法在 worker 里加载、绑定不起来（不是这一次读出错）：这个 worker 以后每次都会一样失败。 */
export type TableReply = { id: number; ok: true; table: ProcTable; ms: number } | { id: number; ok: false; error: string; load?: boolean; ms: number };

export interface PortLike {
  on(event: "message", fn: (m: TableRequest) => void): unknown;
  postMessage(m: TableReply): void;
}

/** worker 这一侧：每来一个请求读一次表，结果（或错误）原样发回去。 */
export function serveProcTable(port: PortLike, native: () => WinNative, now: () => number = () => performance.now()): void {
  port.on("message", (req) => {
    const t0 = now();
    let n: WinNative;
    try {
      n = native();
    } catch (e) {
      port.postMessage({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e), load: true, ms: now() - t0 });
      return;
    }
    try {
      const table = n.procTable({ full: req.full, extraPids: req.pids });
      port.postMessage({ id: req.id, ok: true, table, ms: now() - t0 });
    } catch (e) {
      port.postMessage({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e), ms: now() - t0 });
    }
  });
}

export interface TableWorkerLike {
  postMessage(m: TableRequest): void;
  on(event: "message", fn: (m: TableReply) => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  on(event: "exit", fn: (code: number) => void): unknown;
  unref(): void;
  terminate(): Promise<number>;
}

export interface NativeTableWorkerDeps {
  spawn: () => TableWorkerLike;
  log: (msg: string) => void;
  /** worker 处理一个请求（从它开始处理算，不算前面排队的）这么久没回：这次算失败（退回 PowerShell），worker 停掉，下次重起。 */
  timeoutMs?: number;
}

/** 一次都没读成就接连坏掉（起不来、崩溃）这么多次：不再用 worker，回到主线程上读。 */
export const WORKER_GIVE_UP = 3;
export const WORKER_TIMEOUT_MS = 60_000;

/**
 * 主线程这一侧：把读表的请求交给 worker，按 id 对上回复。worker 用到时才起；崩了、超时了下次重起。
 * read 返回 null：worker 用不了（起不来，或者接连坏了 WORKER_GIVE_UP 次），调用方自己在主线程上读。
 * worker 里的原生读法报错：照样抛出去，和主线程上读出错一样（调用方退回 PowerShell）。
 * 原生读法在 worker 里加载不起来（koffi 在 worker 线程里 require、绑定失败，BTL-299 审查）算 worker 坏了：
 * 不然主线程那边按原生的间隔采样，每次却都去起 PowerShell。还没读成过一张表就接连读出错的也算（多半是 worker 里的环境不对）；
 * 读成过以后再出错不算：那是系统这会儿的情况（内存紧张），换到主线程上读只会把主线程卡住。
 */
export class NativeTableWorker {
  private worker: TableWorkerLike | null = null;
  /** 按发出的顺序排着；worker 一个一个处理，只有排在最前面的那个在计时。 */
  private readonly pending = new Map<number, { resolve: (t: ProcTable) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> | null }>();
  private nextId = 1;
  private failures = 0;
  /** 读成过一张表了：之后读出错不再算 worker 坏了。 */
  private everRead = false;
  /**
   * 因为超时叫停、还没真退出的 worker。超时的那个多半卡在原生系统调用里，terminate 打断不了它：
   * 它还在的时候不起新的（不然内存越紧、卡住的线程越多），这一次直接算没读成，调用方改用 PowerShell。
   * 也不算「坏掉」：放弃 worker 就是回到主线程上读，只会更糟。
   */
  private readonly lingering = new Set<TableWorkerLike>();
  private gaveUp = false;
  private stopped = false;

  constructor(private readonly d: NativeTableWorkerDeps) {}

  read(o: ProcReadOptions, scope: Iterable<number>): Promise<ProcTable> | null {
    if (this.gaveUp) return null;
    // 退出时停掉了：还来的读（退出途中的最后一次采样）不能退回主线程同步读，这一次算没读成（PowerShell）。
    if (this.stopped) return Promise.reject(new Error("the process table worker was stopped (quitting)"));
    if (!this.worker && this.lingering.size > 0) {
      return Promise.reject(new Error("the last process table worker is still stuck in its read and has not exited; not starting another"));
    }
    const w = this.ensure();
    if (!w) return null;
    const id = this.nextId++;
    const pids = [...scope, ...(o.extraPids ?? [])];
    return new Promise<ProcTable>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, timer: null });
      try {
        w.postMessage({ id, full: o.full === true, pids });
      } catch (e) {
        this.settle(id, null, e instanceof Error ? e : new Error(String(e)));
        this.drop(w, `posting to it failed: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      this.armFirst(w);
    });
  }

  /**
   * 给 worker 正在处理的那个（排在最前面的）开始计时（BTL-299 审查）：从发出时就算的话，排在一个慢的 full 读后面的
   * 请求会把排队的时间也算进去，先到时限，把正在干活的 worker 杀掉。
   */
  private armFirst(w: TableWorkerLike): void {
    const first = this.pending.entries().next();
    if (first.done || first.value[1].timer !== null) return;
    const [id, p] = first.value;
    const ms = this.d.timeoutMs ?? WORKER_TIMEOUT_MS;
    p.timer = setTimeout(() => {
      if (!this.pending.has(id) || this.worker !== w) return;
      this.settle(id, null, new Error(`the worker did not answer in ${Math.round(ms / 1000)}s`));
      // 卡在系统调用里的 worker 留着也没用：停掉，下次重起（不算「坏掉」：主线程上读只会一样慢）。
      this.drop(w, null, true);
    }, ms);
    p.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.worker) this.drop(this.worker, null);
  }

  private ensure(): TableWorkerLike | null {
    if (this.worker) return this.worker;
    let w: TableWorkerLike;
    try {
      w = this.d.spawn();
    } catch (e) {
      this.fail(`could not start it: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    this.worker = w;
    w.unref();
    w.on("message", (m) => {
      if (this.worker !== w) return;
      if (m.ok) {
        this.failures = 0;
        this.everRead = true;
        this.settle(m.id, m.table, null);
        return;
      }
      this.settle(m.id, null, new Error(m.error));
      if (m.load) this.drop(w, `it could not load the native reader: ${m.error}`);
      else if (!this.everRead) this.fail(`its read failed before it ever read a table: ${m.error}`, "will try it again");
    });
    w.on("error", (e) => this.drop(w, `it failed: ${e.message}`));
    w.on("exit", (code) => {
      this.lingering.delete(w);
      this.drop(w, `it exited (code ${code})`);
    });
    return w;
  }

  private settle(id: number, table: ProcTable | null, err: Error | null): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.timer !== null) clearTimeout(p.timer);
    if (err) p.reject(err);
    else p.resolve(table!);
    // 下一个轮到 worker 处理了：从现在开始计它的时。
    if (this.worker) this.armFirst(this.worker);
  }

  /**
   * 这个 worker 不用了：还在等它的都算失败；why 不是 null 时算一次坏掉。
   * stuck：因为超时停掉的（多半卡在系统调用里），退出之前不起新的。别的（崩了、加载不起来、退出时停掉）都还回应，不用等。
   */
  private drop(w: TableWorkerLike, why: string | null, stuck = false): void {
    if (this.worker !== w) return;
    this.worker = null;
    for (const id of [...this.pending.keys()]) this.settle(id, null, new Error(`the process table worker stopped${why ? `: ${why}` : ""}`));
    if (stuck) this.lingering.add(w);
    void w
      .terminate()
      .catch(() => undefined)
      .finally(() => this.lingering.delete(w));
    if (why !== null && !this.stopped) this.fail(why);
  }

  private fail(why: string, next = "will start a new one"): void {
    this.failures += 1;
    if (this.failures >= WORKER_GIVE_UP) {
      this.gaveUp = true;
      this.d.log(`process table worker: ${why}; giving up after ${this.failures} failures, reading on the main thread`);
      // 读出错还留着的那个 worker 也不用了。
      if (this.worker) this.drop(this.worker, null);
    } else this.d.log(`process table worker: ${why}; ${next}`);
  }
}
