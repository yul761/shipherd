// 检查 pnpm dist 的产物真的带上了该带的东西（计划 5 任务 10，承接任务 7 的遗留项）。
// 用法：node scripts/verify-package.mjs [dist 目录]，按当前平台检查 win-unpacked 或 mac-arm64/Shipherd.app 和安装包。
// 缺任何一项就列出来并以非零退出码结束；CI 在 pnpm dist 之后运行它。
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { Buffer } from "node:buffer";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function expectedFiles(platform, resources) {
  const unpacked = join(resources, "app.asar.unpacked", "node_modules", "node-pty");
  const common = [join(resources, "memory-mcp", "statecore-mcp.cjs"), join(resources, "memory-mcp", "shipherd-sessions-mcp.cjs"), join(resources, "app.asar")];
  if (platform === "win32") {
    const pre = join(unpacked, "prebuilds", "win32-x64");
    return [
      ...common,
      join(resources, "hook", "shipherd-hook.exe"),
      // conpty 后端：原生模块、控制台列表模块、以及 conpty/ 里的 conpty.dll 和 OpenConsole.exe；winpty 是旧系统的回退。
      join(pre, "pty.node"),
      join(pre, "conpty.node"),
      join(pre, "conpty_console_list.node"),
      join(pre, "conpty", "conpty.dll"),
      join(pre, "conpty", "OpenConsole.exe"),
      join(pre, "winpty.dll"),
      join(pre, "winpty-agent.exe"),
      // 读进程表、开关 EcoQoS 的 FFI（BTL-284）：缺了不报错，会悄悄退回 PowerShell，所以在这里拦。
      join(resources, "app.asar.unpacked", "node_modules", "@koromix", "koffi-win32-x64", "win32_x64", "koffi.node"),
    ];
  }
  const pre = join(unpacked, "prebuilds", "darwin-arm64");
  return [...common, join(resources, "hook", "shipherd-hook"), join(pre, "pty.node"), join(pre, "spawn-helper")];
}

/** 读 app.asar 里的一个文件（asar 格式：8 字节头、JSON 文件表、数据区）；没有这个文件、读不了都回 null。 */
export function readAsarFile(asarPath, inner) {
  let fd;
  try {
    fd = openSync(asarPath, "r");
    const head = Buffer.alloc(16);
    if (readSync(fd, head, 0, 16, 0) < 16) return null;
    const headerSize = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    const json = Buffer.alloc(jsonLen);
    readSync(fd, json, 0, jsonLen, 16);
    let node = JSON.parse(json.toString("utf8"));
    for (const part of inner.split("/")) {
      node = node?.files?.[part];
      if (!node) return null;
    }
    if (node.files || node.unpacked || typeof node.size !== "number") return null;
    const data = Buffer.alloc(node.size);
    readSync(fd, data, 0, node.size, 8 + headerSize + Number(node.offset));
    return data.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 终端宿主（BTL-300）：主进程的 index.js 里记着宿主入口打包后的相对路径（electron-vite ?modulePath），那个文件必须在 app.asar 里。
 * 缺了的话主进程起不来宿主，终端一个都开不了。回缺的那一项；齐了回 null。
 */
export function missingTermHost(asarPath) {
  const main = readAsarFile(asarPath, "out/main/index.js");
  if (main === null) return `${asarPath}: out/main/index.js`;
  const ref = /["'`]\.\/(chunks\/term-host-entry-[\w-]+\.js)["'`]/.exec(main)?.[1];
  if (!ref) return `${asarPath}: out/main/index.js does not name the terminal host entry (chunks/term-host-entry-*.js)`;
  return readAsarFile(asarPath, `out/main/${ref}`) === null ? `${asarPath}: out/main/${ref} (terminal host entry)` : null;
}

/** 安装包的文件名（electron-builder.yml 的 artifactName），CI 和 release 上传的也是这些。 */
export const INSTALLER = { mac: /^Shipherd-[^ ]+\.(dmg|zip)$/, win: /^Shipherd-Setup-[^ ]+\.exe$/ };

/** 返回缺失项（字符串数组）；空数组表示齐全。 */
export function missingFromPackage(platform, distDir) {
  const mac = platform !== "win32";
  // mac 的目录名随架构变（mac-arm64、mac、mac-universal），按 mac*/Shipherd.app 找。
  const macDir = existsSync(distDir) ? readdirSync(distDir).find((d) => d.startsWith("mac") && existsSync(join(distDir, d, "Shipherd.app"))) : undefined;
  const appDir = mac ? join(distDir, macDir ?? "mac-arm64", "Shipherd.app") : join(distDir, "win-unpacked");
  const resources = mac ? join(appDir, "Contents", "Resources") : join(appDir, "resources");
  const missing = expectedFiles(platform, resources).filter((f) => !existsSync(f));
  const asar = join(resources, "app.asar");
  if (existsSync(asar)) {
    const host = missingTermHost(asar);
    if (host) missing.push(host);
  }
  // 名字与 electron-builder.yml 的 artifactName 一致；Windows 只认安装包，不认 electron-builder 可能留下的 __uninstaller-nsis-*.exe。
  const installers = existsSync(distDir) ? readdirSync(distDir).filter((f) => INSTALLER[mac ? "mac" : "win"].test(f) && statSync(join(distDir, f)).size > 0) : [];
  if (installers.length === 0) missing.push(join(distDir, mac ? "Shipherd-*.dmg / Shipherd-*-mac.zip" : "Shipherd-Setup-*.exe (NSIS installer)"));
  return missing;
}

/**
 * --smoke（Windows；macOS 的在 verify-mac-signing.mjs 里）：跑 win-unpacked/Shipherd.exe --smoke。
 * 主进程里的检查（sqlite、StateCore、node-pty 经 conpty 跑 echo）要打出 pty-ok，核心进程（utilityProcess，BTL-310）里的要打出 core-ok。
 * HOME、APPDATA 指向临时目录，不碰这台机器上的数据。返回问题列表；空数组表示通过。
 */
export function windowsSmoke(distDir) {
  const exe = join(distDir, "win-unpacked", "Shipherd.exe");
  if (!existsSync(exe)) return [`smoke: ${exe} is missing`];
  const scratch = mkdtempSync(join(tmpdir(), "shipherd-smoke-"));
  try {
    const home = join(scratch, "home");
    for (const d of [home, join(home, "AppData", "Roaming"), join(home, "AppData", "Local")]) mkdirSync(d, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") };
    const r = spawnSync(exe, ["--smoke"], { env, encoding: "utf8", timeout: 120_000 });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    if (r.status !== 0 || !/pty-ok/.test(r.stdout ?? "") || !/core-ok/.test(r.stdout ?? "")) return [`smoke: Shipherd.exe --smoke failed (exit ${r.status}, signal ${r.signal}${r.error ? `, ${r.error.message}` : ""}):\n${out}`];
    console.log(`smoke ok:\n${out}`);
    return [];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dist = args.find((a) => !a.startsWith("--")) ?? "dist";
  const missing = missingFromPackage(process.platform, dist);
  if (missing.length > 0) {
    console.error(`package is missing ${missing.length} expected item(s):\n${missing.map((m) => `  ${m}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`package contents ok (${process.platform}, ${dist})`);
  if (args.includes("--smoke") && process.platform === "win32") {
    const problems = windowsSmoke(dist);
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
  }
}
