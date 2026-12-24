import { describe, expect, it } from "vitest";
import type { Handoff } from "../../shared/handoff";
import type { MemoryItem } from "../../shared/memory";
import type { HandoffRecord, HandoffTrigger } from "../../shared/types";
import { NOTE_BODY_LIMIT } from "../../shared/memory";
import { SHIPHERD_NOTE_LIMIT, decisionNote, desiredNotes, planReconcile } from "./notes";

const payload = (over: Partial<Handoff> = {}): Handoff => ({
  ticket: "PROJ-1", status: "active", done_today: [], next_steps: [], blockers: [], prs: [], jira: null,
  decisions: [], learnings: [], open_questions: [], ...over,
});
let nextId = 1;
const handoff = (createdAt: number, p: Handoff | null, trigger: HandoffTrigger = "nightly"): HandoffRecord => ({
  id: nextId++, ticketKey: "PROJ-1", sessionId: null, trigger, createdAt, payload: p, degraded: p === null, rawText: null, sourceRef: null,
});
const item = (text: string, factKey = `k:${text}`): MemoryItem => ({ factKey, factId: null, text, createdAt: null, group: "Notes" });

describe("decision notes", () => {
  it("cleans the key and collapses the statement to one line", () => {
    expect(decisionNote("db]#1", "用\nMySQL")).toEqual({ kind: "decision", id: "db-1", body: "用 MySQL" });
  });

  it("truncates a long statement to the body limit without splitting a surrogate pair", () => {
    expect(decisionNote("a", "长".repeat(900)).body.length).toBe(NOTE_BODY_LIMIT);
    const emoji = decisionNote("b", "😀".repeat(900)).body;
    expect(emoji.length).toBeLessThanOrEqual(NOTE_BODY_LIMIT);
    expect(emoji.endsWith("😀")).toBe(true);
  });
});

describe("desiredNotes", () => {
  it("keeps the latest statement per decision key from full handoffs only", () => {
    const hs = [
      handoff(10, payload({ decisions: [{ key: "db", statement: "用 PostgreSQL" }, { key: "cache", statement: "不用缓存" }] })),
      handoff(20, payload({ decisions: [{ key: "db", statement: "用 MySQL" }] })),
      handoff(30, payload({ decisions: [{ key: "db", statement: "刷新里编的" }] }), "refresh"),
      handoff(40, null),
    ];
    expect(desiredNotes(hs)).toEqual([
      { kind: "decision", id: "db", body: "用 MySQL" },
      { kind: "decision", id: "cache", body: "不用缓存" },
    ]);
  });

  it("orders handoffs by time no matter how they are passed in", () => {
    const a = handoff(10, payload({ decisions: [{ key: "db", statement: "旧" }] }));
    const b = handoff(20, payload({ decisions: [{ key: "db", statement: "新" }] }));
    expect(desiredNotes([b, a])).toEqual([{ kind: "decision", id: "db", body: "新" }]);
  });

  it("skips decisions with empty bodies", () => {
    const hs = [handoff(10, payload({ decisions: [{ key: "x", statement: "  " }, { key: "y", statement: "有内容" }] }))];
    expect(desiredNotes(hs).map((n) => `${n.kind}:${n.id}`)).toEqual(["decision:y"]);
  });

  it("puts recently changed decisions first and caps the total", () => {
    const hs = [
      handoff(10, payload({ decisions: [{ key: "old", statement: "早就定了" }, { key: "changed", statement: "第一版" }] })),
      handoff(20, payload({ decisions: [{ key: "old", statement: "早就定了" }, { key: "changed", statement: "第二版" }] })),
    ];
    expect(desiredNotes(hs).map((n) => n.id)).toEqual(["changed", "old"]);
    const many = Array.from({ length: 40 }, (_, i) => handoff(i, payload({ decisions: [{ key: `d_${i}`, statement: `决定 ${i}` }] })));
    const kept = desiredNotes(many);
    expect(kept).toHaveLength(SHIPHERD_NOTE_LIMIT);
    expect(kept[0].id).toBe("d_39");
  });
});

describe("planReconcile", () => {
  it("keeps unchanged notes, replaces changed ones and forgets the ones no longer wanted", () => {
    const current = [
      item("[decision:db] 用 PostgreSQL", "k1"),
      item("[decision:f_1] 改配置", "k2"),
      item("[followup:f_2] 旧版本写的跟进（配置，合并后）", "k3"),
      item("用户喜欢 tabs", "k4"),
      item("[learning:PROJ-1] 经验", "k5"),
    ];
    const desired = [
      { kind: "decision" as const, id: "db", body: "用 MySQL" },
      { kind: "decision" as const, id: "f_1", body: "改配置" },
      { kind: "decision" as const, id: "f_9", body: "新的" },
    ];
    expect(planReconcile(current, desired)).toEqual({
      forget: ["k1", "k3"],
      write: [desired[0], desired[2]],
    });
  });

  it("treats a variant with the same body as already written, and drops duplicates of one key", () => {
    const current = [item("[decision:f_1#2] 改配置", "a"), item("[decision:f_1] 改配置", "b"), item("[decision:f_1#3] 旧的", "c")];
    expect(planReconcile(current, [{ kind: "decision", id: "f_1", body: "改  配置".replace("  ", "") }])).toEqual({ forget: ["b", "c"], write: [] });
  });

  it("ignores repeated desired keys and compares bodies loosely", () => {
    const desired = [
      { kind: "decision" as const, id: "db", body: "Use PostgreSQL" },
      { kind: "decision" as const, id: "db", body: "something else" },
    ];
    expect(planReconcile([item("[decision:db] use  postgresql", "k")], desired)).toEqual({ forget: [], write: [] });
  });
});
