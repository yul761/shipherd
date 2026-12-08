import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import { CORE_DOWN, CORE_PORT, CORE_PORT_REQUEST, EVENT_CHANNELS, INVOKE_CHANNELS, MAIN_ONLY_INVOKE, MAIN_ONLY_SEND, SEND_CHANNELS } from "../shared/ipc";
import { mobileUiEnabled } from "../shared/mobile-flag";
import { reviewLessonsEnabled } from "../shared/review-lessons-flag";
import { testHooksFromArgv } from "../shared/test-hooks-flag";
import { CoreBridge, domPort } from "./core-bridge";

function assertAllowed(list: readonly string[], channel: string): void {
  if (!list.includes(channel)) throw new Error(`IPC channel not allowed: ${channel}`);
}

// BTL-310：invoke、send 和推送走主进程交过来的 port，直连核心进程；主进程不转发，它卡住也不挡界面拿数据。
// 核心进程重启后主进程再交一条新的 port。
const core = new CoreBridge();
ipcRenderer.on(CORE_PORT, (e) => {
  const port = e.ports[0];
  if (port) core.attach(domPort(port));
});
ipcRenderer.on(CORE_DOWN, () => core.down());
ipcRenderer.send(CORE_PORT_REQUEST);

contextBridge.exposeInMainWorld("shipherd", {
  platform: process.platform,
  // 终端用什么画（BTL-242）：默认 WebGL；SHIPHERD_TERMINAL_RENDERER=dom 用 DOM（e2e 要读 .xterm-rows 里的字）。
  terminalRenderer: process.env.SHIPHERD_TERMINAL_RENDERER === "dom" ? "dom" : "webgl",
  // 留几个切走的终端的 xterm（BTL-242，默认 4）；e2e 测快照重建时设成 0。
  terminalCacheMax: /^\d+$/.test(process.env.SHIPHERD_TERMINAL_CACHE ?? "") ? Number(process.env.SHIPHERD_TERMINAL_CACHE) : null,
  // 手机端的内部开关（BTL-307），和主进程同一个判断。
  mobileUi: mobileUiEnabled(process.env),
  // 预审和复盘的内部开关（BTL-308），和主进程同一个判断。
  reviewLessons: reviewLessonsEnabled(process.env),
  // e2e 测试钩子（BTL-310）：主进程按 testHooksEnabled 决定，开着时才给窗口加启动参数。
  testHooks: testHooksFromArgv(process.argv),
  pathForFile(file: File): string {
    return webUtils.getPathForFile(file);
  },
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    assertAllowed(INVOKE_CHANNELS, channel);
    // 剪贴板和挂在窗口上的选目录框只有主进程能做。
    if (MAIN_ONLY_INVOKE.includes(channel)) return ipcRenderer.invoke(channel, ...args);
    return core.invoke(channel, args);
  },
  send(channel: string, ...args: unknown[]): void {
    assertAllowed(SEND_CHANNELS, channel);
    // 要终端宿主的 port 问主进程（宿主归它管）。
    if (MAIN_ONLY_SEND.includes(channel)) return ipcRenderer.send(channel, ...args);
    core.send(channel, args);
  },
  on(channel: string, cb: (...args: unknown[]) => void): () => void {
    assertAllowed(EVENT_CHANNELS, channel);
    // 核心进程推的走 port；主进程自己发的（和 e2e 从主进程模拟的）还走 ipcRenderer。
    const off = core.on(channel, cb);
    const listener = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...args);
    ipcRenderer.on(channel, listener);
    return () => {
      off();
      ipcRenderer.removeListener(channel, listener);
    };
  },
});

// 终端宿主的 port（BTL-300）：MessagePort 过不了 contextBridge，收到后用 window.postMessage 转给页面（term-port.ts 在那边接）。
import { TERM_PORT_CHANNEL, TERM_PORT_WINDOW_MESSAGE } from "../shared/term-port";
ipcRenderer.on(TERM_PORT_CHANNEL, (e) => window.postMessage(TERM_PORT_WINDOW_MESSAGE, "*", e.ports));
