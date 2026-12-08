// 管终端宿主进程（BTL-300）：起 utilityProcess、交 port、崩了重启。
// - 后端那条：backendPort() 每次拿一条新的 MessageChannelMain，一头交给宿主，一头返回给调用方（现在是主进程的 PtyHostClient，
//   BTL-310 之后由核心进程拿去）。宿主同一时刻只认最后接上的那条。
// - 渲染进程那条：attachRenderer(webContents) 拿一条新的，一头交给宿主（替换之前的），一头 webContents.postMessage 给渲染进程。
//   渲染进程（重新）加载时自己发 term:port-request 来要；宿主重启以后这里主动再发一条。
// - 宿主退出（崩了、被杀了）：onLost 回调（PtyHostClient.hostLost），按退避重启，起来以后 onRestart 回调（接后端、恢复终端）。
//   一分钟内崩太多次就不再自动重启，等用户点「重新启动」（restartNow({ user: true })）。
// - 卡死（不再回 ping）：连着 HEALTH_MISSES 次没回就 kill，走上面崩了重启的路（挂着的请求跟着失败，不会一直等）。
// - 退出 Shipherd（stop）：先发 quit 让宿主自己结束 pty 再走，STOP_GRACE_MS 之后还在就直接 kill。
import { MessageChannelMain, utilityProcess, type UtilityProcess, type WebContents } from "electron";
import { stallMessage, type StallTargets } from "../diag/test-stall";
import { acceptLoopReport } from "../diag/loop-report";
import { perfTick } from "../diag/perf-stats";
import { TERM_PORT_CHANNEL } from "../../shared/term-port";

/** 重启的退避（毫秒）：第一次马上，之后越来越慢。 */
export const RESTART_DELAYS = [0, 500, 2000, 5000];
/** 这么久之内崩了超过 MAX_QUICK_CRASHES 次就不再自动重启，提示用户（设计 §8.3）。 */
export const CRASH_WINDOW_MS = 60_000;
export const MAX_QUICK_CRASHES = 3;
/** stop 时等宿主自己收尾的时间，过了就 kill。 */
export const STOP_GRACE_MS = 2000;
/** 多久 ping 一次宿主；连着 HEALTH_MISSES 次没按时回（上一次还没回、或者失败）就当它卡死了。 */
export const HEALTH_EVERY_MS = 5000;
export const HEALTH_MISSES = 3;

export interface SupervisorDeps {
  /** 宿主入口打包后的文件（entry-path.ts）。 */
  entry: string;
  log: (msg: string, err?: unknown) => void;
  onLost: (info: { code: number; reason: string }) => void;
  onRestart: () => void;
  /** 一分钟里崩太多次、不再自动重启了：提示用户。 */
  onGaveUp?: () => void;
  /**
   * 问宿主还活着没有；不给就不查。主进程传 supervisor.ping（经 parentPort 直接问，BTL-310）：
   * 不经过后端（核心进程），核心卡住、重启时不会把好好的宿主当卡死杀掉。
   */
  ping?: () => Promise<unknown>;
  /** 测试用：换掉 utilityProcess.fork / MessageChannelMain。 */
  fork?: typeof utilityProcess.fork;
  channel?: () => { port1: Electron.MessagePortMain; port2: Electron.MessagePortMain };
  now?: () => number;
  /** 测试钩子开着时（BTL-309，testHooksEnabled）传 stallTargets：在跑的宿主登记成 term-host，打字压测能让它卡住。 */
  stallTargets?: StallTargets;
  /** 宿主报上来的事件循环窗口（BTL-309 的 startLoopReporter）；不给用 loop-report.ts 的 acceptLoopReport。 */
  acceptLoopReport?: (m: unknown) => boolean;
}

export class TermHostSupervisor {
  private child: UtilityProcess | null = null;
  private stopping = false;
  private crashes: number[] = [];
  /** 崩太多次，不再自动重启了（用户的 restartNow 才会再起）。 */
  private gaveUpFlag = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private pingOut = false;
  private misses = 0;
  private readonly renderers = new Set<WebContents>();
  /** 发出去还没回的 parentPort ping（id → 回调）；宿主退出时一起失败。 */
  private readonly pongs = new Map<number, { child: UtilityProcess; resolve: () => void; reject: (e: Error) => void }>();
  private nextPing = 1;
  private offStall: (() => void) | null = null;
  private readonly now: () => number;

  constructor(private readonly d: SupervisorDeps) {
    this.now = d.now ?? Date.now;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get running(): boolean {
    return this.child !== null;
  }

  /** 崩太多次，自动的重启都停了，等用户。 */
  get gaveUp(): boolean {
    return this.gaveUpFlag;
  }

  /** 起宿主。fork 本身失败时抛错（第一次在启动时调，抛给调用方；重启时按崩了一次算）。 */
  start(): void {
    if (this.child || this.stopping) return;
    const fork = this.d.fork ?? utilityProcess.fork.bind(utilityProcess);
    const child = fork(this.d.entry, [], { serviceName: "Shipherd Terminal Host", stdio: "pipe" });
    this.child = child;
    child.stdout?.on("data", (b: Buffer) => this.d.log(`[term host] ${b.toString().trimEnd()}`));
    child.stderr?.on("data", (b: Buffer) => this.d.log(`[term host] ${b.toString().trimEnd()}`));
    child.on("exit", (code) => this.exited(child, code));
    const accept = this.d.acceptLoopReport ?? acceptLoopReport;
    child.on("message", (m: unknown) => {
      const pong = m as { kind?: unknown; id?: unknown } | null;
      if (pong && typeof pong === "object" && pong.kind === "pong" && typeof pong.id === "number") {
        const w = this.pongs.get(pong.id);
        if (w && w.child === child) {
          this.pongs.delete(pong.id);
          w.resolve();
        }
        return;
      }
      void accept(m);
    });
    this.offStall?.();
    this.offStall = this.d.stallTargets?.register("term-host", (ms) => child.postMessage(stallMessage(ms))) ?? null;
    this.watch();
  }

  /**
   * 经 parentPort 直接问宿主还活着没有（宿主的 JS 线程回 pong）。宿主没在跑、在回之前退出了都算失败；
   * 不设超时：checkHealth 下一轮看到上一次还没回就记一次没回。
   */
  ping(): Promise<void> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("the terminal host is not running"));
    const id = this.nextPing++;
    return new Promise<void>((resolve, reject) => {
      this.pongs.set(id, { child, resolve, reject });
      try {
        child.postMessage({ kind: "ping", id });
      } catch (e) {
        this.pongs.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private failPings(child: UtilityProcess): void {
    for (const [id, w] of this.pongs) {
      if (w.child !== child) continue;
      this.pongs.delete(id);
      w.reject(new Error("the terminal host exited"));
    }
  }

  /** 定时 ping；宿主没在跑时不算。 */
  private watch(): void {
    if (!this.d.ping || this.healthTimer) return;
    this.misses = 0;
    this.healthTimer = setInterval(() => perfTick("termHost.health", () => this.checkHealth()), HEALTH_EVERY_MS);
  }

  private checkHealth(): void {
    const child = this.child;
    if (!child || this.stopping) return;
    if (this.pingOut) {
      this.missed(child, "did not answer a ping");
      return;
    }
    this.pingOut = true;
    void this.d.ping!().then(
      () => {
        if (this.child === child) this.misses = 0;
      },
      () => {
        if (this.child === child) this.missed(child, "failed a ping");
      },
    ).finally(() => {
      this.pingOut = false;
    });
  }

  private missed(child: UtilityProcess, what: string): void {
    if (++this.misses < HEALTH_MISSES) return;
    this.misses = 0;
    this.d.log(`the terminal host ${what} ${HEALTH_MISSES} times in a row; killing it so it restarts`);
    try {
      child.kill();
    } catch (e) {
      this.d.log("killing the stuck terminal host failed", e);
    }
  }

  private exited(child: UtilityProcess, code: number): void {
    this.failPings(child);
    if (this.child !== child) return;
    this.child = null;
    this.offStall?.();
    this.offStall = null;
    this.misses = 0;
    this.pingOut = false;
    if (this.stopping) return;
    const reason = `the terminal host exited (code ${code})`;
    this.d.log(reason);
    try {
      this.d.onLost({ code, reason });
    } catch (e) {
      this.d.log("handling the lost terminal host failed", e);
    }
    this.crashed();
  }

  /** 记一次崩溃，按退避排下一次重启；一分钟里太多次就放弃、告诉用户。 */
  private crashed(): void {
    const now = this.now();
    this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    if (this.crashes.length > MAX_QUICK_CRASHES) {
      this.gaveUpFlag = true;
      this.d.log(`the terminal host crashed ${this.crashes.length} times in a minute; not restarting it until the user asks`);
      try {
        this.d.onGaveUp?.();
      } catch (e) {
        this.d.log("telling the user about the terminal host failed", e);
      }
      return;
    }
    const delay = RESTART_DELAYS[Math.min(this.crashes.length - 1, RESTART_DELAYS.length - 1)];
    this.restartTimer = setTimeout(() => perfTick("termHost.restart", () => this.restart()), delay);
  }

  /**
   * 没在跑时马上起：开终端、页面要 port 时调（自动的），用户点「重新启动」时带 user。
   * 自动的不越过崩溃保护：放弃了就不起，退避中就等那一次（不然后台不停开终端会把崩溃循环一直转下去）；
   * 只在从没起来过（启动时 fork 就失败了）时直接起。用户的：放弃了从头计崩溃次数，退避中的那次提前做。返回现在在不在跑。
   */
  restartNow(o: { user?: boolean } = {}): boolean {
    if (this.stopping) return false;
    if (this.child) return true;
    if (!o.user && (this.gaveUpFlag || this.restartTimer)) return false;
    if (this.gaveUpFlag) {
      this.gaveUpFlag = false;
      this.crashes = [];
    }
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restart();
    return this.child !== null;
  }

  private restart(): void {
    this.restartTimer = null;
    if (this.stopping || this.child) return;
    try {
      this.start();
    } catch (e) {
      this.d.log("starting the terminal host failed", e);
      this.crashed();
      return;
    }
    try {
      this.d.onRestart();
    } catch (e) {
      this.d.log("reconnecting to the restarted terminal host failed", e);
    }
    for (const wc of [...this.renderers]) this.attachRenderer(wc);
  }

  private newChannel(): { port1: Electron.MessagePortMain; port2: Electron.MessagePortMain } {
    return this.d.channel ? this.d.channel() : new MessageChannelMain();
  }

  /** 一条接到宿主的新 port（后端用）：宿主以后只认这条。宿主没在跑时抛错。 */
  backendPort(): Electron.MessagePortMain {
    if (!this.child) throw new Error("the terminal host is not running");
    const { port1, port2 } = this.newChannel();
    this.child.postMessage({ kind: "backend" }, [port1]);
    return port2;
  }

  /** 给这个渲染进程一条直连宿主的 port（替换它之前的）。宿主没在跑时什么都不做（起来以后会补发）。 */
  attachRenderer(wc: WebContents): void {
    if (wc.isDestroyed()) {
      this.renderers.delete(wc);
      return;
    }
    if (!this.renderers.has(wc)) {
      this.renderers.add(wc);
      wc.once("destroyed", () => this.renderers.delete(wc));
    }
    if (!this.child) return;
    const { port1, port2 } = this.newChannel();
    this.child.postMessage({ kind: "renderer", replace: true }, [port1]);
    wc.postMessage(TERM_PORT_CHANNEL, null, [port2]);
  }

  /** 退出 Shipherd：让宿主结束它的 pty 再走，不再重启。STOP_GRACE_MS 之后还没走就 kill。 */
  stop(): void {
    this.stopping = true;
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = null;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const c = this.child;
    this.child = null;
    if (!c) return;
    this.failPings(c);
    const kill = () => {
      try {
        c.kill();
      } catch {
        /* 已经没了 */
      }
    };
    try {
      c.postMessage({ kind: "quit" });
    } catch {
      kill();
      return;
    }
    let gone = false;
    c.on("exit", () => {
      gone = true;
    });
    setTimeout(() => perfTick("termHost.stopKill", () => !gone && kill()), STOP_GRACE_MS).unref?.();
  }
}
