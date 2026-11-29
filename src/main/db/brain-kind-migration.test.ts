// BTL-280 第 3 步：信箱的 kind 加 brain，又重建了一次 session_messages。重建前的每一列、每一行的值、每个索引都要还在。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrate } from "./database";
import { MIGRATIONS } from "./migrations";

const AT = MIGRATIONS.findIndex((m) => m.includes("'fact','brain'"));

type Col = { name: string; type: string; notnull: number; dflt_value: unknown };
const cols = (db: DatabaseSync) => db.prepare(`PRAGMA table_info(session_messages)`).all() as unknown as Col[];
const indexes = (db: DatabaseSync) =>
  db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session_messages' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all();

describe("the brain message kind migration (BTL-280)", () => {
  it("is the last one, upgrades a database one version older, and keeps every column, value and index of session_messages", () => {
    expect(AT).toBe(MIGRATIONS.length - 1);
    expect(AT).toBe(67);
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    expect(migrate(db, AT)).toBe(AT);
    expect(() => db.exec(`INSERT INTO session_messages (id, kind, to_session, body, queued_at) VALUES ('x', 'brain', 'b', 'x', 1)`)).toThrow(/CHECK/);
    db.exec(`INSERT INTO session_messages (id, kind, from_session, to_session, feature_id, body, interrupt, ref, meta, status, via, expects_reply,
      base_reply_id, reply_text, queued_at, delivered_at, replied_at, blocked_reason, blocked_since, stuck_receipt_at, attempts, last_attempt_at, last_attempt)
      VALUES ('m1', 'fact', 'a', 'b', 7, 'hi', 1, 'flow:1:b', '{"wake":true}', 'replied', 'hook', 1, 'r0', 'ok', 1, 2, 3, 'turn', 4, 5, 6, 7, 'busy')`);
    const before = { cols: cols(db), row: db.prepare(`SELECT * FROM session_messages`).all(), idx: indexes(db) };

    expect(migrate(db)).toBe(MIGRATIONS.length);

    expect(cols(db)).toEqual(before.cols);
    expect(db.prepare(`SELECT * FROM session_messages`).all()).toEqual(before.row);
    expect(indexes(db)).toEqual(before.idx);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    db.exec(`INSERT INTO session_messages (id, kind, to_session, body, ref, queued_at) VALUES ('m2', 'brain', 'b', '大脑', 'brain:epic:7', 9)`);
    // 同一个 ref 排着的只能有一条（摘要原地改写靠它）。
    expect(() => db.exec(`INSERT INTO session_messages (id, kind, to_session, body, ref, queued_at) VALUES ('m3', 'brain', 'b', 'x', 'brain:epic:7', 10)`)).toThrow(/UNIQUE/);
  });
});
