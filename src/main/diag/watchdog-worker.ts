// 看门狗 worker 线程的入口（BTL-299，electron-vite 的 ?nodeWorker 打包）。
import { workerData } from "node:worker_threads";
import { runWatchdogLoop, type WatchdogData } from "./watchdog";

runWatchdogLoop(workerData as WatchdogData);
