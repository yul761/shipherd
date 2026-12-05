// 手机端协议 v1（BTL-302）。说明在 docs/mobile/protocol.md，这里是类型、常量和校验，两边以这份为准。
// 这个文件不 import 任何东西：中转（Cloudflare Worker）和 iPhone app（Expo）可以原样拷过去用。
// 加解密不在这里（要 tweetnacl）：桌面的实现在 src/main/mobile/mobile-crypto.ts。

/** 协议版本。只在不兼容的改动时加一；加字段、加消息种类不加（收到不认识的种类照规矩忽略）。 */
export const MOBILE_PROTOCOL_VERSION = 1;

// ———————————————————————————— 限制 ————————————————————————————

/** 中转收发的一帧（WebSocket 文本帧）最多这么多字节，超了中转关连接（4009）。 */
export const MAX_FRAME_BYTES = 64 * 1024;
/** 一条消息加密前的 JSON 最多这么多字节（加密、base64 之后还在 MAX_FRAME_BYTES 以内）。 */
export const MAX_PLAINTEXT_BYTES = 44 * 1024;
/** 二维码有效期：过了就不能再用它配对。 */
export const PAIRING_TTL_MS = 10 * 60_000;
/** 收到的消息 ts 和本机时间差超过这么多就丢（replay 防护的第二道）。 */
export const MAX_CLOCK_SKEW_MS = 10 * 60_000;
/** 回答、捎话的正文最多这么多个字符（UTF-16 码元，和 JS 的 length 一样）。超了整条拒掉（too_long），不截。 */
export const MAX_TEXT_CHARS = 4000;
/** 设备名、reqId、sessionId 这类短字段。 */
export const MAX_NAME_CHARS = 64;
export const MAX_ID_CHARS = 128;
/** 连上以后这么久没发 hello，中转关连接（4008）。 */
export const HELLO_TIMEOUT_MS = 10_000;
/** 客户端每隔这么久发一次 "ping"（中转用 setWebSocketAutoResponse 回 "pong"）；发了以后这么久没收到 "pong" 就算断了。 */
export const PING_INTERVAL_MS = 25_000;
export const PONG_TIMEOUT_MS = 10_000;
/** 重连的退避：从 1 秒起每次翻倍，最多 5 分钟，全抖动；连上稳定 60 秒后清零。 */
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 5 * 60_000;
export const BACKOFF_RESET_AFTER_MS = 60_000;
/** 额度用完（4029、HTTP 429）、被别的连接顶掉（4001）：至少等这么久，有 retryAfter 就按它。 */
export const SLOW_RETRY_MS = 15 * 60_000;
/**
 * 中转给的 retryAfter（秒）最多按一天算：额度到月底才恢复也是每天试一次。
 * 不封顶的话，超过 setTimeout 上限（2^31−1 毫秒，约 24.8 天）的等待会被 Node 当成 1 毫秒，变成不停重连。
 */
export const MAX_RETRY_AFTER_S = 24 * 3600;

/** WebSocket 的 error 帧、HTTP 正文和 Retry-After 头共用：正的有限数才算，向上取整，最多 MAX_RETRY_AFTER_S。 */
export function retryAfterSeconds(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(Math.ceil(v), MAX_RETRY_AFTER_S) : undefined;
}
/** 推送的标题、正文上限（字符）。推送只带不含具体内容的话。 */
export const PUSH_TITLE_MAX = 64;
export const PUSH_BODY_MAX = 160;

// ———————————————————————————— base64url ————————————————————————————

/** 不带 = 的 base64url；bytes 给了就要求解出来正好这么多字节。 */
export function isB64url(s: unknown, bytes?: number): s is string {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return false;
  return bytes === undefined || s.length === Math.ceil((bytes * 4) / 3);
}

// ———————————————————————————— 配对二维码 ————————————————————————————

/** 二维码里的东西。所有二进制字段是不带 = 的 base64url。 */
export interface PairInvite {
  v: 1;
  /** 中转的根地址：https；本机测试可以 http://127.0.0.1 / localhost。 */
  relay: string;
  /** 房间 id：16 个随机字节。 */
  room: string;
  /** 桌面这次配对的 X25519 公钥（32 字节）。 */
  pk: string;
  /** 一次性配对密钥（32 字节）：只在二维码里，不经过中转。 */
  ps: string;
  /** 过期时间（毫秒时间戳）。 */
  exp: number;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** 中转地址合不合规：https，或者本机的 http；不带账号密码、query、hash。合规返回去掉结尾 / 的地址。 */
export function normalizeRelayUrl(v: string): string | null {
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname))) return null;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/** WebSocket 地址：https → wss，http → ws，后面接 /v1/rooms/<room>/ws。 */
export function relayWsUrl(relay: string, room: string): string {
  const base = normalizeRelayUrl(relay) ?? relay.replace(/\/+$/, "");
  return `${base.replace(/^http/, "ws")}/v1/rooms/${room}/ws`;
}

export function buildPairUri(i: PairInvite): string {
  const q = new URLSearchParams({ v: String(i.v), relay: i.relay, room: i.room, pk: i.pk, ps: i.ps, exp: String(i.exp) });
  return `shipherd://pair?${q.toString()}`;
}

/** 扫到的码：不是合规的 shipherd://pair 就是 null。不检查过期（扫码的一方按自己的钟看 exp）。 */
export function parsePairUri(s: string): PairInvite | null {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "shipherd:" || (u.host || u.pathname.replace(/^\/+/, "")) !== "pair") return null;
  const q = u.searchParams;
  const relay = normalizeRelayUrl(q.get("relay") ?? "");
  const exp = Number(q.get("exp"));
  const room = q.get("room");
  const pk = q.get("pk");
  const ps = q.get("ps");
  if (q.get("v") !== "1" || !relay || !Number.isSafeInteger(exp) || exp <= 0) return null;
  if (!isB64url(room, 16) || !isB64url(pk, 32) || !isB64url(ps, 32)) return null;
  return { v: 1, relay, room, pk, ps, exp };
}

// ———————————————————————————— 中转：WebSocket 帧 ————————————————————————————

export type MobileRole = "desktop" | "phone";

/**
 * 连上以后发的第一帧。三种：
 * - 桌面：role desktop + token；
 * - 配好的手机：role phone + token；
 * - 正在配对的手机：role phone + pairToken + phoneTokenHash（中转核对 pairToken，记下这台手机以后用的 token 的 hash）。
 */
export interface HelloFrame {
  t: "hello";
  v: number;
  role: MobileRole;
  token?: string;
  pairToken?: string;
  phoneTokenHash?: string;
}

/** 密文。k：pair 用配对密钥加的（只有 pair_* 三种消息），session 用设备密钥加的。中转原样转给另一边。 */
export interface DataFrame {
  t: "m";
  k: "pair" | "session";
  /** 24 字节随机 nonce。 */
  n: string;
  /** secretbox 的输出（密文 + 16 字节 MAC）。 */
  c: string;
}

export type ClientFrame = HelloFrame | DataFrame;

export interface WelcomeFrame {
  t: "welcome";
  v: number;
  /** 另一边现在连着没有。 */
  peer: boolean;
}

/** 另一边连上、断开了。 */
export interface PeerFrame {
  t: "peer";
  online: boolean;
}

export const RELAY_ERRORS = [
  "bad_request", "unsupported_version", "auth_failed", "room_not_found", "room_exists", "pairing_expired", "pairing_used",
  "replaced", "rate_limited", "quota_exceeded", "too_large", "hello_timeout", "internal",
] as const;
export type RelayErrorCode = (typeof RELAY_ERRORS)[number];

/** 出错：WebSocket 上是关连接前的最后一帧；HTTP 是错误响应的正文（不带 t）。retryAfter 是秒。 */
export interface ErrorFrame {
  t: "error";
  error: RelayErrorCode;
  retryAfter?: number;
}

export type RelayFrame = WelcomeFrame | PeerFrame | DataFrame | ErrorFrame;

/** 中转关 WebSocket 用的 code。 */
export const RELAY_CLOSE = {
  badRequest: 4000,
  replaced: 4001,
  authFailed: 4003,
  roomNotFound: 4004,
  helloTimeout: 4008,
  tooLarge: 4009,
  rateLimited: 4029,
} as const;

/**
 * 连接被关以后客户端怎么做：
 * - stop：认证失败（token 不对、配对码过期或用过了）。不再重连，界面上说要重新配对；
 *   中转不支持这个协议版本（4000 前面那帧 error 是 unsupported_version）也是 stop：重连也一样，界面上说要升级；
 * - unpaired：房间没了（另一边解除了配对）。删掉本地的配对；
 * - slow：额度用完、限流，或被同一身份的新连接顶掉。至少等 SLOW_RETRY_MS（有 retryAfter 按它）；
 * - retry：其余（网络断了、中转重启、协议错误）。按退避重连。
 */
export function closeAction(code: number, error?: RelayErrorCode | null): "stop" | "unpaired" | "slow" | "retry" {
  if (code === RELAY_CLOSE.authFailed) return "stop";
  if (code === RELAY_CLOSE.badRequest && error === "unsupported_version") return "stop";
  if (code === RELAY_CLOSE.roomNotFound) return "unpaired";
  if (code === RELAY_CLOSE.rateLimited || code === RELAY_CLOSE.replaced) return "slow";
  return "retry";
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function json(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function dataFrame(o: Record<string, unknown>): DataFrame | null {
  if ((o.k !== "pair" && o.k !== "session") || !isB64url(o.n, 24) || !isB64url(o.c) || (o.c as string).length < 22) return null;
  return { t: "m", k: o.k, n: o.n as string, c: o.c as string };
}

/** 中转收到的一帧（中转用）。多余的字段忽略。 */
export function parseClientFrame(raw: string): ClientFrame | null {
  const o = json(raw);
  if (!isObj(o)) return null;
  if (o.t === "m") return dataFrame(o);
  if (o.t !== "hello" || typeof o.v !== "number" || (o.role !== "desktop" && o.role !== "phone")) return null;
  const token = isB64url(o.token, 32);
  const pairing = isB64url(o.pairToken, 32) && isB64url(o.phoneTokenHash, 32);
  // 正好一种凭据；桌面不能拿配对码进来。
  if (token === pairing || (pairing && o.role !== "phone")) return null;
  return token
    ? { t: "hello", v: o.v, role: o.role, token: o.token as string }
    : { t: "hello", v: o.v, role: o.role, pairToken: o.pairToken as string, phoneTokenHash: o.phoneTokenHash as string };
}

/** 客户端收到的一帧。不认识的帧返回 null（照规矩忽略）；不认识的错误码当 internal。 */
export function parseRelayFrame(raw: string): RelayFrame | null {
  const o = json(raw);
  if (!isObj(o)) return null;
  if (o.t === "m") return dataFrame(o);
  if (o.t === "welcome" && typeof o.v === "number" && typeof o.peer === "boolean") return { t: "welcome", v: o.v, peer: o.peer };
  if (o.t === "peer" && typeof o.online === "boolean") return { t: "peer", online: o.online };
  if (o.t === "error") {
    const error = (RELAY_ERRORS as readonly unknown[]).includes(o.error) ? (o.error as RelayErrorCode) : "internal";
    const retryAfter = retryAfterSeconds(o.retryAfter);
    return { t: "error", error, ...(retryAfter !== undefined && { retryAfter }) };
  }
  return null;
}

// ———————————————————————————— 中转：HTTP ————————————————————————————

/** POST /v1/rooms（桌面，不带 Authorization）：建房间。201 成功，409 room_exists（换个 id 再建）。 */
export interface CreateRoomRequest {
  room: string;
  /** tokenHash(desktopToken)。 */
  desktopTokenHash: string;
  /** tokenHash(pairToken)。 */
  pairTokenHash: string;
  /** 配对码过期时间（毫秒时间戳），最多是现在 + PAIRING_TTL_MS。 */
  pairExpiresAt: number;
}

/** PUT /v1/rooms/:room/apns（手机的 token）：登记 APNs device token。204。 */
export interface RegisterApnsRequest {
  /** APNs device token，十六进制。 */
  token: string;
  env: "sandbox" | "production";
}

export const PUSH_KINDS = ["ask", "ci_failed", "mergeable"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** POST /v1/rooms/:room/push（桌面的 token）：让中转发一条 APNs。只带不含具体内容的话。 */
export interface PushRequest {
  kind: PushKind;
  title: string;
  body: string;
  /** apns-collapse-id：同一种只留最新一条。 */
  collapseId: string;
  /** 角标（待回答的问题数）；不给就不改。 */
  badge?: number;
}

/** 202：交给苹果了；200 + delivered false：手机还没登记 APNs token。 */
export interface PushResponse {
  delivered: boolean;
  reason?: "no_device";
}

// ———————————————————————————— 端到端消息 ————————————————————————————

/** 「待你决定」里的一条（ask_user）。 */
export interface MobileQuestion {
  /** 桌面的条目 id：回答时带回来。 */
  id: number;
  sessionId: string;
  /** 谁问的："BTL-302"、"epic 手机端 的总控"、"Shipherd 总控"。 */
  who: string;
  ticket: string | null;
  title: string | null;
  question: string;
  context: string | null;
  options: string[];
  askedAt: number;
}

export type MobileRowStatus = "needs_you" | "stuck" | "limited" | "working" | "hibernated" | "idle" | "waiting";

export interface MobilePr {
  number: number;
  state: "open" | "merged" | "closed";
  ci: "pending" | "passing" | "failing" | "none" | "unknown";
}

/** 「现在」页的一行（只读）。sessionId 是捎话的目标。 */
export interface MobileNowRow {
  sessionId: string;
  who: string;
  ticket: string | null;
  title: string | null;
  /** 所属的 epic 名字；不属于任何 epic 为 null。 */
  epic: string | null;
  status: MobileRowStatus;
  /** 需要你的理由（等你确认、卡住的原因）；没有为 null。 */
  needsYou: string | null;
  /** 还没答的提问数。 */
  questions: number;
  prs: MobilePr[];
}

export interface MobileNow {
  counts: { running: number; needsYou: number; stuck: number };
  rows: MobileNowRow[];
  /** 行太多、太长，没放全（手机上提示「完整的看桌面」）。 */
  truncated: boolean;
}

/** 桌面现在的样子：手机连上、发 sync、桌面上有变化时发（限流）。整份替换手机上的，不做增量。 */
export interface MobileState {
  at: number;
  questions: MobileQuestion[];
  now: MobileNow;
}

export type AnswerFailure = "already_answered" | "not_found" | "too_long" | "bad_request" | "failed";
export type SendFailure = "not_found" | "too_long" | "bad_request" | "failed";

export interface MessageBodies {
  // 配对（k = pair）
  pair_request: { phonePk: string; phoneName: string; app: string };
  pair_accept: { desktopName: string };
  pair_reject: { reason: "expired" | "used" | "bad_request" };
  // 手机 → 桌面（k = session）
  sync: Record<string, never>;
  answer: { reqId: string; questionId: number; text: string };
  send: { reqId: string; sessionId: string; text: string };
  // 桌面 → 手机（k = session）
  state: MobileState;
  answer_result: { reqId: string; ok: boolean; reason?: AnswerFailure };
  /** delivery：sent 已经输入进去；queued 在信箱里排着（session 在忙、关着）。 */
  send_result: { reqId: string; ok: boolean; reason?: SendFailure; delivery?: "sent" | "queued" };
  error: { code: "unsupported_version" | "bad_request" | "rate_limited"; reqId?: string };
  // 两边都能发
  unpair: Record<string, never>;
}
export type MessageType = keyof MessageBodies;

/** 解密后的明文（UTF-8 JSON）。seq 每个方向各自严格递增；ts 是发送方的毫秒时间。 */
export interface Envelope<T extends MessageType = MessageType> {
  v: number;
  type: T;
  seq: number;
  ts: number;
  body: MessageBodies[T];
}

/** 谁能发哪种。 */
export const SENT_BY: Record<MessageType, MobileRole | "both"> = {
  pair_request: "phone", pair_accept: "desktop", pair_reject: "desktop",
  sync: "phone", answer: "phone", send: "phone",
  state: "desktop", answer_result: "desktop", send_result: "desktop", error: "both",
  unpair: "both",
};

/** pair_* 用配对密钥（k = pair），其余用设备密钥（k = session）。 */
export const PAIR_TYPES: readonly MessageType[] = ["pair_request", "pair_accept", "pair_reject"];

export type EnvelopeError = "unsupported_version" | "bad_request" | "too_long" | "unknown_type";
/** 出错时 type 是认得的种类（answer、send 的错误回 answer_result、send_result，带上 reqId）。 */
export type ParsedEnvelope = { ok: true; env: Envelope } | { ok: false; code: EnvelopeError; type?: MessageType; reqId?: string };

const shortStr = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
const nonEmpty = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
/** 正的安全整数（seq、ts 的格式）。 */
export const isPosInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
const posInt = isPosInt;

/** 正文：手机发来的 answer、send 的 text。超长单独报 too_long（不截）。 */
function textCheck(x: unknown): "ok" | "too_long" | "bad" {
  if (!nonEmpty(x)) return "bad";
  return x.length > MAX_TEXT_CHARS ? "too_long" : "ok";
}

/** 校验 body；返回 null 是合规，否则是错误码。只校验 from 这一方能发的种类。 */
function bodyError(type: MessageType, b: Record<string, unknown>): EnvelopeError | null {
  switch (type) {
    case "sync":
    case "unpair":
      return null;
    case "pair_request":
      return isB64url(b.phonePk, 32) && shortStr(b.phoneName, MAX_NAME_CHARS) && shortStr(b.app, MAX_NAME_CHARS) ? null : "bad_request";
    case "pair_accept":
      return shortStr(b.desktopName, MAX_NAME_CHARS) ? null : "bad_request";
    case "pair_reject":
      return b.reason === "expired" || b.reason === "used" || b.reason === "bad_request" ? null : "bad_request";
    case "answer": {
      if (!shortStr(b.reqId, MAX_ID_CHARS) || !posInt(b.questionId)) return "bad_request";
      const t = textCheck(b.text);
      return t === "ok" ? null : t === "too_long" ? "too_long" : "bad_request";
    }
    case "send": {
      if (!shortStr(b.reqId, MAX_ID_CHARS) || !shortStr(b.sessionId, MAX_ID_CHARS)) return "bad_request";
      const t = textCheck(b.text);
      return t === "ok" ? null : t === "too_long" ? "too_long" : "bad_request";
    }
    case "state":
      return isObj(b.now) && Array.isArray(b.questions) && typeof b.at === "number" ? null : "bad_request";
    case "answer_result":
    case "send_result":
      return shortStr(b.reqId, MAX_ID_CHARS) && typeof b.ok === "boolean" ? null : "bad_request";
    case "error":
      return typeof b.code === "string" ? null : "bad_request";
  }
}

/**
 * 解密后的明文 → 一条消息。from 是发来的一方（收的一方用它拒掉对方不该发的种类）。
 * 版本比自己新：unsupported_version；种类不认识：unknown_type（照规矩忽略，不回错误）；带 reqId 的错误把 reqId 带回来。
 * 只看格式，不看 seq、ts 新不新（那是收的一方按自己记的状态判断）。
 */
export function parseEnvelope(x: unknown, from: MobileRole): ParsedEnvelope {
  if (!isObj(x) || typeof x.v !== "number") return { ok: false, code: "bad_request" };
  if (x.v > MOBILE_PROTOCOL_VERSION) return { ok: false, code: "unsupported_version" };
  if (typeof x.type !== "string" || !(x.type in SENT_BY)) return { ok: false, code: "unknown_type" };
  const type = x.type as MessageType;
  const body = isObj(x.body) ? x.body : null;
  const reqId = { type, ...(body && shortStr(body.reqId, MAX_ID_CHARS) ? { reqId: body.reqId } : {}) };
  if (!posInt(x.seq) || !posInt(x.ts) || !body) return { ok: false, code: "bad_request", ...reqId };
  const sender = SENT_BY[type];
  if (sender !== "both" && sender !== from) return { ok: false, code: "bad_request", ...reqId };
  const err = bodyError(type, body);
  if (err) return { ok: false, code: err, ...reqId };
  return { ok: true, env: { v: x.v, type, seq: x.seq, ts: x.ts, body } as Envelope };
}
