// notify() 的合并（BTL-242）：一段时间里的多次 notify 合成一次 state:changed（带上所有范围），
// turn:changed 也在同一次里发。原来每次 notify 立刻推一次，3 个在干活的 session 一秒能推七八次，每次渲染进程都重取一大堆。
import type { StateScope } from "../../shared/state-scope";

export interface InvalidatorDeps {
  /** 合并后发出去（state:changed 和 turn:changed）。 */
  emit: (scopes: StateScope[]) => void;
  /** 每次 notify 时马上调（视图缓存按它作废，不等合并）。 */
  onChange?: (scope: StateScope) => void;
  /** 最后一次 notify 之后这么久没有新的就发。 */
  quietMs?: number;
  /** 第一次 notify 之后最多等这么久。 */
  maxWaitMs?: number;
  /**
   * 窗口现在看不看得见（BTL-275）：看不见（藏到托盘、最小化）时不发，范围攒着，窗口回来时 resume() 一次补发。
   * 渲染进程藏着时照样会按每次 state:changed 重取。视图缓存照旧每次 notify 马上作废。不给就当一直看得见。
   */
  visible?: () => boolean;
  /** refresh 去重用的时钟；默认 Date.now。 */
  now?: () => number;
}

/** 这么久里的第二次 invalidateAll 不再作废（连着换几次页面）。 */
export const REFRESH_GAP_MS = 1000;

export class Invalidator {
  private pending = new Set<StateScope>();
  /** 窗口看不见时到点没发出去的范围：窗口回来（resume）或者看得见以后的下一次发送时一起发。 */
  private held = new Set<StateScope>();
  private quiet: ReturnType<typeof setTimeout> | null = null;
  private max: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private lastRefresh = -Infinity;
  private readonly quietMs: number;
  private readonly maxWaitMs: number;

  constructor(private readonly d: InvalidatorDeps) {
    this.quietMs = d.quietMs ?? 120;
    this.maxWaitMs = d.maxWaitMs ?? 250;
  }

  notify(scope: StateScope = "data"): void {
    if (this.disposed) return;
    this.d.onChange?.(scope);
    this.schedule(scope);
  }

  /** 发一次 state:changed，不调 onChange（BTL-298：按表作废的写入，调用的地方已经只作废了变了的视图）。 */
  push(scope: StateScope): void {
    if (this.disposed) return;
    this.schedule(scope);
  }

  /**
   * 换了页面（BTL-298）：全部作废，内存里的状态变了却没 notify 的，新页面取的时候对上。不发（后续 4）：
   * 新页面挂上时自己取一次，原来再推一次 data，新页面的东西就都取了两遍；全局的 store（列表、看板）由渲染进程作废完自己重取。
   * REFRESH_GAP_MS 内的第二次不再作废（连着换页面，不用每次都重拼）。
   * 窗口回来（show、restore、focus）不调它（后续 1）：藏着时的变化 notify 时已经作废、攒着，resume() 补发就够了；
   * 原来每次都全部作废、重拼，用户切回来正要操作的那一下主线程要忙上几百毫秒（Windows 上光 turn.board 约 178ms）。
   */
  invalidateAll(): void {
    if (this.disposed) return;
    const now = (this.d.now ?? Date.now)();
    if (now - this.lastRefresh < REFRESH_GAP_MS) return;
    this.lastRefresh = now;
    this.d.onChange?.("data");
  }

  private schedule(scope: StateScope): void {
    this.pending.add(scope);
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = setTimeout(() => this.flushNow(), this.quietMs);
    this.max ??= setTimeout(() => this.flushNow(), this.maxWaitMs);
  }

  flushNow(): void {
    this.clear();
    if (this.disposed || this.pending.size === 0) return;
    if (this.d.visible && !this.d.visible()) {
      for (const s of this.pending) this.held.add(s);
      this.pending = new Set();
      return;
    }
    const scopes = [...new Set([...this.held, ...this.pending])];
    this.held = new Set();
    this.pending = new Set();
    this.d.emit(scopes);
  }

  /** 窗口又看得见了（show / restore / focus）：把看不见时攒下的范围马上发一次。还看不见、或者没攒下什么，什么都不做。 */
  resume(): void {
    if (this.disposed || this.held.size === 0) return;
    for (const s of this.held) this.pending.add(s);
    this.held = new Set();
    this.flushNow();
  }

  private clear(): void {
    if (this.quiet) clearTimeout(this.quiet);
    if (this.max) clearTimeout(this.max);
    this.quiet = null;
    this.max = null;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.pending.clear();
    this.held.clear();
  }
}

/**
 * 窗口回来（show、restore、focus）时调的（BTL-298 后续 1）：只把藏着时攒下的推送发出去，不全部作废重算。
 * 藏着时的变化 notify 时已经作废了；只在内存里、没 notify 的状态由 45 秒的兜底盖住（藏着时它也攒着，回来一起发）。
 * 原来每次都全部作废、推 data：用户切回来正要操作的那一下主线程要重拼 turn.board、now、tickets.all（Windows 上光 turn.board 约 178ms）。
 */
export function windowBackHook(inv: Pick<Invalidator, "resume">): () => void {
  return () => inv.resume();
}
