// 手机桥主线程那一层（BTL-302）：关着时没有线程、没有网络；开着时经 worker（这里是同进程里的替身，消息照样 structuredClone）连本机的假中转。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startLoopbackRecorder, type LoopbackRecorder } from "../testing/loopback-recorder";
import { createMockRelay, type MockRelay } from "../testing/mock-relay";
import { fakeSecretBox } from "../testing/fake-secret-box";
import { MOBILE_PROTOCOL_VERSION, parsePairUri, type DataFrame, type Envelope, type MessageBodies, type MessageType, type MobileState, type RelayFrame } from "../../shared/mobile-protocol";
import type { MobileBridgeView } from "../../shared/mobile-bridge";
import { serveMobileBridge } from "./bridge-worker";
import { fromB64url, newKeyPair, openFrame, pairKeys, randomBytes, sealFrame, sessionKeys, toB64url, tokenHash } from "./mobile-crypto";
import { MobileHost, ORPHAN_SECRET, PAIRING_SECRET, type MobileHostDeps } from "./mobile-host";
import { RelayLink } from "./relay-link";
import type { BridgeWorkerLike, FromWorker, ToWorker } from "./worker-messages";

const until = async (cond: () => boolean, ms = 4000): Promise<void> => {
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
  vi.unstubAllGlobals();
  await server?.close();
  server = null;
});

async function startRelay(): Promise<string> {
  relay = createMockRelay();
  server = await startLoopbackRecorder((r) => relay.http(r), (r, s, h) => relay.upgrade(r, s, h));
  return server.url("");
}

/** 同进程里的 worker 替身：两边的消息都 structuredClone、异步送达，和真的 worker 一样；kill 模拟崩溃。 */
function inProcessWorker() {
  const host: { message: ((m: FromWorker) => void)[]; exit: ((c: number) => void)[] } = { message: [], exit: [] };
  const inside: ((m: ToWorker) => void)[] = [];
  let alive = true;
  const bridge = serveMobileBridge({
    postMessage: (m) => queueMicrotask(() => alive && host.message.forEach((f) => f(structuredClone(m)))),
    on: (_e, fn) => inside.push(fn),
  });
  const w: BridgeWorkerLike & { kill(): void } = {
    postMessage: (m) => queueMicrotask(() => alive && inside.forEach((f) => f(structuredClone(m)))),
    on: ((e: string, fn: never) => {
      if (e === "message") host.message.push(fn);
      if (e === "exit") host.exit.push(fn);
    }) as BridgeWorkerLike["on"],
    terminate: async () => {
      bridge.stop();
      alive = false;
      return 0;
    },
    kill: () => {
      bridge.stop();
      alive = false;
      host.exit.forEach((f) => f(1));
    },
  };
  cleanups.push(() => bridge.stop());
  return w;
}

const STATE = (rows: string[] = ["sess-1"], questions = 1): MobileState => ({
  at: Date.now(),
  questions: Array.from({ length: questions }, (_, i) => ({ id: i + 1, sessionId: "sess-1", who: "BTL-1", ticket: "BTL-1", title: null, question: "Ship it?", context: null, options: ["yes", "no"], askedAt: 1 })),
  now: { counts: { running: 0, needsYou: questions, stuck: 0 }, rows: rows.map((sessionId) => ({ sessionId, who: "BTL-1", ticket: "BTL-1", title: null, epic: null, status: "idle", needsYou: null, questions: 0, prs: [] })), truncated: false },
});

/** 测试里自己说话、自己退出的 worker。 */
function fakeWorker() {
  const fns: Record<string, ((x: never) => void)[]> = {};
  const w: BridgeWorkerLike & { say(m: FromWorker): void; exit(code: number): void } = {
    postMessage: () => {},
    on: ((e: string, fn: never) => void (fns[e] ??= []).push(fn)) as BridgeWorkerLike["on"],
    terminate: async () => 0,
    say: (m) => (fns.message ?? []).forEach((f) => f(m as never)),
    exit: (code) => (fns.exit ?? []).forEach((f) => f(code as never)),
  };
  return w;
}

function makeHost(o: { allowed?: boolean; enabled?: boolean; relay?: string; spawn?: () => BridgeWorkerLike; now?: () => number; setTimer?: MobileHostDeps["setTimer"] } = {}) {
  const settings = new Map<string, string>([["mobileBridge", o.enabled ? "1" : "0"], ["mobileRelayUrl", o.relay ?? ""], ["mobilePeerSeq", "0"]]);
  const secrets = new Map<string, Uint8Array>();
  const box = fakeSecretBox();
  const calls = { spawn: 0, answers: [] as [number, string][], sends: [] as [string, string][], audits: [] as string[], views: [] as MobileBridgeView[], built: 0, logs: [] as string[], counted: 0 };
  let state = STATE();
  let answerOutcome: ReturnType<MobileHostDeps["answer"]> = "ok";
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const workers: ReturnType<typeof inProcessWorker>[] = [];
  const deps: MobileHostDeps = {
    allowed: o.allowed ?? true,
    spawn: () => {
      calls.spawn++;
      if (o.spawn) return o.spawn();
      const w = inProcessWorker();
      workers.push(w);
      return w;
    },
    settings: { get: (k) => settings.get(k) ?? "", set: (k, v) => void settings.set(k, v) },
    secrets: { get: (k) => secrets.get(k) ?? null, set: (k, v) => void secrets.set(k, v), delete: (k) => void secrets.delete(k) },
    box,
    desktopName: () => "Mac",
    buildState: () => (calls.built++, state),
    questionCount: () => (calls.counted++, state.questions.length),
    answer: (id, text) => (calls.answers.push([id, text]), answerOutcome),
    send: (sid, text) => (calls.sends.push([sid, text]), { ok: true, delivery: "queued" }),
    audit: (a) => calls.audits.push(a.summary),
    emit: (v) => calls.views.push(v),
    pushText: (kind, n) => ({ title: "Shipherd", body: `${kind}:${n}` }),
    log: (m) => calls.logs.push(m),
    now: o.now ?? (() => Date.now()),
    setTimer: o.setTimer ?? ((_n, fn, ms) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
      return t;
    }),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  };
  const host = new MobileHost(deps);
  cleanups.push(() => {
    host.dispose();
    for (const t of timers) clearTimeout(t);
  });
  return {
    host, settings, secrets, box, calls, workers,
    setState: (s: MobileState) => (state = s),
    setAnswer: (r: typeof answerOutcome) => (answerOutcome = r),
    last: () => calls.views.at(-1),
  };
}

/** 一部手机（只用 RelayLink 和加解密）。 */
class Phone {
  readonly kp = newKeyPair();
  readonly token = toB64url(randomBytes(32));
  link: RelayLink | null = null;
  inbox: Envelope[] = [];
  open = false;
  keys: { send: Uint8Array; recv: Uint8Array } | null = null;
  pair: ReturnType<typeof pairKeys> | null = null;
  private seq = 0;

  constructor(private readonly relayUrl: string) {}

  async scan(uri: string): Promise<void> {
    const inv = parsePairUri(uri)!;
    this.pair = pairKeys(fromB64url(inv.ps));
    this.keys = sessionKeys("phone", this.kp.secretKey, fromB64url(inv.pk), fromB64url(inv.room));
    this.link = new RelayLink({
      relay: this.relayUrl, room: inv.room,
      hello: { t: "hello", v: 1, role: "phone", pairToken: toB64url(this.pair.pairToken), phoneTokenHash: tokenHash(fromB64url(this.token)) },
      events: { connecting: () => {}, open: () => (this.open = true), down: () => (this.open = false), frame: (f) => this.frame(f) },
    });
    cleanups.push(() => this.link?.stop());
    this.link.start();
    await until(() => this.open);
    this.raw(this.pair.p2d, "pair", "pair_request", { phonePk: toB64url(this.kp.publicKey), phoneName: "iPhone", app: "test" });
  }

  private frame(f: RelayFrame): void {
    if (f.t !== "m") return;
    const key = f.k === "pair" ? this.pair?.d2p : this.keys?.recv;
    const x = key ? openFrame(key, f) : null;
    if (x) this.inbox.push(x as Envelope);
  }

  private raw<T extends MessageType>(key: Uint8Array, k: DataFrame["k"], type: T, body: MessageBodies[T]): void {
    this.seq = Math.max(this.seq + 1, Date.now() * 1000);
    expect(this.link!.send(sealFrame(key, k, { v: MOBILE_PROTOCOL_VERSION, type, seq: this.seq, ts: Date.now(), body }))).toBe(true);
  }

  send<T extends MessageType>(type: T, body: MessageBodies[T]): void {
    this.raw(this.keys!.send, "session", type, body);
  }

  of<T extends MessageType>(type: T): Envelope<T>[] {
    return this.inbox.filter((e) => e.type === type) as Envelope<T>[];
  }
}

async function pairedHost() {
  const url = await startRelay();
  const h = makeHost({ enabled: true, relay: url });
  h.host.init();
  const r = await h.host.pair();
  if (!r.ok) throw new Error(`pair failed: ${r.problem}`);
  const phone = new Phone(url);
  await phone.scan(r.uri);
  await until(() => h.last()?.status?.peer === true && phone.of("state").length > 0);
  return { ...h, url, phone };
}

describe("off by default: no thread, no network", () => {
  it("does not spawn the worker or touch the network while the toggle is off, whatever else happens", async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error("no network")));
    const wsSpy = vi.fn(() => {
      throw new Error("no network");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("WebSocket", wsSpy);
    const h = makeHost();
    h.host.init();
    h.host.changed();
    h.host.notify("ask");
    h.host.cancelPairing();
    expect(await h.host.pair()).toEqual({ ok: false, problem: "failed" });
    await h.host.unpair();
    await new Promise((r) => setTimeout(r, 30));
    expect(h.calls.spawn).toBe(0);
    expect(h.calls.built).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(wsSpy).not.toHaveBeenCalled();
    expect(h.host.view()).toEqual({ enabled: false, relay: "", status: null, paired: null });
  });

  it("the main-thread side never loads the bridge's code: only type imports from it", () => {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    for (const f of ["mobile-host.ts", "worker-messages.ts"]) {
      const src = readFileSync(`${dir}${f}`, "utf8");
      const valueImports = [...src.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
      for (const m of valueImports) expect(m, `${f} imports ${m}`).not.toMatch(/bridge-core|relay-link|bridge-worker|mobile-crypto|mobile-worker/);
    }
    // index.ts 只经 ?nodeWorker 的 host 文件拿到 worker，不直接 import 桥的代码。
    const index = readFileSync(fileURLToPath(new URL("../core/bootstrap.ts", import.meta.url)), "utf8");
    expect(index).not.toMatch(/from "\.\/mobile\/(bridge-core|relay-link|bridge-worker|mobile-crypto|mobile-worker)"/);
  });

  it("turning it off stops the worker and the connection, keeps the pairing, and can unpair without the network", async () => {
    const { host, calls, secrets } = await pairedHost();
    host.setEnabled(false);
    await until(() => relay.conns.every((c) => c.role !== "desktop" || c.closed));
    expect(host.view()).toMatchObject({ enabled: false, status: null, paired: { phoneName: "iPhone" } });
    const rooms = relay.rooms.size;
    const unpaired = await host.unpair();
    expect(unpaired.paired).toBeNull();
    expect(secrets.has(PAIRING_SECRET)).toBe(false);
    expect(relay.rooms.size).toBe(rooms);
    host.changed();
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.spawn).toBe(1);
    // 房间记下来（加密存着），下次打开时删掉（第 9.6 节）：手机那边收到 4004，知道解除配对了。
    expect(secrets.has(ORPHAN_SECRET)).toBe(true);
    expect(new TextDecoder().decode(secrets.get(ORPHAN_SECRET)!)).not.toContain("room");
    host.setEnabled(true);
    await until(() => relay.rooms.size === rooms - 1);
    await until(() => !secrets.has(ORPHAN_SECRET));
    expect(calls.audits).toContain("delete room");
    expect(host.view().paired).toBeNull();
  });

  it("a leftover room the relay can't delete yet stays on the list for next time", async () => {
    const { host, secrets } = await pairedHost();
    host.setEnabled(false);
    await until(() => relay.conns.every((c) => c.role !== "desktop" || c.closed));
    await host.unpair();
    relay.down = true;
    host.setEnabled(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(secrets.has(ORPHAN_SECRET)).toBe(true);
    host.setEnabled(false);
    relay.down = false;
    host.setEnabled(true);
    await until(() => !secrets.has(ORPHAN_SECRET));
    expect(relay.rooms.size).toBe(0);
  });
});

describe("unpairing while on, when the room can't be deleted (review 4)", () => {
  it("the relay being down puts the room on the list; it is deleted on the next start", async () => {
    const { host, secrets } = await pairedHost();
    relay.down = true;
    const v = await host.unpair();
    expect(v.paired).toBeNull();
    expect(secrets.has(PAIRING_SECRET)).toBe(false);
    expect(secrets.has(ORPHAN_SECRET)).toBe(true);
    expect(relay.rooms.size).toBe(1);
    relay.down = false;
    host.setEnabled(false);
    host.setEnabled(true);
    await until(() => !secrets.has(ORPHAN_SECRET));
    expect(relay.rooms.size).toBe(0);
  });

  it("a room whose token the relay rejects is not put on the list: it could never be deleted", async () => {
    const { host, secrets } = await pairedHost();
    for (const room of relay.rooms.values()) room.desktopTokenHash = "x".repeat(43);
    const v = await host.unpair();
    expect(v.paired).toBeNull();
    expect(secrets.has(ORPHAN_SECRET)).toBe(false);
  });

  it("a worker that goes away mid-unpair counts as not deleted: the room goes on the list", async () => {
    const fns: ((m: FromWorker) => void)[] = [];
    const w: BridgeWorkerLike = {
      postMessage: () => {},
      on: ((e: string, fn: never) => void (e === "message" && fns.push(fn))) as BridgeWorkerLike["on"],
      terminate: async () => 0,
    };
    const { host, secrets } = makeHost({ enabled: true, relay: "https://relay.example.com", spawn: () => w });
    host.init();
    const pairing = { relay: "https://relay.example.com", room: "r".repeat(22), deskSk: "k", deskToken: "t", phonePk: "p", phoneName: "iPhone", pairedAt: 5 };
    fns.forEach((f) => f({ t: "paired", pairing }));
    const unpaired = host.unpair();
    host.setEnabled(false);
    expect((await unpaired).paired).toBeNull();
    expect(secrets.has(PAIRING_SECRET)).toBe(false);
    expect(secrets.has(ORPHAN_SECRET)).toBe(true);
  });

  it("a room that was deleted does not go on the list", async () => {
    const { host, secrets } = await pairedHost();
    await host.unpair();
    expect(secrets.has(ORPHAN_SECRET)).toBe(false);
    expect(relay.rooms.size).toBe(0);
  });
});

describe("on: pairing, answering and passing messages through the worker", () => {
  it("pairs, stores the pairing encrypted, and sends state when the phone comes online", async () => {
    const { secrets, phone, last } = await pairedHost();
    const stored = secrets.get(PAIRING_SECRET)!;
    expect(stored).toBeTruthy();
    expect(new TextDecoder().decode(stored)).not.toContain("deskSk");
    // 界面的通知合并过（EMIT_GAP_MS）：等它到。
    await until(() => last()?.status?.paired?.phoneName === "iPhone");
    expect(last()?.status).toMatchObject({ link: "online", peer: true, paired: { phoneName: "iPhone" } });
    expect(phone.of("state")[0]!.body.questions[0]!.question).toBe("Ship it?");
  });

  it("refuses to pair when the system has no encrypted storage", async () => {
    const url = await startRelay();
    const h = makeHost({ enabled: true, relay: url });
    h.box.setAvailable(false);
    h.host.init();
    expect(await h.host.pair()).toEqual({ ok: false, problem: "no_encryption" });
    expect(relay.rooms.size).toBe(0);
  });

  it("answers go to the inbox; a late answer gets already_answered", async () => {
    const { phone, calls, setAnswer } = await pairedHost();
    phone.send("answer", { reqId: "a1", questionId: 1, text: "yes" });
    await until(() => phone.of("answer_result").length === 1);
    expect(calls.answers).toEqual([[1, "yes"]]);
    expect(phone.of("answer_result")[0]!.body).toEqual({ reqId: "a1", ok: true });
    setAnswer("already_answered");
    phone.send("answer", { reqId: "a2", questionId: 1, text: "no" });
    await until(() => phone.of("answer_result").length === 2);
    expect(phone.of("answer_result")[1]!.body).toEqual({ reqId: "a2", ok: false, reason: "already_answered" });
  });

  it("passes a message only to a session that was in the last state", async () => {
    const { phone, calls } = await pairedHost();
    phone.send("send", { reqId: "s1", sessionId: "sess-1", text: "rebase please" });
    phone.send("send", { reqId: "s2", sessionId: "someone-else", text: "hi" });
    await until(() => phone.of("send_result").length === 2);
    expect(calls.sends).toEqual([["sess-1", "rebase please"]]);
    expect(phone.of("send_result").map((e) => e.body).sort((a, b) => a.reqId.localeCompare(b.reqId))).toEqual([
      { reqId: "s1", ok: true, delivery: "queued" },
      { reqId: "s2", ok: false, reason: "not_found" },
    ]);
  });

  it("sends state on changes only while the phone is online, merged and only when it differs", async () => {
    const { host, phone, setState, calls } = await pairedHost();
    const before = phone.of("state").length;
    host.changed();
    host.changed();
    await new Promise((r) => setTimeout(r, 2300));
    expect(phone.of("state").length).toBe(before); // 内容没变：不发
    setState(STATE(["sess-1", "sess-2"]));
    host.changed();
    await until(() => phone.of("state").length === before + 1, 3000);
    expect(phone.of("state").at(-1)!.body.now.rows.map((r) => r.sessionId)).toEqual(["sess-1", "sess-2"]);
    // 手机下线以后：不再算 state
    phone.link!.stop();
    await until(() => host.view().status?.peer === false);
    const built = calls.built;
    setState(STATE(["sess-3"]));
    host.changed();
    await new Promise((r) => setTimeout(r, 2300));
    expect(calls.built).toBe(built);
  }, 15_000);

  it("pushes through the relay only while the phone is offline, and keeps the push limits across a restart", async () => {
    const { host, phone, settings } = await pairedHost();
    host.notify("ask");
    await new Promise((r) => setTimeout(r, 50));
    expect(relay.pushes).toEqual([]);
    phone.link!.stop();
    await until(() => host.view().status?.peer === false);
    host.notify("ask");
    await until(() => relay.pushes.length === 1);
    expect(relay.pushes[0]).toMatchObject({ kind: "ask", body: "ask:1", badge: 1, collapseId: "ask" });
    await until(() => settings.get("mobilePushLimits") !== "");
    expect(JSON.parse(settings.get("mobilePushLimits")!).at.ask).toBeGreaterThan(0);
    // 关了又开：同一种 5 分钟内还是不推。
    host.setEnabled(false);
    host.setEnabled(true);
    await until(() => host.view().status?.link === "online");
    host.notify("ask");
    await new Promise((r) => setTimeout(r, 200));
    expect(relay.pushes.length).toBe(1);
  });

  it("every outgoing request and frame is audited", async () => {
    const { host, calls } = await pairedHost();
    await host.unpair();
    // state 帧合成一行「×N」（审查 3），记下一行（send unpair）之前先记。
    const s = calls.audits.map((a) => a.replace(/ \(\d+ bytes\)/, "").replace(/ ×\d+$/, ""));
    expect(s).toEqual(expect.arrayContaining(["create room", "connect", "send pair_accept", "send state", "send unpair", "delete room"]));
    expect(calls.audits.some((a) => a.startsWith("send state"))).toBe(true);
  });

  it("restarts with the stored pairing and reconnects", async () => {
    const { url, secrets, settings, host } = await pairedHost();
    host.dispose();
    const h2 = makeHost({ enabled: true, relay: url });
    for (const [k, v] of secrets) h2.secrets.set(k, v);
    h2.settings.set("mobilePeerSeq", settings.get("mobilePeerSeq")!);
    h2.host.init();
    await until(() => h2.last()?.status?.link === "online");
    expect(h2.last()?.status?.paired).toMatchObject({ phoneName: "iPhone" });
  });

  it("unpairing deletes the room and the stored pairing", async () => {
    const { host, secrets, settings, phone } = await pairedHost();
    await host.unpair();
    expect(secrets.has(PAIRING_SECRET)).toBe(false);
    expect(settings.get("mobilePeerSeq")).toBe("0");
    expect(relay.rooms.size).toBe(0);
    await until(() => phone.of("unpair").length === 1);
  });
});

describe("a flapping relay or a looping phone costs the main thread a bounded amount", () => {
  /** 只会把测试塞给它的消息原样交给主线程的 worker 替身。 */
  function scriptedWorker() {
    const fns: ((m: FromWorker) => void)[] = [];
    const w: BridgeWorkerLike & { say(m: FromWorker): void } = {
      postMessage: () => {},
      on: ((e: string, fn: never) => void (e === "message" && fns.push(fn))) as BridgeWorkerLike["on"],
      terminate: async () => 0,
      say: (m) => fns.forEach((f) => f(m)),
    };
    return w;
  }

  it("status updates are merged before the UI hears of them, and forced state requests still keep the 2-second gap", async () => {
    const w = scriptedWorker();
    const { host, calls } = makeHost({ enabled: true, relay: "https://relay.example.com", spawn: () => w });
    host.init();
    const views = calls.views.length;
    const status = (peer: boolean, retryAt: number | null) => ({ link: "online" as const, peer, pairing: null, paired: null, problem: null, retryAt });
    for (let i = 0; i < 200; i++) w.say({ t: "status", status: status(i % 2 === 0, i) });
    for (let i = 0; i < 200; i++) w.say({ t: "needState", force: true });
    await new Promise((r) => setTimeout(r, 700));
    expect(calls.views.length - views).toBe(1);
    expect(calls.built).toBe(1);
    await new Promise((r) => setTimeout(r, 2000));
    // 头一次之后：等着的那批合成一次。
    expect(calls.built).toBe(1);
    for (let i = 0; i < 50; i++) w.say({ t: "needState", force: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(calls.built).toBe(2);
  }, 10_000);
});

describe("a worker that is being stopped", () => {
  it("still gets its pairing, replay counter and audit lines stored, but can no longer answer or send", async () => {
    const workers: { say(m: FromWorker): void }[] = [];
    const spawn = () => {
      const fns: ((m: FromWorker) => void)[] = [];
      const w: BridgeWorkerLike & { say(m: FromWorker): void } = {
        postMessage: () => {},
        on: ((e: string, fn: never) => void (e === "message" && fns.push(fn))) as BridgeWorkerLike["on"],
        terminate: async () => 0,
        say: (m) => fns.forEach((f) => f(m)),
      };
      workers.push(w);
      return w;
    };
    const { host, calls, settings, secrets } = makeHost({ enabled: true, relay: "https://relay.example.com", spawn });
    host.init();
    host.setEnabled(false);
    const old = workers[0]!;
    const pairing = { relay: "https://relay.example.com", room: "r".repeat(22), deskSk: "k", deskToken: "t", phonePk: "p", phoneName: "iPhone", pairedAt: 5 };
    old.say({ t: "paired", pairing });
    old.say({ t: "peerSeq", seq: 7 });
    old.say({ t: "audit", audit: { summary: "send unpair", target: "https://relay.example.com", outcome: "done" } });
    old.say({ t: "answer", reqId: "a", questionId: 1, text: "yes" });
    old.say({ t: "send", reqId: "s", sessionId: "sess-1", text: "hi" });
    expect(secrets.has(PAIRING_SECRET)).toBe(true);
    expect(host.view().paired).toMatchObject({ phoneName: "iPhone" });
    expect(settings.get("mobilePeerSeq")).toBe("7");
    expect(calls.audits).toContain("send unpair");
    expect(calls.answers).toEqual([]);
    expect(calls.sends).toEqual([]);
  });
});

describe("state frames in the audit (review 3)", () => {
  it("are rolled up on the main thread: one line a minute, before any other line, and when the worker stops or crashes", () => {
    let minute: (() => void) | null = null;
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const h = makeHost({
      enabled: true,
      relay: "https://relay.example.com",
      spawn: () => {
        const w = fakeWorker();
        workers.push(w);
        return w;
      },
      setTimer: (name, fn) => (name === "mobile.stateAudit" ? ((minute = fn), "minute") : name),
    });
    h.host.init();
    const t = "https://relay.example.com";
    const st = (w: ReturnType<typeof fakeWorker>, n: number) => {
      for (let i = 0; i < n; i++) w.say({ t: "audit", audit: { summary: "send state", target: t, outcome: "done", stateBytes: 100 } });
    };
    const w = workers[0]!;
    st(w, 50);
    expect(h.calls.audits).toEqual([]);
    // 别的行之前先记攒着的：顺序和发出去的顺序一致
    w.say({ t: "audit", audit: { summary: "send unpair (40 bytes)", target: t, outcome: "done" } });
    expect(h.calls.audits).toEqual(["send state ×50 (5000 bytes)", "send unpair (40 bytes)"]);
    // 一分钟到了
    st(w, 3);
    minute!();
    expect(h.calls.audits.at(-1)).toBe("send state ×3 (300 bytes)");
    // 关掉手机桥：worker 马上被 terminate，攒着的照样记下
    st(w, 2);
    h.host.setEnabled(false);
    expect(h.calls.audits.at(-1)).toBe("send state ×2 (200 bytes)");
    // 崩了也一样
    h.host.setEnabled(true);
    const w2 = workers.at(-1)!;
    st(w2, 4);
    w2.exit(1);
    expect(h.calls.audits.at(-1)).toBe("send state ×4 (400 bytes)");
    // 没发出去的 state 照旧一条一行
    const before = h.calls.audits.length;
    h.host.dispose();
    expect(h.calls.audits.length).toBe(before);
  });
});

describe("doing nothing when there is nothing to do (review 6)", () => {
  it("active is false while off and reads nothing; notify without a paired phone does not count questions", async () => {
    const off = makeHost();
    off.host.init();
    const get = off.settings.get.bind(off.settings);
    let reads = 0;
    off.settings.get = (k: string) => (reads++, get(k));
    expect(off.host.active).toBe(false);
    expect(reads).toBe(0);
    const url = await startRelay();
    const on = makeHost({ enabled: true, relay: url });
    on.host.init();
    await until(() => on.host.view().status?.link === "off");
    expect(on.host.active).toBe(true);
    on.host.notify("ci_failed");
    on.host.notify("ask");
    expect(on.calls.counted).toBe(0);
    expect(relay.pushes).toEqual([]);
  });
});

describe("failures stay inside the bridge", () => {
  it("storage errors while handling worker messages are caught and logged at most once a minute (review 5)", () => {
    const w = fakeWorker();
    const h = makeHost({ enabled: true, relay: "https://relay.example.com", spawn: () => w });
    h.host.init();
    const set = h.settings.set.bind(h.settings);
    h.settings.set = (k: string, v: string) => {
      if (k === "mobilePeerSeq" || k === "mobilePushLimits") throw new Error("SQLITE_FULL");
      return set(k, v);
    };
    h.secrets.set = () => {
      throw new Error("SQLITE_IOERR");
    };
    const pairing = { relay: "https://relay.example.com", room: "r".repeat(22), deskSk: "k", deskToken: "t", phonePk: "p", phoneName: "iPhone", pairedAt: 5 };
    expect(() => {
      for (let i = 0; i < 10; i++) {
        w.say({ t: "peerSeq", seq: i });
        w.say({ t: "pushLimits", limits: { blockedUntil: 0, at: {}, hour: [] } });
        w.say({ t: "orphanCleared", room: "x" });
        w.say({ t: "paired", pairing });
      }
    }).not.toThrow();
    expect(h.calls.logs.filter((l) => l.includes("handling a worker message failed"))).toHaveLength(1);
    // 另一个 worker（被换掉的）说的也一样
    h.host.setEnabled(false);
    expect(() => w.say({ t: "peerSeq", seq: 99 })).not.toThrow();
  });

  it("a worker that crashes right after connecting keeps backing off; only 60 stable seconds reset the count (review 8)", () => {
    let now = 1_000_000;
    const delays: number[] = [];
    let restart: (() => void) | null = null;
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const h = makeHost({
      enabled: true,
      relay: "https://relay.example.com",
      now: () => now,
      spawn: () => {
        const w = fakeWorker();
        workers.push(w);
        return w;
      },
      setTimer: (name, fn, ms) => {
        if (name === "mobile.restart") {
          delays.push(ms);
          restart = fn;
        }
        return name;
      },
    });
    h.host.init();
    const online = { link: "online" as const, peer: false, pairing: null, paired: null, problem: null, retryAt: null };
    const crashOnline = (stableMs: number) => {
      const w = workers.at(-1)!;
      w.say({ t: "status", status: online });
      now += stableMs;
      w.exit(1);
      restart!();
    };
    for (let i = 0; i < 4; i++) crashOnline(100);
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
    crashOnline(60_000);
    expect(delays.at(-1)).toBe(1000);
    // 连上就崩、一直这样：次数到上限就不再重起（不会每秒一次地无限循环）。
    let rounds = 0;
    for (let more = true; more && rounds < 20; rounds++) {
      const before = delays.length;
      const w = workers.at(-1)!;
      w.say({ t: "status", status: online });
      w.exit(1);
      more = delays.length > before;
      if (more) restart!();
    }
    expect(delays.slice(5)).toEqual([2000, 4000, 8000, 16000, 32000]);
    expect(rounds).toBe(6);
    expect(h.last()?.status?.problem).toBe("worker_crashed");
  });

  it("a crashed worker is restarted; nothing is thrown to the caller", async () => {
    const { host, workers, calls, last } = await pairedHost();
    workers[0]!.kill();
    expect(last()?.status?.problem).toBe("worker_crashed");
    await until(() => calls.spawn === 2, 3000);
    await until(() => last()?.status?.link === "online");
    expect(last()?.status?.problem).toBeNull();
    expect(() => host.changed()).not.toThrow();
  });

  it("a worker that cannot start leaves Shipherd running and says so", async () => {
    const h = makeHost({
      enabled: true,
      spawn: () => {
        throw new Error("no threads");
      },
    });
    expect(() => h.host.init()).not.toThrow();
    expect(h.last()?.status?.problem).toBe("worker_crashed");
    expect(() => h.host.notify("ask")).not.toThrow();
    expect(await h.host.pair()).toEqual({ ok: false, problem: "failed" });
  });

  it("the relay going down only changes the bridge's status", async () => {
    const { host, last } = await pairedHost();
    relay.down = true;
    relay.dropAll(1012);
    await until(() => last()?.status?.link === "retrying");
    expect(last()?.status?.problem).toBe("relay_unreachable");
    expect(() => host.changed()).not.toThrow();
    expect(() => host.notify("ci_failed")).not.toThrow();
  });

  it("rejects a relay address that is not https (or local http)", () => {
    const h = makeHost();
    expect(h.host.setRelay("http://relay.example.com")).toEqual({ ok: false });
    expect(h.host.setRelay("ftp://x")).toEqual({ ok: false });
    expect(h.host.setRelay("https://relay.example.com/")).toMatchObject({ ok: true, view: { relay: "https://relay.example.com" } });
    expect(h.host.setRelay("")).toMatchObject({ ok: true, view: { relay: "" } });
  });
});

// BTL-307：4.4.5 不开放手机端。内部开关关着时，库里存着「已打开」也当成关。
describe("phone bridge behind the internal switch (BTL-307)", () => {
  it("switch off: a stored on setting does not start the bridge, and it cannot be turned on or paired", async () => {
    const h = makeHost({ allowed: false, enabled: true });
    h.host.init();
    expect(h.calls.spawn).toBe(0);
    expect(h.host.active).toBe(false);
    expect(h.host.enabled).toBe(false);
    expect(h.host.view()).toMatchObject({ enabled: false, status: null });
    expect(() => h.host.setEnabled(true)).toThrow();
    expect(() => h.host.setEnabled(false)).toThrow();
    expect(await h.host.pair()).toEqual({ ok: false, problem: "failed" });
    h.host.changed();
    h.host.notify("ask");
    expect(h.calls.spawn).toBe(0);
    expect(h.calls.built + h.calls.counted).toBe(0);
    // 存着的设置不动：以后开发时打开开关，还是原来的样子。
    expect(h.settings.get("mobileBridge")).toBe("1");
  });
});
