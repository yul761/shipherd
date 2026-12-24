import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (f: string) => readFileSync(`${root}${f}`, "utf8");

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  if?: string;
  shell?: string;
  env?: Record<string, string>;
}
interface Job {
  "runs-on": string;
  needs?: string | string[];
  if?: string;
  environment?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  name?: string;
  "timeout-minutes"?: number;
  strategy?: { "fail-fast"?: boolean; matrix: { os?: string[]; include?: Array<{ os: string; shard: string; workers: number }> } };
  steps: Step[];
}
interface Workflow {
  concurrency?: { group?: string; "cancel-in-progress": string };
  on: Record<string, { inputs?: Record<string, { type?: string; default?: unknown }> } | null | undefined>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const runs = (job: Job) => job.steps.map((s) => s.run ?? "").filter(Boolean);
/** 第一个 run 里有 cmd 这条命令（后面是空白、分号或结尾）的步骤的下标，多行的 run 也算；没有是 -1。 */
const stepWith = (job: Job, cmd: string) => {
  const re = new RegExp(`(^|[\\s;])${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s;])`, "m");
  return job.steps.findIndex((s) => re.test(s.run ?? ""));
};
const SIGNING_SECRETS = ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY_P8", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"];
const DEVELOPER_ID = "steps.signing.outputs.mode == 'developer-id'";
/** BTL-259：环境 release 的部署策略只放行分支 main 和 v* tag，workflow 里判断「这次能不能签名」用的是同一个条件。 */
const SIGNING_REF = "(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))";

describe("CI workflows (design 1.3, 11)", () => {
  const ci = parse(read(".github/workflows/ci.yml")) as Workflow;
  const release = parse(read(".github/workflows/release.yml")) as Workflow;

  it("tests on macOS and Windows with every check, the E2E suite included", () => {
    // BTL-281：类型检查和 lint 一个 job；单测两个平台各一个；E2E macOS 分 3 片、Windows 一个；都不因为别的失败而取消。
    expect(runs(ci.jobs.check)).toEqual(["pnpm install --frozen-lockfile --ignore-scripts", "pnpm typecheck", "pnpm lint"]);
    const unit = ci.jobs.unit;
    expect(unit.strategy?.matrix.os).toEqual(["macos-15", "windows-latest"]);
    expect(unit.strategy?.["fail-fast"]).toBe(false);
    for (const cmd of ["pnpm install --frozen-lockfile", "pnpm exec install-electron", "pnpm test"]) expect(stepWith(unit, cmd), cmd).toBeGreaterThan(-1);
    const e2e = ci.jobs.e2e;
    expect(e2e.strategy?.["fail-fast"]).toBe(false);
    expect(e2e.strategy?.matrix.include).toEqual([
      { os: "macos-15", shard: "1/3", workers: 2 },
      { os: "macos-15", shard: "2/3", workers: 2 },
      { os: "macos-15", shard: "3/3", workers: 2 },
      { os: "windows-latest", shard: "1/1", workers: 1 },
    ]);
    for (const cmd of ["pnpm install --frozen-lockfile", "pnpm exec install-electron", "pnpm build", "pnpm build:hook", "pnpm e2e:only"]) expect(stepWith(e2e, cmd), cmd).toBeGreaterThan(-1);
    for (const job of [ci.jobs.check, unit, e2e]) {
      expect(job.steps.some((s) => s.uses?.startsWith("actions/setup-node@") && s.with?.["node-version-file"] === ".node-version")).toBe(true);
      expect(job["timeout-minutes"]).toBeGreaterThan(0);
    }
    // 装包、release 的 ci-gate 要等的是 push 到 main 的这次 run：所有检查都过了才打包。手动跑（workflow_dispatch）也打包，PR 上不打。
    expect(ci.jobs.package.needs).toEqual(["check", "unit", "e2e"]);
    expect(ci.jobs.package.if).toBe("github.event_name == 'push' || github.event_name == 'workflow_dispatch'");
  });

  it("runs on pull requests, pushes to main, nightly and by hand, and only the nightly / manual run includes the slow parts (BTL-281)", () => {
    expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push", "schedule", "workflow_dispatch"]);
    expect((ci.on.push as unknown as { branches: string[] }).branches).toEqual(["main"]);
    expect(ci.on.schedule as unknown as Array<{ cron: string }>).toHaveLength(1);
    // Windows 跳过 stack-service*.test.ts，除了 nightly 和手动跑。
    const test = ci.jobs.unit.steps[stepWith(ci.jobs.unit, "if [ \"$TIMING\"")];
    expect(test.shell).toBe("bash");
    expect(test.env?.SHIPHERD_UNIT_EXCLUDE).toBe(
      "${{ runner.os == 'Windows' && github.event_name != 'schedule' && github.event_name != 'workflow_dispatch' && 'src/main/stacks/stack-service.*.test.ts' || '' }}",
    );
    expect(test.run).toContain("pnpm exec vitest run --project unit");
    // pnpm 9 的 `pnpm test` 是它自己的命令，不认 --project 这类选项（CI 上报 Unknown option）：选项不能直接跟在 pnpm test 后面。
    for (const job of Object.values(ci.jobs)) for (const r of runs(job)) expect(r, r).not.toMatch(/pnpm test\s+--?[A-Za-z]/);
    // 排除的 glob 要真的对上拆开后的 stack-service 测试文件（改名了它就悄悄什么都不排除）。
    const stackTests = readdirSync(`${root}src/main/stacks`).filter((n) => /^stack-service\..+\.test\.ts$/.test(n));
    expect(stackTests.length).toBeGreaterThan(1);
    expect(readdirSync(`${root}src/main/stacks`).filter((n) => n.startsWith("stack-service") && n.endsWith(".test.ts"))).toEqual(stackTests);
    // nightly 的 Windows 要跑 stack-service（4.3.0 时 Windows 单测约 33 分钟）。
    expect(ci.jobs.unit["timeout-minutes"]).toBeGreaterThanOrEqual(75);
    // 性能 spec：平时的 e2e 步骤不开；nightly / 手动跑时每个系统单独跑一次，一个 worker，结果总是上传。
    const e2e = ci.jobs.e2e.steps[stepWith(ci.jobs.e2e, "pnpm e2e:only @opts")];
    for (const k of ["SHIPHERD_E2E_PERF", "SHIPHERD_PERF_BENCH"]) expect(e2e.env?.[k], k).toBeUndefined();
    const nightly = "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && startsWith(matrix.shard, '1/')";
    const perf = ci.jobs.e2e.steps.find((s) => s.name === "Perf specs (nightly / manual)") as Step & { if?: string };
    expect(perf.if).toBe(nightly);
    expect(perf.env?.SHIPHERD_E2E_PERF).toBe("1");
    expect(perf.env?.SHIPHERD_PERF_BENCH).toBe("1");
    expect(perf.run).toContain("--workers=1 --output=test-results/perf-run");
    const upload = ci.jobs.e2e.steps.find((s) => s.name === "Upload the perf numbers") as Step & { if?: string };
    expect(upload.if).toBe(`always() && ${nightly}`);
    // 每个系统正好有一个分片是 1/N。
    const shards = ci.jobs.e2e.strategy?.matrix.include ?? [];
    for (const os of ["macos-15", "windows-latest"]) expect(shards.filter((m) => m.os === os && m.shard.startsWith("1/")), os).toHaveLength(1);
    // Windows 在 PR 上只跑 @smoke。
    expect(e2e.run).toContain(`if ($env:RUNNER_OS -eq 'Windows' -and $env:EVENT -eq 'pull_request') { $opts += '--grep', '@smoke' }`);
    expect(e2e.run).toContain('$opts = @("--shard=$env:SHARD", "--workers=$env:WORKERS")');
  });

  it("runs every E2E step in pwsh, never Git Bash: Windows PowerShell needs pwsh's PSModulePath to read the process table in time (BTL-281)", () => {
    // From Git Bash, Get-CimInstance in the sandbox took 22-30 s on windows-latest (Shipherd gives up at 15 s), so the
    // memory card never showed; from pwsh 0.4 s. Every step that launches Shipherd must not run in bash.
    const steps = ci.jobs.e2e.steps.filter((s) => /pnpm e2e(:only)?\b/.test(s.run ?? ""));
    expect(steps.length).toBe(2);
    for (const s of steps) expect(s.shell, s.name).toBe("pwsh");
  });

  it("runs the timing tests on a pull request only when it touches what they time: secrets.ts, dedupe.ts, the brain's search, schema and index, or their tests (BTL-281, BTL-280)", () => {
    const scope = ci.jobs.unit.steps.find((s) => s.name === "Decide whether the timing tests run") as Step & { id?: string };
    expect(scope.id).toBe("scope");
    expect(scope.env?.BASE).toBe("${{ github.event.pull_request.base.sha }}");
    // 默认跑；只有 pull_request 才可能改成不跑（push 到 main、nightly、手动都跑）。
    const run = scope.run ?? "";
    expect(run.split("\n")[0].trim()).toBe("timing=true");
    expect(run).toContain('if [ "$EVENT" = "pull_request" ]; then');
    expect(run.match(/timing=false/g)).toHaveLength(1);
    expect(run.indexOf("timing=false")).toBeGreaterThan(run.indexOf('if [ "$EVENT" = "pull_request" ]'));
    expect(scope.env?.EVENT).toBe("${{ github.event_name }}");
    // grep 读文件，不接在 git diff 的管道后面（pipefail 下 SIGPIPE 会把命中当成没命中）。
    expect(run).not.toMatch(/git diff[^\n]*\|\s*grep/);
    const pattern = /grep -qE '([^']+)'/.exec(run)?.[1];
    expect(pattern).toBeDefined();
    const re = new RegExp(pattern as string);
    for (const f of [
      "src/main/infoflow/secrets.ts", "src/main/infoflow/dedupe.ts", "src/main/infoflow/secrets.test.ts", "src/main/infoflow/dedupe.test.ts", "src/main/infoflow/secrets.timing.test.ts", "src/main/infoflow/dedupe.timing.test.ts",
      "src/main/brain/brain-search.ts", "src/main/brain/brain-db.ts", "src/main/brain/brain-store.ts", "src/main/brain/brain-search.test.ts", "src/main/brain/brain-search.timing.test.ts",
    ]) {
      expect(re.test(f), f).toBe(true);
    }
    for (const f of ["src/main/infoflow/extract.ts", "src/main/infoflow/secrets-ui.ts", "src/renderer/src/secrets.ts", "docs/src/main/infoflow/secrets.ts", "src/main/brain/brain-service.ts", "src/main/brain/brain-search-ui.ts"]) expect(re.test(f), f).toBe(false);
    // 这些 timing 文件就是 timing 项目的全部（新加一个就要把它的源文件也写进上面的判断）。
    expect(readdirSync(`${root}src/main/infoflow`).filter((n) => n.endsWith(".timing.test.ts")).sort()).toEqual(["dedupe.timing.test.ts", "secrets.timing.test.ts"]);
    expect(readdirSync(`${root}src/main/brain`).filter((n) => n.endsWith(".timing.test.ts"))).toEqual(["brain-search.timing.test.ts"]);
    const all = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(`${d}/${e.name}`) : e.name.endsWith(".timing.test.ts") ? [e.name] : []));
    expect(all(`${root}src`).sort()).toEqual(["brain-search.timing.test.ts", "dedupe.timing.test.ts", "secrets.timing.test.ts"]);
  });

  it("keeps a nightly run from replacing a pending push run on main", () => {
    expect(ci.concurrency?.group).toBe("ci-${{ github.event_name }}-${{ github.ref }}");
  });

  it("builds installers on both platforms and only drafts a release, from a pushed tag", () => {
    expect(release.jobs.build.strategy?.matrix.os).toEqual(["macos-15", "windows-latest"]);
    // One platform's failure does not cancel the other's build; the release still waits for both.
    expect(release.jobs.build.strategy?.["fail-fast"]).toBe(false);
    expect(release.jobs.release.needs).toEqual(["build", "ci-gate"]);
    // BTL-258: a manual run (workflow_dispatch) only builds and uploads, even when started on a tag ref —
    // except the explicit skip_ci_check override (BTL-262).
    expect(release.jobs.release.if).toBe(
      "startsWith(github.ref, 'refs/tags/') && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.skip_ci_check))",
    );
    expect(runs(release.jobs.build)).toContain("pnpm dist");
    const publish = runs(release.jobs.release).join("\n");
    expect(publish).toContain("gh release create");
    expect(publish).toContain("--draft");
  });

  it("never looks for a signing identity on its own, builds the hook first, and verifies the package and the macOS signature", () => {
    for (const job of [ci.jobs.package, release.jobs.build]) {
      expect(job.env?.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
      const r = runs(job);
      expect(r.indexOf("pnpm build:hook")).toBeGreaterThan(r.indexOf("pnpm build"));
      expect(r.indexOf("pnpm dist")).toBeGreaterThan(r.indexOf("pnpm build:hook"));
      // --smoke：Windows 上还跑包里的 Shipherd.exe --smoke（主进程 pty-ok、核心进程 core-ok，BTL-310）。
      expect(r.indexOf("node scripts/verify-package.mjs dist --smoke")).toBeGreaterThan(r.lastIndexOf("pnpm dist"));
      const verify = job.steps.find((s) => s.run?.startsWith("node scripts/verify-mac-signing.mjs dist --mode "));
      expect(verify?.if).toBe("runner.os == 'macOS'");
      expect(job.steps.indexOf(verify as Step)).toBeGreaterThan(job.steps.findIndex((s) => s.run === "node scripts/verify-package.mjs dist --smoke"));
    }
    // ci.yml never signs: ad-hoc only.
    expect(ci.jobs.package.steps.find((s) => s.run?.startsWith("node scripts/verify-mac-signing.mjs"))?.run).toBe("node scripts/verify-mac-signing.mjs dist --mode ad-hoc");
    expect(release.jobs.build.steps.find((s) => s.run?.startsWith("node scripts/verify-mac-signing.mjs"))?.run).toBe(
      "node scripts/verify-mac-signing.mjs dist --mode ${{ steps.signing.outputs.mode }}",
    );
  });

  it("signs macOS with Developer ID only when the signing secrets are set, and ad-hoc otherwise, never both (BTL-258)", () => {
    const steps = release.jobs.build.steps;
    const decide = steps.find((s) => s.run === "node scripts/mac-signing.cjs release") as Step & { id?: string };
    expect(decide?.id).toBe("signing");
    expect(decide?.if).toBe("runner.os == 'macOS'");
    // The decision sees only whether each secret is set, never its value.
    // BTL-259: off main and v* tags every secret counts as unset, even a repository-level copy, so only those refs sign.
    for (const n of SIGNING_SECRETS) expect(decide?.env?.[`HAS_${n}`], n).toBe(`\${{ ${SIGNING_REF} && secrets.${n} != '' }}`);
    expect(decide?.env?.REQUIRE_SIGNING).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.require_signing }}");

    const dists = steps.filter((s) => s.run === "pnpm dist");
    expect(dists.map((s) => s.if)).toEqual(["steps.signing.outputs.mode != 'developer-id'", DEVELOPER_ID]);
    // electron-builder treats an empty CSC_LINK as set, so the ad-hoc build must not see these names at all.
    expect(dists[0].env).toBeUndefined();
    expect(dists[1].env).toEqual({
      CSC_LINK: "${{ secrets.CSC_LINK }}",
      CSC_KEY_PASSWORD: "${{ secrets.CSC_KEY_PASSWORD }}",
      CSC_IDENTITY_AUTO_DISCOVERY: "true",
      APPLE_API_KEY_ID: "${{ secrets.APPLE_API_KEY_ID }}",
      APPLE_API_ISSUER: "${{ secrets.APPLE_API_ISSUER }}",
    });
    const all = steps.indexOf(decide);
    for (const d of dists) expect(steps.indexOf(d)).toBeGreaterThan(all);
  });

  it("writes the App Store Connect key to a private temporary file, deletes it whatever happens, and never prints it", () => {
    const steps = release.jobs.build.steps;
    const write = steps.find((s) => s.env?.APPLE_API_KEY_P8 !== undefined);
    expect(write?.if).toBe(DEVELOPER_ID);
    expect(write?.env).toEqual({ APPLE_API_KEY_P8: "${{ secrets.APPLE_API_KEY_P8 }}" });
    expect(write?.run).toMatch(/mktemp -d "\$RUNNER_TEMP\//);
    expect(write?.run).toContain("umask 077");
    expect(write?.run).toContain('echo "APPLE_API_KEY=$dir/AuthKey.p8" >> "$GITHUB_ENV"');
    // Only the path goes to the log or the environment, never the contents.
    expect(write?.run).not.toMatch(/echo[^\n]*APPLE_API_KEY_P8|cat |set -x/);
    const del = steps.find((s) => s.name === "Delete the App Store Connect API key");
    expect(del?.if).toBe("always() && runner.os == 'macOS'");
    expect(del?.run).toContain('rm -rf "$(dirname "$APPLE_API_KEY")"');
    expect(steps.indexOf(del as Step)).toBeGreaterThan(steps.indexOf(write as Step));
    expect(steps.indexOf(del as Step)).toBeGreaterThan(steps.findIndex((s) => s.name === "Notarize and staple the dmg"));
    for (const s of steps) if (s.run && /set -x|printenv|env \|/.test(s.run)) throw new Error(`${s.name}: prints the environment`);
  });

  it("passes signing secrets only to steps that run for the Developer ID build", () => {
    const text = read(".github/workflows/release.yml");
    const named = [...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
    expect(new Set(named)).toEqual(new Set(SIGNING_SECRETS));
    for (const s of release.jobs.build.steps) {
      for (const [k, v] of Object.entries(s.env ?? {})) {
        if (/secrets\.\w+ != ''/.test(v)) continue; // only whether it is set
        if (/secrets\./.test(v)) expect(s.if, `${s.name}: ${k}`).toBe(DEVELOPER_ID);
      }
      expect(s.run ?? "", String(s.name)).not.toMatch(/secrets\./);
      expect(s.with ? JSON.stringify(s.with) : "", String(s.name)).not.toMatch(/secrets\./);
    }
    // The release job only learns whether the macOS build was signed.
    const draft = release.jobs.release.steps.find((s) => /gh release create/.test(s.run ?? ""));
    expect(draft?.env?.MAC_SIGNED).toBe("${{ secrets.CSC_LINK != '' }}");
  });

  it("drafts a release only after CI on the tagged commit is green, waiting for it rather than failing early (BTL-262)", () => {
    const gate = release.jobs["ci-gate"];
    // A manual run on a tag without skip_ci_check only builds, so the gate does not wait there (BTL-262 review).
    expect(gate.if).toBe("startsWith(github.ref, 'refs/tags/v') && (github.event_name == 'push' || inputs.skip_ci_check)");
    // Runs next to the build, not after it: CI and Release start together when the tag is pushed.
    expect(gate.needs).toBeUndefined();
    expect(gate.permissions).toEqual({ actions: "read", contents: "read" });
    expect(gate.environment).toBeUndefined();
    const wait = gate.steps.find((s) => s.run === 'node scripts/wait-for-ci.mjs "$GITHUB_REF_NAME"');
    expect(wait?.if).toBe("${{ !(github.event_name == 'workflow_dispatch' && inputs.skip_ci_check) }}");
    expect(wait?.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    // Long enough for CI's test and package jobs (45 minutes each) plus the wait for the run to appear.
    expect(Number((gate as Job & { "timeout-minutes"?: number })["timeout-minutes"])).toBeGreaterThanOrEqual(120);
    // The release job never runs when the gate fails (no always() / failure() in its condition).
    expect(release.jobs.release.if).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
  });

  it("the CI check can only be skipped by hand on a tag, with an explicit input that defaults off and is noted in the release", () => {
    const input = release.on.workflow_dispatch?.inputs?.skip_ci_check;
    expect(input).toMatchObject({ type: "boolean", default: false });
    const note = release.jobs["ci-gate"].steps.find((s) => s.name === "CI check skipped by hand");
    expect(note?.if).toBe("github.event_name == 'workflow_dispatch' && inputs.skip_ci_check");
    expect(note?.run).toContain("::warning::");
    const draft = release.jobs.release.steps.find((s) => /gh release create/.test(s.run ?? ""));
    expect(draft?.env?.SKIPPED_CI).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.skip_ci_check }}");
    expect(draft?.run).toContain("Drafted with skip_ci_check");
    // The pushed-tag path has no way around the gate.
    expect(release.on.push).toEqual({ tags: ["v*"] });
  });

  it("can be run by hand to try the signing, failing instead of falling back to ad-hoc", () => {
    const input = release.on.workflow_dispatch?.inputs?.require_signing;
    expect(input).toMatchObject({ type: "boolean", default: true });
  });

  it("takes the signing secrets only from the protected environment release, and only for macOS on main or a v* tag (BTL-259)", () => {
    // An expression that comes out empty means no environment: Windows and every other ref run without one, so they are
    // never refused with "not allowed to deploy", and they get no environment secrets (macOS goes ad-hoc).
    expect(release.jobs.build.environment).toBe(`\${{ startsWith(matrix.os, 'macos') && ${SIGNING_REF} && 'release' || '' }}`);
    // The release job runs only for a pushed v* tag, which the environment allows; it needs it to tell whether CSC_LINK is set.
    expect(release.jobs.release.environment).toBe("release");
    for (const job of Object.values(ci.jobs)) expect(job.environment).toBeUndefined();
  });

  it("fails a manual run that requires signing on any ref but main or a v* tag, before building anything (BTL-259)", () => {
    const steps = release.jobs.build.steps;
    const guard = steps.find((s) => s.name === "Signing needs main or a v* tag");
    // Same ref condition as the environment, negated: the guard fires exactly where the environment is not used.
    expect(guard?.if).toBe(
      "runner.os == 'macOS' && github.event_name == 'workflow_dispatch' && inputs.require_signing && github.ref != 'refs/heads/main' && !startsWith(github.ref, 'refs/tags/v')",
    );
    expect(guard?.shell).toBe("bash");
    expect(guard?.run).toContain("::error::require_signing is on, but signing is only available on main or a v* tag");
    expect(guard?.run).toContain("exit 1");
    expect(guard?.env).toBeUndefined();
    expect(steps.indexOf(guard as Step)).toBe(0);
  });

  it("checks Git Bash on Windows and uploads E2E logs when the suite fails", () => {
    const steps = ci.jobs.e2e.steps;
    const bash = steps.find((s) => s.if === "runner.os == 'Windows'" && /bash --version/.test(s.run ?? ""));
    expect(bash?.shell).toBe("bash");
    const at = stepWith(ci.jobs.e2e, "pnpm e2e:only");
    const e2e = steps[at];
    for (const k of ["TMPDIR", "TEMP", "TMP"]) expect(e2e?.env?.[k], k).toBe("${{ runner.temp }}");
    expect(at).toBeGreaterThan(steps.findIndex((s) => s.run === "pnpm build:hook"));
    const upload = steps.find((s) => s.uses?.startsWith("actions/upload-artifact@") && s.if === "failure()");
    expect(String(upload?.with?.path)).toContain("test-results/");
    expect(String(upload?.with?.path)).toContain("shipherd-e2e-");
    // 几个分片各传各的，名字不能撞。
    expect(upload?.with?.name).toBe("e2e-${{ matrix.os }}-${{ strategy.job-index }}");
  });

  it("uploads only the named installers, never the NSIS uninstaller stub", () => {
    for (const job of [ci.jobs.package, release.jobs.build]) {
      const upload = job.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
      const globs = String(upload?.with?.path).trim().split("\n").map((l) => l.trim());
      expect(globs).toEqual(["dist/*.dmg", "dist/*.zip", "dist/Shipherd-Setup-*.exe"]);
      expect(upload?.with?.["if-no-files-found"]).toBe("error");
    }
  });

  it("downloads the Electron binary before running the tests in every job that runs them", () => {
    for (const [job, cmd] of [[ci.jobs.unit, "pnpm test"], [ci.jobs.e2e, "pnpm e2e:only"], [release.jobs.build, "pnpm test"]] as const) {
      const download = stepWith(job, "pnpm exec install-electron");
      expect(download).toBeGreaterThan(-1);
      expect(download).toBeLessThan(stepWith(job, cmd));
    }
  });

  it("tells contributors to download the Electron binary right after pnpm install, as CI does (BTL-262)", () => {
    for (const file of ["CONTRIBUTING.md", "CONTRIBUTING.zh-CN.md"]) {
      const setup = read(file).split("\n").map((l) => l.split("#")[0].trim()).filter((l) => l.startsWith("pnpm "));
      const install = setup.indexOf("pnpm install");
      expect(install, file).toBeGreaterThan(-1);
      expect(setup[install + 1], file).toBe("pnpm exec install-electron");
    }
  });

  it("only cancels superseded pull request runs", () => {
    expect(ci.concurrency?.["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
  });

  it("never pushes code or publishes packages; write access is confined to the release job", () => {
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(release.permissions).toEqual({ contents: "read" });
    expect(release.jobs.release.permissions).toEqual({ contents: "write" });
    expect(release.jobs.build.permissions).toBeUndefined();
    for (const text of [read(".github/workflows/ci.yml"), read(".github/workflows/release.yml")]) {
      expect(text).not.toMatch(/git push|npm publish|pnpm publish/);
    }
    // ci.yml (pull requests, forks) never sees a secret. release.yml sees only the five signing secrets (BTL-258), and
    // only in the Developer ID steps: see "passes signing secrets only to steps that run for the Developer ID build".
    expect(read(".github/workflows/ci.yml")).not.toMatch(/secrets\./);
  });

  it("pins every release.yml action by 40-hex SHA and pnpm/action-setup in ci.yml", () => {
    const uses = Object.values(release.jobs).flatMap((j) => j.steps.map((s) => s.uses).filter(Boolean)) as string[];
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    const pnpm = Object.values(ci.jobs).flatMap((j) => j.steps).filter((s) => s.uses?.startsWith("pnpm/action-setup@"));
    expect(pnpm.length).toBe(Object.keys(ci.jobs).length);
    for (const s of pnpm) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
    expect(read(".github/workflows/release.yml")).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  });

  it("refuses a release tag that differs from the package.json version", () => {
    const step = release.jobs.build.steps.find((s) => /GITHUB_REF_NAME/.test(s.run ?? "") && /package\.json/.test(s.run ?? ""));
    expect(step?.shell).toBe("bash");
    expect(step?.if).toBe("startsWith(github.ref, 'refs/tags/')");
    expect(step?.run).toContain("exit 1");
  });

  it("keeps GitHub Actions updated weekly", () => {
    const d = parse(read(".github/dependabot.yml")) as { updates: { "package-ecosystem": string; schedule: { interval: string } }[] };
    expect(d.updates).toContainEqual(expect.objectContaining({ "package-ecosystem": "github-actions", schedule: { interval: "weekly" } }));
  });

  it("keeps npm dependencies updated weekly, minor and patch in one group (BTL-262)", () => {
    const d = parse(read(".github/dependabot.yml")) as { updates: Record<string, unknown>[] };
    const npm = d.updates.find((u) => u["package-ecosystem"] === "npm");
    expect(npm).toMatchObject({ directory: "/", schedule: { interval: "weekly" } });
    const groups = Object.values((npm?.groups ?? {}) as Record<string, { "update-types"?: string[] }>);
    expect(groups.map((g) => [...(g["update-types"] ?? [])].sort())).toContainEqual(["minor", "patch"]);
  });

  it("overrides the vulnerable packages statecore-mcp pulls in to fixed versions (BTL-262: pnpm audit --prod had 3 high)", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string>; pnpm: { overrides?: Record<string, string> } };
    const o = pkg.pnpm.overrides ?? {};
    const atLeast = (v: string | undefined, min: string) => {
      const n = (s: string) => s.replace(/^[^\d]*/, "").split(".").map(Number);
      const [a, b] = [n(v ?? "0"), n(min)];
      for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
      return true;
    };
    // GHSA advisories: the patched versions pnpm audit named.
    for (const [name, min] of [["hono", "4.13.16"], ["@hono/node-server", "2.1.6"], ["body-parser", "2.4.0"], ["zod", "4.6.6"]] as const) {
      expect(atLeast(o[name], min), `${name} ${o[name]}`).toBe(true);
    }
    // One zod for Shipherd and for statecore-mcp / the MCP SDK (memory-mcp/memory-contract.test.ts checks the tools still match).
    expect(pkg.dependencies.zod).toBe(o.zod);
  });

  it("keeps LF line endings on Windows checkouts", () => {
    expect(read(".gitattributes")).toContain("* text=auto eol=lf");
  });
});
