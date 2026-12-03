import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { frontmatterPaths, parseRuleItems, readRepoRules } from "./repo-rules";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "shipherd-repo-rules-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const write = (root: string, rel: string, text: string) => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};

describe("parseRuleItems", () => {
  it("numbered items keep their number as the id; sub-items and continuation lines join their item; code blocks and prose are skipped", () => {
    const md = [
      "# Directives",
      "",
      "Intro prose is not a rule.",
      "",
      "1. No `patch()` in unit tests.",
      "   Use fakes instead.",
      "   - even for time",
      "2. Imports sorted.",
      "```",
      "3. not a rule (in code)",
      "```",
      "16. Deploy order is N/N-1 safe.",
      "",
      "## Notes",
      "- A bullet rule",
      "* another",
    ].join("\n");
    expect(parseRuleItems("CLAUDE.md", md)).toEqual([
      { id: "CLAUDE.md#1", source: "CLAUDE.md", text: "No `patch()` in unit tests. Use fakes instead. - even for time", paths: [] },
      { id: "CLAUDE.md#2", source: "CLAUDE.md", text: "Imports sorted.", paths: [] },
      { id: "CLAUDE.md#16", source: "CLAUDE.md", text: "Deploy order is N/N-1 safe.", paths: [] },
      { id: "CLAUDE.md:15", source: "CLAUDE.md", text: "A bullet rule", paths: [] },
      { id: "CLAUDE.md:16", source: "CLAUDE.md", text: "another", paths: [] },
    ]);
  });
  it("a second numbered list that restarts at 1 falls back to line ids, and long items are cut", () => {
    const out = parseRuleItems("a/CLAUDE.md", `1. first\n\n# B\n1. again\n2. ${"y".repeat(900)}`);
    expect(out.map((r) => r.id)).toEqual(["a/CLAUDE.md#1", "a/CLAUDE.md:4", "a/CLAUDE.md#2"]);
    expect(out[2]!.text.length).toBeLessThanOrEqual(601);
  });
});

describe("parseRuleItems: wrapped lines, separators, comments", () => {
  it("joins an unindented wrapped line to its item, skips horizontal rules and items inside HTML comments", () => {
    const md = ["16. Never call X directly because", "it bypasses the lock.", "", "- - -", "* * *", "<!--", "- commented out rule", "-->", "- Real rule <!-- note -->", "", "Prose after a blank line."].join("\n");
    expect(parseRuleItems("CLAUDE.md", md).map((r) => [r.id, r.text])).toEqual([
      ["CLAUDE.md#16", "Never call X directly because it bypasses the lock."],
      ["CLAUDE.md:9", "Real rule"],
    ]);
  });
});

describe("frontmatterPaths", () => {
  it("reads list and inline forms; none when there is no paths key or no frontmatter", () => {
    expect(frontmatterPaths('---\npaths:\n  - "src/**/*.ts"\n  - lib/**\n---\n- rule')).toEqual(["src/**/*.ts", "lib/**"]);
    expect(frontmatterPaths("---\npaths: [src/**, 'web/**']\n---\n")).toEqual(["src/**", "web/**"]);
    expect(frontmatterPaths('---\npaths: ["src/**/*.{ts,tsx}", lib/**]\n---\n')).toEqual(["src/**/*.{ts,tsx}", "lib/**"]);
    expect(frontmatterPaths("---\npaths: src/**/*.{ts,tsx}\n---\n")).toEqual(["src/**/*.{ts,tsx}"]);
    expect(frontmatterPaths("---\ndescription: x\n---\n")).toBeNull();
    expect(frontmatterPaths("- rule")).toBeNull();
  });
});

describe("readRepoRules", () => {
  it("reads the root CLAUDE.md, the CLAUDE.md of each directory above a changed file, and .claude/rules; path-scoped rule files only when they apply", async () => {
    const root = tmp();
    write(root, "CLAUDE.md", "1. Root rule");
    write(root, "svc/CLAUDE.md", "- Service rule");
    write(root, "other/CLAUDE.md", "- Unrelated dir rule");
    write(root, ".claude/rules/style.md", "- Style rule");
    write(root, ".claude/rules/py.md", "---\npaths:\n  - \"**/*.py\"\n---\n- Python rule");
    write(root, ".claude/rules/ts.md", "---\npaths: [\"svc/**\"]\n---\n- Svc ts rule");
    const r = await readRepoRules(root, ["svc/app/x.ts"]);
    expect(r.rules.map((x) => [x.id, x.text])).toEqual([
      ["CLAUDE.md#1", "Root rule"],
      ["svc/CLAUDE.md:1", "Service rule"],
      [".claude/rules/style.md:1", "Style rule"],
      [".claude/rules/ts.md:4", "Svc ts rule"],
    ]);
    // 范围带下去：子目录的 CLAUDE.md 只管它那个目录，frontmatter 写了 paths 的只管那些路径。
    expect(r.rules.map((x) => x.paths)).toEqual([[], ["svc/**"], [], ["svc/**"]]);
    expect(r.omitted).toBe(0);
  });
  it("stops at the budget and counts what did not fit", async () => {
    const root = tmp();
    write(root, "CLAUDE.md", ["1. aaaaaaaaaa", "2. bbbbbbbbbb", "3. cccccccccc"].join("\n"));
    const r = await readRepoRules(root, ["a.ts"], 25);
    expect(r.rules.map((x) => x.id)).toEqual(["CLAUDE.md#1", "CLAUDE.md#2"]);
    expect(r.omitted).toBe(1);
  });
  it.skipIf(process.platform === "win32")("does not follow symlinks out of the repo (a linked CLAUDE.md, a linked directory, a linked rules dir) and ignores .. in paths", async () => {
    const root = tmp();
    const outside = tmp();
    write(outside, "secret.md", "- SECRET from outside");
    write(outside, "dir/CLAUDE.md", "- SECRET dir rule");
    mkdirSync(join(root, ".claude"), { recursive: true });
    symlinkSync(join(outside, "secret.md"), join(root, "CLAUDE.md"));
    symlinkSync(join(outside, "dir"), join(root, "linked"));
    symlinkSync(outside, join(root, ".claude", "rules"));
    const r = await readRepoRules(root, ["linked/x.ts", "../x.ts"]);
    expect(r.rules).toEqual([]);
  });
  it("a rule file scoped with a brace glob applies to a matching change", async () => {
    const root = tmp();
    write(root, ".claude/rules/ts.md", "---\npaths: [\"src/**/*.{ts,tsx}\"]\n---\n- TS rule");
    expect((await readRepoRules(root, ["src/a.tsx", "web/b.ts"])).rules.map((r) => [r.text, r.paths])).toEqual([["TS rule", ["src/**/*.{ts,tsx}"]]]);
    expect((await readRepoRules(root, ["src/a.py"])).rules).toEqual([]);
  });
  it.skipIf(process.platform === "win32")("follows a symlink that stays inside the repo (CLAUDE.md -> AGENTS.md)", async () => {
    const root = tmp();
    write(root, "AGENTS.md", "1. Shared rule");
    symlinkSync(join(root, "AGENTS.md"), join(root, "CLAUDE.md"));
    expect((await readRepoRules(root, ["a.ts"])).rules.map((r) => [r.id, r.text])).toEqual([["CLAUDE.md#1", "Shared rule"]]);
  });
  it("a missing root or no CLAUDE.md gives no rules", async () => {
    expect(await readRepoRules(join(tmp(), "gone"), ["a.ts"])).toEqual({ rules: [], omitted: 0 });
    expect(await readRepoRules(tmp(), ["a.ts"])).toEqual({ rules: [], omitted: 0 });
  });
});
