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

/** 基准分支（origin/main 的分叉点）上的白名单；拿不到（浅克隆、还没有这个文件）为 null。 */
function baseAllowlist(): Allowlist | null {
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const base = git("merge-base", "HEAD", "origin/main");
    return JSON.parse(git("show", `${base}:lint/main-thread-allowlist.json`)) as Allowlist;
  } catch {
    return null;
  }
}

describe("main-thread lint (BTL-309)", () => {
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

  it("only ever gets shorter: totals never above the ceiling, nor above the base branch's list", () => {
    const now = totals(readAllowlist());
    expect(now).toEqual(CEILING);
    const base = baseAllowlist();
    if (!base) return;
    const was = totals(base);
    for (const k of Object.keys(CEILING) as Array<keyof typeof CEILING>) expect(now[k], k).toBeLessThanOrEqual(was[k]);
  });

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
    }
    expect(hits).toEqual([]);
  });
});
