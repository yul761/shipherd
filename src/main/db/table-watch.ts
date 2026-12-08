// 按表记下读写（BTL-298）：界面的视图缓存原来只靠 notify 和 1 秒过期，漏了 notify 的写入最多旧 1 秒，
// 代价是每次刷新几乎都在重算（渲染进程大约每 2.6 秒才来取一次，到那时缓存早过期了）。
// 现在连接上的每条语句都按它的 SQL 记下读了哪些表、写了哪些表：
//   写：语句成功执行、真的改了行以后记下写到的表，同一轮同步代码里的写（一个事务、一串语句）合成一批，微任务里交给 onWrite 一次。
//       外键的级联（ON DELETE / ON UPDATE 有动作的）改到的子表一起算：按库里现在的外键定义展开，建表、改表以后重读。
//   读：collect(fn) 期间读到的表都记下（嵌套的 collect 各自也记），视图缓存用它知道一份视图依赖哪些表。
// 安静的写（审查 1）：SQL 里带 QUIET_WRITE 标记的写照样报，只是标成不响（loud: false），table-push 既不作废视图也不推（后续 2）：
//   界面上看不出来、或者调用方自己会 notify 的高频写（每分钟一次的内存读数、PR 轮询只更新了 checked_at）不用为它推一次 data。
//   一批里只要有一条不带标记的写，这一批就是响的。
// 表名从 SQL 文本里认（FROM / JOIN / INTO / UPDATE / DELETE FROM 后面的名字）：多认出几个（CTE 的名字）没关系，
// 只会让依赖多算一点；不会少认，表名都是直接写在 SQL 里的。
import { AsyncLocalStorage } from "node:async_hooks";
import type { StatementSync } from "node:sqlite";
import type { Db } from "./database";

export interface TableAccess {
  reads: string[];
  writes: string[];
}

/** 写在 SQL 里（注释），这条写入就是安静的：界面不显示它改的列，不作废视图、不推送（table-push.ts）。 */
export const QUIET_WRITE = "/* tw:quiet */";

export interface WriteInfo {
  /** 这一批里有没有不带 QUIET_WRITE 的写：有才算界面上的东西变了。 */
  loud: boolean;
}

const NONE: TableAccess = { reads: [], writes: [] };
const parsed = new Map<string, TableAccess>();
const PARSED_MAX = 5000;

// 表名可以带引号（"x"、`x`、[x]），前面可以带 schema（main.x、"main"."x"、temp.x：后续 5）；认出来的是表名本身。
const Q_OPEN = String.raw`["\x60\[]?`;
const Q_CLOSE = String.raw`["\x60\]]?`;
const NAME = String.raw`(?:${Q_OPEN}\w+${Q_CLOSE}\s*\.\s*)?${Q_OPEN}([A-Za-z_]\w*)${Q_CLOSE}`;
const WRITE_RE = new RegExp(String.raw`\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+${NAME}`, "gi");
// FROM、JOIN 后面开始一串来源；DELETE FROM 的目标是写不是读。
const READ_START_RE = /(?<!\bDELETE\s+)\b(?:FROM|JOIN)\s+/gi;
// 一项来源开头的表名；跟着 ( 的是表值函数（json_each(...)），不是表。
const SOURCE_RE = new RegExp(String.raw`${NAME}(\s*\()?`, "iy");
const SPACE_RE = /\s*/y;
// FROM 子句到这些关键字（括号外）就完了，后面的逗号是列、分组、排序，不是 join（后续 5）。
const CLAUSE_END_RE = /(?:WHERE|GROUP|ORDER|HAVING|LIMIT|WINDOW|UNION|EXCEPT|INTERSECT|RETURNING|SELECT|VALUES|SET|DO)\b/iy;
const DDL_RE = /\b(?:CREATE|ALTER|DROP)\s+TABLE\b/i;
/** ON CONFLICT ... DO UPDATE SET 里 UPDATE 后面跟的不是表。 */
const NOT_TABLES = new Set(["set"]);

/** 去掉字符串和注释：里面的 FROM、UPDATE 不算。 */
function stripLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

function names(re: RegExp, sql: string): string[] {
  const out: string[] = [];
  for (const m of sql.matchAll(re)) {
    const n = m[1].toLowerCase();
    if (!NOT_TABLES.has(n) && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * FROM 子句里括号外的下一个逗号在哪（逗号 join 的下一项从那儿开始）；子句先完了（子句关键字、多出来的右括号、分号）就是 -1。
 * ON 表达式、别名、表值函数的参数、子查询都在中间跳过去（后续 5）。
 */
function nextSource(sql: string, from: number): number {
  let depth = 0;
  for (let i = from; i < sql.length; i++) {
    const c = sql[i];
    // 字符串和带引号的名字整段跳过（里面的逗号、关键字、括号都不算）；'' 这种转义正好是两段相邻的字符串。
    const close = c === "'" || c === '"' || c === "`" ? c : c === "[" ? "]" : null;
    if (close) {
      const end = sql.indexOf(close, i + 1);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return -1;
      depth--;
    } else if (depth === 0) {
      if (c === ",") return i + 1;
      if (c === ";") return -1;
      // 点后面的是列名（b.order），不是关键字（审查 4）。
      if (/[A-Za-z]/.test(c) && (i === 0 || !/[\w.]/.test(sql[i - 1]))) {
        CLAUSE_END_RE.lastIndex = i;
        if (CLAUSE_END_RE.test(sql)) return -1;
      }
    }
  }
  return -1;
}

/** FROM、JOIN 后面读的表，按在 SQL 里出现的先后：逗号 join（FROM a, b x, c AS y、JOIN b ON …, c）里的每一张都算（后续 5）。 */
function readNames(sql: string): string[] {
  const found: { at: number; name: string }[] = [];
  for (const m of sql.matchAll(READ_START_RE)) {
    let at = m.index + m[0].length;
    while (at >= 0) {
      SPACE_RE.lastIndex = at;
      SPACE_RE.exec(sql);
      at = SPACE_RE.lastIndex;
      SOURCE_RE.lastIndex = at;
      const src = SOURCE_RE.exec(sql);
      if (src) {
        if (!src[2]) found.push({ at, name: src[1].toLowerCase() });
        at = SOURCE_RE.lastIndex - (src[2] ? 1 : 0);
      }
      at = nextSource(sql, at);
    }
  }
  const out: string[] = [];
  for (const f of found.sort((x, y) => x.at - y.at)) if (!NOT_TABLES.has(f.name) && !out.includes(f.name)) out.push(f.name);
  return out;
}

/** 一条（或用分号连起来的几条）SQL 读写了哪些表，按出现的先后；小写。 */
export function sqlTables(sql: string): TableAccess {
  const hit = parsed.get(sql);
  if (hit) return hit;
  const text = stripLiterals(sql);
  const writes = names(WRITE_RE, text);
  const reads = readNames(text);
  const out = writes.length === 0 && reads.length === 0 ? NONE : { reads, writes };
  if (parsed.size >= PARSED_MAX) parsed.clear();
  parsed.set(sql, out);
  return out;
}

/** 这次执行有没有改到行：run 看 changes，带 RETURNING 的 get / all 看有没有返回行；iterate 不好说，当作改了。 */
function changedRows(method: (typeof METHODS)[number], r: unknown): boolean {
  if (method === "run") return Number((r as { changes?: number | bigint } | undefined)?.changes ?? 1) !== 0;
  if (method === "get") return r !== undefined;
  if (method === "all") return !Array.isArray(r) || r.length > 0;
  return true;
}

export interface CollectResult<T> {
  value: T;
  tables: Set<string>;
}

const METHODS = ["run", "get", "all", "iterate"] as const;

export class TableWatch {
  private readonly stack: Set<string>[] = [];
  /** trackReads 进行中（跨 await）的那一份：IPC 处理函数读了哪些表（BTL-298 后续 7）。 */
  private readonly tracked = new AsyncLocalStorage<{ into: Set<string>; open: boolean }>();
  private pending: Set<string> | null = null;
  private pendingLoud = false;
  private readonly wrapped = new WeakSet<StatementSync>();
  private rawPrepare: ((sql: string) => StatementSync) | null = null;
  /** 父表 → 删改它时级联改到的子表（直接的）。null：还没读或者表结构变了，下次用时重读。 */
  private cascades: Map<string, string[]> | null = null;

  constructor(
    private readonly onWrite: (tables: ReadonlySet<string>, info: WriteInfo) => void,
    private readonly log: (msg: string, e?: unknown) => void = () => undefined,
  ) {}

  /**
   * 包住连接的 prepare 和 exec。要在 cacheStatements 之前包（openDatabase 的 watch 选项）：语句缓存和 prepareUncached
   * 都从这里拿语句，不会有绕过去的读写。返回同一个连接。
   */
  attach(db: Db): Db {
    const prepare = db.prepare.bind(db) as (sql: string, ...rest: unknown[]) => StatementSync;
    this.rawPrepare = (sql) => prepare(sql);
    db.prepare = ((sql: string, ...rest: unknown[]) => this.wrap(prepare(sql, ...rest), sql)) as Db["prepare"];
    const exec = db.exec.bind(db);
    db.exec = (sql: string) => {
      exec(sql);
      if (DDL_RE.test(sql)) this.cascades = null;
      // exec 不告诉改了几行：当作改了。
      this.wrote(sqlTables(sql).writes, !sql.includes(QUIET_WRITE));
    };
    return db;
  }

  /** 跑 fn，记下期间读到的表（含嵌套的 collect 和 touch 进来的）。into：记到这个集合里（拼的过程中别人也要看）。 */
  collect<T>(fn: () => T, into?: Set<string>): CollectResult<T> {
    const tables = into ?? new Set<string>();
    this.stack.push(tables);
    try {
      return { value: fn(), tables };
    } finally {
      this.stack.pop();
    }
  }

  /**
   * 跑 fn（可以是 async），它读到的表（跨 await，含它里面的 collect 和缓存命中 touch 进来的）都记进 into（BTL-298 后续 7）。
   * 用 AsyncLocalStorage：同时在跑的别的任务读的不算进来；fn 里起的后台任务在 fn 落定之前读的算进来，之后读的不算。
   */
  trackReads<T>(into: Set<string>, fn: () => T): T {
    // fn 返回（async 的话是它的 promise 落定）以后就不记了：它起的定时器、后台任务还带着这份上下文，
    // 之后读的不是这个通道的（审查 2-1：routing:view 起的周期定时器一直活着，读的表会越记越多，写它们一律推 data）。
    const ctx = { into, open: true };
    const close = () => void (ctx.open = false);
    let r: T;
    try {
      r = this.tracked.run(ctx, fn);
    } catch (e) {
      close();
      throw e;
    }
    if (r instanceof Promise) r.then(close, close);
    else close();
    return r;
  }


  /** 缓存命中时把那一份读过的表记到正在进行的 collect 上（外层视图照样依赖它们），也记到 trackReads 上。 */
  touch(tables: Iterable<string>): void {
    const ctx = this.tracked.getStore();
    const tracked = ctx?.open ? ctx.into : undefined;
    if (this.stack.length === 0 && !tracked) return;
    for (const t of tables) {
      for (const s of this.stack) s.add(t);
      tracked?.add(t);
    }
  }

  private wrap(s: StatementSync, sql: string): StatementSync {
    if (this.wrapped.has(s)) return s;
    this.wrapped.add(s);
    const access = sqlTables(sql);
    if (access === NONE) return s;
    const ddl = DDL_RE.test(sql);
    const loud = !sql.includes(QUIET_WRITE);
    for (const m of METHODS) {
      const f = s[m].bind(s) as (...a: unknown[]) => unknown;
      (s as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
        if (access.reads.length > 0) this.touch(access.reads);
        const r = f(...a);
        if (ddl) this.cascades = null;
        if (access.writes.length > 0 && changedRows(m, r)) this.wrote(access.writes, loud);
        return r;
      };
    }
    return s;
  }

  private wrote(tables: readonly string[], loud: boolean): void {
    if (tables.length === 0) return;
    if (this.pending === null) {
      this.pending = new Set();
      this.pendingLoud = false;
      queueMicrotask(() => this.flush());
    }
    for (const t of tables) this.pending.add(t);
    if (loud) this.pendingLoud = true;
  }

  /**
   * 还没通知的写入现在就通知（BTL-301）：把活交给线程池之前调，这一刻以前的写入（同一段同步代码里刚写的）先记进
   * 写入序号和视图缓存的作废里，线程读到的和主线程这一刻读到的对得上。没有就什么都不做；排着的 microtask 到时候发现没有了也不做。
   */
  flushNow(): void {
    this.flush();
  }

  private flush(): void {
    const tables = this.pending;
    const loud = this.pendingLoud;
    this.pending = null;
    this.pendingLoud = false;
    if (!tables || tables.size === 0) return;
    try {
      this.onWrite(this.withCascades(tables), { loud });
    } catch (e) {
      this.log("table watch: handling a write failed", e);
    }
  }

  /** 加上级联改到的子表（一层层往下）。读外键定义出错就原样返回。 */
  private withCascades(tables: Set<string>): Set<string> {
    let map: Map<string, string[]>;
    try {
      map = this.cascades ??= this.readCascades();
    } catch (e) {
      this.log("table watch: reading foreign keys failed", e);
      return tables;
    }
    const todo = [...tables];
    while (todo.length > 0) {
      for (const child of map.get(todo.pop()!) ?? []) {
        if (tables.has(child)) continue;
        tables.add(child);
        todo.push(child);
      }
    }
    return tables;
  }

  private readCascades(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    const prepare = this.rawPrepare;
    if (!prepare) return map;
    const names = prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[];
    const fk = prepare(`SELECT "table" AS parent, on_update, on_delete FROM pragma_foreign_key_list(?)`);
    for (const { name } of names) {
      for (const r of fk.all(name) as { parent: string; on_update: string; on_delete: string }[]) {
        if (!acts(r.on_delete) && !acts(r.on_update)) continue;
        const parent = r.parent.toLowerCase();
        const list = map.get(parent) ?? [];
        if (!list.includes(name.toLowerCase())) list.push(name.toLowerCase());
        map.set(parent, list);
      }
    }
    return map;
  }
}

/** 外键动作会不会改子表：NO ACTION、RESTRICT 不改。 */
const acts = (action: string): boolean => action !== "NO ACTION" && action !== "RESTRICT";
