import { describe, expect, it } from "vitest";
import { memoryPortPair, RpcEndpoint } from "../../shared/rpc-endpoint";
import { RendererHub } from "./renderer-hub";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("RendererHub", () => {
  it("routes invokes by channel with the args array, after the gate opens", async () => {
    const hub = new RendererHub();
    const [a, b] = memoryPortPair({ json: true });
    hub.attach(1, b);
    const page = new RpcEndpoint(a);
    const p = page.request("tickets:get", ["BTL-1", 2]);
    let done = false;
    void p.then(() => (done = true));
    hub.handle("tickets:get", (k, n) => ({ ok: true, value: `${String(k)}/${String(n)}` }));
    await flush();
    expect(done).toBe(false);
    hub.open();
    await expect(p).resolves.toEqual({ ok: true, value: "BTL-1/2" });
  });

  it("delivers one-way sends to on() handlers and broadcasts events to every window", async () => {
    const hub = new RendererHub();
    hub.open();
    const [a1, b1] = memoryPortPair({ json: true });
    const [a2, b2] = memoryPortPair({ json: true });
    hub.attach(1, b1);
    hub.attach(2, b2);
    const w1 = new RpcEndpoint(a1);
    const w2 = new RpcEndpoint(a2);
    const writes: unknown[] = [];
    hub.on("pty:write", (id, data) => writes.push([id, data]));
    w1.emit("pty:write", ["t1", "ls\r"]);
    const got: unknown[] = [];
    w1.onEvent("state:changed", (p) => got.push(["w1", p]));
    w2.onEvent("state:changed", (p) => got.push(["w2", p]));
    hub.broadcast("state:changed", ["tickets"]);
    await flush();
    expect(writes).toEqual([["t1", "ls\r"]]);
    expect(got).toEqual([["w1", ["tickets"]], ["w2", ["tickets"]]]);
  });

  it("answers an unknown channel with no_handler, and replaces a window's port on reload", async () => {
    const hub = new RendererHub();
    hub.open();
    const [a, b] = memoryPortPair({ json: true });
    hub.attach(1, b);
    const page = new RpcEndpoint(a);
    await expect(page.request("nope", [])).rejects.toMatchObject({ code: "no_handler" });
    const resets: number[] = [];
    hub.onDetach((id) => resets.push(id));
    const [, b2] = memoryPortPair({ json: true });
    hub.attach(1, b2);
    expect(resets).toEqual([1]);
    expect(hub.count).toBe(1);
  });
});
