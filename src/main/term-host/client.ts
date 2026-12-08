// 后端（主进程，BTL-310 之后是核心进程）这边的终端接口（BTL-300）：pty 都在终端宿主里，这里照原来 PtyManager 的样子给后端用。
// - 读状态的同步接口（isOpen、hasDraft、lastOutputAt、屏幕……）读宿主推过来的镜像（每 STATE_PUSH_MS 一次，只推变了的）。
// - 写、改尺寸、结束、标记这些命令直接发过去，不等回复。
// - deliver、prefill、snapshot 这些要结果的走请求。deliver 的「在递」（autoInputInFlight）记在这边：DeliveryGuard 在后端，同步就要看到。
// - 宿主没了（崩了、重启）：hostLost() 把开着的终端都当退出（-1）处理，后面照原来的恢复流程（BTL-256）重开。
import type { PortLike } from "../../shared/rpc";
import { Endpoint, EndpointClosedError } from "../../shared/term-endpoint";
import type { DeliverOptions, DeliverResult, PtySnapshot } from "../sessions/pty-manager";
import type { SpawnSpec } from "../claude/spawn";
import { TERM_HOST_LOST_EXIT, TERM_OPEN_FAILED_EXIT } from "../../shared/term-port";
import type { BackendEvents, HostCommands, OpenParams, TermState } from "./protocol";

/** 后端用到的终端接口：PtyManager 和 PtyHostClient 都满足（测试里可以直接给 PtyManager）。 */
export interface PtyApi {
  open(termId: string, spec: SpawnSpec, opts: { cwd: string; env: Record<string, string>; cols?: number; rows?: number }): void;
  isOpen(termId: string): boolean;
  openIds(): string[];
  pid(termId: string): number | null;
  screenNeedsUser(termId: string): boolean;
  startupDialogShowing(termId: string): boolean;
  permissionShowing(termId: string): boolean;
  /** 只有 dropDim: true 的一屏（后端只用这个）。 */
  /** 屏幕上的行，已去掉暗字（宿主按 dropDim: true 算好推过来的）。 */
  screenLines(termId: string): string[];
  write(termId: string, data: string): void;
  interrupt(termId: string): void;
  hasDraft(termId: string): boolean;
  /** 输入框空不空：宿主用推过来的同一份 screenLines 算的。 */
  inputBoxEmpty(termId: string): boolean | null;
  lastOutputAt(termId: string): number;
  lastUserInputAt(termId: string): number;
  openedAt(termId: string): number;
  autoInputInFlight(termId: string): boolean;
  reserve(termId: string): () => void;
  resize(termId: string, cols: number, rows: number): void;
  kill(termId: string): void;
  killAll(): void;
  clearScrollback(termId: string, at: number): boolean;
  markStarted(termId: string): void;
  started(termId: string): boolean;
  markSubmitted(termId: string): void;
  deliver(termId: string, text: string, o?: DeliverOptions): Promise<DeliverResult>;
  prefill(termId: string, text: string, idleMs?: number, timeoutMs?: number): Promise<boolean>;
}

export interface PtyHostClientEvents {
  opened?(termId: string): void;
  /** reason：终端起不来时（TERM_OPEN_FAILED_EXIT）宿主说的原因。 */
  exit(termId: string, code: number, reason?: string): void;
  /** 用户在终端里按了键（宿主节流过的通知）：key 只在是对话框键时有。 */
  input?(termId: string, at: number, key?: string): void;
}

export interface PtyHostClientOptions {
  events: PtyHostClientEvents;
  /** 每次 open 时读的设置（winBundledConpty，BTL-294）。 */
  bundledConpty?: () => boolean;
  /** open 时宿主没连着（崩太多次不再自动重启了，或者正在退避等重启）：先试着马上把它拉起来、接上（TermHostSupervisor.restartNow）。 */
  revive?: () => void;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

/** 宿主没了时合成的退出码。 */
export const HOST_LOST_EXIT_CODE = TERM_HOST_LOST_EXIT;

function blankState(id: string, openedAt: number): TermState {
  return { id, pid: 0, openedAt, started: false, lastOutputAt: 0, lastUserInputAt: 0, hasDraft: false, permission: false, dialog: false, boxEmpty: null, lines: [] };
}

export class PtyHostClient implements PtyApi {
  private ep: Endpoint | null = null;
  private port: PortLike | null = null;
  private readonly terms = new Map<string, TermState>();
  /** 后端这边记的：deliver、reserve 正在占着的终端（I2）。 */
  private readonly inFlight = new Map<string, number>();
  /** 正在等宿主回问复查的 deliver。 */
  private readonly rechecks = new Map<number, { termId: string; fn: () => boolean | Promise<boolean> }>();
  private nextDeliverId = 1;
  /** 刚发出去、宿主还没确认的标记：宿主推来的旧状态不能把它盖掉。 */
  private readonly localStarted = new Set<string>();
  private readonly now: () => number;
  private readonly log: (msg: string, err?: unknown) => void;

  constructor(private readonly o: PtyHostClientOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => undefined);
  }

  // ---------- 连接 ----------

  /** 接上宿主的 port（宿主起来了、重启了）。之前的那条作废。 */
  connect(port: PortLike): void {
    this.ep?.close();
    try {
      this.port?.close();
    } catch {
      /* 已经关了 */
    }
    const ep: Endpoint = new Endpoint((m) => port.postMessage(m), {
      request: (method, params) => this.hostRequest(method, params),
      event: (name, payload) => this.hostEvent(ep, name as keyof BackendEvents, payload),
    });
    this.ep = ep;
    this.port = port;
    port.on("message", (e) => ep.receive(e.data));
    port.start();
  }

  get connected(): boolean {
    return this.ep !== null && !this.ep.isClosed;
  }

  /**
   * 宿主没了（进程崩了、被杀了）：它的 pty 跟着没了。开着的终端都当退出处理（HOST_LOST_EXIT_CODE），等着的请求一律失败。
   * 调用方（supervisor）随后重启宿主、connect 新的 port；要恢复的终端由原来的恢复流程（BTL-256）重开。
   */
  hostLost(): void {
    this.ep?.close();
    this.ep = null;
    this.port = null;
    this.rechecks.clear();
    const ids = [...this.terms.keys()];
    for (const id of ids) this.exited(id, HOST_LOST_EXIT_CODE);
  }

  private exited(id: string, code: number, reason?: string): void {
    if (!this.terms.delete(id)) return;
    this.localStarted.delete(id);
    try {
      this.o.events.exit(id, code, reason);
    } catch (e) {
      this.log(`pty ${id}: exit handler failed`, e);
    }
  }

  private send<K extends keyof HostCommands>(name: K, payload: HostCommands[K]): void {
    if (!this.ep || this.ep.isClosed) {
      this.log(`term host: not connected; dropped ${name}`);
      return;
    }
    this.ep.emit(name, payload);
  }

  private hostRequest(method: string, params: unknown): unknown {
    if (method !== "recheck") throw new Error(`unknown method ${method}`);
    const { deliverId } = params as { deliverId: number };
    const r = this.rechecks.get(deliverId);
    if (!r) return false;
    // 复查时自己这一次不算在递（和 PtyManager 原来一样）。
    this.hold(r.termId, -1);
    let out: boolean | Promise<boolean>;
    try {
      out = r.fn();
    } catch (e) {
      this.hold(r.termId, 1);
      throw e;
    }
    return Promise.resolve(out).finally(() => this.hold(r.termId, 1));
  }

  private hostEvent<K extends keyof BackendEvents>(ep: Endpoint, name: K, payload: unknown): void {
    if (ep !== this.ep) return;
    switch (name) {
      case "opened": {
        const p = payload as BackendEvents["opened"];
        const t = this.terms.get(p.id);
        if (t) t.pid = p.pid;
        return;
      }
      case "openFailed": {
        const p = payload as BackendEvents["openFailed"];
        this.log(`pty ${p.id}: the terminal host could not start it: ${p.message}`);
        this.exited(p.id, TERM_OPEN_FAILED_EXIT, p.message);
        return;
      }
      case "exit": {
        const p = payload as BackendEvents["exit"];
        this.exited(p.id, p.code);
        return;
      }
      case "state": {
        const p = payload as BackendEvents["state"];
        for (const st of p.terms) {
          let cur = this.terms.get(st.id);
          // 刚接上时宿主里已经开着的（换了后端）：收下。平时这边不知道开着的（结束以后迟到的）不认。
          if (!cur && p.adopt) {
            cur = st;
            this.terms.set(st.id, st);
          }
          if (!cur) continue;
          if (this.localStarted.has(st.id)) {
            if (st.started) this.localStarted.delete(st.id);
            else st.started = true;
          }
          // 宿主那边的 openedAt 是它自己的钟：后端以 open 时记的为准（休眠、换新按它算）。
          this.terms.set(st.id, { ...st, openedAt: cur.openedAt, pid: st.pid || cur.pid });
        }
        return;
      }
      case "input": {
        const p = payload as BackendEvents["input"];
        const t = this.terms.get(p.id);
        if (t && p.at > t.lastUserInputAt) t.lastUserInputAt = p.at;
        try {
          this.o.events.input?.(p.id, p.at, p.key);
        } catch (e) {
          this.log(`pty ${p.id}: input handler failed`, e);
        }
        return;
      }
      case "log": {
        const p = payload as BackendEvents["log"];
        this.log(`[term host] ${p.msg}${p.err ? `\n${p.err}` : ""}`);
        return;
      }
      default:
        return;
    }
  }

  // ---------- PtyApi ----------

  open(termId: string, spec: SpawnSpec, opts: { cwd: string; env: Record<string, string>; cols?: number; rows?: number }): void {
    if (this.terms.has(termId)) throw new Error(`terminal ${termId} already open`);
    if (!this.connected) this.o.revive?.();
    if (!this.connected) throw new Error("the terminal host is not running");
    const p: OpenParams = {
      id: termId,
      file: spec.file,
      args: spec.args,
      cwd: opts.cwd,
      env: opts.env,
      ...(opts.cols !== undefined && { cols: opts.cols }),
      ...(opts.rows !== undefined && { rows: opts.rows }),
      bundledConpty: this.o.bundledConpty?.() ?? false,
    };
    this.terms.set(termId, blankState(termId, this.now()));
    this.send("open", p);
    try {
      this.o.events.opened?.(termId);
    } catch (e) {
      this.log(`pty ${termId}: opened hook failed`, e);
    }
  }

  isOpen(termId: string): boolean {
    return this.terms.has(termId);
  }

  openIds(): string[] {
    return [...this.terms.keys()];
  }

  pid(termId: string): number | null {
    const p = this.terms.get(termId)?.pid;
    return p ? p : null;
  }

  screenNeedsUser(termId: string): boolean {
    const t = this.terms.get(termId);
    return !!t && (t.permission || t.dialog);
  }

  startupDialogShowing(termId: string): boolean {
    return this.terms.get(termId)?.dialog === true;
  }

  permissionShowing(termId: string): boolean {
    return this.terms.get(termId)?.permission === true;
  }

  screenLines(termId: string): string[] {
    return this.terms.get(termId)?.lines ?? [];
  }

  write(termId: string, data: string): void {
    if (!this.terms.has(termId)) return;
    this.send("write", { id: termId, data });
  }

  interrupt(termId: string): void {
    if (this.terms.has(termId)) this.send("interrupt", { id: termId });
  }

  hasDraft(termId: string): boolean {
    return this.terms.get(termId)?.hasDraft === true;
  }

  inputBoxEmpty(termId: string): boolean | null {
    const t = this.terms.get(termId);
    return t ? t.boxEmpty : null;
  }

  lastOutputAt(termId: string): number {
    return this.terms.get(termId)?.lastOutputAt ?? 0;
  }

  lastUserInputAt(termId: string): number {
    return this.terms.get(termId)?.lastUserInputAt ?? 0;
  }

  openedAt(termId: string): number {
    return this.terms.get(termId)?.openedAt ?? 0;
  }

  autoInputInFlight(termId: string): boolean {
    return (this.inFlight.get(termId) ?? 0) > 0;
  }

  reserve(termId: string): () => void {
    this.hold(termId, 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.hold(termId, -1);
    };
  }

  private hold(termId: string, delta: 1 | -1): void {
    const n = (this.inFlight.get(termId) ?? 0) + delta;
    if (n > 0) this.inFlight.set(termId, n);
    else this.inFlight.delete(termId);
  }

  resize(termId: string, cols: number, rows: number): void {
    if (this.terms.has(termId)) this.send("resize", { id: termId, cols, rows });
  }

  kill(termId: string): void {
    if (this.terms.has(termId)) this.send("kill", { id: termId });
  }

  killAll(): void {
    this.send("killAll", null);
  }

  clearScrollback(termId: string, at: number): boolean {
    const t = this.terms.get(termId);
    if (!t || at < t.openedAt) return false;
    this.send("clearScrollback", { id: termId, at });
    return true;
  }

  markStarted(termId: string): void {
    const t = this.terms.get(termId);
    if (!t) return;
    // 马上生效（唤醒、交任务都在等它），宿主推回来的旧状态不盖掉。
    t.started = true;
    this.localStarted.add(termId);
    this.send("markStarted", { id: termId });
  }

  started(termId: string): boolean {
    return this.terms.get(termId)?.started === true;
  }

  markSubmitted(termId: string): void {
    if (this.terms.has(termId)) this.send("markSubmitted", { id: termId });
  }

  async deliver(termId: string, text: string, o: DeliverOptions = {}): Promise<DeliverResult> {
    // 同步记上（和 PtyManager 一样）：调用方过完 guard 马上调 deliver，别的调用方的 guard 从这一刻起就看到它。
    this.hold(termId, 1);
    const deliverId = this.nextDeliverId++;
    const { recheck, ...rest } = o;
    if (recheck) this.rechecks.set(deliverId, { termId, fn: recheck });
    try {
      if (!this.terms.has(termId)) return "exited";
      const ep = this.ep;
      if (!ep || ep.isClosed) return "exited";
      return await ep.call<DeliverResult>("deliver", { id: termId, text, opts: { ...rest, hasRecheck: !!recheck }, deliverId });
    } catch (e) {
      if (e instanceof EndpointClosedError) return "exited";
      throw e;
    } finally {
      this.rechecks.delete(deliverId);
      this.hold(termId, -1);
    }
  }

  async prefill(termId: string, text: string, idleMs?: number, timeoutMs?: number): Promise<boolean> {
    const ep = this.ep;
    if (!ep || ep.isClosed || !this.terms.has(termId)) return false;
    try {
      return await ep.call<boolean>("prefill", { id: termId, text, ...(idleMs !== undefined && { idleMs }), ...(timeoutMs !== undefined && { timeoutMs }) });
    } catch (e) {
      if (e instanceof EndpointClosedError) return false;
      throw e;
    }
  }

  /** 回放缓冲（判断 session 在干什么时看最后一段输出用）。宿主没了就失败（EndpointClosedError）：不能拿空内容当终端的样子去判断。 */
  snapshot(termId: string): Promise<PtySnapshot> {
    const ep = this.ep;
    if (!ep || ep.isClosed) return Promise.reject(new EndpointClosedError());
    return ep.call<PtySnapshot>("snapshot", { id: termId });
  }

  /** 等宿主把这个终端已有的输出都画到屏幕上、把状态推过来（测试用）。 */
  async settle(termId: string): Promise<void> {
    await this.ep?.call("settle", { id: termId });
  }

  ping(): Promise<{ pid: number; terms: number }> {
    if (!this.ep || this.ep.isClosed) return Promise.reject(new EndpointClosedError());
    return this.ep.call("ping", null);
  }
}
