// 「导出诊断」（BTL-242）：一份 JSON，有版本、平台、内存、进程指标、最近一小时的 perf 窗口和 main.log 的最后几行。
// 还有渲染进程最近的崩溃、卡住、恢复记录（BTL-262）。不含任何 transcript、对话内容。
import { open, readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { PerfWindow } from "./perf-stats";

/** 日志最多带这么多行、从文件末尾最多读这么多字节。 */
export const LOG_TAIL_LINES = 1000;
export const LOG_TAIL_BYTES = 512 * 1024;

export interface DiagInput {
  now: number;
  version: string;
  versions: Record<string, string | undefined>;
  platform: string;
  arch: string;
  osRelease: string;
  cpus: { model: string; count: number };
  memory: { totalMb: number; freeMb: number };
  /** app.getAppMetrics() 里每个进程的类型、CPU、内存。 */
  appMetrics: unknown;
  /** process.memoryUsage()：主进程的堆。 */
  mainMemory: Record<string, number>;
  /** 渲染进程报来的终端渲染器等。 */
  mode: string;
  current: PerfWindow;
  history: PerfWindow[];
  logTail: string[];
  /** 渲染进程的崩溃、卡住、恢复（RendererHealth.events()）。 */
  rendererEvents?: unknown[];
  /** 信箱现在的状态（BTL-279，Mailbox.diagnostics()）：排着的每条为什么还没送进去、试了几次。没有为 null。 */
  mailbox?: unknown;
}

export interface DiagnosticsFile {
  kind: "shipherd-diagnostics";
  schema: 1;
  generatedAt: string;
  app: { version: string; versions: Record<string, string | undefined>; mode: string };
  system: { platform: string; arch: string; osRelease: string; cpus: { model: string; count: number }; memory: { totalMb: number; freeMb: number } };
  processes: unknown;
  mainMemory: Record<string, number>;
  perf: { current: PerfWindow; history: PerfWindow[] };
  renderer: { events: unknown[] };
  mailbox: unknown;
  logTail: string[];
}

export function buildDiagnostics(i: DiagInput): DiagnosticsFile {
  return {
    kind: "shipherd-diagnostics",
    schema: 1,
    generatedAt: new Date(i.now).toISOString(),
    app: { version: i.version, versions: i.versions, mode: i.mode },
    system: { platform: i.platform, arch: i.arch, osRelease: i.osRelease, cpus: i.cpus, memory: i.memory },
    processes: i.appMetrics,
    mainMemory: i.mainMemory,
    perf: { current: i.current, history: i.history },
    renderer: { events: i.rendererEvents ?? [] },
    mailbox: i.mailbox ?? null,
    logTail: i.logTail.slice(-LOG_TAIL_LINES),
  };
}

/** 文件末尾的最多 maxLines 行（只读最后 maxBytes 字节；第一行可能读到半截，丢掉）。读不到返回 []。 */
export async function readLogTail(file: string, maxLines = LOG_TAIL_LINES, maxBytes = LOG_TAIL_BYTES): Promise<string[]> {
  const lines = await readTail(file, maxLines, maxBytes);
  if (lines.length >= maxLines) return lines;
  // BTL-299：main.log 按天轮转，刚换天时很短：从最近一份轮转出去的（main-YYYY-MM-DD[.N].log）补上前面的。
  const prev = await newestRotated(file);
  if (!prev) return lines;
  const earlier = await readTail(prev, maxLines - lines.length, maxBytes);
  return [...earlier, ...lines];
}

async function newestRotated(file: string): Promise<string | null> {
  const ext = extname(file);
  const stem = basename(file, ext);
  const re = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d{4}-\\d{2}-\\d{2})(?:\\.(\\d+))?${ext.replace(/\./g, "\\.")}$`);
  let best: { name: string; day: string; n: number } | null = null;
  try {
    for (const name of await readdir(dirname(file))) {
      const m = re.exec(name);
      if (!m) continue;
      const cand = { name, day: m[1], n: Number(m[2] ?? 1) };
      if (!best || cand.day > best.day || (cand.day === best.day && cand.n > best.n)) best = cand;
    }
  } catch {
    return null;
  }
  return best ? join(dirname(file), best.name) : null;
}

async function readTail(file: string, maxLines: number, maxBytes: number): Promise<string[]> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch {
    return [];
  }
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split(/\r?\n/);
    if (start > 0) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-maxLines);
  } catch {
    return [];
  } finally {
    await fh.close().catch(() => undefined);
  }
}
