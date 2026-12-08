import { describe, expect, it, vi } from "vitest";
import { Endpoint } from "../../shared/term-endpoint";
import { TERM_FLOW_HIGH, TERM_FLOW_MAX_PAUSE_MS, TERM_OPEN_FAILED_EXIT, type TermAttached } from "../../shared/term-port";
import { FakePty, fakePtyFactory } from "../test-utils";
import { HOST_LOST_EXIT_CODE, PtyHostClient } from "./client";
import { TermHostCore } from "./host-core";
import { memoryPortPair } from "./memory-port";

/** 等排着的微任务（内存 port 的投递）都跑完。 */
const drain = async (n = 10) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

class PausablePty extends FakePty {
  paused = false;
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
}

function setup(o: { pausable?: boolean } = {}) {
  let now = 1_000_000;
  const spawned: { pty: FakePty; bundled: boolean; file: string; args: string[] }[] = [];
  const { factory: plain } = fakePtyFactory();
  void plain;
  const core = new TermHostCore({
    factory: (bundled) => (file, args) => {
      const pty = o.pausable ? new PausablePty() : new FakePty();
      spawned.push({ pty, bundled, file, args });
      return pty;
    },
    now: () => now,
    // 攒批的钟：同步发（窗口 0），测试只看顺序和内容。
    clock: { now: () => now, setTimeout: (fn) => (queueMicrotask(fn), 0), clearTimeout: () => undefined },
  });
  const [hostSide, backendSide] = memoryPortPair();
  core.connectBackend(hostSide);
  const exits: [string, number][] = [];
  const opened: string[] = [];
  const inputs: [string, number, string | undefined][] = [];
  const client = new PtyHostClient({
    events: { exit: (id, code) => exits.push([id, code]), opened: (id) => opened.push(id), input: (id, at, key) => inputs.push([id, at, key]) },
    now: () => now,
    bundledConpty: () => true,
  });
  client.connect(backendSide);
  const renderer = () => {
    const [h, r] = memoryPortPair();
    core.addRenderer(h);
    const got: { name: string; payload: { id: string; data?: string; code?: number } }[] = [];
    const ep = new Endpoint((m) => r.postMessage(m), { event: (name, payload) => got.push({ name, payload: payload as never }) });
    r.on("message", (e) => ep.receive(e.data));
    r.start();
    return { ep, got, port: r };
  };
  const open = async (id = "t1") => {
    client.open(id, { file: "claude", args: ["--x"] }, { cwd: "/w", env: {} });
    await drain();
    return spawned[spawned.length - 1].pty;
  };
  return { core, client, exits, opened, inputs, spawned, renderer, open, tick: (ms: number) => (now += ms), nowOf: () => now };
}

describe("终端宿主（BTL-300）", () => {
  it("后端 open 以后宿主起 pty，带上这次的 ConPTY 设置；isOpen 马上为真，opened 马上回调", async () => {
    const s = setup();
    s.client.open("t1", { file: "claude", args: ["--x"] }, { cwd: "/w", env: {} });
    expect(s.client.isOpen("t1")).toBe(true);
    expect(s.opened).toEqual(["t1"]);
    await drain();
    expect(s.spawned).toHaveLength(1);
    expect(s.spawned[0]).toMatchObject({ bundled: true, file: "claude", args: ["--x"] });
    expect(s.client.pid("t1")).toBe(4242);
  });

  it("输出直接发给挂着的渲染进程，不发给后端；没挂的终端一个字节都不发", async () => {
    const s = setup();
    const pty = await s.open();
    const r = s.renderer();
    pty.emit("before");
    await drain();
    expect(r.got).toEqual([]);
    const att = await r.ep.call<TermAttached>("attach", { id: "t1", mark: null });
    expect(att.data).toBe("before");
    pty.emit("after");
    await drain();
    expect(r.got.filter((g) => g.name === "data").map((g) => g.payload.data)).toEqual(["after"]);
    r.ep.emit("detach", { id: "t1" });
    await drain();
    pty.emit("hidden");
    await drain();
    expect(r.got.filter((g) => g.name === "data").map((g) => g.payload.data)).toEqual(["after"]);
    // 挂回去只补中间那段。
    const again = await r.ep.call<TermAttached>("attach", { id: "t1", mark: att.mark });
    expect(again.reset).toBe(false);
    expect(again.data).toBe("afterhidden");
  });

  it("渲染进程的按键直接写进 pty；后端收到节流过的按键通知，对话框键每次都到", async () => {
    const s = setup();
    const pty = await s.open();
    const r = s.renderer();
    r.ep.emit("write", { id: "t1", data: "a" });
    r.ep.emit("write", { id: "t1", data: "b" });
    r.ep.emit("write", { id: "t1", data: "1" });
    await drain();
    expect(pty.written).toEqual(["a", "b", "1"]);
    expect(s.inputs.map((i) => i[2])).toEqual([undefined, "1"]);
    expect(s.client.lastUserInputAt("t1")).toBe(s.nowOf());
  });

  it("终端自己发的报告（焦点）不算用户输入，不通知后端", async () => {
    const s = setup();
    await s.open();
    const r = s.renderer();
    r.ep.emit("write", { id: "t1", data: "\x1b[I" });
    await drain();
    expect(s.inputs).toEqual([]);
  });

  it("状态按定时推给后端：输出时间、草稿、屏幕；内容没变不重复推", async () => {
    const s = setup();
    const pty = await s.open();
    pty.emit("hello world");
    s.client.markStarted("t1");
    await s.client.settle("t1");
    expect(s.client.lastOutputAt("t1")).toBe(s.nowOf());
    expect(s.client.screenLines("t1")[0]).toContain("hello world");
    expect(s.client.started("t1")).toBe(true);
    const sendSpy = vi.spyOn(s.client as never as { hostEvent: () => void }, "hostEvent");
    s.core.tick();
    s.tick(2000);
    s.core.tick();
    await drain();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("退出：渲染进程和后端都收到，退出前攒着的输出排在前面", async () => {
    const s = setup();
    const pty = await s.open();
    const r = s.renderer();
    await r.ep.call("attach", { id: "t1", mark: null });
    pty.emit("last words");
    pty.emitExit(3);
    await drain();
    expect(r.got.map((g) => g.name)).toEqual(["data", "exit"]);
    expect(s.exits).toEqual([["t1", 3]]);
    expect(s.client.isOpen("t1")).toBe(false);
  });

  it("起不来（node-pty 抛错）：后端当成退出", async () => {
    const s = setup();
    const core = s.core as unknown as { d: { factory: unknown } };
    core.d.factory = () => () => {
      throw new Error("posix_spawnp failed");
    };
    s.client.open("t1", { file: "nope", args: [] }, { cwd: "/w", env: {} });
    await drain();
    expect(s.exits).toEqual([["t1", TERM_OPEN_FAILED_EXIT]]);
    expect(s.client.isOpen("t1")).toBe(false);
  });

  it("deliver 在宿主里等输入框、粘贴；粘贴前回问后端复查，复查期间自己不算在递", async () => {
    const s = setup();
    const pty = await s.open();
    s.client.markStarted("t1");
    pty.emit("╭───╮\n│ > │\n╰───╯");
    let sawInFlight: boolean | null = null;
    const recheck = vi.fn(async () => {
      sawInFlight = s.client.autoInputInFlight("t1");
      return false;
    });
    const p = s.client.deliver("t1", "通知", { startWaitMs: 0, idleMs: 0, screenStableMs: 0, settleMs: 0, recheck, timeoutMs: 5000 });
    expect(s.client.autoInputInFlight("t1")).toBe(true);
    s.tick(5000);
    expect(await p).toBe("blocked");
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(sawInFlight).toBe(false);
    expect(pty.written.join("")).not.toContain("通知");
    expect(s.client.autoInputInFlight("t1")).toBe(false);
  });

  it("复查等回复期间用户打了字：不粘贴（按执行那一刻的状态）", async () => {
    const s = setup();
    const pty = await s.open();
    const r = s.renderer();
    s.client.markStarted("t1");
    pty.emit("╭───╮\n│ > │\n╰───╯");
    const recheck = async () => {
      r.ep.emit("write", { id: "t1", data: "x" });
      await drain();
      return true;
    };
    s.tick(5000);
    const res = await s.client.deliver("t1", "通知", { startWaitMs: 0, idleMs: 0, screenStableMs: 0, settleMs: 0, recheck, timeoutMs: 5000 });
    expect(res).toBe("blocked");
    expect(pty.written.join("")).not.toContain("通知");
  });

  it("后端 2 秒没回复复查：算不行，不粘贴", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const s = setup();
      const pty = await s.open();
      s.client.markStarted("t1");
      pty.emit("╭───╮\n│ > │\n╰───╯");
      s.tick(5000);
      const never = () => new Promise<boolean>(() => undefined);
      const p = s.client.deliver("t1", "通知", { startWaitMs: 0, idleMs: 0, screenStableMs: 0, settleMs: 0, recheck: never, timeoutMs: 5000 });
      await vi.advanceTimersByTimeAsync(2100);
      expect(await p).toBe("blocked");
      expect(pty.written.join("")).not.toContain("通知");
    } finally {
      vi.useRealTimers();
    }
  });

  it("宿主没了：开着的终端都当退出，等着的 deliver 返回 exited", async () => {
    const s = setup();
    await s.open("t1");
    await s.open("t2");
    const p = s.client.deliver("t1", "x", { startWaitMs: 60_000, timeoutMs: 60_000 });
    await drain();
    s.client.hostLost();
    expect(await p).toBe("exited");
    expect(s.exits.sort()).toEqual([["t1", HOST_LOST_EXIT_CODE], ["t2", HOST_LOST_EXIT_CODE]]);
    expect(s.client.openIds()).toEqual([]);
    expect(() => s.client.open("t3", { file: "c", args: [] }, { cwd: "/", env: {} })).toThrow(/not running/);
  });

  it("/clear 的清回滚区在宿主里插进输出流，渲染进程收到 ESC[3J", async () => {
    const s = setup();
    const pty = await s.open();
    const r = s.renderer();
    await r.ep.call("attach", { id: "t1", mark: null });
    expect(s.client.clearScrollback("t1", s.nowOf())).toBe(true);
    expect(s.client.clearScrollback("t1", s.nowOf() - 10_000)).toBe(false);
    await drain();
    pty.emit("x");
    await drain();
    expect(r.got.filter((g) => g.name === "data").map((g) => g.payload.data)).toEqual(["\x1b[3J", "x"]);
  });

  it("流控：渲染进程没 ack 的超过上限就暂停读，ack 了接着读；一直不 ack 过一阵也接着读", async () => {
    const s = setup({ pausable: true });
    const pty = (await s.open()) as PausablePty;
    const r = s.renderer();
    await r.ep.call("attach", { id: "t1", mark: null });
    pty.emit("x".repeat(TERM_FLOW_HIGH + 1));
    await drain();
    expect(pty.paused).toBe(true);
    expect(s.core.isPaused("t1")).toBe(true);
    r.ep.emit("ack", { id: "t1", chars: TERM_FLOW_HIGH + 1 });
    await drain();
    expect(pty.paused).toBe(false);
    pty.emit("y".repeat(TERM_FLOW_HIGH + 1));
    await drain();
    expect(pty.paused).toBe(true);
    s.tick(TERM_FLOW_MAX_PAUSE_MS);
    s.core.tick();
    expect(pty.paused).toBe(false);
  });

  it("渲染进程断了：它没 ack 的不再拦着读", async () => {
    const s = setup({ pausable: true });
    const pty = (await s.open()) as PausablePty;
    const r = s.renderer();
    await r.ep.call("attach", { id: "t1", mark: null });
    pty.emit("x".repeat(TERM_FLOW_HIGH + 1));
    await drain();
    expect(pty.paused).toBe(true);
    r.port.close();
    await drain();
    expect(pty.paused).toBe(false);
  });

  it("后端重新接上（BTL-310 换成核心进程）：宿主把所有终端的状态整份推过去", async () => {
    const s = setup();
    const pty = await s.open();
    pty.emit("hi");
    await s.client.settle("t1");
    const [h2, b2] = memoryPortPair();
    const client2 = new PtyHostClient({ events: { exit: () => undefined } });
    client2.connect(b2);
    s.core.connectBackend(h2);
    await drain();
    expect(await client2.ping()).toMatchObject({ terms: 1 });
    expect(client2.openIds()).toEqual(["t1"]);
    expect(client2.screenLines("t1")[0]).toContain("hi");
  });
});
