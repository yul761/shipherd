import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { makeRepo, tempDir } from "../src/main/test-utils";
import { CHECKS_SNAPSHOT_VERSION, type CheckSnapshot } from "../src/shared/checks";
import { GATE_VERSION } from "../src/shared/gate";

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

/** 一个仓库（origin 指向 acme/web），开着检查；push 前检查是 `exit 1` 的强制命令。 */
function pushCheckHome(command = "echo 2 tests failed; exit 1"): { home: string; repo: string } {
  const home = tempDir("shipherd-home-");
  const repo = makeRepo();
  execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/web.git"], { cwd: repo });
  const snap: CheckSnapshot = {
    v: CHECKS_SNAPSHOT_VERSION, generatedAt: 1, enabled: true, editTimeoutMs: 8000, pushTimeoutMs: 60_000, ticketPattern: "[A-Z]+-\\d+",
    strings: { failHeader: 'check "{name}" failed: {where}', shadowTag: " (trial)", warnTag: " (warning)", blockFooter: "FOOTER", pushHeader: "PUSH BLOCKED" },
    global: [],
    repos: { "acme/web": [{ id: 1, key: "ck_1", type: "run_command", name: "tests", params: { command, stage: "push" }, globs: [], excludeGlobs: [], severity: "block", mode: "enforce", message: "Fix the tests." }] },
  };
  mkdirSync(join(home, "checks"), { recursive: true });
  writeFileSync(join(home, "checks", "snapshot.json"), JSON.stringify(snap));
  return { home, repo };
}

/** 主进程那一侧的合并闸门：alive.json 指着这个测试进程，每个 pre 请求都回 deny。 */
function denyingGate(home: string, reason: string): () => void {
  mkdirSync(join(home, "gate", "requests"), { recursive: true });
  mkdirSync(join(home, "gate", "results"), { recursive: true });
  writeFileSync(join(home, "gate", "alive.json"), JSON.stringify({ pid: process.pid }));
  const timer = setInterval(() => {
    for (const name of readdirSync(join(home, "gate", "requests")).filter((n) => n.endsWith(".json"))) {
      const req = JSON.parse(readFileSync(join(home, "gate", "requests", name), "utf8")) as { phase: string };
      if (req.phase === "pre" && !existsSync(join(home, "gate", "results", name))) {
        writeFileSync(join(home, "gate", "results", name), JSON.stringify({ v: GATE_VERSION, decision: "deny", reason }));
        writeFileSync(join(home, "gate-answered"), "");
      }
    }
  }, 20);
  return () => clearInterval(timer);
}

/** 不阻塞事件循环地跑 hook（闸门的回答要在测试进程里写）。onSpawn 拿到子进程（比如之后发信号）。 */
function runHook(args: string[], input: string, env: NodeJS.ProcessEnv, onSpawn?: (c: ReturnType<typeof spawn>) => void): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [bundle, ...args], { env, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    c.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    c.on("error", reject);
    c.on("close", (status) => resolve({ status, stdout }));
    c.stdin.end(input);
    onSpawn?.(c);
  });
}

describe("shipherd-hook entry combined modes (BTL-292)", () => {
  const pre = (cwd: string, command: string) => JSON.stringify({ hook_event_name: "PreToolUse", session_id: "cc", cwd, tool_name: "Bash", tool_input: { command } });
  const reasonOf = (stdout: string) => {
    const h = JSON.parse(stdout).hookSpecificOutput;
    expect(h.permissionDecision).toBe("deny");
    return h.permissionDecisionReason as string;
  };

  it("gate+check-push blocks when only the push check blocks, like check-push alone", async () => {
    const { home, repo } = pushCheckHome();
    const env = { ...process.env, SHIPHERD_HOME: home, SHIPHERD_SESSION: "s1" };
    for (const args of [["gate+check-push", "--budget-ms", "60000"], ["check-push", "--budget-ms", "60000"]]) {
      const r = await runHook(args, pre(repo, "git push origin HEAD"), env);
      expect(r.status).toBe(0);
      expect(reasonOf(r.stdout), args[0]).toMatch(/PUSH BLOCKED[\s\S]*2 tests failed/);
    }
  }, 30_000);

  it("gate+check-push blocks when only the merge gate blocks, like gate alone", async () => {
    const home = tempDir();
    const stop = denyingGate(home, "wait for DMS-1");
    try {
      for (const mode of ["gate+check-push", "gate"]) {
        const r = await runHook([mode], pre(home, "git merge feat"), { ...process.env, SHIPHERD_HOME: home });
        expect(r.status).toBe(0);
        expect(reasonOf(r.stdout), mode).toBe("wait for DMS-1");
      }
    } finally {
      stop();
    }
  }, 30_000);

  it("gate+check-push keeps both reasons when both block", async () => {
    const { home, repo } = pushCheckHome();
    const stop = denyingGate(home, "wait for DMS-1");
    try {
      const r = await runHook(["gate+check-push", "--budget-ms", "60000"], pre(repo, "git push origin main"), { ...process.env, SHIPHERD_HOME: home, SHIPHERD_SESSION: "s1" });
      expect(r.status).toBe(0);
      const reason = reasonOf(r.stdout);
      expect(reason.startsWith("wait for DMS-1\n\n")).toBe(true);
      expect(reason).toContain("PUSH BLOCKED");
    } finally {
      stop();
    }
  }, 30_000);

  // Windows 上 kill 直接结束进程，信号处理跑不到。
  it.skipIf(process.platform === "win32")("gate+check-push still writes the gate's deny when it is killed during a slow push check", async () => {
    const { home, repo } = pushCheckHome("sleep 30");
    const stop = denyingGate(home, "wait for DMS-1");
    try {
      const run = runHook(["gate+check-push", "--budget-ms", "60000"], pre(repo, "git push origin main"), { ...process.env, SHIPHERD_HOME: home, SHIPHERD_SESSION: "s1" }, (c) => {
        // 闸门回答了以后，push 前检查在跑 sleep 30：这时像 Claude Code 超时那样结束它。
        const timer = setInterval(() => {
          if (existsSync(join(home, "gate-answered"))) {
            clearInterval(timer);
            setTimeout(() => c.kill("SIGTERM"), 500);
          }
        }, 20);
      });
      const r = await run;
      expect(reasonOf(r.stdout)).toBe("wait for DMS-1");
    } finally {
      stop();
    }
  }, 30_000);

  it("gate+check-push says nothing for an ordinary command", async () => {
    const { home, repo } = pushCheckHome();
    const r = await runHook(["gate+check-push", "--budget-ms", "60000"], pre(repo, "pnpm test"), { ...process.env, SHIPHERD_HOME: home, SHIPHERD_SESSION: "s1" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  }, 30_000);

  it("gate+ship releases the gate and records the push, like gate and the bare mode together", async () => {
    for (const modes of [["gate+ship"], ["gate", null]]) {
      const home = tempDir();
      const stop = denyingGate(home, "unused");
      try {
        const input = JSON.stringify({ hook_event_name: "PostToolUseFailure", session_id: "cc", cwd: home, tool_name: "Bash", tool_input: { command: "git push origin main" }, error: "rejected" });
        for (const m of modes) expect((await runHook(m ? [m] : [], input, { ...process.env, SHIPHERD_HOME: home, SHIPHERD_SESSION: "s1" })).status).toBe(0);
        const requests = readdirSync(join(home, "gate", "requests")).filter((n) => n.endsWith(".json"));
        expect(requests.map((n) => JSON.parse(readFileSync(join(home, "gate", "requests", n), "utf8")).phase), String(modes)).toEqual(["post"]);
        const inbox = readdirSync(join(home, "inbox")).filter((n) => n.endsWith(".json"));
        expect(inbox, String(modes)).toHaveLength(1);
        expect(JSON.parse(readFileSync(join(home, "inbox", inbox[0]), "utf8")).payload.ship).toEqual([{ kind: "push", dir: null, branch: "main" }]);
      } finally {
        stop();
      }
    }
  }, 30_000);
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
