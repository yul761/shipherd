import { describe, expect, it } from "vitest";
import { AutoChoicesRepo } from "../db/interrupts-repo";
import { memDb } from "../test-utils";
import { ChoiceService } from "./choices";

describe("ChoiceService", () => {
  it("records choices for review", () => {
    const c = new ChoiceService({ choices: new AutoChoicesRepo(memDb()), now: () => 9 });
    c.recordRule({ sessionId: "s1", ticketKey: null }, "picked A");
    c.recordRule({ sessionId: "s2", ticketKey: "T-1" }, "picked B");
    expect(c.unreviewed()).toBe(2);
    expect(c.list().map((x) => x.text)).toEqual(["picked B", "picked A"]);
    expect(c.review(null)).toBe(2);
    expect(c.unreviewed()).toBe(0);
  });
});
