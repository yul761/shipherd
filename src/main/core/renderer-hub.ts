// 核心进程这一侧的渲染进程入口（BTL-310）：每个窗口一条 port（主进程转交过来），上面跑 rpc.ts 信封。
// 方法名就是原来的 IPC 通道名，参数是 args 数组，结果是 handler 原样的返回（ipcHandler 包好的 IpcResult）；
// 单向消息（终端输入、尺寸）是 evt，名字是通道名，payload 是 args 数组。推给界面的事件发给所有窗口。
// handler 装好之前收到的请求先攒着（gate），装好了再处理，界面不用等核心进程起来再发。
import { RpcEndpoint, RpcError } from "../../shared/rpc-endpoint";
import type { PortLike } from "../../shared/rpc";
import type { IpcRouter } from "../ipc/register";

type InvokeFn = (...args: unknown[]) => unknown;
type SendFn = (...args: unknown[]) => void;

export interface RendererHubDeps {
  log?: (m: string, e?: unknown) => void;
}

const argsOf = (p: unknown): unknown[] => (Array.isArray(p) ? p : p === undefined || p === null ? [] : [p]);

export class RendererHub implements IpcRouter {
  private readonly invokes = new Map<string, InvokeFn>();
  private readonly sends = new Map<string, SendFn>();
  private readonly ports = new Map<number, { ep: RpcEndpoint; port: PortLike }>();
  private openGate!: () => void;
  private readonly ready = new Promise<void>((r) => (this.openGate = r));
  private resetListeners = new Set<(id: number) => void>();

  constructor(private readonly d: RendererHubDeps = {}) {}

  handle(channel: string, fn: InvokeFn): void {
    if (this.invokes.has(channel)) throw new Error(`duplicate handler for ${channel}`);
    this.invokes.set(channel, fn);
  }

  on(channel: string, fn: SendFn): void {
    this.sends.set(channel, fn);
  }

  /** handler 都装好了：开始处理攒着的请求。 */
  open(): void {
    this.openGate();
  }

  /** 一个窗口的 port（id 是 webContents id）；同一个窗口再给一条（重新加载）就换掉旧的。 */
  attach(id: number, port: PortLike): void {
    this.detach(id);
    const ep = new RpcEndpoint(null, { log: this.d.log });
    ep.gate(this.ready);
    ep.setFallback((method, params) => {
      const fn = this.invokes.get(method);
      if (!fn) throw new RpcError("no_handler", `no handler for ${method}`);
      return fn(...argsOf(params));
    });
    ep.onAnyEvent((name, payload) => {
      const fn = this.sends.get(name);
      if (fn) fn(...argsOf(payload));
    });
    ep.attach(port);
    this.ports.set(id, { ep, port });
    // MessagePortMain 在对端没了（窗口关了、崩了）时发 close。
    (port as unknown as { on(event: string, cb: () => void): unknown }).on("close", () => {
      if (this.ports.get(id)?.port === port) this.detach(id);
    });
  }

  detach(id: number): void {
    const cur = this.ports.get(id);
    if (!cur) return;
    this.ports.delete(id);
    cur.ep.detach("disconnected", "renderer went away");
    try {
      cur.port.close();
    } catch {
      /* 已经关了 */
    }
    for (const fn of this.resetListeners) fn(id);
  }

  /** 某个窗口的 port 断了（窗口关了、重新加载）。 */
  onDetach(fn: (id: number) => void): () => void {
    this.resetListeners.add(fn);
    return () => void this.resetListeners.delete(fn);
  }

  /** 推给所有窗口（原来的 webContents.send）。 */
  broadcast(channel: string, args: unknown[]): void {
    for (const { ep } of this.ports.values()) ep.emit(channel, args);
  }

  get count(): number {
    return this.ports.size;
  }
}
