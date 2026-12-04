// 手机端协议的加解密（BTL-302，docs/mobile/protocol.md「密钥」一节）：tweetnacl，纯 JS，Node、Workers、React Native 上结果一样。
// Electron 的 BoringSSL 没有 chacha20-poly1305，所以不用 node:crypto。只在手机桥的 worker 线程里用。
import nacl from "tweetnacl";
import { MAX_PLAINTEXT_BYTES, type DataFrame, type MobileRole } from "../../shared/mobile-protocol";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]));

/** 不带 = 的 base64url（不依赖 Buffer，手机端照抄也能用）。 */
export function toB64url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = [B64[(n >> 18) & 63], B64[(n >> 12) & 63], B64[(n >> 6) & 63], B64[n & 63]];
    out += chars.slice(0, Math.min(4, bytes.length - i + 1)).join("");
  }
  return out;
}

export function fromB64url(s: string): Uint8Array {
  if (s.length % 4 === 1) throw new Error("bad base64url length");
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    let n = 0;
    const chunk = s.slice(i, i + 4);
    for (let j = 0; j < 4; j++) {
      const v = j < chunk.length ? B64_INDEX.get(chunk[j]!) : 0;
      if (v === undefined) throw new Error("bad base64url character");
      n = (n << 6) | v;
    }
    const bytes = [(n >> 16) & 255, (n >> 8) & 255, n & 255].slice(0, chunk.length - 1);
    for (const b of bytes) out[o++] = b;
  }
  return out;
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder("utf-8", { fatal: true });

/** H(label, ...parts) = SHA-512("shipherd-mobile/v1/" + label ‖ 0x00 ‖ part₁ ‖ 0x00 ‖ part₂ …) 的前 32 字节。 */
export function derive(label: string, ...parts: Uint8Array[]): Uint8Array {
  const chunks = [utf8.encode(`shipherd-mobile/v1/${label}`), ...parts.flatMap((p) => [new Uint8Array([0]), p])];
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  return nacl.hash(all).slice(0, 32);
}

export const randomBytes = (n: number): Uint8Array => nacl.randomBytes(n);

export function keyPairFromSecret(secretKey: Uint8Array): nacl.BoxKeyPair {
  return nacl.box.keyPair.fromSecretKey(secretKey);
}

export const newKeyPair = (): nacl.BoxKeyPair => nacl.box.keyPair();

/** 配对密钥（两个方向各一把）和给中转看的配对 token：都只从配对密钥 ps 来。中转只拿到 tokenHash(pairToken)，推不出 ps。 */
export function pairKeys(ps: Uint8Array): { p2d: Uint8Array; d2p: Uint8Array; pairToken: Uint8Array } {
  return { p2d: derive("pair-p2d", ps), d2p: derive("pair-d2p", ps), pairToken: derive("pair-token", ps) };
}

/** 中转只存 token 的 hash（base64url）。 */
export function tokenHash(token: Uint8Array): string {
  return toB64url(derive("token-hash", token));
}

/** 设备密钥：K = nacl.box.before(对方公钥, 自己私钥)；每个方向一把，和房间绑定。 */
export function sessionKeys(role: MobileRole, mySecret: Uint8Array, peerPublic: Uint8Array, room: Uint8Array): { send: Uint8Array; recv: Uint8Array } {
  const k = nacl.box.before(peerPublic, mySecret);
  const d2p = derive("d2p", k, room);
  const p2d = derive("p2d", k, room);
  return role === "desktop" ? { send: d2p, recv: p2d } : { send: p2d, recv: d2p };
}

/** 加密一条消息（JSON）成一帧。明文超过 MAX_PLAINTEXT_BYTES 直接抛错（中转会丢掉太大的帧，不如在这里就知道）。 */
export function sealFrame(key: Uint8Array, k: DataFrame["k"], message: unknown): DataFrame {
  const plain = utf8.encode(JSON.stringify(message));
  if (plain.length > MAX_PLAINTEXT_BYTES) throw new Error(`mobile message too large (${plain.length} bytes)`);
  const n = nacl.randomBytes(nacl.secretbox.nonceLength);
  return { t: "m", k, n: toB64url(n), c: toB64url(nacl.secretbox(plain, n, key)) };
}

/** 解开一帧：MAC 不对、不是 UTF-8 JSON 一律 null。 */
export function openFrame(key: Uint8Array, f: DataFrame): unknown {
  try {
    const plain = nacl.secretbox.open(fromB64url(f.c), fromB64url(f.n), key);
    if (!plain) return null;
    return JSON.parse(utf8d.decode(plain)) as unknown;
  } catch {
    return null;
  }
}
