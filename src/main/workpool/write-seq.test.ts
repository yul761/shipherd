import { describe, expect, it } from "vitest";
import { SeenWrites, WriteSeq } from "./write-seq";

describe("WriteSeq (BTL-301)", () => {
  it("tells whether any of the given tables was written after a point", () => {
    const w = new WriteSeq();
    w.note(["tickets"]);
    const at = w.now();
    expect(w.wroteSince(at, ["tickets", "sessions"])).toBe(false);
    w.note(["Sessions"]);
    expect(w.wroteSince(at, ["tickets"])).toBe(false);
    expect(w.wroteSince(at, ["sessions"])).toBe(true);
    expect(w.wroteSince(at, [])).toBe(false);
  });

  it("the worker side clears what changed since the last job it saw, and everything on its first job", () => {
    const w = new WriteSeq();
    const seen = new SeenWrites();
    w.note(["tickets"]);
    w.note(["sessions"]);
    expect(seen.advance(w.snapshot()).sort()).toEqual(["sessions", "tickets"]);
    expect(seen.advance(w.snapshot())).toEqual([]);
    w.note(["handoffs"]);
    expect(seen.advance(w.snapshot())).toEqual(["handoffs"]);
  });

  it("a counter that went backwards (the writer restarted) counts as everything written", () => {
    const seen = new SeenWrites();
    seen.advance({ seq: 10, last: [["a", 10]] });
    expect(seen.advance({ seq: 2, last: [["a", 1], ["b", 2]] })).toEqual(["a", "b"]);
  });
});
