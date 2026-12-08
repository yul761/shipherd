import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { CoreInit } from "../../shared/host-api";
import { RpcEndpoint } from "../../shared/rpc-endpoint";
import { CoreSupervisor, MAX_RESTARTS, type CoreChild, type RendererTarget } from "./core-supervisor";

class FakeChild extends EventEmitter implements CoreChild {
  sent: { msg: unknown; transfer?: unknown[] }[] = [];
  killed = false;
  pid = 1;
  postMessage(msg: unknown, transfer?: unknown[]): void {
    this.sent.push({ msg, transfer });
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function setup() {
  const children: FakeChild[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let now = 0;
  let n = 0;
  const events: string[] = [];
  const sup = new CoreSupervisor({
    fork: () => {
      const c = new FakeChild();
      children.push(c);
      return c;
    },
    channel: () => ({ core: `core-${++n}`, renderer: `renderer-${n}` }),
    init: (generation, skip) => ({ generation, skipBackupOnce: skip }) as unknown as CoreInit,
    ep: new RpcEndpoint(null),
    now: () => now,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    onFatal: (f) => events.push(`fatal:${f.kind}`),
    onGaveUp: () => events.push("gaveUp"),
    onDown: () => events.push("down"),
  });
  const page: RendererTarget & { posted: unknown[]; sends: string[] } = {
    id: 9, posted: [], sends: [],
    isDestroyed: () => false,
    postMessage(ch, _m, t) {
      this.posted.push([ch, t[0]]);
    },
    send(ch) {
      this.sends.push(ch);
    },
  };
  return { sup, children, timers, events, page, advance: (ms: number) => (now += ms) };
}

describe("CoreSupervisor", () => {
  it("sends init first, then gives each window its own port end", () => {
    const { sup, children, page } = setup();
    sup.start();
    sup.connectRenderer(page);
    expect(children[0].sent[0].msg).toEqual({ type: "init", init: { generation: 1, skipBackupOnce: false } });
    expect(children[0].sent[1]).toEqual({ msg: { type: "renderer-port", id: 9 }, transfer: ["core-1"] });
    expect(page.posted).toEqual([["core:port", "renderer-1"]]);
  });

  it("restarts a crashed core with backoff, tells windows it went down, and hands them new ports", () => {
    const { sup, children, timers, events, page } = setup();
    sup.start();
    sup.connectRenderer(page);
    children[0].emit("exit", 1);
    expect(page.sends).toEqual(["core:down"]);
    expect(events).toEqual(["down"]);
    expect(timers.map((t) => t.ms)).toEqual([1000]);
    timers[0].fn();
    expect(children).toHaveLength(2);
    expect(children[1].sent[0].msg).toMatchObject({ type: "init", init: { generation: 2 } });
    expect(page.posted).toEqual([["core:port", "renderer-1"], ["core:port", "renderer-2"]]);
  });

  it("gives up after too many restarts within a minute", () => {
    const { sup, children, timers, events } = setup();
    sup.start();
    for (let i = 0; i < MAX_RESTARTS; i++) {
      children[i].emit("exit", 1);
      timers[i].fn();
    }
    expect(timers.map((t) => t.ms)).toEqual([1000, 2000, 5000, 5000, 5000]);
    children[MAX_RESTARTS].emit("exit", 1);
    expect(events.at(-1)).toBe("gaveUp");
    expect(timers).toHaveLength(MAX_RESTARTS);
  });

  it("does not restart after a fatal startup error, and restart(skipBackupOnce) starts again on request", () => {
    const { sup, children, timers, events } = setup();
    sup.start();
    children[0].emit("message", { type: "fatal", fatal: { kind: "backup-failed", backup: "b", reason: "full", diskFull: true } });
    children[0].emit("exit", 1);
    expect(events).toEqual(["fatal:backup-failed"]);
    expect(timers).toHaveLength(0);
    sup.restart(true);
    expect(children[1].sent[0].msg).toMatchObject({ type: "init", init: { skipBackupOnce: true } });
  });

  it("does not restart once stopping", async () => {
    const { sup, children, timers } = setup();
    sup.start();
    await sup.stop(10);
    expect(children[0].killed).toBe(true);
    children[0].emit("exit", 0);
    expect(timers).toHaveLength(0);
  });
});
