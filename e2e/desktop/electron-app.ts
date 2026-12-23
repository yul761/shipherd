import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * macOS：在主进程里改激活策略太晚，系统按 Info.plist 起应用，Dock 里会先冒出图标。e2e 用一份 LSUIElement=1 的
 * Electron 副本（APFS 克隆，几乎不占空间），原来那份不动。放在 node_modules/.cache 里，按 Electron 版本分。
 * 返回副本里的可执行文件；并行的 worker 同时调也只会有一份（先写进临时目录再改名）。
 */
export function backgroundBundle(executable: string, cacheDir: string): string {
  const app = resolve(executable, "../../..");
  const copy = join(cacheDir, "Electron.app");
  const result = join(copy, "Contents", "MacOS", "Electron");
  if (existsSync(result)) return result;
  mkdirSync(cacheDir, { recursive: true });
  const tmp = mkdtempSync(join(cacheDir, ".tmp-"));
  try {
    // -c 是 APFS 克隆，-R 保留框架里的相对链接。
    execFileSync("cp", ["-c", "-R", app, join(tmp, "Electron.app")]);
    execFileSync("plutil", ["-replace", "LSUIElement", "-bool", "true", join(tmp, "Electron.app", "Contents", "Info.plist")]);
    try {
      renameSync(join(tmp, "Electron.app"), copy);
    } catch (e) {
      if (!existsSync(result)) throw e;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return result;
}

/** electron.launch 的 executablePath：macOS 上用后台副本，别的平台用默认的（undefined）。 */
export function e2eExecutable(root: string): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const electron = join(root, "node_modules", "electron");
  // path.txt 是 electron 包自己记的可执行文件位置；还没下载过就先下载（和它的 index.js 一样）。
  if (!existsSync(join(electron, "path.txt"))) execFileSync(process.execPath, [join(electron, "install.js")], { stdio: "inherit" });
  const executable = join(electron, "dist", readFileSync(join(electron, "path.txt"), "utf8").trim());
  if (!existsSync(executable)) execFileSync(process.execPath, [join(electron, "install.js")], { stdio: "inherit" });
  const { version } = JSON.parse(readFileSync(join(electron, "package.json"), "utf8")) as { version: string };
  return backgroundBundle(executable, join(root, "node_modules", ".cache", "shipherd-e2e", version));
}
