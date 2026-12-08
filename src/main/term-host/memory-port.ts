// 一对连通的内存 port（测试用）：消息异步送达（和 MessagePort 一样，不在 postMessage 里同步回调），按顺序；
// 收消息前要 start()（和 MessagePortMain 一样，之前到的排着）。close() 两头都会收到 close。
import type { PortLike } from "../../shared/rpc";

export type MemoryPort = PortLike & { closed: boolean; on(event: "close", cb: () => void): unknown };

export function memoryPortPair(): [MemoryPort, MemoryPort] {
  interface Side extends MemoryPort {
    peer: Side | null;
    msgs: ((e: { data: unknown }) => void)[];
    closes: (() => void)[];
    started: boolean;
    queue: unknown[];
  }
  const make = (): Side => {
    const s: Side = {
      closed: false,
      peer: null,
      msgs: [],
      closes: [],
      started: false,
      queue: [],
      postMessage(msg: unknown) {
        if (s.closed || !s.peer || s.peer.closed) return;
        const peer = s.peer;
        // 和真的 port 一样只传得过可以序列化的值（BTL-310 约定：JSON）。
        const data = JSON.parse(JSON.stringify(msg)) as unknown;
        queueMicrotask(() => {
          if (peer.closed) return;
          if (!peer.started) peer.queue.push(data);
          else for (const cb of peer.msgs) cb({ data });
        });
      },
      on(ev: "message" | "close", cb: ((e: { data: unknown }) => void) | (() => void)) {
        if (ev === "message") s.msgs.push(cb as (e: { data: unknown }) => void);
        else s.closes.push(cb as () => void);
        return s;
      },
      start() {
        if (s.started) return;
        s.started = true;
        const q = s.queue;
        s.queue = [];
        for (const data of q) for (const cb of s.msgs) cb({ data });
      },
      close() {
        if (s.closed) return;
        s.closed = true;
        for (const cb of s.closes) cb();
        const peer = s.peer;
        if (peer && !peer.closed) {
          peer.closed = true;
          queueMicrotask(() => peer.closes.forEach((cb) => cb()));
        }
      },
    } as Side;
    return s;
  };
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b];
}
