// BTL-309：只给测试用的「卡住某个进程」钩子。打字压测（e2e/typing-stress.spec.ts）用它让主进程或别的进程的 JS 线程卡 N 秒，
// 看这期间打字和界面还动不动。
//
// 只在没打包、并且 SHIPHERD_TEST_HOOKS=1 时装上（testHooksEnabled）；装上后 globalThis.__shipherdTest = { stall, targets, lastStall }，
// Playwright 用 app.evaluate(() => globalThis.__shipherdTest.stall("core", 5000)) 调。
//
// 新的核心进程（终端宿主、核心进程……）怎么接：
//   主进程这边，起好子进程后：  const off = stallTargets.register("core", (ms) => child.postMessage(stallMessage(ms)));  子进程退出时 off()。
//   子进程那边，收消息的地方：  if (handleTestStall(msg)) return;
// 这个文件不 import electron：子进程里也能用。
import { performance } from "node:perf_hooks";

export const TEST_STALL = "shipherd:test-stall";
/** 一次最多卡两分钟：再长就是写错了。 */
export const MAX_STALL_MS = 120_000;

export interface TestStallMessage {
  type: typeof TEST_STALL;
  v: 1;
  ms: number;
}

export function testHooksEnabled(env: Record<string, string | undefined>, packaged: boolean): boolean {
  return !packaged && env.SHIPHERD_TEST_HOOKS === "1";
}

/** 同步占住当前线程 ms 毫秒（模拟一段卡住主线程的同步活）。 */
export function busyWait(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // 卡住。
  }
}

const validMs = (ms: unknown): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms <= MAX_STALL_MS;

/** 进程名 → 怎么让它卡住。 */
export class StallTargets {
  private readonly targets = new Map<string, (ms: number) => void>();

  /** 登记一个能卡住的进程；返回注销（只注销自己这一份：同名的新进程已经顶上的话不动它）。 */
  register(name: string, stall: (ms: number) => void): () => void {
    this.targets.set(name, stall);
    return () => {
      if (this.targets.get(name) === stall) this.targets.delete(name);
    };
  }

  names(): string[] {
    return [...this.targets.keys()].sort();
  }

  stall(name: string, ms: number): void {
    if (!validMs(ms)) throw new Error(`stall: ms must be in (0, ${MAX_STALL_MS}], got ${String(ms)}`);
    const t = this.targets.get(name);
    if (!t) throw new Error(`stall: no stall target "${name}" (known: ${this.names().join(", ") || "none"})`);
    t(ms);
  }
}

/** 应用里共用的一份：主进程、终端宿主、核心进程都登记在这里。 */
export const stallTargets = new StallTargets();

/** 这个进程上一次真正卡住的那一段（墙钟毫秒）。 */
export interface StallWindow {
  start: number;
  end: number;
}

let lastStall: StallWindow | null = null;

/**
 * 在下一轮事件循环卡住当前线程：先让调用方（app.evaluate、IPC）返回。卡完记下真正的起止时刻（lastStall）：
 * 主进程卡着时，下一次 app.evaluate 未必排在卡住之后（Node 的 inspector 能插进来执行），拿它的时刻当「放开的时刻」会量错。
 */
const stallSoon = (ms: number): void =>
  void setImmediate(() => {
    const start = Date.now();
    busyWait(ms);
    lastStall = { start, end: Date.now() };
  });

export function installTestHooks(targets: StallTargets = stallTargets): void {
  targets.register("main", stallSoon);
  (globalThis as { __shipherdTest?: unknown }).__shipherdTest = {
    stall: (name: string, ms: number) => targets.stall(name, ms),
    targets: () => targets.names(),
    /** 主进程上一次真正卡住的起止（只记主进程自己的；子进程的在它们自己那边）。 */
    lastStall: () => lastStall,
  };
}

export function stallMessage(ms: number): TestStallMessage {
  return { type: TEST_STALL, v: 1, ms };
}

export function isTestStall(m: unknown): m is TestStallMessage {
  if (!m || typeof m !== "object") return false;
  const r = m as Partial<TestStallMessage>;
  return r.type === TEST_STALL && r.v === 1 && validMs(r.ms);
}

/**
 * 子进程收消息的地方调：是卡住消息就返回 true（钩子开着就在下一轮卡住，没开就只吞掉），不是返回 false。
 * enabled 默认看自己的环境变量（子进程继承主进程的环境；主进程只在钩子开着时才发）。
 */
export function handleTestStall(m: unknown, enabled = process.env.SHIPHERD_TEST_HOOKS === "1"): boolean {
  if (!isTestStall(m)) return false;
  if (enabled) stallSoon(m.ms);
  return true;
}
