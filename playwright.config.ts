import { defineConfig } from "@playwright/test";

/**
 * E2E（设计文档 11 节）：Playwright for Electron，测试之间不共享任何目录。
 * fullyParallel（BTL-281）：每个测试各开自己的沙盒和 Electron，文件里的测试也能分到不同 worker、不同 shard。
 * 本地默认一个 worker（多开几个 Electron 时机器忙，计时类断言容易抖）；CI 用 --shard 和 --workers 分开跑，见 ci.yml。
 * 带 @smoke 标签的是 Windows 上每个 PR 都跑的那一小组（ci.yml 里 --grep @smoke）。
 */
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.spec.ts",
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: true,
  workers: 1,
  // 整个运行期间盯着桌面：测试的 Electron 上了屏幕、进了 Dock、成了前台就失败（BTL-321）。
  globalSetup: "./e2e/desktop/guard.ts",
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  outputDir: "test-results/e2e",
  use: { trace: "retain-on-failure" },
});
