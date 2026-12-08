/// <reference types="electron-vite/node" />
// 终端宿主入口打包后的路径（electron-vite 的 ?modulePath：单独打成一个文件，给 utilityProcess.fork 用）。单独放一个文件：测试不 import 它。
import termHostEntry from "./term-host-entry?modulePath";

export const TERM_HOST_ENTRY: string = termHostEntry;
