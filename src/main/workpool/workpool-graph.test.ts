import { describe, expect, it, vi } from "vitest";

// 线程池整个模块要能搬进核心进程（BTL-310）、在 worker 线程里跑：不能 import electron（设计风险 9）。
vi.mock("electron", () => {
  throw new Error("the worker pool must not import electron");
});

describe("worker pool import graph (BTL-301)", () => {
  it("loads the pool, the client, the queries, the server and the worker entry without electron", async () => {
    for (const load of [
      () => import("./pool"),
      () => import("./client"),
      () => import("./queries"),
      () => import("./serve"),
      () => import("./write-seq"),
      () => import("./memory-gate"),
      () => import("./workpool-worker"),
    ]) await expect(load()).resolves.toBeTruthy();
  });
});
