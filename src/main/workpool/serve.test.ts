import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, openReadOnly, schemaVersion, type Db } from "../db/database";
import { TableWatch } from "../db/table-watch";
import { tableGen } from "../db/table-gen";
import { UsageRepo } from "../db/usage-repo";
import { SessionsRepo } from "../db/sessions-repo";
import { tempDir } from "../test-utils";
import type { PoolJob, PoolReply } from "./pool";
import { usageSummaryOf } from "./queries";
import { createServer } from "./serve";
import { WriteSeq } from "./write-seq";

const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) if (db.isOpen) db.close();
});

/** 主线程的连接（迁移、WAL）和同一个文件上的只读连接。 */
function pair() {
  const file = join(tempDir(), "app.db");
  const main = openDatabase(file);
  open.push(main);
  const watch = new TableWatch(() => undefined);
  const ro = openReadOnly(file, { watch, schema: schemaVersion(main) });
  open.push(ro);
  return { file, main, ro, watch };
}

let nextId = 1;
const req = (method: string, args: unknown, marks = { seq: 0, last: [] as [string, number][] }): PoolJob => ({ t: "req", id: nextId++, method, params: { args, marks } });
const use = (id: string, sessionId: string | null, at: number, output = 10) => ({
  messageId: id, sessionId, agentId: null, source: "session" as const, job: null, at, model: "m", input: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output, context: 10, costUsd: null,
});

describe("openReadOnly (BTL-301)", () => {
  it("opens the main connection's WAL file read-only, refuses writes, and waits on locks", () => {
    const { ro } = pair();
    expect((ro.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    expect((ro.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(5000);
    expect((ro.prepare("PRAGMA query_only").get() as { query_only: number }).query_only).toBe(1);
    expect(() => ro.prepare("INSERT INTO settings (key, value) VALUES ('x', 'y')").run()).toThrow();
  });

  it("refuses a database that is not in WAL mode, and one whose schema is not the expected version", () => {
    const dir = tempDir();
    const plain = join(dir, "plain.db");
    const raw = new DatabaseSync(plain);
    raw.exec("CREATE TABLE t (x)");
    raw.close();
    expect(() => openReadOnly(plain)).toThrow(/WAL/);
    const { file, main } = pair();
    expect(() => openReadOnly(file, { schema: schemaVersion(main) + 1 })).toThrow(/schema/);
  });
});

describe("createServer (BTL-301)", () => {
  it("answers in the RPC envelope with the value and the tables it read, the same value the main thread computes", () => {
    const { main, ro, watch } = pair();
    new SessionsRepo(main).insertIfAbsent({ id: "c1", ticketKey: null, cwd: "/x", origin: "shipherd", coordinator: true, createdAt: 1 } as never);
    new UsageRepo(main).record([use("a", "c1", 1000), use("b", null, 2000, 50)]);
    const serve = createServer({ db: ro, watch });
    const job = req("usage.summary", { since: 0 });
    const r = serve(job) as Extract<PoolReply, { ok: true }>;
    expect(r).toMatchObject({ t: "res", id: job.id, ok: true });
    expect(r.value).toEqual(usageSummaryOf(main, 0));
    expect(JSON.parse(JSON.stringify(r.value))).toEqual(r.value);
    expect(r.reads.sort()).toEqual(expect.arrayContaining(["session_usage"]));
    expect(ro.isTransaction).toBe(false);
  });

  it("reads what the main thread committed before the request (read after write)", () => {
    const { main, ro, watch } = pair();
    const serve = createServer({ db: ro, watch });
    const total = () => ((serve(req("usage.summary", { since: 0 })) as Extract<PoolReply, { ok: true }>).value as { totalTokens: number }).totalTokens;
    expect(total()).toBe(0);
    new UsageRepo(main).record([use("a", null, 1000)]);
    expect(total()).toBe(20);
    new UsageRepo(main).record([use("b", null, 1000)]);
    expect(total()).toBe(40);
  });

  it("reports unknown methods, query errors and an unopened connection as errors with a code, and keeps serving", () => {
    const { ro, watch } = pair();
    const serve = createServer({ db: ro, watch });
    expect(serve(req("nope", {}))).toMatchObject({ ok: false, code: "unknown_method" });
    expect(serve(req("usage.summary", null))).toMatchObject({ ok: false, code: "query" });
    expect(ro.isTransaction).toBe(false);
    expect(serve(req("usage.summary", { since: 0 }))).toMatchObject({ ok: true });
    const down = createServer({ db: null, watch: null, openError: "the database schema is 3, expected 4" });
    expect(down(req("usage.summary", { since: 0 }))).toMatchObject({ ok: false, code: "open", message: "the database schema is 3, expected 4" });
  });

  it("bumps the generation of tables the main thread wrote since the last request it saw", () => {
    const { ro, watch } = pair();
    const serve = createServer({ db: ro, watch });
    const seq = new WriteSeq();
    seq.note(["handoffs"]);
    const g0 = tableGen(ro, "handoffs");
    serve(req("usage.summary", { since: 0 }, seq.snapshot()));
    expect(tableGen(ro, "handoffs")).toBe(g0 + 1);
    serve(req("usage.summary", { since: 0 }, seq.snapshot()));
    expect(tableGen(ro, "handoffs")).toBe(g0 + 1);
    seq.note(["handoffs"]);
    serve(req("usage.summary", { since: 0 }, seq.snapshot()));
    expect(tableGen(ro, "handoffs")).toBe(g0 + 2);
  });
});
