import type { ProcInfo, ProcTable } from "./proc-table";

/**
 * Windows 上直接调系统接口读进程表、开关 EcoQoS（BTL-284），代替每次起一个 PowerShell。
 * 用 koffi（N-API 的 FFI，预编译好的二进制，和 Electron 的 ABI 无关，不用编译）在 Shipherd 进程里调：
 * - NtQuerySystemInformation(SystemProcessInformation)：一次拿到所有进程的 pid、父 pid、创建时间、工作集、映像名，
 *   不用打开进程，没权限的进程也有（Win32_Process 读的也是这份数据）；
 * - 命令行：OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) + NtQueryInformationProcess(ProcessCommandLineInformation)，
 *   打不开的留空，和 Win32_Process 的 CommandLine 为空一样退回进程名。只读「用得到」的那些（BTL-293）：
 *   Shipherd 主进程的子孙，加上孤儿清理、休眠登记过的 pid 和它们的子孙；系统里别的 300–500 个进程只给进程名。
 *   要整张表的命令行（找旧版留下的进程）时传 full。
 * 只在 win32 上加载；加载不了或者调用出错时抛错，由调用方退回 PowerShell。
 */

/** SYSTEM_PROCESS_INFORMATION（64 位）里用到的字段的偏移，照 winternl.h / phnt。 */
export const SPI = {
  nextEntryOffset: 0x00,
  createTime: 0x20,
  imageNameLength: 0x38,
  imageNameBuffer: 0x40,
  uniqueProcessId: 0x50,
  inheritedFromUniqueProcessId: 0x58,
  workingSetSize: 0x90,
} as const;
/** 一条至少有这么长（读到 WorkingSetSize 为止）。 */
const SPI_MIN = SPI.workingSetSize + 8;

/** 系统接口给的一个进程，还没换成 ProcInfo。 */
export interface RawWinProc {
  pid: number;
  ppid: number;
  /** 创建时间，FILETIME（100 ns）。 */
  createTime: bigint;
  /** 工作集，字节。 */
  workingSet: bigint;
  /** 映像名（Shipherd.exe）；pid 0 是空的。 */
  name: string;
}

/** 读进程表的选项。 */
export interface ProcReadOptions {
  /** 每个进程都读命令行（找不在 Shipherd 底下的进程时要，比如旧版 Butler 的锁）。 */
  full?: boolean;
  /** 除了 Shipherd 主进程和 setCmdlineScope 登记的，这次还要命令行的 pid（连它们的子孙）。 */
  extraPids?: Iterable<number>;
}

let scopeProvider: (() => Iterable<number>) | null = null;
/** 登记「一直要命令行」的 pid 的来源（孤儿清理记下的进程、开着的终端）；每次读表时问一次。 */
export function setCmdlineScope(provider: (() => Iterable<number>) | null): void {
  scopeProvider = provider;
}
/** 现在登记的那些 pid（读表放到 worker 里时由主线程算好带过去，BTL-299）。 */
export function cmdlineScopePids(): number[] {
  return [...(scopeProvider?.() ?? [])];
}

/**
 * 要读命令行的 pid：roots 和它们的子孙（按 ppid）。和 proc-table 的 childrenIndex 一样，比父进程还早启动的不算子进程
 * （Windows 重用 pid，老进程的 ppid 会指着后来的同号进程）。roots 里不在表里的忽略。
 */
export function cmdlineScope(raws: readonly RawWinProc[], roots: Iterable<number>): Set<number> {
  const byPid = new Map<number, RawWinProc>();
  const kids = new Map<number, number[]>();
  for (const r of raws) byPid.set(r.pid, r);
  for (const r of raws) {
    const parent = byPid.get(r.ppid);
    if (!parent || parent.pid === r.pid) continue;
    if (r.createTime > 0n && parent.createTime > 0n && r.createTime < parent.createTime) continue;
    const list = kids.get(r.ppid);
    if (list) list.push(r.pid);
    else kids.set(r.ppid, [r.pid]);
  }
  const out = new Set<number>();
  const queue: number[] = [];
  for (const root of roots) if (byPid.has(root) && !out.has(root)) {
      out.add(root);
      queue.push(root);
    }
  for (let i = 0; i < queue.length; i++) {
    for (const c of kids.get(queue[i]) ?? []) {
      if (out.has(c)) continue;
      out.add(c);
      queue.push(c);
    }
  }
  return out;
}

/** 整张表：wanted 里的（null 是全部）读命令行，别的只给进程名。readCmd 读不到返回 null。 */
export function buildProcTable(raws: readonly RawWinProc[], wanted: ReadonlySet<number> | null, readCmd: (pid: number) => string | null): ProcTable {
  const t: ProcTable = new Map();
  for (const raw of raws) t.set(raw.pid, winProcInfo(raw, wanted === null || wanted.has(raw.pid) ? readCmd(raw.pid) : null));
  return t;
}

/** UNICODE_STRING 的内容：指针 ptr 指向 buf（地址 base、有效长度 len）里面；不在里面返回 null（不去读别处的内存）。 */
function stringIn(buf: Buffer, base: bigint, len: number, ptr: bigint, bytes: number): string | null {
  if (bytes === 0) return "";
  if (ptr < base) return null;
  const off = ptr - base;
  if (off + BigInt(bytes) > BigInt(len)) return null;
  return buf.toString("utf16le", Number(off), Number(off) + bytes);
}

/**
 * NtQuerySystemInformation(SystemProcessInformation) 写出来的那块（地址 base，有效长度 len）逐条读出来。
 * 读到一半对不上（下一条跑到外面、名字不在这块里）就抛错：宁可退回 PowerShell，也不交出半张表。
 */
export function walkSystemProcesses(buf: Buffer, base: bigint, len: number): RawWinProc[] {
  const out: RawWinProc[] = [];
  let off = 0;
  // 错误信息里不带会变的数字（偏移、长度）：调用方按原因去重记日志（fallbackLog）。
  if (len < SPI_MIN) throw new Error("SystemProcessInformation: no entries returned");
  for (;;) {
    if (off + SPI_MIN > len) throw new Error("SystemProcessInformation: an entry is outside the bytes returned");
    const nameBytes = buf.readUInt16LE(off + SPI.imageNameLength);
    const namePtr = buf.readBigUInt64LE(off + SPI.imageNameBuffer);
    const name = namePtr === 0n ? "" : stringIn(buf, base, len, namePtr, nameBytes);
    if (name === null) throw new Error("SystemProcessInformation: an image name points outside the buffer");
    out.push({
      pid: Number(buf.readBigUInt64LE(off + SPI.uniqueProcessId)),
      ppid: Number(buf.readBigUInt64LE(off + SPI.inheritedFromUniqueProcessId)),
      createTime: buf.readBigInt64LE(off + SPI.createTime),
      workingSet: buf.readBigUInt64LE(off + SPI.workingSetSize),
      name,
    });
    const next = buf.readUInt32LE(off + SPI.nextEntryOffset);
    if (next === 0) return out;
    off += next;
  }
}

/** NtQueryInformationProcess(ProcessCommandLineInformation) 写出来的 UNICODE_STRING；指针不在这块里返回 null。 */
export function commandLineFrom(buf: Buffer, base: bigint, len: number): string | null {
  if (len < 16) return null;
  return stringIn(buf, base, len, buf.readBigUInt64LE(8), buf.readUInt16LE(0));
}

/**
 * 换成 ProcTable 的一行，和 PowerShell 读法（parseWinTable）给的一样：
 * start 是 CreationDate.ToFileTimeUtc()，CreationDate 只精确到微秒，所以 FILETIME 去掉最后一位；没有创建时间是 "0"。
 * 内存是工作集 KB；命令行读不到（或者是空的）时用进程名，pid 0 照 Win32_Process 叫 System Idle Process。
 * 命令行只取第一行：PowerShell 一个进程输出一行，多行的命令行（bash -c 的多行脚本）它只读得到第一行；
 * 两种读法给的 args 要一样，孤儿清理按 start + args 认进程，中途退回 PowerShell 也不会认错。
 */
export function winProcInfo(raw: RawWinProc, commandLine: string | null): ProcInfo {
  const start = raw.createTime > 0n ? String(raw.createTime - (raw.createTime % 10n)) : "0";
  const name = raw.name || (raw.pid === 0 ? "System Idle Process" : "");
  const firstLine = commandLine?.split(/\r?\n/)[0].trim();
  return { pid: raw.pid, ppid: raw.ppid, rssKb: Number(raw.workingSet / 1024n), start, args: firstLine || name };
}

/** 加载好的原生接口。每个方法出错都抛（调用方退回 PowerShell）。 */
export interface WinNative {
  /** 整张进程表（命令行只读 o 说的那些，见 ProcReadOptions）。 */
  procTable(o?: ProcReadOptions): ProcTable;
  /** 开 / 关 EcoQoS（ProcessPowerThrottling）。关的时候 ControlMask 也清掉，回到系统自己管。返回改成了没有（进程没了、没权限是 false）。 */
  setEcoQos(pid: number, on: boolean): boolean;
}

const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const SYSTEM_PROCESS_INFORMATION = 5;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_SET_INFORMATION = 0x0200;
const PROCESS_POWER_THROTTLING = 4;
/** 命令行最长 32767 个 UTF-16 字符，加上 16 字节的 UNICODE_STRING 头。 */
const CMDLINE_BUF = 16 + 32768 * 2;

type Koffi = typeof import("koffi");

function bind(koffi: Koffi): WinNative {
  if (process.arch !== "x64" && process.arch !== "arm64") throw new Error(`unsupported architecture ${process.arch}`);
  // 不起名字：koffi 的类型名是整个进程共用的，起了名字再绑一次就报重名。
  const HANDLE = koffi.pointer(koffi.opaque());
  const ntdll = koffi.load("ntdll.dll");
  const kernel32 = koffi.load("kernel32.dll");
  // 用数组写参数（不是 C 原型字符串）：原型字符串里只能写有名字的类型。x64 / arm64 上 __stdcall 就是默认调用约定。
  const outU32 = koffi.out(koffi.pointer("uint32"));
  const NtQuerySystemInformation = ntdll.func("__stdcall", "NtQuerySystemInformation", "int32", ["int32", "void *", "uint32", outU32]);
  const NtQueryInformationProcess = ntdll.func("__stdcall", "NtQueryInformationProcess", "int32", [HANDLE, "int32", "void *", "uint32", outU32]);
  const OpenProcess = kernel32.func("__stdcall", "OpenProcess", HANDLE, ["uint32", "int", "uint32"]);
  const CloseHandle = kernel32.func("__stdcall", "CloseHandle", "int", [HANDLE]);
  const SetProcessInformation = kernel32.func("__stdcall", "SetProcessInformation", "int", [HANDLE, "int32", "void *", "uint32"]);

  // 上次够用的大小：进程数变化不大，一般一次就够；缓冲留着重用（每分钟读一次，不再每次新分配 512KB）。
  let spiSize = 512 * 1024;
  let spiBuf = Buffer.alloc(spiSize);
  const cmdBuf = Buffer.alloc(CMDLINE_BUF);
  const cmdBase = koffi.address(cmdBuf);

  const systemProcesses = (): RawWinProc[] => {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (spiBuf.length !== spiSize) spiBuf = Buffer.alloc(spiSize);
      const buf = spiBuf;
      const ret = [0];
      const status = (NtQuerySystemInformation(SYSTEM_PROCESS_INFORMATION, buf, spiSize, ret) as number) >>> 0;
      if (status === 0) return walkSystemProcesses(buf, koffi.address(buf), ret[0]);
      if (status !== STATUS_INFO_LENGTH_MISMATCH) throw new Error(`NtQuerySystemInformation: NTSTATUS 0x${status.toString(16)}`);
      // 两次调用之间又起了进程：多留一些。
      spiSize = Math.max(spiSize * 2, ret[0] + 64 * 1024);
    }
    throw new Error("NtQuerySystemInformation: the buffer was still too small after 6 tries");
  };

  const commandLine = (pid: number): string | null => {
    if (pid === 0) return null;
    const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!h) return null;
    try {
      const ret = [0];
      const status = (NtQueryInformationProcess(h, PROCESS_COMMAND_LINE_INFORMATION, cmdBuf, CMDLINE_BUF, ret) as number) >>> 0;
      return status === 0 ? commandLineFrom(cmdBuf, cmdBase, ret[0]) : null;
    } finally {
      CloseHandle(h);
    }
  };

  return {
    procTable(o = {}) {
      const raws = systemProcesses();
      const wanted = o.full ? null : cmdlineScope(raws, [process.pid, ...(scopeProvider?.() ?? []), ...(o.extraPids ?? [])]);
      return buildProcTable(raws, wanted, commandLine);
    },
    setEcoQos(pid, on) {
      const h = OpenProcess(PROCESS_SET_INFORMATION, 0, pid);
      if (!h) return false;
      try {
        // PROCESS_POWER_THROTTLING_STATE { Version = 1, ControlMask, StateMask }，EXECUTION_SPEED = 1。
        const s = Buffer.alloc(12);
        s.writeUInt32LE(1, 0);
        s.writeUInt32LE(on ? 1 : 0, 4);
        s.writeUInt32LE(on ? 1 : 0, 8);
        return SetProcessInformation(h, PROCESS_POWER_THROTTLING, s, 12) !== 0;
      } finally {
        CloseHandle(h);
      }
    },
  };
}

let loaded: { native: WinNative } | { error: Error } | null = null;

/**
 * 原生接口，第一次用时加载（只在 Windows 上会走到这里）；加载失败的话以后每次都抛同一个错，不再重试。
 * 不在模块顶层 import koffi：macOS 的安装包里根本没有它。用 require（主进程打出来是 CommonJS，走 koffi 的 index.cjs，asar 里也认）。
 */
export function winNative(): WinNative {
  if (!loaded) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- 要懒加载、同步拿到
      loaded = { native: bind(require("koffi") as Koffi) };
    } catch (e) {
      loaded = { error: new Error(`could not load the native process reader: ${e instanceof Error ? e.message : String(e)}`) };
    }
  }
  if ("error" in loaded) throw loaded.error;
  return loaded.native;
}

/**
 * 原生接口用得起来没有：只看加载、绑定得起来（只在开始采样时问一次，定采样间隔）。
 * 不在这里试读一张表：那是同步的系统调用，内存紧张时一次几秒，启动时正好最紧张，会挡住主线程（BTL-299）。
 * 加载得起来、读起来却出错的，每次读时退回 PowerShell（readProcTable），只是采得比 PowerShell 该用的间隔勤一些。
 */
export function winNativeReady(): boolean {
  try {
    winNative();
    return true;
  } catch {
    return false;
  }
}

/**
 * 原生调用退回 PowerShell 的日志（BTL-284），读进程表和开关 EcoQoS 共用：同一个原因只记一次（每分钟都会调，坏着的话不刷屏），
 * 坏过以后又好了记一条。subject 是「process table: the native reader」这样的主语。
 */
export function fallbackLog(log: (msg: string) => void, subject: string): { failed(why: string): void; ok(): void } {
  let last: string | null = null;
  return {
    failed(why) {
      if (why !== last) log(`${subject} failed, using PowerShell: ${why}`);
      last = why;
    },
    ok() {
      if (last !== null) log(`${subject} works again`);
      last = null;
    },
  };
}
