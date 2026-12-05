/**
 * 只给测试用：本机的假中转（BTL-302），照 docs/mobile/protocol.md 第 6、7 节实现房间、token、配对码、转发、推送。
 * 自己不开端口：测试把 http、upgrade 交给 loopback-recorder 的 startLoopbackRecorder（只听 127.0.0.1）。
 * WebSocket 只实现到够用：不分片的文本帧、close、ping/pong 控制帧。
 */
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { fromB64url, tokenHash } from "../mobile/mobile-crypto";
import {
  PAIRING_TTL_MS, PUSH_KINDS, isB64url, parseClientFrame, type CreateRoomRequest, type PushRequest, type RelayErrorCode, type RelayFrame,
} from "../../shared/mobile-protocol";

type Role = "desktop" | "phone";

interface HttpReq {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
interface HttpReply {
  status?: number;
  headers?: Record<string, string>;
  raw?: string;
}

export interface MockConn {
  role: Role | null;
  room: string;
  /** 这条连接收到的文本帧（hello 之后，含 ping）。 */
  received: string[];
  send(text: string): void;
  close(code: number, error?: RelayErrorCode, retryAfter?: number): void;
  closed: boolean;
}

export interface MockRoom {
  desktopTokenHash: string;
  pairTokenHash: string;
  pairExpiresAt: number;
  pairUsed: boolean;
  phoneTokenHash: string | null;
  apns: { token: string; env: string } | null;
  conns: Partial<Record<Role, MockConn>>;
}

export interface MockRelay {
  http(req: HttpReq): HttpReply;
  upgrade(req: { url: string; headers: Record<string, string | string[] | undefined> }, socket: Duplex, head: Uint8Array): void;
  rooms: Map<string, MockRoom>;
  pushes: (PushRequest & { room: string })[];
  /** 经过中转的数据帧（原样）。 */
  forwarded: { room: string; from: Role; text: string }[];
  /** 所有连接（含已关的）。 */
  conns: MockConn[];
  /** 拒绝新的 WebSocket 连接（直接断 TCP），HTTP 回 503：中转挂了。 */
  down: boolean;
  /** 额度用完：新连接 error{quota_exceeded} + 4029，HTTP 429。 */
  quota: boolean;
  /** 额度用完时回的 retryAfter（秒），默认 900。 */
  quotaRetryAfter: number;
  /** 中转支持的最高 hello.v（默认 1）；比它新的 hello 回 error{unsupported_version} + 4000。 */
  maxVersion: number;
  /** 把现有连接全断掉（模拟中转重启）。 */
  dropAll(code?: number): void;
  now: () => number;
}

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const hashOf = (b64: string): string => tokenHash(fromB64url(b64));
const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpReply => ({ status, headers, raw: JSON.stringify(body) });
const err = (status: number, error: RelayErrorCode, retryAfter?: number): HttpReply =>
  json(status, { error, ...(retryAfter !== undefined && { retryAfter }) }, retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {});

function frameBytes(opcode: number, payload: Uint8Array): Uint8Array {
  const n = payload.length;
  const head = n < 126 ? [0x80 | opcode, n] : n < 65536 ? [0x80 | opcode, 126, n >> 8, n & 255] : [0x80 | opcode, 127, 0, 0, 0, 0, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  const out = new Uint8Array(head.length + n);
  out.set(head, 0);
  out.set(payload, head.length);
  return out;
}

export function createMockRelay(o: { now?: () => number } = {}): MockRelay {
  const now = o.now ?? Date.now;
  const rooms = new Map<string, MockRoom>();
  const relay: MockRelay = {
    rooms, pushes: [], forwarded: [], conns: [], down: false, quota: false, quotaRetryAfter: 900, maxVersion: 1, now,
    http: (req) => handleHttp(req),
    upgrade: (req, socket, head) => handleUpgrade(req, socket, head),
    dropAll: (code = 1012) => {
      for (const c of relay.conns) if (!c.closed) c.close(code);
    },
  };

  function bearer(req: HttpReq): string | null {
    const h = req.headers.authorization;
    const v = Array.isArray(h) ? h[0] : h;
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(v ?? "");
    return m ? m[1]! : null;
  }

  function roleOf(room: MockRoom, token: string | null): Role | null {
    if (!token) return null;
    const h = hashOf(token);
    if (h === room.desktopTokenHash) return "desktop";
    if (room.phoneTokenHash !== null && h === room.phoneTokenHash) return "phone";
    return null;
  }

  function deleteRoom(id: string): void {
    const room = rooms.get(id);
    if (!room) return;
    rooms.delete(id);
    for (const c of Object.values(room.conns)) c?.close(4004, "room_not_found");
  }

  function handleHttp(req: HttpReq): HttpReply {
    if (relay.down) return err(503, "internal");
    if (relay.quota) return err(429, "quota_exceeded", relay.quotaRetryAfter);
    const path = req.url.split("?")[0]!;
    if (req.method === "GET" && path === "/v1/health") return json(200, { ok: true, v: 1 });
    if (req.method === "POST" && path === "/v1/rooms") {
      let b: Partial<CreateRoomRequest>;
      try {
        b = JSON.parse(req.body) as Partial<CreateRoomRequest>;
      } catch {
        return err(400, "bad_request");
      }
      if (!isB64url(b.room, 16) || !isB64url(b.desktopTokenHash, 32) || !isB64url(b.pairTokenHash, 32) || typeof b.pairExpiresAt !== "number") return err(400, "bad_request");
      if (b.pairExpiresAt > now() + PAIRING_TTL_MS + 5000) return err(400, "bad_request");
      if (rooms.has(b.room)) return err(409, "room_exists");
      rooms.set(b.room, { desktopTokenHash: b.desktopTokenHash, pairTokenHash: b.pairTokenHash, pairExpiresAt: b.pairExpiresAt, pairUsed: false, phoneTokenHash: null, apns: null, conns: {} });
      return json(201, {});
    }
    const m = /^\/v1\/rooms\/([A-Za-z0-9_-]{22})(\/apns|\/push)?$/.exec(path);
    if (!m) return err(404, "bad_request");
    const room = rooms.get(m[1]!);
    if (!room) return err(404, "room_not_found");
    const role = roleOf(room, bearer(req));
    if (!role) return err(401, "auth_failed");
    const sub = m[2] ?? "";
    if (sub === "" && req.method === "DELETE") {
      deleteRoom(m[1]!);
      return { status: 204, raw: "" };
    }
    if (sub === "/apns" && role === "phone" && req.method === "PUT") {
      const b = JSON.parse(req.body) as { token: string; env: string };
      room.apns = { token: b.token, env: b.env };
      return { status: 204, raw: "" };
    }
    if (sub === "/push" && role === "desktop" && req.method === "POST") {
      const b = JSON.parse(req.body) as PushRequest;
      if (!PUSH_KINDS.includes(b.kind) || typeof b.title !== "string" || b.title.length > 64 || typeof b.body !== "string" || b.body.length > 160) return err(400, "bad_request");
      relay.pushes.push({ ...b, room: m[1]! });
      return room.apns ? json(202, { delivered: true }) : json(200, { delivered: false, reason: "no_device" });
    }
    return err(400, "bad_request");
  }

  function handleUpgrade(req: { url: string; headers: Record<string, string | string[] | undefined> }, socket: Duplex, head: Uint8Array): void {
    if (relay.down) {
      socket.destroy();
      return;
    }
    const m = /^\/v1\/rooms\/([A-Za-z0-9_-]{22})\/ws$/.exec(req.url);
    const key = req.headers["sec-websocket-key"];
    if (!m || typeof key !== "string") {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn: MockConn = {
      role: null, room: m[1]!, received: [], closed: false,
      send: (text) => {
        if (!conn.closed) socket.write(frameBytes(1, new TextEncoder().encode(text)));
      },
      close: (code, error, retryAfter) => {
        if (conn.closed) return;
        if (error) conn.send(JSON.stringify({ t: "error", error, ...(retryAfter !== undefined && { retryAfter }) } satisfies RelayFrame));
        conn.closed = true;
        socket.write(frameBytes(8, new Uint8Array([code >> 8, code & 255])));
        socket.end();
        left(conn);
      },
    };
    relay.conns.push(conn);
    let buf = new Uint8Array(head);
    socket.on("data", (chunk: Uint8Array) => {
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf, 0);
      next.set(chunk, buf.length);
      buf = next;
      for (;;) {
        const f = readFrame(buf);
        if (!f) break;
        buf = buf.slice(f.size);
        if (f.opcode === 8) {
          const code = f.payload.length >= 2 ? (f.payload[0]! << 8) | f.payload[1]! : 1005;
          conn.close(code === 1005 ? 1000 : code);
        } else if (f.opcode === 9) {
          socket.write(frameBytes(10, f.payload));
        } else if (f.opcode === 1) {
          text(conn, new TextDecoder().decode(f.payload));
        }
      }
    });
    socket.on("close", () => {
      conn.closed = true;
      left(conn);
    });
    socket.on("error", () => socket.destroy());
    if (relay.quota) conn.close(4029, "quota_exceeded", relay.quotaRetryAfter);
  }

  function readFrame(b: Uint8Array): { opcode: number; payload: Uint8Array; size: number } | null {
    if (b.length < 2) return null;
    const opcode = b[0]! & 15;
    const masked = (b[1]! & 128) !== 0;
    let len = b[1]! & 127;
    let o = 2;
    if (len === 126) {
      if (b.length < 4) return null;
      len = (b[2]! << 8) | b[3]!;
      o = 4;
    } else if (len === 127) {
      if (b.length < 10) return null;
      len = (b[6]! << 24) | (b[7]! << 16) | (b[8]! << 8) | b[9]!;
      o = 10;
    }
    const mask = masked ? b.slice(o, o + 4) : null;
    if (masked) o += 4;
    if (b.length < o + len) return null;
    const payload = b.slice(o, o + len);
    if (mask) for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
    return { opcode, payload, size: o + len };
  }

  function left(conn: MockConn): void {
    const room = rooms.get(conn.room);
    if (!room || !conn.role || room.conns[conn.role] !== conn) return;
    delete room.conns[conn.role];
    const other = room.conns[conn.role === "desktop" ? "phone" : "desktop"];
    other?.send(JSON.stringify({ t: "peer", online: false }));
  }

  function text(conn: MockConn, raw: string): void {
    if (conn.closed) return;
    if (raw === "ping") {
      conn.received.push(raw);
      conn.send("pong");
      return;
    }
    const f = parseClientFrame(raw);
    if (conn.role === null) {
      if (!f || f.t !== "hello") return conn.close(4000, "bad_request");
      if (f.v > relay.maxVersion) return conn.close(4000, "unsupported_version");
      const room = rooms.get(conn.room);
      if (!room) return conn.close(4004, "room_not_found");
      if (f.pairToken !== undefined) {
        if (room.pairUsed) return conn.close(4003, "pairing_used");
        if (now() > room.pairExpiresAt) return conn.close(4003, "pairing_expired");
        if (hashOf(f.pairToken) !== room.pairTokenHash) return conn.close(4003, "auth_failed");
        room.pairUsed = true;
        room.phoneTokenHash = f.phoneTokenHash!;
      } else if (roleOf(room, f.token!) !== f.role) {
        return conn.close(4003, "auth_failed");
      }
      const old = room.conns[f.role];
      conn.role = f.role;
      room.conns[f.role] = conn;
      old?.close(4001, "replaced");
      const other = room.conns[f.role === "desktop" ? "phone" : "desktop"];
      conn.send(JSON.stringify({ t: "welcome", v: 1, peer: !!other }));
      other?.send(JSON.stringify({ t: "peer", online: true }));
      return;
    }
    conn.received.push(raw);
    if (!f || f.t !== "m") return conn.close(4000, "bad_request");
    const room = rooms.get(conn.room);
    const other = room?.conns[conn.role === "desktop" ? "phone" : "desktop"];
    relay.forwarded.push({ room: conn.room, from: conn.role, text: raw });
    other?.send(raw);
  }

  return relay;
}
