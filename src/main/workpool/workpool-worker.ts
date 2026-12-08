// 线程池 worker 线程的入口（BTL-301，electron-vite 的 ?nodeWorker 打包）。只读地打开库，按 serve.ts 回请求。
import { parentPort, workerData } from "node:worker_threads";
import { openReadOnly } from "../db/database";
import { TableWatch } from "../db/table-watch";
import type { PoolJob } from "./pool";
import { createServer, type PoolWorkerData } from "./serve";

const data = workerData as PoolWorkerData;
// 只读连接不会写：TableWatch 只用来记读了哪些表。
const watch = new TableWatch(() => undefined);
let serve: (m: PoolJob) => unknown;
try {
  serve = createServer({ db: openReadOnly(data.file, { watch, schema: data.schema }), watch });
} catch (e) {
  serve = createServer({ db: null, watch: null, openError: e instanceof Error ? e.message : String(e) });
}
parentPort?.on("message", (m: PoolJob) => {
  if (m?.t !== "req") return;
  parentPort?.postMessage(serve(m));
});
