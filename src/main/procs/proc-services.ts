import { execFile } from "node:child_process";
import type { MemorySamplesRepo } from "../db/memory-samples-repo";
import type { SessionsRepo } from "../db/sessions-repo";
import type { SettingsRepo } from "../db/settings-repo";
import { memoryMonitorOn, orphanCleanupOn } from "../settings/settings-values";
import { setCmdlineScope, winNativeReady } from "./win-native";
import { MemoryMonitor, sampleIntervalMs, type AppMetric, type MonitorSample } from "./memory-monitor";
import { OrphanSweeper, platformKill } from "./orphans";
import { procTableReader, sharedProcTable, type RunCommand, type TimedProcTable } from "./proc-table";
import { readSystemMemory } from "./system-memory";

/**
 * WS-M 的进程相关服务装在一起（A 监控、F 孤儿），bootstrap 只调这里。
 * 全部跟着一个 60 秒的采样走。
 */
export interface ProcServicesDeps {
  settings: SettingsRepo;
  sessions: Pick<SessionsRepo, "head" | "setMemoryMany">;
  samples: MemorySamplesRepo;
  pty: { openIds(): string[]; pid(termId: string): number | null };
  appMetrics: () => AppMetric[];
  ownedFile: string;
  /** 每次采样（内存紧张时休眠，WS-M C）。 */
  onSample?: (s: MonitorSample) => void;
  /** 别的功能也要采样（内存紧张时休眠要系统的空闲内存）。 */
  sampleNeeded?: () => boolean;
  platform?: NodeJS.Platform;
  /** 跑 ps / PowerShell（测试换掉它）。 */
  run?: RunCommand;
  now?: () => number;
  log: (msg: string, err?: unknown) => void;
  /** 「现在」页的内存读数变了：发 stateChanged。 */
  changed: () => void;
}

export interface ProcServices {
  monitor: MemoryMonitor;
  orphans: OrphanSweeper;
  /** 最多 5 秒旧的整张进程表，和内存采样共用（BTL-275）：活动探测从这里读子孙进程的 CPU。要杀进程的地方别用它。 */
  table(opts?: { fresh?: boolean }): Promise<TimedProcTable | null>;
  /** 渲染进程报的终端可见性。 */
  terminalVisible(termId: string, visible: boolean): void;
  /** 终端开了：过一会儿补采一次内存（「现在」页的 session 数马上对上）。 */
  terminalOpened(termId: string): void;
  /** 终端结束：清它留下的孤儿，过一会儿补采一次内存。 */
  terminalExited(termId: string): void;
  /** 渲染进程里看得见这个终端（不管主窗口在不在屏幕上：休眠只看它）。 */
  isVisible(termId: string): boolean;
  start(): void;
  /** 退出前：停采样。 */
  stop(): Promise<void>;
}

/** 共用进程表能旧多久。 */
export const SHARED_TABLE_MS = 5_000;

export function createProcServices(d: ProcServicesDeps): ProcServices {
  const platform = d.platform ?? process.platform;
  const visible = new Set<string>();
  // 采样和孤儿清理共用一个：失败原因只记一次。
  const readTable = procTableReader(platform, (m) => d.log(m), d.run);
  // 内存采样和活动探测共用一张最多 5 秒旧的表（BTL-275）；孤儿清理每次现读（要按它杀进程）。
  const table = sharedProcTable(readTable, { ttlMs: SHARED_TABLE_MS, now: d.now ?? Date.now });
  const monitor = new MemoryMonitor({
    terms: () =>
      d.pty.openIds().flatMap((termId) => {
        const pid = d.pty.pid(termId);
        const head = d.sessions.head(termId);
        return pid !== null && head ? [{ termId, head: head.id, pid }] : [];
      }),
    appMetrics: d.appMetrics,
    mainPid: process.pid,
    readTable: (fresh) => table({ fresh }).then((t) => t?.table ?? null),
    readSystem: () => readSystemMemory(platform),
    enabled: () => memoryMonitorOn(d.settings) || orphanCleanupOn(d.settings) || !!d.sampleNeeded?.(),
    recordOn: () => memoryMonitorOn(d.settings),
    sessions: d.sessions,
    samples: d.samples,
    now: Date.now,
    log: d.log,
    changed: d.changed,
  });
  const orphans = new OrphanSweeper({
    enabled: () => orphanCleanupOn(d.settings),
    readTable,
    liveRoots: () => d.pty.openIds().flatMap((t) => d.pty.pid(t) ?? []),
    kill: platformKill(platform, (cmd, args) => void execFile(cmd, args, { windowsHide: true }, () => undefined)),
    file: d.ownedFile,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (m) => d.log(m),
  });
  // Windows 原生读法只给 Shipherd 底下的进程读命令行（BTL-293）；孤儿清理记着的进程和开着的终端也要（被收养走的靠命令行认回来）。
  setCmdlineScope(() => [...orphans.watchedPids(), ...d.pty.openIds().flatMap((t) => d.pty.pid(t) ?? [])]);
  monitor.onSample((s) => orphans.onSample(s), "orphans");
  if (d.onSample) monitor.onSample(d.onSample, "hibernator");

  return {
    monitor,
    orphans,
    table,
    terminalVisible: (termId, v) => {
      if (v) visible.add(termId);
      else visible.delete(termId);
    },
    isVisible: (termId) => visible.has(termId),
    terminalOpened: () => monitor.soon(),
    terminalExited: (termId) => {
      visible.delete(termId);
      void orphans.termExited(termId).catch((e: unknown) => d.log("orphan cleanup failed", e));
      monitor.soon();
    },
    start: () => {
      void orphans.sweepAtStartup().catch((e: unknown) => d.log("orphan startup sweep failed", e));
      // Windows 上原生读法加载不了（退回 PowerShell）时采得慢一些（BTL-284）。
      monitor.start(sampleIntervalMs(platform, winNativeReady));
      // 启动后很快采第一次（「现在」页不用等一分钟才有数）。
      setTimeout(() => void monitor.tick(), 5_000).unref?.();
    },
    stop: async () => {
      monitor.stop();
      setCmdlineScope(null);
    },
  };
}
