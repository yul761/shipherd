import { describe, expect, it, vi } from "vitest";
import { TASK_LIMIT } from "../../shared/control";
import type { ConvPage, DevSendResult } from "../../shared/conversation";
import { convHandlers } from "./conv-handlers";

function setup() {
  const page: ConvPage = { messages: [], refreshMarks: [], hasMore: false };
  const conv = { list: vi.fn(() => page), search: vi.fn(() => []) };
  const devSend = { send: vi.fn<(anyId: string, text: string) => Promise<DevSendResult>>(async () => ({ ok: false, reason: "not_found" })) };
  return { conv, devSend, page, h: convHandlers({ conv, devSend }) };
}

describe("conv IPC handlers", () => {
  it("passes the id through as given (the store turns it into the root)", () => {
    const { h, conv, page } = setup();
    expect(h.list("b", { limit: 10 })).toBe(page);
    expect(conv.list).toHaveBeenCalledWith("b", { limit: 10 });
    expect(h.search(null, "lint")).toEqual([]);
    expect(h.search("c", "lint")).toEqual([]);
    expect(conv.search.mock.calls).toEqual([[null, "lint"], ["c", "lint"]]);
  });

  it("refuses bad arguments without touching the store", () => {
    const { h, conv } = setup();
    expect(() => h.list("../x", { limit: 10 })).toThrow();
    expect(() => h.list("b", { limit: 0 })).toThrow();
    expect(() => h.search("b", 42)).toThrow();
    expect(() => h.search(undefined, "x")).toThrow();
    expect(conv.list).not.toHaveBeenCalled();
    expect(conv.search).not.toHaveBeenCalled();
  });

  it("conv:send goes to the dev sender as typed, after checking the arguments", async () => {
    const { h, devSend } = setup();
    expect(await h.send("head-2", "先别合，等 CI")).toEqual({ ok: false, reason: "not_found" });
    expect(devSend.send).toHaveBeenCalledWith("head-2", "先别合，等 CI");
    await expect(h.send("head-2", "  ")).rejects.toThrow();
    await expect(h.send("head-2", "x".repeat(TASK_LIMIT + 1))).rejects.toThrow();
    await expect(h.send(null, "hi")).rejects.toThrow();
    expect(devSend.send).toHaveBeenCalledTimes(1);
  });
});
