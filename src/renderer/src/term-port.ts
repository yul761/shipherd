// 渲染进程直连终端宿主的那条 MessagePort（BTL-300）：终端输出直接从宿主来，按键直接写给宿主，都不经过主进程的 JS 线程。
// 主进程只在一开始（和宿主重启以后）把 port 交过来：preload 收到 term:port 后用 window.postMessage 转给页面。
// port 还没到时：attach 等着；按键排着（到了按顺序发），不丢。换了新 port（宿主重启、页面重新加载）：之前挂着的终端由各自重新挂。
import { IPC } from "../../shared/ipc";
import { Endpoint } from "../../shared/term-endpoint";
import { TERM_PORT_WINDOW_MESSAGE, type TermAttached, type TermMark } from "../../shared/term-port";
import { TERM_PROBE_GLOBAL, type TermProbe } from "../../shared/test-hooks-flag";

type DataCb = (data: string) => void;
type ExitCb = (code: number) => void;

/** port 到之前最多排这么多条按键（宿主一直起不来时不无限堆）。 */
const MAX_QUEUED = 2000;

export class TermPortClient {
  private ep: Endpoint | null = null;
  private port: MessagePort | null = null;
  private waiters: (() => void)[] = [];
  private queued: { name: string; payload: unknown }[] = [];
  private readonly dataCbs = new Map<string, Set<DataCb>>();
  private readonly exitCbs = new Map<string, Set<ExitCb>>();
  private readonly reconnectCbs = new Set<() => void>();
  private generation = 0;

  /** probe：只在 e2e 测试钩子开着时传（termPort()），每块终端输出写进 xterm 之前先交给它（打字压测量字节到页面的时刻）。 */
  constructor(private readonly probe?: TermProbe) {}

  /** 换上一条新 port。之前那条作废（等着的 attach 失败）。 */
  setPort(port: MessagePort): void {
    const hadPort = this.ep !== null;
    this.ep?.close();
    try {
      this.port?.close();
    } catch {
      /* 已经关了 */
    }
    this.generation++;
    const ep = new Endpoint((m) => port.postMessage(m), {
      event: (name, payload) => this.event(name, payload),
    });
    port.onmessage = (e) => ep.receive(e.data);
    port.start();
    this.ep = ep;
    this.port = port;
    const q = this.queued;
    this.queued = [];
    for (const m of q) ep.emit(m.name, m.payload);
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
    if (hadPort) for (const cb of [...this.reconnectCbs]) cb();
  }

  get connected(): boolean {
    return this.ep !== null;
  }

  private event(name: string, payload: unknown): void {
    const p = payload as { id: string; data?: string; code?: number };
    if (name === "data") {
      this.probe?.(p.id, p.data ?? "");
      for (const cb of this.dataCbs.get(p.id) ?? []) cb(p.data ?? "");
    }
    else if (name === "exit") for (const cb of this.exitCbs.get(p.id) ?? []) cb(p.code ?? 0);
  }

  private emit(name: string, payload: unknown): void {
    if (this.ep) {
      this.ep.emit(name, payload);
      return;
    }
    if (this.queued.length < MAX_QUEUED) this.queued.push({ name, payload });
  }

  /** 挂上终端：mark 为 null 取整份快照，否则补 mark 之后的。回包之前到的 data 已经包含在回包里。 */
  async attach(id: string, mark: TermMark | null): Promise<TermAttached> {
    if (!this.ep) await new Promise<void>((r) => this.waiters.push(r));
    return this.ep!.call<TermAttached>("attach", { id, mark });
  }

  write(id: string, data: string): void {
    this.emit("write", { id, data });
  }

  resize(id: string, cols: number, rows: number): void {
    // 尺寸只要最后一次：排着的旧尺寸不用留。
    if (!this.ep) this.queued = this.queued.filter((m) => !(m.name === "resize" && (m.payload as { id: string }).id === id));
    this.emit("resize", { id, cols, rows });
  }

  detach(id: string): void {
    if (this.ep) this.ep.emit("detach", { id });
  }

  /** 这些字符已经写进 xterm（流控）。 */
  ack(id: string, chars: number): void {
    if (this.ep && chars > 0) this.ep.emit("ack", { id, chars });
  }

  onData(id: string, cb: DataCb): () => void {
    return this.add(this.dataCbs, id, cb);
  }

  onExit(id: string, cb: ExitCb): () => void {
    return this.add(this.exitCbs, id, cb);
  }

  /** 换了新 port（宿主重启了、页面之外的原因重连）：挂着的终端要重新挂。 */
  onReconnect(cb: () => void): () => void {
    this.reconnectCbs.add(cb);
    return () => this.reconnectCbs.delete(cb);
  }

  private add<T>(m: Map<string, Set<T>>, id: string, cb: T): () => void {
    let s = m.get(id);
    if (!s) m.set(id, (s = new Set()));
    s.add(cb);
    return () => {
      s.delete(cb);
      if (s.size === 0 && m.get(id) === s) m.delete(id);
    };
  }
}

let client: TermPortClient | null = null;

/** e2e 往 window 上装的探针（没装就什么都不做）。只在测试钩子开着时才会被调到。 */
const windowProbe: TermProbe = (id, data) => (window as unknown as Record<string, TermProbe | undefined>)[TERM_PROBE_GLOBAL]?.(id, data);

/** 页面里唯一的那个；第一次用到时开始听 port、向主进程要 port。 */
export function termPort(): TermPortClient {
  if (client) return client;
  const c = (client = new TermPortClient(window.shipherd.testHooks === true ? windowProbe : undefined));
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data !== TERM_PORT_WINDOW_MESSAGE || !e.ports?.[0]) return;
    c.setPort(e.ports[0]);
  });
  window.shipherd.send(IPC.termPortRequest);
  return c;
}
