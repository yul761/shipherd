import { describe, expect, it } from "vitest";
import { buildProcTable, cmdlineScope, commandLineFrom, fallbackLog, SPI, walkSystemProcesses, winNative, winNativeReady, winProcInfo, type RawWinProc } from "./win-native";

/** 照 NtQuerySystemInformation(SystemProcessInformation) 的样子拼一块缓冲区：每条后面跟着它的名字（UTF-16）。base 是假的地址，只做加减，不解引用。 */
function spiBuffer(base: bigint, procs: { pid: number; ppid: number; create: bigint; ws: bigint; name: string | null }[]): { buf: Buffer; len: number } {
  const parts: Buffer[] = [];
  let off = 0;
  procs.forEach((p, i) => {
    const name = p.name === null ? Buffer.alloc(0) : Buffer.from(p.name, "utf16le");
    const size = 0x100 + name.length + 8;
    const e = Buffer.alloc(size);
    e.writeUInt32LE(i === procs.length - 1 ? 0 : size, SPI.nextEntryOffset);
    e.writeBigInt64LE(p.create, SPI.createTime);
    e.writeUInt16LE(name.length, SPI.imageNameLength);
    e.writeUInt16LE(name.length, SPI.imageNameLength + 2);
    e.writeBigUInt64LE(p.name === null ? 0n : base + BigInt(off + 0x100), SPI.imageNameBuffer);
    e.writeBigUInt64LE(BigInt(p.pid), SPI.uniqueProcessId);
    e.writeBigUInt64LE(BigInt(p.ppid), SPI.inheritedFromUniqueProcessId);
    e.writeBigUInt64LE(p.ws, SPI.workingSetSize);
    name.copy(e, 0x100);
    parts.push(e);
    off += size;
  });
  const buf = Buffer.concat(parts);
  return { buf, len: buf.length };
}

describe("walkSystemProcesses (BTL-284)", () => {
  const base = 0x7ff0_0000_0000n;

  it("reads pid, parent pid, creation time, working set and image name of every entry", () => {
    const { buf, len } = spiBuffer(base, [
      { pid: 0, ppid: 0, create: 0n, ws: 8192n, name: null },
      { pid: 4, ppid: 0, create: 133_000_000_000_000_000n, ws: 4096n * 30n, name: "System" },
      { pid: 9120, ppid: 4, create: 133_456_789_012_345_678n, ws: 4096n * 25_000n, name: "Shipherd 中文.exe" },
    ]);
    expect(walkSystemProcesses(buf, base, len)).toEqual<RawWinProc[]>([
      { pid: 0, ppid: 0, createTime: 0n, workingSet: 8192n, name: "" },
      { pid: 4, ppid: 0, createTime: 133_000_000_000_000_000n, workingSet: 4096n * 30n, name: "System" },
      { pid: 9120, ppid: 4, createTime: 133_456_789_012_345_678n, workingSet: 4096n * 25_000n, name: "Shipherd 中文.exe" },
    ]);
  });

  it("throws on a buffer it cannot trust instead of returning part of the table", () => {
    const { buf, len } = spiBuffer(base, [
      { pid: 4, ppid: 0, create: 1n, ws: 1n, name: "System" },
      { pid: 8, ppid: 4, create: 1n, ws: 1n, name: "x.exe" },
    ]);
    // 下一条跑到返回的长度外面。
    expect(() => walkSystemProcesses(buf, base, 0x120)).toThrow("SystemProcessInformation: an entry is outside the bytes returned");
    // 名字的指针不在这块缓冲区里（koffi 传的是副本、不是原地址时就会这样）。
    expect(() => walkSystemProcesses(buf, base + 0x10_0000n, len)).toThrow("SystemProcessInformation: an image name points outside the buffer");
    // 原因里不带会变的数字：每次都一样，日志才只记一次。
    expect(() => walkSystemProcesses(Buffer.alloc(0), base, 0)).toThrow("SystemProcessInformation: no entries returned");
  });
});

describe("commandLineFrom (BTL-284)", () => {
  const base = 0x1000n;
  const us = (s: string, ptr: bigint | null): Buffer => {
    const data = Buffer.from(s, "utf16le");
    const b = Buffer.alloc(16 + data.length);
    b.writeUInt16LE(data.length, 0);
    b.writeUInt16LE(data.length, 2);
    b.writeBigUInt64LE(ptr ?? base + 16n, 8);
    data.copy(b, 16);
    return b;
  };

  it("decodes the UNICODE_STRING that NtQueryInformationProcess(ProcessCommandLineInformation) writes", () => {
    const b = us('"C:\\Program Files\\Shipherd\\Shipherd.exe" --type=renderer 中文', null);
    expect(commandLineFrom(b, base, b.length)).toBe('"C:\\Program Files\\Shipherd\\Shipherd.exe" --type=renderer 中文');
    expect(commandLineFrom(us("", 0n), base, 16)).toBe("");
  });

  it("gives null for a pointer outside the buffer", () => {
    const b = us("x.exe", base + 0x9999n);
    expect(commandLineFrom(b, base, b.length)).toBeNull();
  });
});

describe("winProcInfo (BTL-284): the same row the PowerShell reader made", () => {
  it("keeps CreationDate's microseconds (FILETIME floored to 10 × 100 ns), working set in KB and the command line", () => {
    const raw: RawWinProc = { pid: 9120, ppid: 4, createTime: 133_456_789_012_345_678n, workingSet: 4096n * 25_000n, name: "Shipherd.exe" };
    expect(winProcInfo(raw, '  "C:\\S\\Shipherd.exe" --x  ')).toEqual({ pid: 9120, ppid: 4, rssKb: 100_000, start: "133456789012345670", args: '"C:\\S\\Shipherd.exe" --x' });
  });

  it("falls back to the image name when the command line cannot be read, and a 0 creation time stays 0", () => {
    expect(winProcInfo({ pid: 4, ppid: 0, createTime: 0n, workingSet: 0n, name: "System" }, null)).toEqual({ pid: 4, ppid: 0, rssKb: 0, start: "0", args: "System" });
    expect(winProcInfo({ pid: 7, ppid: 4, createTime: 5n, workingSet: 0n, name: "Registry" }, "   ").args).toBe("Registry");
    // PowerShell 一个进程输出一行：命令行里有换行（bash -c 的多行脚本）时只读得到第一行。照样只取第一行，两种读法的 args 才对得上（孤儿清理按 start + args 认进程）。
    expect(winProcInfo({ pid: 8, ppid: 4, createTime: 5n, workingSet: 0n, name: "bash.exe" }, "bash -c 'set -e\r\nnpm test\nexit'").args).toBe("bash -c 'set -e");
    expect(winProcInfo({ pid: 8, ppid: 4, createTime: 5n, workingSet: 0n, name: "bash.exe" }, "\nnpm test").args).toBe("bash.exe");
    // Win32_Process 管 pid 0 叫这个；系统接口里它没有名字。
    expect(winProcInfo({ pid: 0, ppid: 0, createTime: 0n, workingSet: 8192n, name: "" }, null).args).toBe("System Idle Process");
  });
});

describe("fallbackLog (BTL-284)", () => {
  it("logs each new reason once and the recovery once, so a reason that stays does not flood the log", () => {
    const logs: string[] = [];
    const f = fallbackLog((m) => void logs.push(m), "x: the native call");
    f.ok();
    f.failed("a");
    f.failed("a");
    f.failed("b");
    f.ok();
    f.ok();
    expect(logs).toEqual(["x: the native call failed, using PowerShell: a", "x: the native call failed, using PowerShell: b", "x: the native call works again"]);
  });
});

// CI 的 Windows job 上真跑：系统接口加载得起来，EcoQoS 开得了也关得掉（读进程表的比对在 proc-table.test.ts）。
describe.runIf(process.platform === "win32")("winNative on this machine (BTL-284)", () => {
  it("switches EcoQoS on and back off for this process", () => {
    const native = winNative();
    expect(native.setEcoQos(process.pid, true)).toBe(true);
    expect(native.setEcoQos(process.pid, false)).toBe(true);
  });

  it("counts as ready, so Windows samples every minute like macOS", () => {
    expect(winNativeReady()).toBe(true);
  });

  it("koffi also loads and calls the system in a worker thread while the main thread has it loaded (BTL-299: the table is read there)", async () => {
    winNative();
    const { Worker } = await import("node:worker_threads");
    const w = new Worker(
      'const { parentPort } = require("node:worker_threads"); const koffi = require("koffi"); const k = koffi.load("kernel32.dll"); parentPort.postMessage(k.func("__stdcall", "GetCurrentProcessId", "uint32", [])());',
      { eval: true },
    );
    try {
      const pid = await new Promise((resolve, reject) => {
        w.once("message", resolve);
        w.once("error", reject);
      });
      expect(pid).toBe(process.pid);
    } finally {
      await w.terminate();
    }
  });
});

// BTL-293：只给 Shipherd 底下的进程读命令行。
describe("cmdlineScope / buildProcTable (BTL-293)", () => {
  const raw = (pid: number, ppid: number, createTime = 100n, name = `p${pid}.exe`): RawWinProc => ({ pid, ppid, createTime, workingSet: 4096n * BigInt(pid), name });
  // 1 System → 10 Shipherd → (11 → 12), (13)；20 explorer 和它的一堆无关进程；30 是孤儿（父进程 99 已退出），31 是 30 的子进程。
  const procs = [raw(0, 0, 0n), raw(1, 0), raw(10, 1), raw(11, 10), raw(12, 11), raw(13, 10), raw(20, 1), raw(21, 20), raw(22, 20), raw(30, 99), raw(31, 30)];

  it("selects the main process and all its descendants, nothing else", () => {
    expect([...cmdlineScope(procs, [10])].sort((a, b) => a - b)).toEqual([10, 11, 12, 13]);
  });

  it("adds extra roots (orphan records, open terminals) with their descendants, ignores roots that are gone", () => {
    expect([...cmdlineScope(procs, [10, 30, 4242])].sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 30, 31]);
  });

  it("does not follow a ppid that points at a reused pid (child older than its parent) nor loop on cycles", () => {
    const reused = [raw(10, 1, 500n), raw(40, 10, 100n), raw(41, 10, 600n), raw(50, 51, 100n), raw(51, 50, 100n)];
    expect([...cmdlineScope(reused, [10])].sort((a, b) => a - b)).toEqual([10, 41]);
    expect([...cmdlineScope(reused, [50])].sort((a, b) => a - b)).toEqual([50, 51]);
  });

  it("reads command lines only for wanted pids: 400 processes, a 40-process tree → 40 reads instead of 400; the rest fall back to the image name", () => {
    const many: RawWinProc[] = [raw(1, 0), raw(10, 1)];
    for (let i = 0; i < 39; i++) many.push(raw(100 + i, i === 0 ? 10 : 100));
    for (let i = 0; i < 360; i++) many.push(raw(1000 + i, 1));
    expect(many.length).toBe(401);
    const reads: number[] = [];
    const read = (pid: number): string | null => (reads.push(pid), `cmd ${pid} --flag`);
    const scoped = buildProcTable(many, cmdlineScope(many, [10]), read);
    expect(reads.length).toBe(40);
    expect(scoped.get(10)?.args).toBe("cmd 10 --flag");
    expect(scoped.get(138)?.args).toBe("cmd 138 --flag");
    expect(scoped.get(1000)?.args).toBe("p1000.exe");
    expect(scoped.size).toBe(many.length);
    // 其余字段（内存、启动时间、父进程）不受影响。
    expect(scoped.get(1000)).toMatchObject({ pid: 1000, ppid: 1, rssKb: 4000, start: "100" });
    reads.length = 0;
    const full = buildProcTable(many, null, read);
    expect(reads.length).toBe(401);
    expect(full.get(1000)?.args).toBe("cmd 1000 --flag");
  });
});
