import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { missingFromPackage, missingTermHost, readAsarFile } from "../../scripts/verify-package.mjs";
import { afterEach, describe, expect, it } from "vitest";

const WIN_FILES = [
  "win-unpacked/resources/app.asar",
  "win-unpacked/resources/hook/shipherd-hook.exe",
  "win-unpacked/resources/memory-mcp/statecore-mcp.cjs",
  "win-unpacked/resources/memory-mcp/shipherd-sessions-mcp.cjs",
  ...["pty.node", "conpty.node", "conpty_console_list.node", "conpty/conpty.dll", "conpty/OpenConsole.exe", "winpty.dll", "winpty-agent.exe"].map(
    (f) => `win-unpacked/resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/${f}`,
  ),
  // 读进程表的原生模块（BTL-284）：缺了会悄悄退回 PowerShell。
  "win-unpacked/resources/app.asar.unpacked/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node",
  "Shipherd-Setup-1.0.0.exe",
];

/** 按 asar 格式拼一个小包（8 字节头 + JSON 文件表 + 数据区），只放给定的文件。 */
function asar(files: Record<string, string>): Buffer {
  const root: { files: Record<string, unknown> } = { files: {} };
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const parts = path.split("/");
    let dir = root;
    for (const p of parts.slice(0, -1)) dir = (dir.files[p] ??= { files: {} }) as typeof root;
    const data = Buffer.from(text, "utf8");
    dir.files[parts.at(-1)!] = { size: data.length, offset: String(offset) };
    chunks.push(data);
    offset += data.length;
  }
  const json = Buffer.from(JSON.stringify(root), "utf8");
  const pad = (4 - (json.length % 4)) % 4;
  const header = Buffer.alloc(16 + json.length + pad);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(8 + json.length + pad, 4);
  header.writeUInt32LE(4 + json.length + pad, 8);
  header.writeUInt32LE(json.length, 12);
  json.copy(header, 16);
  return Buffer.concat([header, ...chunks]);
}

/** 带着终端宿主入口的 app.asar（BTL-300）。 */
const GOOD_ASAR = asar({
  "out/main/index.js": 'var TERM_HOST_ENTRY = (0, path.join)(__dirname, "./chunks/term-host-entry-590f60f7.js");',
  "out/main/chunks/term-host-entry-590f60f7.js": "require(\"node-pty\")",
});

describe("verify-package (Task 7 carry-over: what the NSIS package must contain)", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  const make = (files: string[], contents = "x") => {
    const dist = mkdtempSync(join(tmpdir(), "shipherd-verify-"));
    dirs.push(dist);
    for (const f of files) {
      mkdirSync(dirname(join(dist, f)), { recursive: true });
      writeFileSync(join(dist, f), f.endsWith("app.asar") ? GOOD_ASAR : contents);
    }
    return dist;
  };

  it("accepts a complete Windows package", () => {
    expect(missingFromPackage("win32", make(WIN_FILES))).toEqual([]);
  });

  it("names the hook, memory MCP and every conpty file that is missing", () => {
    const keep = WIN_FILES.filter((f) => !/shipherd-hook|OpenConsole|statecore-mcp|koffi/.test(f));
    const missing = missingFromPackage("win32", make(keep)).join("\n");
    expect(missing).toContain("koffi.node");
    expect(missing).toContain("shipherd-hook.exe");
    expect(missing).toContain("OpenConsole.exe");
    expect(missing).toContain("statecore-mcp.cjs");
  });

  it("fails when there is no installer", () => {
    const missing = missingFromPackage("win32", make(WIN_FILES.filter((f) => !f.endsWith("Setup-1.0.0.exe"))));
    expect(missing.join("\n")).toContain("NSIS installer");
  });

  it("does not count electron-builder's uninstaller stub or a default-named installer as the installer", () => {
    const files = WIN_FILES.filter((f) => !f.endsWith("Setup-1.0.0.exe"));
    const missing = missingFromPackage("win32", make([...files, "__uninstaller-nsis-shipherd.exe", "Shipherd Setup 1.0.0.exe"]));
    expect(missing.join("\n")).toContain("NSIS installer");
  });

  it("fails on a zero-byte installer", () => {
    const dist = make(WIN_FILES);
    writeFileSync(join(dist, "Shipherd-Setup-1.0.0.exe"), "");
    expect(missingFromPackage("win32", dist).join("\n")).toContain("NSIS installer");
  });

  it("checks a macOS tree found under any mac* directory", () => {
    const res = "mac-universal/Shipherd.app/Contents/Resources";
    const files = [
      `${res}/app.asar`,
      `${res}/hook/shipherd-hook`,
      `${res}/memory-mcp/statecore-mcp.cjs`,
      `${res}/memory-mcp/shipherd-sessions-mcp.cjs`,
      `${res}/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/pty.node`,
      `${res}/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper`,
      "Shipherd-1.0.0.dmg",
    ];
    expect(missingFromPackage("darwin", make(files))).toEqual([]);
    expect(missingFromPackage("darwin", make(files.filter((f) => !f.endsWith("spawn-helper")))).join("\n")).toContain("spawn-helper");
  });

  it("fails when app.asar lacks the terminal host entry the main bundle points at (BTL-300)", () => {
    const dist = make(WIN_FILES);
    const asarPath = join(dist, "win-unpacked/resources/app.asar");
    expect(readAsarFile(asarPath, "out/main/chunks/term-host-entry-590f60f7.js")).toBe('require("node-pty")');
    writeFileSync(asarPath, asar({ "out/main/index.js": 'path.join(__dirname, "./chunks/term-host-entry-590f60f7.js")' }));
    expect(missingFromPackage("win32", dist).join("\n")).toContain("term-host-entry-590f60f7.js");
    writeFileSync(asarPath, asar({ "out/main/index.js": "no host here" }));
    expect(missingTermHost(asarPath)).toContain("does not name the terminal host entry");
    writeFileSync(asarPath, "not an asar");
    expect(missingTermHost(asarPath)).toContain("out/main/index.js");
  });

  it("CLI exits non-zero and lists what is missing", () => {
    const script = fileURLToPath(import.meta.resolve("../../scripts/verify-package.mjs"));
    const bad = spawnSync(process.execPath, [script, make([])], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("missing");
    expect(bad.stderr).toMatch(/shipherd-hook/);
  });
});
