// 渲染进程 ↔ 终端宿主（BTL-300）直连的那条 MessagePort 上的消息。主进程只在一开始把 port 交给两边，之后终端的字节、按键都不经过它。
// 信封和后端那条一样（shared/rpc.ts）：req/res 是挂上终端（取快照或补段），evt 是数据、退出、按键、改尺寸、摘下、ack。

/** 终端输出的位置（渲染进程记着看到了哪儿，挂回来时只要这之后的）：和 PtyManager 的 PtyMark 一样。 */
export interface TermMark {
  epoch: number;
  end: number;
}

export interface TermAttached {
  data: string;
  exitCode: number | null;
  mark: TermMark;
  /** 补不上、回的是整份快照：渲染进程先清屏再写。 */
  reset: boolean;
}

/** 渲染进程 → 宿主的请求。attach：挂上并取快照（mark 为 null）或补 mark 之后的；回包之前到的 data 已经包含在回包里。 */
export interface TermPortMethods {
  attach: { params: { id: string; mark: TermMark | null }; value: TermAttached };
}

/** 渲染进程 → 宿主的事件。ack：这个终端的 data 已经写进 xterm 多少字符（流控）。 */
export interface TermPortCommands {
  write: { id: string; data: string };
  resize: { id: string; cols: number; rows: number };
  detach: { id: string };
  ack: { id: string; chars: number };
}

/** 宿主 → 渲染进程的事件。 */
export interface TermPortEvents {
  data: { id: string; data: string };
  exit: { id: string; code: number };
}

/**
 * 终端宿主没了（崩了、被杀了）时合成的退出码：真的进程不会用这个值。渲染进程看到它就显示「终端宿主重启了，正在恢复」，
 * 后端随后用 --resume 重开（BTL-300，设计 §8.3）。
 */
export const TERM_HOST_LOST_EXIT = -1001;
/** 宿主起不来这个终端（node-pty 抛错）时合成的退出码。 */
export const TERM_OPEN_FAILED_EXIT = -1;

/** 主进程把 port 交给渲染进程用的 IPC 通道（webContents.postMessage），preload 收到后用 window.postMessage 转给页面。 */
export const TERM_PORT_CHANNEL = "term:port";
/** preload 转给页面时 window.postMessage 的消息内容。 */
export const TERM_PORT_WINDOW_MESSAGE = "shipherd:term-port";

/** 攒批（参考 Orca）：一个终端两次发送最少隔这么久，攒到这么多字符就不等了。 */
export const TERM_BATCH_MS = 2;
export const TERM_BATCH_MAX_CHARS = 16 * 1024;
/** 流控：一个终端发出去、渲染进程还没 ack 的超过 HIGH 就暂停读 pty，降到 LOW 以下再接着读。 */
export const TERM_FLOW_HIGH = 256 * 1024;
export const TERM_FLOW_LOW = 32 * 1024;
/** 暂停这么久还没等到 ack（渲染进程卡死、port 丢了）也接着读：不能让 claude 一直卡在写输出上。 */
export const TERM_FLOW_MAX_PAUSE_MS = 5000;
