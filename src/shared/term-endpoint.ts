// 一条 port 上的收发（BTL-300 终端宿主用）：发请求、等回复，收请求、回回复，收发事件。主进程、utilityProcess 的 MessagePortMain
// 和渲染进程的 DOM MessagePort 都能接（只要 send 和一个收消息的回调）。信封见 rpc.ts。
import { isRpcMessage, rpcErr, rpcEvt, rpcOk, rpcReq, type RpcRequest } from "./rpc";

export interface EndpointHandlers {
  /** 收到请求：返回值（可以是 Promise）就是回复；抛错回 ok:false。不给就一律回 unknown_method。 */
  request?(method: string, params: unknown): unknown;
  event?(name: string, payload: unknown): void;
}

export class EndpointClosedError extends Error {
  readonly code = "closed";
  constructor(message = "the port is closed") {
    super(message);
  }
}

export class Endpoint {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private closed = false;

  constructor(
    private readonly send: (msg: unknown) => void,
    private readonly handlers: EndpointHandlers,
  ) {}

  /** 交给这个函数处理收到的每条消息（不是信封的不认）。 */
  receive(data: unknown): void {
    if (this.closed || !isRpcMessage(data)) return;
    if (data.t === "evt") {
      this.handlers.event?.(data.name, data.payload);
      return;
    }
    if (data.t === "res") {
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      if (data.ok) p.resolve(data.value);
      else p.reject(Object.assign(new Error(data.message), { code: data.code }));
      return;
    }
    this.answer(data);
  }

  private answer(req: RpcRequest): void {
    const reply = (msg: unknown) => {
      if (!this.closed) this.post(msg);
    };
    if (!this.handlers.request) {
      reply(rpcErr(req.id, "unknown_method", req.method));
      return;
    }
    let out: unknown;
    try {
      out = this.handlers.request(req.method, req.params);
    } catch (e) {
      reply(rpcErr(req.id, "error", e instanceof Error ? e.message : String(e)));
      return;
    }
    Promise.resolve(out).then(
      (v) => reply(rpcOk(req.id, v === undefined ? null : v)),
      (e: unknown) => reply(rpcErr(req.id, "error", e instanceof Error ? e.message : String(e))),
    );
  }

  call<T>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new EndpointClosedError());
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.post(rpcReq(id, method, params));
    });
  }

  emit(name: string, payload: unknown): void {
    if (!this.closed) this.post(rpcEvt(name, payload));
  }

  private post(msg: unknown): void {
    try {
      this.send(msg);
    } catch {
      /* port 已经关了：等着的请求由 close() 收尾 */
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** port 没了：等着回复的请求一律失败（EndpointClosedError），之后的发送什么都不做。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new EndpointClosedError();
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}
