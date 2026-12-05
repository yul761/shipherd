// 手机桥在主进程、worker、界面之间共用的类型（BTL-302）。和手机之间的线上格式在 mobile-protocol.ts。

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
