// 界面 ↔ 核心进程的直连（BTL-310）：主进程把一条 MessagePort 交给页面，invoke / send / 推送都走它，不经主进程转发。
// 核心进程重启时 port 断了：进行中的 invoke 以 core_restarted 结束（IpcResult），之后发的先排着，新 port 到了再发。
import type { IpcResult } from "../shared/ipc";
import type { PortLike } from "../shared/rpc";
import { RpcEndpoint } from "../shared/rpc-endpoint";

/** DOM MessagePort 当作 PortLike。 */
export function domPort(p: MessagePort): PortLike {
  return {
    postMessage: (m) => p.postMessage(m),
    on: (event, cb) => {
      if (event === "message") p.addEventListener("message", (e) => cb({ data: (e as MessageEvent).data }));
    },
    start: () => p.start(),
    close: () => p.close(),
  };
}

const RESTART_CODES = new Set(["core_restarted", "disconnected"]);

export class CoreBridge {
  readonly ep = new RpcEndpoint(null, { queueWhileDetached: true });

  attach(port: PortLike): void {
    this.ep.attach(port);
  }

  /** 核心进程没了（主进程说的）：进行中的请求结束，之后的排着等新 port。 */
  down(): void {
    this.ep.detach("core_restarted", "the Shipherd core restarted; try again");
  }

  async invoke(channel: string, args: unknown[]): Promise<unknown> {
    try {
      return await this.ep.request(channel, args);
    } catch (e) {
      const code = e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : "internal";
      const message = e instanceof Error ? e.message : String(e);
      const r: IpcResult<never> = { ok: false, code: RESTART_CODES.has(code) ? "core_restarted" : code, message };
      return r;
    }
  }

  send(channel: string, args: unknown[]): void {
    this.ep.emit(channel, args);
  }

  on(channel: string, cb: (...args: unknown[]) => void): () => void {
    return this.ep.onEvent(channel, (payload) => cb(...(Array.isArray(payload) ? payload : [payload])));
  }
}
