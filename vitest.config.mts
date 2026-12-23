import { configDefaults, defineConfig } from "vitest/config";

const base = {
  environment: "node",
  passWithNoTests: true,
  // Windows runners spawn git / open StateCore several times slower; the 5 s default timed out tests there
  // that pass in about 1 s on macOS.
  testTimeout: process.platform === "win32" ? 30_000 : 5_000,
  // git ≥ 2.47 starts a detached `git maintenance run --auto` after every commit / merge / rebase / fetch: one extra
  // process per call (expensive on Windows), still touching .git after the command returned. A fixture template
  // copied right after its last commit then races it (cpSync ENOENT under .git/objects on macOS CI, BTL-240).
  // Tests' repos are tiny and short-lived, so switch auto maintenance off for every git the tests spawn.
  env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false" },
} as const;

// SHIPHERD_UNIT_EXCLUDE（BTL-281）：逗号分隔的 glob，从 unit 里再去掉这些文件。CI 在 Windows 的 PR 上用它跳过 git 很重的
// stack-service*.test.ts（那边每个 git 进程约 80ms，这几个文件要二十多分钟），push 到 main 也跳过，只在 nightly 和手动跑。vitest 的 --exclude
// 管不到 projects 里各自写的 exclude，所以走环境变量。
const extraExclude = (process.env.SHIPHERD_UNIT_EXCLUDE ?? "").split(",").map((g) => g.trim()).filter(Boolean);

export default defineConfig({
  test: {
    // *.timing.test.ts measure time (secrets, dedupe: how it grows with the input, via src/main/testing/timing-growth.ts; brain-search: a p95). Run alongside the other files the machine
    // is busy and times double, so they get their own project: groupOrder 1 starts it only after "unit" has finished,
    // with a single worker. (No `extends: true`: it would concatenate the include lists.)
    projects: [
      {
        test: {
          ...base,
          name: "unit",
          include: ["src/**/*.test.ts", "hook/**/*.test.ts", "memory-mcp/**/*.test.ts", "e2e/demo/*.test.ts", "e2e/desktop/*.test.ts"],
          exclude: [...configDefaults.exclude, "**/*.timing.test.ts", ...extraExclude],
        },
      },
      {
        test: { ...base, name: "timing", include: ["src/**/*.timing.test.ts"], sequence: { groupOrder: 1 }, maxWorkers: 1, testTimeout: 60_000 },
      },
    ],
  },
});
