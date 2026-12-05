// 手机桥的 worker 线程入口（BTL-302，electron-vite 的 ?nodeWorker 打包）：连中转、加解密、推送都在这个线程里，主线程只转发消息。
// 只在用户打开手机桥时才起这个线程（mobile-host.ts）；关着时这些代码不加载。
import { parentPort } from "node:worker_threads";
import { serveMobileBridge } from "./bridge-worker";
import type { BridgePortLike } from "./worker-messages";

if (parentPort) serveMobileBridge(parentPort as unknown as BridgePortLike);
