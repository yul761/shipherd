// 写入序号（BTL-301）：主线程每次写库（TableWatch 报上来的，响的、悄悄的都算）记一个递增的序号，每张表记最后一次写它的序号。
// 两个用处：
//   1. 线程送回来的结果能不能用（client.ts）：交出去那一刻记下序号，回来时看它读过的表在那之后有没有被写过；
//      写过就不用（拿不准它读到的是写之前还是之后），改在主线程当场算。没写过：和在交出去那一刻在主线程上算的一样。
//   2. 线程里按连接存在内存里的派生状态（SessionsRepo 的链根、按表代数戳的缓存）对齐：每个活带上各表最后写入的序号，
//      线程看到上次以后写过的表就清掉对应的（queries.ts 的 resetMemos）。
// 不依赖 Electron；主线程、核心进程都能用。

export class WriteSeq {
  private n = 0;
  private readonly last = new Map<string, number>();

  /** 写了这些表。 */
  note(tables: Iterable<string>): void {
    this.n += 1;
    for (const t of tables) this.last.set(t.toLowerCase(), this.n);
  }

  /** 现在的序号：交出去那一刻记下它。 */
  now(): number {
    return this.n;
  }

  /** 这些表里有没有在 since 之后被写过的。 */
  wroteSince(since: number, tables: Iterable<string>): boolean {
    for (const t of tables) if ((this.last.get(t.toLowerCase()) ?? 0) > since) return true;
    return false;
  }

  /** 各表最后一次写入的序号（带给线程，见上面 2）。 */
  snapshot(): WriteMarks {
    return { seq: this.n, last: [...this.last] };
  }
}

/** 各表最后一次写入的序号：seq 是当时的总序号。只用数组，能 JSON 序列化。 */
export interface WriteMarks {
  seq: number;
  last: [string, number][];
}

/** 线程这边：上次看到哪个序号；这次带来的里面，比它新的表要清掉对应的缓存。 */
export class SeenWrites {
  private seen = 0;

  /** 返回上次以后写过的表，并记下这次的序号。主线程重启过（序号变小）当作全都写过。 */
  advance(m: WriteMarks): string[] {
    const since = m.seq < this.seen ? 0 : this.seen;
    this.seen = m.seq;
    return m.last.filter(([, s]) => s > since).map(([t]) => t);
  }
}
