// 主线程（以后是核心进程的主线程）这一边（BTL-301）：把请求交给线程池，拿回结果；线程池用不了就在本线程上跑同一个函数。
// 不依赖 Electron。
import type { Db } from "../db/database";
import type { TableWatch } from "../db/table-watch";
import { PoolError, type PoolErrorKind, type PoolRunResult } from "./pool";
import { runQuery, type QueryArgs, type QueryName, type QueryResult } from "./queries";
import type { PoolParams } from "./serve";
import type { WriteSeq } from "./write-seq";

/**
 * 这些错改在本线程上跑（结果和线程里一样，只是慢）：线程池没起来（线程加载不了、连不上库、接连崩）、排满了、排太久，
 * 或者线程里的查询报错（回复读不出来……本线程的连接是对的）。
 * 超时（timeout）和线程崩了（crashed）报给调用方：同一个活在本线程上很可能一样久、一样崩，不能把主线程拖住。
 * 停了（stopped）也报给调用方：只在退出时，本线程的连接马上就关了。
 */
const LOCAL_KINDS: readonly PoolErrorKind[] = ["unavailable", "busy", "queue_timeout", "query"];

/** 交给线程池最多几次：跑的时候它读的表被写了就再交一次，还被写就在本线程上跑。 */
const POOL_ATTEMPTS = 2;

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

export class WorkClient {
  constructor(private readonly d: WorkClientDeps) {}

  /**
   * 结果和交出去以后的写一致（审查 6）：跑的时候它读过的表被写过，结果可能比那次写旧，而页面要等拿到结果才登记读了哪些表，
   * 那次写的推送已经错过了。所以再交一次；接连被写就在本线程上跑。
   */
  async run<N extends QueryName>(name: N, args: QueryArgs<N>): Promise<QueryResult<N>> {
    const pool = this.d.pool;
    for (let attempt = 0; attempt < POOL_ATTEMPTS; attempt++) {
      // 本线程开着事务：里面还没提交的写线程看不到，只能在这里跑。每次交之前都重新看（中间 await 过）。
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
      // 交出去以后到现在写过的也要先记下，才看得出读过的表有没有被写。
      this.d.watch.flushNow();
      if (this.d.seq.wroteSince(at, r.reads)) continue;
      // 读过的表记到正在进行的读取跟踪上（页面读了哪些表、外层视图依赖哪些表），和在本线程上读的一样。
      this.d.watch.touch(r.reads);
      return r.value as QueryResult<N>;
    }
    return this.local(name, args);
  }

  /** 在本线程上跑（连接上的读自己会记进读取跟踪）。 */
  local<N extends QueryName>(name: N, args: QueryArgs<N>): QueryResult<N> {
    return runQuery({ db: this.d.db }, name, args);
  }
}
