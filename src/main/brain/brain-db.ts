import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * 大脑账本（BTL-280 第 1 步）：~/.shipherd/statecore/brain.db，和 app.db 分开。
 * 只有主进程写（BrainStore）；第 2 步起 MCP 进程只读打开它查跨范围的记录（brain-reader.ts），所以它不能碰 app.db 和那边的迁移。
 * 版本记在 user_version：BRAIN_MIGRATIONS[i] 把库从版本 i 升到 i+1，只往末尾追加。
 */
export const BRAIN_MIGRATIONS: readonly string[] = [
  `CREATE TABLE entries (
    id INTEGER PRIMARY KEY,
    scope TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    speaker TEXT NOT NULL,
    source_session TEXT,
    source_ticket TEXT,
    source_epic INTEGER,
    origin TEXT NOT NULL,
    origin_ref TEXT NOT NULL,
    said_at INTEGER NOT NULL,
    stored_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    superseded_by INTEGER REFERENCES entries(id),
    supersede_reason TEXT,
    changed_at INTEGER NOT NULL,
    note_key TEXT,
    fact_key TEXT,
    UNIQUE (origin, origin_ref)
  );
  CREATE INDEX entries_scope_status ON entries(scope, status);
  CREATE INDEX entries_note ON entries(scope, note_key) WHERE note_key IS NOT NULL;
  CREATE INDEX entries_fact ON entries(scope, fact_key) WHERE fact_key IS NOT NULL;
  CREATE INDEX entries_changed ON entries(changed_at);
  CREATE TABLE scopes (
    scope TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT,
    product_ids TEXT NOT NULL DEFAULT '[]',
    epic_id INTEGER,
    ticket_status TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // 第 2 步：全文索引。terms 是 brainIndexText(text)（中文按相邻两字切好、空格分开），rowid 就是 entries.id；由 BrainStore 维护，
  // 打开时补齐缺的（分词规则换了就整个重建）。按时间倒序取（不带关键词的查询）用 said_at 的索引；brain_why 往前找作废链用 superseded_by 的索引。
  `CREATE VIRTUAL TABLE entries_fts USING fts5(terms, tokenize = 'unicode61');
  CREATE INDEX entries_said ON entries(said_at);
  CREATE INDEX entries_superseded ON entries(superseded_by) WHERE superseded_by IS NOT NULL;`,
];

export type BrainDb = DatabaseSync;

/** 库比这个版本新（装回了旧版本的 Shipherd）：不动它，大脑这次不可用，其他照常。 */
export class BrainVersionError extends Error {
  constructor(readonly found: number, readonly known: number) {
    super(`brain.db is version ${found}, this build knows up to ${known}`);
  }
}

const userVersion = (db: BrainDb): number => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

/** 打开（没有就建）并升到最新版本。文件权限 0600：账本里是各 session 说过的话，只给本机这个用户看。 */
export function openBrainDb(file: string, migrations: readonly string[] = BRAIN_MIGRATIONS): BrainDb {
  const db = new DatabaseSync(file);
  try {
    if (file !== ":memory:") {
      try {
        chmodSync(file, 0o600);
      } catch {
        // Windows 上没有这套权限位；别的失败也不影响用。
      }
    }
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;");
    const current = userVersion(db);
    if (current > migrations.length) throw new BrainVersionError(current, migrations.length);
    for (let v = current; v < migrations.length; v++) {
      db.exec("BEGIN");
      try {
        db.exec(migrations[v]);
        db.exec(`PRAGMA user_version = ${v + 1}`);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    db.exec("PRAGMA synchronous = NORMAL;");
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}
