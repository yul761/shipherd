/// <reference types="electron-vite/node" />
// 只在应用里引用（index.ts）：vitest 不认识 ?nodeWorker。
import createWorker from "./workpool-worker?nodeWorker";
import type { PoolWorkerLike } from "./pool";
import type { PoolWorkerData } from "./serve";

let n = 0;
export const spawnPoolWorker = (data: PoolWorkerData): PoolWorkerLike => createWorker({ workerData: data, name: `shipherd-pool-${++n}` }) as unknown as PoolWorkerLike;
