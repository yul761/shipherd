// 核心进程 ↔ 主进程的接口（BTL-310）。核心进程跑全部后台的活，凡是只有 Electron 主进程才有的能力
// （对话框、shell、剪贴板、托盘、电源、登录项、safeStorage、应用指标），都经这里的请求让主进程代办；
// 窗口、电源、菜单、托盘上发生的事由主进程经事件推给核心。所有参数和结果都能 JSON 序列化。
// 以后核心进程换成 Rust 独立进程时，这份接口原样保留，主进程这一侧不用改。
import type { AppMenuAction } from "./update";

export type AppPathName = "userData" | "temp" | "downloads" | "documents" | "desktop" | "exe" | "appData" | "home";
export const APP_PATH_NAMES: readonly AppPathName[] = ["userData", "temp", "downloads", "documents", "desktop", "exe", "appData", "home"];

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface MessageBoxRequest {
  type?: "none" | "info" | "error" | "question" | "warning";
  title?: string;
  message: string;
  detail?: string;
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
  noLink?: boolean;
}

/** 主进程 Electron 的一个进程的指标（app.getAppMetrics 的一行，只留用得到的）。 */
export interface HostAppMetric {
  pid: number;
  type: string;
  /** 这一刻的 CPU 百分比。 */
  cpu: number;
  /** 累计 CPU 秒数（没有时 0）。 */
  cumulativeCpu: number;
  memoryKb: number;
  peakKb: number;
}

/** 渲染进程健康的事件（rendererHealth.events() 的形状，at 是 ISO 时间）。 */
export type HostRendererEvent = unknown;

/** 核心 → 主进程的请求：名字 → 参数和结果。 */
export interface HostRequests {
  "dialog.messageBox": { params: MessageBoxRequest; result: { response: number } };
  /** 存文件对话框：defaultName 按「下载」目录拼默认路径。 */
  "dialog.save": { params: { defaultName: string; filters?: FileFilter[] }; result: { path: string | null } };
  "dialog.open": { params: { directory?: boolean; filters?: FileFilter[] }; result: { path: string | null } };
  "app.notify": { params: { title: string; body: string }; result: null };
  "shell.openExternal": { params: { url: string }; result: null };
  /** 返回错误信息，空串是成功（和 shell.openPath 一样）。 */
  "shell.openPath": { params: { path: string }; result: string };
  "shell.showItemInFolder": { params: { path: string }; result: null };
  "clipboard.read": { params: null; result: string };
  "clipboard.write": { params: { text: string }; result: null };
  "app.metrics": { params: null; result: HostAppMetric[] };
  "app.loginItem.get": { params: null; result: { openAtLogin: boolean } };
  "app.loginItem.set": { params: { openAtLogin: boolean }; result: null };
  /** 用户或系统要退出（Windows 注销、托盘菜单、崩溃对话框选了退出）。 */
  "app.quit": { params: null; result: null };
  /** app.getPath 的实时值（e2e 会在运行中改下载目录）。 */
  "app.getPath": { params: { name: AppPathName }; result: string };
  "power.idle": { params: null; result: { idleSeconds: number; locked: boolean } };
  /** 防休眠（prevent-display-sleep）开 / 关。 */
  "power.keepAwake": { params: { on: boolean }; result: { on: boolean } };
  /** 把窗口拿到前面（菜单动作、通知点击）。 */
  "window.show": { params: null; result: null };
  /** 旧版本用 safeStorage 加密的密文（base64），解出来的明文；解不了的位置是 null。 */
  "secrets.decryptLegacy": { params: { cipherB64: string[] }; result: (string | null)[] };
  /** 渲染进程健康的事件（导出诊断用）。 */
  "renderer.events": { params: null; result: HostRendererEvent[] };
  /**
   * 要开终端、终端宿主却没在跑（BTL-300 的 revive）：请主进程起。从没起来过就起；崩太多次放弃了的不越过保护，再问一次用户。
   * 起来以后新的 port 经 term-host-port 交过来。
   */
  "termHost.revive": { params: null; result: null };
}

/** 核心 → 主进程的推送。 */
export interface HostNotices {
  /** 托盘提示和菜单要显示的状态。 */
  "tray.state": { keepAwake: boolean; costPaused: number };
  /** 界面语言（核心按设置定好的）：主进程的托盘、菜单、对话框跟着换。 */
  lang: { lang: string };
  /** 系统通知（BTL-312：额度用完要马上让人知道）。 */
  "notify.system": { title: string; body: string };
  /** 启动做完了（handler 都装好了）。 */
  ready: null;
}

export type WindowEventKind = "show" | "restore" | "focus" | "hide" | "minimize" | "blur" | "closed" | "created";

/** 主进程 → 核心的推送。 */
export interface CoreNotices {
  /** 窗口状态变了：visible 是「建好了、没藏、没最小化」。 */
  "window.state": { kind: WindowEventKind; visible: boolean; focused: boolean };
  /** 电源事件（powerMonitor）。 */
  power: { event: "resume" | "suspend" | "lock-screen" | "unlock-screen" | "shutdown" | "user-did-resign-active" | "user-did-become-active" };
  /** 应用菜单里点了要界面做的事。 */
  "menu.action": { action: AppMenuAction };
  /** 托盘菜单的防休眠开关。 */
  "tray.keepAwake": { on: boolean };
  /** 开始退出（before-quit）：不再发起新任务，结束终端。 */
  "quit.begin": null;
  /** 主进程的日志行（写进同一份 main.log，诊断导出看得到）。 */
  log: { line: string };
  /**
   * BTL-309 的事件循环报告（diag/loop-report.ts 的 LoopReportMessage）：主进程每分钟一份，核心进程记进 perf 窗口的 procs.main。
   * 内容不信，核心用 acceptLoopReport 再查一遍。
   */
  "loop.report": { report: unknown };
  /** 终端宿主没了（崩了、卡死被杀了）：它的 pty 都跟着没了，核心把开着的终端按退出处理，等重启后恢复（BTL-300）。 */
  "termHost.lost": null;
}

/** 主进程 → 核心的请求。 */
export interface CoreRequests {
  /** 退出前的收尾：停定时器、关数据库。做完才回。 */
  "core.shutdown": { params: null; result: null };
  /** 健康检查（看门狗 / 诊断）。 */
  "core.ping": { params: null; result: { at: number } };
  /** 崩溃对话框里的「导出诊断」：核心弹保存框、写文件。 */
  "diag.export": { params: null; result: null };
}

/** 核心进程启动时主进程给的东西（第一条消息）。 */
export interface CoreInit {
  version: string;
  isPackaged: boolean;
  /** 打包后的 resources 目录；开发时为 null。 */
  resourcesPath: string | null;
  /** app.getPath 的几项（诊断脱敏、默认存储位置）。 */
  appPaths: Record<AppPathName, string>;
  preferredSystemLanguages: string[];
  /** 系统加密存储能用时，主进程给的数据密钥（base64）；核心用它加解密 webhook 地址等。null 表示不能加密。 */
  secretKeyB64: string | null;
  /** 迁移前备份失败、用户选了「不备份继续」：这次启动跳过备份。 */
  skipBackupOnce: boolean;
  /** 第几次启动核心进程（崩溃重启后大于 1）。 */
  generation: number;
  /** 打开数据库以前就确定的 legacy userData（BTL-260）。 */
  usingLegacyUserData: boolean;
  /**
   * Electron 主进程的 pid：merge gate 的 alive.json 写它（BTL-310）。核心进程崩了重启时主进程还在，
   * hook 照常排请求、等结果（最多 GATE_WAIT_MS），核心起来接着处理；写核心自己的 pid 的话这段时间 hook 一律放行。
   */
  shellPid: number;
  /** 起来时窗口看得见没有（核心重启后不能当作藏着：藏着时推送会攒着不发）。之后的变化走 window.state 通知。 */
  windowVisible: boolean;
}

/** 核心进程启动失败（主进程弹框、退出；不重启）。 */
export type CoreFatal =
  | { kind: "backup-failed"; backup: string; reason: string; diskFull: boolean }
  | { kind: "backup-declined" }
  | { kind: "startup-failed"; text: string };

/** 主进程 ↔ 核心进程之间不走 RPC 信封的控制消息（带 port 或启动参数）。 */
export type CoreControl =
  | { type: "init"; init: CoreInit }
  /** 一个渲染进程的 port：id 是 webContents id。 */
  | { type: "renderer-port"; id: number }
  /**
   * 终端宿主的 backend port（BTL-300 / BTL-310）：主进程每次起核心、每次（重新）起宿主时交一条，核心只认最后一条。
   * restarted：宿主是崩了以后重启的，核心要把它崩时带走的终端 --resume 回来。
   */
  | { type: "term-host-port"; restarted: boolean }
  | { type: "fatal"; fatal: CoreFatal }
  /** --smoke：核心进程里 sqlite、node-pty 能不能用（0 = 能）。 */
  | { type: "smoke"; code: number };

export const isCoreControl = (m: unknown): m is CoreControl =>
  !!m && typeof m === "object" && typeof (m as { type?: unknown }).type === "string" && !("t" in m);
