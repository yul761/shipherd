import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { countMainThread, formatAllowlist, ROOT, totals } from "../../lint/main-thread-count.mjs";
import { readAllowlist, type Allowlist } from "../../lint/main-thread-rule.mjs";

// BTL-309：主进程防卡顿回归。src/main 不许新加同步 fs、同步起子进程、没包 perfTick 的 setInterval；
// 现有的记在 lint/main-thread-allowlist.json，只能减不能加（棘轮）。

/**
 * 白名单引入时（4.5.0）的总数。只能往下改：删掉违规以后跑 `node lint/main-thread-count.mjs --write`，再把这里改成新的总数。
 * 往上改等于放开新的卡顿，不要这么做：新代码用异步 fs、异步子进程，定时器包 perfTick。
 */
const CEILING = { fsSync: 248, procSync: 7, interval: 11 };

const PROBE = [
  'import { readFileSync, promises } from "node:fs";',
  'import * as fs from "node:fs";',
  'import { execSync, spawnSync } from "node:child_process";',
  'import { perfTick } from "./diag/perf-stats";',
  "export function f(): unknown {",
  '  const a = readFileSync("/x", "utf8");',
  '  const b = fs.statSync("/x");',
  '  execSync("ls");',
  '  spawnSync("ls");',
  "  setInterval(() => tick(), 1000);",
  '  setInterval(() => perfTick("tick.ok", tick), 1000);',
  '  setInterval(() => void perfTick("tick.ok", tick), 1000);',
  '  globalThis.setInterval(tick, 5);',
  '  return [a, b, promises.readFile("/x")];',
  "}",
  "function tick(): void {}",
].join("\n");

async function mainThreadLines(filePath: string): Promise<number[]> {
  const eslint = new ESLint({ cwd: ROOT });
  const [r] = await eslint.lintText(PROBE, { filePath });
  return r.messages.filter((m) => m.ruleId === "shipherd/main-thread").map((m) => m.line).sort((a, b) => a - b);
}

const ALLOWLIST_PATH = "lint/main-thread-allowlist.json";

/**
 * 基准分支上的白名单。CI 的 PR 跑法给 SHIPHERD_LINT_BASE（PR 的基准提交，ci.yml 里已经 fetch 过）：给了就必须读得到，读不到直接失败；
 * PR 跑法却没给，也算配错了、失败（不然浅克隆里这条比较永远悄悄跳过）。本地和 main 上的跑法用 origin/main 的分叉点，拿不到就明确跳过。
 * 基准上还没有这个文件（引入它的那个 PR）也明确跳过。
 */
function baseAllowlist(env: Record<string, string | undefined> = process.env, cwd = ROOT): { list: Allowlist } | { skip: string } {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const pinned = env.SHIPHERD_LINT_BASE?.trim();
  let base: string;
  if (pinned) {
    base = git("rev-parse", "--verify", `${pinned}^{commit}`);
  } else {
    if (env.GITHUB_EVENT_NAME === "pull_request") throw new Error("pull_request CI run without SHIPHERD_LINT_BASE: the ratchet would not compare against the base");
    try {
      base = git("merge-base", "HEAD", "origin/main");
    } catch {
      return { skip: "no origin/main here to compare with" };
    }
  }
  try {
    git("cat-file", "-e", `${base}:${ALLOWLIST_PATH}`);
  } catch {
    return { skip: `the base ${base.slice(0, 8)} has no ${ALLOWLIST_PATH} yet` };
  }
  return { list: JSON.parse(git("show", `${base}:${ALLOWLIST_PATH}`)) as Allowlist };
}

/** 行内改这条规则配置的注释：/* eslint shipherd/main-thread: ... *\/。 */
function inlineRuleConfigs(text: string): string[] {
  return [...text.matchAll(/\/\*\s*eslint\s([^*]|\*(?!\/))*\*\//g)].map((m) => m[0]).filter((c) => c.includes("shipherd/main-thread"));
}

describe("main-thread lint (BTL-309)", () => {
  it("spots an inline config comment that turns the rule off", () => {
    expect(inlineRuleConfigs('/* eslint shipherd/main-thread: "off" */\nconst a = 1;')).toHaveLength(1);
    expect(inlineRuleConfigs('/*eslint  "shipherd/main-thread": ["error", { allow: {} }] */')).toHaveLength(1);
    expect(inlineRuleConfigs("/* eslint no-console: 0 */\n/* eslint-env node */")).toEqual([]);
  });

  it("flags sync fs, sync child processes and un-wrapped setInterval in new main-process code, and nothing else", async () => {
    expect(await mainThreadLines("src/main/brand-new-file.ts")).toEqual([6, 7, 8, 9, 10, 13]);
  }, 60_000);

  it("leaves tests, test helpers and the renderer alone", async () => {
    for (const file of ["src/main/brand-new-file.test.ts", "src/main/testing/brand-new-helper.ts", "src/main/test-utils.ts", "src/renderer/src/brand-new.ts", "src/shared/brand-new.ts"]) {
      expect(await mainThreadLines(file), file).toEqual([]);
    }
  }, 60_000);

  it("a file on the allowlist may keep what it has, not one more", async () => {
    const list = readAllowlist();
    const [file, counts] = Object.entries(list).find(([, c]) => (c.fsSync ?? 0) > 0)!;
    const eslint = new ESLint({ cwd: ROOT });
    const src = readFileSync(join(ROOT, file), "utf8");
    const [same] = await eslint.lintText(src, { filePath: file });
    expect(same.messages.filter((m) => m.ruleId === "shipherd/main-thread")).toEqual([]);
    const [more] = await eslint.lintText(`${src}\nexport const __probe = () => readFileSync("/x");\nimport { readFileSync } from "node:fs";\n`, { filePath: file });
    const flagged = more.messages.filter((m) => m.ruleId === "shipherd/main-thread");
    expect(flagged).toHaveLength((counts.fsSync ?? 0) + 1);
    expect(flagged[0].message).toMatch(/允许 \d+ 处，现在 \d+ 处/);
  }, 60_000);

  it("the allowlist is exactly what src/main has: a removed violation must come off the list too", async () => {
    const actual = await countMainThread();
    // 不一致时：跑 `node lint/main-thread-count.mjs --write`（只在违规变少时）。
    expect(formatAllowlist(readAllowlist())).toBe(formatAllowlist(actual));
  }, 120_000);

  it("only ever gets shorter: totals are exactly the ceiling", () => {
    expect(totals(readAllowlist())).toEqual(CEILING);
  });

  it("only ever gets shorter: no file's count above the base branch's list", (ctx) => {
    const base = baseAllowlist();
    if ("skip" in base) {
      ctx.skip(base.skip);
      return;
    }
    const now = readAllowlist();
    const grew: string[] = [];
    for (const [file, counts] of Object.entries(now)) {
      for (const [k, n] of Object.entries(counts)) {
        const was = Object.hasOwn(base.list, file) ? (base.list[file][k as keyof typeof counts] ?? 0) : 0;
        if ((n ?? 0) > was) grew.push(`${file} ${k}: ${was} → ${n}`);
      }
    }
    expect(grew).toEqual([]);
  });

  it("a pull-request CI run must name its base: a missing or unreadable base fails instead of skipping", () => {
    expect(() => baseAllowlist({ GITHUB_EVENT_NAME: "pull_request" })).toThrow(/SHIPHERD_LINT_BASE/);
    expect(() => baseAllowlist({ GITHUB_EVENT_NAME: "pull_request", SHIPHERD_LINT_BASE: "0".repeat(40) })).toThrow();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    expect(baseAllowlist({ GITHUB_EVENT_NAME: "pull_request", SHIPHERD_LINT_BASE: head })).toEqual({ list: readAllowlist() });
  });

  it("catches sync functions called under another name", async () => {
    const src = [
      'import { readFileSync as rf } from "node:fs";',
      'import * as fs from "node:fs";',
      'import * as cp from "node:child_process";',
      "export function f(): unknown {",
      "  const r = fs.statSync;",
      "  const { execSync: ex } = cp;",
      '  ex("ls");',
      '  return [rf("/x"), r("/x")];',
      "}",
    ].join("\n");
    const eslint = new ESLint({ cwd: ROOT });
    const [r] = await eslint.lintText(src, { filePath: "src/main/brand-new-alias.ts" });
    expect(r.messages.filter((m) => m.ruleId === "shipherd/main-thread").map((m) => m.line).sort((a, b) => a - b)).toEqual([7, 8, 8]);
  }, 60_000);

  it("keys the allowlist on the repo root, so running eslint from a subfolder still matches it", async () => {
    const [file] = Object.entries(readAllowlist()).find(([, c]) => (c.fsSync ?? 0) > 0)!;
    const eslint = new ESLint({ cwd: join(ROOT, "src") });
    const [r] = await eslint.lintText(readFileSync(join(ROOT, file), "utf8"), { filePath: join(ROOT, file) });
    expect(r.messages.filter((m) => m.ruleId === "shipherd/main-thread")).toEqual([]);
  }, 60_000);

  it("is not switched off inline anywhere in src/main (neither by name nor by a bare eslint-disable)", () => {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "src/main"], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter((f) => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(f) && !/\.test\.[a-z]+$/.test(f) && !f.startsWith("src/main/testing/"));
    expect(files.length).toBeGreaterThan(100);
    const hits: string[] = [];
    for (const f of files) {
      let text: string;
      try {
        text = readFileSync(join(ROOT, f), "utf8");
      } catch {
        continue; // 删了还没提交
      }
      for (const m of text.matchAll(/eslint-disable(?:-next-line|-line)?(?![\w-])([^\n]*)/g)) {
        const rules = m[1].replace(/\*\/.*$/, "").split("--")[0].trim();
        if (rules === "" || rules.includes("shipherd/main-thread")) hits.push(`${f}: ${m[0].trim()}`);
      }
      // 行内配置（/* eslint shipherd/main-thread: "off" */）也能关掉它，或者换一份白名单。
      for (const m of inlineRuleConfigs(text)) hits.push(`${f}: ${m}`);
    }
    expect(hits).toEqual([]);
  });
});
