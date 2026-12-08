// 终端宿主（BTL-300）和它的后端（现在是主进程，BTL-310 之后是核心进程）之间的消息：走一条 MessagePort，信封见 shared/rpc.ts。
// 终端的字节不走这条：输出由宿主直接发给渲染进程，按键由渲染进程直接发给宿主（见 shared/term-port.ts）。
// 这条上只有控制命令（低频）、请求和回复，以及宿主算好的终端状态（每 STATE_PUSH_MS 最多一次，只发变了的）。
import type { DeliverOptions, DeliverResult, PtySnapshot } from "../sessions/pty-manager";

/** 宿主推状态的间隔（毫秒）：后端按这个粒度看到 lastOutputAt、屏幕、草稿（判断「停了」「要人」的阈值都在秒级）。 */
export const STATE_PUSH_MS = 250;
/** 宿主粘贴前回问后端复查，等这么久没回复算不行（后端卡住、断了；设计 §4.4）：信箱下一轮再试。 */
export const RECHECK_TIMEOUT_MS = 2000;
/** 用户按键的通知（给后端恢复优先级、记度量）每个终端最多这么久一条；对话框键（回车、数字、y/n、Esc）每次都发。 */
export const INPUT_NOTIFY_MS = 250;

/** 宿主算好的一个终端的状态：后端照原来 PtyManager 的同步接口读它（PtyHostClient）。 */
export interface TermState {
  id: string;
  pid: number;
  openedAt: number;
  started: boolean;
  lastOutputAt: number;
  lastUserInputAt: number;
  hasDraft: boolean;
  /** 屏幕上有权限确认（不含启动对话框）。 */
  permission: boolean;
  /** 屏幕上有启动对话框（信任文件夹、新的 MCP server）。 */
  dialog: boolean;
  /** 输入框空不空（PtyManager.inputBoxEmpty）：null = 没画输入框。 */
  boxEmpty: boolean | null;
  /** 当前一屏（dropDim: true）。 */
  lines: string[];
}

export interface OpenParams {
  id: string;
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
  /** 设置 winBundledConpty（BTL-294）：每次起终端时由后端读好带过来。 */
  bundledConpty: boolean;
}

/** deliver 的选项去掉 recheck（函数传不过去）：hasRecheck 时宿主粘贴前回问后端（method "recheck"）。 */
export type WireDeliverOptions = Omit<DeliverOptions, "recheck"> & { hasRecheck?: boolean };

/** 后端 → 宿主的请求（都要回 res）。 */
export interface HostMethods {
  deliver: { params: { id: string; text: string; opts: WireDeliverOptions }; value: DeliverResult };
  prefill: { params: { id: string; text: string; idleMs?: number; timeoutMs?: number }; value: boolean };
  snapshot: { params: { id: string }; value: PtySnapshot };
  /** 等这个终端已有的输出都画到屏幕上，再把它的状态推过来（回复之前到）。 */
  settle: { params: { id: string }; value: null };
  /** 往返一次（测试、看宿主活着没有）。 */
  ping: { params: null; value: { pid: number; terms: number } };
}

/** 后端 → 宿主的命令（evt，不回）。 */
export interface HostCommands {
  open: OpenParams;
  write: { id: string; data: string };
  interrupt: { id: string };
  resize: { id: string; cols: number; rows: number };
  kill: { id: string };
  killAll: null;
  markStarted: { id: string };
  markSubmitted: { id: string };
  clearScrollback: { id: string; at: number };
}

/** 宿主 → 后端的请求：deliver 粘贴之前回问后端的复查（DeliveryGuard 在后端）。 */
export interface BackendMethods {
  recheck: { params: { deliverId: number }; value: boolean };
}

/** 宿主 → 后端的事件。 */
export interface BackendEvents {
  opened: { id: string; pid: number; openedAt: number };
  /** 起不来（node-pty 抛错）：后端当成退出处理。 */
  openFailed: { id: string; message: string };
  exit: { id: string; code: number };
  /**
   * 只发变了的终端。adopt：刚接上后端时整份推的那一次，后端不认识的终端也收下（换了后端、宿主里还开着的终端，BTL-310）；
   * 平时推的只更新后端已经知道开着的。
   */
  state: { terms: TermState[]; adopt?: boolean };
  /** 用户在终端里按了键（渲染进程直接写给宿主的）：at 是时间，key 只在是对话框键时带上（度量用）。 */
  input: { id: string; at: number; key?: string };
  log: { msg: string; err?: string };
}

export { isDialogKey } from "../metrics/dialog-key";
