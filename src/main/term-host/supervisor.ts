// 管终端宿主进程（BTL-300）：起 utilityProcess、交 port、崩了重启。
// - 后端那条：backendPort() 每次拿一条新的 MessageChannelMain，一头交给宿主，一头返回给调用方（现在是主进程的 PtyHostClient，
//   BTL-310 之后由核心进程拿去）。宿主同一时刻只认最后接上的那条。
// - 渲染进程那条：attachRenderer(webContents) 拿一条新的，一头交给宿主（替换之前的），一头 webContents.postMessage 给渲染进程。
//   渲染进程（重新）加载时自己发 term:port-request 来要；宿主重启以后这里主动再发一条。
// - 宿主退出（崩了、被杀了）：onLost 回调（PtyHostClient.hostLost），按退避重启，起来以后 onRestart 回调（接后端、恢复终端）。
//   一分钟内崩太多次就不再自动重启，等下一次 open 时再试（restartNow）。
// - 退出 Shipherd（stop）：先发 quit 让宿主自己结束 pty 再走，STOP_GRACE_MS 之后还在就直接 kill。
import { MessageChannelMain, utilityProcess, type UtilityProcess, type WebContents } from "electron";
import { perfTick } from "../diag/perf-stats";
import { TERM_PORT_CHANNEL } from "../../shared/term-port";

/** 重启的退避（毫秒）：第一次马上，之后越来越慢。 */
export const RESTART_DELAYS = [0, 500, 2000, 5000];
/** 这么久之内崩了超过 MAX_QUICK_CRASHES 次就不再自动重启，提示用户（设计 §8.3）。 */
export const CRASH_WINDOW_MS = 60_000;
export const MAX_QUICK_CRASHES = 3;
/** stop 时等宿主自己收尾的时间，过了就 kill。 */
export const STOP_GRACE_MS = 2000;

export interface SupervisorDeps {
  /** 宿主入口打包后的文件（entry-path.ts）。 */
  entry: string;
  log: (msg: string, err?: unknown) => void;
  onLost: (info: { code: number; reason: string }) => void;
  onRestart: () => void;
  /** 一分钟里崩太多次、不再自动重启了：提示用户。 */
  onGaveUp?: () => void;
  /** 测试用：换掉 utilityProcess.fork / MessageChannelMain。 */
  fork?: typeof utilityProcess.fork;
  channel?: () => { port1: Electron.MessagePortMain; port2: Electron.MessagePortMain };
  now?: () => number;
}

export class TermHostSupervisor {
  private child: UtilityProcess | null = null;
  private stopping = false;
  private crashes: number[] = [];
  /** 崩太多次，不再自动重启了（restartNow 才会再起）。 */
  private gaveUp = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly renderers = new Set<WebContents>();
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

  /** 起宿主。fork 本身失败时抛错（第一次在启动时调，抛给调用方；重启时按崩了一次算）。 */
  start(): void {
    if (this.child || this.stopping) return;
    const fork = this.d.fork ?? utilityProcess.fork.bind(utilityProcess);
    const child = fork(this.d.entry, [], { serviceName: "Shipherd Terminal Host", stdio: "pipe" });
    this.child = child;
    child.stdout?.on("data", (b: Buffer) => this.d.log(`[term host] ${b.toString().trimEnd()}`));
    child.stderr?.on("data", (b: Buffer) => this.d.log(`[term host] ${b.toString().trimEnd()}`));
    child.on("exit", (code) => this.exited(child, code));
  }

  private exited(child: UtilityProcess, code: number): void {
    if (this.child !== child) return;
    this.child = null;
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
      this.gaveUp = true;
      this.d.log(`the terminal host crashed ${this.crashes.length} times in a minute; not restarting it until a terminal is opened`);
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
   * 马上重启（没在跑时）：用户开终端、页面要 port 时调。自动重启放弃以后从头计崩溃次数；退避中的那次提前做。
   * 返回现在在不在跑。
   */
  restartNow(): boolean {
    if (this.stopping) return false;
    if (this.child) return true;
    if (this.gaveUp) {
      this.gaveUp = false;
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
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const c = this.child;
    this.child = null;
    if (!c) return;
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
