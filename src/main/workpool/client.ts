// 主线程（以后是核心进程的主线程）这一边（BTL-301）：把请求交给线程池，拿回结果；线程池用不了就在本线程上跑同一个函数。
// 不依赖 Electron。
import type { Db } from "../db/database";
import type { TableWatch } from "../db/table-watch";
import { PoolError, type PoolErrorKind, type PoolRunResult } from "./pool";
import { runQuery, type QueryArgs, type QueryName, type QueryResult } from "./queries";
import type { PoolParams } from "./serve";
import type { WriteSeq } from "./write-seq";

/**
 * 这些错改在本线程上跑（结果和线程里一样，只是慢）：线程池没起来、停了、排满了、排太久，或者线程里的查询报错
 *（连接没打开、schema 对不上……本线程的连接是对的）。
 * 超时（timeout）和线程崩了（crashed）报给调用方：同一个活在本线程上很可能一样久、一样崩，不能把主线程拖住。
 */
const LOCAL_KINDS: readonly PoolErrorKind[] = ["unavailable", "stopped", "busy", "queue_timeout", "query"];

export interface WorkClientDeps {
  pool: { run(name: string, args: unknown): Promise<PoolRunResult> } | null;
  /** 本线程的（读写）连接：兜底时在这上面跑。 */
  db: Db;
  watch: Pick<TableWatch, "flushNow" | "touch">;
  seq: Pick<WriteSeq, "now" | "wroteSince" | "snapshot">;
  log(msg: string, err?: unknown): void;
  /** 线程里跑了多久（诊断）。 */
  perf?: (name: string, ms: number) => void;
}

export interface WorkRunOptions {
  /**
   * 结果要和用的那一刻的库一致（要填进按表作废的缓存时）：它读过的表在交出去以后被写过，就在本线程上重算。
   * 不给：结果是交出去那一刻的库（和在那一刻调用一样），之后的写由按表作废和下一次推送补上。
   */
  fresh?: boolean;
}

export class WorkClient {
  constructor(private readonly d: WorkClientDeps) {}

  async run<N extends QueryName>(name: N, args: QueryArgs<N>, o: WorkRunOptions = {}): Promise<QueryResult<N>> {
    const pool = this.d.pool;
    // 本线程开着事务：里面还没提交的写线程看不到，只能在这里跑。
    if (!pool || this.d.db.isTransaction) return this.local(name, args);
    // 这一刻以前的写先记下（写入序号、按表作废），再记交出去的时刻。
    this.d.watch.flushNow();
    const at = this.d.seq.now();
    const params: PoolParams = { args, marks: this.d.seq.snapshot() };
    let r: PoolRunResult;
    try {
      r = await pool.run(name, params);
    } catch (e) {
      if (e instanceof PoolError && LOCAL_KINDS.includes(e.kind)) {
        if (e.kind === "query") this.d.log(`workpool: ${name} failed in the worker, running it here`, e);
        return this.local(name, args);
      }
      throw e;
    }
    this.d.perf?.(`pool.${name}`, r.ms);
    if (o.fresh && this.d.seq.wroteSince(at, r.reads)) return this.local(name, args);
    // 读过的表记到正在进行的读取跟踪上（页面读了哪些表、外层视图依赖哪些表），和在本线程上读的一样。
    this.d.watch.touch(r.reads);
    return r.value as QueryResult<N>;
  }

  /** 在本线程上跑（连接上的读自己会记进读取跟踪）。 */
  local<N extends QueryName>(name: N, args: QueryArgs<N>): QueryResult<N> {
    return runQuery({ db: this.d.db }, name, args);
  }
}
