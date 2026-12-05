// 手机桥和中转之间的网络（BTL-302）：Shipherd 里除了 notify/webhook.ts 之外唯一往外发东西的文件（eslint 的 ALLOWANCES 只放开这里的
// 全局 WebSocket 和 fetch）。只在手机桥的 worker 线程里跑；开关关着时这个文件不会被加载。
// 规则见 docs/mobile/protocol.md 第 6–8 节：连接、hello、心跳、按关连接的 code 退避重连；HTTP 请求有超时、不跟随重定向、不带 cookie。
import {
  BACKOFF_BASE_MS, BACKOFF_MAX_MS, BACKOFF_RESET_AFTER_MS, MAX_FRAME_BYTES, PING_INTERVAL_MS, PONG_TIMEOUT_MS, RELAY_ERRORS, SLOW_RETRY_MS,
  closeAction, parseRelayFrame, relayWsUrl, retryAfterSeconds, type ClientFrame, type HelloFrame, type RelayErrorCode, type RelayFrame, type WelcomeFrame,
} from "../../shared/mobile-protocol";

/** setTimeout 能等的最长时间；再长 Node 会当成 1 毫秒。 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** 连上以后多久还没收到 welcome 就当连不上（中转自己 10 秒不见 hello 就关）。 */
export const WELCOME_TIMEOUT_MS = 15_000;
/** HTTP 请求的超时。 */
export const HTTP_TIMEOUT_MS = 10_000;

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(t: unknown): void;
  now(): number;
}

export const realTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, Math.min(Math.max(0, ms), MAX_TIMER_MS));
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

/** 断开以后：重连（delayMs 后），或者不再重连（stop：认证失败；unpaired：房间没了）。 */
export type LinkDown =
  | { action: "retry" | "slow"; code: number; error: RelayErrorCode | null; delayMs: number }
  | { action: "stop" | "unpaired"; code: number; error: RelayErrorCode | null };

export interface LinkEvents {
  /** 收到 welcome：连上了。 */
  open(w: WelcomeFrame): void;
  /** 连上以后收到的 peer、m、error 帧。 */
  frame(f: RelayFrame): void;
  down(d: LinkDown): void;
  /** 每次真的往外开一条连接（含重连）之前。 */
  connecting(url: string): void;
}

/** WebSocket 里用到的那一小块（全局 WebSocket 满足它；测试也可以给别的）。 */
interface WsLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}
export type WsFactory = (url: string) => WsLike;

const OPEN = 1;
const defaultWs: WsFactory = (url) => new WebSocket(url) as unknown as WsLike;

/**
 * 一条到中转的 WebSocket：发 hello、等 welcome、每 25 秒 ping、按关连接的 code 决定怎么重连（closeAction）。
 * 退避：从 1 秒起翻倍到 5 分钟，全抖动，稳定 60 秒后清零；限流、被顶掉至少 15 分钟（有 retryAfter 按大的）。
 * 不会抛错：中转连不上、关连接只通过 events.down 告诉调用方。
 */
export class RelayLink {
  private ws: WsLike | null = null;
  private attempt = 0;
  private openedAt: number | null = null;
  private stopped = true;
  private lastError: { error: RelayErrorCode; retryAfter?: number } | null = null;
  private retryTimer: unknown = null;
  private pingTimer: unknown = null;
  private pongTimer: unknown = null;
  private welcomeTimer: unknown = null;

  constructor(
    private readonly o: {
      relay: string;
      room: string;
      hello: HelloFrame;
      events: LinkEvents;
      timers?: Timers;
      ws?: WsFactory;
      random?: () => number;
    },
  ) {}

  private get t(): Timers {
    return this.o.timers ?? realTimers;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  /** 关掉，不再重连。 */
  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.t.clear(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
      try {
        ws.close(1000);
      } catch {
        // 已经断了
      }
    }
  }

  /** 连着（收到过 welcome）时发一帧；没连着、太大返回 false（不排队：桌面会在下次连上时整份重发 state）。 */
  send(frame: ClientFrame): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN || this.openedAt === null) return false;
    const text = JSON.stringify(frame);
    if (new TextEncoder().encode(text).length > MAX_FRAME_BYTES) return false;
    try {
      ws.send(text);
      return true;
    } catch {
      return false;
    }
  }

  get connected(): boolean {
    return this.openedAt !== null;
  }

  private connect(): void {
    if (this.stopped) return;
    const url = relayWsUrl(this.o.relay, this.o.room);
    this.o.events.connecting(url);
    this.lastError = null;
    let ws: WsLike;
    try {
      ws = (this.o.ws ?? defaultWs)(url);
    } catch {
      this.closed(1006);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify(this.o.hello));
      } catch {
        // onclose 会接着来
      }
    };
    ws.onmessage = (ev) => this.message(ev.data);
    ws.onerror = () => {
      // onclose 总会接着来，在那里处理
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.closed(ev.code);
    };
    this.welcomeTimer = this.t.set(() => this.abort(), WELCOME_TIMEOUT_MS);
  }

  /** 自己判定连接坏了（没等到 welcome、pong）：当成网络断了重连。 */
  private abort(): void {
    const ws = this.ws;
    if (!ws) return;
    ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
    try {
      ws.close(1000);
    } catch {
      // 已经断了
    }
    this.closed(1006);
  }

  private message(data: unknown): void {
    if (typeof data !== "string") return;
    // 超过帧上限的直接丢，不 parse（审查 7）：字符数超了字节一定超；字符数没超但可能超的再量一次字节。
    if (data.length > MAX_FRAME_BYTES || (data.length * 3 > MAX_FRAME_BYTES && utf8Bytes(data) > MAX_FRAME_BYTES)) return;
    if (data === "pong") {
      this.t.clear(this.pongTimer);
      this.pongTimer = null;
      return;
    }
    const f = parseRelayFrame(data);
    if (!f) return;
    if (f.t === "welcome") {
      this.t.clear(this.welcomeTimer);
      this.welcomeTimer = null;
      this.openedAt = this.t.now();
      this.schedulePing();
      this.o.events.open(f);
      return;
    }
    if (f.t === "error") this.lastError = { error: f.error, ...(f.retryAfter !== undefined && { retryAfter: f.retryAfter }) };
    if (this.openedAt !== null) this.o.events.frame(f);
  }

  private schedulePing(): void {
    this.pingTimer = this.t.set(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== OPEN) return;
      try {
        ws.send("ping");
      } catch {
        return;
      }
      this.pongTimer = this.t.set(() => this.abort(), PONG_TIMEOUT_MS);
      this.schedulePing();
    }, PING_INTERVAL_MS);
  }

  private clearTimers(): void {
    for (const k of ["pingTimer", "pongTimer", "welcomeTimer"] as const) {
      this.t.clear(this[k]);
      this[k] = null;
    }
  }

  private closed(code: number): void {
    this.clearTimers();
    this.ws = null;
    const healthy = this.openedAt !== null && this.t.now() - this.openedAt >= BACKOFF_RESET_AFTER_MS;
    this.openedAt = null;
    if (healthy) this.attempt = 0;
    if (this.stopped) return;
    const error = this.lastError?.error ?? null;
    const action = closeAction(code, error);
    if (action === "stop" || action === "unpaired") {
      this.stopped = true;
      this.o.events.down({ action, code, error });
      return;
    }
    const delayMs = action === "slow" ? Math.max(SLOW_RETRY_MS, (this.lastError?.retryAfter ?? 0) * 1000) : this.backoff();
    this.o.events.down({ action, code, error, delayMs });
    this.retryTimer = this.t.set(() => {
      this.retryTimer = null;
      this.connect();
    }, delayMs);
  }

  /** 全抖动的指数退避：random(0, min(上限, 1 秒 × 2^attempt))，至少 100 毫秒。 */
  private backoff(): number {
    const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(this.attempt, 20));
    this.attempt++;
    return Math.max(100, Math.floor((this.o.random ?? Math.random)() * cap));
  }
}

export type RelayResponse =
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number | null; error: RelayErrorCode | "network" | "timeout"; retryAfter?: number };

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: "error"; credentials: "omit"; signal: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** 有就按块读，读到上限就停（真的 fetch 都有）。 */
  body?: ReadableStream<Uint8Array> | null;
}>;

/** 中转 HTTP 回复正文的上限（审查 7）：中转的回复都是很短的 JSON，超了不读完、当出错。 */
export const MAX_HTTP_BODY_BYTES = 64 * 1024;

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

/** 按上限读正文：先看 content-length，再边读边数，超了就停（取消剩下的）、返回 null。 */
async function readCapped(res: Awaited<ReturnType<FetchLike>>, cap: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const t = await res.text();
    return utf8Bytes(t) > cap ? null : t;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

/**
 * 中转的 HTTP 接口（第 6 节）。不抛错：网络错误、超时、非 2xx 都在返回值里。错误信息只用固定的错误码，不带对方返回的正文。
 */
export async function relayRequest(
  relay: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  o: { token?: string; body?: unknown; fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<RelayResponse> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  let res: Awaited<ReturnType<FetchLike>>;
  let text: string | null;
  try {
    res = await (o.fetch ?? defaultFetch)(`${relay.replace(/\/+$/, "")}${path}`, {
      method, headers, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(o.timeoutMs ?? HTTP_TIMEOUT_MS),
      ...(o.body !== undefined && { body: JSON.stringify(o.body) }),
    });
    text = await readCapped(res, MAX_HTTP_BODY_BYTES);
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    return { ok: false, status: null, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
  }
  if (text === null) return { ok: false, status: res.status, error: "internal" };
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, body };
  const b = (body ?? {}) as { error?: unknown; retryAfter?: unknown };
  // 房间没了只认正文里的 room_not_found：光秃秃的 404（中转还没这个接口、代理的错误页）不能当成对方解除了配对。
  const error = (RELAY_ERRORS as readonly unknown[]).includes(b.error) ? (b.error as RelayErrorCode) : res.status === 429 ? "rate_limited" : "internal";
  const header = res.headers.get("retry-after");
  const retryAfter = retryAfterSeconds(b.retryAfter) ?? (header !== null && header.trim() !== "" ? retryAfterSeconds(Number(header)) : undefined);
  return { ok: false, status: res.status, error, ...(retryAfter !== undefined && { retryAfter }) };
}
