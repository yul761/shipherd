import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnvelope } from "../src/shared/hook-envelope";
import { tempDir } from "../src/main/test-utils";
import { memoryWriteFromEnvelope } from "../src/shared/memory-write";
import { buildEnvelope, inboxDir, wanted, writeEnvelope } from "./shipherd-hook";

describe("shipherd-hook", () => {
  it("wraps valid JSON with ticket and session from env", () => {
    const env = buildEnvelope('{"hook_event_name":"Stop","session_id":"s1"}', { SHIPHERD_TICKET: "PROJ-1", SHIPHERD_SESSION: "s0" }, 42);
    expect(env).toEqual({ v: 1, receivedAt: 42, ticket: "PROJ-1", shipherdSession: "s0", payload: { hook_event_name: "Stop", session_id: "s1" } });
  });

  it("trims an Agent PostToolUse payload to description and subagent_type", () => {
    const raw = JSON.stringify({
      hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Agent", tool_use_id: "tu1", cwd: "/w", transcript_path: "/t",
      tool_input: { description: "d".repeat(500), subagent_type: "code-reviewer", prompt: "p".repeat(1000) },
      tool_response: { content: "x".repeat(1_000_000) },
    });
    const env = buildEnvelope(raw, {}, 1);
    expect(JSON.stringify(env).length).toBeLessThan(2048);
    expect(env.payload).toEqual({
      hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Agent", tool_use_id: "tu1", cwd: "/w",
      tool_input: { description: "d".repeat(200), subagent_type: "code-reviewer" },
    });
    const task = buildEnvelope(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Task", tool_input: { description: "x" }, tool_response: "y" }), {}, 1);
    expect(task.payload).toMatchObject({ tool_name: "Task", tool_input: { description: "x", subagent_type: null } });
    expect((task.payload as Record<string, unknown>).tool_response).toBeUndefined();
  });

  it("trims a feature-memory remember to the text and consolidate flag (BTL-245)", () => {
    const raw = JSON.stringify({
      hook_event_name: "PostToolUse", session_id: "s1", tool_name: "mcp__shipherd-feature__remember", cwd: "/w",
      tool_input: { text: "t".repeat(5000), consolidate: true }, tool_response: { content: "x".repeat(100_000) },
    });
    const env = buildEnvelope(raw, {}, 1);
    expect(env.payload).toEqual({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "mcp__shipherd-feature__remember", tool_input: { text: "t".repeat(4000), consolidate: true } });
    expect(wanted(env)).toBe(true);
  });

  it("keeps remember / forget of all three memory servers, with the superseded note and the forgotten factKey (BTL-280)", () => {
    const post = (tool: string, input: unknown, response: unknown) =>
      buildEnvelope(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: tool, tool_input: input, tool_response: response }), { SHIPHERD_SESSION: "b1" }, 7);
    // MCP 的工具结果是 content 数组，里面是 StateCore 回的 JSON 文本。
    const remembered = post("mcp__shipherd-memory__remember", { text: "用 pnpm" }, [{ type: "text", text: JSON.stringify({ ok: true, superseded: "用 npm", noise: "x".repeat(50_000) }) }]);
    expect(JSON.stringify(remembered).length).toBeLessThan(1024);
    expect(memoryWriteFromEnvelope(remembered)).toEqual({ server: "shipherd-memory", op: "remember", author: "b1", text: "用 pnpm", consolidate: false, superseded: "用 npm", at: 7 });
    const plain = post("mcp__shipherd-workspace__remember", { text: "a" }, { content: [{ type: "text", text: "{\"ok\":true}" }] });
    expect(memoryWriteFromEnvelope(plain)).toMatchObject({ server: "shipherd-workspace", superseded: null });
    const forgot = post("mcp__shipherd-feature__forget", { factKey: "k1" }, [{ type: "text", text: "{}" }]);
    expect(memoryWriteFromEnvelope(forgot)).toEqual({ server: "shipherd-feature", op: "forget", author: "b1", factKey: "k1", at: 7 });
    // 别的 server 的同名工具不算。
    expect(memoryWriteFromEnvelope(post("mcp__statecore__remember", { text: "a" }, null))).toBeNull();
  });

  it("keeps only git push / gh pr create Bash calls, trimmed to the command, cwd and printed PR links", () => {
    const bash = (command: string, stdout = "") =>
      buildEnvelope(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash", tool_use_id: "tu", cwd: "/w", tool_input: { command, description: "d" }, tool_response: { stdout, stderr: "secret".repeat(10) } }), { SHIPHERD_SESSION: "b1" }, 1);
    expect(wanted(bash("ls -la"))).toBe(false);
    expect(wanted(bash("git status && npm test"))).toBe(false);
    const push = bash("cd /wt && git push -u origin feat/x");
    expect(wanted(push)).toBe(true);
    expect(push.payload).toEqual({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash", tool_use_id: "tu", cwd: "/w", tool_input: { command: "cd /wt && git push -u origin feat/x" }, ship: [{ kind: "push", dir: "/wt", branch: "feat/x" }], pr_urls: [] });
    // 提交信息很长：在截断之前解析，推送照样认得出。
    const long = bash(`git commit -m "$(cat <<'EOF'\n${"x".repeat(2100)}\nEOF\n)" && git push -u origin feat/long`);
    expect(wanted(long)).toBe(true);
    expect((long.payload as { ship: unknown[] }).ship).toEqual([{ kind: "push", dir: null, branch: "feat/long" }]);
    expect((long.payload as { tool_input: { command: string } }).tool_input.command).toHaveLength(2000);
    // 失败的命令：输出在 error 里。
    const failed = buildEnvelope(JSON.stringify({ hook_event_name: "PostToolUseFailure", session_id: "s1", tool_name: "Bash", cwd: "/w", tool_input: { command: "git push -u origin feat/x && gh pr create --fill" }, error: "https://github.com/o/r/pull/9\nalready exists" }), {}, 1);
    expect(wanted(failed)).toBe(true);
    expect((failed.payload as { pr_urls: string[] }).pr_urls).toEqual(["https://github.com/o/r/pull/9"]);
    // 只推送的不带链接。
    expect((bash("git push", "https://github.com/o/r/pull/3").payload as { pr_urls: string[] }).pr_urls).toEqual([]);
    const pr = bash("gh pr create --fill", "Creating pull request\nhttps://github.com/o/r/pull/34\n");
    expect(wanted(pr)).toBe(true);
    expect((pr.payload as { pr_urls: string[] }).pr_urls).toEqual(["https://github.com/o/r/pull/34"]);
    expect(JSON.stringify(pr.payload)).not.toContain("secret");
    // gh pr close / merge / reopen（BTL-270）：也写，带上解析出来的 PR，主进程马上重读。
    const closed = bash("gh pr close 12 -c 'not needed'", "✓ Closed pull request o/r#12");
    expect(wanted(closed)).toBe(true);
    expect(closed.payload).toMatchObject({ ship: [], pr_state: [{ action: "close", dir: null, pr: "12", repo: null }] });
    expect(wanted(bash("gh pr view 12"))).toBe(false);
    // 别的事件照旧都写。
    expect(wanted(buildEnvelope('{"hook_event_name":"Stop","session_id":"s1"}', {}, 1))).toBe(true);
  });

  it("passes a non-Agent, non-Bash PostToolUse payload through unchanged", () => {
    const payload = { hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Skill", tool_input: { skill: "x" }, tool_response: { stdout: "x" } };
    expect(buildEnvelope(JSON.stringify(payload), {}, 1).payload).toEqual(payload);
  });

  it("keeps a truncated raw copy when stdin is not JSON", () => {
    const env = buildEnvelope("x".repeat(20_000), { SHIPHERD_TICKET: "  " }, 1);
    expect(env.payload).toBeNull();
    expect(env.ticket).toBeNull();
    expect(env.parseError).toBeTruthy();
    expect(env.raw).toHaveLength(10_000);
  });

  it("writes atomically into the inbox and round-trips through parseEnvelope", () => {
    const dir = join(tempDir(), "inbox");
    const env = buildEnvelope('{"a":1}', {}, 1234567890123);
    const file = writeEnvelope(dir, env);
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^1234567890123-\d+-[0-9a-f]+\.json$/);
    expect(parseEnvelope(readFileSync(file, "utf8"))).toEqual(env);
  });

  it("resolves the inbox from SHIPHERD_HOME or the home directory", () => {
    expect(inboxDir({ SHIPHERD_HOME: "/b" }, "/h")).toBe(join("/b", "inbox"));
    expect(inboxDir({}, "/h")).toBe(join("/h", ".shipherd", "inbox"));
  });

  it("parseEnvelope rejects foreign JSON", () => {
    expect(parseEnvelope('{"v":2}')).toBeNull();
    expect(parseEnvelope("not json")).toBeNull();
  });

  it("expands ~ in SHIPHERD_HOME like the app does", () => {
    expect(inboxDir({ SHIPHERD_HOME: "~/b" }, "/h")).toBe(join("/h", "b", "inbox"));
  });

  it("removes its temporary file when the rename fails", () => {
    const dir = join(tempDir(), "inbox");
    const env = buildEnvelope("{}", {}, 1);
    expect(() =>
      writeEnvelope(dir, env, () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }),
    ).toThrow("EPERM");
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });
});
