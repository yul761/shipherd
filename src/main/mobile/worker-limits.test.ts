// 手机桥 worker 的内存上限（BTL-302 审查 7）：桥吃内存吃到上限只是 worker 自己退出，主线程照常。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { WORKER_RESOURCE_LIMITS } from "./worker-messages";

describe("mobile bridge worker resource limits", () => {
  it("the app spawns the worker with the limits", () => {
    const src = readFileSync(join(__dirname, "mobile-worker-host.ts"), "utf8");
    expect(src).toMatch(/resourceLimits:\s*\{\s*\.\.\.WORKER_RESOURCE_LIMITS\s*\}/);
    expect(WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb).toBeLessThanOrEqual(128);
  });

  it("a worker that keeps allocating hits the cap and exits; the main thread is fine", async () => {
    const w = new Worker("const keep = []; for (;;) keep.push(new Array(1e5).fill({ x: Math.random() }));", {
      eval: true,
      resourceLimits: { ...WORKER_RESOURCE_LIMITS },
    });
    const errors: (Error & { code?: string })[] = [];
    w.on("error", (e) => errors.push(e));
    const code = await new Promise<number>((r) => w.on("exit", r));
    expect(code).not.toBe(0);
    expect(errors.map((e) => e.code)).toContain("ERR_WORKER_OUT_OF_MEMORY");
    expect(process.memoryUsage().heapUsed).toBeLessThan(2 ** 31);
  }, 30_000);
});
