import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const indexSource = readFileSync(join(root, "src", "main", "core", "bootstrap.ts"), "utf8");

/** 仓库里的非测试 TypeScript 源文件（相对路径，用 /）。 */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...sources(rel));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(rel);
  }
  return out;
}

/** index.ts 里从 start 开始到同一缩进的结束符（默认 `});`）为止的那一段。 */
function block(start: string, close = "\n  });"): string {
  const from = indexSource.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const end = indexSource.indexOf(close, from);
  expect(end, start).toBeGreaterThan(from);
  return indexSource.slice(from, end);
}

describe("the ticket memory MCP only reaches interactive sessions (P4-R6)", () => {
  it("only index.ts uses mcp-config, and only to hand memoryMcpConfig to SessionService", () => {
    const importers = [...sources("src"), ...sources("memory-mcp")].filter((f) =>
      /from\s+["'][^"']*\/mcp-config["']/.test(readFileSync(join(root, f), "utf8")),
    );
    expect(importers).toEqual(["src/main/core/bootstrap.ts"]);

    // memoryMcpConfig：一处定义、一处传给 SessionService；别的地方（HandoffRunner、MCP 探测、定时任务）都拿不到。
    expect(indexSource.match(/\bmemoryMcpConfig\b/g)).toHaveLength(2);
    expect(block("const sessionService = new SessionService({")).toContain("mcpConfig: memoryMcpConfig,");
  });

  it("every MCP config builder goes through placeMcp, and headless runs get none", () => {
    for (const name of ["memoryMcpConfig", "featureMcpConfig", "shipherdMcpConfig"]) {
      // 每个配置函数都经 placeMcp 决定写到哪。
      expect(block(`const ${name} = (`, "\n  };"), name).toMatch(/return placeMcp\(termId, servers, /);
    }
    expect(indexSource.match(/\bwriteTicketMcpConfig\(/g)).toHaveLength(1);
    expect(block("const memoryMcpConfig =", "\n  };")).toContain("writeTicketMcpConfig(");

    // headless 的路径不带任何 MCP 配置。
    const b = block("const runner = new HandoffRunner({");
    expect(b).not.toMatch(/memoryMcpConfig|mcpConfig:|writeTicketMcpConfig|TICKET_MCP_SUBDIR/);
  });

  it("interactive sessions (ticket, feature, fix all go through mcpSettings) pre-allow ask_user and report (BTL-190 2+3)", () => {
    const at = indexSource.indexOf("mcpSettings: (dirs, sessionId, o) =>");
    expect(at).toBeGreaterThan(0);
    const block = indexSource.slice(at, indexSource.indexOf("checksAbsence,", at));
    expect(block).toContain("projectMcpApprovalSettings(");
    expect(block).toContain("allowTools: SESSIONS_AUTO_ALLOW");
  });
});
