import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-utils";
import { openDatabase, peekSetting } from "./database";

// BTL-289：启动时在打开、迁移数据库之前先读语言设置，备份询问和「数据比程序新」这些框才用对语言。
describe("peekSetting", () => {
  it("reads a setting from a migrated database without changing it, also while another connection has it open", () => {
    const file = join(tempDir(), "app.db");
    const db = openDatabase(file);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('language', 'en')").run();
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    expect(peekSetting(file, "language")).toBe("en");
    expect(peekSetting(file, "nope")).toBeNull();
    db.close();
    expect(peekSetting(file, "language")).toBe("en");
    const again = new DatabaseSync(file);
    expect((again.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(version);
    again.close();
  });

  it("returns null for a missing file, an in-memory database, a database without settings and a file that is not a database", () => {
    const dir = tempDir();
    expect(peekSetting(join(dir, "missing.db"), "language")).toBeNull();
    expect(peekSetting(":memory:", "language")).toBeNull();
    const empty = join(dir, "empty.db");
    new DatabaseSync(empty).close();
    expect(peekSetting(empty, "language")).toBeNull();
    const junk = join(dir, "junk.db");
    writeFileSync(junk, "not sqlite");
    expect(peekSetting(junk, "language")).toBeNull();
  });
});
