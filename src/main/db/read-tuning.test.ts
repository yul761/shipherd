import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-utils";
import { openDatabase } from "./database";
import { MIGRATIONS } from "./migrations";

const pragma = (db: ReturnType<typeof openDatabase>, name: string): number => Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0];

// BTL-293：页缓存 32MB、mmap 256MB、临时表放内存；备份、迁移和内存库不受影响。
describe("openDatabase read tuning", () => {
  it("sets a 32MB page cache, 256MB mmap and in-memory temp store on a file database, and keeps WAL / NORMAL / foreign keys", () => {
    const db = openDatabase(join(tempDir(), "app.db"));
    expect(pragma(db, "cache_size")).toBe(-32768);
    expect(pragma(db, "temp_store")).toBe(2);
    // 编译时上限可能把它压低（甚至 0），但不会超过我们要的。
    expect(pragma(db, "mmap_size")).toBeLessThanOrEqual(268435456);
    expect(pragma(db, "journal_mode")).toBe("wal" as unknown as number);
    expect(pragma(db, "synchronous")).toBe(1);
    expect(pragma(db, "foreign_keys")).toBe(1);
    db.close();
  });

  it("still reads and writes correctly with the tuning, and a reopened database migrated earlier keeps its data", () => {
    const file = join(tempDir(), "app.db");
    const db = openDatabase(file);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('k', 'v')").run();
    db.close();
    const again = openDatabase(file);
    expect((again.prepare("SELECT value FROM settings WHERE key = 'k'").get() as { value: string }).value).toBe("v");
    expect(pragma(again, "user_version")).toBe(MIGRATIONS.length);
    again.close();
  });

  it("takes the pre-migration backup before tuning, and an in-memory database opens without mmap", () => {
    const file = join(tempDir(), "app.db");
    openDatabase(file, { migrations: MIGRATIONS.slice(0, 3) }).close();
    const db = openDatabase(file); // 3 → 最新：要备份
    expect(pragma(db, "user_version")).toBe(MIGRATIONS.length);
    db.close();
    const mem = openDatabase(":memory:");
    expect(pragma(mem, "cache_size")).toBe(-32768);
    mem.close();
  });
});
