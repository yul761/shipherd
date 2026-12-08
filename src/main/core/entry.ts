// 核心进程（Electron utilityProcess）的入口（BTL-310）。主进程 fork 它，经 parentPort：
// 1) 先收 {type:"init"}（版本、路径、数据密钥……），再装 host 替身和渲染进程路由，跑 bootstrapCore；
// 2) 之后收 {type:"renderer-port", id} + port（每个窗口一条）、{type:"term-host-port"} + port（终端宿主的后端那条），
//    其余消息是 rpc.ts 信封（host-api.ts 的方法表）。
// 启动失败报 {type:"fatal"} 给主进程（它弹框、决定重试还是退出），自己不弹任何东西。
import type { MessagePortMain } from "electron";
import { isCoreControl, type CoreControl, type CoreInit } from "../../shared/host-api";
import type { PortLike } from "../../shared/rpc";
import { RpcEndpoint, typedHandler } from "../../shared/rpc-endpoint";
import type { CoreRequests } from "../../shared/host-api";
import { DatabaseBackupError } from "../db/backup";
import { startupErrorText } from "../db/database";
import { acceptLoopReport } from "../diag/loop-report";
import { perfTick } from "../diag/perf-stats";
import { handleTestStall } from "../diag/test-stall";
import { runSmoke } from "../smoke";
import { beginQuit, bootstrapCore, coreFlushLog, coreLog, exportDiagnostics, shutdownCore, termHostPort } from "./bootstrap";
import { CoreHost } from "./host";
import { RendererHub } from "./renderer-hub";

interface ParentMessage {
  data: unknown;
  ports: MessagePortMain[];
}
interface ParentPort {
  postMessage(msg: unknown): void;
  on(event: "message", cb: (e: ParentMessage) => void): unknown;
}

const parent = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!parent) throw new Error("the core process must be started by Electron's utilityProcess");

// 信封交给 RpcEndpoint；带 port 的控制消息在这里先拦下（RpcEndpoint 只看 data，拿不到 ports）。
const envelopeListeners: ((e: { data: unknown }) => void)[] = [];
const mainPort: PortLike = {
  postMessage: (m) => parent.postMessage(m),
  on: (_event, cb) => envelopeListeners.push(cb),
  start: () => undefined,
  close: () => undefined,
};
const ep = new RpcEndpoint(mainPort, { log: (m, e) => coreLog(m, e) });
const hub = new RendererHub({ log: (m, e) => coreLog(m, e) });
let started = false;

const post = (m: CoreControl): void => parent.postMessage(m);

function control(m: CoreControl, ports: MessagePortMain[]): void {
  if (m.type === "init") {
    if (started) return;
    started = true;
    void start(m.init);
  } else if (m.type === "renderer-port") {
    const port = ports[0];
    if (!port) return;
    hub.attach(m.id, port as unknown as PortLike);
    port.start();
  } else if (m.type === "term-host-port") {
    // 终端宿主的后端 port（BTL-310）：PtyHostClient 接上它（还没建好就先记着），它自己 start。
    const port = ports[0];
    if (port) termHostPort(port as unknown as PortLike, m.restarted === true);
  }
}

// 打包检查（Shipherd --smoke）：只验证核心进程里原生模块能加载，不打开数据库。
if (process.argv.includes("--smoke")) {
  void runSmoke()
    .catch(() => 1)
    .then((code) => {
      post({ type: "smoke", code });
      process.exit(code);
    });
}

parent.on("message", (e) => {
  // BTL-309 的「卡住核心进程」钩子：主进程只在没打包、SHIPHERD_TEST_HOOKS=1 时登记 core 并发这条（index.ts）。
  if (handleTestStall(e.data)) return;
  if (isCoreControl(e.data)) control(e.data, e.ports ?? []);
  else for (const cb of envelopeListeners) cb({ data: e.data });
});

process.on("uncaughtException", (e) => {
  coreLog("uncaughtException", e);
  coreFlushLog();
});
process.on("unhandledRejection", (e) => coreLog("unhandledRejection", e));
process.on("exit", () => coreFlushLog());

async function start(init: CoreInit): Promise<void> {
  // utilityProcess 里 process.execPath 是 macOS 的 Electron Helper。MCP 启动配置、mcp-hub、sequence editor 都拿它
  // 当「Shipherd 自己的 node」：换回主程序的路径（和 4.4.x 写进配置的一样，升级不改写用户的 MCP 配置）。
  if (init.appPaths.exe) process.execPath = init.appPaths.exe;
  const host = new CoreHost({ ep, init, log: (m, e) => coreLog(m, e), tick: perfTick });
  const handle = typedHandler<CoreRequests>(ep);
  handle("core.ping", () => ({ at: Date.now() }));
  handle("core.shutdown", () => {
    shutdownCore();
    host.stop();
    return null;
  });
  handle("diag.export", async () => {
    await exportDiagnostics();
    return null;
  });
  host.onNotice("quit.begin", () => beginQuit());
  host.onNotice("log", ({ line }) => coreLog(`[main] ${line}`));
  // BTL-309：主进程每分钟的事件循环报告，记进这里的 perf 窗口（procs.main）。
  host.onNotice("loop.report", ({ report }) => void acceptLoopReport(report));
  try {
    host.start();
    await bootstrapCore(host, hub);
    host.notice("ready", null);
  } catch (e) {
    coreLog("core: startup failed", e);
    coreFlushLog();
    if (e instanceof DatabaseBackupError) post({ type: "fatal", fatal: { kind: "backup-failed", ...e.failure } });
    else post({ type: "fatal", fatal: { kind: "startup-failed", text: startupErrorText(e) } });
  }
}
