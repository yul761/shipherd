import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { tempDir } from "../src/main/test-utils";

const root = fileURLToPath(new URL("../", import.meta.url));
let bundle = "";

// 只有支持 --build-sea 的 Node 才能跑 build:hook 的工具链检查；engines 允许更老的 Node，测试不应因此失败。
const nodeHasBuildSea = execFileSync(process.execPath, ["--help"], { encoding: "utf8" }).includes("--build-sea");

beforeAll(async () => {
  bundle = join(tempDir(), "hook.cjs");
  await build({ entryPoints: [join(root, "hook", "entry.ts")], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: bundle, logLevel: "silent" });
}, 60_000);

describe("shipherd-hook entry (design 4.3: never block Claude Code)", () => {
  it("writes the envelope and exits 0", () => {
    const home = tempDir();
    const r = spawnSync(process.execPath, [bundle], { input: '{"hook_event_name":"Stop","session_id":"s1"}', env: { ...process.env, SHIPHERD_HOME: home }, timeout: 10_000 });
    expect(r.status).toBe(0);
    expect(readdirSync(join(home, "inbox")).filter((n) => n.endsWith(".json"))).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("exits 0 even when the inbox cannot be written (Review Focus 5)", () => {
    const home = tempDir();
    mkdirSync(join(home, "inbox"));
    chmodSync(join(home, "inbox"), 0o500);
    try {
      const r = spawnSync(process.execPath, [bundle], { input: "{}", env: { ...process.env, SHIPHERD_HOME: home }, timeout: 10_000 });
      expect(r.status).toBe(0);
    } finally {
      chmodSync(join(home, "inbox"), 0o700);
    }
  });

  it("exits 0 when SHIPHERD_HOME points at a file", () => {
    const home = join(tempDir(), "not-a-dir");
    writeFileSync(home, "x");
    const r = spawnSync(process.execPath, [bundle], { input: "{}", env: { ...process.env, SHIPHERD_HOME: home }, timeout: 10_000 });
    expect(r.status).toBe(0);
  });
});

describe("shipherd-hook entry gate mode", () => {
  it("exits 0 with empty stdout for an unreviewable command", () => {
    const home = tempDir();
    const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/tmp" });
    const r = spawnSync(process.execPath, [bundle, "gate"], { input, env: { ...process.env, SHIPHERD_HOME: home }, timeout: 10_000, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(existsSync(join(home, "inbox"))).toBe(false);
  });

  it("exits 0 with empty stdout when Shipherd is not running", () => {
    const home = tempDir();
    const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git merge feat" }, cwd: "/tmp" });
    const r = spawnSync(process.execPath, [bundle, "gate"], { input, env: { ...process.env, SHIPHERD_HOME: home }, timeout: 10_000, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});

describe("shipherd-hook entry check modes", () => {
  it("exits 0 silently without a snapshot and records the absence once", () => {
    const home = tempDir();
    const input = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(home, "a.ts"), content: "x" }, cwd: home });
    for (let i = 0; i < 2; i++) {
      const r = spawnSync(process.execPath, [bundle, "check"], { input, env: { ...process.env, SHIPHERD_HOME: home, SHIPHERD_SESSION: "s1" }, timeout: 10_000, encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    }
    const files = readdirSync(join(home, "checks", "hits")).filter((n) => n.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(home, "checks", "hits", files[0]), "utf8"))).toMatchObject({ kind: "absent", reason: "no_snapshot", session: "s1" });
  });

  it("exits 0 for check-push on garbage input", () => {
    const r = spawnSync(process.execPath, [bundle, "check-push"], { input: "not json", env: { ...process.env, SHIPHERD_HOME: tempDir() }, timeout: 10_000, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});

describe("shipherd-hook entry readonly mode", () => {
  const run = (input: string, home = tempDir()) => ({ home, r: spawnSync(process.execPath, [bundle, "readonly"], { input, env: { ...process.env, SHIPHERD_HOME: home }, timeout: 10_000, encoding: "utf8" }) });

  it("denies a write tool and exits 0", () => {
    const { r } = run('{"hook_event_name":"PreToolUse","tool_name":"Edit"}');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  });

  it("denies in the language given after readonly (BTL-289)", () => {
    const r = spawnSync(process.execPath, [bundle, "readonly", "zh"], { input: '{"hook_event_name":"PreToolUse","tool_name":"Edit"}', env: { ...process.env, SHIPHERD_HOME: tempDir() }, timeout: 10_000, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toMatch(/只读/);
  });

  it("writes nothing for a read tool", () => {
    const { r } = run('{"hook_event_name":"PreToolUse","tool_name":"Read"}');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("fails closed on empty stdin", () => {
    const { r } = run("");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("fails closed on bad JSON", () => {
    const { r } = run("{{");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("never writes an inbox envelope", () => {
    const { home } = run('{"hook_event_name":"PreToolUse","tool_name":"Edit"}');
    expect(existsSync(join(home, "inbox")) ? readdirSync(join(home, "inbox")).filter((n) => n.endsWith(".json")) : []).toHaveLength(0);
  });
});

describe("build:hook toolchain check", () => {
  it("pins a Node version in .node-version", () => {
    expect(readFileSync(join(root, ".node-version"), "utf8").trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it.skipIf(!nodeHasBuildSea)("accepts the running Node and exits early with --check-only", () => {
    const r = spawnSync(process.execPath, ["scripts/build-hook.mjs", "--check-only"], { cwd: root, encoding: "utf8", timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
  });
});
