// 手机桥在主进程、worker、界面之间共用的类型（BTL-302）。和手机之间的线上格式在 mobile-protocol.ts。
import { PUSH_KINDS, type PushKind } from "./mobile-protocol";

/** 配好的手机：存在 secrets 里（加密），只有主线程读写，启动 worker 时交给它。 */
export interface StoredPairing {
  relay: string;
  room: string;
  /** 桌面这次配对的私钥（base64url）。 */
  deskSk: string;
  /** 桌面在中转上的 token（base64url）。 */
  deskToken: string;
  phonePk: string;
  phoneName: string;
  pairedAt: number;
}

export const BRIDGE_PROBLEMS = [
  "no_relay",
  "relay_unreachable",
  "quota",
  "auth_failed",
  "pairing_expired",
  "pairing_failed",
  "unpaired_remotely",
  "no_encryption",
  "worker_crashed",
  "upgrade_needed",
] as const;
export type BridgeProblem = (typeof BRIDGE_PROBLEMS)[number];

/** off：没在连；connecting；online：连上中转了；retrying：断了，retryAt 再试；stopped：中转不认这台桌面了。 */
export type BridgeLink = "off" | "connecting" | "online" | "retrying" | "stopped";

export interface BridgeStatus {
  link: BridgeLink;
  /** 手机现在连在中转上。 */
  peer: boolean;
  /** 正在配对：二维码内容和过期时间。 */
  pairing: { uri: string; exp: number } | null;
  paired: { phoneName: string; pairedAt: number } | null;
  problem: BridgeProblem | null;
  retryAt: number | null;
}

/** 开始配对的结果：二维码里的 shipherd://pair 链接和过期时间，或者为什么开始不了。 */
export type PairStartResult = { ok: true; uri: string; exp: number } | { ok: false; problem: BridgeProblem | "paired" | "failed" };

/** 改中转地址：不是 https（本机的 http 除外）就不收。 */
export type SetRelayResult = { ok: true; view: MobileBridgeView } | { ok: false };

/** 设置页看到的：开关、中转地址、桥的状态（开关关着时 status 为 null）。 */
export interface MobileBridgeView {
  enabled: boolean;
  relay: string;
  status: BridgeStatus | null;
  /** 配好的手机：开着时和 status.paired 一样；关着时从存下的配对读（不起线程、不连网），好让用户关着也能解除配对。 */
  paired: { phoneName: string; pairedAt: number } | null;
}

export const MOBILE_OFF_VIEW: MobileBridgeView = { enabled: false, relay: "", status: null, paired: null };

export const OFF_STATUS: BridgeStatus = { link: "off", peer: false, pairing: null, paired: null, problem: null, retryAt: null };

/** 存下来的配对要长这样才用（坏了就当没配对）。 */
/** 开关关着时解除了配对、还没从中转上删掉的房间（第 9.6 节）：下次打开手机桥时删。和配对一样加密存着。 */
export interface OrphanRoom {
  relay: string;
  room: string;
  deskToken: string;
}

/** 最多记这么多个（每次关着开关解除配对加一个，删掉了就去掉）。 */
export const ORPHAN_ROOMS_MAX = 8;

export function parseOrphanRooms(raw: string | null): OrphanRoom[] {
  if (!raw) return [];
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(x)) return [];
  return x
    .filter((o): o is OrphanRoom => !!o && typeof o === "object" && ["relay", "room", "deskToken"].every((k) => typeof (o as Record<string, unknown>)[k] === "string" && ((o as Record<string, string>)[k] as string).length > 0))
    .map((o) => ({ relay: o.relay, room: o.room, deskToken: o.deskToken }))
    .slice(-ORPHAN_ROOMS_MAX);
}

/** 一小时里推过的时间最多记这么多（够判断每小时上限）。 */
const PUSH_HOUR_KEEP = 64;

/**
 * 推送的限流（第 10 节）：中转说等到什么时候、每种上次推的时间、最近一小时推过的时间。
 * 主线程存在设置里，worker 重起、开关关了又开都接着用，不会提前推。
 */
export interface PushLimits {
  blockedUntil: number;
  at: Partial<Record<PushKind, number>>;
  hour: number[];
}

export function parsePushLimits(raw: string | null): PushLimits | null {
  if (!raw) return null;
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!num(o.blockedUntil) || !Array.isArray(o.hour) || !o.hour.every(num) || !o.at || typeof o.at !== "object") return null;
  const at: Partial<Record<PushKind, number>> = {};
  for (const k of PUSH_KINDS) {
    const v = (o.at as Record<string, unknown>)[k];
    if (num(v)) at[k] = v;
  }
  return { blockedUntil: o.blockedUntil, at, hour: o.hour.slice(-PUSH_HOUR_KEEP) };
}

export function parseStoredPairing(raw: string | null): StoredPairing | null {
  if (!raw) return null;
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const str = (k: string) => typeof o[k] === "string" && (o[k] as string).length > 0;
  if (!["relay", "room", "deskSk", "deskToken", "phonePk", "phoneName"].every(str) || typeof o.pairedAt !== "number") return null;
  return {
    relay: o.relay as string, room: o.room as string, deskSk: o.deskSk as string, deskToken: o.deskToken as string,
    phonePk: o.phonePk as string, phoneName: o.phoneName as string, pairedAt: o.pairedAt,
  };
}
