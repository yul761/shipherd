// 核心进程的守护（BTL-310，跑在主进程里）：fork utilityProcess、发 init、给每个窗口转交一条直连核心的 port，
// 核心崩了按 1、2、5 秒退避重启（1 分钟内最多 5 次，超过就停下交给 onGaveUp），重启后给窗口重新转交 port。
// 核心报 fatal（数据库打不开、备份失败）不重启，交给 onFatal（主进程弹框决定）。
import type { CoreFatal, CoreInit, CoreNotices, CoreRequests, HostNotices } from "../../shared/host-api";
import { isCoreControl } from "../../shared/host-api";
import { CORE_DOWN, CORE_PORT } from "../../shared/ipc";
import type { PortLike } from "../../shared/rpc";
import { RpcEndpoint, typedCaller, typedEmitter, typedListener } from "../../shared/rpc-endpoint";

export const RESTART_BACKOFF_MS = [1000, 2000, 5000] as const;
export const RESTART_WINDOW_MS = 60_000;
export const MAX_RESTARTS = 5;

/** utilityProcess 子进程里用得到的部分。 */
export interface CoreChild {
  readonly pid?: number;
  postMessage(msg: unknown, transfer?: unknown[]): void;
  on(event: "message", cb: (msg: unknown) => void): unknown;
  on(event: "exit", cb: (code: number) => void): unknown;
  kill(): boolean;
}

/** 一条 port 的两端（MessageChannelMain）。 */
export interface PortPair {
  core: unknown;
  renderer: unknown;
}

/** 窗口（webContents）里用得到的部分。 */
export interface RendererTarget {
  readonly id: number;
  isDestroyed(): boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Electron 的 MessagePortMain[]，测试里是假的
  postMessage(channel: string, msg: unknown, transfer: any[]): void;
  send(channel: string, ...args: unknown[]): void;
}

export interface CoreSupervisorDeps {
  fork: () => CoreChild;
  channel: () => PortPair;
  init: (generation: number, skipBackupOnce: boolean) => CoreInit;
  /** 主进程这一侧的 RPC（host-service 装在它上面）。每次 fork 都用这一个，重新 attach。 */
  ep: RpcEndpoint;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  log?: (m: string, e?: unknown) => void;
  onFatal?: (f: CoreFatal) => void;
  onGaveUp?: () => void;
  /** 核心崩了（还会重启）/ 又起来了：gate 的 restarting 标记跟着写、删。 */
  onDown?: (code: number) => void;
  onReady?: (generation: number) => void;
}

export class CoreSupervisor {
  readonly call: ReturnType<typeof typedCaller<CoreRequests>>;
  readonly notice: ReturnType<typeof typedEmitter<CoreNotices>>;
  readonly onNotice: ReturnType<typeof typedListener<HostNotices>>;
  private child: CoreChild | null = null;
  private generation = 0;
  private stopping = false;
  private fatal = false;
  private gaveUp = false;
  private ready = false;
  private restarts: number[] = [];
  private readonly renderers = new Map<number, RendererTarget>();

  constructor(private readonly d: CoreSupervisorDeps) {
    this.call = typedCaller<CoreRequests>(d.ep);
    this.notice = typedEmitter<CoreNotices>(d.ep);
    this.onNotice = typedListener<HostNotices>(d.ep);
    this.onNotice("ready", () => {
      this.ready = true;
      this.d.onReady?.(this.generation);
    });
  }

  get isReady(): boolean {
    return this.ready;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get generationCount(): number {
    return this.generation;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  start(skipBackupOnce = false): void {
    if (this.stopping) return;
    this.generation++;
    this.ready = false;
    this.fatal = false;
    const child = this.d.fork();
    this.child = child;
    const listeners: ((e: { data: unknown }) => void)[] = [];
    const port: PortLike = {
      postMessage: (m) => child.postMessage(m),
      on: (_e, cb) => listeners.push(cb),
      start: () => undefined,
      close: () => undefined,
    };
    child.on("message", (msg: unknown) => {
      if (this.child !== child) return;
      if (isCoreControl(msg)) {
        if (msg.type === "fatal") {
          this.fatal = true;
          this.d.onFatal?.(msg.fatal);
        }
        return;
      }
      for (const cb of listeners) cb({ data: msg });
    });
    child.on("exit", (code: number) => this.exited(child, code));
    this.d.ep.attach(port);
    child.postMessage({ type: "init", init: this.d.init(this.generation, skipBackupOnce) });
    for (const r of this.renderers.values()) this.sendPort(r);
  }

  private exited(child: CoreChild, code: number): void {
    if (this.child !== child) return;
    this.child = null;
    this.ready = false;
    this.d.ep.detach("core_restarted", "the core process restarted");
    for (const r of this.renderers.values()) if (!r.isDestroyed()) r.send(CORE_DOWN);
    if (this.stopping || this.fatal) return;
    this.d.log?.(`core: the core process exited (code ${code}); restarting`);
    const now = this.now();
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restarts.length >= MAX_RESTARTS) {
      this.gaveUp = true;
      this.d.log?.(`core: ${MAX_RESTARTS} restarts within a minute; giving up`);
      this.d.onGaveUp?.();
      return;
    }
    const delay = RESTART_BACKOFF_MS[Math.min(this.restarts.length, RESTART_BACKOFF_MS.length - 1)];
    this.restarts.push(now);
    this.d.onDown?.(code);
    (this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
      if (!this.stopping && !this.child) this.start();
    }, delay);
  }

  /** 用户选了「不备份继续」之类：重新起一次（不算崩溃重启）。 */
  restart(skipBackupOnce: boolean): void {
    const old = this.child;
    this.child = null;
    try {
      old?.kill();
    } catch {
      /* 已经退了 */
    }
    this.d.ep.detach("core_restarted", "the core process restarted");
    this.start(skipBackupOnce);
  }

  /** 给一个窗口一条直连核心的 port；核心重启后自动再给。 */
  connectRenderer(r: RendererTarget): void {
    this.renderers.set(r.id, r);
    this.sendPort(r);
  }

  forgetRenderer(id: number): void {
    this.renderers.delete(id);
  }

  private sendPort(r: RendererTarget): void {
    if (r.isDestroyed()) {
      this.renderers.delete(r.id);
      return;
    }
    if (!this.child || this.gaveUp) return;
    const { core, renderer } = this.d.channel();
    this.child.postMessage({ type: "renderer-port", id: r.id }, [core]);
    r.postMessage(CORE_PORT, null, [renderer]);
  }

  /** 退出：请核心收尾（停定时器、关数据库），最多等 timeoutMs，再结束子进程。 */
  async stop(timeoutMs: number): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    try {
      if (this.d.ep.connected) await this.call("core.shutdown", null, { timeoutMs });
    } catch (e) {
      this.d.log?.("core: shutdown did not finish in time", e);
    }
    try {
      child.kill();
    } catch {
      /* 已经退了 */
    }
  }
}
