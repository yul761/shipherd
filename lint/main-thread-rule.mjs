// BTL-309：主进程（src/main）防卡顿回归的 ESLint 规则 shipherd/main-thread。
// 三类东西不许新加：同步的 fs 调用（readFileSync……）、同步起子进程（spawnSync / execSync / execFileSync）、
// 没包 perfTick 的固定周期定时器（setInterval(() => perfTick("tick.xxx", fn), ms) 才行：卡了能在 perf 日志里看到是谁）。
// 现有的记在 lint/main-thread-allowlist.json（文件 → 每类几处），只能减不能加：src/main/main-thread-lint.test.ts 管着。
import * as fs from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

/** 仓库根：白名单的键相对它（不相对 eslint 的 cwd：从 src/ 里跑 eslint 时键也要对得上）。 */
export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

export const KINDS = ["fsSync", "procSync", "interval"];

/** fs 里所有 *Sync 函数（existsSync、readFileSync、statSync……）。 */
export const FS_SYNC = new Set(Object.keys(fs).filter((n) => n.endsWith("Sync") && typeof fs[n] === "function"));
export const PROC_SYNC = new Set(["spawnSync", "execSync", "execFileSync"]);
const SYNC_MODULES = new Set(["fs", "node:fs", "child_process", "node:child_process"]);
const isSyncName = (n) => FS_SYNC.has(n) || PROC_SYNC.has(n);
const keyName = (k) => (k.type === "Identifier" ? k.name : k.type === "Literal" && typeof k.value === "string" ? k.value : null);

const calleeName = (c) => {
  if (c.type === "Identifier") return c.name;
  if (c.type === "MemberExpression" && !c.computed && c.property.type === "Identifier") return c.property.name;
  if (c.type === "MemberExpression" && c.computed && c.property.type === "Literal" && typeof c.property.value === "string") return c.property.value;
  return null;
};

const isPerfTickCall = (e) => {
  if (!e) return false;
  if (e.type === "UnaryExpression" && e.operator === "void") e = e.argument;
  return e.type === "CallExpression" && e.callee.type === "Identifier" && e.callee.name === "perfTick";
};

/** 回调的整个函数体只是一次 perfTick(...) 调用。 */
const wrapsPerfTick = (fn) => {
  if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) return false;
  if (fn.body.type !== "BlockStatement") return isPerfTickCall(fn.body);
  const [only, ...rest] = fn.body.body;
  return rest.length === 0 && only?.type === "ExpressionStatement" && isPerfTickCall(only.expression);
};

const MESSAGES = {
  fsSync: "主进程不新加同步 fs 调用 {{name}}（BTL-309：会卡住界面和打字）：用 fs/promises，或者放到 worker / 核心进程。这个文件允许 {{allowed}} 处，现在 {{count}} 处（lint/main-thread-allowlist.json，只能减）。",
  procSync: "主进程不新加同步起子进程 {{name}}（BTL-309）：用异步的 spawn / execFile。这个文件允许 {{allowed}} 处，现在 {{count}} 处（lint/main-thread-allowlist.json，只能减）。",
  interval: "主进程的固定周期定时器要包 perfTick（BTL-309）：setInterval(() => perfTick(\"tick.xxx\", fn), ms)，卡了 perf 日志里才看得到是谁。这个文件允许 {{allowed}} 处，现在 {{count}} 处（lint/main-thread-allowlist.json，只能减）。",
};

export const mainThreadRule = {
  meta: {
    type: "problem",
    messages: MESSAGES,
    schema: [{ type: "object", properties: { allow: { type: "object" } }, additionalProperties: false }],
  },
  create(context) {
    const allow = context.options[0]?.allow ?? {};
    const rel = relative(REPO_ROOT, context.filename).split("\\").join("/");
    const allowed = Object.hasOwn(allow, rel) ? allow[rel] : {};
    const found = { fsSync: [], procSync: [], interval: [] };
    /** 换了名字的同步函数：import { readFileSync as rf }、const r = fs.readFileSync、const { execSync: ex } = cp。 */
    const aliases = new Map();
    const calls = [];
    return {
      ImportSpecifier(node) {
        const imported = keyName(node.imported);
        if (imported && isSyncName(imported) && node.local.name !== imported && SYNC_MODULES.has(node.parent.source.value)) aliases.set(node.local.name, imported);
      },
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.init?.type === "MemberExpression") {
          const name = calleeName(node.init);
          if (name && isSyncName(name)) aliases.set(node.id.name, name);
        }
        if (node.id.type === "ObjectPattern") {
          for (const p of node.id.properties) {
            const k = p.type === "Property" ? keyName(p.key) : null;
            if (k && isSyncName(k) && p.value.type === "Identifier" && p.value.name !== k) aliases.set(p.value.name, k);
          }
        }
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name) calls.push({ node, name, bare: node.callee.type === "Identifier" });
      },
      "Program:exit"() {
        for (const { node, name: raw, bare } of calls) {
          const name = bare ? (aliases.get(raw) ?? raw) : raw;
          if (FS_SYNC.has(name)) found.fsSync.push({ node, name });
          else if (PROC_SYNC.has(name)) found.procSync.push({ node, name });
          else if (name === "setInterval" && !wrapsPerfTick(node.arguments[0])) found.interval.push({ node, name });
        }
        for (const kind of KINDS) {
          const list = found[kind];
          const n = allowed[kind] ?? 0;
          if (list.length <= n) continue;
          for (const { node, name } of list) context.report({ node, messageId: kind, data: { name, allowed: String(n), count: String(list.length) } });
        }
      },
    };
  },
};

export const ALLOWLIST_FILE = new URL("./main-thread-allowlist.json", import.meta.url);
export const readAllowlist = () => JSON.parse(fs.readFileSync(ALLOWLIST_FILE, "utf8"));

/**
 * 规则管的文件：src/main 下的产品代码（测试、测试替身不管）。
 * src/main/core/ 是只在核心进程（utilityProcess，BTL-310）里跑的入口和装配代码，不在主进程的线程上：不管
 * （上面的提示本来就让同步的活「放到 worker / 核心进程」）。核心和主进程都会用到的模块（logger、diag……）仍然管着。
 */
export const MAIN_THREAD_FILES = ["src/main/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"];
export const MAIN_THREAD_IGNORES = ["src/main/**/*.test.{ts,tsx,mts,cts,js,mjs,cjs}", "src/main/testing/**", "src/main/test-utils.ts", "src/main/core/**"];

export const plugin = { meta: { name: "shipherd" }, rules: { "main-thread": mainThreadRule } };
