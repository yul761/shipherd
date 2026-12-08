// 进程之间的 RPC 信封（BTL-300 / BTL-310）：界面 ↔ 核心进程、核心进程 ↔ 主进程、核心进程 ↔ 终端宿主共用。
// 只用能 JSON 序列化的值（字符串、数字、布尔、null、普通对象和数组）：以后核心进程可能整体换成 Rust 独立进程，
// 信封和参数都不能依赖结构化克隆才有的类型（Map、Date、Buffer、undefined 当值）。
// 这个文件只放类型和最小的助手；收发、超时、重连在 rpc-endpoint.ts。

/** 请求：method 是请求名，params 是参数（数组或对象）。id 在发送方唯一。 */
export interface RpcRequest {
  t: "req";
  id: number;
  method: string;
  params: unknown;
}

/** 回复：ok 为 true 带 value；为 false 带 code 和 message。 */
export type RpcResponse =
  | { t: "res"; id: number; ok: true; value: unknown }
  | { t: "res"; id: number; ok: false; code: string; message: string };

/** 推送：不需要回复的事件。 */
export interface RpcEvent {
  t: "evt";
  name: string;
  payload: unknown;
}

export type RpcMessage = RpcRequest | RpcResponse | RpcEvent;

/** 收到的东西是不是一个 RPC 信封（别的消息一律不认）。 */
export function isRpcMessage(m: unknown): m is RpcMessage {
  if (!m || typeof m !== "object") return false;
  const t = (m as { t?: unknown }).t;
  if (t === "req") return typeof (m as RpcRequest).id === "number" && typeof (m as RpcRequest).method === "string";
  if (t === "res") return typeof (m as RpcResponse).id === "number" && typeof (m as RpcResponse).ok === "boolean";
  if (t === "evt") return typeof (m as RpcEvent).name === "string";
  return false;
}

/** 两边的 port 都满足的最小接口：Electron 的 MessagePortMain（主进程、utilityProcess）和 parentPort 都是这个形状。 */
export interface PortLike {
  postMessage(msg: unknown): void;
  on(event: "message", cb: (e: { data: unknown }) => void): unknown;
  start(): void;
  close(): void;
}

export const rpcReq = (id: number, method: string, params: unknown): RpcRequest => ({ t: "req", id, method, params });
export const rpcOk = (id: number, value: unknown): RpcResponse => ({ t: "res", id, ok: true, value });
export const rpcErr = (id: number, code: string, message: string): RpcResponse => ({ t: "res", id, ok: false, code, message });
export const rpcEvt = (name: string, payload: unknown): RpcEvent => ({ t: "evt", name, payload });
