import { describe, expect, it } from "vitest";
import {
  MAX_RETRY_AFTER_S, MOBILE_PROTOCOL_VERSION, MAX_TEXT_CHARS, retryAfterSeconds, PAIRING_TTL_MS, buildPairUri, parseClientFrame, parseEnvelope, parsePairUri, parseRelayFrame, relayWsUrl,
  closeAction, isB64url, type PairInvite,
} from "./mobile-protocol";

const b = (n: number): string => "A".repeat(n);
const invite: PairInvite = { v: 1, relay: "https://relay.example.workers.dev", room: b(22), pk: b(43), ps: b(43), exp: 1_800_000_000_000 };

describe("pairing QR (shipherd://pair)", () => {
  it("round-trips every field", () => {
    const uri = buildPairUri(invite);
    expect(uri.startsWith("shipherd://pair?")).toBe(true);
    expect(parsePairUri(uri)).toEqual(invite);
  });

  it("accepts a loopback http relay (local mock) but no other plain http", () => {
    expect(parsePairUri(buildPairUri({ ...invite, relay: "http://127.0.0.1:8787" }))?.relay).toBe("http://127.0.0.1:8787");
    expect(parsePairUri(buildPairUri({ ...invite, relay: "http://relay.example.com" }))).toBeNull();
  });

  it("rejects a wrong version, bad base64url lengths, missing fields and credentials in the relay URL", () => {
    expect(parsePairUri(buildPairUri(invite).replace("v=1", "v=2"))).toBeNull();
    expect(parsePairUri(buildPairUri({ ...invite, pk: b(42) }))).toBeNull();
    expect(parsePairUri(buildPairUri({ ...invite, room: "a+b/" + b(18) }))).toBeNull();
    expect(parsePairUri(buildPairUri({ ...invite, relay: "https://u:p@relay.example.com" }))).toBeNull();
    expect(parsePairUri("shipherd://pair?v=1")).toBeNull();
    expect(parsePairUri("https://example.com/pair?v=1")).toBeNull();
    expect(parsePairUri("not a url")).toBeNull();
  });

  it("derives the WebSocket URL from the relay base URL", () => {
    expect(relayWsUrl("https://relay.example.com/", b(22))).toBe(`wss://relay.example.com/v1/rooms/${b(22)}/ws`);
    expect(relayWsUrl("http://127.0.0.1:8787", b(22))).toBe(`ws://127.0.0.1:8787/v1/rooms/${b(22)}/ws`);
  });

  it("keeps the pairing window at ten minutes", () => {
    expect(PAIRING_TTL_MS).toBe(600_000);
  });
});

describe("base64url", () => {
  it("knows the unpadded lengths of 16, 24 and 32 bytes", () => {
    expect(isB64url(b(22), 16)).toBe(true);
    expect(isB64url(b(32), 24)).toBe(true);
    expect(isB64url(b(43), 32)).toBe(true);
    expect(isB64url(b(43) + "=", 32)).toBe(false);
    expect(isB64url(b(44), 32)).toBe(false);
  });
});

describe("relay frames", () => {
  it("parses the client frames the relay accepts", () => {
    expect(parseClientFrame(JSON.stringify({ t: "hello", v: 1, role: "desktop", token: b(43) }))).toMatchObject({ t: "hello", role: "desktop" });
    expect(parseClientFrame(JSON.stringify({ t: "hello", v: 1, role: "phone", pairToken: b(43), phoneTokenHash: b(43) }))).toMatchObject({ t: "hello", role: "phone" });
    expect(parseClientFrame(JSON.stringify({ t: "m", k: "session", n: b(32), c: b(40) }))).toMatchObject({ t: "m" });
  });

  it("rejects hellos that carry both or neither credential, desktops that try to pair, and junk", () => {
    expect(parseClientFrame(JSON.stringify({ t: "hello", v: 1, role: "phone" }))).toBeNull();
    expect(parseClientFrame(JSON.stringify({ t: "hello", v: 1, role: "phone", token: b(43), pairToken: b(43), phoneTokenHash: b(43) }))).toBeNull();
    expect(parseClientFrame(JSON.stringify({ t: "hello", v: 1, role: "desktop", pairToken: b(43), phoneTokenHash: b(43) }))).toBeNull();
    expect(parseClientFrame(JSON.stringify({ t: "m", k: "other", n: b(32), c: b(40) }))).toBeNull();
    expect(parseClientFrame("{")).toBeNull();
    expect(parseClientFrame(JSON.stringify({ t: "hello", v: 1, role: "phone", token: b(43), extra: 1 }))).toMatchObject({ t: "hello" });
  });

  it("parses what the relay sends back", () => {
    expect(parseRelayFrame(JSON.stringify({ t: "welcome", v: 1, peer: true }))).toEqual({ t: "welcome", v: 1, peer: true });
    expect(parseRelayFrame(JSON.stringify({ t: "peer", online: false }))).toEqual({ t: "peer", online: false });
    expect(parseRelayFrame(JSON.stringify({ t: "error", error: "rate_limited", retryAfter: 60 }))).toEqual({ t: "error", error: "rate_limited", retryAfter: 60 });
    expect(parseRelayFrame(JSON.stringify({ t: "error", error: "something_new" }))).toEqual({ t: "error", error: "internal" });
    expect(parseRelayFrame(JSON.stringify({ t: "future_frame" }))).toBeNull();
  });

  it("caps retryAfter at a day, so a huge value never turns into an instant retry", () => {
    expect(parseRelayFrame(JSON.stringify({ t: "error", error: "quota_exceeded", retryAfter: 31 * 86_400 }))).toEqual({ t: "error", error: "quota_exceeded", retryAfter: MAX_RETRY_AFTER_S });
    expect(retryAfterSeconds(1e300)).toBe(MAX_RETRY_AFTER_S);
    expect(retryAfterSeconds(Infinity)).toBeUndefined();
    expect(retryAfterSeconds(-5)).toBeUndefined();
    expect(retryAfterSeconds("60")).toBeUndefined();
    expect(retryAfterSeconds(1.2)).toBe(2);
  });
});

describe("what a client does when the relay closes the socket", () => {
  it("stops for good on auth failure and a deleted room, waits long on quota, backs off otherwise", () => {
    expect(closeAction(4003)).toBe("stop");
    // 中转不支持这个版本：重连没用，停下、提示升级
    expect(closeAction(4000, "unsupported_version")).toBe("stop");
    expect(closeAction(4000, "bad_request")).toBe("retry");
    expect(closeAction(1006, "unsupported_version")).toBe("retry");
    expect(closeAction(4004)).toBe("unpaired");
    expect(closeAction(4029)).toBe("slow");
    expect(closeAction(4001)).toBe("slow");
    for (const code of [1000, 1001, 1006, 1011, 1012, 1013, 4000, 4008, 4009]) expect(closeAction(code), String(code)).toBe("retry");
  });
});

describe("end-to-end envelopes", () => {
  const env = (type: string, body: unknown, extra: Record<string, unknown> = {}) => ({ v: MOBILE_PROTOCOL_VERSION, type, seq: 5, ts: 1_800_000_000_000, body, ...extra });

  it("accepts each phone → desktop message", () => {
    expect(parseEnvelope(env("sync", {}), "phone")).toMatchObject({ ok: true });
    expect(parseEnvelope(env("answer", { reqId: "r1", questionId: 12, text: "用方案二" }), "phone")).toMatchObject({ ok: true });
    expect(parseEnvelope(env("send", { reqId: "r2", sessionId: "s-1", text: "先别 push" }), "phone")).toMatchObject({ ok: true });
    expect(parseEnvelope(env("unpair", {}), "phone")).toMatchObject({ ok: true });
    expect(parseEnvelope(env("pair_request", { phonePk: b(43), phoneName: "iPhone", app: "1.0.0" }), "phone")).toMatchObject({ ok: true });
  });

  it("rejects desktop-only types coming from the phone and the reverse", () => {
    expect(parseEnvelope(env("state", { at: 1, questions: [], now: { counts: { running: 0, needsYou: 0, stuck: 0 }, rows: [], truncated: false } }), "phone")).toMatchObject({ ok: false, code: "bad_request" });
    expect(parseEnvelope(env("answer", { reqId: "r1", questionId: 1, text: "x" }), "desktop")).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("rejects text over the limit instead of cutting it, and empty text", () => {
    expect(parseEnvelope(env("send", { reqId: "r", sessionId: "s", text: "x".repeat(MAX_TEXT_CHARS + 1) }), "phone")).toMatchObject({ ok: false, code: "too_long", type: "send", reqId: "r" });
    expect(parseEnvelope(env("send", { reqId: "r", sessionId: "s", text: "x".repeat(MAX_TEXT_CHARS) }), "phone")).toMatchObject({ ok: true });
    expect(parseEnvelope(env("answer", { reqId: "r", questionId: 1, text: "   " }), "phone")).toMatchObject({ ok: false, code: "bad_request", reqId: "r" });
  });

  it("answers a newer protocol version with unsupported_version", () => {
    expect(parseEnvelope({ ...env("sync", {}), v: 2 }, "phone")).toMatchObject({ ok: false, code: "unsupported_version" });
  });

  it("rejects seq and ts that are not safe positive integers", () => {
    expect(parseEnvelope(env("sync", {}, { seq: 0 }), "phone")).toMatchObject({ ok: false });
    expect(parseEnvelope(env("sync", {}, { seq: Number.MAX_SAFE_INTEGER + 2 }), "phone")).toMatchObject({ ok: false });
    expect(parseEnvelope(env("sync", {}, { seq: 1.5 }), "phone")).toMatchObject({ ok: false });
    expect(parseEnvelope(env("sync", {}, { ts: "now" }), "phone")).toMatchObject({ ok: false });
  });

  it("ignores unknown types (a newer peer) instead of treating them as errors", () => {
    expect(parseEnvelope(env("something_later", { a: 1 }), "phone")).toMatchObject({ ok: false, code: "unknown_type" });
  });
});
