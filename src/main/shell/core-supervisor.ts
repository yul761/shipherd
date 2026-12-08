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
/** 起来以后每隔这么久 ping 一次核心；这么久都没回音就当它卡死了，结束掉重启（卡几秒的正常忙碌远小于它）。 */
export const HEARTBEAT_MS = 10_000;
export const HANG_MS = 30_000;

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
  /** 核心崩了（还会重启）/ 又起来了（generation 从 1 数）。 */
  onDown?: (code: number) => void;
  onReady?: (generation: number) => void;
  /**
   * 每起一个核心子进程调一次（拿到往它发消息的函数），返回的清理函数在这个子进程退出时调。
   * index.ts 用它把 BTL-309 的卡住钩子登记成 stallTargets.register("core", …)，再把终端宿主的 port 交给这个核心。
   * 在 init 之后调：核心先收 init 再收别的控制消息。
   */
  onSpawn?: (post: (m: unknown, transfer?: unknown[]) => void) => (() => void) | void;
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
  /** 机器睡下了、还没醒（主进程的 powerMonitor 转过来）。睡眠期间 ping 没回音不算卡死。 */
  private asleep = false;
  /** 每次睡下、醒来都加一：ping 等待期间变过，说明这次等待被睡眠打断了。 */
  private powerEpoch = 0;
  private readonly renderers = new Map<number, RendererTarget>();

  constructor(private readonly d: CoreSupervisorDeps) {
    this.call = typedCaller<CoreRequests>(d.ep);
    this.notice = typedEmitter<CoreNotices>(d.ep);
    this.onNotice = typedListener<HostNotices>(d.ep);
    this.onNotice("ready", () => {
      this.ready = true;
      this.d.onReady?.(this.generation);
      if (this.child) this.heartbeat(this.child);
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
    let offSpawn: (() => void) | void = undefined;
    child.on("exit", (code: number) => {
      offSpawn?.();
      this.exited(child, code);
    });
    // 先 init 再 attach：attach 会把核心不在时排着的请求一起发出去，核心要先装好处理函数（同一条通道，按顺序到）。
    child.postMessage({ type: "init", init: this.d.init(this.generation, skipBackupOnce) });
    offSpawn = this.d.onSpawn?.((m, transfer) => child.postMessage(m, transfer));
    this.d.ep.attach(port);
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

  /**
   * 机器睡下、醒来（主进程 powerMonitor 的 suspend / resume）。睡眠期间计时器的时钟可能照样走（Windows），
   * 醒来时 ping 的超时可能比 resume 事件先到：所以既记「睡着没醒」，也记「睡过」，两样都不把超时当卡死。
   */
  power(event: "suspend" | "resume"): void {
    this.powerEpoch++;
    this.asleep = event === "suspend";
  }

  /**
   * 卡死检测：ping 在 HANG_MS 内没回音就结束这个子进程（exit 走正常的崩溃重启）。
   * 这次等待期间机器睡过（或者还睡着）的不算：重新 ping 一次，从醒来以后重新算 HANG_MS。
   */
  private heartbeat(child: CoreChild): void {
    const timer = this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    const beat = (): void => {
      if (this.child !== child || this.stopping) return;
      const epoch = this.powerEpoch;
      this.call("core.ping", null, { timeoutMs: HANG_MS }).then(
        () => {
          // 回了就说明醒着：resume 事件万一丢了，也不让卡死检测一直停着。
          this.asleep = false;
          timer(beat, HEARTBEAT_MS);
        },
        (e: unknown) => {
          if (this.child !== child || this.stopping) return;
          if ((e as { code?: unknown }).code !== "timeout") return;
          if (this.asleep || this.powerEpoch !== epoch) {
            this.d.log?.("core: a ping went unanswered across a sleep; pinging again after wake");
            timer(beat, HEARTBEAT_MS);
            return;
          }
          this.d.log?.(`core: no answer to a ping in ${HANG_MS / 1000} s; restarting the core process`);
          try {
            child.kill();
          } catch {
            /* 已经退了 */
          }
        },
      );
    };
    timer(beat, HEARTBEAT_MS);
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
