// BTL-309：数出 src/main 里每个文件每类违规几处（shipherd/main-thread 不带白名单跑一遍）。
// `node lint/main-thread-count.mjs --write` 把现状写回 lint/main-thread-allowlist.json：只在删掉了违规、要把白名单改短时用。
import { writeFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { ALLOWLIST_FILE, KINDS, MAIN_THREAD_FILES, MAIN_THREAD_IGNORES, plugin } from "./main-thread-rule.mjs";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** 文件（相对仓库根，posix）→ { fsSync, procSync, interval }，只列有违规的文件和种类，键排好序。 */
export async function countMainThread(cwd = ROOT) {
  const eslint = new ESLint({
    cwd,
    overrideConfigFile: true,
    overrideConfig: [
      { files: MAIN_THREAD_FILES, ignores: MAIN_THREAD_IGNORES, languageOptions: { parser: tseslint.parser }, plugins: { shipherd: plugin }, rules: { "shipherd/main-thread": ["error", { allow: {} }] } },
    ],
  });
  const results = await eslint.lintFiles(["src/main"]);
  const out = {};
  for (const r of results) {
    const file = relative(cwd, r.filePath).split("\\").join("/");
    for (const m of r.messages) {
      if (m.fatal) throw new Error(`${file}: ${m.message}`);
      if (m.ruleId !== "shipherd/main-thread") continue;
      (out[file] ??= {})[m.messageId] = (out[file][m.messageId] ?? 0) + 1;
    }
  }
  return Object.fromEntries(
    Object.keys(out).sort().map((f) => [f, Object.fromEntries(KINDS.filter((k) => out[f][k]).map((k) => [k, out[f][k]]))]),
  );
}

/** 一个文件一行（diff 好看）。 */
export const formatAllowlist = (counts) =>
  "{\n" + Object.entries(counts).map(([f, v]) => `  ${JSON.stringify(f)}: ${JSON.stringify(v)}`).join(",\n") + "\n}\n";

export function totals(list) {
  const t = Object.fromEntries(KINDS.map((k) => [k, 0]));
  for (const v of Object.values(list)) for (const k of KINDS) t[k] += v[k] ?? 0;
  return t;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const counts = await countMainThread();
  if (process.argv.includes("--write")) writeFileSync(ALLOWLIST_FILE, formatAllowlist(counts));
  console.log(JSON.stringify(totals(counts)));
}
