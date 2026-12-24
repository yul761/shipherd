// 写入一路到推送（BTL-298 审查 4）：真的库、真的 TableWatch、真的 ViewCache，从仓库的写入走到 push。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/database";
import { SessionsRepo } from "../db/sessions-repo";
import { TableWatch, type WriteInfo } from "../db/table-watch";
import { TicketsRepo } from "../db/tickets-repo";
import { PageReads } from "./page-reads";
import { TABLE_PUSH_MS, tableChangePusher } from "./table-push";
import { ViewCache } from "./view-cache";

const flush = () => new Promise<void>((r) => queueMicrotask(r));

function setup() {
  let onTables: (t: ReadonlySet<string>, info: WriteInfo) => void = () => undefined;
  const watch = new TableWatch((t, info) => onTables(t, info));
  const db = openDatabase(":memory:", { watch });
  const cache = new ViewCache({ now: () => 0, tables: watch });
  const pages = new PageReads(watch);
  const clock = { t: 0, due: [] as { at: number; fn: () => void }[] };
  const timers = {
    now: () => clock.t,
    setTimeout: (fn: () => void, ms: number) => clock.due.push({ at: clock.t + ms, fn }),
  };
  const advance = (ms: number) => {
    clock.t += ms;
    const ready = clock.due.filter((d) => d.at <= clock.t);
    clock.due = clock.due.filter((d) => d.at > clock.t);
    for (const d of ready) d.fn();
  };
  let pushes = 0;
  const pushed: string[] = [];
  const ops: string[] = [];
  onTables = tableChangePusher({ cache, pages, push: (scope) => (pushes++, pushed.push(scope)), stat: () => ({ op: (n) => ops.push(n) }), timers });
  const tickets = new TicketsRepo(db);
  const sessions = new SessionsRepo(db);
  let builds = 0;
  // 像 tickets.all：读 tickets 和 sessions。
  const view = () =>
    cache.get("tickets.all", () => {
      builds++;
      return tickets.list().map((t) => ({ key: t.key, sessions: sessions.listByTicket(t.key).length }));
    });
  return { db, tickets, sessions, view, pages, advance, pushes: () => pushes, pushed, builds: () => builds, ops };
}

describe("tableChangePusher (BTL-298)", () => {
  it("a repository write to a table a cached view read invalidates it and pushes once per throttle window", async () => {
    const s = setup();
    expect(s.view()).toEqual([]);
    s.tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    await flush();
    expect(s.pushes()).toBe(1);
    // 只推 views（BTL-298 后续 3）：没有缓存的页面（infoflow、信箱、prStages……）照旧只跟着显式的 notify 重取。
    expect(s.pushed).toEqual(["views"]);
    expect(s.view()).toEqual([{ key: "T-1", sessions: 0 }]);
    expect(s.builds()).toBe(2);
    // 节流窗口里的第二次写：作废照旧，推送合到窗口结束。
    s.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r", origin: "shipherd", lastActivityAt: 1, createdAt: 1 });
    await flush();
    expect(s.view()).toEqual([{ key: "T-1", sessions: 1 }]);
    expect(s.pushes()).toBe(1);
    s.advance(TABLE_PUSH_MS);
    expect(s.pushes()).toBe(2);
    s.db.close();
  });

  it("a quiet write (a memory sample) neither invalidates nor pushes: no view shows what it changes (follow-up 2)", async () => {
    const s = setup();
    s.tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    s.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r", origin: "shipherd", lastActivityAt: 1, createdAt: 1 });
    await flush();
    s.view();
    s.advance(TABLE_PUSH_MS);
    const pushes = s.pushes();
    const builds = s.builds();
    s.sessions.setMemoryMany([{ id: "s1", kb: 2048, at: 5 }]);
    await flush();
    s.advance(TABLE_PUSH_MS);
    expect(s.pushes()).toBe(pushes);
    expect(s.ops).toContain("views.write.quiet.sessions");
    // 视图还在缓存里：下一次取不用重拼。
    s.view();
    expect(s.builds()).toBe(builds);
    s.db.close();
  });

  it("a loud write in the same batch as a quiet one still invalidates and pushes", async () => {
    const s = setup();
    s.tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    s.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r", origin: "shipherd", lastActivityAt: 1, createdAt: 1 });
    await flush();
    s.view();
    s.advance(TABLE_PUSH_MS);
    const pushes = s.pushes();
    const builds = s.builds();
    s.sessions.setMemoryMany([{ id: "s1", kb: 2048, at: 5 }]);
    s.tickets.insert({ key: "T-2", title: null, status: "active", statusManual: null, createdAt: 2, archivedAt: null });
    await flush();
    s.advance(TABLE_PUSH_MS);
    expect(s.pushes()).toBe(pushes + 1);
    s.view();
    expect(s.builds()).toBe(builds + 1);
    s.db.close();
  });

  // 没缓存的页面（infoflow、信箱、prStages……）读过的表写了：推 data（BTL-298 后续 7），它们听的是 data；不靠写的地方记得 notify。
  it("a write to a table an uncached page read pushes data, even when no cached view read it (follow-up 7)", async () => {
    const s = setup();
    // 页面的读在 await 之后也算（处理函数多半是 async）。
    await s.pages.run("infoflow:list", async () => {
      await Promise.resolve();
      return s.db.prepare(`SELECT * FROM settings`).all();
    });
    s.db.prepare(`INSERT INTO settings (key, value) VALUES ('x', 'y')`).run();
    await flush();
    expect(s.pushed).toEqual(["data"]);
    s.db.close();
  });

  it("a write that changed a cached view and a page's table pushes data once, not views as well (follow-up 7)", async () => {
    const s = setup();
    s.view();
    s.pages.run("lessons:pending", () => s.db.prepare(`SELECT count(*) FROM tickets`).get());
    s.tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    await flush();
    s.advance(TABLE_PUSH_MS);
    expect(s.pushed).toEqual(["data"]);
    s.db.close();
  });

  it("a page that reads a cached view (directly or inside its handler) gets data when that view's tables are written (follow-up 7)", async () => {
    const s = setup();
    s.tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    await flush();
    s.advance(TABLE_PUSH_MS);
    s.view();
    // 缓存命中也算：页面的处理函数用了缓存着的视图，那份视图读的表（tickets、sessions）就是页面的依赖。
    await s.pages.run("prereview:queue", async () => s.view());
    const before = s.pushed.length;
    s.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r", origin: "shipherd", lastActivityAt: 1, createdAt: 1 });
    await flush();
    s.advance(TABLE_PUSH_MS);
    expect(s.pushed.slice(before)).toEqual(["data"]);
    s.db.close();
  });

  it("the cached view channels themselves do not count as pages: a write only they read pushes views (follow-up 7)", async () => {
    const s = setup();
    s.pages.run("tickets:list", () => s.view());
    s.tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    await flush();
    expect(s.pushed).toEqual(["views"]);
    s.db.close();
  });

  it("a quiet write to a page's table still pushes nothing", async () => {
    const s = setup();
    s.tickets.insert({ key: "T-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    s.sessions.insertIfAbsent({ id: "s1", ticketKey: "T-1", cwd: "/r", origin: "shipherd", lastActivityAt: 1, createdAt: 1 });
    await flush();
    s.advance(TABLE_PUSH_MS);
    s.pages.run("sessions:list", () => s.db.prepare(`SELECT * FROM sessions`).all());
    const before = s.pushed.length;
    s.sessions.setMemoryMany([{ id: "s1", kb: 2048, at: 5 }]);
    await flush();
    s.advance(TABLE_PUSH_MS);
    expect(s.pushed.length).toBe(before);
    s.db.close();
  });

  it("a write to a table no cached view read neither invalidates nor pushes", async () => {
    const s = setup();
    // 先把建库时迁移里的写（它们也经过 TableWatch）送掉。
    await flush();
    s.view();
    const builds = s.builds();
    s.db.prepare(`INSERT INTO settings (key, value) VALUES ('x', 'y')`).run();
    await flush();
    expect(s.pushes()).toBe(0);
    s.view();
    expect(s.builds()).toBe(builds);
    s.db.close();
  });
});

describe("quiet writes stay invisible (BTL-298 follow-up 2)", () => {
  // quiet 写（内存读数、PR / 分支轮询只更新了 checked_at）不作废视图，前提是界面不显示这几列。
  // 要显示它们，就别给那条写加 QUIET_WRITE（或者让调用方自己 notify 对应的范围）。
  it("the renderer never reads memKb, memAt or checkedAt", () => {
    const root = join(__dirname, "../../renderer/src");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(50);
    const hits = files.filter((f) => /\b(?:memKb|memAt|checkedAt)\b/.test(readFileSync(join(root, f), "utf8")));
    expect(hits).toEqual([]);
  });
});
