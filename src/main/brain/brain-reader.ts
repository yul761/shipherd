import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BRAIN_MIGRATIONS } from "./brain-db";

/**
 * MCP 进程（shipherd-sessions，stdio 或 hub）只读打开 brain.db（BTL-280 第 2 步，设计 §2.7）：查询不在主进程，WAL 下和主进程写不冲突。
 * 只读、不建文件、不跑迁移；版本和这个 build 不一样（主进程还没升上来，或者装回了旧版本）就软失败，返回「大脑暂不可用」。
 * 连接按路径留着复用；出错的连接关掉丢掉，下次重新打开（不把一次失败一直留着）。
 */
export type BrainRead<T> = { ok: true; value: T } | { ok: false; why: "missing" | "version" | "error"; error?: unknown };

const open = new Map<string, DatabaseSync>();

const drop = (file: string) => {
  const db = open.get(file);
  open.delete(file);
  try {
    db?.close();
  } catch {
    // 已经坏了的连接关不掉也无所谓。
  }
};

export function readBrain<T>(file: string, fn: (db: DatabaseSync) => T): BrainRead<T> {
  if (!existsSync(file)) {
    drop(file);
    return { ok: false, why: "missing" };
  }
  try {
    let db = open.get(file);
    if (!db) {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1000;");
      open.set(file, db);
    }
    // 每次都看版本：主进程可能在这个连接打开以后才升级了库。
    const v = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (v !== BRAIN_MIGRATIONS.length) return { ok: false, why: "version" };
    return { ok: true, value: fn(db) };
  } catch (error) {
    drop(file);
    return { ok: false, why: "error", error };
  }
}

/** 测试用：关掉所有留着的连接。 */
export function closeBrainReaders(): void {
  for (const f of [...open.keys()]) drop(f);
}
