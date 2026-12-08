// 终端宿主的全部逻辑（BTL-300），不依赖 Electron：entry.ts 把它接到 utilityProcess 的 parentPort 和 MessagePort 上，测试里接内存 port。
// - 所有 pty 和它们的回放缓冲、屏幕、草稿、deliver / prefill、/clear 后补的 ESC[3J（BTL-306）都在这里的 PtyManager 里。
// - 渲染进程一条 port：输出按终端攒批（TERM_BATCH_MS / TERM_BATCH_MAX_CHARS）直接发过去，只发挂着的终端；按键直接写进 pty。
//   流控：渲染进程写进 xterm 后 ack，一个终端没 ack 的超过 TERM_FLOW_HIGH 就暂停读 pty，降到 TERM_FLOW_LOW 再读。
// - 后端（主进程，BTL-310 之后是核心进程）一条 port：收控制命令和请求；宿主每 STATE_PUSH_MS 把变了的终端状态推过去，
//   用户按键只发低频的通知。原始字节不往后端送。
import { Endpoint } from "../../shared/term-endpoint";
import type { PortLike } from "../../shared/rpc";
import {
  TERM_BATCH_MAX_CHARS,
  TERM_BATCH_MS,
  TERM_FLOW_HIGH,
  TERM_FLOW_LOW,
  TERM_FLOW_MAX_PAUSE_MS,
  type TermAttached,
  type TermMark,
} from "../../shared/term-port";
import { OutputBatcher, type BatchClock } from "../sessions/output-batcher";
import { attachSince, attachSnapshot } from "../sessions/pty-attach";
import { isUserInput, PtyManager, type PtyFactory } from "../sessions/pty-manager";
import { PtySubscriptions } from "../sessions/pty-subscriptions";
import { INPUT_NOTIFY_MS, isDialogKey, RECHECK_TIMEOUT_MS, STATE_PUSH_MS, type HostCommands, type OpenParams, type TermState, type WireDeliverOptions } from "./protocol";
import { perfTick } from "../diag/perf-stats";

/** 没有新东西时也每隔这么久把所有终端重算一遍（草稿校正要等用户停手几秒，屏幕上的输入框才算数）。 */
const FULL_RECOMPUTE_MS = 1000;

export interface HostCoreDeps {
  /** 起 pty 的工厂；bundledConpty 是这一次 open 带来的设置。 */
  factory: (bundledConpty: boolean) => PtyFactory;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
  clock?: BatchClock;
  /** 推状态的定时器；测试里不给，手动调 tick()。 */
  interval?: (fn: () => void, ms: number) => { stop(): void };
}

interface RendererConn {
  port: PortLike;
  ep: Endpoint;
  subs: PtySubscriptions;
  batcher: OutputBatcher;
  /** 每个终端发出去、还没 ack 的字符数。 */
  unacked: Map<string, number>;
  closed: boolean;
}

function errText(e: unknown): string | undefined {
  if (e === undefined) return undefined;
  return e instanceof Error ? (e.stack ?? e.message) : String(e);
}

/** p 在 ms 之内没结果就用 fallback 的值（p 之后的结果丢掉）。 */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const h = setTimeout(() => perfTick("termHost.recheckTimeout", () => resolve(fallback())), ms);
    p.then(
      (v) => {
        clearTimeout(h);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(h);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export class TermHostCore {
  readonly mgr: PtyManager;
  private backend: { port: PortLike; ep: Endpoint } | null = null;
  private readonly renderers = new Set<RendererConn>();
  private readonly dirty = new Set<string>();
  private readonly lastSent = new Map<string, string>();
  private readonly lastInputNotify = new Map<string, number>();
  /** 正在暂停读的终端和开始暂停的时间。 */
  private readonly paused = new Map<string, number>();
  private lastFull = 0;
  private bundledForOpen = false;
  private readonly now: () => number;
  private readonly log: (msg: string, err?: unknown) => void;
  private readonly stopTimer: (() => void) | null;

  constructor(private readonly d: HostCoreDeps) {
    this.now = d.now ?? Date.now;
    this.log = (msg, err) => {
      d.log?.(msg, err);
      this.backend?.ep.emit("log", { msg, ...(err !== undefined && { err: errText(err) }) });
    };
    const factory: PtyFactory = (file, args, opts) => d.factory(this.bundledForOpen)(file, args, opts);
    this.mgr = new PtyManager(
      factory,
      {
        data: (id, data) => this.onData(id, data),
        exit: (id, code) => this.onExit(id, code),
        opened: (id) => {
          this.dirty.add(id);
          this.backend?.ep.emit("opened", { id, pid: this.mgr.pid(id) ?? 0, openedAt: this.mgr.openedAt(id) });
        },
      },
      this.now,
      (m, e) => this.log(m, e),
    );
    this.stopTimer = d.interval ? (() => { const h = d.interval!(() => this.tick(), STATE_PUSH_MS); return () => h.stop(); })() : null;
  }

  // ---------- 后端 ----------

  /** 接上后端（主进程或核心进程）。之前接着的那个作废：同一时刻只有一个后端。接上时把所有终端的状态整份推一次。 */
  connectBackend(port: PortLike): void {
    if (this.backend) {
      this.backend.ep.close();
      try {
        this.backend.port.close();
      } catch {
        /* 已经关了 */
      }
    }
    const ep: Endpoint = new Endpoint((m) => port.postMessage(m), {
      request: (method, params) => this.backendRequest(ep, method, params),
      event: (name, payload) => this.backendCommand(name as keyof HostCommands, payload),
    });
    const conn = { port, ep };
    this.backend = conn;
    port.on("message", (e) => ep.receive(e.data));
    onPortClose(port, () => {
      ep.close();
      if (this.backend === conn) this.backend = null;
    });
    port.start();
    this.lastSent.clear();
    this.pushState(true, undefined, true);
  }

  private backendRequest(ep: Endpoint, method: string, params: unknown): unknown {
    const p = params as Record<string, unknown>;
    switch (method) {
      case "deliver": {
        const { id, text, opts, deliverId } = p as { id: string; text: string; opts: WireDeliverOptions; deliverId: number };
        const { hasRecheck, ...rest } = opts ?? {};
        // 复查之前先把这个终端最新的状态推过去（同一条 port 按顺序到）：后端的守卫看的是镜像，不能拿 250ms 前的屏幕和按键时间判断。
        const recheck = hasRecheck
          ? () => {
              this.pushState(false, id);
              return withTimeout(ep.call<boolean>("recheck", { deliverId }), RECHECK_TIMEOUT_MS, () => {
                this.log(`term host: the backend did not answer the delivery recheck for ${id} within ${RECHECK_TIMEOUT_MS}ms; not pasting`);
                return false;
              });
            }
          : undefined;
        return this.mgr.deliver(id, text, { ...rest, ...(recheck && { recheck }) });
      }
      case "prefill": {
        const { id, text, idleMs, timeoutMs } = p as { id: string; text: string; idleMs?: number; timeoutMs?: number };
        return this.mgr.prefill(id, text, idleMs, timeoutMs).then((ok) => {
          this.dirty.add(id);
          return ok;
        });
      }
      case "snapshot":
        return this.mgr.snapshot(String(p.id));
      case "settle": {
        const id = String(p.id);
        return this.mgr.screenSettled(id).then(() => {
          this.dirty.add(id);
          this.pushState(false, id);
          return null;
        });
      }
      case "ping":
        return { pid: process.pid, terms: this.mgr.openIds().length };
      default:
        throw new Error(`unknown method ${method}`);
    }
  }

  private backendCommand<K extends keyof HostCommands>(name: K, payload: unknown): void {
    const p = payload as HostCommands[K] & Record<string, unknown>;
    switch (name) {
      case "open":
        this.open(p as unknown as OpenParams);
        return;
      case "write":
        this.mgr.write(String(p.id), String(p.data));
        this.dirty.add(String(p.id));
        return;
      case "interrupt":
        this.mgr.interrupt(String(p.id));
        return;
      case "resize":
        this.resize(String(p.id), Number(p.cols), Number(p.rows));
        return;
      case "kill":
        this.mgr.kill(String(p.id));
        return;
      case "killAll":
        this.mgr.killAll();
        return;
      case "markStarted":
        this.mgr.markStarted(String(p.id));
        this.dirty.add(String(p.id));
        return;
      case "markSubmitted":
        this.mgr.markSubmitted(String(p.id));
        this.dirty.add(String(p.id));
        return;
      case "clearScrollback":
        this.mgr.clearScrollback(String(p.id), Number(p.at));
        return;
      default:
        this.log(`term host: unknown command ${String(name)}`);
    }
  }

  private open(p: OpenParams): void {
    this.bundledForOpen = p.bundledConpty === true;
    try {
      this.mgr.open(p.id, { file: p.file, args: p.args }, { cwd: p.cwd, env: p.env, cols: p.cols, rows: p.rows });
    } catch (e) {
      this.log(`term host: opening terminal ${p.id} failed`, e);
      this.backend?.ep.emit("openFailed", { id: p.id, message: e instanceof Error ? e.message : String(e) });
    } finally {
      this.bundledForOpen = false;
    }
  }

  private resize(id: string, cols: number, rows: number): void {
    this.mgr.resize(id, cols, rows);
    this.dirty.add(id);
  }

  // ---------- 渲染进程 ----------

  /** 接上渲染进程的一条 port。replace：之前接着的都作废（渲染进程重新加载了、要了新的 port）。 */
  addRenderer(port: PortLike, o: { replace?: boolean } = {}): void {
    if (o.replace) for (const c of [...this.renderers]) this.dropRenderer(c, true);
    const conn: RendererConn = {
      port,
      ep: null as unknown as Endpoint,
      subs: new PtySubscriptions(),
      batcher: null as unknown as OutputBatcher,
      unacked: new Map(),
      closed: false,
    };
    conn.ep = new Endpoint((m) => port.postMessage(m), {
      request: (method, params) => this.rendererRequest(conn, method, params),
      event: (name, payload) => this.rendererEvent(conn, name, payload),
    });
    conn.batcher = new OutputBatcher(
      (id, data) => {
        if (conn.closed) return;
        conn.unacked.set(id, (conn.unacked.get(id) ?? 0) + data.length);
        conn.ep.emit("data", { id, data });
        this.checkFlow(id);
      },
      { windowMs: TERM_BATCH_MS, maxChars: TERM_BATCH_MAX_CHARS },
      this.d.clock,
    );
    this.renderers.add(conn);
    port.on("message", (e) => conn.ep.receive(e.data));
    onPortClose(port, () => this.dropRenderer(conn, false));
    port.start();
  }

  private dropRenderer(conn: RendererConn, closePort: boolean): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.ep.close();
    this.renderers.delete(conn);
    if (closePort) {
      try {
        conn.port.close();
      } catch {
        /* 已经关了 */
      }
    }
    for (const id of conn.unacked.keys()) this.checkFlow(id);
  }

  private rendererRequest(conn: RendererConn, method: string, params: unknown): TermAttached {
    if (method !== "attach") throw new Error(`unknown method ${method}`);
    const { id, mark } = params as { id: string; mark: TermMark | null };
    // 挂上之前先把攒着的发出去：渲染进程丢掉回包之前到的数据（已经在回包里），攒着的排到回包后面就会重复。
    const deps = { pty: this.mgr, ptySubs: conn.subs, ptyOutput: conn.batcher };
    return mark ? attachSince(deps, id, mark) : { reset: false, ...attachSnapshot(deps, id) };
  }

  private rendererEvent(conn: RendererConn, name: string, payload: unknown): void {
    const p = payload as Record<string, unknown>;
    const id = String(p.id);
    switch (name) {
      case "write": {
        const data = String(p.data);
        this.mgr.write(id, data);
        this.dirty.add(id);
        this.notifyInput(id, data);
        return;
      }
      case "resize":
        this.resize(id, Number(p.cols), Number(p.rows));
        return;
      case "detach":
        conn.subs.detach(id);
        if (!conn.subs.has(id)) {
          conn.unacked.delete(id);
          this.checkFlow(id);
        }
        return;
      case "ack": {
        const left = (conn.unacked.get(id) ?? 0) - Number(p.chars);
        if (left > 0) conn.unacked.set(id, left);
        else conn.unacked.delete(id);
        this.checkFlow(id);
        return;
      }
      default:
        return;
    }
  }

  /** 用户在终端里按了键：后端要恢复这个终端的优先级、记度量（对话框键）。不是每个键都发。 */
  private notifyInput(id: string, data: string): void {
    if (!isUserInput(data)) return;
    const now = this.now();
    const dialog = isDialogKey(data);
    const last = this.lastInputNotify.get(id) ?? 0;
    if (!dialog && now - last < INPUT_NOTIFY_MS) return;
    this.lastInputNotify.set(id, now);
    this.backend?.ep.emit("input", { id, at: now, ...(dialog && { key: data }) });
  }

  // ---------- pty 的输出和退出 ----------

  private onData(id: string, data: string): void {
    this.dirty.add(id);
    for (const c of this.renderers) if (c.subs.has(id)) c.batcher.push(id, data);
  }

  private onExit(id: string, code: number): void {
    // 攒着的输出先发：退出提示排在最后一段输出后面。
    for (const c of this.renderers) {
      c.batcher.forget(id);
      c.unacked.delete(id);
      c.ep.emit("exit", { id, code });
    }
    this.paused.delete(id);
    this.dirty.delete(id);
    this.lastSent.delete(id);
    this.lastInputNotify.delete(id);
    this.backend?.ep.emit("exit", { id, code });
  }

  private checkFlow(id: string): void {
    let most = 0;
    for (const c of this.renderers) most = Math.max(most, c.unacked.get(id) ?? 0);
    const paused = this.paused.has(id);
    if (!paused && most > TERM_FLOW_HIGH && this.mgr.isOpen(id)) {
      this.paused.set(id, this.now());
      this.mgr.pause(id);
    } else if (paused && most < TERM_FLOW_LOW) {
      this.paused.delete(id);
      this.mgr.resume(id);
    }
  }

  /** 暂停太久的（渲染进程一直不 ack）照样接着读，没 ack 的当作丢了。 */
  private releaseStuckPauses(now: number): void {
    for (const [id, at] of [...this.paused]) {
      if (now - at < TERM_FLOW_MAX_PAUSE_MS) continue;
      this.log(`term host: terminal ${id} waited ${Math.round((now - at) / 1000)}s for the window to catch up; reading its output again`);
      for (const c of this.renderers) c.unacked.delete(id);
      this.paused.delete(id);
      this.mgr.resume(id);
    }
  }

  /** 是否在暂停读（测试和诊断用）。 */
  isPaused(id: string): boolean {
    return this.paused.has(id);
  }

  // ---------- 状态 ----------

  private stateOf(id: string): TermState {
    const lines = this.mgr.screenLines(id, { dropDim: true });
    return {
      id,
      pid: this.mgr.pid(id) ?? 0,
      openedAt: this.mgr.openedAt(id),
      started: this.mgr.started(id),
      lastOutputAt: this.mgr.lastOutputAt(id),
      lastUserInputAt: this.mgr.lastUserInputAt(id),
      hasDraft: this.mgr.hasDraft(id),
      permission: this.mgr.permissionShowing(id),
      dialog: this.mgr.startupDialogShowing(id),
      boxEmpty: this.mgr.inputBoxEmpty(id, lines),
      lines,
    };
  }

  /**
   * 把变了的终端状态推给后端。full：所有开着的终端都重算（定时的一秒一次、接上后端时）；only：只算这一个。
   * 内容和上次发的一样就不发。
   */
  pushState(full = false, only?: string, adopt = false): void {
    if (!this.backend) return;
    const ids = only !== undefined ? [only] : full ? this.mgr.openIds() : [...this.dirty];
    const terms: TermState[] = [];
    for (const id of ids) {
      this.dirty.delete(id);
      if (!this.mgr.isOpen(id)) continue;
      let st: TermState;
      try {
        st = this.stateOf(id);
      } catch (e) {
        this.log(`term host: reading the state of ${id} failed`, e);
        continue;
      }
      const key = JSON.stringify(st);
      if (this.lastSent.get(id) === key) continue;
      this.lastSent.set(id, key);
      terms.push(st);
    }
    if (terms.length > 0 || adopt) this.backend.ep.emit("state", { terms, ...(adopt && { adopt }) });
  }

  /** 定时调：推状态，放开暂停太久的终端。 */
  tick(): void {
    const now = this.now();
    const full = now - this.lastFull >= FULL_RECOMPUTE_MS;
    if (full) this.lastFull = now;
    this.pushState(full);
    if (this.paused.size > 0) this.releaseStuckPauses(now);
  }

  dispose(): void {
    this.stopTimer?.();
    this.mgr.killAll();
    this.backend?.ep.close();
    for (const c of [...this.renderers]) this.dropRenderer(c, true);
  }
}

/** PortLike 只约定了 message 事件（shared/rpc.ts）；MessagePortMain 和测试用的内存 port 还有 close，有就接上。 */
function onPortClose(port: PortLike, cb: () => void): void {
  const p = port as unknown as { on?(ev: "close", cb: () => void): unknown };
  p.on?.("close", cb);
}
