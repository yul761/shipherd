// 线程池加线程前看内存（BTL-301，设计 §5.3）：可用内存低于 1.5 GB，或者本进程的 RSS 超出预算，就不再加线程（常驻的那一个照留）。
// 读可用内存是异步的（macOS 上跑 vm_stat，见 sessions/available-memory.ts），线程池要同步问：这里留最近一次读数，
// 旧了就在后台再读一次。还没读到、读失败过没有读数：算紧张（拿不准就不加）。
// 不依赖 Electron。

export const MIN_AVAILABLE_KB = 1.5 * 1024 * 1024;
export const RSS_BUDGET_KB = 2 * 1024 * 1024;
export const READING_MAX_AGE_MS = 30_000;

export interface MemoryGateDeps {
  read(): Promise<{ availableKb: number }>;
  /** 本进程现在的 RSS（KB）。 */
  rssKb(): number;
  now(): number;
  minAvailableKb?: number;
  rssBudgetKb?: number;
  maxAgeMs?: number;
  log?: (msg: string, err?: unknown) => void;
}

export class MemoryGate {
  private last: { availableKb: number; at: number } | null = null;
  private reading = false;
  private triedAt = -Infinity;

  constructor(private readonly d: MemoryGateDeps) {}

  /** 现在加线程会不会让内存吃紧。 */
  tight(): boolean {
    this.refresh();
    if (this.d.rssKb() > (this.d.rssBudgetKb ?? RSS_BUDGET_KB)) return true;
    return this.last === null || this.last.availableKb < (this.d.minAvailableKb ?? MIN_AVAILABLE_KB);
  }

  /** 读数旧了（或者没有）就在后台读一次；同时只读一次，失败了也等一个周期再试。 */
  refresh(): void {
    const now = this.d.now();
    const maxAge = this.d.maxAgeMs ?? READING_MAX_AGE_MS;
    if (this.reading || now - this.triedAt < maxAge) return;
    this.reading = true;
    this.triedAt = now;
    this.d.read().then(
      (r) => {
        this.last = { availableKb: r.availableKb, at: this.d.now() };
      },
      (e: unknown) => this.d.log?.("workpool: reading available memory failed", e),
    ).finally(() => {
      this.reading = false;
    });
  }
}
