import { describe, expect, it, vi } from "vitest";
import { RpcEndpoint, RpcError, memoryPortPair } from "./rpc-endpoint";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("RpcEndpoint", () => {
  it("routes a request to the handler on the other side and resolves with its value", async () => {
    const [a, b] = memoryPortPair();
    const client = new RpcEndpoint(a);
    const server = new RpcEndpoint(b);
    server.handle("add", (p) => (p as number[])[0]! + (p as number[])[1]!);
    await expect(client.request("add", [2, 3])).resolves.toBe(5);
  });

  it("awaits async handlers and carries thrown codes back as RpcError", async () => {
    const [a, b] = memoryPortPair();
    const client = new RpcEndpoint(a);
    const server = new RpcEndpoint(b);
    server.handle("boom", async () => {
      throw Object.assign(new Error("nope"), { code: "bad_arg" });
    });
    const e = await client.request("boom", null).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect((e as RpcError).code).toBe("bad_arg");
    expect((e as RpcError).message).toBe("nope");
  });

  it("answers an unknown method with no_handler instead of hanging", async () => {
    const [a, b] = memoryPortPair();
    const client = new RpcEndpoint(a);
    new RpcEndpoint(b);
    await expect(client.request("missing", null)).rejects.toMatchObject({ code: "no_handler" });
  });

  it("delivers events to subscribers and lets them unsubscribe", async () => {
    const [a, b] = memoryPortPair();
    const sender = new RpcEndpoint(a);
    const receiver = new RpcEndpoint(b);
    const got: unknown[] = [];
    const off = receiver.onEvent("tick", (p) => got.push(p));
    sender.emit("tick", 1);
    await flush();
    off();
    sender.emit("tick", 2);
    await flush();
    expect(got).toEqual([1]);
  });

  it("holds incoming requests until the gate opens", async () => {
    const [a, b] = memoryPortPair();
    const client = new RpcEndpoint(a);
    const server = new RpcEndpoint(b);
    let open!: () => void;
    server.gate(new Promise<void>((r) => (open = r)));
    const fn = vi.fn(() => "ok");
    server.handle("x", fn);
    const p = client.request("x", null);
    await flush();
    expect(fn).not.toHaveBeenCalled();
    open();
    await expect(p).resolves.toBe("ok");
  });

  it("rejects in-flight requests with disconnected when the port goes away, then works on a new port", async () => {
    const [a, b] = memoryPortPair();
    const client = new RpcEndpoint(a);
    const server = new RpcEndpoint(b);
    server.handle("slow", () => new Promise(() => undefined));
    const p = client.request("slow", null);
    client.detach();
    await expect(p).rejects.toMatchObject({ code: "disconnected" });
    const [c, d] = memoryPortPair();
    client.attach(c);
    const server2 = new RpcEndpoint(d);
    server2.handle("ping", () => "pong");
    await expect(client.request("ping", null)).resolves.toBe("pong");
  });

  it("queues requests made while detached when asked to, and sends them on attach", async () => {
    const client = new RpcEndpoint(null, { queueWhileDetached: true });
    const p = client.request("ping", null);
    const [c, d] = memoryPortPair();
    const server = new RpcEndpoint(d);
    server.handle("ping", () => "pong");
    client.attach(c);
    await expect(p).resolves.toBe("pong");
  });

  it("rejects requests made while detached by default", async () => {
    const client = new RpcEndpoint(null);
    await expect(client.request("ping", null)).rejects.toMatchObject({ code: "disconnected" });
  });

  it("times out a request that gets no answer", async () => {
    vi.useFakeTimers();
    try {
      const [a, b] = memoryPortPair();
      const client = new RpcEndpoint(a);
      const server = new RpcEndpoint(b);
      server.handle("never", () => new Promise(() => undefined));
      const p = client.request("never", null, { timeoutMs: 1000 });
      const caught = p.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1001);
      expect(await caught).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes messages that are not RPC envelopes to onOther", async () => {
    const [a, b] = memoryPortPair();
    const other = vi.fn();
    new RpcEndpoint(b, { onOther: other });
    a.postMessage({ kind: "hello" });
    await flush();
    expect(other).toHaveBeenCalledWith({ kind: "hello" });
  });

  it("only sends JSON-safe envelopes: values survive a JSON round trip", async () => {
    const [a, b] = memoryPortPair({ json: true });
    const client = new RpcEndpoint(a);
    const server = new RpcEndpoint(b);
    server.handle("echo", (p) => p);
    await expect(client.request("echo", { s: "x", n: 1, l: [true, null] })).resolves.toEqual({ s: "x", n: 1, l: [true, null] });
  });
});

describe("RpcEndpoint routing", () => {
  it("sends requests without a dedicated handler to the fallback, with the method name", async () => {
    const [a, b] = memoryPortPair();
    const client = new RpcEndpoint(a);
    const server = new RpcEndpoint(b);
    server.setFallback((m, p) => `${m}:${JSON.stringify(p)}`);
    server.handle("own", () => "own");
    await expect(client.request("tickets:list", [1])).resolves.toBe("tickets:list:[1]");
    await expect(client.request("own", null)).resolves.toBe("own");
  });

  it("hands every event to onAnyEvent", async () => {
    const [a, b] = memoryPortPair();
    const sender = new RpcEndpoint(a);
    const receiver = new RpcEndpoint(b);
    const got: unknown[] = [];
    receiver.onAnyEvent((n, p) => got.push([n, p]));
    sender.emit("pty:write", ["t1", "x"]);
    await flush();
    expect(got).toEqual([["pty:write", ["t1", "x"]]]);
  });
});
