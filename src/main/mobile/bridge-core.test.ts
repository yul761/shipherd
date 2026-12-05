// 手机桥的协议层对着本机的假中转跑（BTL-302）：配对、加解密、防重放、中转断开、推送限流。
// 手机这一头也用 RelayLink（它对 role 没有假设），自己按协议加解密。
import { afterEach, describe, expect, it, vi } from "vitest";
import { startLoopbackRecorder, type LoopbackRecorder } from "../testing/loopback-recorder";
import { createMockRelay, type MockRelay } from "../testing/mock-relay";
import { MAX_FRAME_BYTES, MAX_RETRY_AFTER_S, MOBILE_PROTOCOL_VERSION, PAIRING_TTL_MS, parsePairUri, type DataFrame, type Envelope, type MessageBodies, type MessageType, type RelayFrame } from "../../shared/mobile-protocol";
import { parsePushLimits, type BridgeStatus, type PushLimits, type StoredPairing } from "../../shared/mobile-bridge";
import { MobileBridge, STATE_AUDIT_EVERY_MS, PUSH_PER_HOUR, realNet, type BridgeOut, type BridgeNet } from "./bridge-core";
import { fromB64url, newKeyPair, openFrame, pairKeys, randomBytes, sealFrame, sessionKeys, toB64url, tokenHash } from "./mobile-crypto";
import { MAX_HTTP_BODY_BYTES, RelayLink, realTimers, relayRequest, type FetchLike, type LinkDown, type Timers } from "./relay-link";

const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

let server: LoopbackRecorder | null = null;
let relay: MockRelay;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) c();
  await server?.close();
  server = null;
});

async function startRelay(): Promise<string> {
  relay = createMockRelay();
  server = await startLoopbackRecorder((r) => relay.http(r), (r, s, h) => relay.upgrade(r, s, h));
  return server.url("");
}

/** 记下桥往主线程说的所有话。 */
function recorder() {
  const log = {
    statuses: [] as BridgeStatus[],
    needState: 0,
    paired: null as StoredPairing | null,
    unpaired: 0,
    peerSeq: 0,
    answers: [] as { reqId: string; questionId: number; text: string }[],
    sends: [] as { reqId: string; sessionId: string; text: string }[],
    audits: [] as { summary: string; outcome: string }[],
    pushLimits: null as PushLimits | null,
  };
  const out: BridgeOut = {
    status: (s) => log.statuses.push(s),
    needState: () => log.needState++,
    paired: (p) => (log.paired = p),
    unpaired: () => log.unpaired++,
    orphanCleared: () => {},
    pushLimits: (l) => (log.pushLimits = structuredClone(l)),
    peerSeq: (n) => (log.peerSeq = n),
    answer: (reqId, questionId, text) => log.answers.push({ reqId, questionId, text }),
    send: (reqId, sessionId, text) => log.sends.push({ reqId, sessionId, text }),
    audit: (a) => log.audits.push({ summary: a.summary, outcome: a.outcome }),
    log: () => {},
  };
  return { log, out, last: () => log.statuses.at(-1)! };
}

/** 一部手机：扫二维码、配对、之后用设备密钥收发。 */
class Phone {
  readonly kp = newKeyPair();
  readonly token = toB64url(randomBytes(32));
  link: RelayLink | null = null;
  inbox: Envelope[] = [];
  downs: LinkDown[] = [];
  open = false;
  private seq = 0;
  keys: { send: Uint8Array; recv: Uint8Array } | null = null;
  pair: ReturnType<typeof pairKeys> | null = null;

  constructor(private readonly relayUrl: string) {}

  connect(room: string, hello: Record<string, unknown>): Promise<void> {
    this.link?.stop();
    this.open = false;
    this.link = new RelayLink({
      relay: this.relayUrl, room, hello: { t: "hello", v: 1, role: "phone", ...hello }, random: () => 0,
      events: {
        connecting: () => {},
        open: () => (this.open = true),
        down: (d) => {
          this.open = false;
          this.downs.push(d);
        },
        frame: (f) => this.frame(f),
      },
    });
    cleanups.push(() => this.link?.stop());
    this.link.start();
    return until(() => this.open);
  }

  private frame(f: RelayFrame): void {
    if (f.t !== "m") return;
    const key = f.k === "pair" ? this.pair?.d2p : this.keys?.recv;
    if (!key) return;
    const x = openFrame(key, f);
    if (x) this.inbox.push(x as Envelope);
  }

  room = "";

  /** 配好以后再连（app 重新打开、断线重连）：用自己的 token。 */
  reconnect(): Promise<void> {
    return this.connect(this.room, { token: this.token });
  }

  async scan(uri: string, name = "iPhone", o: { ts?: number } = {}): Promise<void> {
    const inv = parsePairUri(uri)!;
    this.room = inv.room;
    this.pair = pairKeys(fromB64url(inv.ps));
    this.keys = sessionKeys("phone", this.kp.secretKey, fromB64url(inv.pk), fromB64url(inv.room));
    await this.connect(inv.room, { pairToken: toB64url(this.pair.pairToken), phoneTokenHash: tokenHash(fromB64url(this.token)) });
    this.sendRaw(this.pair.p2d, "pair", "pair_request", { phonePk: toB64url(this.kp.publicKey), phoneName: name, app: "test" }, o);
  }

  frameFor<T extends MessageType>(key: Uint8Array, k: DataFrame["k"], type: T, body: MessageBodies[T], o: { seq?: number; ts?: number } = {}): DataFrame {
    this.seq = o.seq ?? Math.max(this.seq + 1, Date.now() * 1000);
    return sealFrame(key, k, { v: MOBILE_PROTOCOL_VERSION, type, seq: this.seq, ts: o.ts ?? Date.now(), body });
  }

  sendRaw<T extends MessageType>(key: Uint8Array, k: DataFrame["k"], type: T, body: MessageBodies[T], o: { seq?: number; ts?: number } = {}): DataFrame {
    const f = this.frameFor(key, k, type, body, o);
    expect(this.link!.send(f)).toBe(true);
    return f;
  }

  send<T extends MessageType>(type: T, body: MessageBodies[T], o: { seq?: number; ts?: number } = {}): DataFrame {
    return this.sendRaw(this.keys!.send, "session", type, body, o);
  }

  of<T extends MessageType>(type: T): Envelope<T>[] {
    return this.inbox.filter((e) => e.type === type) as Envelope<T>[];
  }
}

async function pairedBridge(o: { net?: BridgeNet; timers?: Timers } = {}) {
  const url = await startRelay();
  const r = recorder();
  const bridge = new MobileBridge(r.out, o.net ?? realNet, o.timers ?? realTimers);
  cleanups.push(() => bridge.stop());
  bridge.start({ relay: url, desktopName: "Mac", pairing: null, peerSeq: 0, orphans: [], pushLimits: null });
  const begun = await bridge.beginPairing();
  if (!begun.ok) throw new Error(`pairing did not start: ${begun.problem}`);
  await until(() => r.last().link === "online");
  const phone = new Phone(url);
  await phone.scan(begun.uri);
  await until(() => r.log.paired !== null && phone.of("pair_accept").length === 1);
  await until(() => r.last().peer);
  return { url, r, bridge, phone, uri: begun.uri };
}

describe("pairing over the mock relay", () => {
  it("creates a room, accepts the phone's pair_request, stores the pairing and tells the phone the desktop's name", async () => {
    const { r, phone, uri } = await pairedBridge();
    const inv = parsePairUri(uri)!;
    expect(inv.exp).toBeGreaterThan(Date.now());
    expect(inv.exp).toBeLessThanOrEqual(Date.now() + PAIRING_TTL_MS);
    expect(phone.of("pair_accept")[0]!.body).toEqual({ desktopName: "Mac" });
    expect(r.log.paired).toMatchObject({ room: inv.room, phoneName: "iPhone", phonePk: toB64url(phone.kp.publicKey) });
    expect(r.last()).toMatchObject({ pairing: null, paired: { phoneName: "iPhone" }, peer: true });
    // 配好了马上要一份 state
    expect(r.log.needState).toBeGreaterThan(0);
    // 中转那里：配对码用掉了，房间记下了手机的 token
    const room = relay.rooms.get(inv.room)!;
    expect(room.pairUsed).toBe(true);
    expect(room.phoneTokenHash).toBe(tokenHash(fromB64url(phone.token)));
  });

  it("the relay only ever sees ciphertext", async () => {
    const { phone } = await pairedBridge();
    phone.send("answer", { reqId: "r1", questionId: 7, text: "SECRET-ANSWER" });
    await until(() => relay.forwarded.length >= 3);
    for (const f of relay.forwarded) {
      expect(f.text).not.toContain("SECRET-ANSWER");
      expect(f.text).not.toContain("iPhone");
      expect(f.text).not.toContain("Mac");
    }
  });

  it("a second scan of the same code is refused by the relay", async () => {
    const { url, uri } = await pairedBridge();
    const other = new Phone(url);
    await expect(other.scan(uri)).rejects.toThrow(/timed out/);
    expect(other.downs[0]).toMatchObject({ action: "stop", error: "pairing_used" });
  });

  it("a stale pair_request gets pair_reject, then the room is deleted and pairing ends", async () => {
    const url = await startRelay();
    const r = recorder();
    const bridge = new MobileBridge(r.out);
    cleanups.push(() => bridge.stop());
    bridge.start({ relay: url, desktopName: "Mac", pairing: null, peerSeq: 0, orphans: [], pushLimits: null });
    const begun = await bridge.beginPairing();
    if (!begun.ok) throw new Error(begun.problem);
    const phone = new Phone(url);
    await phone.scan(begun.uri, "iPhone", { ts: Date.now() - 3_600_000 });
    await until(() => phone.of("pair_reject").length === 1);
    expect(phone.of("pair_reject")[0]!.body).toEqual({ reason: "expired" });
    await until(() => relay.rooms.size === 0);
    expect(r.log.paired).toBeNull();
    expect(r.last()).toMatchObject({ pairing: null, paired: null, problem: "pairing_failed" });
  });

  it("refuses to pair a second phone while one is paired", async () => {
    const { bridge } = await pairedBridge();
    expect(await bridge.beginPairing()).toEqual({ ok: false, problem: "paired" });
  });

  it("with no relay configured, pairing says so and makes no request", async () => {
    const r = recorder();
    let requests = 0;
    const bridge = new MobileBridge(r.out, { ...realNet, request: async () => (requests++, { ok: true, status: 200, body: null }) });
    bridge.start({ relay: "", desktopName: "Mac", pairing: null, peerSeq: 0, orphans: [], pushLimits: null });
    expect(await bridge.beginPairing()).toEqual({ ok: false, problem: "no_relay" });
    expect(requests).toBe(0);
  });

  it("a pairing code that expires deletes the room", async () => {
    const url = await startRelay();
    const r = recorder();
    let fire: (() => void) | null = null;
    const timers: Timers = {
      set: (fn, ms) => (ms === PAIRING_TTL_MS ? ((fire = fn), "ttl") : realTimers.set(fn, ms)),
      clear: (t) => (t === "ttl" ? (fire = null) : realTimers.clear(t)),
      now: () => Date.now(),
    };
    const bridge = new MobileBridge(r.out, realNet, timers);
    cleanups.push(() => bridge.stop());
    bridge.start({ relay: url, desktopName: "Mac", pairing: null, peerSeq: 0, orphans: [], pushLimits: null });
    const begun = await bridge.beginPairing();
    expect(begun.ok).toBe(true);
    expect(relay.rooms.size).toBe(1);
    fire!();
    await until(() => relay.rooms.size === 0);
    expect(r.last()).toMatchObject({ pairing: null, problem: "pairing_expired", link: "off" });
  });
});

describe("messages after pairing", () => {
  it("decrypts answer and send and hands them to the main thread; sync asks for state", async () => {
    const { r, phone } = await pairedBridge();
    const before = r.log.needState;
    phone.send("answer", { reqId: "a1", questionId: 42, text: "yes" });
    phone.send("send", { reqId: "s1", sessionId: "sess-1", text: "please rebase" });
    phone.send("sync", {});
    await until(() => r.log.sends.length === 1 && r.log.needState > before);
    expect(r.log.answers).toEqual([{ reqId: "a1", questionId: 42, text: "yes" }]);
    expect(r.log.sends).toEqual([{ reqId: "s1", sessionId: "sess-1", text: "please rebase" }]);
    expect(r.log.peerSeq).toBeGreaterThan(0);
  });

  it("encrypts state and results for the phone", async () => {
    const { bridge, phone } = await pairedBridge();
    const state = { at: 1, questions: [], now: { counts: { running: 0, needsYou: 0, stuck: 0 }, rows: [], truncated: false } };
    expect(bridge.state(state)).toBe(true);
    bridge.answerResult("a1", false, "already_answered");
    bridge.sendResult("s1", true, undefined, "queued");
    await until(() => phone.of("send_result").length === 1);
    expect(phone.of("state")[0]!.body).toEqual(state);
    expect(phone.of("answer_result")[0]!.body).toEqual({ reqId: "a1", ok: false, reason: "already_answered" });
    expect(phone.of("send_result")[0]!.body).toEqual({ reqId: "s1", ok: true, delivery: "queued" });
  });

  it("rejects a replayed frame, an old seq and a stale timestamp without acting on them", async () => {
    const { r, phone } = await pairedBridge();
    const f = phone.send("answer", { reqId: "a1", questionId: 1, text: "first" });
    await until(() => r.log.answers.length === 1);
    // 原样重放同一帧
    expect(phone.link!.send(f)).toBe(true);
    // seq 更小的新帧
    phone.send("answer", { reqId: "a2", questionId: 1, text: "older seq" }, { seq: 5 });
    // 时间戳差了一小时
    phone.send("answer", { reqId: "a3", questionId: 1, text: "stale" }, { seq: Date.now() * 1000 + 10_000_000, ts: Date.now() - 3_600_000 });
    // 一条正常的，证明前面的都处理完了
    phone.send("answer", { reqId: "a4", questionId: 1, text: "fresh" }, { seq: Date.now() * 1000 + 20_000_000 });
    await until(() => r.log.answers.length === 2);
    expect(r.log.answers.map((a) => a.reqId)).toEqual(["a1", "a4"]);
  });

  it("drops a frame sealed with the wrong key, and a pair_request after pairing", async () => {
    const { r, phone } = await pairedBridge();
    phone.sendRaw(randomBytes(32), "session", "answer", { reqId: "x", questionId: 1, text: "forged" });
    phone.sendRaw(phone.pair!.p2d, "pair", "pair_request", { phonePk: toB64url(newKeyPair().publicKey), phoneName: "Evil", app: "x" });
    phone.send("answer", { reqId: "ok", questionId: 1, text: "real" });
    await until(() => r.log.answers.length === 1);
    expect(r.log.answers[0]!.reqId).toBe("ok");
    expect(r.log.paired!.phoneName).toBe("iPhone");
  });

  it("malformed frames pass the replay check before getting a reply: a replayed or stale one gets nothing", async () => {
    const { r, phone } = await pairedBridge();
    const bad = phone.send("send", { reqId: "s1", sessionId: "x", text: "y".repeat(5000) });
    await until(() => phone.of("send_result").length === 1);
    // 中转原样重放同一帧：不再回
    expect(phone.link!.send(bad)).toBe(true);
    // 太旧的（ts 超过 10 分钟）、seq 不比记下的大的：不回
    phone.send("send", { reqId: "s2", sessionId: "x", text: "y".repeat(5000) }, { ts: Date.now() - 11 * 60_000 });
    phone.send("send", { reqId: "s3", sessionId: "x", text: "y".repeat(5000) }, { seq: 1 });
    // seq、ts 本身不对的：不回
    const noSeq = sealFrame(phone.keys!.send, "session", { v: MOBILE_PROTOCOL_VERSION, type: "send", ts: Date.now(), body: { reqId: "s4", sessionId: "x", text: "" } } as unknown as Envelope);
    expect(phone.link!.send(noSeq)).toBe(true);
    // 一条正常的，证明前面的都处理完了
    phone.send("answer", { reqId: "a1", questionId: 1, text: "fine" });
    await until(() => r.log.answers.length === 1);
    await new Promise((res) => setTimeout(res, 100));
    expect(phone.of("send_result").map((e) => e.body.reqId)).toEqual(["s1"]);
    expect(phone.of("error")).toEqual([]);
  });

  it("answers a too-long send with send_result too_long instead of passing it on", async () => {
    const { r, phone } = await pairedBridge();
    phone.send("send", { reqId: "s1", sessionId: "x", text: "y".repeat(5000) });
    await until(() => phone.of("send_result").length === 1);
    expect(phone.of("send_result")[0]!.body).toEqual({ reqId: "s1", ok: false, reason: "too_long" });
    expect(r.log.sends).toEqual([]);
  });

  it("restarting with the stored pairing reconnects and keeps rejecting old seqs", async () => {
    const { url, r, bridge, phone } = await pairedBridge();
    phone.send("answer", { reqId: "a1", questionId: 1, text: "x" });
    await until(() => r.log.answers.length === 1);
    const seq = r.log.peerSeq;
    bridge.stop();
    const r2 = recorder();
    const again = new MobileBridge(r2.out);
    cleanups.push(() => again.stop());
    again.start({ relay: url, desktopName: "Mac", pairing: r.log.paired, peerSeq: seq, orphans: [], pushLimits: null });
    await until(() => r2.last().link === "online" && r2.last().peer);
    phone.send("answer", { reqId: "old", questionId: 1, text: "x" }, { seq });
    phone.send("answer", { reqId: "new", questionId: 1, text: "x" }, { seq: seq + 1 });
    await until(() => r2.log.answers.length === 1);
    expect(r2.log.answers[0]!.reqId).toBe("new");
  });
});

describe("unpairing", () => {
  it("from the desktop: tells the phone, deletes the room and forgets the pairing", async () => {
    const { r, bridge, phone, uri } = await pairedBridge();
    await bridge.unpair();
    await until(() => phone.of("unpair").length === 1);
    expect(relay.rooms.has(parsePairUri(uri)!.room)).toBe(false);
    expect(r.log.unpaired).toBe(1);
    expect(r.last()).toMatchObject({ paired: null, link: "off", problem: null });
  });

  it("from the phone: forgets the pairing and deletes the room", async () => {
    const { r, phone, uri } = await pairedBridge();
    phone.send("unpair", {});
    await until(() => r.log.unpaired === 1);
    await until(() => !relay.rooms.has(parsePairUri(uri)!.room));
    expect(r.last()).toMatchObject({ paired: null, problem: "unpaired_remotely" });
  });

  it("a room deleted on the relay counts as unpaired", async () => {
    const { r, uri } = await pairedBridge();
    const room = parsePairUri(uri)!.room;
    const token = relay.rooms.get(room)!;
    expect(token).toBeTruthy();
    relay.rooms.delete(room);
    relay.dropAll(4004);
    await until(() => r.log.unpaired === 1);
    expect(r.last()).toMatchObject({ paired: null, problem: "unpaired_remotely" });
  });
});

describe("the relay going away", () => {
  it("a dropped connection only changes the bridge status; it reconnects when the relay is back", async () => {
    const { r, phone } = await pairedBridge();
    relay.down = true;
    relay.dropAll(1012);
    await until(() => r.last().link === "retrying");
    expect(r.last().problem).toBe("relay_unreachable");
    expect(r.last().retryAt).toBeGreaterThan(Date.now() - 1);
    relay.down = false;
    await until(() => r.last().link === "online", 8000);
    // 手机用配对码连的那条已经被中转拒了（码只能用一次）：app 会换成自己的 token 重连
    await phone.reconnect();
    await until(() => r.last().peer, 8000);
    phone.send("answer", { reqId: "after", questionId: 1, text: "x" });
    await until(() => r.log.answers.length === 1);
  }, 20_000);

  it("pairing while the relay is down fails cleanly", async () => {
    const url = await startRelay();
    relay.down = true;
    const r = recorder();
    const bridge = new MobileBridge(r.out);
    bridge.start({ relay: url, desktopName: "Mac", pairing: null, peerSeq: 0, orphans: [], pushLimits: null });
    expect(await bridge.beginPairing()).toEqual({ ok: false, problem: "relay_unreachable" });
    expect(r.log.audits.at(-1)).toEqual({ summary: "create room", outcome: "failed" });
  });

  it("a relay that does not support our protocol version stops the bridge with an upgrade hint, no reconnect loop", async () => {
    const { r } = await pairedBridge();
    relay.maxVersion = 0;
    relay.dropAll(1012);
    await until(() => r.last().link === "stopped", 5000);
    expect(r.last().problem).toBe("upgrade_needed");
    const connects = r.log.audits.filter((a) => a.summary === "connect").length;
    await new Promise((res) => setTimeout(res, 1500));
    expect(r.log.audits.filter((a) => a.summary === "connect").length).toBe(connects);
  });

  it("an exhausted quota waits at least 15 minutes before trying again", async () => {
    const { r } = await pairedBridge();
    relay.quota = true;
    relay.dropAll(1012);
    await until(() => r.last().link === "retrying" && r.last().problem === "quota", 5000);
    expect(r.last().retryAt! - Date.now()).toBeGreaterThan(14 * 60_000);
  });

  it("a quota that runs out for a month still waits (capped at a day), never retries at once", async () => {
    const { r } = await pairedBridge();
    relay.quota = true;
    relay.quotaRetryAfter = 31 * 86_400; // 超过 setTimeout 的上限（约 24.8 天）会被 Node 当成 1 毫秒
    relay.dropAll(1012);
    await until(() => r.last().link === "retrying" && r.last().problem === "quota", 5000);
    const wait = r.last().retryAt! - Date.now();
    expect(wait).toBeGreaterThan(23 * 3600_000);
    expect(wait).toBeLessThanOrEqual(MAX_RETRY_AFTER_S * 1000);
    const connects = r.log.audits.filter((a) => a.summary === "connect").length;
    await new Promise((res) => setTimeout(res, 300));
    expect(r.log.audits.filter((a) => a.summary === "connect").length).toBe(connects);
  });

  it("nothing listening at all: the bridge keeps retrying and never throws", async () => {
    const url = await startRelay();
    const r = recorder();
    const bridge = new MobileBridge(r.out);
    cleanups.push(() => bridge.stop());
    const pairing: StoredPairing = {
      relay: url, room: toB64url(randomBytes(16)), deskSk: toB64url(newKeyPair().secretKey), deskToken: toB64url(randomBytes(32)),
      phonePk: toB64url(newKeyPair().publicKey), phoneName: "x", pairedAt: 1,
    };
    await server!.close();
    server = null;
    bridge.start({ relay: url, desktopName: "Mac", pairing, peerSeq: 0, orphans: [], pushLimits: null });
    await until(() => r.last().link === "retrying");
    expect(r.last().problem).toBe("relay_unreachable");
  });
});

describe("push", () => {
  it("pushes only while the phone is offline, once per kind per 5 minutes, at most 12 an hour", async () => {
    let now = Date.now();
    const timers: Timers = { ...realTimers, now: () => now };
    const { r, bridge, phone } = await pairedBridge({ timers });
    const ev = { kind: "ask" as const, title: "Shipherd", body: "A session asks you" };
    expect(await bridge.push(ev)).toBe("skipped"); // 手机在线
    phone.link!.stop();
    await until(() => !r.last().peer);
    expect(await bridge.push(ev)).toBe("sent");
    expect(await bridge.push(ev)).toBe("skipped"); // 同一种 5 分钟内
    expect(await bridge.push({ ...ev, kind: "ci_failed" })).toBe("sent");
    expect(relay.pushes.map((p) => p.kind)).toEqual(["ask", "ci_failed"]);
    // 三种轮着来、每种隔够 5 分钟：一小时里最多还是 12 条
    const start = now;
    const kinds = ["ask", "ci_failed", "mergeable"] as const;
    let sent = 2;
    for (let i = 0; now + 100_000 - start < 60 * 60_000; i++) {
      now += 100_000;
      if ((await bridge.push({ ...ev, kind: kinds[i % 3]! })) === "sent") sent++;
    }
    expect(sent).toBe(PUSH_PER_HOUR);
    // 一小时过去以后又能推
    now = start + 60 * 60_000 + 1;
    expect(await bridge.push({ ...ev, kind: "mergeable" })).toBe("sent");
    expect(r.log.audits.filter((a) => a.summary.startsWith("push")).length).toBe(relay.pushes.length);
  });

  it("does not push when nothing is paired, and cuts long text", async () => {
    const r = recorder();
    const bridge = new MobileBridge(r.out);
    expect(await bridge.push({ kind: "ask", title: "x", body: "y" })).toBe("skipped");
    const { bridge: b, phone, r: r2 } = await pairedBridge();
    phone.link!.stop();
    await until(() => !r2.last().peer);
    expect(await b.push({ kind: "mergeable", title: "t".repeat(100), body: "b".repeat(500) })).toBe("sent");
    expect(relay.pushes[0]!.title.length).toBe(64);
    expect(relay.pushes[0]!.body.length).toBe(160);
  });

  it("the push limits outlive the worker: a restart keeps waiting out a 429 and the 5-minute gap", async () => {
    const { r, bridge, phone } = await pairedBridge();
    phone.link!.stop();
    await until(() => !r.last().peer);
    expect(await bridge.push({ kind: "ask", title: "t", body: "b" })).toBe("sent");
    expect(r.log.pushLimits).toMatchObject({ at: { ask: expect.any(Number) }, hour: [expect.any(Number)] });
    relay.quota = true;
    expect(await bridge.push({ kind: "ci_failed", title: "t", body: "b" })).toBe("failed");
    expect(r.log.pushLimits!.blockedUntil).toBeGreaterThan(Date.now() + 14 * 60_000);
    relay.quota = false;
    // 同一个配对、记下的限流交给新起的桥：429 的等待和同一种 5 分钟的间隔都还在。
    const pairing = r.log.paired!;
    const limits = r.log.pushLimits!;
    bridge.stop();
    const r2 = recorder();
    const again = new MobileBridge(r2.out);
    cleanups.push(() => again.stop());
    again.start({ relay: pairing.relay, desktopName: "Mac", pairing, peerSeq: r.log.peerSeq, orphans: [], pushLimits: limits });
    await until(() => r2.last().link === "online");
    expect(await again.push({ kind: "mergeable", title: "t", body: "b" })).toBe("skipped");
    expect(parsePushLimits(JSON.stringify(limits))).toEqual(limits);
    expect(parsePushLimits("{\"blockedUntil\":\"x\"}")).toBeNull();
  });

  it("a bare 404 (no push route yet, a proxy page) fails the push but keeps the pairing; only room_not_found forgets it", async () => {
    const { r, bridge, phone } = await pairedBridge();
    phone.link!.stop();
    await until(() => !r.last().peer);
    server!.handle((req) => (req.url.endsWith("/push") ? { status: 404, raw: "<html>Not Found</html>", headers: { "content-type": "text/html" } } : relay.http(req)));
    expect(await bridge.push({ kind: "ask", title: "t", body: "b" })).toBe("failed");
    expect(r.log.unpaired).toBe(0);
    expect(r.last().paired).not.toBeNull();
    server!.handle((req) => (req.url.endsWith("/push") ? { status: 404, raw: JSON.stringify({ error: "room_not_found" }) } : relay.http(req)));
    expect(await bridge.push({ kind: "ci_failed", title: "t", body: "b" })).toBe("failed");
    expect(r.log.unpaired).toBe(1);
  });
});

describe("audit", () => {
  it("state frames are rolled into one line a minute and one at the end of a connection; results stay one line each (review 3)", async () => {
    let minute: (() => void) | null = null;
    const timers: Timers = {
      now: () => Date.now(),
      set: (fn, ms) => (ms === STATE_AUDIT_EVERY_MS ? ((minute = fn), "minute") : realTimers.set(fn, ms)),
      clear: (t) => (t === "minute" ? (minute = null) : realTimers.clear(t)),
    };
    const { r, bridge } = await pairedBridge({ timers });
    const state = { at: 1, questions: [], now: { counts: { running: 0, needsYou: 0, stuck: 0 }, rows: [], truncated: false } };
    const before = r.log.audits.length;
    for (let i = 0; i < 50; i++) expect(bridge.state({ ...state, at: i })).toBe(true);
    bridge.answerResult("a", true);
    const strip = (a: { summary: string }) => a.summary.replace(/ \(\d+ bytes\)/, "");
    expect(r.log.audits.slice(before).map(strip)).toEqual(["send answer_result"]);
    expect(minute).not.toBeNull();
    minute!();
    expect(r.log.audits.at(-1)!.summary).toMatch(/^send state ×50 \(\d+ bytes\)$/);
    bridge.state(state);
    bridge.state(state);
    bridge.stop();
    const states = r.log.audits.filter((a) => a.summary.startsWith("send state"));
    expect(states.map(strip)).toEqual(["send state ×50", "send state ×2"]);
    expect(minute).toBeNull();
  });

  it("every outgoing frame and HTTP request is audited", async () => {
    const { r, bridge } = await pairedBridge();
    bridge.answerResult("a", true);
    await bridge.unpair();
    const s = r.log.audits.map((a) => a.summary.replace(/ \(\d+ bytes\)/, ""));
    expect(s).toEqual(expect.arrayContaining(["create room", "connect", "send pair_accept", "send answer_result", "send unpair", "delete room"]));
  });
});

describe("relayRequest", () => {
  it("maps statuses and errors without throwing", async () => {
    const url = await startRelay();
    expect(await relayRequest(url, "GET", "/v1/health")).toMatchObject({ ok: true, body: { ok: true } });
    expect(await relayRequest(url, "DELETE", `/v1/rooms/${toB64url(randomBytes(16))}`, { token: toB64url(randomBytes(32)) })).toMatchObject({ ok: false, status: 404, error: "room_not_found" });
    relay.quota = true;
    expect(await relayRequest(url, "GET", "/v1/health")).toMatchObject({ ok: false, status: 429, error: "quota_exceeded", retryAfter: 900 });
    server!.handle(() => ({ delayMs: 500 }));
    expect(await relayRequest(url, "GET", "/v1/health", { timeoutMs: 50 })).toMatchObject({ ok: false, status: null, error: "timeout" });
    // 只有正文说 room_not_found 才算房间没了；光秃秃的 404 是 internal。retryAfter 最多一天。
    server!.handle(() => ({ status: 404, raw: "<html>nope</html>" }));
    expect(await relayRequest(url, "GET", "/v1/health")).toMatchObject({ ok: false, status: 404, error: "internal" });
    server!.handle(() => ({ status: 429, raw: "", headers: { "retry-after": String(40 * 86_400) } }));
    expect(await relayRequest(url, "GET", "/v1/health")).toMatchObject({ ok: false, status: 429, error: "rate_limited", retryAfter: MAX_RETRY_AFTER_S });
    await server!.close();
    server = null;
    expect(await relayRequest(url, "GET", "/v1/health")).toMatchObject({ ok: false, status: null, error: "network" });
  });

  it("reads at most MAX_HTTP_BODY_BYTES of a reply (review 7)", async () => {
    const url = await startRelay();
    // content-length 说太大：不读正文
    server!.handle(() => ({ status: 200, raw: JSON.stringify({ ok: true, pad: "x".repeat(MAX_HTTP_BODY_BYTES) }) }));
    expect(await relayRequest(url, "GET", "/v1/health")).toMatchObject({ ok: false, status: 200, error: "internal" });
    // 没有 content-length、一块一块地来：读到上限就停、取消剩下的
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(16 * 1024).fill(32);
    const fetchStream: FetchLike = async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => {
        throw new Error("should not read the whole body");
      },
      body: new ReadableStream<Uint8Array>({
        pull: (c) => void (pulled++, c.enqueue(chunk)),
        cancel: () => void (cancelled = true),
      }, { highWaterMark: 0 }),
    });
    expect(await relayRequest("https://relay.example.com", "GET", "/v1/health", { fetch: fetchStream })).toMatchObject({ ok: false, error: "internal" });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(MAX_HTTP_BODY_BYTES / chunk.byteLength + 2);
    // 上限以内照常
    const small: FetchLike = async () => ({ status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' });
    expect(await relayRequest("https://relay.example.com", "GET", "/v1/health", { fetch: small })).toMatchObject({ ok: true, body: { ok: true } });
  });
});

describe("RelayLink frame size (review 7)", () => {
  it("drops incoming WebSocket messages over MAX_FRAME_BYTES without parsing them", () => {
    let sock: { onopen: ((e: unknown) => void) | null; onmessage: ((e: { data: unknown }) => void) | null } | null = null;
    const frames: RelayFrame[] = [];
    const link = new RelayLink({
      relay: "https://relay.example.com", room: "r".repeat(22), hello: { t: "hello", v: 1, role: "desktop", token: "t" },
      events: { connecting: () => {}, open: () => {}, down: () => {}, frame: (f) => frames.push(f) },
      ws: () => {
        const s = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => {} };
        sock = s;
        return s;
      },
    });
    cleanups.push(() => link.stop());
    link.start();
    sock!.onopen?.({});
    sock!.onmessage?.({ data: JSON.stringify({ t: "welcome", v: 1, peer: false }) });
    const parse = vi.spyOn(JSON, "parse");
    const big = JSON.stringify({ t: "peer", online: true, pad: "x".repeat(MAX_FRAME_BYTES) });
    sock!.onmessage?.({ data: big });
    // 字符数没超、字节数超了（多字节字符）
    sock!.onmessage?.({ data: JSON.stringify({ t: "peer", online: true, pad: "汉".repeat(Math.ceil(MAX_FRAME_BYTES / 3)) }) });
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    expect(frames).toEqual([]);
    sock!.onmessage?.({ data: JSON.stringify({ t: "peer", online: true }) });
    expect(frames).toEqual([{ t: "peer", online: true }]);
  });
});
