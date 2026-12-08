// 可伸缩的 worker 线程池（BTL-301）：把重的查库和汇总挪出调用方的线程（现在是 Electron 主进程，BTL-310 以后是核心进程）。
// 这个文件只管线程：起几个、活交给谁、超时、崩了怎么办。线程里跑什么由 queries.ts 的请求表定，起线程的方式由调用方注入
// （应用里是 electron-vite 的 ?nodeWorker，见 pool-host.ts；测试里是替身）。不依赖 Electron，主进程和核心进程都能用。
//
// 规则（BTL-301，按「有多少活要做」伸缩，不看调用方线程有多忙）：
//   - 平时常驻 min 个（默认 1），第一次有活时才起；
//   - 有活在排队、所有线程都在忙时加一个，最多 max 个（默认 max(1, 核数 − 2)）；可用内存紧张（memoryTight）时不加，活排队等；
//   - 多出来的线程空闲 idleMs 后回收，留下 min 个；
//   - 每个活在线程里最多跑 timeoutMs（从线程开始做它算，不算排队）：超时就 reject，这个线程停掉换新的；
//   - 排队最多 queueWaitMs，队列最多 queueMax 个：满了或等太久都 reject，不会把调用方挂住；
//   - 线程崩了（error / exit）：它手上的活 reject（crashed），排着的交给新起的线程；接连 giveUpAfter 次一个活都没做成就崩，
//     这段时间（coolDownMs）里报 unavailable，调用方自己在本线程上跑（见 client.ts），排着的也一样；
//   - 还一次都没回过话就崩了（线程文件加载不了）、或者连不上库（回 code "open"）：是线程起不来，不是这个活的问题，
//     报 unavailable（调用方自己跑），算一次接连失败，线程换掉。

/**
 * 发给线程的一个活。形状照进程间 RPC 信封（src/shared/rpc.ts，大脑账本 #2498）：{t:"req", id, method, params}，
 * params 只用可 JSON 序列化的值（不传类、函数、db 句柄、Map、Set）；以后换成别的进程、别的语言也是这一份。
 */
export interface PoolJob {
  t: "req";
  id: number;
  method: string;
  params: unknown;
}

/**
 * 线程的回复：照 RPC 信封 {t:"res", id, ok, value | code, message}，多带两样：reads 是跑这个活时读过的表
 *（视图缓存按表作废、页面读了哪些表要用，见 client.ts），ms 是在线程里跑了多久。
 */
export type PoolReply =
  | { t: "res"; id: number; ok: true; value: unknown; reads: string[]; ms: number }
  | { t: "res"; id: number; ok: false; code: string; message: string; ms: number };

export interface PoolWorkerLike {
  postMessage(m: PoolJob): void;
  on(event: "message", fn: (m: PoolReply) => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  on(event: "exit", fn: (code: number) => void): unknown;
  /** 回复在这一边读不出来（反序列化失败）。 */
  on(event: "messageerror", fn: (e: Error) => void): unknown;
  terminate(): Promise<number>;
  unref?(): void;
}

export type PoolErrorKind =
  /** 线程里的查询自己抛了错（和在本线程上跑一样会抛）。 */
  | "query"
  /** 在线程里跑超过 timeoutMs。 */
  | "timeout"
  /** 排队超过 queueWaitMs。 */
  | "queue_timeout"
  /** 队列满了。 */
  | "busy"
  /** 跑这个活的线程崩了或退出了。 */
  | "crashed"
  /** 线程起不来、接连崩：暂时不用线程池。 */
  | "unavailable"
  /** 线程池停了（退出时）。 */
  | "stopped";

export class PoolError extends Error {
  /** code：线程里查询报的错的种类（query 才有）。 */
  constructor(readonly kind: PoolErrorKind, message: string, readonly code?: string) {
    super(message);
    this.name = "PoolError";
  }
}

export interface PoolRunResult {
  value: unknown;
  reads: string[];
  /** 线程里跑了多久（不含排队、传输）。 */
  ms: number;
}

export interface WorkerPoolOptions {
  spawn: () => PoolWorkerLike;
  /** 最多几个线程（defaultMaxWorkers）。 */
  max: number;
  /** 常驻几个（默认 1，不超过 max）。 */
  min?: number;
  /** 多出来的线程空闲多久回收（默认 IDLE_MS）。 */
  idleMs?: number;
  /** 一个活在线程里最多跑多久（默认 JOB_TIMEOUT_MS）。 */
  timeoutMs?: number;
  /** 一个活最多排队多久（默认 QUEUE_WAIT_MS）。 */
  queueWaitMs?: number;
  /** 最多排几个（默认 QUEUE_MAX）。 */
  queueMax?: number;
  /** 可用内存紧张：不加线程（已有的照用，至少留 min 个）。 */
  memoryTight?: () => boolean;
  /** 接连这么多次一个活都没做成就崩（或起不来）：报 unavailable（默认 GIVE_UP_AFTER）。 */
  giveUpAfter?: number;
  /** 报 unavailable 以后多久再试着起线程（默认 COOL_DOWN_MS）。 */
  coolDownMs?: number;
  log?: (msg: string) => void;
  /** 计时器回调套一层（主进程传 perfTick：新的计时器都要记进诊断，BTL-309）。默认直接跑。 */
  tick?: (name: string, fn: () => void) => void;
}

export const IDLE_MS = 60_000;
export const JOB_TIMEOUT_MS = 30_000;
export const QUEUE_WAIT_MS = 30_000;
export const QUEUE_MAX = 200;
export const GIVE_UP_AFTER = 3;
export const COOL_DOWN_MS = 60_000;

/** 最多几个线程：核数 − 2（留给主进程、渲染进程），至少 1。 */
export function defaultMaxWorkers(cores: number): number {
  return Math.max(1, Math.floor(cores) - 2);
}

interface Job {
  id: number;
  name: string;
  args: unknown;
  resolve: (r: PoolRunResult) => void;
  reject: (e: PoolError) => void;
  /** 排队的上限计时；交给线程时清掉。 */
  waitTimer: ReturnType<typeof setTimeout> | null;
}

interface Slot {
  w: PoolWorkerLike;
  job: Job | null;
  runTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** 回过至少一个活：之后再崩才是「跑这个活时崩了」，之前崩是线程根本起不来。 */
  served: boolean;
}

export interface PoolStats {
  workers: number;
  busy: number;
  queued: number;
  spawned: number;
  done: number;
  crashed: number;
  timedOut: number;
  /** 最多同时有过几个线程。 */
  peak: number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class WorkerPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Job[] = [];
  private nextId = 1;
  private failures = 0;
  private downUntil = 0;
  private stopped = false;
  private readonly s = { spawned: 0, done: 0, crashed: 0, timedOut: 0, peak: 0 };
  private readonly min: number;
  private readonly max: number;

  constructor(private readonly o: WorkerPoolOptions) {
    this.max = Math.max(1, Math.floor(o.max));
    this.min = Math.min(this.max, Math.max(0, o.min ?? 1));
  }

  run(name: string, args: unknown): Promise<PoolRunResult> {
    if (this.stopped) return Promise.reject(new PoolError("stopped", "the worker pool was stopped"));
    if (this.down()) return Promise.reject(new PoolError("unavailable", "the worker pool is unavailable (its workers kept failing)"));
    const queueMax = this.o.queueMax ?? QUEUE_MAX;
    // 有空着的线程（或者还能加）的话不算排队；只有真的要等的才受队列上限管。
    if (this.queue.length >= queueMax && !this.idleSlot()) {
      return Promise.reject(new PoolError("busy", `the worker pool queue is full (${queueMax} waiting)`));
    }
    return new Promise<PoolRunResult>((resolve, reject) => {
      const job: Job = { id: this.nextId++, name, args, resolve, reject, waitTimer: null };
      this.queue.push(job);
      this.pump();
      if (this.queue.includes(job)) {
        const ms = this.o.queueWaitMs ?? QUEUE_WAIT_MS;
        job.waitTimer = setTimeout(() => this.tick("tick.pool.queueWait", () => {
          const i = this.queue.indexOf(job);
          if (i < 0) return;
          this.queue.splice(i, 1);
          job.reject(new PoolError("queue_timeout", `${name} waited ${Math.round(ms / 1000)}s for a free worker`));
        }), ms);
        job.waitTimer.unref?.();
      }
    });
  }

  stats(): PoolStats {
    return { workers: this.slots.length, busy: this.slots.filter((x) => x.job).length, queued: this.queue.length, ...this.s };
  }

  /** 退出时：在跑的、排着的都 reject，线程全停，之后的活一律拒。 */
  stop(): void {
    this.stopped = true;
    for (const job of this.queue.splice(0)) {
      if (job.waitTimer) clearTimeout(job.waitTimer);
      job.reject(new PoolError("stopped", "the worker pool was stopped"));
    }
    for (const slot of [...this.slots]) this.drop(slot, new PoolError("stopped", "the worker pool was stopped"));
  }

  private down(): boolean {
    if (this.downUntil === 0) return false;
    if (Date.now() < this.downUntil) return true;
    // 冷却过了：再给线程一次机会（再接连失败 giveUpAfter 次才又停）。
    this.downUntil = 0;
    this.failures = 0;
    return false;
  }

  private idleSlot(): Slot | undefined {
    return this.slots.find((x) => x.job === null);
  }

  /** 把排着的活交给空着的线程；没有空的、又还能加，就加一个。 */
  private pump(): void {
    while (this.queue.length > 0 && !this.stopped) {
      // 停用期间不再起线程（审查 1）：排着的交回调用方自己跑。
      if (this.down()) {
        this.rejectQueued("unavailable", "the worker pool is unavailable (its workers kept failing)");
        return;
      }
      let slot = this.idleSlot();
      if (!slot) {
        if (!this.canGrow()) return;
        slot = this.spawn() ?? undefined;
        if (!slot) {
          // 起不来：接连失败到上限就把排着的都 reject（unavailable），调用方自己跑；没到上限就等下一个活再试。
          if (this.down()) this.rejectQueued("unavailable", "the worker pool is unavailable (workers could not be started)");
          else if (this.slots.length === 0) this.rejectQueued("unavailable", "could not start a worker");
          return;
        }
      }
      this.assign(slot, this.queue.shift()!);
    }
  }

  private canGrow(): boolean {
    if (this.slots.length >= this.max) return false;
    // 至少留 min 个（且至少 1 个），不管内存：不然所有活都永远排着。
    if (this.slots.length < Math.max(1, this.min)) return true;
    return !(this.o.memoryTight?.() ?? false);
  }

  private rejectQueued(kind: PoolErrorKind, msg: string): void {
    for (const job of this.queue.splice(0)) {
      if (job.waitTimer) clearTimeout(job.waitTimer);
      job.reject(new PoolError(kind, msg));
    }
  }

  private spawn(): Slot | null {
    let w: PoolWorkerLike;
    try {
      w = this.o.spawn();
    } catch (e) {
      this.fail(`could not start a worker: ${errText(e)}`);
      return null;
    }
    this.s.spawned += 1;
    const slot: Slot = { w, job: null, runTimer: null, idleTimer: null, served: false };
    this.slots.push(slot);
    this.s.peak = Math.max(this.s.peak, this.slots.length);
    w.unref?.();
    w.on("message", (m) => this.onReply(slot, m));
    w.on("error", (e) => this.crashed(slot, `it failed: ${errText(e)}`));
    w.on("exit", (code) => this.crashed(slot, `it exited (code ${code})`));
    w.on("messageerror", (e) => this.unreadable(slot, e));
    return slot;
  }

  private assign(slot: Slot, job: Job): void {
    if (job.waitTimer) clearTimeout(job.waitTimer);
    job.waitTimer = null;
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
    slot.job = job;
    const ms = this.o.timeoutMs ?? JOB_TIMEOUT_MS;
    slot.runTimer = setTimeout(() => this.tick("tick.pool.timeout", () => {
      if (slot.job !== job) return;
      this.s.timedOut += 1;
      this.o.log?.(`worker pool: ${job.name} ran past ${Math.round(ms / 1000)}s; stopping that worker`);
      // 卡住的线程留着也没用：停掉（它手上的就是这个活），下一个排着的交给新起的。不算「崩」：不让整个池子停用。
      this.drop(slot, new PoolError("timeout", `${job.name} did not finish in ${Math.round(ms / 1000)}s`));
      this.pump();
    }), ms);
    slot.runTimer.unref?.();
    try {
      slot.w.postMessage({ t: "req", id: job.id, method: job.name, params: job.args });
    } catch (e) {
      // 传不过去（参数不能克隆）：是这个活的问题，不是线程的。
      this.finish(slot);
      job.reject(new PoolError("query", `could not send ${job.name} to a worker: ${errText(e)}`));
      this.pump();
    }
  }

  private onReply(slot: Slot, m: PoolReply): void {
    const job = slot.job;
    // 不在池子里了（超时换掉的）或者对不上手上的活：晚到的回复，不认。
    if (!this.slots.includes(slot) || !job || m?.t !== "res" || job.id !== m.id) return;
    if (!m.ok && m.code === "open") {
      // 线程连不上库（审查 2）：留着它每个活都白跑一趟。换掉，算一次接连失败；这个活交回调用方。
      this.drop(slot, new PoolError("unavailable", `a worker could not open the database: ${m.message}`));
      this.fail(`a worker could not open the database: ${m.message}`);
      this.pump();
      return;
    }
    slot.served = true;
    this.finish(slot);
    this.failures = 0;
    this.s.done += 1;
    if (m.ok) job.resolve({ value: m.value, reads: m.reads, ms: m.ms });
    else job.reject(new PoolError("query", m.message, m.code));
    this.pump();
  }

  /** 手上的活做完了：清计时，空着太久就回收（多于 min 的）。 */
  private finish(slot: Slot): void {
    if (slot.runTimer) clearTimeout(slot.runTimer);
    slot.runTimer = null;
    slot.job = null;
    this.armIdle(slot);
  }

  private tick(name: string, fn: () => void): void {
    if (this.o.tick) this.o.tick(name, fn);
    else fn();
  }

  private armIdle(slot: Slot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    const ms = this.o.idleMs ?? IDLE_MS;
    slot.idleTimer = setTimeout(() => this.tick("tick.pool.idle", () => {
      slot.idleTimer = null;
      if (slot.job !== null || !this.slots.includes(slot)) return;
      if (this.slots.length <= this.min) return;
      this.drop(slot, null);
    }), ms);
    slot.idleTimer.unref?.();
  }

  /** 回复读不出来：这个活按查询出错 reject（调用方自己跑），线程本身没事，留着。 */
  private unreadable(slot: Slot, e: unknown): void {
    const job = slot.job;
    if (!this.slots.includes(slot) || !job) return;
    this.finish(slot);
    job.reject(new PoolError("query", `could not read the reply to ${job.name}: ${errText(e)}`, "messageerror"));
    this.pump();
  }

  private crashed(slot: Slot, why: string): void {
    if (!this.slots.includes(slot)) return;
    this.s.crashed += 1;
    const busy = slot.job !== null;
    // 一次都没回过话就崩了：线程起不来（文件加载失败之类），不是这个活的错（审查 1），交回调用方自己跑。
    const err = slot.served
      ? new PoolError("crashed", `the worker running it stopped: ${why}`)
      : new PoolError("unavailable", `a worker stopped before it answered anything: ${why}`);
    this.drop(slot, err);
    // 空着时退出（比如被系统回收）不算接连失败；手上有活时崩了才算。
    if (busy) this.fail(`a worker stopped: ${why}`);
    else this.o.log?.(`worker pool: an idle worker stopped: ${why}`);
    this.pump();
  }

  /** 线程不用了：手上的活按 err reject（null：没有活）；从池子里拿掉、停掉。 */
  private drop(slot: Slot, err: PoolError | null): void {
    const i = this.slots.indexOf(slot);
    if (i < 0) return;
    this.slots.splice(i, 1);
    if (slot.runTimer) clearTimeout(slot.runTimer);
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    const job = slot.job;
    slot.job = null;
    if (job) job.reject(err ?? new PoolError("crashed", "the worker running it stopped"));
    void slot.w.terminate().catch(() => undefined);
  }

  private fail(why: string): void {
    this.failures += 1;
    const limit = this.o.giveUpAfter ?? GIVE_UP_AFTER;
    if (this.failures >= limit && this.downUntil === 0) {
      this.downUntil = Date.now() + (this.o.coolDownMs ?? COOL_DOWN_MS);
      this.o.log?.(`worker pool: ${why}; ${this.failures} failures in a row, running jobs on the calling thread for a while`);
    } else this.o.log?.(`worker pool: ${why}`);
  }
}
