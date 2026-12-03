import { describe, expect, it } from "vitest";
import { parseShouldAnswers, SHOULD_ANSWER_LIMITS, shouldItems, unansweredShould, type Violation } from "./prereview";

const v = (severity: "must" | "should", what: string): Violation => ({ lessonId: null, checkKey: null, file: "a.ts", line: 1, severity, what, fix: "" });

describe("should items (BTL-296)", () => {
  const list = [v("should", "a"), v("must", "b"), v("should", "c")];

  it("numbers only the should items, in order, from 1", () => {
    expect(shouldItems(list).map((s) => [s.item, s.violation.what])).toEqual([[1, "a"], [2, "c"]]);
    expect(shouldItems([v("must", "x")])).toEqual([]);
  });

  it("lists the ones without an answer", () => {
    expect(unansweredShould(list, [{ item: 2 }]).map((s) => s.item)).toEqual([1]);
    expect(unansweredShould(list, [{ item: 1 }, { item: 2 }])).toEqual([]);
  });

  it("parses answers given as S3, s3, 3 or the number; a later answer to the same item wins", () => {
    const r = parseShouldAnswers({ answers: [{ item: "S2", status: "declined", reason: " out of scope " }, { item: 1, status: "fixed" }, { item: "s2", status: "fixed", reason: "done" }] });
    expect(r).toEqual({ ok: true, answers: [{ item: 1, status: "fixed", reason: "" }, { item: 2, status: "fixed", reason: "done" }] });
  });

  it("refuses the whole call when one answer is malformed, and says why", () => {
    expect(parseShouldAnswers({})).toEqual({ ok: false, why: "empty" });
    expect(parseShouldAnswers({ answers: [{ item: "X1", status: "fixed" }] })).toEqual({ ok: false, why: "bad_item" });
    expect(parseShouldAnswers({ answers: [{ item: 0, status: "fixed" }] })).toEqual({ ok: false, why: "bad_item" });
    expect(parseShouldAnswers({ answers: [{ item: 1, status: "maybe" }] })).toEqual({ ok: false, why: "bad_status" });
    expect(parseShouldAnswers({ answers: [{ item: 1, status: "declined", reason: "  " }] })).toEqual({ ok: false, why: "need_reason" });
    expect(parseShouldAnswers({ answers: Array.from({ length: SHOULD_ANSWER_LIMITS.answers + 1 }, (_, i) => ({ item: i + 1, status: "fixed" })) })).toEqual({ ok: false, why: "too_many" });
  });

  it("refuses a reason over the limit instead of cutting it", () => {
    const long = "x".repeat(SHOULD_ANSWER_LIMITS.reason + 1);
    expect(parseShouldAnswers({ answers: [{ item: 1, status: "declined", reason: long }] })).toEqual({ ok: false, why: "too_long" });
    expect(parseShouldAnswers({ answers: [{ item: 1, status: "declined", reason: "x".repeat(SHOULD_ANSWER_LIMITS.reason) }] }).ok).toBe(true);
  });
});
