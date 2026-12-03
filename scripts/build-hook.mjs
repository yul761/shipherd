// 把 hook 打成不依赖系统 Node 的单文件可执行程序（Node SEA）。需要支持 --build-sea 的 Node（见 .node-version）。
// 用法：node scripts/build-hook.mjs [--check-only]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

const help = execFileSync(process.execPath, ["--help"], { encoding: "utf8" });
if (!help.includes("--build-sea")) {
  console.error(`build:hook 需要支持 --build-sea 的 Node（当前 ${process.version}）。请换成 .node-version 里写的版本，例如 nvm install 26.3.0 && nvm use 26.3.0，或 fnm use。`);
  process.exit(1);
}
if (process.argv.includes("--check-only")) process.exit(0);

const outDir = "build/hook";
const bundle = `${outDir}/shipherd-hook.cjs`;
const exe = process.platform === "win32" ? `${outDir}/shipherd-hook.exe` : `${outDir}/shipherd-hook`;
mkdirSync(outDir, { recursive: true });

await build({ entryPoints: ["hook/entry.ts"], bundle: true, platform: "node", format: "cjs", target: "node22", outfile: bundle });

// BTL-292：带上 V8 的代码缓存，每次 hook 启动省掉编译整个 bundle。缓存跟着生成它的 node 走（版本、平台、架构），
// 所以每个平台都在自己的机器上打（CI 和 release 的 macos-15 → mac arm64、windows-latest → win x64，没有交叉编译）；
// V8 拒用缓存时只是退回正常编译。代码缓存下动态 import() 用不了：bundle 里出现就直接失败，别让它到运行时才坏。
if (readFileSync(bundle, "utf8").includes("import(")) {
  console.error(`${bundle} 里有动态 import()：SEA 开了 useCodeCache 时它用不了。改成静态 import（esbuild 会打进 bundle）。`);
  process.exit(1);
}
const config = `${outDir}/sea-config.json`;
writeFileSync(config, JSON.stringify({ main: bundle, output: exe, disableExperimentalSEAWarning: true, useCodeCache: true }));
execFileSync(process.execPath, ["--build-sea", config], { stdio: "inherit" });

if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", "--force", exe], { stdio: "inherit" });
console.log(`built ${exe}`);
