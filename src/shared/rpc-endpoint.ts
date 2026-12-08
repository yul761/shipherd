// 进程间 RPC 的一端（BTL-310）：在一个 PortLike 上收发 rpc.ts 的信封。界面（preload）、主进程、核心进程共用。
// - request：发请求，等回复；可设超时。port 断了（detach、换 port）时，在途的请求一律以 disconnected 失败，不会挂住。
// - handle：处理对方的请求；handler 抛出的 code 原样带回去。没有 handler 的请求回 no_handler。
// - emit / onEvent：不要回复的推送。
// - gate：在这之前收到的请求先攒着（核心进程还没把 handler 都装好），开了再处理。
// - queueWhileDetached：没 port 时发的请求先排着，接上 port 再发（preload 启动时、核心进程重启时）。
import { isRpcMessage, rpcErr, rpcEvt, rpcOk, rpcReq, type PortLike, type RpcMessage } from "./rpc";

export class RpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export interface RpcEndpointOptions {
  /** 没 port 时的请求先排队，接上 port 再发（默认直接以 disconnected 失败）。 */
  queueWhileDetached?: boolean;
  /** 不是 RPC 信封的消息（比如转交 port 的控制消息）。 */
  onOther?: (msg: unknown) => void;
  log?: (m: string, e?: unknown) => void;
}

export interface RequestOptions {
  timeoutMs?: number;
}

type Handler = (params: unknown) => unknown;

interface Pending {
  resolve(v: unknown): void;
  reject(e: unknown): void;
  timer: ReturnType<typeof setTimeout> | null;
}

function errorCode(e: unknown): string {
  return e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : "internal";
}

export class RpcEndpoint {
  private port: PortLike | null = null;
  /** 换 port 时让旧 port 上迟到的消息作废。 */
  private generation = 0;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly queued: { method: string; params: unknown; settle: Pending; opts: RequestOptions }[] = [];
  private readonly handlers = new Map<string, Handler>();
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  private ready: Promise<void> = Promise.resolve();
  private fallback: ((method: string, params: unknown) => unknown) | null = null;
  private anyEvent: ((name: string, payload: unknown) => void) | null = null;

  constructor(
    port: PortLike | null,
    private readonly o: RpcEndpointOptions = {},
  ) {
    if (port) this.attach(port);
  }

  get connected(): boolean {
    return this.port !== null;
  }

  /** 接上一个 port（换 port 时旧的在途请求以 disconnected 失败）。 */
  attach(port: PortLike): void {
    if (this.port) this.detach();
    const gen = ++this.generation;
    this.port = port;
    port.on("message", (e) => {
      if (gen === this.generation) this.receive(e.data);
    });
    port.start();
    for (const q of this.queued.splice(0)) this.send(q.method, q.params, q.settle, q.opts);
  }

  /** 断开：在途的请求以 code（默认 disconnected）失败；排队的请求还留着（queueWhileDetached）。 */
  detach(code = "disconnected", message = "the other side went away"): void {
    this.generation++;
    const port = this.port;
    this.port = null;
    try {
      port?.close();
    } catch {
      // 已经关了。
    }
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError(code, message));
    }
  }

  /** 在 p 完成之前收到的请求先攒着。 */
  gate(p: Promise<void>): void {
    this.ready = p;
  }

  handle(method: string, fn: Handler): void {
    this.handlers.set(method, fn);
  }

  /** 没有专门 handler 的请求交给它（界面的 IPC 通道走一张路由表）。 */
  setFallback(fn: ((method: string, params: unknown) => unknown) | null): void {
    this.fallback = fn;
  }

  /** 每个收到的推送都先交给它（界面发来的单向消息：终端输入、尺寸）。 */
  onAnyEvent(cb: ((name: string, payload: unknown) => void) | null): void {
    this.anyEvent = cb;
  }

  hasHandler(method: string): boolean {
    return this.handlers.has(method);
  }

  onEvent(name: string, cb: (payload: unknown) => void): () => void {
    let set = this.listeners.get(name);
    if (!set) this.listeners.set(name, (set = new Set()));
    set.add(cb);
    return () => void set.delete(cb);
  }

  emit(name: string, payload: unknown): void {
    this.post(rpcEvt(name, payload));
  }

  /** 原样发一条消息（不是信封的控制消息）。 */
  post(msg: unknown): void {
    if (!this.port) return;
    try {
      this.port.postMessage(msg);
    } catch (e) {
      this.o.log?.("rpc: postMessage failed", e);
    }
  }

  request(method: string, params: unknown, opts: RequestOptions = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const settle: Pending = { resolve, reject, timer: null };
      if (!this.port) {
        if (this.o.queueWhileDetached) this.queued.push({ method, params, settle, opts });
        else reject(new RpcError("disconnected", `not connected (${method})`));
        return;
      }
      this.send(method, params, settle, opts);
    });
  }

  private send(method: string, params: unknown, settle: Pending, opts: RequestOptions): void {
    const id = this.nextId++;
    this.pending.set(id, settle);
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      settle.timer = setTimeout(() => {
        if (this.pending.delete(id)) settle.reject(new RpcError("timeout", `${method} got no answer in ${opts.timeoutMs} ms`));
      }, opts.timeoutMs);
    }
    try {
      this.port!.postMessage(rpcReq(id, method, params));
    } catch (e) {
      this.pending.delete(id);
      if (settle.timer) clearTimeout(settle.timer);
      settle.reject(new RpcError("disconnected", e instanceof Error ? e.message : String(e)));
    }
  }

  private receive(data: unknown): void {
    if (!isRpcMessage(data)) {
      this.o.onOther?.(data);
      return;
    }
    const m: RpcMessage = data;
    if (m.t === "res") {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (p.timer) clearTimeout(p.timer);
      if (m.ok) p.resolve(m.value);
      else p.reject(new RpcError(m.code, m.message));
      return;
    }
    if (m.t === "evt") {
      if (this.anyEvent) {
        try {
          this.anyEvent(m.name, m.payload);
        } catch (e) {
          this.o.log?.(`rpc: event handler for ${m.name} threw`, e);
        }
      }
      const set = this.listeners.get(m.name);
      if (!set) return;
      for (const cb of [...set]) {
        try {
          cb(m.payload);
        } catch (e) {
          this.o.log?.(`rpc: listener for ${m.name} threw`, e);
        }
      }
      return;
    }
    const gen = this.generation;
    const reply = (msg: unknown) => {
      if (gen === this.generation) this.post(msg);
    };
    void this.ready
      .then(() => {
        const h = this.handlers.get(m.method);
        if (h) return h(m.params);
        if (this.fallback) return this.fallback(m.method, m.params);
        throw new RpcError("no_handler", `no handler for ${m.method}`);
      })
      .then(
        (value) => reply(rpcOk(m.id, value === undefined ? null : value)),
        (e: unknown) => reply(rpcErr(m.id, errorCode(e), e instanceof Error ? e.message : String(e))),
      );
  }
}

/** 请求表：名字 → 参数和结果（host-api.ts 里的 HostRequests 等）。 */
export type RpcMap<M> = { [K in keyof M]: { params: unknown; result: unknown } };

/** 按请求表带类型地发请求。 */
export function typedCaller<M extends RpcMap<M>>(ep: RpcEndpoint): <K extends keyof M & string>(method: K, params: M[K]["params"], opts?: RequestOptions) => Promise<M[K]["result"]> {
  return (method, params, opts) => ep.request(method, params, opts) as Promise<never>;
}

/** 按请求表带类型地装 handler。 */
export function typedHandler<M extends RpcMap<M>>(ep: RpcEndpoint): <K extends keyof M & string>(method: K, fn: (params: M[K]["params"]) => M[K]["result"] | Promise<M[K]["result"]>) => void {
  return (method, fn) => ep.handle(method, fn as Handler);
}

/** 按推送表带类型地发推送。 */
export function typedEmitter<E extends { [K in keyof E]: unknown }>(ep: RpcEndpoint): <K extends keyof E & string>(name: K, payload: E[K]) => void {
  return (name, payload) => ep.emit(name, payload);
}

/** 按推送表带类型地订阅。 */
export function typedListener<E extends { [K in keyof E]: unknown }>(ep: RpcEndpoint): <K extends keyof E & string>(name: K, cb: (payload: E[K]) => void) => () => void {
  return (name, cb) => ep.onEvent(name, cb as (p: unknown) => void);
}

/** 测试用：一对互相连着的内存 port。json 为 true 时每条消息都过一遍 JSON（确认只用了能序列化的值）。 */
export function memoryPortPair(o: { json?: boolean } = {}): [PortLike, PortLike] {
  type End = PortLike & { peer: End | null; cbs: ((e: { data: unknown }) => void)[]; closed: boolean };
  const make = (): End => ({
    peer: null,
    cbs: [],
    closed: false,
    postMessage(msg: unknown) {
      const peer = this.peer;
      if (this.closed || !peer || peer.closed) return;
      const data = o.json ? JSON.parse(JSON.stringify(msg)) : msg;
      setTimeout(() => {
        if (!peer.closed) for (const cb of peer.cbs) cb({ data });
      }, 0);
    },
    on(event: "message", cb: (e: { data: unknown }) => void) {
      if (event === "message") this.cbs.push(cb);
      return this;
    },
    start() {},
    close() {
      this.closed = true;
    },
  });
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b];
}
