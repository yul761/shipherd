// 测试用（BTL-308）：渲染进程的单测在 node 里跑，没有 window，reviewLessonsUi() 默认是 false（预审和复盘停用）。
// 要测开关打开时的样子，用它把 window.shipherd.reviewLessons 设上；afterEach 里 vi.unstubAllGlobals() 收回。
import { vi } from "vitest";

export function stubReviewLessons(on: boolean): void {
  vi.stubGlobal("window", { shipherd: { reviewLessons: on } });
}
