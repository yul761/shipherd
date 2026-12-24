import { describe, expect, it } from "vitest";
import { openDatabase } from "./database";
import { TicketsRepo } from "./tickets-repo";

describe("BTL-320: merged_pending_followup left in old databases", () => {
  it.each([["status"], ["status_manual"]])("reads %s as done without rewriting the row", (column) => {
    const db = openDatabase(":memory:");
    const tickets = new TicketsRepo(db);
    tickets.insert({ key: "A-1", title: "t", status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    db.prepare(`UPDATE tickets SET ${column} = 'merged_pending_followup' WHERE key = 'A-1'`).run();

    const t = tickets.get("A-1")!;
    expect(column === "status" ? t.status : t.statusManual).toBe("done");
    expect(tickets.list()[0]).toEqual(t);
    expect(db.prepare(`SELECT ${column} AS v FROM tickets WHERE key = 'A-1'`).get()).toEqual({ v: "merged_pending_followup" });
    db.close();
  });
});
