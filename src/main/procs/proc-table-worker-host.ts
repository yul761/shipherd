/// <reference types="electron-vite/node" />
// 只在应用里引用（index.ts）：vitest 不认识 ?nodeWorker。
import createWorker from "./proc-table-worker?nodeWorker";
import type { TableWorkerLike } from "./native-worker";

export const spawnProcTableWorker = (): TableWorkerLike => createWorker({ name: "shipherd-proc-table" });
