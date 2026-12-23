import { describe, expect, it } from "vitest";
import { IPC } from "../../shared/ipc";
import type { StateScope } from "../../shared/state-scope";
import { openDatabase, type Db } from "../db/database";
import { MetricsRepo } from "../db/metrics-repo";
import { TableWatch } from "../db/table-watch";
import { PageReads } from "../diag/page-reads";
import { tableChangePusher, TABLE_PUSH_MS } from "../diag/table-push";
import { Metrics } from "../metrics/events";
import { recordInvoke } from "../metrics/interventions";
import { ipcHandler } from "./handle";
import { isReadChannel } from "./read-channels";

/** 主进程那一套：写库按表推送（tableChangePusher）、读通道记表（PageReads）、成功的 invoke 记手动触发（recordInvoke）。 */
function rig() {
  let clock = 0;
  const timers: (() => void)[] = [];
  const pushes: StateScope[] = [];
  let onTables: ConstructorParameters<typeof TableWatch>[0] = () => {};
  const watch = new TableWatch((t, info) => onTables(t, info));
  const db: Db = openDatabase(":memory:", { watch });
  const pageReads = new PageReads(watch);
  onTables = tableChangePusher({
    cache: { invalidateTables: () => [] },
    pages: pageReads,
    push: (s) => pushes.push(s),
    timers: { now: () => clock, setTimeout: (fn) => timers.push(fn) },
  });
  const recordEvent = new Metrics({ repo: new MetricsRepo(db), now: () => clock }).recordEvent;
  const deps = { pageReads, onInvoked: (c: string, a: readonly unknown[], r: unknown) => void recordInvoke(recordEvent, c, a, r) };
  const triggers = () => (db.prepare("SELECT count(*) AS n FROM metrics_events WHERE kind = 'manual_trigger'").get() as { n: number }).n;
  /** 写入在微任务里交给 onTables；再走过一个节流窗口，把攒着的推送放出去。 */
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
    clock += TABLE_PUSH_MS;
    for (const fn of timers.splice(0)) fn();
  };
  return { db, deps, pushes, triggers, settle };
}

describe("ipcHandler: a page refetching on push cannot write its way into another push (BTL-298 follow-up 7 review)", () => {
  // 效果页（intake:effect）读 metrics_events，于是 metrics_events 记进 PageReads；之后写它就推 data。
  // 当时的复盘详情页（lessons:run，和 workflow:ticket 一样按通道名认不出是读）跟着 data 重取；它原来算手动触发，每次重取都往 metrics_events 插一行 →
  // 推 data → 详情页重取 → 再插一行，每秒一圈，一直转。
  it("refetching a ticket's workflow on every data push neither records a trigger nor pushes again", async () => {
    const r = rig();
    const effect = ipcHandler(IPC.intakeEffect, () => r.db.prepare("SELECT count(*) AS n FROM metrics_events").get(), r.deps);
    const detail = ipcHandler(IPC.workflowTicket, () => null, r.deps);
    expect(isReadChannel(IPC.intakeEffect) && isReadChannel(IPC.workflowTicket)).toBe(true);

    await effect(30);
    await r.settle();
    // 详情页：先取一次，之后每来一次 data 推送就重取一次（useStateRefetch）。
    await detail(1);
    for (let round = 0; round < 5; round++) {
      const before = r.pushes.length;
      await r.settle();
      if (r.pushes.length === before) break;
      await detail(1);
    }
    expect(r.pushes).toEqual([]);
    expect(r.triggers()).toBe(0);
  });

  it("a write channel that is a manual trigger still records it, and that write still pushes data to the effect page", async () => {
    const r = rig();
    const effect = ipcHandler(IPC.intakeEffect, () => r.db.prepare("SELECT count(*) AS n FROM metrics_events").get(), r.deps);
    await effect(30);
    await r.settle();
    const resend = ipcHandler(IPC.ciResend, () => ({ ok: true }), r.deps);
    expect(isReadChannel(IPC.ciResend)).toBe(false);
    await resend("s-1");
    await r.settle();
    expect(r.triggers()).toBe(1);
    expect(r.pushes).toEqual(["data"]);
  });
});

describe("ipcHandler wrapper", () => {
  const spy = () => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        onWrite: () => calls.push("onWrite"),
        pageReads: { run: <T,>(c: string, fn: () => T): T => (calls.push(`track ${c}`), fn()) },
        diag: { invoke: (c: string) => void calls.push(`diag ${c}`) },
        onInvoked: (c: string) => void calls.push(`invoked ${c}`),
      },
    };
  };

  it("a read channel tracks its reads, does not invalidate, and is never handed to onInvoked", async () => {
    const s = spy();
    expect(await ipcHandler(IPC.workflowTicket, (id: number) => id * 2, s.deps)(4)).toEqual({ ok: true, value: 8 });
    expect(s.calls).toEqual([`track ${IPC.workflowTicket}`, `diag ${IPC.workflowTicket}`]);
  });

  it("a write channel invalidates before and after, is not tracked, and is handed to onInvoked on success only", async () => {
    const s = spy();
    expect(await ipcHandler(IPC.ciResend, () => "ok", s.deps)()).toEqual({ ok: true, value: "ok" });
    expect(s.calls).toEqual(["onWrite", `diag ${IPC.ciResend}`, `invoked ${IPC.ciResend}`, "onWrite"]);
    const f = spy();
    const r = await ipcHandler(IPC.ciResend, () => {
      throw new Error("no");
    }, f.deps)();
    expect(r.ok).toBe(false);
    expect(f.calls).toEqual(["onWrite", `diag ${IPC.ciResend}`, "onWrite"]);
  });
});
