// 视图缓存（BTL-242）：ticket、feature、epic 的视图和看板的输入，在下一次 notify、任何写操作或 ttl 到了之前共用同一份。
// 渲染进程一次刷新会要 listTickets、listFeatures、listEpics、nowView、turnBoard（有的还要好几次），原来每个都重新拼一遍 allTicketViews。
// 返回的是同一个对象：调用的地方不能改它（IPC 送出去时会序列化一份）。
// BTL-298：原来 ttl 是 1 秒，渲染进程大约每 2.6 秒才来取一次，几乎每次都过期重拼，缓存形同虚设。
// 现在每份视图记下拼的时候读了哪些表（TableWatch），写到这些表才作废这一份；ttl 只是兜底的上限。
import type { TableWatch } from "../db/table-watch";

/** 兜底：一份视图最多用这么久（内存里的状态变了却没 notify 时，最晚这时候对上）。 */
export const VIEW_TTL_MS = 60_000;

export interface ViewCacheDeps {
  now: () => number;
  /** 最多用这么久，防止漏了 notify 的写操作让界面一直是旧的。默认 VIEW_TTL_MS。 */
  ttlMs?: number;
  /** 记下每份视图读了哪些表，供 invalidateTables 用。没有时 invalidateTables 什么都不作废。 */
  tables?: Pick<TableWatch, "collect" | "touch">;
}

interface Entry {
  gen: string;
  at: number;
  value: unknown;
  tables: ReadonlySet<string>;
}

export class ViewCache {
  private gen = 0;
  /** 只作废了这几个 key（invalidate(keys)）的次数。 */
  private readonly keyGen = new Map<string, number>();
  private readonly entries = new Map<string, Entry>();
  /** 正在拼的视图和它目前读到的表：拼的时候写了这些表，拼出来的就不能留。 */
  private readonly building: { key: string; tables: Set<string> }[] = [];
  /** 每个 key 最近一次拼完时读了哪些表（作废以后也留着）。 */
  private readonly reads = new Map<string, ReadonlySet<string>>();
  private readonly ttlMs: number;

  constructor(private readonly d: ViewCacheDeps) {
    this.ttlMs = d.ttlMs ?? VIEW_TTL_MS;
  }

  /** 不给 keys：全部作废。给了：只作废这几个（BTL-265：按 state:changed 的范围，见 view-scopes.ts）。 */
  invalidate(keys?: readonly string[]): void {
    if (keys === undefined) {
      this.gen += 1;
      this.entries.clear();
      return;
    }
    for (const k of keys) {
      this.keyGen.set(k, (this.keyGen.get(k) ?? 0) + 1);
      this.entries.delete(k);
    }
  }

  /**
   * 写了这些表：作废读过其中任何一张的视图（含拼的时候用过它们的外层视图，那些表记在外层上了），
   * 正在拼的也算。返回读这些表的 key：现在没缓存着（已经作废、还没人来取）的也算，界面显示的东西照样变了，要推。
   */
  invalidateTables(written: ReadonlySet<string>): string[] {
    const hit = (tables: ReadonlySet<string>) => {
      for (const t of tables) if (written.has(t)) return true;
      return false;
    };
    const keys = [...this.reads].filter(([, t]) => hit(t)).map(([k]) => k);
    for (const b of this.building) if (hit(b.tables) && !keys.includes(b.key)) keys.push(b.key);
    if (keys.length > 0) this.invalidate(keys);
    return keys;
  }

  get<T>(key: string, build: () => T): T {
    const now = this.d.now();
    const e = this.entries.get(key);
    const gen = this.genOf(key);
    if (e && e.gen === gen && now - e.at < this.ttlMs) {
      // 外层视图拼的时候用了这一份：它读的表也是外层的依赖。
      this.d.tables?.touch(e.tables);
      return e.value as T;
    }
    const tables = new Set<string>();
    const b = { key, tables };
    this.building.push(b);
    let value: T;
    try {
      value = this.d.tables ? this.d.tables.collect(build, tables).value : build();
    } finally {
      this.building.splice(this.building.lastIndexOf(b), 1);
    }
    if (this.d.tables) this.reads.set(key, tables);
    // 拼的时候作废了：这一份可能是旧的，这次照样返回，但不留下。
    if (gen === this.genOf(key)) this.entries.set(key, { gen, at: now, value, tables });
    return value;
  }

  /** 视图还取决于一个参数（BTL-275：now:view 带着最近的合并）：参数（签名）一样才用缓存的，不一样就重拼、换掉。 */
  getFor<T>(key: string, sig: string, build: () => T): T {
    const hit = this.get(key, () => ({ sig, value: build() }));
    if (hit.sig === sig) return hit.value;
    this.entries.delete(key);
    return this.get(key, () => ({ sig, value: build() })).value;
  }

  wrap<T>(key: string, build: () => T): () => T {
    return () => this.get(key, build);
  }

  private genOf(key: string): string {
    return `${this.gen}:${this.keyGen.get(key) ?? 0}`;
  }
}
