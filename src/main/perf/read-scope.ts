// 一次构建里只读一次（BTL-265）：首页拼 turn 输入时，每个 PR 都要问「开着的 head」「休眠的 head」，每问一次都是几次查询。
// ReadScope.memo 包住的读只在 run(fn) 期间缓存：第一次调用时算，run 返回（或抛错）就全部作废；不在 run 里调用就每次现读。
// 所以 run 里只能放只读的构建（拼 turn 输入），写入的路径（sendToAgent 等）不在 run 里，读到的永远是新的。
// 给出去的是同一份：调用方不要改它。
// BTL-298 审查 2：给了 tables（TableWatch）时，每份 memo 算的时候记下读了哪些表，同一个 run 里别处命中时 touch 进正在拼的视图：
// 一次 now:view 里 turn.prs、turn.input 共用 memo，后拼的那份也要依赖这些表，写这些表才会作废它。
import type { TableWatch } from "../db/table-watch";

interface Memo {
  value: unknown;
  tables: ReadonlySet<string> | null;
}

export class ReadScope {
  private memos: Map<object, Memo | Map<unknown, Memo>> | null = null;

  constructor(private readonly tables?: Pick<TableWatch, "collect" | "touch">) {}

  /** 在这个范围里跑 fn：期间 memo 的读各算一次。嵌套调用沿用外层的范围。 */
  run<T>(fn: () => T): T {
    if (this.memos) return fn();
    this.memos = new Map();
    try {
      return fn();
    } finally {
      this.memos = null;
    }
  }

  /** 包一个只读函数：在 run 里第一次调用时算并记下（抛错不记），run 外每次都现算。 */
  memo<T>(fn: () => T): () => T {
    const key = {};
    return () => {
      const m = this.memos;
      if (!m) return fn();
      const hit = m.get(key) as Memo | undefined;
      if (hit) return this.reuse(hit) as T;
      const e = this.compute(fn);
      m.set(key, e);
      return e.value as T;
    };
  }

  /** 按参数分开记的 memo：同一个 run 里同一个参数只算一次。 */
  memoKey<K, V>(fn: (k: K) => V): (k: K) => V {
    const key = {};
    return (k: K) => {
      const m = this.memos;
      if (!m) return fn(k);
      let per = m.get(key) as Map<unknown, Memo> | undefined;
      if (!per) {
        per = new Map();
        m.set(key, per);
      }
      const hit = per.get(k);
      if (hit) return this.reuse(hit) as V;
      const e = this.compute(() => fn(k));
      per.set(k, e);
      return e.value as V;
    };
  }

  private compute(fn: () => unknown): Memo {
    if (!this.tables) return { value: fn(), tables: null };
    const r = this.tables.collect(fn);
    return { value: r.value, tables: r.tables };
  }

  private reuse(e: Memo): unknown {
    if (e.tables) this.tables?.touch(e.tables);
    return e.value;
  }
}
