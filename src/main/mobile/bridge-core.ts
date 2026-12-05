// 手机桥的协议这一层（BTL-302，docs/mobile/protocol.md 第 5、9、10 节）：配对、加解密、防重放、推送限流。
// 跑在手机桥的 worker 线程里；和主线程之间只经 BridgeOut（worker 把它变成消息）。网络只经 BridgeNet（relay-link.ts）。
import {
  MAX_CLOCK_SKEW_MS, MOBILE_PROTOCOL_VERSION, PAIRING_TTL_MS, PAIR_TYPES, PUSH_BODY_MAX, PUSH_TITLE_MAX, buildPairUri, isPosInt, normalizeRelayUrl,
  parseEnvelope, type AnswerFailure, type DataFrame, type Envelope, type MessageBodies, type MessageType, type MobileState, type PushKind,
  type RelayErrorCode, type RelayFrame, type SendFailure,
} from "../../shared/mobile-protocol";
import type { BridgeProblem, BridgeStatus, OrphanRoom, PushLimits, StoredPairing } from "../../shared/mobile-bridge";
import { fromB64url, keyPairFromSecret, newKeyPair, openFrame, pairKeys, randomBytes, sealFrame, sessionKeys, toB64url, tokenHash } from "./mobile-crypto";
import { RelayLink, realTimers, relayRequest, type LinkDown, type LinkEvents, type Timers } from "./relay-link";

/** 推送：同一种至少隔这么久；所有推送每小时最多这么多条（第 10 节）。 */
export const PUSH_KIND_GAP_MS = 5 * 60_000;
export const PUSH_PER_HOUR = 12;

export interface BridgeConfig {
  relay: string;
  desktopName: string;
  pairing: StoredPairing | null;
  /** 手机发来的最后一个接受的 seq（防重放，主线程持久化）。 */
  peerSeq: number;
  /** 关着开关时解除配对留下的房间：起来以后删掉（第 9.6 节）。 */
  orphans: OrphanRoom[];
  /** 上次记下的推送限流（主线程存着），接着用。 */
  pushLimits: PushLimits | null;
}

export interface AuditNote {
  summary: string;
  target: string;
  outcome: "done" | "failed";
  error?: string;
}

/** 桥往主线程说的话。 */
export interface BridgeOut {
  status(s: BridgeStatus): void;
  /** 要一份 state（手机上线了、发了 sync）。force：内容没变也要发。 */
  needState(force: boolean): void;
  paired(p: StoredPairing): void;
  unpaired(): void;
  /** 留下的房间删掉了（或者中转上本来就没有）。 */
  orphanCleared(room: string): void;
  /** 推送限流变了：主线程存起来，worker 重起后接着用。 */
  pushLimits(l: PushLimits): void;
  peerSeq(seq: number): void;
  answer(reqId: string, questionId: number, text: string): void;
  send(reqId: string, sessionId: string, text: string): void;
  audit(a: AuditNote): void;
  log(msg: string): void;
}

export interface LinkLike {
  start(): void;
  stop(): void;
  send(f: DataFrame): boolean;
}

export interface BridgeNet {
  link(o: { relay: string; room: string; hello: Parameters<typeof makeHello>[0]; events: LinkEvents }): LinkLike;
  request: typeof relayRequest;
}

function makeHello(token: string) {
  return { t: "hello" as const, v: MOBILE_PROTOCOL_VERSION, role: "desktop" as const, token };
}

export const realNet: BridgeNet = {
  link: (o) => new RelayLink({ relay: o.relay, room: o.room, hello: makeHello(o.hello), events: o.events }),
  request: relayRequest,
};

interface Pending {
  relay: string;
  room: string;
  deskSk: Uint8Array;
  deskToken: string;
  keys: ReturnType<typeof pairKeys>;
  exp: number;
  uri: string;
  timer: unknown;
}

interface Paired {
  p: StoredPairing;
  send: Uint8Array;
  recv: Uint8Array;
}

/** 推送的文案和数量由主线程给（它有界面语言）；这里只管发不发。 */
export interface PushEvent {
  kind: PushKind;
  title: string;
  body: string;
  badge?: number;
}

/** 发出去的 state 帧最多攒这么久合成一行审计（BTL-302 审查 3）。 */
export const STATE_AUDIT_EVERY_MS = 60_000;

export class MobileBridge {
  private cfg: BridgeConfig | null = null;
  private link: LinkLike | null = null;
  private pending: Pending | null = null;
  private paired: Paired | null = null;
  private peerSeq = 0;
  /** 中转的限流、额度错误每种每分钟最多记一行日志。 */
  private readonly errLoggedAt = new Map<string, number>();
  private lastSeq = 0;
  private st: BridgeStatus = { link: "off", peer: false, pairing: null, paired: null, problem: null, retryAt: null };
  private pushedAt = new Map<PushKind, number>();
  private pushHour: number[] = [];
  private pushBlockedUntil = 0;
  /** 攒着还没记进审计的 state 帧（见 batchState）。 */
  private stateBatch: { target: string; frames: number; bytes: number; timer: unknown } | null = null;

  constructor(
    private readonly out: BridgeOut,
    private readonly net: BridgeNet = realNet,
    private readonly t: Timers = realTimers,
  ) {}

  status(): BridgeStatus {
    return this.st;
  }

  start(cfg: BridgeConfig): void {
    this.stop();
    this.cfg = cfg;
    this.peerSeq = cfg.peerSeq;
    const l = cfg.pushLimits;
    this.pushBlockedUntil = l?.blockedUntil ?? 0;
    this.pushedAt = new Map(Object.entries(l?.at ?? {}) as [PushKind, number][]);
    this.pushHour = [...(l?.hour ?? [])];
    if (cfg.pairing) this.usePairing(cfg.pairing);
    else this.update({ link: "off", paired: null });
    // 删不掉（中转连不上）的留在主线程的单子上，下次起来再删。
    for (const o of cfg.orphans) void this.deleteRoom(o.relay, o.room, o.deskToken).then((gone) => gone && this.out.orphanCleared(o.room));
  }

  /** 换中转地址（只影响以后的配对；配好的房间在哪个中转就一直用它）。 */
  setRelay(relay: string): void {
    if (this.cfg) this.cfg = { ...this.cfg, relay };
  }

  stop(): void {
    this.flushStateAudit();
    this.cancelPairing(false);
    this.link?.stop();
    this.link = null;
    this.paired = null;
    this.update({ link: "off", peer: false, paired: null, retryAt: null });
  }

  private update(patch: Partial<BridgeStatus>): void {
    this.st = { ...this.st, ...patch };
    this.out.status(this.st);
  }

  private usePairing(p: StoredPairing): void {
    const kp = keyPairFromSecret(fromB64url(p.deskSk));
    const keys = sessionKeys("desktop", kp.secretKey, fromB64url(p.phonePk), fromB64url(p.room));
    this.paired = { p, ...keys };
    this.update({ paired: { phoneName: p.phoneName, pairedAt: p.pairedAt }, problem: null });
    this.openLink(p.relay, p.room, p.deskToken);
  }

  private openLink(relay: string, room: string, token: string): void {
    this.link?.stop();
    const target = relay;
    const events: LinkEvents = {
      connecting: () => {
        this.flushStateAudit();
        this.update({ link: "connecting", retryAt: null });
        // 一次连接记一行：连上以后的 hello 和每 25 秒的 ping 是这条连接本身的一部分，不带任何内容，不单独记（不然一天几千行）。
        // 带内容的帧（state、answer_result、send_result、unpair……）和每个 HTTP 请求都各记一行。
        this.out.audit({ summary: "connect", target, outcome: "done" });
      },
      open: (w) => {
        this.update({ link: "online", problem: null, retryAt: null });
        this.peer(w.peer);
      },
      frame: (f) => this.frame(f),
      down: (d) => this.down(d),
    };
    const link = this.net.link({ relay, room, hello: token, events });
    this.link = link;
    link.start();
  }

  private peer(online: boolean): void {
    const was = this.st.peer;
    this.update({ peer: online });
    if (online && !was && this.paired) this.out.needState(true);
  }

  private down(d: LinkDown): void {
    this.flushStateAudit();
    this.update({ peer: false });
    if (d.action === "unpaired") {
      this.link = null;
      if (this.pending) return this.failPairing("pairing_failed");
      if (this.paired) {
        this.forget("unpaired_remotely");
        return;
      }
      return;
    }
    if (d.action === "stop") {
      this.link = null;
      // 中转不支持这个协议版本：要升级 Shipherd（或者中转降回去），重新配对也没用。
      const tooNew = d.error === "unsupported_version";
      if (this.pending) return this.failPairing(tooNew ? "upgrade_needed" : "pairing_failed");
      this.update({ link: "stopped", problem: tooNew ? "upgrade_needed" : "auth_failed", retryAt: null });
      return;
    }
    if (d.action !== "retry" && d.action !== "slow") return;
    const problem: BridgeProblem = d.action === "slow" && (d.error === "quota_exceeded" || d.error === "rate_limited") ? "quota" : "relay_unreachable";
    this.update({ link: "retrying", problem: d.action === "slow" && d.error === "replaced" ? null : problem, retryAt: this.t.now() + d.delayMs });
  }

  // —————————————————— 配对 ——————————————————

  /** 开始配对：建房间、连上、返回二维码内容。已经配好了要先解除。 */
  async beginPairing(): Promise<{ ok: true; uri: string; exp: number } | { ok: false; problem: BridgeProblem | "paired" | "failed" }> {
    const relay = normalizeRelayUrl(this.cfg?.relay ?? "");
    if (!relay) return { ok: false, problem: "no_relay" };
    if (this.paired) return { ok: false, problem: "paired" };
    this.cancelPairing(true);
    const room = toB64url(randomBytes(16));
    const kp = newKeyPair();
    const ps = randomBytes(32);
    const deskToken = toB64url(randomBytes(32));
    const keys = pairKeys(ps);
    const exp = this.t.now() + PAIRING_TTL_MS;
    const r = await this.net.request(relay, "POST", "/v1/rooms", {
      body: { room, desktopTokenHash: tokenHash(fromB64url(deskToken)), pairTokenHash: tokenHash(keys.pairToken), pairExpiresAt: exp },
    });
    this.out.audit({ summary: "create room", target: relay, outcome: r.ok ? "done" : "failed", ...(!r.ok && { error: r.error }) });
    if (!r.ok) {
      const problem: BridgeProblem = r.error === "quota_exceeded" || r.error === "rate_limited" ? "quota" : "relay_unreachable";
      this.update({ problem });
      return { ok: false, problem };
    }
    // 等建房间的时候用户可能已经关了开关、又点了一次配对：以现在为准。
    if (!this.cfg || this.paired || this.pending) {
      void this.deleteRoom(relay, room, deskToken);
      return { ok: false, problem: "failed" };
    }
    const uri = buildPairUri({ v: 1, relay, room, pk: toB64url(kp.publicKey), ps: toB64url(ps), exp });
    const timer = this.t.set(() => this.failPairing("pairing_expired"), PAIRING_TTL_MS);
    this.pending = { relay, room, deskSk: kp.secretKey, deskToken, keys, exp, uri, timer };
    this.update({ pairing: { uri, exp }, problem: null });
    this.openLink(relay, room, deskToken);
    return { ok: true, uri, exp };
  }

  /** 取消正在进行的配对：删房间。 */
  cancelPairing(deleteRoom = true): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.t.clear(p.timer);
    if (!this.paired) {
      this.link?.stop();
      this.link = null;
    }
    if (deleteRoom) void this.deleteRoom(p.relay, p.room, p.deskToken);
    this.update({ pairing: null, ...(!this.paired && { link: "off" as const, peer: false }) });
  }

  private rejectPairing(key: Uint8Array, reason: MessageBodies["pair_reject"]["reason"]): void {
    this.seal(key, "pair", "pair_reject", { reason });
    this.failPairing("pairing_failed");
  }

  private failPairing(problem: BridgeProblem): void {
    this.cancelPairing(true);
    this.update({ problem });
  }

  private pairFrame(f: DataFrame): void {
    const p = this.pending;
    if (!p) return;
    const x = openFrame(p.keys.p2d, f);
    if (x === null) return;
    // 解得开（手里有配对密钥）但不对：照第 5 节回 pair_reject，然后删房间，这次配对结束。
    const e = parseEnvelope(x, "phone");
    if (!e.ok || e.env.type !== "pair_request") return this.rejectPairing(p.keys.d2p, "bad_request");
    if (!this.fresh(e.env)) return this.rejectPairing(p.keys.d2p, "expired");
    const body = e.env.body as MessageBodies["pair_request"];
    const pairing: StoredPairing = {
      relay: p.relay, room: p.room, deskSk: toB64url(p.deskSk), deskToken: p.deskToken, phonePk: body.phonePk, phoneName: body.phoneName, pairedAt: this.t.now(),
    };
    this.pending = null;
    this.t.clear(p.timer);
    const keys = sessionKeys("desktop", p.deskSk, fromB64url(body.phonePk), fromB64url(p.room));
    this.paired = { p: pairing, ...keys };
    this.acceptSeq(e.env.seq);
    this.seal(p.keys.d2p, "pair", "pair_accept", { desktopName: this.cfg?.desktopName.slice(0, 64) || "Shipherd" });
    this.out.paired(pairing);
    this.update({ pairing: null, paired: { phoneName: pairing.phoneName, pairedAt: pairing.pairedAt }, problem: null });
    this.out.needState(true);
  }

  // —————————————————— 解除配对 ——————————————————

  /** 用户在桌面上点了解除配对：手机在线就告诉它，删房间，删本地。删房间失败也照样删本地（用户的意思是断开）。 */
  async unpair(): Promise<boolean> {
    this.cancelPairing(true);
    const pd = this.paired;
    if (!pd) return false;
    if (this.st.peer) this.sendSession("unpair", {});
    this.forget(null);
    // 返回房间删没删掉（审查 4）：没删掉的主线程记到待删单子上，下次起来再删。
    return this.deleteRoom(pd.p.relay, pd.p.room, pd.p.deskToken);
  }

  private forget(problem: BridgeProblem | null): void {
    this.flushStateAudit();
    this.link?.stop();
    this.link = null;
    this.paired = null;
    this.peerSeq = 0;
    this.out.unpaired();
    this.update({ link: "off", peer: false, paired: null, problem, retryAt: null });
  }

  /** 删中转上的房间；删掉了或者本来就没有返回 true。 */
  private async deleteRoom(relay: string, room: string, token: string): Promise<boolean> {
    let r: Awaited<ReturnType<BridgeNet["request"]>>;
    try {
      r = await this.net.request(relay, "DELETE", `/v1/rooms/${room}`, { token });
    } catch (e) {
      this.out.audit({ summary: "delete room", target: relay, outcome: "failed", error: e instanceof Error ? e.message : String(e) });
      return false;
    }
    if (r.ok || r.error === "room_not_found") {
      this.out.audit({ summary: "delete room", target: relay, outcome: "done" });
      return true;
    }
    this.out.audit({ summary: "delete room", target: relay, outcome: "failed", error: r.error });
    return false;
  }

  // —————————————————— 收消息 ——————————————————

  private frame(f: RelayFrame): void {
    if (f.t === "peer") return this.peer(f.online);
    if (f.t === "error") {
      const now = this.t.now();
      if ((f.error === "rate_limited" || f.error === "quota_exceeded") && now - (this.errLoggedAt.get(f.error) ?? -Infinity) >= 60_000) {
        this.errLoggedAt.set(f.error, now);
        this.out.log(`mobile: relay says ${f.error}`);
      }
      return;
    }
    if (f.t !== "m") return;
    if (f.k === "pair") return this.pairFrame(f);
    const pd = this.paired;
    if (!pd) return;
    const x = openFrame(pd.recv, f);
    if (x === null) return;
    const e = parseEnvelope(x, "phone");
    if (!e.ok) {
      if (e.code === "unknown_type") return;
      // 格式不对的也先过防重放（seq 比记下的大、ts 在 10 分钟以内），过了才回、并记下 seq：
      // 中转重放一帧格式不对的旧消息，换不来一次又一次的回复。seq、ts 本身就不对的不回。
      const raw = x as { seq?: unknown; ts?: unknown };
      if (!isPosInt(raw.seq) || !isPosInt(raw.ts) || !this.newAndFresh(raw.seq, raw.ts)) return;
      this.acceptSeq(raw.seq);
      if (e.reqId && (e.type === "answer" || e.type === "send")) {
        const reason = (e.code === "too_long" ? "too_long" : "bad_request") satisfies AnswerFailure & SendFailure;
        return void this.sendSession(e.type === "answer" ? "answer_result" : "send_result", { reqId: e.reqId, ok: false, reason });
      }
      return void this.sendSession("error", { code: e.code === "unsupported_version" ? "unsupported_version" : "bad_request", ...(e.reqId && { reqId: e.reqId }) });
    }
    const env = e.env;
    if ((PAIR_TYPES as readonly string[]).includes(env.type)) return;
    // 防重放：seq 必须比记下的大，ts 在 10 分钟以内。丢的时候什么都不回。
    if (!this.newAndFresh(env.seq, env.ts)) return;
    this.acceptSeq(env.seq);
    switch (env.type) {
      case "sync":
        return this.out.needState(true);
      case "answer": {
        const b = env.body as MessageBodies["answer"];
        return this.out.answer(b.reqId, b.questionId, b.text);
      }
      case "send": {
        const b = env.body as MessageBodies["send"];
        return this.out.send(b.reqId, b.sessionId, b.text);
      }
      case "unpair":
        this.forget("unpaired_remotely");
        void this.deleteRoom(pd.p.relay, pd.p.room, pd.p.deskToken);
        return;
      default:
        return;
    }
  }

  private fresh(env: Envelope): boolean {
    return Math.abs(env.ts - this.t.now()) <= MAX_CLOCK_SKEW_MS;
  }

  /** 防重放（第 9.1 节）：seq 比记下的大、ts 在 10 分钟以内。格式对的、格式不对的消息都用它。 */
  private newAndFresh(seq: number, ts: number): boolean {
    return seq > this.peerSeq && Math.abs(ts - this.t.now()) <= MAX_CLOCK_SKEW_MS;
  }

  private acceptSeq(seq: number): void {
    this.peerSeq = seq;
    this.out.peerSeq(seq);
  }

  // —————————————————— 发消息 ——————————————————

  private nextSeq(): number {
    this.lastSeq = Math.max(this.lastSeq + 1, this.t.now() * 1000);
    return this.lastSeq;
  }

  private seal<T extends MessageType>(key: Uint8Array, k: DataFrame["k"], type: T, body: MessageBodies[T]): boolean {
    const target = this.paired?.p.relay ?? this.pending?.relay ?? "";
    let frame: DataFrame;
    try {
      frame = sealFrame(key, k, { v: MOBILE_PROTOCOL_VERSION, type, seq: this.nextSeq(), ts: this.t.now(), body } satisfies Envelope<T>);
    } catch (e) {
      this.out.audit({ summary: `send ${type}`, target, outcome: "failed", error: e instanceof Error ? e.message : String(e) });
      return false;
    }
    const sent = this.link?.send(frame) ?? false;
    if (sent && type === "state") this.batchState(target, frame.c.length);
    else this.out.audit({ summary: `send ${type} (${frame.c.length} bytes)`, target, outcome: sent ? "done" : "failed", ...(!sent && { error: "not connected" }) });
    return sent;
  }

  /**
   * state 帧（BTL-302 审查 3）：手机在线时最快 2 秒一份，一条一行会把审计页刷满。合并成一行「N 帧、M 字节」：
   * 每分钟一行，连接断了、重连、停下时把攒着的先记下。没发出去的 state 照旧一条一行（失败要看得见）。
   */
  private batchState(target: string, bytes: number): void {
    this.stateBatch ??= { target, frames: 0, bytes: 0, timer: this.t.set(() => this.flushStateAudit(), STATE_AUDIT_EVERY_MS) };
    this.stateBatch.frames += 1;
    this.stateBatch.bytes += bytes;
  }

  private flushStateAudit(): void {
    const b = this.stateBatch;
    if (!b) return;
    this.stateBatch = null;
    this.t.clear(b.timer);
    this.out.audit({ summary: `send state ×${b.frames} (${b.bytes} bytes)`, target: b.target, outcome: "done" });
  }

  private sendSession<T extends MessageType>(type: T, body: MessageBodies[T]): boolean {
    const pd = this.paired;
    if (!pd || !this.st.peer) return false;
    return this.seal(pd.send, "session", type, body);
  }

  /** 主线程给的 state：手机在线才发。 */
  state(s: MobileState): boolean {
    return this.sendSession("state", s);
  }

  answerResult(reqId: string, ok: boolean, reason?: AnswerFailure): void {
    this.sendSession("answer_result", { reqId, ok, ...(reason && { reason }) });
  }

  sendResult(reqId: string, ok: boolean, reason?: SendFailure, delivery?: "sent" | "queued"): void {
    this.sendSession("send_result", { reqId, ok, ...(reason && { reason }), ...(delivery && { delivery }) });
  }

  // —————————————————— 推送 ——————————————————

  /**
   * 有一件该让手机知道的事：手机在线就不推（state 已经送到了）；同一种 5 分钟内推过、这一小时推满 12 条、中转说过等一等的也不推。
   * 只限往手机发的东西，Shipherd 别的行为不受影响。
   */
  private savePushLimits(): void {
    this.out.pushLimits({ blockedUntil: this.pushBlockedUntil, at: Object.fromEntries(this.pushedAt), hour: [...this.pushHour] });
  }

  async push(e: PushEvent): Promise<"sent" | "skipped" | "failed"> {
    const pd = this.paired;
    if (!pd || this.st.peer) return "skipped";
    const now = this.t.now();
    this.pushHour = this.pushHour.filter((t) => now - t < 60 * 60_000);
    const last = this.pushedAt.get(e.kind);
    if (now < this.pushBlockedUntil || (last !== undefined && now - last < PUSH_KIND_GAP_MS) || this.pushHour.length >= PUSH_PER_HOUR) return "skipped";
    this.pushedAt.set(e.kind, now);
    this.pushHour.push(now);
    this.savePushLimits();
    const body = { kind: e.kind, title: e.title.slice(0, PUSH_TITLE_MAX), body: e.body.slice(0, PUSH_BODY_MAX), collapseId: e.kind, ...(e.badge !== undefined && { badge: e.badge }) };
    const r = await this.net.request(pd.p.relay, "POST", `/v1/rooms/${pd.p.room}/push`, { token: pd.p.deskToken, body });
    this.out.audit({ summary: `push ${e.kind}${r.ok && (r.body as { delivered?: boolean } | null)?.delivered === false ? " (no device)" : ""}`, target: pd.p.relay, outcome: r.ok ? "done" : "failed", ...(!r.ok && { error: r.error }) });
    if (r.ok) return "sent";
    if (r.retryAfter !== undefined || r.error === "rate_limited" || r.error === "quota_exceeded") {
      this.pushBlockedUntil = now + Math.max(r.retryAfter ?? 0, 15 * 60) * 1000;
      this.savePushLimits();
    }
    // 推送时发现房间没了：和 4004 一样，算对方解除了配对（只在还是这一个配对时）。
    if (r.error === "room_not_found" && this.paired === pd) this.forget("unpaired_remotely");
    return "failed";
  }
}

export type { RelayErrorCode };
