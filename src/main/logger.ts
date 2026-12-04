import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { freeDatedName, KEEP_BYTES_MAIN, KEEP_DAYS, pruneDatedFiles, utcDay } from "./diag/log-files";

export type Logger = (msg: string, err?: unknown) => void;

/** 写文件的日志：攒着的行可以马上写完（flush 异步，flushSync 同步，退出和崩溃时用）。 */
export type FileLogger = Logger & { flush(): Promise<void>; flushSync(): void };

const describe = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));

export interface FileLoggerOptions {
  /** 攒多久再写（默认 250ms）。 */
  flushMs?: number;
  /** 攒够这么多字符就马上写（默认 64 KB）。 */
  maxBuffer?: number;
  /**
   * BTL-299：按天（UTC，和每行的时间戳一致）轮转。换天后第一次写之前，把旧的 main.log 改名成 main-YYYY-MM-DD.log
   * （同一天已经有了就加 .2、.3），再接着写新的；改名后按保留规则（14 天、轮转出去的加起来 40MB，和 perf 记录合计 100MB）清旧的。
   */
  daily?: boolean;
}

/** 同一天已经轮转过的不覆盖：main-2026-12-03.log 有了就用 main-2026-12-03.2.log。 */
const rotatedName = (file: string, day: string, taken: (p: string) => boolean): string =>
  freeDatedName(dirname(file), `${basename(file, extname(file))}-`, day, extname(file), taken);

/**
 * 追加写入带时间戳的日志行；任何失败都被吞掉，绝不抛出。tee 用于 dev 模式下同时打印到控制台。
 * BTL-242：不再每行同步写一次盘（Windows 上杀毒软件让每次 appendFileSync 都很慢），攒 flushMs 再异步写，一次只有一个写在跑，顺序不乱。
 */
export function createFileLogger(file: string, now: () => Date = () => new Date(), tee?: (line: string) => void, opts: FileLoggerOptions = {}): FileLogger {
  const flushMs = opts.flushMs ?? 250;
  const maxBuffer = opts.maxBuffer ?? 64 * 1024;
  const daily = opts.daily === true;
  type Line = { day: string; text: string };
  let buf: Line[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let writing: Promise<void> | null = null;
  /** 正在异步写的那一批（写完之前 flushSync 要把它也同步写一遍，不然退出时可能丢）。 */
  let inflight: Line[] | null = null;
  let dirReady = false;
  /** main.log 里现在装的是哪一天的行；undefined = 还没看过（第一次写之前按文件的修改时间定）。 */
  let fileDay: string | null | undefined;
  let pruned = false;

  const take = (): Line[] => {
    const lines = buf;
    buf = [];
    size = 0;
    return lines;
  };

  /** 连续同一天的行拼成一段。 */
  const byDay = (lines: Line[]): Line[] => {
    const out: Line[] = [];
    for (const l of lines) {
      const last = out[out.length - 1];
      if (last && last.day === l.day) last.text += l.text;
      else out.push({ ...l });
    }
    return out;
  };

  const prune = (): void => {
    void pruneDatedFiles(dirname(file), { prefix: `${basename(file, extname(file))}-`, ext: extname(file), now: now().getTime(), keepDays: KEEP_DAYS, maxBytes: KEEP_BYTES_MAIN });
  };

  /**
   * 要写 day 这天的行之前：main.log 装的是更早一天的，就先改名。改名失败（Windows 上被别的进程开着）就接着写，下一批再试。
   * 判断只写这一份；IO 由下面同步、异步两个驱动去做（step 交出要做的 IO，拿回结果：stat 是 mtimeMs，rename 是 null，出错是 Error）。
   */
  type RotateIo = { op: "stat" } | { op: "rename"; to: string };
  function* rotateSteps(day: string): Generator<RotateIo, boolean, number | Error | null> {
    if (!daily) return false;
    if (fileDay === undefined) {
      const m = yield { op: "stat" };
      fileDay = typeof m === "number" ? utcDay(m) : null;
    }
    if (fileDay === null || fileDay === day) {
      fileDay = day;
      return false;
    }
    const err = yield { op: "rename", to: rotatedName(file, fileDay, existsSync) };
    if (err === null || (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT")) fileDay = day;
    return err === null;
  }
  const asResult = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

  const rotateAsync = async (day: string): Promise<void> => {
    const g = rotateSteps(day);
    let r = g.next(null);
    while (!r.done) {
      let res: number | Error | null;
      try {
        res = r.value.op === "stat" ? (await stat(file)).mtimeMs : (await rename(file, r.value.to), null);
      } catch (e) {
        res = asResult(e);
      }
      r = g.next(res);
    }
    if (r.value) prune();
  };

  /** 退出、崩溃时用：同一份判断，同步 IO；不清旧文件（来不及，下次启动再清）。 */
  const rotateSync = (day: string): void => {
    const g = rotateSteps(day);
    let r = g.next(null);
    while (!r.done) {
      let res: number | Error | null;
      try {
        res = r.value.op === "stat" ? statSync(file).mtimeMs : (renameSync(file, r.value.to), null);
      } catch (e) {
        res = asResult(e);
      }
      r = g.next(res);
    }
  };

  const writeOnce = async (): Promise<void> => {
    while (buf.length > 0) {
      const batch = take();
      inflight = batch;
      try {
        if (!dirReady) {
          await mkdir(dirname(file), { recursive: true });
          dirReady = true;
        }
        for (const part of byDay(batch)) {
          // flushSync 已经同步写过这一批：不再写第二遍（mkdir、改名还没完的时候会走到这里）。
          if (inflight !== batch) break;
          await rotateAsync(part.day);
          if (inflight !== batch) break;
          await appendFile(file, part.text);
        }
        if (daily && !pruned) {
          pruned = true;
          prune();
        }
      } catch {
        // 日志本身不能让主进程出错。
        dirReady = false;
      } finally {
        if (inflight === batch) inflight = null;
      }
    }
  };

  const flush = (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = null;
    // 已经有一个在写：等它写完再看还有没有（writeOnce 会把它跑完之后加进来的也写掉）。
    writing ??= writeOnce().finally(() => {
      writing = null;
    });
    const current = writing;
    return current.then(() => (buf.length > 0 ? flush() : undefined));
  };

  const log = ((msg: string, err?: unknown) => {
    const at = now();
    const line = `${at.toISOString()} ${msg}${err === undefined ? "" : ` ${describe(err)}`}`;
    try {
      tee?.(line);
    } catch {
      // 控制台出错不影响写文件。
    }
    buf.push({ day: daily ? utcDay(at.getTime()) : "", text: `${line}\n` });
    size += line.length + 1;
    if (size >= maxBuffer) void flush();
    else if (!timer && !writing) {
      timer = setTimeout(() => void flush(), flushMs);
      timer.unref?.();
    }
  }) as FileLogger;

  log.flush = flush;
  // 退出、崩溃时用。还在异步写的那一批也同步写一遍、写在前面：异步那次可能来不及写完进程就退了。
  // 它要是已经写进了文件，这一批会重复一次；退出时宁可重复，不能丢。
  log.flushSync = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const pending = inflight ?? [];
    inflight = null;
    const lines = [...pending, ...take()];
    if (lines.length === 0) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      for (const part of byDay(lines)) {
        rotateSync(part.day);
        appendFileSync(file, part.text);
      }
    } catch {
      // 同上：绝不抛出。
    }
  };
  return log;
}
