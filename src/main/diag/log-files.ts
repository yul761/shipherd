// 诊断自动写盘（BTL-299）：按天分文件的日志（perf-YYYY-MM-DD.jsonl、main-YYYY-MM-DD.log）和它们的保留规则。
// 日期一律按 UTC 算，和 main.log 每行的时间戳（toISOString）一致，按时间翻日志不用换算时区。
import { appendFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

/** 保留多少天（含今天）。 */
export const KEEP_DAYS = 14;
/**
 * 两种按天文件合起来留 100MB（不算今天正在写的 main.log）：perf 记录一天约 4MB，14 天约 56MB，给 60MB；
 * 轮转出去的 main.log 给 40MB。各自超了删各自最旧的。
 */
export const KEEP_BYTES_PERF = 60 * 1024 * 1024;
export const KEEP_BYTES_MAIN = 40 * 1024 * 1024;

/** UTC 日期 YYYY-MM-DD。 */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface PruneOptions {
  /** 文件名前缀（perf-、main-），后面跟 YYYY-MM-DD，可以再跟 .N（同一天的第几份），最后是 ext。 */
  prefix: string;
  ext: string;
  now: number;
  keepDays: number;
  maxBytes: number;
}

const DATED = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?$/;

/**
 * 按天文件的名字（这里是唯一的一份规则：写、清、找最近的都用它）：prefix + YYYY-MM-DD + 同一天第 n 份（n > 1 才写 .n）+ ext。
 */
export const datedName = (prefix: string, day: string, n: number, ext: string): string => `${prefix}${day}${n > 1 ? `.${n}` : ""}${ext}`;

/** 认按天文件的名字；不是就 null。 */
export function parseDated(name: string, prefix: string, ext: string): { day: string; n: number } | null {
  if (!name.startsWith(prefix) || !name.endsWith(ext) || name.length < prefix.length + ext.length) return null;
  const m = DATED.exec(name.slice(prefix.length, name.length - ext.length));
  return m ? { day: m[1], n: Number(m[2] ?? 1) } : null;
}

/** 从旧到新：先按日期，同一天按第几份。 */
export const compareDated = (a: { day: string; n: number }, b: { day: string; n: number }): number => (a.day === b.day ? a.n - b.n : a.day < b.day ? -1 : 1);

/** dir 里最新的一份按天文件（完整路径）；没有、读不了目录就 null。 */
export async function newestDated(dir: string, prefix: string, ext: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  let best: { name: string; day: string; n: number } | null = null;
  for (const name of names) {
    const d = parseDated(name, prefix, ext);
    if (d && (!best || compareDated(d, best) > 0)) best = { name, ...d };
  }
  return best ? join(dir, best.name) : null;
}

/** day 这天还没被占用的名字（完整路径）：先试不带序号的，再试 .2、.3……，最多试到 .999。 */
export function freeDatedName(dir: string, prefix: string, day: string, ext: string, taken: (p: string) => boolean): string {
  let p = join(dir, datedName(prefix, day, 1, ext));
  for (let n = 2; taken(p) && n < 1000; n++) p = join(dir, datedName(prefix, day, n, ext));
  return p;
}

/**
 * 删掉 dir 里过期（早于 keepDays 天前）的按天文件，再从最旧的删起，直到加起来不超过 maxBytes。
 * 今天的文件不删（正在写）；今天之前最新的那一份也不按大小删（BTL-299 审查：刚轮转出来的那天往往正是要查的，
 * 它一份就超过上限时不能整份删掉），过期了照删。别的文件不碰。目录不存在、删不掉的跳过，不抛。返回删掉的文件名。
 */
export async function pruneDatedFiles(dir: string, o: PruneOptions): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const today = utcDay(o.now);
  const oldest = utcDay(o.now - (o.keepDays - 1) * 24 * 3600_000);
  const files: { name: string; day: string; n: number; size: number }[] = [];
  for (const name of names) {
    const d = parseDated(name, o.prefix, o.ext);
    if (!d) continue;
    let size: number;
    try {
      size = (await stat(join(dir, name))).size;
    } catch {
      continue;
    }
    files.push({ name, ...d, size });
  }
  files.sort(compareDated);
  const removed: string[] = [];
  const drop = async (f: (typeof files)[number]): Promise<boolean> => {
    try {
      await unlink(join(dir, f.name));
      removed.push(f.name);
      return true;
    } catch {
      return false;
    }
  };
  let total = files.reduce((n, f) => n + f.size, 0);
  const newestPast = files.filter((f) => f.day !== today).at(-1);
  for (const f of files) {
    if (f.day === today) break;
    if (f.day < oldest || (total > o.maxBytes && f !== newestPast)) {
      if (await drop(f)) total -= f.size;
    }
  }
  return removed;
}

export interface PerfLogDeps {
  dir: string;
  now: () => number;
  keepDays?: number;
  maxBytes?: number;
  log: (msg: string) => void;
}

/**
 * perf 窗口的完整记录（BTL-299）：每个窗口一行 JSON，写进当天的 perf-YYYY-MM-DD.jsonl，用户不用再手动导出。
 * 一次只有一个写在跑（顺序不乱）；换天时（和第一次写时）按保留规则清旧文件。写失败只记一次日志，绝不抛。
 */
export class PerfLog {
  private chain: Promise<void> = Promise.resolve();
  private prunedFor: string | null = null;
  private failed = false;
  private dirReady = false;

  constructor(private readonly d: PerfLogDeps) {}

  /** 排一条；返回的 promise 在这条写完（或失败）时 resolve。 */
  append(record: unknown): Promise<void> {
    let line: string;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch {
      return this.chain;
    }
    const at = this.d.now();
    this.chain = this.chain.then(() => this.write(at, line));
    return this.chain;
  }

  private async write(at: number, line: string): Promise<void> {
    const day = utcDay(at);
    const file = join(this.d.dir, datedName("perf-", day, 1, ".jsonl"));
    try {
      if (!this.dirReady) {
        await mkdir(this.d.dir, { recursive: true });
        this.dirReady = true;
      }
      await appendFile(file, line);
      this.failed = false;
    } catch (e) {
      this.dirReady = false;
      if (!this.failed) this.d.log(`perf log: writing ${file} failed: ${e instanceof Error ? e.message : String(e)}`);
      this.failed = true;
      return;
    }
    if (this.prunedFor !== day) {
      this.prunedFor = day;
      await pruneDatedFiles(this.d.dir, { prefix: "perf-", ext: ".jsonl", now: at, keepDays: this.d.keepDays ?? KEEP_DAYS, maxBytes: this.d.maxBytes ?? KEEP_BYTES_PERF });
    }
  }
}
