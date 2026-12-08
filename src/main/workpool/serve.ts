// 线程这一边（BTL-301）：收 {t:"req", id, method, params:{args, marks}}，在只读连接上跑请求表里的函数，回 {t:"res", ...}。
// 不依赖 worker_threads 和 Electron：workpool-worker.ts 把它接到 parentPort 上；测试直接调。
import type { Db } from "../db/database";
import { bumpTableGen } from "../db/table-gen";
import type { TableWatch } from "../db/table-watch";
import type { PoolJob, PoolReply } from "./pool";
import { isQueryName, runQuery } from "./queries";
import { SeenWrites, type WriteMarks } from "./write-seq";

/** 发给线程的 params：请求的参数，加上主线程各表最后写入的序号（清线程里按表记的缓存）。 */
export interface PoolParams {
  args: unknown;
  marks: WriteMarks;
}

/** 线程起来时带的数据（workerData）。 */
export interface PoolWorkerData {
  file: string;
  /** 主线程迁移到的 schema 版本。 */
  schema: number;
}

/**
 * 一个线程的服务。db 为 null：连接没打开（open 报的错原样回给每个请求，code 是 "open"；主线程收到就自己算）。
 * 每个请求在一个读事务里跑：读到的是同一个时刻的库（WAL 快照），和主线程在交出去那一刻读到的一样新（主线程的写是同步提交的）。
 */
export function createServer(o: { db: Db | null; watch: Pick<TableWatch, "collect"> | null; openError?: string; now?: () => number }): (m: PoolJob) => PoolReply {
  const seen = new SeenWrites();
  const now = o.now ?? (() => performance.now());
  return (m) => {
    const t0 = now();
    const fail = (code: string, message: string): PoolReply => ({ t: "res", id: m.id, ok: false, code, message, ms: now() - t0 });
    if (!o.db || !o.watch) return fail("open", o.openError ?? "the read-only connection is not open");
    if (!isQueryName(m.method)) return fail("unknown_method", `no such query: ${String(m.method)}`);
    const p = (m.params ?? {}) as Partial<PoolParams>;
    const db = o.db;
    try {
      if (p.marks) for (const t of seen.advance(p.marks)) bumpTableGen(db, t);
      db.exec("BEGIN");
      try {
        const { value, tables } = o.watch.collect(() => runQuery({ db }, m.method as never, p.args as never));
        return { t: "res", id: m.id, ok: true, value, reads: [...tables], ms: now() - t0 };
      } finally {
        if (db.isTransaction) db.exec("COMMIT");
      }
    } catch (e) {
      return fail("query", e instanceof Error ? e.message : String(e));
    }
  };
}
