import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTROL_ID_RE, parseControlRequest, type ControlRequest, type ControlResult } from "../../shared/control";
import { renameWithRetry } from "../util/fs-retry";
import { M } from "../strings";
import { perfTick } from "../diag/perf-stats";

export interface ControlInboxOptions<Req = ControlRequest, Res = ControlResult> {
  requestsDir: string;
  resultsDir: string;
  /** 把文件内容解析成请求，不合规返回 null。默认按总控请求解析。 */
  parse?: (raw: unknown) => Req | null;
  /** 解析失败（或 handle 抛错）时写给对方的结果。默认是总控的“请求格式不对”。 */
  badResult?: () => Res;
  /**
   * meta.ageMs：请求文件写下到现在过了多久（含排队等前面请求的时间）。合并闸门用它扣掉 hook 已经等掉的时间。
   * meta.release()：剩下的只是等（比如 send_message 等这一次送的结果，BTL-269），先放后面的请求走；结果照样写回。
   */
  handle: (req: Req, meta: ControlInboxMeta) => Promise<Res>;
  intervalMs?: number;
  /** 没人取走的结果文件（总控等超时了）、写了一半的临时文件保留多久。 */
  staleMs?: number;
  /** 请求文件超过这个年纪就不再执行（比如 Shipherd 没开着时留下的）：总控早就等超时了。 */
  maxRequestAgeMs?: number;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

export interface ControlInboxMeta {
  ageMs: number;
  release: () => void;
}

/** 请求收件箱（总控、合并闸门共用）：fs.watch 加定时轮询，一次处理一个，结果写成同名文件（临时文件 + rename）。 */
export class ControlInbox<Req = ControlRequest, Res = ControlResult> {
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<number> | null = null;
  private again = false;
  /** release() 以后还在跑的请求（写完结果就移走）。 */
  private readonly detached = new Set<Promise<void>>();

  constructor(private readonly o: ControlInboxOptions<Req, Res>) {}

  start(): void {
    void this.sweepStale();
    try {
      this.watcher = watch(this.o.requestsDir, () => void this.drain());
      this.watcher.on("error", (e) => this.o.log?.("control inbox: watch failed; polling only", e));
    } catch (e) {
      this.o.log?.("control inbox: watch failed; polling only", e);
    }
    let ticks = 0;
    this.timer = setInterval(() => {
      void perfTick("tick.controlInbox", () => this.drain());
      // 大约每分钟清一次没人取走的结果。
      if (++ticks % 60 === 0) void perfTick("tick.controlInbox.sweep", () => this.sweepStale());
    }, this.o.intervalMs ?? 1000);
    this.timer.unref?.();
    void this.drain();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 测试用：等 release() 以后还在后台跑的请求都写完结果。 */
  async settled(): Promise<void> {
    while (this.detached.size > 0) await Promise.all([...this.detached]);
  }

  /** 永不 reject。并发调用共享同一个进行中的 drain。返回处理的请求数。 */
  drain(): Promise<number> {
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    this.inflight = this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async run(): Promise<number> {
    let handled = 0;
    try {
      do {
        this.again = false;
        await mkdir(this.o.requestsDir, { recursive: true });
        await mkdir(this.o.resultsDir, { recursive: true });
        const names = (await readdir(this.o.requestsDir)).filter((n) => n.endsWith(".json")).sort();
        for (const n of names) handled += await this.process(n);
      } while (this.again);
    } catch (e) {
      this.o.log?.("control inbox: drain failed", e);
    }
    return handled;
  }

  private async process(name: string): Promise<number> {
    const id = name.slice(0, -".json".length);
    const file = join(this.o.requestsDir, name);
    let raw: string;
    let age: number;
    try {
      age = (this.o.now ?? Date.now)() - (await stat(file)).mtimeMs;
      raw = await readFile(file, "utf8");
      // 先删掉再处理：处理到一半退出也不会在下次启动时重复开 session。
      await unlink(file);
    } catch {
      return 0; // 已经被别的 drain 拿走了。
    }
    if (!CONTROL_ID_RE.test(id)) {
      this.o.log?.(`control inbox: dropped ${name} (bad id)`);
      return 0;
    }
    if (age > (this.o.maxRequestAgeMs ?? 90_000)) {
      this.o.log?.(`control inbox: dropped ${name} (${Math.round(age / 1000)} s old; nobody is waiting for it any more)`);
      return 0;
    }
    const bad = (): Res => (this.o.badResult ?? (() => ({ v: 1, ok: false, error: M().badRequest }) as Res))();
    let release!: () => void;
    const released = new Promise<"released">((r) => (release = () => r("released")));
    const work = (async (): Promise<void> => {
      let result: Res;
      try {
        const req = (this.o.parse ?? (parseControlRequest as (raw: unknown) => Req | null))(JSON.parse(raw));
        result = req ? await this.o.handle(req, { ageMs: Math.max(0, age), release }) : bad();
      } catch (e) {
        this.o.log?.(`control inbox: ${name} failed`, e);
        result = this.o.badResult ? this.o.badResult() : ({ v: 1, ok: false, error: e instanceof Error ? e.message : String(e) } as Res);
      }
      const out = join(this.o.resultsDir, name);
      const tmp = join(this.o.resultsDir, `${id}.tmp`);
      try {
        await writeFile(tmp, JSON.stringify(result), { mode: 0o600 });
        await renameWithRetry(tmp, out);
      } catch (e) {
        this.o.log?.(`control inbox: could not write the result for ${name}`, e);
      }
    })();
    if ((await Promise.race([work.then(() => "done" as const), released])) === "released") {
      // 后面的请求不用再等这一条（BTL-269）：它写完结果自己移走。
      this.detached.add(work);
      void work.finally(() => this.detached.delete(work));
    }
    return 1;
  }

  /** 清掉没人取走的旧结果，以及两边留下的临时文件（启动时和之后每分钟）。 */
  private async sweepStale(): Promise<void> {
    const now = (this.o.now ?? Date.now)();
    const old = this.o.staleMs ?? 10 * 60_000;
    const sweep = async (dir: string, match: (n: string) => boolean) => {
      try {
        for (const n of (await readdir(dir)).filter(match)) {
          const f = join(dir, n);
          if (now - (await stat(f)).mtimeMs > old) await unlink(f);
        }
      } catch {
        // 目录还不存在，或者文件刚被拿走。
      }
    };
    await sweep(this.o.resultsDir, () => true);
    await sweep(this.o.requestsDir, (n) => n.endsWith(".tmp"));
  }
}
