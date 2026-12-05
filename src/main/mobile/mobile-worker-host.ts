/// <reference types="electron-vite/node" />
// 只在应用里引用（index.ts）：vitest 不认识 ?nodeWorker。只有用户打开手机桥时 mobile-host 才调用它起线程（BTL-302）。
import createWorker from "./mobile-worker?nodeWorker";
import { WORKER_RESOURCE_LIMITS, type BridgeWorkerLike } from "./worker-messages";

export const spawnMobileWorker = (): BridgeWorkerLike =>
  createWorker({ name: "shipherd-mobile-bridge", resourceLimits: { ...WORKER_RESOURCE_LIMITS } }) as unknown as BridgeWorkerLike;
