import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreInit } from "../../shared/host-api";
import { rpcEvt, rpcOk } from "../../shared/rpc";
import { RpcEndpoint } from "../../shared/rpc-endpoint";
import { CoreSupervisor, HANG_MS, HEARTBEAT_MS, MAX_RESTARTS, type CoreChild, type RendererTarget } from "./core-supervisor";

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

function setup(o: { queueWhileDetached?: boolean; onSpawn?: (post: (m: unknown, transfer?: unknown[]) => void) => (() => void) | void } = {}) {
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
    ep: new RpcEndpoint(null, { queueWhileDetached: o.queueWhileDetached }),
    now: () => now,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    onFatal: (f) => events.push(`fatal:${f.kind}`),
    onGaveUp: () => events.push("gaveUp"),
    onDown: () => events.push("down"),
    onSpawn: o.onSpawn,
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

  it("sends init before the requests main queued while the core was down", async () => {
    const { sup, children, timers } = setup({ queueWhileDetached: true });
    sup.start();
    children[0].emit("exit", 1);
    void sup.call("diag.export", null).catch(() => undefined);
    await Promise.resolve();
    timers[0].fn();
    expect(children[1].sent[0].msg).toMatchObject({ type: "init" });
    expect(children[1].sent[1].msg).toMatchObject({ t: "req", method: "diag.export" });
  });

  describe("heartbeat", () => {
    afterEach(() => void vi.useRealTimers());

    it("pings a ready core and kills it (so it restarts) when a ping gets no answer for HANG_MS", async () => {
      vi.useFakeTimers();
      const { sup, children, timers } = setup();
      sup.start();
      children[0].emit("message", rpcEvt("ready", null));
      expect(timers.map((t) => t.ms)).toEqual([HEARTBEAT_MS]);
      timers[0].fn();
      const ping = children[0].sent.at(-1)!.msg as { t: string; id: number; method: string };
      expect(ping).toMatchObject({ t: "req", method: "core.ping" });
      // 回了：排下一次。
      children[0].emit("message", rpcOk(ping.id, { at: 1 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(timers.map((t) => t.ms)).toEqual([HEARTBEAT_MS, HEARTBEAT_MS]);
      expect(children[0].killed).toBe(false);
      // 卡住了（比如 5 秒的忙碌）：HANG_MS 之内不动它，过了就结束。
      timers[1].fn();
      await vi.advanceTimersByTimeAsync(HANG_MS - 1);
      expect(children[0].killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(children[0].killed).toBe(true);
      expect(sup.generationCount).toBe(1);
    });

    it("does not kill the core when the machine slept past HANG_MS after a ping went out", async () => {
      vi.useFakeTimers();
      const { sup, children, timers } = setup();
      sup.start();
      children[0].emit("message", rpcEvt("ready", null));
      timers[0].fn();
      // 发了 ping 就睡下，睡得比 HANG_MS 久（Windows 上计时器照样走，醒来时超时先于 resume 到）。
      sup.power("suspend");
      await vi.advanceTimersByTimeAsync(HANG_MS + 5_000);
      expect(children[0].killed).toBe(false);
      // 超时被当成睡眠打断：排了下一次 ping。
      expect(timers.map((t) => t.ms)).toEqual([HEARTBEAT_MS, HEARTBEAT_MS]);
      sup.power("resume");
      // 醒来后的第一次 tick：重新 ping，核心回了，不结束它。
      timers[1].fn();
      const ping = children[0].sent.at(-1)!.msg as { id: number; method: string };
      expect(ping.method).toBe("core.ping");
      children[0].emit("message", rpcOk(ping.id, { at: 2 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(children[0].killed).toBe(false);
      expect(timers).toHaveLength(3);
    });

    it("spares a ping whose wait was cut by a sleep even when resume arrives before the timeout, but still catches a real hang after wake", async () => {
      vi.useFakeTimers();
      const { sup, children, timers } = setup();
      sup.start();
      children[0].emit("message", rpcEvt("ready", null));
      timers[0].fn();
      sup.power("suspend");
      sup.power("resume");
      await vi.advanceTimersByTimeAsync(HANG_MS);
      expect(children[0].killed).toBe(false);
      // 醒来以后真卡住了：新的 ping 从醒来后算，HANG_MS 没回音照样结束。
      timers[1].fn();
      await vi.advanceTimersByTimeAsync(HANG_MS - 1);
      expect(children[0].killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(children[0].killed).toBe(true);
    });

    it("an answered ping clears a sleep whose resume never arrived, so later hangs are still caught", async () => {
      vi.useFakeTimers();
      const { sup, children, timers } = setup();
      sup.start();
      children[0].emit("message", rpcEvt("ready", null));
      sup.power("suspend");
      timers[0].fn();
      const ping = children[0].sent.at(-1)!.msg as { id: number };
      children[0].emit("message", rpcOk(ping.id, { at: 1 }));
      await vi.advanceTimersByTimeAsync(0);
      timers[1].fn();
      await vi.advanceTimersByTimeAsync(HANG_MS);
      expect(children[0].killed).toBe(true);
    });

    it("stops pinging an old core once it exited", async () => {
      vi.useFakeTimers();
      const { sup, children, timers } = setup();
      sup.start();
      children[0].emit("message", rpcEvt("ready", null));
      children[0].emit("exit", 1);
      const before = children[0].sent.length;
      timers[0].fn();
      expect(children[0].sent).toHaveLength(before);
    });
  });

  it("onSpawn runs after init for every core it starts, posts to that core (with ports), and is cleaned up when it exits (BTL-310)", () => {
    const cleaned: number[] = [];
    let spawned = 0;
    const { sup, children, timers } = setup({
      onSpawn: (post) => {
        const n = ++spawned;
        post({ type: "term-host-port", restarted: false }, [`host-${n}`]);
        return () => cleaned.push(n);
      },
    });
    sup.start();
    expect(children[0].sent[0].msg).toMatchObject({ type: "init" });
    expect(children[0].sent[1]).toEqual({ msg: { type: "term-host-port", restarted: false }, transfer: ["host-1"] });
    children[0].emit("exit", 1);
    expect(cleaned).toEqual([1]);
    timers[timers.length - 1].fn();
    expect(children[1].sent[0].msg).toMatchObject({ type: "init" });
    expect(children[1].sent[1]).toEqual({ msg: { type: "term-host-port", restarted: false }, transfer: ["host-2"] });
  });
});
