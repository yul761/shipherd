// 真的 worker 线程（BTL-299 审查）：proc-table-worker.ts 用 esbuild 打成一个文件（koffi 不打进去，从仓库的 node_modules 加载），
// 和应用里 ?nodeWorker 打出来的一样跑在 worker_threads 里。Windows 上读一张真的进程表；别的系统上 koffi 绑不上 Windows 的接口，
// 正好走「worker 里加载不起来」：接连 WORKER_GIVE_UP 次以后放弃 worker，回到主线程。
import { buildSync } from "esbuild";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { beforeAll, describe, expect, it } from "vitest";
import { NativeTableWorker, WORKER_GIVE_UP, type TableWorkerLike } from "./native-worker";

const outDir = join(process.cwd(), "node_modules", ".cache", "shipherd-proc-worker-test");
const outFile = join(outDir, `proc-table-worker-${process.pid}.cjs`);

beforeAll(() => {
  mkdirSync(outDir, { recursive: true });
  buildSync({
    entryPoints: [join(__dirname, "proc-table-worker.ts")],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["koffi"],
    logLevel: "silent",
  });
});

const realWorker = (): TableWorkerLike => new Worker(outFile) as unknown as TableWorkerLike;

describe.runIf(process.platform === "win32")("the process table worker on this machine (BTL-299)", () => {
  it("loads koffi inside a worker thread and reads the process table, this process included", async () => {
    const lines: string[] = [];
    const client = new NativeTableWorker({ spawn: realWorker, log: (l) => void lines.push(l) });
    try {
      const table = await client.read({}, [])!;
      expect(table.get(process.pid)).toMatchObject({ pid: process.pid, ppid: process.ppid });
      expect(table.size).toBeGreaterThan(5);
      expect(lines).toEqual([]);
    } finally {
      client.stop();
    }
  }, 60_000);
});

describe.runIf(process.platform !== "win32")("the process table worker where the Windows reader cannot load (BTL-299 review)", () => {
  it("reports the load failure from a real worker, and after WORKER_GIVE_UP gives up the worker for the main thread", async () => {
    const lines: string[] = [];
    const client = new NativeTableWorker({ spawn: realWorker, log: (l) => void lines.push(l) });
    for (let i = 0; i < WORKER_GIVE_UP; i++) await expect(client.read({}, [])).rejects.toThrow("could not load the native process reader");
    expect(client.read({}, [])).toBeNull();
    expect(lines.at(-1)).toMatch(/could not load the native reader: .*giving up after \d+ failures, reading on the main thread$/);
  }, 60_000);
});
