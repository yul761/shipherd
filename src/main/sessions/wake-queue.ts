import type { Admission } from "./memory-admission";

/**
 * 为了送消息而开 session 的排队（BTL-290）：叫醒休眠的（Hibernator，why = delivery）、后台恢复关着的（Resumer）都从这里拿名额。
 * 以前每个要叫醒的都马上 --resume、只事后记一笔内存（MemoryAdmission.note）：一条群发的重要要点同一秒叫醒了 10 个，
 * Windows 上主线程卡了 7 秒多，内存降到 7%，5 个 60 秒没起来。
 *
 * - 同时在起来（打开到 SessionStart）的最多 MAX_AUTO_WAKES 个，多出来的排队，一个起来（或失败）再放下一个。
 * - 轮到时再问内存（MemoryAdmission.admit，和 start_session 同一个判断）：不够、系统内存压力严重、到了硬上限都不开，
 *   消息留在信箱里；排在它后面的也一起不开（一样不够），WAKE_MEMORY_HOLD_MS 之内不再问。信箱每个 tick 会再来要。
 * - 急的（用户的话、ask_user 的回答、它自己的总控直接发的指示，urgent）照样占名额、排在普通的前面，但不因为内存被拒：
 *   不看冷却和压力线、不问内存，打开时由调用方记一笔（admitted 为 false → MemoryAdmission.note）。这些以前从不因为内存不送。
 * - 用户点开的不经过这里（马上开）。
 */

/** 同时在起来的自动唤醒、后台恢复最多几个。 */
export const MAX_AUTO_WAKES = 2;
/** 内存不够被拒以后这么久之内，不再为自动唤醒问内存（信箱每个 tick 都会来要）。 */
export const WAKE_MEMORY_HOLD_MS = 60_000;

export type WakeRefusalReason = "memory" | "pressure" | "max_running" | "cancelled" | "stopped";

/**
 * 拿到名额：release 把内存的预留还回去（没开成、开的是已经开着的）；done 让出名额（起来了、失败了），都只算一次。
 * admitted：问过内存、记下了；急的没问（false），打开以后要调用方自己记一笔。
 */
export interface WakeGrant {
  ok: true;
  admitted: boolean;
  release(): void;
  done(): void;
}
export interface WakeRefusal {
  ok: false;
  reason: WakeRefusalReason;
  /** 给人看的原因（admissionError 的文案）。 */
  error: string;
}
export type WakeTicket = WakeGrant | WakeRefusal;

export interface WakeQueueDeps {
  admit(what: string): Promise<Admission>;
  /** 拒绝的原因写成给人看的话（admissionError）。 */
  describe(a: Extract<Admission, { ok: false }>): string;
  now(): number;
  log(msg: string, err?: unknown): void;
  /** 排队的、不叫醒的变了（界面上的说明跟着变）。 */
  notify?(): void;
  /** 同时最多几个（默认 MAX_AUTO_WAKES）。 */
  max?(): number;
  /** 系统内存在休眠的压力线以下（Hibernator）：给人看的原因；不在为 null。这时谁都不为消息开。 */
  pressured?(): string | null;
}

interface Waiter {
  head: string;
  what: string;
  urgent: boolean;
  promise: Promise<WakeTicket>;
  resolve(t: WakeTicket): void;
}

export class WakeQueue {
  /** 拿着名额的 head（问内存中、打开中、等 SessionStart）。 */
  private readonly active = new Set<object>();
  private readonly activeHeads = new Map<object, string>();
  private waiting: Waiter[] = [];
  private held: { until: number; reason: "memory" | "pressure" | "max_running"; error: string } | null = null;
  private stopped = false;

  constructor(private readonly d: WakeQueueDeps) {}

  private max(): number {
    return Math.max(1, this.d.max?.() ?? MAX_AUTO_WAKES);
  }

  /** 内存不够还在冷却中：原因和到什么时候；没有为 null。 */
  hold(): { until: number; reason: "memory" | "pressure" | "max_running"; error: string } | null {
    if (this.held && this.d.now() >= this.held.until) this.held = null;
    return this.held;
  }

  isQueued(head: string): boolean {
    return this.waiting.some((w) => w.head === head);
  }

  /** 排着的 head，按先后。 */
  waitingHeads(): string[] {
    return this.waiting.map((w) => w.head);
  }

  /** 正在起来的 head。 */
  startingHeads(): string[] {
    return [...this.activeHeads.values()];
  }

  /**
   * 排队要一个名额；轮到时问内存（urgent 的不问）。永不 reject。同一个 head 还排着时再要，拿到的是同一个（urgent 时把它改成急的）。
   * what 只用于日志（"wake <id>"、"resume <id>"）。
   */
  acquire(head: string, what: string, o: { urgent?: boolean } = {}): Promise<WakeTicket> {
    if (this.stopped) return Promise.resolve({ ok: false, reason: "stopped", error: "Shipherd is quitting" });
    const same = this.waiting.find((w) => w.head === head);
    if (same) {
      if (o.urgent) this.urge(head);
      return same.promise;
    }
    if (o.urgent) return this.enqueue({ head, what, urgent: true });
    const h = this.hold();
    if (h) return Promise.resolve({ ok: false, reason: h.reason, error: h.error });
    const pressure = this.d.pressured?.() ?? null;
    if (pressure !== null) return Promise.resolve({ ok: false, reason: "pressure", error: pressure });
    return this.enqueue({ head, what, urgent: false });
  }

  /** 还排着的这个改成急的（来了急的消息）：挪到普通的前面，轮到时不问内存。还排着为 true。 */
  urge(head: string): boolean {
    const i = this.waiting.findIndex((w) => w.head === head);
    if (i < 0) return false;
    const [w] = this.waiting.splice(i, 1);
    w.urgent = true;
    this.insert(w);
    this.d.log(`wake queue: ${w.what} has urgent mail; it goes ahead of the ordinary ones and is not refused for memory`);
    this.d.notify?.();
    return true;
  }

  /** 急的排在已经排着的急的后面、普通的前面。 */
  private insert(w: Waiter): void {
    if (!w.urgent) {
      this.waiting.push(w);
      return;
    }
    const i = this.waiting.findIndex((x) => !x.urgent);
    if (i < 0) this.waiting.push(w);
    else this.waiting.splice(i, 0, w);
  }

  private enqueue(o: { head: string; what: string; urgent: boolean }): Promise<WakeTicket> {
    const { what } = o;
    let resolve!: (t: WakeTicket) => void;
    const promise = new Promise<WakeTicket>((r) => (resolve = r));
    this.insert({ ...o, promise, resolve });
    if (this.active.size >= this.max()) {
      this.d.log(`wake queue: ${what} waits for a free slot (${this.active.size} starting: ${this.startingHeads().join(", ")}; ${this.waiting.length} waiting)`);
      this.d.notify?.();
    }
    this.pump();
    return promise;
  }

  /** 从队里拿掉（用户自己点开了）：它拿到 cancelled。还在排着为 true。 */
  cancel(head: string): boolean {
    const i = this.waiting.findIndex((w) => w.head === head);
    if (i < 0) return false;
    const [w] = this.waiting.splice(i, 1);
    w.resolve({ ok: false, reason: "cancelled", error: "cancelled" });
    this.d.notify?.();
    return true;
  }

  /** 退出 Shipherd：排着的都不开了。 */
  stop(): void {
    this.stopped = true;
    const left = this.waiting;
    this.waiting = [];
    for (const w of left) w.resolve({ ok: false, reason: "stopped", error: "Shipherd is quitting" });
  }

  private pump(): void {
    while (!this.stopped && this.active.size < this.max() && this.waiting.length > 0) {
      const w = this.waiting.shift()!;
      if (w.urgent) {
        this.grantUnasked(w);
        continue;
      }
      const h = this.hold();
      const pressure = h ? null : (this.d.pressured?.() ?? null);
      if (h || pressure !== null) {
        const error = h?.error ?? pressure!;
        this.d.log(`wake queue: ${w.what} not started: ${error}; its messages stay in the mailbox`);
        w.resolve({ ok: false, reason: h?.reason ?? "pressure", error });
        continue;
      }
      // 问内存的时候就占着名额：两个同时问时，admit 自己是一个接一个的，后一个看得到前一个刚记下的。
      const slot = {};
      this.active.add(slot);
      this.activeHeads.set(slot, w.head);
      this.d.notify?.();
      void this.d.admit(w.what).then(
        (a) => this.admitted(w, slot, a),
        (e: unknown) => {
          // admit 本来不 reject；万一抛了，不开（留在信箱），名额让出来。
          this.d.log(`wake queue: asking memory for ${w.what} failed`, e);
          this.free(slot);
          w.resolve({ ok: false, reason: "memory", error: e instanceof Error ? e.message : String(e) });
        },
      );
    }
  }

  /** 急的：占着名额，不问内存；内存由打开它的人记（admitted: false）。 */
  private grantUnasked(w: Waiter): void {
    const slot = {};
    this.active.add(slot);
    this.activeHeads.set(slot, w.head);
    this.d.log(`wake queue: ${w.what} is urgent; starting it without asking memory`);
    this.d.notify?.();
    let freed = false;
    w.resolve({
      ok: true,
      admitted: false,
      release: () => {},
      done: () => {
        if (freed) return;
        freed = true;
        this.free(slot);
      },
    });
  }

  private admitted(w: Waiter, slot: object, a: Admission): void {
    if (!a.ok) {
      this.free(slot, false);
      const error = this.d.describe(a);
      this.held = { until: this.d.now() + WAKE_MEMORY_HOLD_MS, reason: a.reason, error };
      this.d.log(`wake queue: ${w.what} not started: ${error}; its messages stay in the mailbox` +
        (this.waiting.length > 0 ? ` (and so do those of ${this.waitingHeads().join(", ")})` : ""));
      w.resolve({ ok: false, reason: a.reason, error });
      this.pump();
      this.d.notify?.();
      return;
    }
    if (this.stopped) {
      a.release();
      this.free(slot, false);
      w.resolve({ ok: false, reason: "stopped", error: "Shipherd is quitting" });
      return;
    }
    let released = false;
    let freed = false;
    w.resolve({
      ok: true,
      admitted: true,
      release: () => {
        if (released) return;
        released = true;
        a.release();
      },
      done: () => {
        if (freed) return;
        freed = true;
        this.free(slot);
      },
    });
  }

  private free(slot: object, pump = true): void {
    this.active.delete(slot);
    this.activeHeads.delete(slot);
    if (pump) this.pump();
  }
}
