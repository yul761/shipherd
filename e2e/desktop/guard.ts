import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LAUNCHED_ENV } from "./launched";

/**
 * e2e 打扰没打扰用户（BTL-321）：整个测试运行期间持续采样（Playwright globalSetup，返回值是 teardown）。
 * 只看这个工作目录 node_modules 里起的 Electron，违规就让整次运行失败：
 * - front：成了最前面的应用（键盘焦点跟着它走）；
 * - dock：macOS 上是普通应用（Dock 里有图标）；
 * - window：屏幕上有它的不透明窗口（只在 macOS 查得到）。
 * 采样脚本打印：R 开始了；H <次数> 还活着；S <pid> 认出了一个这里起的 Electron；V <种类> <pid> <说明> 违规（同一种同一进程只打一次）。
 */

/** 这么久没有任何输出就当它卡住了（心跳约 10 秒一次）。 */
const SILENT_LIMIT_MS = 30_000;

/**
 * 采样脚本的输出 → 失败原因；null 是通过。脚本没起来、中途死了、卡住了、测试起了应用它却没认出来，都算失败：
 * 坏掉的守卫不能当通过。
 */
export function guardFailure(output: string, stillRunning: boolean, run: { silentMs?: number; launched?: boolean } = {}): string | null {
  const lines = output.split(/\r?\n/);
  const violations = lines.filter((l) => l.startsWith("V "));
  if (violations.length > 0) return `e2e disturbed the desktop (BTL-321):\n${violations.map((l) => `  ${l.slice(2)}`).join("\n")}`;
  if (!lines.includes("R")) return "the desktop guard never started (BTL-321)";
  if (!stillRunning) return "the desktop guard stopped before the tests finished (BTL-321)";
  if ((run.silentMs ?? 0) > SILENT_LIMIT_MS) return "the desktop guard went silent before the tests finished (BTL-321)";
  if (run.launched && !lines.some((l) => l.startsWith("S "))) return "a test launched the app but the desktop guard never saw it: it is not checking anything (BTL-321)";
  return null;
}

const SAMPLERS: Partial<Record<NodeJS.Platform, (script: string, marker: string) => [string, string[]]>> = {
  darwin: (script, marker) => ["osascript", ["-l", "JavaScript", `${script}.mac.js`, marker]],
  win32: (script, marker) => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", `${script}.win.ps1`, marker]],
};

export default async function guard(): Promise<(() => Promise<void>) | void> {
  const sampler = SAMPLERS[process.platform];
  if (!sampler) return;
  const marker = realpathSync.native(join(resolve(__dirname, "../.."), "node_modules"));
  const [command, args] = sampler(join(__dirname, "sample"), marker);
  // fixtures 起应用后在这里留个记号（e2e/desktop/launched.ts），worker 继承这个环境变量。
  const launchedDir = mkdtempSync(join(tmpdir(), "shipherd-e2e-guard-"));
  process.env[LAUNCHED_ENV] = launchedDir;
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let heardAt = Date.now();
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString();
    heardAt = Date.now();
  });
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = new Promise<void>((done) => child.on("exit", () => done()).on("error", () => done()));
  // 等它开始采样再跑测试（Windows 上 Add-Type 编译要几秒）。
  await Promise.race([exited, new Promise<void>((ready) => child.stdout.on("data", () => /^R$/m.test(out) && ready())), new Promise((r) => setTimeout(r, 30_000).unref())]);
  if (!/^R$/m.test(out)) {
    child.kill();
    throw new Error(`${guardFailure(out, false)}\n${err.slice(-2000)}`);
  }
  return async () => {
    const running = child.exitCode === null && child.signalCode === null;
    const silentMs = Date.now() - heardAt;
    const launched = existsSync(join(launchedDir, "launched"));
    child.kill();
    await exited;
    rmSync(launchedDir, { recursive: true, force: true });
    const failure = guardFailure(out, running, { silentMs, launched });
    if (failure) throw new Error(err ? `${failure}\n${err.slice(-2000)}` : failure);
  };
}
