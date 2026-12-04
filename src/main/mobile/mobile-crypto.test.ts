import { describe, expect, it } from "vitest";
import nacl from "tweetnacl";
import { MAX_PLAINTEXT_BYTES } from "../../shared/mobile-protocol";
import { fromB64url, keyPairFromSecret, openFrame, pairKeys, sealFrame, sessionKeys, toB64url, tokenHash } from "./mobile-crypto";

const fill = (n: number, v: number): Uint8Array => new Uint8Array(n).fill(v);

describe("base64url", () => {
  it("round-trips without padding", () => {
    for (const n of [0, 1, 2, 3, 16, 24, 32, 33]) {
      const bytes = nacl.randomBytes(n);
      const s = toB64url(bytes);
      expect(s).not.toMatch(/[=+/]/);
      expect([...fromB64url(s)]).toEqual([...bytes]);
    }
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => fromB64url("ab+/")).toThrow();
  });
});

describe("key derivation (the vectors in docs/mobile/protocol.md)", () => {
  const desk = keyPairFromSecret(fill(32, 1));
  const phone = keyPairFromSecret(fill(32, 2));
  const ps = fill(32, 3);
  const room = fill(16, 4);

  it("pairing keys and the pairing token come only from the pairing secret", () => {
    const k = pairKeys(ps);
    expect(k.p2d).not.toEqual(k.d2p);
    expect(toB64url(k.pairToken)).toBe("N7s3juxwst1HIJF7ZcNhsfCjKzvCcjZDPLXicqo--5o");
    expect(toB64url(k.p2d)).toBe("ycy9aEW3-J08fwQeJMrYMcPgYWe4LUacPXn9PuiVG3g");
    expect(toB64url(k.d2p)).toBe("HOga6tz1o7qALqRAGvTV4korH8mx0WBo6PfnN2jiFoI");
  });

  it("token hashes are fixed", () => {
    expect(tokenHash(fill(32, 5))).toBe("ghbPxaACj03F9FH9ccRnL43QvDt2den7TRG_vmKjqjI");
  });

  it("both sides derive the same directional keys and they differ per direction", () => {
    const d = sessionKeys("desktop", desk.secretKey, phone.publicKey, room);
    const p = sessionKeys("phone", phone.secretKey, desk.publicKey, room);
    expect(d.send).toEqual(p.recv);
    expect(d.recv).toEqual(p.send);
    expect(d.send).not.toEqual(d.recv);
    expect(toB64url(desk.publicKey)).toBe("pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk");
    expect(toB64url(phone.publicKey)).toBe("zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk");
    expect(toB64url(d.send)).toBe("5_lJOgr99hvBbpUhrOFT5UTfk8OFBWxDf2SvtPAI4r0");
    expect(toB64url(d.recv)).toBe("0nj341-ew059MGdsiWOFII771xpxYrNjrz9OAUdfRhk");
  });

  it("a different room gives different keys", () => {
    const a = sessionKeys("desktop", desk.secretKey, phone.publicKey, room);
    const b = sessionKeys("desktop", desk.secretKey, phone.publicKey, fill(16, 9));
    expect(a.send).not.toEqual(b.send);
  });
});

describe("sealing", () => {
  const key = fill(32, 7);

  it("round-trips a JSON message and fails closed on tampering or the wrong key", () => {
    const f = sealFrame(key, "session", { v: 1, type: "sync", seq: 1, ts: 2, body: {} });
    expect(f.t).toBe("m");
    expect(openFrame(key, f)).toEqual({ v: 1, type: "sync", seq: 1, ts: 2, body: {} });
    expect(openFrame(fill(32, 8), f)).toBeNull();
    const c = fromB64url(f.c);
    c[0] ^= 1;
    expect(openFrame(key, { ...f, c: toB64url(c) })).toBeNull();
    expect(openFrame(key, { ...f, n: toB64url(fill(24, 0)) })).toBeNull();
  });

  it("uses a fresh nonce every time", () => {
    const a = sealFrame(key, "session", { a: 1 });
    const b = sealFrame(key, "session", { a: 1 });
    expect(a.n).not.toBe(b.n);
    expect(a.c).not.toBe(b.c);
  });

  it("refuses a plaintext over the limit instead of sending a frame the relay drops", () => {
    expect(() => sealFrame(key, "session", { s: "x".repeat(MAX_PLAINTEXT_BYTES) })).toThrow(/too large/);
  });

  it("matches the fixed-nonce vector in the protocol doc", () => {
    const plain = new TextEncoder().encode('{"v":1,"type":"sync","seq":1,"ts":1800000000000,"body":{}}');
    expect(toB64url(nacl.secretbox(plain, fill(24, 8), key))).toBe("SlhvGnvKgIZQW2Rqiixhs2PkCd-_BarWin_Nec-C6zcNRtmyjnzb32Mrh8cIPJyJxOkVjGFe_hM91l8I95eh1dzOcH8xh9fhuds");
    expect(openFrame(key, { t: "m", k: "session", n: toB64url(fill(24, 8)), c: "SlhvGnvKgIZQW2Rqiixhs2PkCd-_BarWin_Nec-C6zcNRtmyjnzb32Mrh8cIPJyJxOkVjGFe_hM91l8I95eh1dzOcH8xh9fhuds" })).toMatchObject({ type: "sync", seq: 1 });
  });

  it("returns null for a plaintext that is not JSON", () => {
    const n = nacl.randomBytes(24);
    const c = nacl.secretbox(new TextEncoder().encode("not json"), n, key);
    expect(openFrame(key, { t: "m", k: "session", n: toB64url(n), c: toB64url(c) })).toBeNull();
  });
});
