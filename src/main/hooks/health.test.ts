import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { SettingsRepo } from "../db/settings-repo";
import { resolvePaths } from "../paths";
import { memDb, tempDir } from "../test-utils";
import { HANDOFF_COMMAND_MD } from "../handoff/templates";
import { HealthService } from "./health";

describe("HealthService", () => {
  it("reports claude, installs hooks + binary, and detects invalid settings", async () => {
    const home = tempDir();
    const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
    const fakeClaude = join(home, "claude");
    writeFileSync(fakeClaude, "");
    const bundled = join(home, "bundled-hook");
    writeFileSync(bundled, "#!/bin/sh\n");
    const settings = new SettingsRepo(memDb());
    settings.set("claudePath", fakeClaude);
    const run = async (_f: string, args: string[]) => (args[0] === "--version" ? "2.1.304" : "--print --session-id --resume --fork-session --mcp-config --output-format --json-schema --allowedTools --disallowedTools --no-session-persistence --permission-mode --setting-sources --add-dir --settings --strict-mcp-config");
    const health = new HealthService({ paths, platform: "darwin", env: {}, settings, bundledHookBin: bundled, readPath: async () => "/usr/bin", run });

    const first = await health.refresh();
    expect(first.claude).toMatchObject({ path: fakeClaude, version: "2.1.304", missingFlags: [] });
    expect(first.hooks).toBe("missing");
    expect(first.hookBinInstalled).toBe(false);
    expect(first.handoffCommand).toBe("missing");
    expect(health.claude()).toEqual({ path: fakeClaude, pathValue: "/usr/bin" });

    const installed = await health.installHooks();
    expect(installed.hooks).toBe("installed");
    expect(installed.hookBinInstalled).toBe(true);
    expect(installed.handoffCommand).toBe("installed");
    expect(existsSync(join(paths.claudeCommands, "handoff.md"))).toBe(true);

    const removed = await health.uninstallHooks();
    expect(removed.hooks).toBe("missing");
    expect(removed.handoffCommand).toBe("missing");

    writeFileSync(paths.claudeSettings, "{oops");
    expect((await health.refresh()).hooks).toBe("settings_invalid");
  });

  it("finds claude in ~/.local/bin when the login shell's PATH has none, and puts that folder on the session PATH (BTL-249)", async () => {
    const home = tempDir();
    const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
    // platform 是 darwin，Shipherd 按 posix 拼回退路径；期望值也用 posix，Windows 上跑才对得上。
    const localBin = posix.join(home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const fakeClaude = posix.join(localBin, "claude");
    writeFileSync(fakeClaude, "");
    const bundled = join(home, "bundled-hook");
    writeFileSync(bundled, "#!/bin/sh\n");
    const run = async (_f: string, args: string[]) => (args[0] === "--version" ? "2.1.304" : "");
    const health = new HealthService({ paths, platform: "darwin", env: { HOME: home }, settings: new SettingsRepo(memDb()), bundledHookBin: bundled, readPath: async () => "/usr/bin", run });
    const r = await health.refresh();
    expect(r.claude.path).toBe(fakeClaude);
    expect(health.claude()).toEqual({ path: fakeClaude, pathValue: `${localBin}:/usr/bin` });
  });

  it("treats any settings read failure (e.g. a directory at the path) as settings_invalid", async () => {
    const home = tempDir();
    const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
    mkdirSync(paths.claudeSettings, { recursive: true });
    const health = new HealthService({
      paths, platform: "darwin", env: {}, settings: new SettingsRepo(memDb()), bundledHookBin: "/none",
      readPath: async () => "/usr/bin", run: async () => "",
    });
    expect((await health.refresh()).hooks).toBe("settings_invalid");
  });

  it("keeps a user's own /handoff command and reports the conflict", async () => {
    const home = tempDir();
    const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
    mkdirSync(paths.claudeCommands, { recursive: true });
    writeFileSync(join(paths.claudeCommands, "handoff.md"), "mine");
    const bundled = join(home, "bundled-hook");
    writeFileSync(bundled, "#!/bin/sh\n");
    const health = new HealthService({
      paths, platform: "darwin", env: {}, settings: new SettingsRepo(memDb()), bundledHookBin: bundled,
      readPath: async () => "/usr/bin", run: async () => "",
    });
    expect((await health.installHooks()).handoffCommand).toBe("conflict");
    expect(readFileSync(join(paths.claudeCommands, "handoff.md"), "utf8")).toBe("mine");
  });

  it("reports the memory store, the MCP bundle and a StateCore capture plugin the user installed", async () => {
    const home = tempDir();
    const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
    mkdirSync(paths.claudeConfigDir, { recursive: true });
    const bundle = join(home, "statecore-mcp.cjs");
    const settings = new SettingsRepo(memDb());
    const health = new HealthService({
      paths, platform: "darwin", env: {}, settings, bundledHookBin: "/none", memoryMcpScript: bundle,
      readPath: async () => "/usr/bin", run: async () => "",
    });
    expect((await health.refresh()).memory).toEqual({ enabled: true, dataDir: paths.statecore, mcpBundle: false, statecorePlugin: false });
    writeFileSync(bundle, "");
    writeFileSync(paths.claudeSettings, JSON.stringify({ enabledPlugins: { "statecore@market": true } }));
    settings.set("memoryEnabled", "0");
    expect((await health.refresh()).memory).toEqual({ enabled: false, dataDir: paths.statecore, mcpBundle: true, statecorePlugin: true });
  });

  describe("syncHookBinary（最终审查 1：升级后旧的 shipherd-hook 不认 gate）", () => {
    const setup = () => {
      const home = tempDir();
      const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
      const bundled = join(home, "bundled-hook");
      writeFileSync(bundled, "#!/bin/sh\necho new\n");
      const logs: string[] = [];
      /** 正在跑的进程的命令行；null 是读不到进程表。 */
      const live = { lines: [] as string[] | null };
      const health = new HealthService({
        paths, platform: "darwin", env: {}, settings: new SettingsRepo(memDb()), bundledHookBin: bundled,
        readPath: async () => "/usr/bin", run: async () => "", log: (m) => logs.push(m), liveCommandLines: async () => live.lines,
      });
      return { paths, bundled, health, logs, live };
    };

    it("replaces a stale installed binary with the bundled one and turns the gate on", async () => {
      const { paths, health, logs } = setup();
      mkdirSync(join(paths.home, "bin"), { recursive: true });
      writeFileSync(paths.hookBin, "#!/bin/sh\necho an older version\n");
      expect(health.hookBinCurrent()).toBe(false);
      expect(await health.syncHookBinary()).toBe(true);
      expect(readFileSync(paths.hookBin, "utf8")).toBe("#!/bin/sh\necho new\n");
      // Windows 没有可执行位。
      if (process.platform !== "win32") expect(statSync(paths.hookBin).mode & 0o111).not.toBe(0);
      expect(health.hookBinCurrent()).toBe(true);
      expect(logs.some((m) => m.includes("out of date"))).toBe(true);
    });

    it("also replaces a binary of the same size but different content", async () => {
      const { paths, health } = setup();
      mkdirSync(join(paths.home, "bin"), { recursive: true });
      writeFileSync(paths.hookBin, "#!/bin/sh\necho old\n"); // 和 new 一样长
      expect(await health.syncHookBinary()).toBe(true);
      expect(readFileSync(paths.hookBin, "utf8")).toBe("#!/bin/sh\necho new\n");
    });

    it("leaves an identical binary alone", async () => {
      const { paths, health } = setup();
      mkdirSync(join(paths.home, "bin"), { recursive: true });
      writeFileSync(paths.hookBin, "#!/bin/sh\necho new\n");
      utimesSync(paths.hookBin, 1_000_000, 1_000_000);
      expect(await health.syncHookBinary()).toBe(true);
      expect(statSync(paths.hookBin).mtimeMs).toBe(1_000_000_000);
      expect(health.hookBinCurrent()).toBe(true);
    });

    it("when the installed one cannot be replaced, sessions use a copy under a new name so merges are still checked (BTL-290)", async () => {
      const { paths, health, logs } = setup();
      mkdirSync(join(paths.home, "bin"), { recursive: true });
      writeFileSync(paths.hookBin, "#!/bin/sh\necho old\n");
      mkdirSync(`${paths.hookBin}.tmp`); // 临时文件的位置是个目录：写不进去（Windows 上是 exe 被占着）
      expect(health.hookBin()).toBe(paths.hookBin);
      expect(await health.syncHookBinary()).toBe(true);
      expect(health.hookBinCurrent()).toBe(true);
      const copy = health.hookBin();
      expect(copy).toMatch(/shipherd-hook-[0-9a-f]{12}$/);
      expect(readFileSync(copy, "utf8")).toBe("#!/bin/sh\necho new\n");
      expect(readFileSync(paths.hookBin, "utf8")).toBe("#!/bin/sh\necho old\n");
      expect(logs.some((m) => m.includes("could not replace") && m.includes(copy))).toBe(true);
      // 下次同步换得了：回到原来的路径，多出来的副本、挪开的旧文件清掉。
      rmSync(`${paths.hookBin}.tmp`, { recursive: true });
      writeFileSync(`${paths.hookBin}.old-1`, "older");
      writeFileSync(`${copy}.tmp`, "half");
      expect(await health.syncHookBinary()).toBe(true);
      expect(health.hookBin()).toBe(paths.hookBin);
      expect(readFileSync(paths.hookBin, "utf8")).toBe("#!/bin/sh\necho new\n");
      expect(existsSync(copy)).toBe(false);
      expect(existsSync(`${paths.hookBin}.old-1`)).toBe(false);
      expect(existsSync(`${copy}.tmp`)).toBe(false);
    });

    // 总控复核 5：上次留下来的 claude 的设置文件还指着副本时，删了它那边的合并检查就悄悄没了。
    it("keeps a leftover copy that a running claude's settings file still points to, or when it cannot tell", async () => {
      const { paths, health, live } = setup();
      mkdirSync(join(paths.home, "bin"), { recursive: true });
      writeFileSync(paths.hookBin, "#!/bin/sh\necho old\n");
      mkdirSync(`${paths.hookBin}.tmp`);
      expect(await health.syncHookBinary()).toBe(true);
      const copy = health.hookBin();
      rmSync(`${paths.hookBin}.tmp`, { recursive: true });
      // 一个还在跑的 claude，--settings 指着的文件里写着副本的路径。
      mkdirSync(paths.mcp, { recursive: true });
      const settingsFile = join(paths.mcp, "approve-0123456789ab.json");
      writeFileSync(settingsFile, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `"${copy}" gate` }] }] } }));
      live.lines = ["/bin/zsh -l", `claude --resume s1 --settings ${settingsFile}`];
      expect(await health.syncHookBinary()).toBe(true);
      expect(health.hookBin()).toBe(paths.hookBin);
      expect(existsSync(copy)).toBe(true);
      // 读不到进程表：拿不准，也留着。
      live.lines = null;
      await health.syncHookBinary();
      expect(existsSync(copy)).toBe(true);
      // 副本本身在跑（hook 正在处理一个事件）：留着。
      live.lines = [`${copy} gate`];
      await health.syncHookBinary();
      expect(existsSync(copy)).toBe(true);
      // 那个 claude 退了：清掉。
      live.lines = ["/bin/zsh -l"];
      await health.syncHookBinary();
      expect(existsSync(copy)).toBe(false);
    });

    it("keeps the gate off and does not throw when neither the replacement nor the copy works", async () => {
      const { paths, health, logs } = setup();
      mkdirSync(join(paths.home, "bin"), { recursive: true });
      writeFileSync(paths.hookBin, "#!/bin/sh\necho old\n");
      mkdirSync(`${paths.hookBin}.tmp`);
      // 副本的位置也写不进去。
      const copy = join(paths.home, "bin", `shipherd-hook-${createHash("sha256").update("#!/bin/sh\necho new\n").digest("hex").slice(0, 12)}`);
      mkdirSync(`${copy}.tmp`);
      expect(await health.syncHookBinary()).toBe(false);
      expect(health.hookBinCurrent()).toBe(false);
      expect(health.hookBin()).toBe(paths.hookBin);
      expect(readFileSync(paths.hookBin, "utf8")).toBe("#!/bin/sh\necho old\n");
      expect(logs.some((m) => m.includes("merges are not checked"))).toBe(true);
    });

    it("does not install a binary the user never installed", async () => {
      const { paths, health } = setup();
      expect(await health.syncHookBinary()).toBe(false);
      expect(existsSync(paths.hookBin)).toBe(false);
    });

    it("keeps the gate off when the bundled binary is missing", async () => {
      const { paths, bundled, health } = setup();
      mkdirSync(join(paths.home, "bin"), { recursive: true });
      writeFileSync(paths.hookBin, "#!/bin/sh\necho old\n");
      rmSync(bundled);
      expect(await health.syncHookBinary()).toBe(false);
      expect(readFileSync(paths.hookBin, "utf8")).toBe("#!/bin/sh\necho old\n");
    });

    it("installHooks calls onHookBinCurrent after a successful install, not after a failed one", async () => {
      const mk = (withBundled: boolean) => {
        const home = tempDir();
        const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
        const bundled = join(home, "bundled-hook");
        if (withBundled) writeFileSync(bundled, "#!/bin/sh\necho new\n");
        let calls = 0;
        const health = new HealthService({
          paths, platform: "darwin", env: {}, settings: new SettingsRepo(memDb()), bundledHookBin: bundled,
          readPath: async () => "/usr/bin", run: async () => "", onHookBinCurrent: () => void calls++,
        });
        return { health, calls: () => calls };
      };
      const ok = mk(true);
      await ok.health.installHooks();
      expect(ok.calls()).toBe(1);
      const bad = mk(false);
      await expect(bad.health.installHooks()).rejects.toThrow();
      expect(bad.calls()).toBe(0);
    });

    it("installHooks turns the gate on", async () => {
      const { health } = setup();
      await health.installHooks();
      expect(health.hookBinCurrent()).toBe(true);
    });
  });

  describe("syncHandoffCommand（C1：升级后旧版本的 /handoff 读成 stale，换新全部失败）", () => {
    const setup = () => {
      const home = tempDir();
      const paths = resolvePaths({ SHIPHERD_HOME: join(home, ".shipherd"), CLAUDE_CONFIG_DIR: join(home, ".claude") }, "darwin", home);
      mkdirSync(paths.claudeCommands, { recursive: true });
      const logs: string[] = [];
      const health = new HealthService({
        paths, platform: "darwin", env: {}, settings: new SettingsRepo(memDb()), bundledHookBin: "/none",
        readPath: async () => "/usr/bin", run: async () => "", log: (m) => logs.push(m),
      });
      return { file: join(paths.claudeCommands, "handoff.md"), health, logs };
    };
    const V161 = readFileSync(join(__dirname, "..", "handoff", "__fixtures__", "handoff-command-1.6.1.zh.md"), "utf8");

    it("upgrades the command 1.6.1 installed and then reports installed", async () => {
      const { file, health, logs } = setup();
      writeFileSync(file, V161);
      expect((await health.refresh()).handoffCommand).toBe("stale");
      await health.syncHandoffCommand();
      expect(readFileSync(file, "utf8")).toBe(HANDOFF_COMMAND_MD);
      expect((await health.refresh()).handoffCommand).toBe("installed");
      expect(logs.some((m) => m.includes("out of date"))).toBe(true);
    });

    it("leaves a user's own command and a missing one alone", async () => {
      const { file, health } = setup();
      await health.syncHandoffCommand();
      expect(existsSync(file)).toBe(false);
      writeFileSync(file, "mine");
      await health.syncHandoffCommand();
      expect(readFileSync(file, "utf8")).toBe("mine");
    });

    it("only logs when the upgrade fails", async () => {
      const { file, health, logs } = setup();
      writeFileSync(file, V161);
      mkdirSync(`${file}.shipherd-tmp`); // 临时文件的位置是个目录：写不进去
      await expect(health.syncHandoffCommand()).resolves.toBeUndefined();
      expect(readFileSync(file, "utf8")).toBe(V161);
      expect(logs.some((m) => m.includes("could not upgrade"))).toBe(true);
    });
  });
});
