// 「每种写入都发了通知」（BTL-298）：界面按表作废视图、按表推送，靠的是 sqlTables 从 SQL 里认出读写的表。
// 这里拿 SQLite 自己编译的结果对一遍：代码里每一条能直接编译的 SQL，EXPLAIN 里打开来写的表都要在 sqlTables 的 writes 里，
// 打开来读的表都要在 reads 或 writes 里。认漏了的话，写了这张表的视图不会作废、界面不会推。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "./database";
import { sqlTables } from "./table-watch";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });
}

const SQL_START = /^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;

function sqlStrings(): { file: string; sql: string }[] {
  const out: { file: string; sql: string }[] = [];
  for (const file of sources(join(__dirname, ".."))) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/`([^`]*)`|"((?:[^"\\\n]|\\.)*)"/g)) {
      // 拼进去的一段（IN 列表的占位符、附加条件）换成一个参数试试：编译得了就照样对，编译不了下面会跳过。
      const sql = (m[1] ?? m[2]).replace(/\$\{[^}]*\}/g, "?");
      if (!SQL_START.test(sql)) continue;
      out.push({ file, sql });
    }
  }
  return out;
}

describe("sqlTables against what SQLite opens (BTL-298)", () => {
  it("names every table each statement in the code reads or writes", () => {
    const db = openDatabase(":memory:");
    db.exec("PRAGMA foreign_keys = OFF");
    const roots = new Map<number, string>();
    for (const r of db.prepare(`SELECT rootpage, tbl_name FROM sqlite_master WHERE rootpage > 0`).all() as { rootpage: number; tbl_name: string }[]) {
      roots.set(r.rootpage, r.tbl_name.toLowerCase());
    }
    const missed: string[] = [];
    let checked = 0;
    let writes = 0;
    for (const { file, sql } of sqlStrings()) {
      let ops: { opcode: string; p2: number; p3: number }[];
      try {
        ops = db.prepare(`EXPLAIN ${sql}`).all() as typeof ops;
      } catch {
        continue; // 不是整条 SQL（片段、拼接的一半）或者不是这个库的：编译不了就不算
      }
      checked++;
      const t = sqlTables(sql);
      if (t.writes.length > 0) writes++;
      for (const o of ops) {
        if ((o.opcode !== "OpenRead" && o.opcode !== "OpenWrite") || o.p3 !== 0) continue;
        const table = roots.get(o.p2);
        if (!table || table.startsWith("sqlite_")) continue; // AUTOINCREMENT 的 sqlite_sequence 之类：没有视图读
        const ok = o.opcode === "OpenWrite" ? t.writes.includes(table) : t.reads.includes(table) || t.writes.includes(table);
        if (!ok) missed.push(`${file.slice(file.indexOf("src/"))}: ${o.opcode} ${table} in ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
    db.close();
    expect(missed).toEqual([]);
    // 真的对过一大批（读的、写的都有），不是全被跳过了。
    expect(checked).toBeGreaterThan(500);
    expect(writes).toBeGreaterThan(200);
  });
});
