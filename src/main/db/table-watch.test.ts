import { describe, expect, it } from "vitest";
import { cacheStatements, openDatabase, prepareUncached, type Db } from "./database";
import { DatabaseSync } from "node:sqlite";
import { QUIET_WRITE, sqlTables, TableWatch } from "./table-watch";

const flush = () => new Promise<void>((r) => queueMicrotask(r));

function setup() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER); CREATE TABLE c (id INTEGER PRIMARY KEY)`);
  const writes: string[][] = [];
  const watch = new TableWatch((t) => writes.push([...t].sort()));
  // 和 openDatabase 一样：先包，再加语句缓存。
  const db = cacheStatements(watch.attach(raw as Db));
  return { db, watch, writes };
}

describe("sqlTables (BTL-298)", () => {
  it("finds the tables a statement reads and writes", () => {
    expect(sqlTables(`SELECT * FROM sessions s JOIN tickets t ON t.key = s.ticket_key WHERE s.id = ?`)).toEqual({ reads: ["sessions", "tickets"], writes: [] });
    expect(sqlTables(`INSERT OR IGNORE INTO infoflow_deliveries (item_id) VALUES (?)`).writes).toEqual(["infoflow_deliveries"]);
    expect(sqlTables(`UPDATE sessions SET replaced_by = ?2 WHERE id = ?1`).writes).toEqual(["sessions"]);
    expect(sqlTables(`DELETE FROM "ticket_prs" WHERE id = ?`).writes).toEqual(["ticket_prs"]);
    expect(sqlTables(`REPLACE INTO settings (k, v) VALUES (?, ?)`).writes).toEqual(["settings"]);
    // ON CONFLICT DO UPDATE SET 不是另一张表。
    expect(sqlTables(`INSERT INTO pr_risk (pr) VALUES (?) ON CONFLICT(pr) DO UPDATE SET at = excluded.at`).writes).toEqual(["pr_risk"]);
    // 子查询、递归 CTE 里读的表也算读；大小写不论。
    expect(sqlTables(`with recursive chain(id) as (select id from Sessions where id = ? union all select s.id from chain c join sessions s on s.id = c.next) select * from chain`).reads).toContain("sessions");
    expect(sqlTables(`UPDATE sessions SET coordinator = (SELECT o.coordinator FROM sessions o WHERE o.id = ?1) WHERE id = ?2`)).toEqual({ reads: ["sessions"], writes: ["sessions"] });
  });

  it("a keyword after a dot, inside quotes or inside a string does not end the comma join (BTL-298 follow-up review 4)", () => {
    expect(sqlTables(`SELECT * FROM a JOIN b ON b.order = a.x, c`).reads).toEqual(["a", "b", "c"]);
    expect(sqlTables(`SELECT * FROM a AS "group", b`).reads).toEqual(["a", "b"]);
    expect(sqlTables("SELECT * FROM a AS `order`, b").reads).toEqual(["a", "b"]);
    expect(sqlTables(`SELECT * FROM a AS [where], b`).reads).toEqual(["a", "b"]);
    expect(sqlTables(`SELECT * FROM a JOIN b ON b.v = 'x, where (', c`).reads).toEqual(["a", "b", "c"]);
    expect(sqlTables(`SELECT * FROM a JOIN b ON b.v = 'it''s', c`).reads).toEqual(["a", "b", "c"]);
    // 字符串里的逗号不算下一项。
    expect(sqlTables(`SELECT * FROM a WHERE v = 'x, b'`).reads).toEqual(["a"]);
  });

  it("reads every table of a comma join, with or without aliases (BTL-298 follow-up 5)", () => {
    expect(sqlTables(`SELECT * FROM sessions, tickets WHERE tickets.key = sessions.ticket_key`).reads).toEqual(["sessions", "tickets"]);
    expect(sqlTables(`SELECT * FROM sessions s, tickets AS t, features f WHERE t.key = s.ticket_key`).reads).toEqual(["sessions", "tickets", "features"]);
    expect(sqlTables(`select 1 from "sessions" s ,\n  [tickets] t where 1`).reads).toEqual(["sessions", "tickets"]);
    // 表值函数不是表；后面还有表的照认。
    expect(sqlTables(`SELECT * FROM tickets t, json_each(t.tags) j, features f`).reads).toEqual(["tickets", "features"]);
    // 一个表后面的逗号不都是 join：列、IN 列表、ORDER BY 里的不算表。
    expect(sqlTables(`SELECT a, b FROM sessions WHERE id IN (1, 2) ORDER BY a, b`).reads).toEqual(["sessions"]);
    expect(sqlTables(`SELECT * FROM sessions LEFT JOIN tickets ON 1, features`).reads).toEqual(["sessions", "tickets", "features"]);
    expect(sqlTables(`SELECT * FROM sessions s LEFT JOIN tickets t ON t.key = s.ticket_key GROUP BY s.id, t.key`).reads).toEqual(["sessions", "tickets"]);
    // 子查询当来源，后面逗号接着的表也算；子查询结束的右括号后面的逗号（SET 的下一列）不算。
    expect(sqlTables(`SELECT * FROM (SELECT * FROM sessions) x, tickets`).reads).toEqual(["sessions", "tickets"]);
    expect(sqlTables(`UPDATE tickets SET a = (SELECT v FROM sessions), features = 2`)).toEqual({ reads: ["sessions"], writes: ["tickets"] });
  });

  it("names a table by itself when it carries a schema (main., temp.) (BTL-298 follow-up 5)", () => {
    expect(sqlTables(`SELECT * FROM main.sessions JOIN temp.scratch ON 1`).reads).toEqual(["sessions", "scratch"]);
    expect(sqlTables(`SELECT * FROM main.sessions s, "main"."tickets" t`).reads).toEqual(["sessions", "tickets"]);
    expect(sqlTables(`INSERT INTO main.tickets (key) VALUES (?)`).writes).toEqual(["tickets"]);
    expect(sqlTables(`UPDATE OR IGNORE main.sessions SET x = 1`).writes).toEqual(["sessions"]);
    expect(sqlTables(`DELETE FROM "main"."ticket_prs" WHERE id = ?`)).toEqual({ reads: [], writes: ["ticket_prs"] });
    expect(sqlTables(`REPLACE INTO main . settings (k, v) VALUES (?, ?)`).writes).toEqual(["settings"]);
  });
});

describe("TableWatch.trackReads (BTL-298 follow-up 7: which tables an IPC handler reads)", () => {
  it("records every table read while fn runs, across awaits, including memo hits touched in", async () => {
    const { db, watch } = setup();
    const into = new Set<string>();
    await watch.trackReads(into, async () => {
      db.prepare(`SELECT * FROM a`).all();
      await new Promise((r) => setTimeout(r, 0));
      db.prepare(`SELECT * FROM b WHERE a_id = ?`).get(1);
      watch.touch(["c"]);
    });
    expect([...into].sort()).toEqual(["a", "b", "c"]);
  });

  it("does not record reads made outside fn, before it or by an untracked task running at the same time", async () => {
    const { db, watch } = setup();
    const into = new Set<string>();
    db.prepare(`SELECT * FROM a`).all();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tracked = watch.trackReads(into, async () => {
      await gate;
      db.prepare(`SELECT * FROM b`).all();
    });
    db.prepare(`SELECT * FROM c`).all();
    release();
    await tracked;
    db.prepare(`SELECT * FROM a`).all();
    expect([...into]).toEqual(["b"]);
  });

  // 处理函数里起的定时器、后台任务在它返回以后才读的，不算这个通道的（审查 2-1：routing:view 起的周期定时器一直活着）。
  it("stops recording once fn has returned or its promise settled, even for timers it started", async () => {
    const { db, watch } = setup();
    const into = new Set<string>();
    let later!: () => void;
    const fired = new Promise<void>((r) => (later = r));
    await watch.trackReads(into, async () => {
      await Promise.resolve();
      db.prepare(`SELECT * FROM a`).all();
      setTimeout(() => {
        db.prepare(`SELECT * FROM b`).all();
        watch.touch(["c"]);
        later();
      }, 0);
    });
    await fired;
    expect([...into]).toEqual(["a"]);
    const sync = new Set<string>();
    watch.trackReads(sync, () => void setTimeout(() => db.prepare(`SELECT * FROM c`).all(), 0));
    await new Promise((r) => setTimeout(r, 5));
    expect([...sync]).toEqual([]);
  });

  it("a collect nested in a tracked call records into both", () => {
    const { db, watch } = setup();
    const into = new Set<string>();
    const inner = watch.trackReads(into, () => watch.collect(() => db.prepare(`SELECT * FROM a`).all()).tables);
    expect([...inner]).toEqual(["a"]);
    expect([...into]).toEqual(["a"]);
  });
});

describe("TableWatch (BTL-298)", () => {
  it("reports every written table once per batch, after the statements that wrote them", async () => {
    const { db, writes } = setup();
    db.prepare(`INSERT INTO a (v) VALUES (?)`).run("x");
    db.prepare(`INSERT INTO b (a_id) VALUES (?)`).run(1);
    db.prepare(`UPDATE a SET v = ? WHERE id = ?`).run("y", 1);
    expect(writes).toEqual([]);
    await flush();
    expect(writes).toEqual([["a", "b"]]);
  });

  it("counts writes through exec, RETURNING statements and uncached statements", async () => {
    const { db, writes } = setup();
    db.exec(`INSERT INTO c (id) VALUES (1)`);
    db.prepare(`INSERT INTO a (v) VALUES (?) RETURNING id`).get("x");
    prepareUncached(db, `INSERT INTO b (a_id) VALUES (?)`).run(1);
    await flush();
    expect(writes).toEqual([["a", "b", "c"]]);
  });

  it("does not report reads, transaction control or a statement that threw", async () => {
    const { db, writes } = setup();
    db.exec("BEGIN");
    db.prepare(`SELECT * FROM a`).all();
    db.exec("COMMIT");
    expect(() => db.prepare(`INSERT INTO a (id, v) VALUES (?, ?)`).run("not a number", 1)).toThrow();
    await flush();
    expect(writes).toEqual([]);
  });

  it("does not report a write that changed no rows", async () => {
    const { db, writes } = setup();
    db.prepare(`UPDATE a SET v = ? WHERE id = ?`).run("x", 42);
    db.prepare(`DELETE FROM b WHERE id = ?`).run(42);
    db.prepare(`INSERT OR IGNORE INTO c (id) VALUES (?)`).run(1);
    db.prepare(`INSERT OR IGNORE INTO c (id) VALUES (?)`).run(1);
    db.prepare(`DELETE FROM a WHERE id = ? RETURNING id`).all(42);
    await flush();
    expect(writes).toEqual([["c"]]);
  });

  it("reports the tables a cascading foreign key changed, also for tables created after attach", async () => {
    const { db, writes } = setup();
    db.exec(`PRAGMA foreign_keys = ON`);
    db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, p INTEGER REFERENCES parent(id) ON DELETE CASCADE);
      CREATE TABLE grandchild (id INTEGER PRIMARY KEY, c INTEGER REFERENCES child(id) ON DELETE SET NULL); CREATE TABLE plain (id INTEGER PRIMARY KEY, p INTEGER REFERENCES parent(id))`);
    db.prepare(`INSERT INTO parent (id) VALUES (1), (2)`).run();
    db.prepare(`INSERT INTO child (id, p) VALUES (10, 1)`).run();
    await flush();
    writes.length = 0;
    db.prepare(`DELETE FROM parent WHERE id = ?`).run(2);
    await flush();
    // 没有 ON DELETE 动作（plain）的外键不会改子表。
    expect(writes).toEqual([["child", "grandchild", "parent"]]);
  });

  it("collects the tables a build read, including what nested builds read", () => {
    const { db, watch } = setup();
    const outer = watch.collect(() => {
      db.prepare(`SELECT * FROM a`).all();
      const inner = watch.collect(() => db.prepare(`SELECT * FROM b`).all());
      expect([...inner.tables]).toEqual(["b"]);
      // 缓存命中：拼过的那份读过的表照样记到外层。
      watch.touch(["c"]);
      return 1;
    });
    expect(outer.value).toBe(1);
    expect([...outer.tables].sort()).toEqual(["a", "b", "c"]);
    // 构建外的读不记。
    expect(watch.collect(() => 0).tables.size).toBe(0);
  });

  it("marks a batch quiet only when every write in it was marked quiet", async () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE b (id INTEGER PRIMARY KEY)`);
    const seen: { tables: string[]; loud: boolean }[] = [];
    const watch = new TableWatch((t, o) => seen.push({ tables: [...t].sort(), loud: o.loud }));
    const db = cacheStatements(watch.attach(raw as Db));
    db.prepare(`INSERT INTO a (id, v) VALUES (1, 'x')`).run();
    await flush();
    seen.length = 0;
    db.prepare(`UPDATE a SET v = ? WHERE id = ? ${QUIET_WRITE}`).run("y", 1);
    await flush();
    // 照样报（视图要作废），只是不算「界面上的东西变了」。
    expect(seen).toEqual([{ tables: ["a"], loud: false }]);
    seen.length = 0;
    db.prepare(`UPDATE a SET v = ? WHERE id = ? ${QUIET_WRITE}`).run("z", 1);
    db.prepare(`INSERT INTO b (id) VALUES (1)`).run();
    await flush();
    expect(seen).toEqual([{ tables: ["a", "b"], loud: true }]);
    // 标记不影响认表。
    expect(sqlTables(`UPDATE a SET v = ? WHERE id = ? ${QUIET_WRITE}`)).toEqual({ reads: [], writes: ["a"] });
  });

  it("openDatabase with watch reports writes from the repositories (statement cache included)", async () => {
    const writes: string[][] = [];
    const db = openDatabase(":memory:", { watch: new TableWatch((t) => writes.push([...t])) });
    await flush();
    writes.length = 0;
    db.prepare(`INSERT INTO settings (key, value) VALUES ('x', 'y')`).run();
    db.prepare(`INSERT INTO settings (key, value) VALUES ('x2', 'y')`).run();
    await flush();
    expect(writes).toEqual([["settings"]]);
    db.close();
  });
});
