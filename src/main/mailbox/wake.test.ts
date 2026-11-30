import { describe, expect, it } from "vitest";
import { PATROL_AUTO } from "../schedule/patrol-turns";
import { controllerMailSince } from "../sessions/resumer";
import type { SessionMessage } from "../db/session-messages-repo";
import { controllerInstruction, hasSessionMail, headsWithWakingMail, wakesUrgently, type QueuedMail } from "./wake";

// rebase 段复核建议 1：哪些排着的消息叫醒、恢复一个 session。index.ts 里的两处判断抽到这里（接线见 index-mailbox-wiring.test.ts）。
const same = (id: string): string => id;
const fact = (wake: boolean, from: string | null = "s-ctrl", to = "s1"): QueuedMail => ({ kind: "fact", fromSession: from, toSession: to, meta: { wake } });
const notice = (to = "s1"): QueuedMail => ({ kind: "answer", fromSession: null, toSession: to });
const msg = (to = "s1", from: string | null = "s-ctrl"): QueuedMail => ({ kind: "message", fromSession: from, toSession: to });
const convention = (to = "s1"): QueuedMail => ({ kind: "convention", fromSession: "s-ctrl", toSession: to });

describe("hasSessionMail (a closed session is restored in the background)", () => {
  it("a closed session with a queued unimportant fact plus a Shipherd notice (CI etc.) is not restored", () => {
    expect(hasSessionMail([fact(false), notice()], same, "s1")).toBe(false);
  });

  it("an unimportant fact from another session does not restore it (only meta.wake facts do)", () => {
    expect(hasSessionMail([fact(false)], same, "s1")).toBe(false);
    expect(hasSessionMail([{ kind: "fact", fromSession: "s-ctrl", toSession: "s1" }], same, "s1")).toBe(false);
    expect(hasSessionMail([fact(true)], same, "s1")).toBe(true);
  });

  it("a Shipherd notice alone (fromSession null) does not restore it, even a kind that would wake", () => {
    expect(hasSessionMail([notice()], same, "s1")).toBe(false);
    expect(hasSessionMail([msg("s1", null)], same, "s1")).toBe(false);
    expect(hasSessionMail([fact(true, null)], same, "s1")).toBe(false);
  });

  it("a message from another session restores it; a convention does not", () => {
    expect(hasSessionMail([msg()], same, "s1")).toBe(true);
    expect(hasSessionMail([convention()], same, "s1")).toBe(false);
  });

  it("matches by the recipient's current head, not by another head's mail", () => {
    const headOf = (id: string): string => (id === "s-old" ? "s1" : id);
    expect(hasSessionMail([msg("s-old")], headOf, "s1")).toBe(true);
    expect(hasSessionMail([msg("s-old")], same, "s1")).toBe(false);
    expect(hasSessionMail([msg("s2")], same, "s1")).toBe(false);
  });
});

describe("headsWithWakingMail (restored first after a restart)", () => {
  it("only messages that wake their target put a head first: conventions and unimportant facts do not", () => {
    const heads = headsWithWakingMail([convention("a"), fact(false, "s-ctrl", "b"), fact(true, "s-ctrl", "c"), msg("d"), notice("e")], same);
    expect([...heads].sort()).toEqual(["c", "d", "e"]);
  });

  it("maps each recipient to its current head", () => {
    const headOf = (id: string): string => (id === "s-old" ? "s-new" : id);
    expect([...headsWithWakingMail([msg("s-old")], headOf)]).toEqual(["s-new"]);
  });
});

/** s1 的总控是 s-ctrl（预审：和 controllerMailSince 用同一个 controls 判断）。 */
const controls = (from: string | null, headId: string): boolean => from === "s-ctrl" && headId === "s1";
const byController = (m: QueuedMail): boolean => controls(m.fromSession, m.toSession);

describe("wakesUrgently (BTL-290: wakes one just hibernated for memory pressure)", () => {
  it("a coordinator's direct instruction, the user's words and an answer are urgent", () => {
    expect(wakesUrgently({ kind: "instruction", fromSession: "s-ctrl", toSession: "s1" }, byController)).toBe(true);
    expect(wakesUrgently({ kind: "shipherd", fromSession: "s-ctrl", toSession: "s1" }, byController)).toBe(true);
    expect(wakesUrgently({ kind: "user", fromSession: null, toSession: "s1" }, byController)).toBe(true);
    expect(wakesUrgently(notice(), byController)).toBe(true);
  });
  it("a patrol-turn send, a Shipherd notice of the same kind, facts, digests, reports and CI are not", () => {
    expect(wakesUrgently({ kind: "instruction", fromSession: "s-ctrl", toSession: "s1", meta: { auto: PATROL_AUTO } }, byController)).toBe(false);
    expect(wakesUrgently({ kind: "shipherd", fromSession: null, toSession: "s1" }, byController)).toBe(false);
    expect(wakesUrgently(fact(true), byController)).toBe(false);
    expect(wakesUrgently({ kind: "brain", fromSession: null, toSession: "s1", meta: { wake: true } }, byController)).toBe(false);
    expect(wakesUrgently({ kind: "report", fromSession: "s2", toSession: "s1" }, byController)).toBe(false);
    expect(wakesUrgently({ kind: "ci", fromSession: null, toSession: "s1" }, byController)).toBe(false);
    expect(wakesUrgently(convention(), byController)).toBe(false);
  });
});

// 预审（BTL-290）：「总控直接发的指示」只有一个判断（controllerInstruction），controllerMailSince 和 wakesUrgently 都用它；同一张表两边都跑一遍。
describe("controllerInstruction is the one judgment controllerMailSince and wakesUrgently share", () => {
  const cases: { name: string; m: QueuedMail; is: boolean }[] = [
    { name: "an instruction from its own coordinator", m: { kind: "instruction", fromSession: "s-ctrl", toSession: "s1" }, is: true },
    { name: "a shipherd message from its own coordinator", m: { kind: "shipherd", fromSession: "s-ctrl", toSession: "s1" }, is: true },
    { name: "an instruction from a session that is not its coordinator", m: { kind: "instruction", fromSession: "s-other", toSession: "s1" }, is: false },
    { name: "a shipherd message from a session that is not its coordinator", m: { kind: "shipherd", fromSession: "s-other", toSession: "s1" }, is: false },
    { name: "an instruction its coordinator sent during a patrol turn", m: { kind: "instruction", fromSession: "s-ctrl", toSession: "s1", meta: { auto: PATROL_AUTO } }, is: false },
    { name: "a Shipherd notice of kind shipherd (no sender)", m: { kind: "shipherd", fromSession: null, toSession: "s1" }, is: false },
    { name: "a report from its coordinator", m: { kind: "report", fromSession: "s-ctrl", toSession: "s1" }, is: false },
  ];
  it.each(cases)("$name", ({ m, is }) => {
    expect(controllerInstruction(m, byController)).toBe(is);
    expect(wakesUrgently(m, byController)).toBe(is);
    const row = { ...m, id: "m1", queuedAt: 7 } as unknown as SessionMessage;
    expect(controllerMailSince([row], "s1", same, controls)).toBe(is ? 7 : null);
  });

  it("the user's words and answers are urgent whoever forwards them; the coordinator check is not asked", () => {
    const never = (): boolean => {
      throw new Error("not asked");
    };
    expect(wakesUrgently({ kind: "user", fromSession: "s-other", toSession: "s1" }, never)).toBe(true);
    expect(wakesUrgently(notice(), never)).toBe(true);
  });
});
