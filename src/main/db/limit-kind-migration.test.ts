// BTL-312：信箱的 kind 加 limit。旧库升级后能写进去，原来的行还在。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { migrate } from "./database";
import { MIGRATIONS } from "./migrations";
import { SessionMessagesRepo } from "./session-messages-repo";

describe("the limit message kind migration (BTL-312)", () => {
  it("upgrades an older database and keeps its messages", () => {
    const at = MIGRATIONS.findIndex((m) => m.includes("'brain','limit'"));
    const db = new DatabaseSync(":memory:");
    expect(migrate(db, at)).toBe(at);
    db.exec(`INSERT INTO session_messages (id, kind, to_session, body, queued_at) VALUES ('m1', 'brain', 'b', 'old', 1)`);
    expect(migrate(db)).toBe(MIGRATIONS.length);
    expect(db.prepare("SELECT id FROM session_messages").all()).toEqual([{ id: "m1" }]);
  });

  it("the real repo takes a limit message", () => {
    const repo = new SessionMessagesRepo(memDb());
    repo.enqueue({ id: "m1", kind: "limit", fromSession: null, toSession: "c", featureId: 1, body: "x", ref: "limit:s1", queuedAt: 1, expectsReply: false, interrupt: false, meta: null });
    expect(repo.get("m1")).toMatchObject({ kind: "limit" });
  });
});
