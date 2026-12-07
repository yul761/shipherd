// 手机桥在主线程上的那一薄层（BTL-302）：开关、起停 worker、转发消息、存配对。连网、加解密、推送限流都在 worker 里。
// 开关关着时：不起线程、不连网；这里只读一次开关设置。
// 手机只是方便控制，不能给 Shipherd 带来任何限制：这里的失败（worker 崩了、中转连不上、额度用完）只改手机桥自己的状态。
import type { AnswerFailure, MobileState, PushKind, SendFailure } from "../../shared/mobile-protocol";
import { BACKOFF_RESET_AFTER_MS, normalizeRelayUrl } from "../../shared/mobile-protocol";
import { OFF_STATUS, ORPHAN_ROOMS_MAX, parseOrphanRooms, parsePushLimits, parseStoredPairing, type BridgeProblem, type OrphanRoom, type BridgeStatus, type MobileBridgeView, type PairStartResult, type SetRelayResult, type StoredPairing } from "../../shared/mobile-bridge";
import type { SecretsRepo } from "../db/secrets-repo";
import type { SecretBox } from "../notify/secret-box";
import type { AuditNote, BridgeConfig } from "./bridge-core";
import { STATE_AUDIT_EVERY_MS, type BridgeWorkerLike, type FromWorker, type ToWorker } from "./worker-messages";

/** 手机桥用到的设置（都在 SETTING_DEFAULTS 里）。 */
export type MobileSettingKey = "mobileBridge" | "mobileRelayUrl" | "mobilePeerSeq" | "mobilePushLimits";

export const PAIRING_SECRET = "mobile_pairing";
/** 关着开关时解除配对、还没从中转上删掉的房间（加密存着，下次打开时删）。 */
export const ORPHAN_SECRET = "mobile_orphan_rooms";
/** 两次 state 之间至少隔这么久（第 9.3 节）。 */
export const STATE_GAP_MS = 2000;
/** worker 报来的状态（按网络的速度变）合并成至多这么久通知一次界面。 */
export const EMIT_GAP_MS = 500;
/** worker 意外退出后多久重起：从 1 秒起翻倍，最多 60 秒；连着坏这么多次就不再起（状态里显示）。 */
export const WORKER_RESTART_MAX = 6;

export type AnswerOutcome = "ok" | "already_answered" | "not_found" | "invalid";
export type SendOutcome = { ok: true; delivery: "sent" | "queued" } | { ok: false; reason: SendFailure };

export interface MobileHostDeps {
  /** 内部开关（shared/mobile-flag.ts，BTL-307）。false 时不管库里存的什么，都当手机桥关着。 */
  allowed: boolean;
  spawn(): BridgeWorkerLike;
  settings: { get(key: MobileSettingKey): string; set(key: MobileSettingKey, value: string): void };
  secrets: Pick<SecretsRepo, "get" | "set" | "delete">;
  box: SecretBox;
  desktopName(): string;
  /** 现在的 state（「待你决定」+「现在」页）。只在手机在线时调用。 */
  buildState(): MobileState;
  /** 还没答的提问数（推送的数量、角标）。 */
  questionCount(): number;
  /** 手机上回答：和桌面卡片同一条路，先答先得。 */
  answer(questionId: number, text: string): AnswerOutcome;
  /** 手机捎话：和总控 send_message 同一条路（session 的信箱）。 */
  send(sessionId: string, text: string): SendOutcome | Promise<SendOutcome>;
  /** 往外发了什么：记进审计（对外动作 mobile_bridge）。 */
  audit(a: AuditNote): void;
  /** 设置页的状态变了。 */
  emit(view: MobileBridgeView): void;
  pushText(kind: PushKind, questions: number): { title: string; body: string };
  log(msg: string): void;
  now(): number;
  /** 定时器（主线程上的都用 perfTick 包，index.ts 给）。 */
  setTimer(name: string, fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
}

export class MobileHost {
  private worker: BridgeWorkerLike | null = null;
  private status: BridgeStatus = OFF_STATUS;
  private problem: BridgeProblem | null = null;
  private stopping = false;
  private crashes = 0;
  /** 这个 worker 从什么时候起一直连着中转（审查 8：稳定 BACKOFF_RESET_AFTER_MS 才把重起次数清零）。 */
  private onlineSince: number | null = null;
  /** 处理 worker 消息出错的日志最多每分钟一行（审查 5）。 */
  private msgErrLoggedAt = Number.NEGATIVE_INFINITY;
  /** 发出去还没记进审计的 state 帧（审查 3）：在主线程攒，worker 被 terminate、崩了也不会丢。 */
  private stateBatch: { target: string; frames: number; bytes: number } | null = null;
  private stateAuditTimer: unknown = null;
  private restartTimer: unknown = null;
  private stateTimer: unknown = null;
  private lastStateAt = 0;
  /** 等着发的那次 state 是不是手机要的（要的就算内容没变也发，但一样守 STATE_GAP_MS）。 */
  private forcePending = false;
  private emitTimer: unknown = null;
  private lastViewJson = "";
  private lastStateJson = "";
  /** 最近一次发给手机的 state 里的 session：捎话只能发给它们（第 9.5 节）。 */
  private targets = new Set<string>();
  private nextId = 1;
  private readonly pairWaits = new Map<number, (r: PairStartResult) => void>();
  private readonly unpairWaits = new Map<number, (deleted: boolean) => void>();

  constructor(private readonly d: MobileHostDeps) {}

  get enabled(): boolean {
    return this.d.allowed && this.d.settings.get("mobileBridge") === "1";
  }

  /**
   * 手机桥在跑（worker 起着）。只看内存、不读库（审查 6）：调用的地方要先读库才知道要不要 notify 的，先问它，
   * 关着时一行库都不读。
   */
  get active(): boolean {
    return this.worker !== null;
  }

  /** 应用启动时：开关开着才起 worker。 */
  init(): void {
    if (this.enabled) this.spawn();
  }

  view(): MobileBridgeView {
    const status = this.enabled ? { ...this.status, problem: this.problem ?? this.status.problem } : null;
    let paired = status?.paired ?? null;
    if (!status) {
      const p = this.readPairing();
      paired = p ? { phoneName: p.phoneName, pairedAt: p.pairedAt } : null;
    }
    return { enabled: this.enabled, relay: this.d.settings.get("mobileRelayUrl"), status, paired };
  }

  /** 告诉界面手机桥变了；和上次一样就不说。 */
  private emit(): void {
    const v = this.view();
    const json = JSON.stringify(v);
    if (json === this.lastViewJson) return;
    this.lastViewJson = json;
    this.d.emit(v);
  }

  /** worker 的状态变化：中转抖动时可能很密，合并到至多每 EMIT_GAP_MS 一次，不让它按网络的速度占主线程。 */
  private emitSoon(): void {
    if (this.emitTimer !== null) return;
    this.emitTimer = this.d.setTimer("mobile.emit", () => {
      this.emitTimer = null;
      this.emit();
    }, EMIT_GAP_MS);
  }

  setEnabled(on: boolean): MobileBridgeView {
    if (!this.d.allowed) throw new Error("mobile bridge is not available in this version");
    if (on === this.enabled) return this.view();
    this.d.settings.set("mobileBridge", on ? "1" : "0");
    if (on) {
      this.crashes = 0;
      this.spawn();
    } else {
      this.shutdown();
    }
    this.emit();
    return this.view();
  }

  /** 改中转地址：只影响以后的配对（配好的房间在哪个中转就一直用它）。空字符串 = 清掉。 */
  setRelay(raw: string): SetRelayResult {
    const v = raw.trim();
    const relay = v === "" ? "" : normalizeRelayUrl(v);
    if (relay === null) return { ok: false };
    this.d.settings.set("mobileRelayUrl", relay);
    this.post({ t: "relay", relay });
    this.emit();
    return { ok: true, view: this.view() };
  }

  async pair(): Promise<PairStartResult> {
    if (!this.worker) return { ok: false, problem: "failed" };
    if (!this.d.box.available()) {
      this.problem = "no_encryption";
      this.emit();
      return { ok: false, problem: "no_encryption" };
    }
    this.problem = null;
    const id = this.nextId++;
    const p = new Promise<PairStartResult>((resolve) => this.pairWaits.set(id, resolve));
    this.post({ t: "pair", id });
    return p;
  }

  cancelPairing(): void {
    this.post({ t: "cancelPair" });
  }

  /**
   * 解除配对。worker 在跑：它告诉手机、删中转上的房间。开关关着：不连网，只删本地的配对，
   * 房间记到单子上（加密），下次打开手机桥时删掉，手机那时收到 4004 就知道解除了（第 9.6 节）。
   */
  async unpair(): Promise<MobileBridgeView> {
    // 先读下存着的配对：worker 删房间没删成（中转连不上、超时、worker 没了）也照样解除，房间记到待删单子上（审查 4）。
    const p = this.readPairing();
    let deleted = false;
    if (this.worker) {
      const id = this.nextId++;
      const done = new Promise<boolean>((resolve) => this.unpairWaits.set(id, resolve));
      this.post({ t: "unpair", id });
      deleted = await done;
    }
    if (!deleted && p) this.addOrphan({ relay: p.relay, room: p.room, deskToken: p.deskToken });
    this.forget();
    this.emit();
    return this.view();
  }

  /** 桌面上的数据变了（「待你决定」、「现在」页）：手机在线才算 state，合并、至少隔 2 秒，没变就不发。 */
  changed(): void {
    if (!this.worker || !this.status.peer) return;
    this.requestState(false);
  }

  /**
   * 排一次 state：合并、和上一次至少隔 STATE_GAP_MS。手机要的（上线、sync）force，内容没变也发，但一样守间隔，
   * 手机或中转再怎么频繁要，主线程上算 state 的次数也有上限。
   */
  private requestState(force: boolean): void {
    if (!this.worker) return;
    this.forcePending ||= force;
    if (this.stateTimer !== null) return;
    const wait = Math.max(0, this.lastStateAt + STATE_GAP_MS - this.d.now());
    this.stateTimer = this.d.setTimer("mobile.state", () => {
      this.stateTimer = null;
      const f = this.forcePending;
      this.forcePending = false;
      this.sendState(f);
    }, wait);
  }

  /** 有一件该推给手机的事。手机在线、限流都由 worker 判断；这里只在 worker 在跑时转一下。 */
  notify(kind: PushKind): void {
    // 没配对就推不了：连问题数都不数。
    if (!this.worker || this.status.peer || !this.status.paired) return;
    const n = this.d.questionCount();
    const t = this.d.pushText(kind, n);
    this.post({ t: "push", event: { kind, title: t.title, body: t.body, badge: n } });
  }

  dispose(): void {
    this.shutdown();
    this.flushStateAudit();
    this.d.clearTimer(this.emitTimer);
    this.emitTimer = null;
  }

  /**
   * worker 说它往外发了什么。state 帧（手机在线时最快 2 秒一份）合成一行「send state ×N（M bytes）」：
   * 最多攒一分钟；记别的行之前、连接不在线了、worker 停了或崩了，都先把攒着的记下（审查 3）。
   */
  private auditNote(a: AuditNote): void {
    const { stateBytes, ...note } = a;
    if (stateBytes === undefined || note.outcome !== "done") {
      this.flushStateAudit();
      return this.d.audit(note);
    }
    if (this.stateBatch && this.stateBatch.target !== note.target) this.flushStateAudit();
    if (!this.stateBatch) {
      this.stateBatch = { target: note.target, frames: 0, bytes: 0 };
      this.stateAuditTimer = this.d.setTimer("mobile.stateAudit", () => this.safely(() => this.flushStateAudit()), STATE_AUDIT_EVERY_MS);
    }
    this.stateBatch.frames += 1;
    this.stateBatch.bytes += stateBytes;
  }

  private flushStateAudit(): void {
    const b = this.stateBatch;
    this.d.clearTimer(this.stateAuditTimer);
    this.stateAuditTimer = null;
    if (!b) return;
    this.stateBatch = null;
    this.d.audit({ summary: `send state ×${b.frames} (${b.bytes} bytes)`, target: b.target, outcome: "done" });
  }

  // —————————————————— worker ——————————————————

  private spawn(): void {
    if (this.worker) return;
    this.d.clearTimer(this.restartTimer);
    this.restartTimer = null;
    let w: BridgeWorkerLike;
    try {
      w = this.d.spawn();
    } catch (e) {
      this.d.log(`mobile bridge: worker did not start: ${e instanceof Error ? e.message : String(e)}`);
      this.crashed();
      return;
    }
    this.worker = w;
    this.stopping = false;
    this.onlineSince = null;
    // worker 的事件都在主进程的事件循环里处理：存设置、写 secrets 出错（SQLite 坏了、满了）不能变成主进程的未捕获异常（审查 5）。
    w.on("message", (m) =>
      this.safely(() => {
        if (this.worker === w) this.onMessage(m);
        else this.onStaleMessage(m);
      }),
    );
    w.on("error", (e) => this.safely(() => this.d.log(`mobile bridge: worker error: ${e.message}`)));
    w.on("exit", (code) =>
      this.safely(() => {
        if (this.worker !== w) return;
        this.worker = null;
        this.settleWaits();
        if (!this.stopping) {
          this.d.log(`mobile bridge: worker exited (${code})`);
          this.crashed();
        }
      }),
    );
    this.post({ t: "start", cfg: this.config() });
  }

  private config(): BridgeConfig {
    const seq = Number(this.d.settings.get("mobilePeerSeq"));
    return {
      relay: this.d.settings.get("mobileRelayUrl"),
      desktopName: this.d.desktopName().slice(0, 64),
      pairing: this.readPairing(),
      peerSeq: Number.isSafeInteger(seq) && seq > 0 ? seq : 0,
      orphans: this.readOrphans(),
      pushLimits: parsePushLimits(this.d.settings.get("mobilePushLimits")),
    };
  }

  /** 处理 worker 发来的东西：出错只记日志（每分钟最多一行），不往外抛。 */
  private safely(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      try {
        const now = this.d.now();
        if (now - this.msgErrLoggedAt < 60_000) return;
        this.msgErrLoggedAt = now;
        this.d.log(`mobile bridge: handling a worker message failed: ${e instanceof Error ? e.message : String(e)}`);
      } catch {
        // 连日志都写不了：只能算了
      }
    }
  }

  /** 连着中转稳定够久了：之前的崩溃不再算数（审查 8）。 */
  private settleCrashes(): void {
    if (this.onlineSince !== null && this.d.now() - this.onlineSince >= BACKOFF_RESET_AFTER_MS) this.crashes = 0;
  }

  private crashed(): void {
    this.flushStateAudit();
    this.settleCrashes();
    this.onlineSince = null;
    this.status = { ...OFF_STATUS, paired: this.status.paired };
    this.problem = "worker_crashed";
    this.emit();
    if (!this.enabled || this.crashes >= WORKER_RESTART_MAX) return;
    const delay = Math.min(60_000, 1000 * 2 ** this.crashes);
    this.crashes++;
    this.restartTimer = this.d.setTimer("mobile.restart", () => {
      this.restartTimer = null;
      if (this.enabled) this.spawn();
    }, delay);
  }

  private shutdown(): void {
    this.d.clearTimer(this.restartTimer);
    this.d.clearTimer(this.stateTimer);
    this.restartTimer = this.stateTimer = null;
    this.forcePending = false;
    const w = this.worker;
    this.worker = null;
    this.stopping = true;
    this.status = OFF_STATUS;
    this.problem = null;
    this.targets.clear();
    this.lastStateJson = "";
    this.settleWaits();
    this.flushStateAudit();
    if (w) {
      try {
        w.postMessage({ t: "stop" });
      } catch {
        // 已经没了
      }
      void w.terminate().catch(() => {});
    }
  }

  /**
   * 已经在关（或被换掉）的 worker 最后说的话：只收要存下来的那几种（配对刚成、防重放的序号、审计、推送限流、删掉的旧房间），
   * 不再回答、捎话、改状态。配对是这时才成的：手机已经收到 pair_accept，存下来；新的 worker 已经起了就让它用上。
   */
  private onStaleMessage(m: FromWorker): void {
    switch (m.t) {
      case "paired":
        this.savePairing(m.pairing);
        if (this.worker) this.post({ t: "start", cfg: this.config() });
        return;
      case "peerSeq":
      case "audit":
      case "pushLimits":
      case "orphanCleared":
      case "log":
        return this.onMessage(m);
      default:
        return;
    }
  }

  private settleWaits(): void {
    for (const r of this.pairWaits.values()) r({ ok: false, problem: "failed" });
    // worker 没了：房间删没删掉不知道，按没删掉算（记到待删单子上，下次删）。
    for (const r of this.unpairWaits.values()) r(false);
    this.pairWaits.clear();
    this.unpairWaits.clear();
  }

  private post(m: ToWorker): void {
    try {
      this.worker?.postMessage(m);
    } catch (e) {
      this.d.log(`mobile bridge: post failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private onMessage(m: FromWorker): void {
    switch (m.t) {
      case "status": {
        const wasPeer = this.status.peer;
        this.status = m.status;
        // worker 又在说话了：「崩了」不再是现在的问题。
        if (this.problem === "worker_crashed") this.problem = null;
        // 连着中转稳定 60 秒才把重起次数清零（审查 8）：连上就崩的 worker 照样按退避越等越久，最后停下。
        this.settleCrashes();
        if (m.status.link === "online") this.onlineSince ??= this.d.now();
        else {
          this.onlineSince = null;
          // 这条连接断了：攒着的 state 记成一行（一条连接一行）。
          this.flushStateAudit();
        }
        if (!m.status.peer && wasPeer) this.lastStateJson = "";
        this.emitSoon();
        return;
      }
      case "needState":
        return this.requestState(m.force);
      case "paired":
        return this.savePairing(m.pairing);
      case "unpaired":
        this.forget();
        return this.emit();
      case "pushLimits":
        return this.d.settings.set("mobilePushLimits", JSON.stringify(m.limits));
      case "orphanCleared":
        // 按现在存着的单子去掉这一个（中间可能又加了别的）。
        return this.writeOrphans(this.readOrphans().filter((o) => o.room !== m.room));
      case "peerSeq":
        return this.d.settings.set("mobilePeerSeq", String(m.seq));
      case "answer":
        return this.onAnswer(m.reqId, m.questionId, m.text);
      case "send":
        return void this.onSend(m.reqId, m.sessionId, m.text).catch((e: unknown) => this.safely(() => {
          throw e;
        }));
      case "audit":
        return this.auditNote(m.audit);
      case "log":
        return this.d.log(m.msg);
      case "pairResult": {
        const r = this.pairWaits.get(m.id);
        this.pairWaits.delete(m.id);
        r?.(m.result);
        return;
      }
      case "unpairDone": {
        const r = this.unpairWaits.get(m.id);
        this.unpairWaits.delete(m.id);
        r?.(m.deleted);
        return;
      }
    }
  }

  private sendState(force: boolean): void {
    if (!this.worker) return;
    let state: MobileState;
    try {
      state = this.d.buildState();
    } catch (e) {
      this.d.log(`mobile bridge: building state failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const json = JSON.stringify({ ...state, at: 0 });
    if (!force && json === this.lastStateJson) return;
    this.lastStateJson = json;
    this.lastStateAt = this.d.now();
    this.targets = new Set(state.now.rows.map((r) => r.sessionId));
    this.post({ t: "state", state });
  }

  private onAnswer(reqId: string, questionId: number, text: string): void {
    let r: AnswerOutcome;
    try {
      r = this.d.answer(questionId, text);
    } catch (e) {
      this.d.log(`mobile bridge: answer failed: ${e instanceof Error ? e.message : String(e)}`);
      r = "invalid";
    }
    const reason: AnswerFailure | undefined = r === "ok" ? undefined : r === "invalid" ? "bad_request" : r;
    this.post({ t: "answerResult", reqId, ok: r === "ok", ...(reason && { reason }) });
    this.sendState(false);
  }

  private async onSend(reqId: string, sessionId: string, text: string): Promise<void> {
    let r: SendOutcome;
    if (!this.targets.has(sessionId)) {
      r = { ok: false, reason: "not_found" };
    } else {
      try {
        r = await this.d.send(sessionId, text);
      } catch (e) {
        this.d.log(`mobile bridge: send failed: ${e instanceof Error ? e.message : String(e)}`);
        r = { ok: false, reason: "failed" };
      }
    }
    this.post(r.ok ? { t: "sendResult", reqId, ok: true, delivery: r.delivery } : { t: "sendResult", reqId, ok: false, reason: r.reason });
    if (r.ok) this.sendState(false);
  }

  // —————————————————— 配对的存放 ——————————————————

  private readPairing(): StoredPairing | null {
    const data = this.d.secrets.get(PAIRING_SECRET);
    if (!data) return null;
    try {
      return parseStoredPairing(this.d.box.decrypt(data));
    } catch {
      this.d.log("mobile bridge: the stored pairing cannot be decrypted; pair again");
      return null;
    }
  }

  private savePairing(p: StoredPairing): void {
    try {
      this.d.secrets.set(PAIRING_SECRET, this.d.box.encrypt(JSON.stringify(p)), this.d.now());
      this.problem = null;
    } catch (e) {
      // 存不下：这次连着的照样能用，重启以后要重新配对。
      this.d.log(`mobile bridge: saving the pairing failed: ${e instanceof Error ? e.message : String(e)}`);
      this.problem = "no_encryption";
    }
    this.emit();
  }

  private addOrphan(o: OrphanRoom): void {
    this.writeOrphans([...this.readOrphans().filter((x) => x.room !== o.room), o]);
  }

  private readOrphans(): OrphanRoom[] {
    const data = this.d.secrets.get(ORPHAN_SECRET);
    if (!data) return [];
    try {
      return parseOrphanRooms(this.d.box.decrypt(data));
    } catch {
      return [];
    }
  }

  private writeOrphans(list: OrphanRoom[]): void {
    if (list.length === 0) return this.d.secrets.delete(ORPHAN_SECRET);
    try {
      this.d.secrets.set(ORPHAN_SECRET, this.d.box.encrypt(JSON.stringify(list.slice(-ORPHAN_ROOMS_MAX))), this.d.now());
    } catch (e) {
      // 存不下：房间留在中转上，手机那边要自己解除配对。
      this.d.log(`mobile bridge: saving the leftover room failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private forget(): void {
    this.d.secrets.delete(PAIRING_SECRET);
    this.d.settings.set("mobilePeerSeq", "0");
    this.targets.clear();
    this.lastStateJson = "";
  }
}
