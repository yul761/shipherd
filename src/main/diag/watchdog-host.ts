/// <reference types="electron-vite/node" />
// 只在应用里引用（index.ts）：vitest 不认识 ?nodeWorker。
import createWorker from "./watchdog-worker?nodeWorker";
import type { WatchdogData, WorkerLike } from "./watchdog";

export const spawnWatchdogWorker = (data: WatchdogData): WorkerLike => createWorker({ workerData: data, name: "shipherd-watchdog" });
