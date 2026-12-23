// 核心进程里的「Electron」（BTL-310）：核心进程拿不到 app、dialog、shell、clipboard、powerMonitor、powerSaveBlocker，
// 这里给出同名、同形状（只含用得到的方法）的替身，背后都是向主进程的请求（host-api.ts 的 HostRequests）。
// 同步的方法读镜像：空闲时间、应用指标定时拉一次；窗口状态、电源事件由主进程推过来。这样 bootstrap 里的
// 调用基本不用改，e2e 在主进程里给 dialog、shell 打的桩也照样生效（真正调用 Electron 的仍然是主进程）。
import { EventEmitter } from "node:events";
import type { AppPathName, CoreInit, CoreNotices, FileFilter, HostAppMetric, HostNotices, HostRequests, MessageBoxRequest } from "../../shared/host-api";
import { typedCaller, typedEmitter, typedListener, type RpcEndpoint } from "../../shared/rpc-endpoint";
import type { PowerBlocker } from "../keep-awake";
import type { PowerMonitorLike } from "../background/idle";

/** 空闲时间、应用指标多久拉一次。 */
export const IDLE_POLL_MS = 5_000;
export const METRICS_POLL_MS = 10_000;

export interface CoreHostDeps {
  ep: RpcEndpoint;
  init: CoreInit;
  now?: () => number;
  log?: (m: string, e?: unknown) => void;
  /** 定时器包一层（perfTick），测试里可换掉。 */
  tick?: (name: string, fn: () => unknown) => unknown;
}

/** app.getAppMetrics 的形状里用得到的部分。 */
export interface AppMetricLike {
  pid: number;
  type: string;
  cpu: { percentCPUUsage: number; cumulativeCPUUsage?: number };
  memory: { workingSetSize: number; peakWorkingSetSize: number };
}

export class CoreHost {
  readonly call: ReturnType<typeof typedCaller<HostRequests>>;
  readonly notice: ReturnType<typeof typedEmitter<HostNotices>>;
  readonly onNotice: ReturnType<typeof typedListener<CoreNotices>>;
  private metrics: HostAppMetric[] = [];
  private idle = { idleSeconds: 0, locked: false, at: 0 };
  private visible = false;
  private readonly power = new EventEmitter();
  private readonly windowEvents = new EventEmitter();
  private timers: ReturnType<typeof setInterval>[] = [];
  private nextBlocker = 1;
  private blockers = new Set<number>();

  /** 主进程在启动时给的东西（版本、路径、密钥……）。 */
  get init(): CoreInit {
    return this.d.init;
  }

  constructor(private readonly d: CoreHostDeps) {
    this.call = typedCaller<HostRequests>(d.ep);
    this.notice = typedEmitter<HostNotices>(d.ep);
    this.onNotice = typedListener<CoreNotices>(d.ep);
    this.visible = d.init.windowVisible;
    this.app.isPackaged = d.init.isPackaged;
    this.power.setMaxListeners(50);
    this.windowEvents.setMaxListeners(50);
    this.onNotice("power", ({ event }) => void this.power.emit(event));
    this.onNotice("window.state", (s) => {
      this.visible = s.visible;
      this.windowEvents.emit(s.kind, s);
      if (s.kind === "focus") this.windowEvents.emit("browser-window-focus");
    });
  }

  private get now(): number {
    return (this.d.now ?? Date.now)();
  }

  private fire<T>(p: Promise<T>, what: string): void {
    p.catch((e: unknown) => this.d.log?.(`host: ${what} failed`, e));
  }

  /** 开始拉镜像（空闲、指标）。 */
  start(): void {
    const tick = this.d.tick ?? ((_n: string, fn: () => unknown) => fn());
    void this.refreshIdle();
    void this.refreshMetrics();
    const a = setInterval(() => tick("host.idle", () => void this.refreshIdle()), IDLE_POLL_MS);
    const b = setInterval(() => tick("host.metrics", () => void this.refreshMetrics()), METRICS_POLL_MS);
    a.unref?.();
    b.unref?.();
    this.timers.push(a, b);
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  async refreshIdle(): Promise<void> {
    try {
      const r = await this.call("power.idle", null);
      this.idle = { ...r, at: this.now };
    } catch (e) {
      this.d.log?.("host: reading the idle time failed", e);
    }
  }

  async refreshMetrics(): Promise<void> {
    try {
      this.metrics = await this.call("app.metrics", null);
    } catch (e) {
      this.d.log?.("host: reading app metrics failed", e);
    }
  }

  /** 窗口现在看得见（建好了、没藏、没最小化）。 */
  windowVisible(): boolean {
    return this.visible;
  }

  /** 窗口事件：show、restore、focus、hide……（主进程推过来的）。 */
  onWindow(kind: string, fn: () => void): () => void {
    this.windowEvents.on(kind, fn);
    return () => void this.windowEvents.removeListener(kind, fn);
  }

  readonly app = {
    getVersion: (): string => this.d.init.version,
    /** 构造时填（字段初始化早于构造函数参数赋值）。 */
    isPackaged: false as boolean,
    getPath: (name: AppPathName): string => this.d.init.appPaths[name],
    getPreferredSystemLanguages: (): string[] => this.d.init.preferredSystemLanguages,
    getAppMetrics: (): AppMetricLike[] =>
      this.metrics.map((m) => ({ pid: m.pid, type: m.type, cpu: { percentCPUUsage: m.cpu, cumulativeCPUUsage: m.cumulativeCpu }, memory: { workingSetSize: m.memoryKb, peakWorkingSetSize: m.peakKb } })),
    /** 每次都问主进程（用户可能在系统设置里改了登录项），不留镜像。 */
    getLoginItemSettings: (): Promise<{ openAtLogin: boolean }> => this.call("app.loginItem.get", null),
    /** 等主进程真的设好了才算完；失败就抛给调用方。 */
    setLoginItemSettings: async (s: { openAtLogin: boolean }): Promise<void> => {
      await this.call("app.loginItem.set", { openAtLogin: s.openAtLogin });
    },
    quit: (): void => this.fire(this.call("app.quit", null), "quit"),
    /** bindFocusCatchUp 用：窗口拿到焦点。 */
    on: (event: "browser-window-focus", f: () => void): unknown => this.windowEvents.on(event, f),
    removeListener: (event: "browser-window-focus", f: () => void): unknown => this.windowEvents.removeListener(event, f),
  };

  /** 实时的 app.getPath（e2e 在运行中改了下载目录也能拿到）。 */
  getPathLive(name: AppPathName): Promise<string> {
    return this.call("app.getPath", { name }).catch(() => this.d.init.appPaths[name]);
  }

  readonly dialog = {
    /** 存文件：defaultName 由主进程按下载目录拼成默认路径。 */
    save: async (defaultName: string, filters?: FileFilter[]): Promise<string | null> => (await this.call("dialog.save", { defaultName, filters })).path,
    open: async (o: { directory?: boolean; filters?: FileFilter[] }): Promise<string | null> => (await this.call("dialog.open", o)).path,
    messageBox: (o: MessageBoxRequest): Promise<{ response: number }> => this.call("dialog.messageBox", o),
  };

  readonly shell = {
    openExternal: async (url: string): Promise<void> => void (await this.call("shell.openExternal", { url })),
    openPath: (path: string): Promise<string> => this.call("shell.openPath", { path }),
    showItemInFolder: (path: string): void => this.fire(this.call("shell.showItemInFolder", { path }), "showing the file"),
  };

  /** 系统通知（BTL-319 每日简报）。 */
  notifyUser(title: string, body: string): void {
    this.fire(this.call("app.notify", { title, body }), "showing a notification");
  }

  readonly clipboard = {
    readText: (): Promise<string> => this.call("clipboard.read", null),
    writeText: (text: string): void => this.fire(this.call("clipboard.write", { text }), "writing the clipboard"),
  };

  readonly powerMonitor: PowerMonitorLike = {
    // 镜像最多晚 IDLE_POLL_MS：判断「用户在不在」用的阈值是分钟级，差几秒无所谓。
    getSystemIdleTime: (): number => this.idle.idleSeconds,
    getSystemIdleState: (threshold: number) => (this.idle.locked ? "locked" : this.idle.idleSeconds >= threshold ? "idle" : "active"),
    on: (event: string, fn: () => void) => this.power.on(event, fn),
    removeListener: (event: string, fn: () => void) => this.power.removeListener(event, fn),
  };

  /** 防休眠：id 在核心这边记，开关交给主进程的 powerSaveBlocker（同一时间最多开一个）。 */
  readonly powerSaveBlocker: PowerBlocker = {
    start: () => {
      const id = this.nextBlocker++;
      this.blockers.add(id);
      this.fire(this.call("power.keepAwake", { on: true }), "keep-awake on");
      return id;
    },
    stop: (id: number) => {
      if (!this.blockers.delete(id)) return;
      if (this.blockers.size === 0) this.fire(this.call("power.keepAwake", { on: false }), "keep-awake off");
    },
    isStarted: (id: number) => this.blockers.has(id),
  };
}
