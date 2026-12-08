import { describe, expect, it } from "vitest";
import { memoryPortPair, RpcEndpoint } from "../shared/rpc-endpoint";
import { CoreBridge } from "./core-bridge";

describe("CoreBridge", () => {
  it("sends invokes made before the port arrives once it does, with the args array as params", async () => {
    const bridge = new CoreBridge();
    const p = bridge.invoke("tickets:list", [{ all: true }]);
    const [a, b] = memoryPortPair({ json: true });
    const core = new RpcEndpoint(b);
    core.setFallback((method, params) => ({ ok: true, value: [method, params] }));
    bridge.attach(a);
    await expect(p).resolves.toEqual({ ok: true, value: ["tickets:list", [{ all: true }]] });
  });

  it("ends an invoke in flight with core_restarted when the core goes down", async () => {
    const bridge = new CoreBridge();
    const [a, b] = memoryPortPair();
    const core = new RpcEndpoint(b);
    core.setFallback(() => new Promise(() => undefined));
    bridge.attach(a);
    const p = bridge.invoke("slow", []);
    await Promise.resolve();
    bridge.down();
    await expect(p).resolves.toMatchObject({ ok: false, code: "core_restarted" });
  });

  it("delivers pushed events as spread args and keeps listeners across a new port", async () => {
    const bridge = new CoreBridge();
    const got: unknown[][] = [];
    bridge.on("pty:data", (...a) => got.push(a));
    const [a1, b1] = memoryPortPair();
    bridge.attach(a1);
    new RpcEndpoint(b1).emit("pty:data", ["s1", "hi"]);
    await new Promise((r) => setTimeout(r, 0));
    bridge.down();
    const [a2, b2] = memoryPortPair();
    bridge.attach(a2);
    new RpcEndpoint(b2).emit("pty:data", ["s1", "again"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual([["s1", "hi"], ["s1", "again"]]);
  });
});
