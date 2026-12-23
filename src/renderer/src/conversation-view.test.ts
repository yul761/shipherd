import { describe, expect, it } from "vitest";
import type { ConvMessage, DevSendBlock } from "../../shared/conversation";
import type { InboxItemView } from "../../shared/types";
import { TASK_LIMIT } from "../../shared/control";
import { buildTimeline, draftCheck, keepSelection, latestOnly, mergeConvPage, mergeReportPage, queuedText, sendBlockText, turnBlocks, type TimelineInput } from "./conversation-view";
import { STRINGS } from "./strings";

const T = STRINGS.zh;

const msg = (id: number, at: number, over: Partial<ConvMessage> = {}): ConvMessage => ({
  id, rootSessionId: "r", sessionId: "s1", role: "assistant", text: `m${id}`, at, qa: true, turnId: id, ...over,
});
const report = (id: number, createdAt: number, reportKind: InboxItemView["reportKind"] = "done"): InboxItemView => ({
  id, kind: "report", sessionId: "s1", role: "ticket", ticketKey: null, featureId: null, repo: null,
  text: `r${id}`, options: [], context: null, reportKind, answer: null, createdAt, open: true, target: {} as never,
});
const input = (over: Partial<TimelineInput> = {}): TimelineInput => ({
  messages: [], refreshMarks: [], convHasMore: false, reports: [], reportsHasMore: false, ...over,
});
const kinds = (items: { kind: string; key: string }[]) => items.map((i) => `${i.kind}`);

describe("buildTimeline", () => {
  it("orders messages and the refresh separator", () => {
    const out = buildTimeline(input({ messages: [msg(1, 10), msg(2, 20), msg(3, 40)], refreshMarks: [{ at: 30, sessionId: "s2" }] }));
    expect(kinds(out)).toEqual(["msg", "msg", "sep", "msg"]);
    expect(out[2]).toMatchObject({ kind: "sep", at: 30, sessionId: "s2" });
  });

  it("at the same time: messages, then reports, then separators; keys are unique", () => {
    const out = buildTimeline(input({ messages: [msg(1, 10)], reports: [report(5, 10)], refreshMarks: [{ at: 10, sessionId: "s2" }] }));
    expect(kinds(out)).toEqual(["msg", "report", "sep"]);
    expect(new Set(out.map((i) => i.key)).size).toBe(out.length);
  });

  it("brief case: only conversation has earlier pages; the cut is the earliest loaded message", () => {
    const out = buildTimeline(input({
      messages: [msg(1, 100), msg(2, 200)], convHasMore: true, reports: [report(1, 50), report(2, 150)], reportsHasMore: false,
      refreshMarks: [{ at: 70, sessionId: "s0" }],
    }));
    expect(out.map((i) => i.key)).toEqual(["m1", "r2", "m2"]);
  });

  it("with both sides having more, the cut is the later of the two earliest times", () => {
    const out = buildTimeline(input({
      messages: [msg(1, 100), msg(2, 200)], convHasMore: true, reports: [report(1, 50), report(2, 150)], reportsHasMore: true,
    }));
    expect(out.map((i) => i.key)).toEqual(["m1", "r2", "m2"]);
  });

  it("only reports have more: the cut is the earliest loaded report", () => {
    const out = buildTimeline(input({ messages: [msg(1, 10), msg(2, 100)], reports: [report(1, 50)], reportsHasMore: true }));
    expect(out.map((i) => i.key)).toEqual(["r1", "m2"]);
  });

  it("both complete: everything shows", () => {
    expect(buildTimeline(input({ messages: [msg(1, 100)], reports: [report(1, 50)] }))).toHaveLength(2);
  });

  it("interleaves done and blocked reports by createdAt", () => {
    const out = buildTimeline(input({ messages: [msg(1, 10), msg(2, 40)], reports: [report(1, 20, "done"), report(2, 30, "blocked")] }));
    expect(out.map((i) => i.key)).toEqual(["m1", "r1", "r2", "m2"]);
  });

});

describe("sendBlockText / queuedText", () => {
  it("covers every DevSendBlock", () => {
    const all: DevSendBlock[] = ["not_found", "failed"];
    for (const t of [STRINGS.zh, STRINGS.en]) for (const r of all) expect(sendBlockText(r, t), r).not.toBe("");
  });

  it("queuedText: idle needs no note; busy and closed say when it arrives (BTL-248)", () => {
    expect(queuedText("idle", T)).toBeNull();
    for (const t of [STRINGS.zh, STRINGS.en]) for (const st of ["busy", "closed"] as const) expect(queuedText(st, t)).toBeTruthy();
    expect(queuedText("busy", T)).toContain("调用工具");
  });
});

describe("turnBlocks", () => {
  const items = (list: Parameters<typeof buildTimeline>[0]) => buildTimeline(list);
  const ids = (b: ReturnType<typeof turnBlocks>) => b.map((x) => (x.kind === "turn" ? `t[${x.msgs.map((m) => m.id).join(",")}]` : x.item.key));
  it("merges consecutive same-turn assistant messages", () => {
    const b = turnBlocks(items(input({ messages: [msg(1, 1, { turnId: 5 }), msg(2, 2, { turnId: 5 }), msg(3, 3, { turnId: 6 })] })));
    expect(ids(b)).toEqual(["t[1,2]", "t[3]"]);
  });
  it("reports, separators and user messages break a run", () => {
    const b = turnBlocks(items(input({
      messages: [msg(1, 1, { turnId: 5 }), msg(2, 3, { turnId: 5 }), msg(3, 5, { turnId: 5 }), msg(4, 6, { turnId: 5, role: "user" }), msg(5, 7, { turnId: 5 })],
      reports: [report(1, 2)], refreshMarks: [{ at: 4, sessionId: "s2" }],
    })));
    expect(ids(b)).toEqual(["t[1]", "r1", "t[2]", expect.stringMatching(/^s/), "t[3]", "m4", "t[5]"]);
  });
});

describe("mergeConvPage", () => {
  const page = (ids: number[], hasMore: boolean, marks: { at: number; sessionId: string }[] = []) =>
    ({ messages: ids.map((id) => msg(id, id * 10)), refreshMarks: marks, hasMore });
  it("the first page sets hasMore", () => {
    expect(mergeConvPage(null, page([1, 2], true), false)).toMatchObject({ hasMore: true });
  });
  it("an older page goes in front and decides hasMore; duplicates by id are dropped", () => {
    const cur = mergeConvPage(null, page([3, 4], true, [{ at: 35, sessionId: "s2" }]), false);
    const out = mergeConvPage(cur, page([1, 2, 3], false, [{ at: 15, sessionId: "s1" }, { at: 35, sessionId: "s2" }]), true);
    expect(out.messages.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(out.refreshMarks).toEqual([{ at: 15, sessionId: "s1" }, { at: 35, sessionId: "s2" }]);
    expect(out.hasMore).toBe(false);
  });
  it("re-reading the latest page keeps what is loaded, adds new ones, keeps hasMore, takes the newer copy of a message", () => {
    const cur = mergeConvPage(mergeConvPage(null, page([3, 4], true), false), page([1, 2], false), true);
    const latest = page([4, 5], true);
    latest.messages[0] = { ...latest.messages[0], text: "changed" };
    const out = mergeConvPage(cur, latest, false);
    expect(out.messages.map((m) => m.id)).toEqual([1, 2, 3, 4, 5]);
    expect(out.messages[3].text).toBe("changed");
    expect(out.hasMore).toBe(false);
  });
  it("an older page that adds nothing new ends paging (the cursor vanished and the server sent the newest page again)", () => {
    const cur = mergeConvPage(null, page([3, 4], true), false);
    const out = mergeConvPage(cur, page([3, 4], true), true);
    expect(out.messages.map((m) => m.id)).toEqual([3, 4]);
    expect(out.hasMore).toBe(false);
    // 空的一页同样。
    expect(mergeConvPage(cur, page([], true), true).hasMore).toBe(false);
  });
});

describe("mergeReportPage", () => {
  it("orders by time, dedupes by id; older pages decide hasMore", () => {
    const cur = mergeReportPage(null, { reports: [report(3, 30), report(4, 40)], hasMore: true }, false);
    expect(cur.hasMore).toBe(true);
    const out = mergeReportPage(cur, { reports: [report(2, 20), report(3, 30)], hasMore: false }, true);
    expect(out.reports.map((r) => r.id)).toEqual([2, 3, 4]);
    expect(out.hasMore).toBe(false);
    const again = mergeReportPage(out, { reports: [report(4, 40), report(5, 50)], hasMore: true }, false);
    expect(again.reports.map((r) => r.id)).toEqual([2, 3, 4, 5]);
    expect(again.hasMore).toBe(false);
  });
  it("an older page that adds nothing new ends paging", () => {
    const cur = mergeReportPage(null, { reports: [report(3, 30), report(4, 40)], hasMore: true }, false);
    expect(mergeReportPage(cur, { reports: [report(4, 40), report(3, 30)], hasMore: true }, true).hasMore).toBe(false);
    expect(mergeReportPage(cur, { reports: [], hasMore: true }, true).hasMore).toBe(false);
  });
});

describe("draftCheck", () => {
  it("blank text cannot be sent", () => {
    expect(draftCheck(" \n ").blank).toBe(true);
    expect(draftCheck("hi")).toEqual({ blank: false, over: false, max: TASK_LIMIT });
  });
  it("at most TASK_LIMIT characters, as IPC checks it", () => {
    expect(draftCheck("x".repeat(TASK_LIMIT)).over).toBe(false);
    expect(draftCheck("x".repeat(TASK_LIMIT + 1)).over).toBe(true);
  });
});

describe("keepSelection", () => {
  const sessions = [{ id: "r1" }, { id: "r2" }];
  it("keeps the current session while it is still listed, even if the default moved", () => {
    expect(keepSelection("r2", sessions, "r1")).toBe("r2");
  });
  it("falls back to the default when the current one is gone", () => {
    expect(keepSelection("gone", sessions, "r1")).toBe("r1");
  });
  it("an empty list does not move the selection", () => {
    expect(keepSelection("r2", [], "r1")).toBe("r2");
  });
});

describe("latestOnly", () => {
  it("only the newest started request counts", () => {
    const next = latestOnly();
    const a = next();
    const b = next();
    expect(a()).toBe(false);
    expect(b()).toBe(true);
    next();
    expect(b()).toBe(false);
  });
});
