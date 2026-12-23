import { describe, expect, it } from "vitest";
import { IPC } from "../../shared/ipc";
import { ipcHandler } from "./handle";

describe("ipcHandler wrapper", () => {
  const spy = () => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        onWrite: () => calls.push("onWrite"),
        pageReads: { run: <T,>(c: string, fn: () => T): T => (calls.push(`track ${c}`), fn()) },
        diag: { invoke: (c: string) => void calls.push(`diag ${c}`) },
      },
    };
  };

  it("a read channel tracks its reads, and does not invalidate", async () => {
    const s = spy();
    expect(await ipcHandler(IPC.workflowTicket, (id: number) => id * 2, s.deps)(4)).toEqual({ ok: true, value: 8 });
    expect(s.calls).toEqual([`track ${IPC.workflowTicket}`, `diag ${IPC.workflowTicket}`]);
  });

  it("a write channel invalidates before and after, and is not tracked, also when it fails", async () => {
    const s = spy();
    expect(await ipcHandler(IPC.ciResend, () => "ok", s.deps)()).toEqual({ ok: true, value: "ok" });
    expect(s.calls).toEqual(["onWrite", `diag ${IPC.ciResend}`, "onWrite"]);
    const f = spy();
    const r = await ipcHandler(IPC.ciResend, () => {
      throw new Error("no");
    }, f.deps)();
    expect(r.ok).toBe(false);
    expect(f.calls).toEqual(["onWrite", `diag ${IPC.ciResend}`, "onWrite"]);
  });
});
