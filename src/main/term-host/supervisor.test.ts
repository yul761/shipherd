import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_QUICK_CRASHES, RESTART_DELAYS, STOP_GRACE_MS, TermHostSupervisor, type SupervisorDeps } from "./supervisor";
import { TERM_PORT_CHANNEL } from "../../shared/term-port";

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

  it("restartNow brings it back after giving up (a new session was opened) and counts crashes afresh", () => {
    const s = setup();
    s.sup.start();
    for (let i = 0; i <= MAX_QUICK_CRASHES; i++) {
      s.last().die();
      s.advance(10_000);
    }
    expect(s.calls).toContain("gaveUp");
    expect(s.sup.restartNow()).toBe(true);
    expect(s.sup.running).toBe(true);
    expect(s.calls.at(-1)).toBe("restart");
    // 重新计数：再崩一次会自动重启，不会马上又放弃。
    s.last().die();
    s.advance(RESTART_DELAYS[0]);
    expect(s.sup.running).toBe(true);
    expect(s.calls.filter((c) => c === "gaveUp")).toHaveLength(1);
  });

  it("restartNow during a backoff starts it now and the pending timer does not start a second host", () => {
    const s = setup();
    s.sup.start();
    s.last().die();
    s.advance(RESTART_DELAYS[0]);
    s.last().die(); // 第二次：要等 RESTART_DELAYS[1]
    const before = s.children.length;
    expect(s.sup.restartNow()).toBe(true);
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
