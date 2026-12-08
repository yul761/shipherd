import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTH_EVERY_MS, HEALTH_MISSES, MAX_QUICK_CRASHES, RESTART_DELAYS, STOP_GRACE_MS, TermHostSupervisor, type SupervisorDeps } from "./supervisor";
import { TERM_PORT_CHANNEL } from "../../shared/term-port";
import { StallTargets, isTestStall } from "../diag/test-stall";

class FakeChild extends EventEmitter {
  static n = 0;
  readonly pid = 1000 + ++FakeChild.n;
  readonly sent: { msg: unknown; ports: unknown[] }[] = [];
  killed = false;
  stdout = null;
  stderr = null;
  postMessage(msg: unknown, ports: unknown[] = []): void {
    this.sent.push({ msg, ports });
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
  die(code = 1): void {
    this.emit("exit", code);
  }
}

class FakeWc extends EventEmitter {
  destroyed = false;
  readonly posted: { channel: string; ports: unknown[] }[] = [];
  isDestroyed(): boolean {
    return this.destroyed;
  }
  postMessage(channel: string, _msg: unknown, ports: unknown[]): void {
    this.posted.push({ channel, ports });
  }
}

function setup(over: Partial<SupervisorDeps> = {}) {
  const children: FakeChild[] = [];
  let ch = 0;
  const calls: string[] = [];
  let failFork = false;
  let t = 0;
  const sup = new TermHostSupervisor({
    entry: "/out/main/chunks/term-host-entry.js",
    log: () => undefined,
    onLost: () => calls.push("lost"),
    onRestart: () => calls.push("restart"),
    onGaveUp: () => calls.push("gaveUp"),
    fork: ((entry: string) => {
      if (failFork) throw new Error("fork failed");
      expect(entry).toBe("/out/main/chunks/term-host-entry.js");
      const c = new FakeChild();
      children.push(c);
      return c;
    }) as unknown as SupervisorDeps["fork"],
    channel: () => {
      ch++;
      return { port1: { id: `p1-${ch}` }, port2: { id: `p2-${ch}` } } as unknown as ReturnType<NonNullable<SupervisorDeps["channel"]>>;
    },
    now: () => t,
    ...over,
  });
  return {
    sup,
    children,
    calls,
    last: () => children[children.length - 1],
    advance: (ms: number) => {
      t += ms;
      vi.advanceTimersByTime(ms);
    },
    setFailFork: (v: boolean) => {
      failFork = v;
    },
  };
}

describe("TermHostSupervisor (BTL-300)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("hands a fresh backend port to the host and returns the other end", () => {
    const s = setup();
    s.sup.start();
    const port = s.sup.backendPort() as unknown as { id: string };
    expect(port.id).toBe("p2-1");
    expect(s.last().sent).toEqual([{ msg: { kind: "backend" }, ports: [{ id: "p1-1" }] }]);
  });

  it("backendPort throws while the host is not running", () => {
    const s = setup();
    expect(() => s.sup.backendPort()).toThrow(/not running/);
  });

  it("gives the renderer a port to the host, replacing its previous one", () => {
    const s = setup();
    s.sup.start();
    const wc = new FakeWc();
    s.sup.attachRenderer(wc as never);
    expect(s.last().sent[0]).toEqual({ msg: { kind: "renderer", replace: true }, ports: [{ id: "p1-1" }] });
    expect(wc.posted).toEqual([{ channel: TERM_PORT_CHANNEL, ports: [{ id: "p2-1" }] }]);
  });

  it("on a crash: reports the loss, restarts right away, reconnects and re-sends the renderer its port", () => {
    const s = setup();
    s.sup.start();
    const wc = new FakeWc();
    s.sup.attachRenderer(wc as never);
    const first = s.last();
    first.die(9);
    expect(s.calls).toEqual(["lost"]);
    expect(s.sup.running).toBe(false);
    s.advance(RESTART_DELAYS[0]);
    expect(s.children).toHaveLength(2);
    expect(s.calls).toEqual(["lost", "restart"]);
    // 重启后渲染进程拿到一条新 port（接到新宿主）。
    expect(wc.posted).toHaveLength(2);
    expect(s.last().sent.some((m) => (m.msg as { kind: string }).kind === "renderer")).toBe(true);
    // 旧宿主晚到的 exit 不算第二次崩溃。
    first.die(9);
    expect(s.calls).toEqual(["lost", "restart"]);
  });

  it("backs off between quick crashes, and gives up after more than MAX_QUICK_CRASHES in a minute", () => {
    const s = setup();
    s.sup.start();
    for (let i = 0; i < MAX_QUICK_CRASHES; i++) {
      s.last().die();
      const delay = RESTART_DELAYS[Math.min(i, RESTART_DELAYS.length - 1)];
      if (delay > 0) {
        s.advance(delay - 1);
        expect(s.children).toHaveLength(i + 1);
      }
      s.advance(1);
      expect(s.children).toHaveLength(i + 2);
    }
    s.last().die();
    s.advance(60_000);
    expect(s.calls.filter((c) => c === "gaveUp")).toHaveLength(1);
    expect(s.sup.running).toBe(false);
    expect(s.children).toHaveLength(MAX_QUICK_CRASHES + 1);
  });

  it("crashes spread out over more than a minute never give up", () => {
    const s = setup();
    s.sup.start();
    for (let i = 0; i < MAX_QUICK_CRASHES * 3; i++) {
      s.last().die();
      s.advance(30_000);
    }
    expect(s.calls).not.toContain("gaveUp");
    expect(s.sup.running).toBe(true);
  });

  it("after giving up, automatic restartNow calls (background opens, page loads) leave it stopped", () => {
    const s = setup();
    s.sup.start();
    for (let i = 0; i <= MAX_QUICK_CRASHES; i++) {
      s.last().die();
      s.advance(10_000);
    }
    const n = s.children.length;
    expect(s.sup.gaveUp).toBe(true);
    expect(s.sup.restartNow()).toBe(false);
    expect(s.sup.restartNow()).toBe(false);
    expect(s.children).toHaveLength(n);
    expect(s.calls.filter((c) => c === "gaveUp")).toHaveLength(1);
  });

  it("restartNow by the user brings it back after giving up and counts crashes afresh", () => {
    const s = setup();
    s.sup.start();
    for (let i = 0; i <= MAX_QUICK_CRASHES; i++) {
      s.last().die();
      s.advance(10_000);
    }
    expect(s.calls).toContain("gaveUp");
    expect(s.sup.restartNow({ user: true })).toBe(true);
    expect(s.sup.gaveUp).toBe(false);
    expect(s.sup.running).toBe(true);
    expect(s.calls.at(-1)).toBe("restart");
    // 重新计数：再崩一次会自动重启，不会马上又放弃。
    s.last().die();
    s.advance(RESTART_DELAYS[0]);
    expect(s.sup.running).toBe(true);
    expect(s.calls.filter((c) => c === "gaveUp")).toHaveLength(1);
  });

  it("an automatic restartNow during a backoff waits for it instead of speeding up a crash loop", () => {
    const s = setup();
    s.sup.start();
    s.last().die();
    s.advance(RESTART_DELAYS[0]);
    s.last().die(); // 第二次：要等 RESTART_DELAYS[1]
    const before = s.children.length;
    expect(s.sup.restartNow()).toBe(false);
    expect(s.children).toHaveLength(before);
    s.advance(RESTART_DELAYS[1]);
    expect(s.children).toHaveLength(before + 1);
  });

  it("restartNow when it never started (the first start failed) starts it", () => {
    const s = setup();
    expect(s.sup.restartNow()).toBe(true);
    expect(s.children).toHaveLength(1);
  });

  it("restartNow by the user during a backoff starts it now and the pending timer does not start a second host", () => {
    const s = setup();
    s.sup.start();
    s.last().die();
    s.advance(RESTART_DELAYS[0]);
    s.last().die(); // 第二次：要等 RESTART_DELAYS[1]
    const before = s.children.length;
    expect(s.sup.restartNow({ user: true })).toBe(true);
    expect(s.children).toHaveLength(before + 1);
    s.advance(10_000);
    expect(s.children).toHaveLength(before + 1);
    expect(s.calls.filter((c) => c === "restart")).toHaveLength(2);
  });

  it("a failing fork on restart counts as a crash and is retried with backoff", () => {
    const s = setup();
    s.sup.start();
    s.setFailFork(true);
    s.last().die();
    s.advance(RESTART_DELAYS[0]);
    expect(s.sup.running).toBe(false);
    expect(s.calls).toEqual(["lost"]);
    s.setFailFork(false);
    s.advance(RESTART_DELAYS[2]);
    expect(s.sup.running).toBe(true);
    expect(s.calls).toEqual(["lost", "restart"]);
  });

  it("stop asks the host to quit, kills it only if it is still there after the grace period, and never restarts", () => {
    const s = setup();
    s.sup.start();
    const c = s.last();
    s.sup.stop();
    expect(c.sent.at(-1)?.msg).toEqual({ kind: "quit" });
    expect(c.killed).toBe(false);
    s.advance(STOP_GRACE_MS);
    expect(c.killed).toBe(true);
    c.die(0);
    s.advance(60_000);
    expect(s.calls).toEqual([]);
    expect(s.children).toHaveLength(1);
    expect(s.sup.restartNow()).toBe(false);
  });

  it("stop does not kill a host that already quit by itself", () => {
    const s = setup();
    s.sup.start();
    const c = s.last();
    s.sup.stop();
    c.die(0);
    s.advance(STOP_GRACE_MS);
    expect(c.killed).toBe(false);
  });

  it("kills a host that stops answering pings, and the crash path restarts it", async () => {
    let answer = true;
    const s = setup({ ping: () => (answer ? Promise.resolve() : new Promise(() => undefined)) });
    s.sup.start();
    const first = s.last();
    await vi.advanceTimersByTimeAsync(HEALTH_EVERY_MS * 5);
    expect(first.killed).toBe(false);
    answer = false;
    await vi.advanceTimersByTimeAsync(HEALTH_EVERY_MS * (HEALTH_MISSES + 1));
    expect(first.killed).toBe(true);
    first.die(null as unknown as number);
    s.advance(RESTART_DELAYS[0]);
    expect(s.calls).toEqual(["lost", "restart"]);
    expect(s.children).toHaveLength(2);
  });

  it("a failed ping counts as a miss; a good answer resets the count", async () => {
    let n = 0;
    const s = setup({ ping: () => (++n % HEALTH_MISSES === 0 ? Promise.resolve() : Promise.reject(new Error("no"))) });
    s.sup.start();
    await vi.advanceTimersByTimeAsync(HEALTH_EVERY_MS * HEALTH_MISSES * 4);
    expect(s.last().killed).toBe(false);
  });

  it("stops pinging after stop", async () => {
    const ping = vi.fn(() => Promise.resolve());
    const s = setup({ ping });
    s.sup.start();
    await vi.advanceTimersByTimeAsync(HEALTH_EVERY_MS);
    const n = ping.mock.calls.length;
    s.sup.stop();
    await vi.advanceTimersByTimeAsync(HEALTH_EVERY_MS * 5);
    expect(ping.mock.calls.length).toBe(n);
  });

  it("forgets a destroyed renderer", () => {
    const s = setup();
    s.sup.start();
    const wc = new FakeWc();
    s.sup.attachRenderer(wc as never);
    wc.destroyed = true;
    wc.emit("destroyed");
    s.last().die();
    s.advance(RESTART_DELAYS[0]);
    expect(wc.posted).toHaveLength(1);
  });
});

// BTL-309 的打字压测用 stallTargets 让宿主卡住：宿主在跑时登记成 term-host，重启后换成新进程，退出后注销。
describe("TermHostSupervisor test-stall target (BTL-309 hook)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("registers the running host as term-host and forwards a stall to it", () => {
    const targets = new StallTargets();
    const h = setup({ stallTargets: targets });
    expect(targets.names()).toEqual([]);
    h.sup.start();
    expect(targets.names()).toEqual(["term-host"]);
    targets.stall("term-host", 5000);
    const sent = h.last().sent.map((x) => x.msg).filter(isTestStall);
    expect(sent).toEqual([{ type: "shipherd:test-stall", v: 1, ms: 5000 }]);
  });

  it("unregisters when the host exits and re-registers the restarted host", () => {
    const targets = new StallTargets();
    const h = setup({ stallTargets: targets });
    h.sup.start();
    const first = h.last();
    first.die(1);
    expect(targets.names()).toEqual([]);
    h.advance(RESTART_DELAYS[0]);
    const second = h.last();
    expect(second).not.toBe(first);
    expect(targets.names()).toEqual(["term-host"]);
    targets.stall("term-host", 100);
    expect(first.sent.filter((x) => isTestStall(x.msg))).toHaveLength(0);
    expect(second.sent.filter((x) => isTestStall(x.msg))).toHaveLength(1);
  });

  it("does not register anything without stallTargets (test hooks off)", () => {
    const h = setup();
    h.sup.start();
    expect(h.last().sent.filter((x) => isTestStall(x.msg))).toHaveLength(0);
  });
});

// BTL-309：宿主每分钟报一次自己的事件循环（startLoopReporter），主进程收下记进 perf 窗口。
describe("TermHostSupervisor loop reports (BTL-309)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("hands the host's messages to acceptLoopReport", () => {
    const got: unknown[] = [];
    const h = setup({ acceptLoopReport: (m) => (got.push(m), true) });
    h.sup.start();
    const report = { type: "shipherd:loop-report", v: 1, name: "terminal-host", kind: "utility", start: 0, end: 60_000, eld: null };
    h.last().emit("message", report);
    expect(got).toEqual([report]);
  });

  describe("direct ping over parentPort (BTL-310: not through the core process)", () => {
    it("answers when the host replies pong with the same id, and ignores other ids", async () => {
      const h = setup();
      h.sup.start();
      let done = false;
      const p = h.sup.ping().then(() => (done = true));
      const sent = h.last().sent.find((x) => (x.msg as { kind?: string }).kind === "ping")!.msg as { id: number };
      h.last().emit("message", { kind: "pong", id: sent.id + 100 });
      await Promise.resolve();
      expect(done).toBe(false);
      h.last().emit("message", { kind: "pong", id: sent.id });
      await p;
      expect(done).toBe(true);
    });

    it("fails a ping that is out when the host exits, and fails at once when no host is running", async () => {
      const h = setup();
      await expect(h.sup.ping()).rejects.toThrow(/not running/);
      h.sup.start();
      const p = h.sup.ping();
      h.last().die(1);
      await expect(p).rejects.toThrow(/exited/);
    });

    it("a pong is not passed on as a loop report", () => {
      const got: unknown[] = [];
      const h = setup({ acceptLoopReport: (m) => (got.push(m), true) });
      h.sup.start();
      void h.sup.ping();
      h.last().emit("message", { kind: "pong", id: 1 });
      expect(got).toEqual([]);
    });

    it("kills a host that stops answering the direct ping, and the crash path restarts it", async () => {
      const h = setup({ ping: () => h.sup.ping() });
      h.sup.start();
      const first = h.last();
      for (let i = 0; i <= HEALTH_MISSES; i++) {
        h.advance(HEALTH_EVERY_MS);
        await Promise.resolve();
      }
      expect(first.killed).toBe(true);
    });
  });
});
