import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { applyCsp } from "./src/renderer/csp";

/** 把 index.html 里的 %SHIPHERD_CSP% 换成 CSP：开发服务器用放宽的版本，构建用严格的版本。 */
function csp(): Plugin {
  let dev = false;
  return {
    name: "shipherd-csp",
    configResolved(config) {
      dev = config.command === "serve";
    },
    transformIndexHtml: { order: "pre", handler: (html) => applyCsp(html, dev) },
  };
}

export default defineConfig({
  main: {
    // 原生模块不打包进 bundle，运行时从 node_modules 加载。koffi 只在 Windows 上用到（BTL-284）。
    // 两个入口（BTL-310）：index 是 Electron 主进程（窗口、托盘、菜单），core 是主进程 fork 出来的核心进程（utilityProcess）。
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, "src/main/index.ts"), core: resolve(__dirname, "src/main/core/entry.ts") },
        external: ["node-pty", "koffi"],
      },
    },
  },
  preload: {},
  renderer: {
    plugins: [react(), csp()],
  },
});
