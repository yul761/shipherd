// 终端宿主进程的入口（BTL-300）：Electron 的 utilityProcess 里跑。主进程（BTL-310 之后是核心进程）通过 parentPort 交来 MessagePort：
// { kind: "backend" } 是后端那条（控制、请求、状态），{ kind: "renderer" } 是渲染进程那条（终端的字节和按键）。
// 这里不依赖 Electron 的主进程模块：只用 process.parentPort 和 node-pty。
import { createNodePtyFactory } from "../sessions/pty-node";
import { TermHostCore } from "./host-core";
import type { PortLike } from "../../shared/rpc";
import { perfTick } from "../diag/perf-stats";
import { handleTestStall } from "../diag/test-stall";
import { startLoopReporter } from "../diag/loop-report";

interface ParentPort {
  on(ev: "message", cb: (e: { data: unknown; ports: PortLike[] }) => void): void;
  postMessage(msg: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!parentPort) throw new Error("the terminal host must run in an Electron utilityProcess");

const log = (msg: string, err?: unknown) => {
  // 宿主自己的 stdout/stderr 由主进程接进日志；这里也照样转一份给后端（TermHostCore 里发 log 事件）。
  if (err !== undefined) console.error(msg, err);
};

const core = new TermHostCore({
  factory: (bundled) => createNodePtyFactory({ bundledConpty: () => bundled, log: (m, e) => log(m, e) }),
  log,
  interval: (fn, ms) => {
    const h = setInterval(() => perfTick("termHost.tick", fn), ms);
    return { stop: () => clearInterval(h) };
  },
});

// BTL-309：每分钟把自己的事件循环延迟报给主进程，进 perf 窗口的 procs["terminal-host"]，跟着「导出诊断」出去。
const loop = startLoopReporter({ name: "terminal-host", kind: "utility", post: (m) => parentPort.postMessage(m) });

parentPort.on("message", (e) => {
  // BTL-309 打字压测：让宿主的 JS 线程卡一会儿（只在 SHIPHERD_TEST_HOOKS=1 时真卡，主进程也只在那时才发）。
  if (handleTestStall(e.data)) return;
  const msg = e.data as { kind?: string; replace?: boolean; id?: unknown } | null;
  // 退出 Shipherd：先自己把 pty 都结束掉再走（Windows 上 kill 是直接终止，来不及收尾）。
  if (msg?.kind === "quit") return quit();
  // 主进程的健康检查（BTL-310）：直接经 parentPort 回，不经过后端（核心进程）那条，核心卡住时不会误判宿主卡死。
  if (msg?.kind === "ping") return parentPort.postMessage({ kind: "pong", id: msg.id });
  const port = e.ports?.[0];
  if (!msg || !port) return;
  if (msg.kind === "backend") core.connectBackend(port);
  else if (msg.kind === "renderer") core.addRenderer(port, { replace: msg.replace !== false });
});

// 主进程让它退出（quit 消息；兜底的 utilityProcess.kill 在 POSIX 上是 SIGTERM）或者主进程走了：pty 都结束掉，不留孤儿。
function quit(): void {
  try {
    loop.stop();
    core.dispose();
  } finally {
    process.exit(0);
  }
}
process.on("SIGTERM", quit);
process.on("disconnect", quit);
parentPort.postMessage({ kind: "ready", pid: process.pid });
