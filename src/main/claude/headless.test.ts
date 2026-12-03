import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir, waitForFile, waitUntilDead, writeFakeClaude } from "../test-utils";
import { PROBE_ARGS } from "./mcp-probe";
import { forkedFrom, runStart } from "../../shared/run-cost";
import { headlessArgs, isRateLimited, killTree, needsUserMcp, parseClaudeJson, runHeadless, SETTING_SOURCES_ARGS, unsafeCmdArg } from "./headless";

const env = () => ({ ...process.env }) as Record<string, string>;

/** 验证记录 V1：真实 claude 2.1.306 的 --output-format json 输出（去掉了 usage 等字段）。 */
const OBSERVED = {
  type: "result", subtype: "success", is_error: false, api_error_status: null, num_turns: 2, stop_reason: "tool_use",
  session_id: "a861b9bd-25a8-481b-a01a-3fca83dd069f", total_cost_usd: 0.23302, permission_denials: [],
  result: '{"word":"hello","count":3}', structured_output: { word: "hello", count: 3 }, terminal_reason: "completed",
};

describe("headlessArgs", () => {
  it("adds --mcp-config files before the variadic tool lists", () => {
    const args = headlessArgs({ schema: "{}", allowedTools: ["Read"], mcpConfigs: ["/r/.mcp.json", "/b/mcp/local.json"] });
    const i = args.indexOf("--mcp-config");
    expect(args.slice(i, i + 3)).toEqual(["--mcp-config", "/r/.mcp.json", "/b/mcp/local.json"]);
    expect(args[i + 3]).toBe("--disallowedTools");
    expect(headlessArgs({ schema: "{}", allowedTools: ["Read"], mcpConfigs: [] })).not.toContain("--mcp-config");
  });

  it("omits --allowedTools when the list is empty (a variadic flag with no value is a CLI error)", () => {
    const args = headlessArgs({ schema: "{}", allowedTools: [] });
    expect(args).not.toContain("--allowedTools");
    expect(args.slice(-4)).toEqual(["--disallowedTools", "Edit", "Write", "NotebookEdit"]);
  });

  it("resumes as a non-persistent, read-only fork and never carries the prompt", () => {
    expect(headlessArgs({ schema: '{"type":"object"}', resumeSessionId: "s-1", allowedTools: ["Read", "Bash(git status)"] })).toEqual([
      "-p", "--output-format", "json", "--json-schema", '{"type":"object"}', "--no-session-persistence", "--permission-mode", "dontAsk",
      "--setting-sources", "user", "--settings", '{"disableAllHooks":true}', "--strict-mcp-config",
      "--resume", "s-1", "--fork-session",
      "--disallowedTools", "Edit", "Write", "NotebookEdit",
      "--allowedTools", "Read", "Bash(git status)",
    ]);
  });

  it("restricts setting sources to user so repo-controlled allow rules are not inherited", () => {
    const args = headlessArgs({ schema: "{}", allowedTools: ["Read"] });
    const i = args.indexOf("--setting-sources");
    expect(args.slice(i, i + 2)).toEqual(["--setting-sources", "user"]);
    expect(i).toBeLessThan(args.indexOf("--allowedTools"));
    expect(PROBE_ARGS.slice(PROBE_ARGS.indexOf("--setting-sources"), PROBE_ARGS.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "user"]);
  });

  it("turns off user and plugin hooks: the main process drops headless hook envelopes anyway (BTL-291)", () => {
    for (const o of [{ schema: "{}", allowedTools: [] }, { schema: "{}", allowedTools: ["mcp__jira__get_issue"], resumeSessionId: "s-1" }]) {
      const args = headlessArgs(o);
      const i = args.indexOf("--settings");
      expect(args.slice(i, i + 2)).toEqual(["--settings", '{"disableAllHooks":true}']);
      expect(JSON.parse(args[i + 1]!)).toEqual({ disableAllHooks: true });
      // --settings 只能出现一次，而且得在可变参数之前。
      expect(args.filter((a) => a === "--settings")).toHaveLength(1);
      expect(i).toBeLessThan(args.indexOf("--disallowedTools"));
    }
    // 不改 SETTING_SOURCES_ARGS：分叉也用它，分叉要留着只读 hook。
    expect(SETTING_SOURCES_ARGS).toEqual(["--setting-sources", "user"]);
  });

  it("loads only Shipherd's own --mcp-config servers unless a tracker MCP tool is allowed (BTL-291)", () => {
    const plain = headlessArgs({ schema: "{}", allowedTools: ["Read", "Grep"], mcpConfigs: ["/r/.mcp.json"] });
    expect(plain).toContain("--strict-mcp-config");
    // 布尔参数放在可变的 --mcp-config 之前，不会被当成配置文件。
    expect(plain.indexOf("--strict-mcp-config")).toBeLessThan(plain.indexOf("--mcp-config"));
    expect(headlessArgs({ schema: "{}", allowedTools: [] })).toContain("--strict-mcp-config");
    // tracker 工具（mcp__<server>__…）来自用户级 MCP：这类运行照旧加载它们。
    const tracker = headlessArgs({ schema: "{}", allowedTools: ["Read", "mcp__jira__get_issue"], resumeSessionId: "s-1", mcpConfigs: ["/r/.mcp.json"] });
    expect(tracker).not.toContain("--strict-mcp-config");
    expect(tracker).toContain("--settings");
    expect(needsUserMcp(["Read", "Bash(gh pr view:*)"])).toBe(false);
    expect(needsUserMcp(["mcp__claude_ai_Linear__list_issues"])).toBe(true);
  });

  it("keeps a valid --resume --fork-session combination with the new flags", () => {
    const args = headlessArgs({ schema: "{}", resumeSessionId: "s-9", allowedTools: ["Read"], addDirs: ["/r/b"], mcpConfigs: ["/m.json"], model: "haiku" });
    const r = args.indexOf("--resume");
    expect(args.slice(r, r + 3)).toEqual(["--resume", "s-9", "--fork-session"]);
    // 每个带值的 flag 后面都跟着自己的值，没有被新参数插断。
    for (const [flag, value] of [["--settings", '{"disableAllHooks":true}'], ["--add-dir", "/r/b"], ["--mcp-config", "/m.json"], ["--model", "haiku"]]) {
      expect(args[args.indexOf(flag!) + 1]).toBe(value);
    }
    expect(args.slice(-2)).toEqual(["--allowedTools", "Read"]);
    expect(forkedFrom(args)).toBe("s-9");
    expect(runStart(args)).toBe("forked");
  });

  it("probes MCP tools with hooks off but with the user's MCP servers (that is what it lists)", () => {
    expect(PROBE_ARGS).toContain("--settings");
    expect(PROBE_ARGS[PROBE_ARGS.indexOf("--settings") + 1]).toBe('{"disableAllHooks":true}');
    expect(PROBE_ARGS).not.toContain("--strict-mcp-config");
  });

  it("passes --model to headless args", () => {
    const args = headlessArgs({ schema: "{}", allowedTools: [], model: "haiku" });
    expect(args).toContain("--model");
    expect(args.slice(0, 3)).toEqual(["-p", "--model", "haiku"]);
    expect(headlessArgs({ schema: "{}", allowedTools: ["Read"], model: "haiku" }).slice(-2)).toEqual(["--allowedTools", "Read"]);
    expect(headlessArgs({ schema: "{}", allowedTools: [] })).not.toContain("--model");
  });

  it("omits the resume flags for a fresh run", () => {
    const args = headlessArgs({ schema: "{}", allowedTools: ["Read"] });
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("--fork-session");
  });
});

describe("parseClaudeJson", () => {
  it("reads the observed result shape", () => {
    expect(parseClaudeJson(`${JSON.stringify(OBSERVED)}\n`)).toEqual({
      sessionId: "a861b9bd-25a8-481b-a01a-3fca83dd069f", isError: false, subtype: "success", resultText: '{"word":"hello","count":3}',
      structured: { word: "hello", count: 3 }, permissionDenials: [], apiErrorStatus: null, costUsd: 0.23302,
      usage: null, model: null, durationMs: null, usageRaw: null, modelUsage: null,
    });
  });

  it("parses usage and model from the result object", () => {
    const r = parseClaudeJson(JSON.stringify({
      ...OBSERVED,
      usage: { input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 11, output_tokens: 6, cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 } },
      modelUsage: { "claude-sonnet-5-5": {} },
    }));
    expect(r?.usage).toEqual({ input: 2, cacheWrite5m: 10, cacheWrite1h: 20, cacheRead: 11, output: 6 });
    expect(r?.model).toBe("claude-sonnet-5-5");
  });

  // 续 session 时 modelUsage 是累计的：第一个键是那个 session 最早用的模型，不一定是这一轮的。
  describe("model is this run's own, not the first key of the cumulative modelUsage", () => {
    const usage = { input_tokens: 2, cache_creation_input_tokens: 63, cache_read_input_tokens: 25701, output_tokens: 3 };
    const big = { inputTokens: 9000, outputTokens: 9000, cacheReadInputTokens: 900_000, cacheCreationInputTokens: 90_000, costUSD: 1 };
    const fork = ["-p", "--resume", "dev-1", "--fork-session"];
    it("the one model whose running totals can hold this run's usage", () => {
      const modelUsage = { "claude-haiku-5-5": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 10, cacheCreationInputTokens: 0, costUSD: 0.001 }, "claude-opus-5-5": big };
      expect(parseClaudeJson(JSON.stringify({ ...OBSERVED, usage, modelUsage }), fork)?.model).toBe("claude-opus-5-5");
    });
    it("several could: the --model this run was started with picks one (an alias works)", () => {
      const modelUsage = { "claude-haiku-5-5": big, "claude-opus-5-5": big };
      expect(parseClaudeJson(JSON.stringify({ ...OBSERVED, usage, modelUsage }), [...fork, "--model", "opus"])?.model).toBe("claude-opus-5-5");
      expect(parseClaudeJson(JSON.stringify({ ...OBSERVED, usage, modelUsage }), [...fork, "--model", "claude-opus-5-5[1m]"])?.model).toBe("claude-opus-5-5");
    });
    it("a resumed run that can't tell → null, not a guess", () => {
      const modelUsage = { "claude-haiku-5-5": big, "claude-opus-5-5": big };
      expect(parseClaudeJson(JSON.stringify({ ...OBSERVED, usage, modelUsage }), fork)?.model).toBeNull();
    });
    it("a fresh run that can't tell: every model in it is this run's, so the costliest", () => {
      const modelUsage = { "claude-haiku-5-5": { ...big, costUSD: 0.2 }, "claude-opus-5-5": big };
      expect(parseClaudeJson(JSON.stringify({ ...OBSERVED, usage, modelUsage }), ["-p"])?.model).toBe("claude-opus-5-5");
    });
  });

  it("keeps the raw usage and the cumulative modelUsage so a run's share of the total can be worked out", () => {
    const usage = { input_tokens: 2, cache_creation_input_tokens: 10649, cache_read_input_tokens: 15039, output_tokens: 3 };
    const modelUsage = { "claude-haiku-5": { inputTokens: 4, outputTokens: 6, cacheReadInputTokens: 26881, cacheCreationEphemeral1hInputTokens: 24369, costUSD: 0.00514601 } };
    const r = parseClaudeJson(JSON.stringify({ ...OBSERVED, usage, modelUsage }));
    expect(r?.usageRaw).toEqual(usage);
    expect(r?.modelUsage).toEqual(modelUsage);
  });

  it("lists denied tools, accepts a message array, rejects garbage", () => {
    const denied = { ...OBSERVED, permission_denials: [{ tool_name: "Write", tool_use_id: "toolu_1", tool_input: { file_path: "/x/fork.txt", content: "x" } }] };
    expect(parseClaudeJson(JSON.stringify(denied))?.permissionDenials).toEqual(["Write"]);
    expect(parseClaudeJson(JSON.stringify([{ type: "system", subtype: "init" }, OBSERVED]))?.sessionId).toBe(OBSERVED.session_id);
    expect(parseClaudeJson("not json")).toBeNull();
    expect(parseClaudeJson(JSON.stringify({ type: "assistant" }))).toBeNull();
  });

  it("recognises rate limiting from the status or the text", () => {
    const base = parseClaudeJson(JSON.stringify(OBSERVED))!;
    expect(isRateLimited({ ...base, apiErrorStatus: 429 }, "")).toBe(true);
    expect(isRateLimited(null, "Claude usage limit reached")).toBe(true);
    expect(isRateLimited({ ...base, resultText: "Prompt is too long" }, "")).toBe(false);
    // stderr 里的数字（行号、端口）不算；只有 api_error_status 或 “API Error: 429/529” 才看状态码。
    expect(isRateLimited(null, "warning: config.ts:429: deprecated option")).toBe(false);
    expect(isRateLimited({ ...base, resultText: "API Error: 529 Overloaded" }, "")).toBe(true);
  });
});

describe("runHeadless failure detail", () => {
  const run = (body: string) => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, body);
    return runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env() });
  };

  it("a JSON is_error usage-limit result is rate_limited with limit and resetsAt", async () => {
    const epoch = Math.floor(Date.now() / 1000) + 3600;
    const out = await run(`emit({ type: "result", is_error: true, result: "Claude AI usage limit reached|${epoch}" }); process.exitCode = 1;`);
    expect(out).toMatchObject({ ok: false, reason: "rate_limited", limit: { kind: "usage_limit", resetsAt: epoch * 1000 } });
  });

  it("model unavailable is its own reason", async () => {
    const out = await run('emit({ type: "result", is_error: true, result: "There\'s an issue with the selected model (x). It may not exist or you may not have access to it." }); process.exitCode = 1;');
    expect(out).toMatchObject({ ok: false, reason: "model_unavailable", limit: { kind: "model_unavailable" } });
  });

  it("failure keeps the last 8192 chars of stderr", async () => {
    const out = await run('process.stderr.write("a".repeat(10000) + "b".repeat(10000)); process.exit(2);');
    if (out.ok) throw new Error("expected failure");
    expect(out.stderr).toBe("b".repeat(8192));
  });

  it("durationMs comes from duration_ms", async () => {
    const out = await run('result({ a: 1 }, { duration_ms: 4321 });');
    expect(out).toMatchObject({ ok: true, result: { durationMs: 4321 } });
  });

  it("a 3000-char result text survives intact", async () => {
    const text = "e".repeat(3000);
    const out = await run(`emit({ type: "result", is_error: true, result: ${JSON.stringify(text)} }); process.exitCode = 1;`);
    expect(out).toMatchObject({ ok: false, reason: "claude_error", message: text });
  });

  it("non-JSON exit 1 with stderr stays exit_nonzero", async () => {
    const out = await run('process.stderr.write("something broke"); process.exit(1);');
    expect(out).toMatchObject({ ok: false, reason: "exit_nonzero", limit: null, stderr: "something broke" });
  });

  it("a non-error result that mentions rate limiting is claude_error, not a limit", async () => {
    const out = await run('emit({ type: "result", subtype: "success", is_error: false, result: "{\\"summary\\":\\"add rate limiting to the API\\"}" }); process.exitCode = 1;');
    expect(out).toMatchObject({ ok: false, reason: "claude_error", limit: null });
  });

  it("non-JSON output that is a usage limit is rate_limited", async () => {
    const out = await run('process.stderr.write("Weekly limit reached"); process.exit(1);');
    expect(out).toMatchObject({ ok: false, reason: "rate_limited", limit: { kind: "usage_limit" } });
  });
});

describe("runHeadless with a fake claude executable", () => {
  it("writes the prompt to stdin and passes tricky args through untouched", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, "result({ ok: true });");
    const tricky = ['{"type":"object","properties":{"a":{"type":"string"}}}', "Bash(gh pr view:*)", "张 三 & echo pwned", "100%", "a^b|c"];
    const hostile = '{"d":"a & b > c ^ (x) 100%"}';
    const winCmd = process.platform === "win32";
    const prompt = '多行\n提示 "引号" $HOME %PATH% `x`';
    const out = await runHeadless({ claudePath: fake.path, args: tricky, prompt, cwd: dir, env: env() });
    expect(out).toMatchObject({ ok: true, result: { sessionId: "fork-1", structured: { ok: true } } });
    const refused = await runHeadless({ claudePath: fake.path, args: [...tricky, hostile], prompt, cwd: dir, env: env() });
    if (winCmd) expect(refused).toMatchObject({ ok: false, reason: "spawn_failed" });
    else expect(refused).toMatchObject({ ok: true });
    const [call] = fake.calls();
    expect(call.args).toEqual(tricky);
    expect(call.input).toBe(prompt);
    expect(call.cwd).toBe(dir);
  });

  it("reports invalid JSON on stdout as bad_output", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, 'process.stdout.write("not json");');
    expect(await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env() })).toMatchObject({ ok: false, reason: "bad_output" });
  });

  it("reports a non-zero exit without JSON together with stderr", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, 'process.stderr.write("boom"); process.exit(3);');
    expect(await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env() })).toMatchObject({
      ok: false, reason: "exit_nonzero", message: "boom",
    });
  });

  it("classifies an error result that mentions a rate limit", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(
      dir,
      'emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "x", api_error_status: 429, result: "API Error: 429 rate_limit_error" }); process.exitCode = 1;',
    );
    expect(await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env() })).toMatchObject({
      ok: false, reason: "rate_limited", result: { sessionId: "x" },
    });
  });

  it("kills a run that exceeds the timeout", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, "setTimeout(() => result({ late: true }), 30000);");
    const started = Date.now();
    const out = await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env(), timeoutMs: 300 });
    expect(out).toMatchObject({ ok: false, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);

  it("reports a missing executable as spawn_failed", async () => {
    const dir = tempDir();
    expect(await runHeadless({ claudePath: `${dir}/missing-claude`, args: [], prompt: "x", cwd: dir, env: env() })).toMatchObject({
      ok: false, reason: "spawn_failed",
    });
  });

  it("settles on timeout even when a grandchild holds stderr, and kills the grandchild", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const pidFile = join(dir, "gc.pid");
    const fake = writeFakeClaude(
      dir,
      `const gc = require("node:child_process").spawn("sleep", ["30"], { stdio: ["ignore", "ignore", "inherit"] });
       fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid)); setInterval(() => {}, 1000);`,
    );
    const started = Date.now();
    const out = await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env(), timeoutMs: 2000 });
    expect(out).toMatchObject({ ok: false, reason: "timeout" });
    // 宽松上界：满载时结束可能慢，但不能因为孙进程握着 stderr 而卡住。
    expect(Date.now() - started).toBeLessThan(6000);
    // 孙进程的 pid 文件是子进程写的，不保证已经存在：有界地等它出现。
    const pid = Number(await waitForFile(pidFile, 5000));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    // 孙进程随进程组被杀，给一个短的有界轮询等它真正死掉。
    expect(await waitUntilDead(pid, 2000)).toBe(true);
  }, 15_000);

  it("treats a non-success subtype as claude_error even with is_error false", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, 'emit({ type: "result", subtype: "error_max_turns", is_error: false, session_id: "m", result: "" });');
    expect(await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env() })).toMatchObject({
      ok: false, reason: "claude_error", message: "error_max_turns", result: { sessionId: "m" },
    });
  });

  it("settles once with aborted when the signal fires", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, "setInterval(() => {}, 1000);");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const out = await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env(), signal: ac.signal });
    expect(out).toMatchObject({ ok: false, reason: "aborted" });
    const pre = new AbortController();
    pre.abort();
    expect(await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env(), signal: pre.signal })).toMatchObject({ reason: "aborted" });
  }, 10_000);

  it("the fake claude exits on its own once the process that spawned it dies (final review 2: no orphans)", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const pidFile = join(dir, "fake.pid");
    // 永远不退出的 body，和上面两个测试一样；中间的父进程模拟被打断的测试 worker。
    const fake = writeFakeClaude(dir, "setInterval(() => {}, 1000);");
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(${JSON.stringify(fake.path)}, [], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
         c.stdin.end("x"); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`,
      ],
      { stdio: "ignore" },
    );
    try {
      const pid = Number(await waitForFile(pidFile, 5000));
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      expect(await waitUntilDead(pid, 300)).toBe(false);
      parent.kill("SIGKILL");
      // 看门狗每 500ms 看一次父进程。
      expect(await waitUntilDead(pid, 3000)).toBe(true);
    } finally {
      parent.kill("SIGKILL");
    }
  }, 15_000);

  it("falls back to the last non-empty line when stdout has extra lines", async () => {
    const dir = tempDir();
    const fake = writeFakeClaude(dir, 'process.stdout.write("warning: something\\n"); result({ ok: 1 }); process.stdout.write("\\n");');
    expect(await runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env() })).toMatchObject({ ok: true, result: { structured: { ok: 1 } } });
    expect(parseClaudeJson(`noise\n${JSON.stringify(OBSERVED)}\n\n`)?.sessionId).toBe(OBSERVED.session_id);
  });
});

describe("unsafeCmdArg", () => {
  it("flags quotes combined with cmd metacharacters, only for win32 .cmd/.bat", () => {
    const bad = '{"d":"a & b"}';
    expect(unsafeCmdArg(["ok", bad], "C:\\npm\\claude.cmd", "win32")).toBe(bad);
    expect(unsafeCmdArg([bad], "C:\\x\\claude.BAT", "win32")).toBe(bad);
    expect(unsafeCmdArg(['{"a":1}', "a & b", "100%"], "claude.cmd", "win32")).toBeNull();
    expect(unsafeCmdArg([bad], "claude.exe", "win32")).toBeNull();
    expect(unsafeCmdArg([bad], "/usr/bin/claude.cmd", "darwin")).toBeNull();
  });
});

describe("killTree", () => {
  it.skipIf(process.platform === "win32")("kills at once when the app is quitting, even a child that ignores SIGTERM", async () => {
    const child = spawn("/bin/sh", ["-c", 'trap "" TERM; sleep 30'], { detached: true, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    killTree(child, true);
    expect(await waitUntilDead(child.pid!, 1500)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it.skipIf(process.platform === "win32")("a cancelled run kills at once, even a claude that ignores SIGTERM", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "pid");
    const fake = writeFakeClaude(dir, `process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const ac = new AbortController();
    const run = runHeadless({ claudePath: fake.path, args: [], prompt: "x", cwd: dir, env: env(), signal: ac.signal });
    const pid = Number(await waitForFile(pidFile, 5000));
    ac.abort();
    expect(await run).toMatchObject({ ok: false, reason: "aborted" });
    expect(await waitUntilDead(pid, 1000)).toBe(true);
  }, 10_000);
});
