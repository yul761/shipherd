// 读进程表的 worker 线程入口（BTL-299，electron-vite 的 ?nodeWorker 打包）：koffi 在这个线程里加载，同步的系统调用不再挡主线程。
import { parentPort } from "node:worker_threads";
import { serveProcTable } from "./native-worker";
import { winNative } from "./win-native";

if (parentPort) serveProcTable(parentPort, winNative);
