import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database";
import { claimPrNotify, prSignal, type PrNotify } from "./claims";

const ready: PrNotify = { kind: "pr_ready", pr: { id: 7, ticketKey: "BTL-1", slug: "o/r", number: 3, headSha: "abc" } };

let db: Db;
afterEach(() => db.close());

describe("claimPrNotify", () => {
  it("claims once per PR head", () => {
    db = openDatabase(":memory:");
    expect(claimPrNotify(db, ready, 1)).toBe(true);
    expect(claimPrNotify(db, ready, 2)).toBe(false);
    expect(claimPrNotify(db, { ...ready, pr: { ...ready.pr, headSha: "def" } }, 3)).toBe(true);
  });

  it("does not notify again for a key recorded by an earlier version", () => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO metrics_events (kind, at, dedupe_key) VALUES ('pr_ready', 1, 'ready:7:abc')`).run();
    expect(claimPrNotify(db, ready, 2)).toBe(false);
  });
});

describe("prSignal", () => {
  it("tells the phone once per head", () => {
    db = openDatabase(":memory:");
    let phone = 0;
    const signal = prSignal({ db, now: () => 1, mergeable: () => void phone++ });
    signal(ready);
    signal(ready);
    expect(phone).toBe(1);
  });
});
