import type { CheckAbsenceReason } from "../../shared/checks";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SessionActivity } from "../../shared/activity";
import type { TicketRepo } from "../../shared/types";
import { FeaturesRepo } from "../db/features-repo";
import { SessionsRepo } from "../db/sessions-repo";
import { SettingsRepo } from "../db/settings-repo";
import { TicketsRepo } from "../db/tickets-repo";
import { TicketService } from "../tickets/ticket-service";
import { cleanupTicketWorktrees } from "../tickets/worktree-cleanup";
import type { GuideKind } from "../claude/session-guide";
import { NPM_EXE_SHIM, NPM_SHIM, PNPM_NODE_PATH, PNPM_NODE_PATH_SHIM } from "../claude/__fixtures__/shims";
import { fakePtyFactory, makeRepo, memDb, tempDir } from "../test-utils";
import type { TranscriptState } from "./discovery";
import { PtyManager, type PtyFactory } from "./pty-manager";
import { M } from "../strings";
import { SessionService } from "./session-service";

async function setup(opts: {
  transcripts?: string[];
  transcriptState?: TranscriptState;
  claudePath?: string | null;
  workMode?: "branch" | "worktree";
  ready?: () => Promise<void>;
  factory?: PtyFactory;
  mcpConfig?: (ticketKey: string, opts: { featureId: number | null }) => string | null;
  mcpSettings?: (dirs: string[]) => string | null;
  guidePath?: (kind: GuideKind, repoPaths: string[], ticketKey?: string, session?: { termId: string; editDirs: string[] }) => string | null;
  syncMemory?: (ticketKey: string) => void;
  dirBusy?: (repo: TicketRepo) => Promise<{ ticket: string; branch: string } | null>;
  platform?: NodeJS.Platform;
  launchFs?: { read: (f: string) => string; exists: (p: string) => boolean };
  pathValue?: string;
  lessonsWorkspace?: string;
  checksAbsence?: () => CheckAbsenceReason | null;
  shipherdWorkspace?: string;
} = {}) {
  const stateOf = (id: string): TranscriptState =>
    opts.transcriptState ?? (opts.transcripts === undefined || opts.transcripts.includes(id) ? "present" : "absent");
  const db = memDb();
  const tickets = new TicketsRepo(db);
  const sessions = new SessionsRepo(db);
  const settings = new SettingsRepo(db);
  const ticketService = new TicketService({ tickets, settings, now: () => 1, workspacesDir: tempDir("shipherd-ws-") });
  const { factory, spawned } = fakePtyFactory();
  const pty = new PtyManager(opts.factory ?? factory, { data: () => undefined, exit: () => undefined });
  const logs: string[] = [];
  const submitted: [string, string][] = [];
  let n = 0;
  const service = new SessionService({
    tickets, sessions, settings, ticketService, pty,
    ready: opts.ready ?? (async () => undefined),
    transcriptExists: (id) => stateOf(id) !== "absent",
    transcriptState: stateOf,
    claude: () => ({ path: opts.claudePath === undefined ? "/bin/claude" : opts.claudePath, pathValue: opts.pathValue ?? "/login/bin" }),
    newId: () => `new-${++n}`,
    now: () => 1000,
    platform: opts.platform ?? "darwin",
    baseEnv: { HOME: "/h" },
    mcpConfig: opts.mcpConfig,
    mcpSettings: opts.mcpSettings,
    guidePath: opts.guidePath,
    syncMemory: opts.syncMemory,
    dirBusy: opts.dirBusy,
    launchFs: opts.launchFs,
    lessonsWorkspace: opts.lessonsWorkspace,
    checksAbsence: opts.checksAbsence,
    shipherdWorkspace: opts.shipherdWorkspace,
    submit: async (termId, message) => (submitted.push([termId, message]), "sent"),
    log: (m) => logs.push(m),
  });
  const repo = makeRepo();
  const ticket = await ticketService.create({ key: "PROJ-1", repoPath: repo, workMode: opts.workMode ?? "worktree" });
  return { db, service, sessions, settings, tickets, spawned, pty, repo, ticket, ticketService, logs, submitted };
}

describe("SessionService and cleaned-up worktrees (design 2026-10-26)", () => {
  it("rebuilds the worktree before resuming a session that ran in it, and before a new one", async () => {
    const { service, sessions, spawned, ticket, tickets, ticketService, pty } = await setup({ workMode: "worktree" });
    const dir = ticket.repos[0].worktreePath!;
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: dir, origin: "shipherd", createdAt: 1, repoId: ticket.repos[0].id });
    await cleanupTicketWorktrees({ tickets, ticketService, repoBusy: () => false, now: () => 5 }, "PROJ-1");
    expect(existsSync(dir)).toBe(false);
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "old" })).toMatchObject({ ok: true });
    expect(spawned[0].opts.cwd).toBe(dir);
    expect(existsSync(dir)).toBe(true);
    expect(tickets.getRepo(ticket.repos[0].id)?.worktreeRemovedAt).toBeNull();

    pty.kill("old");
    await cleanupTicketWorktrees({ tickets, ticketService, repoBusy: () => false, now: () => 6 }, "PROJ-1");
    expect(await service.open({ ticketKey: "PROJ-1" })).toMatchObject({ ok: true });
    expect(existsSync(dir)).toBe(true);
  });

  it("rebuilds the worktree before resuming a session that ran in a subdirectory of it", async () => {
    const { service, sessions, spawned, ticket, tickets, ticketService } = await setup({ workMode: "worktree" });
    const dir = ticket.repos[0].worktreePath!;
    const sub = join(dir, "packages", "api");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "index.ts"), "x");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "sub"], { cwd: dir });
    sessions.insertIfAbsent({ id: "nested", ticketKey: "PROJ-1", cwd: sub, origin: "discovered", createdAt: 1, repoId: ticket.repos[0].id });
    await cleanupTicketWorktrees({ tickets, ticketService, repoBusy: () => false, now: () => 5 }, "PROJ-1");
    expect(existsSync(sub)).toBe(false);
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "nested", force: true })).toMatchObject({ ok: true });
    expect(spawned[0].opts.cwd).toBe(sub);
    expect(existsSync(sub)).toBe(true);
  });

  it("counts only the repo's own sessions as busy for cleanup", async () => {
    const { service, ticket } = await setup({ workMode: "worktree" });
    const repoId = ticket.repos[0].id;
    expect(service.hasRepoTerminal("PROJ-1", repoId)).toBe(false);
    await service.open({ ticketKey: "PROJ-1" });
    expect(service.hasRepoTerminal("PROJ-1", repoId)).toBe(true);
  });
});

describe("SessionService.devLaunchOf", () => {
  it("records the claude args of a ticket session, without the launch prefix, and forgets them on exit", async () => {
    const { service, spawned } = await setup({
      mcpConfig: () => "/m.json", mcpSettings: () => "/s.json", guidePath: () => "/g.md", platform: "win32", claudePath: "C:\\bin\\claude.exe",
    });
    await service.open({ ticketKey: "PROJ-1" }, { model: "sonnet" });
    const dev = service.devLaunchOf("new-1");
    expect(dev).toMatchObject({ sessionId: "new-1", cwd: spawned[0].opts.cwd, mcpConfigPath: "/m.json", settingsPath: "/s.json", model: "sonnet", addDirs: [] });
    expect(dev?.claudeArgs).toEqual(["--session-id", "new-1", "--mcp-config", "/m.json", "--settings", "/s.json", "--append-system-prompt-file", "/g.md", "--model", "sonnet"]);
    expect(spawned[0].args.slice(-dev!.claudeArgs.length)).toEqual(dev!.claudeArgs);
    service.handleExit("new-1");
    expect(service.devLaunchOf("new-1")).toBeNull();
  });

  it("is null once the terminal is gone, and for an id that never opened", async () => {
    const { service, pty } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    expect(service.devLaunchOf("new-1")).not.toBeNull();
    pty.kill("new-1");
    expect(service.devLaunchOf("new-1")).toBeNull();
    expect(service.devLaunchOf("nope")).toBeNull();
  });

  it("records the args of a workspace session too (shipherd)", async () => {
    const ws = join(tempDir("shipherd-home-"), "_shipherd");
    const { service, spawned } = await setup({ shipherdWorkspace: ws, mcpSettings: () => "/s.json" });
    expect(await service.openShipherd({})).toMatchObject({ ok: true });
    const dev = service.devLaunchOf("new-1");
    expect(dev).toMatchObject({ sessionId: "new-1", cwd: ws, mcpConfigPath: null, settingsPath: "/s.json", addDirs: [], model: null });
    expect(dev?.claudeArgs).toEqual(spawned[0].args);
    expect(dev?.claudeArgs).toContain("/s.json");
  });

  it("is null for the new head after /clear: the recorded args still point at the old conversation", async () => {
    const { service, sessions } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    sessions.insertIfAbsent({ id: "c2", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 3 });
    sessions.setReplacedBy("new-1", "c2");
    expect(service.devLaunchOf("c2")).toBeNull();
    expect(service.devLaunchOf("new-1")).toBeNull();
  });
});

describe("SessionService.open", () => {
  it("records the model of a new session and resumes with it", async () => {
    const { service, spawned, sessions } = await setup();
    await service.open({ ticketKey: "PROJ-1" }, { model: "sonnet" });
    expect(sessions.get("new-1")?.model).toBe("sonnet");
    expect(spawned[0].args).toEqual(["--session-id", "new-1", "--model", "sonnet"]);
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1, model: "opus" });
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    expect(spawned[1].args).toEqual(["--resume", "old", "--model", "opus"]);
  });

  it("does not pass --model for sessions without one or with an unknown one", async () => {
    const { service, spawned, sessions } = await setup();
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1 });
    sessions.insertIfAbsent({ id: "odd", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 2, model: "gpt" });
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    await service.open({ ticketKey: "PROJ-1", sessionId: "odd" });
    await service.open({ ticketKey: "PROJ-1", force: true });
    for (const s of spawned) expect(s.args).not.toContain("--model");
  });

  it("mounts the ticket's memory MCP config on new and resumed sessions (design 4.2)", async () => {
    const asked: string[] = [];
    const { service, spawned, sessions } = await setup({ mcpConfig: (key) => (asked.push(key), "/b/mcp/PROJ-1.json") });
    await service.open({ ticketKey: "PROJ-1" });
    expect(spawned[0].args).toEqual(["--session-id", "new-1", "--mcp-config", "/b/mcp/PROJ-1.json"]);
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1 });
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    expect(spawned[1].args).toEqual(["--resume", "old", "--mcp-config", "/b/mcp/PROJ-1.json"]);
    expect(asked).toEqual(["PROJ-1", "PROJ-1"]);
  });

  it("passes the session guide file, ticket kind for a ticket session", async () => {
    const asked: string[] = [];
    const { service, spawned } = await setup({ guidePath: (kind) => (asked.push(kind), "/b/mcp/guide.md") });
    await service.open({ ticketKey: "PROJ-1" });
    expect(spawned[0].args).toEqual(["--session-id", "new-1", "--append-system-prompt-file", "/b/mcp/guide.md"]);
    expect(asked).toEqual(["ticket"]);
  });

  it("asks the guide with the ticket's repo paths", async () => {
    const asked: [string, string[]][] = [];
    const { service, ticket } = await setup({ guidePath: (kind, paths) => (asked.push([kind, paths]), null) });
    await service.open({ ticketKey: "PROJ-1" });
    expect(asked).toEqual([["ticket", ticket.repos.map((r) => r.repoPath)]]);
  });

  it("tells the guide the terminal id and the dirs the session edits in, so lessons can drip on edit (BTL-274)", async () => {
    const asked: ({ termId: string; editDirs: string[] } | undefined)[] = [];
    const { service, ticket, repo } = await setup({ workMode: "worktree", guidePath: (_k, _p, _t, s) => (asked.push(s), null) });
    await service.open({ ticketKey: "PROJ-1" });
    expect(asked[0]?.termId).toBe("new-1");
    expect(asked[0]?.editDirs).toEqual(expect.arrayContaining([ticket.repos[0].worktreePath, repo]));
  });

  it("passes the .mcp.json approval settings, asked with the session's folder and the repo roots", async () => {
    const asked: string[][] = [];
    const { service, spawned, sessions, repo, ticket } = await setup({ mcpSettings: (dirs) => (asked.push(dirs), "/b/mcp/approve-1.json") });
    await service.open({ ticketKey: "PROJ-1" });
    expect(spawned[0].args).toEqual(["--session-id", "new-1", "--settings", "/b/mcp/approve-1.json"]);
    expect(asked[0]).toEqual([ticket.repos[0].worktreePath, repo]);
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1 });
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    expect(spawned[1].args).toEqual(["--resume", "old", "--settings", "/b/mcp/approve-1.json"]);
  });

  it("records why checks cannot run on every launch, and clears it once they can (addendum 7)", async () => {
    let reason: CheckAbsenceReason | null = "hook_outdated";
    const { service, sessions, pty, logs } = await setup({ checksAbsence: () => reason });
    const r = (await service.open({ ticketKey: "PROJ-1" })) as { termId: string };
    expect(sessions.get(r.termId)?.checksAbsent).toBe("hook_outdated");
    expect(logs.some((l) => l.includes("checks absent (hook_outdated)"))).toBe(true);
    pty.kill(r.termId);
    reason = null;
    await service.open({ ticketKey: "PROJ-1", sessionId: r.termId });
    expect(sessions.get(r.termId)?.checksAbsent).toBeNull();
  });

  it("opens the session without the approval settings when they cannot be written", async () => {
    const { service, spawned, logs } = await setup({
      mcpSettings: () => {
        throw new Error("disk full");
      },
    });
    expect(await service.open({ ticketKey: "PROJ-1" })).toMatchObject({ ok: true });
    expect(spawned[0].args).toEqual(["--session-id", "new-1"]);
    expect(logs.some((l) => l.includes("MCP approval settings for PROJ-1 not written"))).toBe(true);
  });

  it("opens the session without memory when the config is off, fails, or cannot pass through cmd.exe", async () => {
    const off = await setup({ mcpConfig: () => null });
    await off.service.open({ ticketKey: "PROJ-1" });
    expect(off.spawned[0].args).toEqual(["--session-id", "new-1"]);

    const broken = await setup({
      mcpConfig: () => {
        throw new Error("disk full");
      },
    });
    expect(await broken.service.open({ ticketKey: "PROJ-1" })).toMatchObject({ ok: true });
    expect(broken.spawned[0].args).toEqual(["--session-id", "new-1"]);
    expect(broken.logs.some((l) => l.includes("memory MCP config for PROJ-1 not written"))).toBe(true);

    const shim = await setup({ platform: "win32", claudePath: "C:\\npm\\claude.cmd", mcpConfig: () => "C:\\Users\\John Smith\\.shipherd\\mcp\\PROJ-1.json" });
    await shim.service.open({ ticketKey: "PROJ-1" });
    expect(shim.spawned[0].args).not.toContain("--mcp-config");
    expect(shim.logs.some((l) => l.includes("memory MCP config not passed for PROJ-1"))).toBe(true);
    // 认不出的 shim 回退到 cmd.exe：仍然经过 cmd.exe /c 启动。
    expect(shim.spawned[0].file).toBe("cmd.exe");
    expect(shim.spawned[0].args).toEqual(["/c", "C:\\npm\\claude.cmd", "--session-id", "new-1"]);
  });

  it("mounts memory with a spaced path when a recognised npm shim is started with node (plan 5, P4-R7 lifted)", async () => {
    const npmDir = "C:\\Users\\John Smith\\AppData\\Roaming\\npm";
    const cli = `${npmDir}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
    const files = new Map([[`${npmDir}\\claude.cmd`, NPM_SHIM], [`${npmDir}\\node.exe`, ""], [cli, ""]]);
    const config = "C:\\Users\\John Smith\\.shipherd\\mcp\\tickets\\PROJ-1.json";
    const shim = await setup({
      platform: "win32",
      claudePath: `${npmDir}\\claude.cmd`,
      mcpConfig: () => config,
      launchFs: { read: (f) => files.get(f) ?? "", exists: (p) => files.has(p) },
    });
    await shim.service.open({ ticketKey: "PROJ-1" });
    expect(shim.spawned[0].file).toBe(`${npmDir}\\node.exe`);
    expect(shim.spawned[0].args).toEqual([cli, "--session-id", "new-1", "--mcp-config", config]);
    expect(shim.logs.some((l) => l.includes("memory MCP config not passed"))).toBe(false);
  });

  it("starts the native claude.exe behind a real npm shim directly and mounts memory (claude-code 2.1.307)", async () => {
    const npmDir = "C:\\Users\\John Smith\\AppData\\Roaming\\npm";
    const exe = `${npmDir}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const files = new Map([[`${npmDir}\\claude.cmd`, NPM_EXE_SHIM], [exe, ""]]);
    const config = "C:\\Users\\John Smith\\.shipherd\\mcp\\tickets\\PROJ-1.json";
    const shim = await setup({
      platform: "win32",
      claudePath: `${npmDir}\\claude.cmd`,
      mcpConfig: () => config,
      launchFs: { read: (f) => files.get(f) ?? "", exists: (p) => files.has(p) },
    });
    await shim.service.open({ ticketKey: "PROJ-1" });
    expect(shim.spawned[0].file).toBe(exe);
    expect(shim.spawned[0].args).toEqual(["--session-id", "new-1", "--mcp-config", config]);
    expect(shim.logs.some((l) => l.includes("memory MCP config not passed"))).toBe(false);
  });

  it("finds a pnpm shim's node on the login PATH and passes the shim's NODE_PATH on", async () => {
    const pnpmDir = "D:\\pnpm\\bin";
    const cli = "D:\\pnpm\\@anthropic-ai\\claude-code\\cli.js";
    const node = "C:\\Program Files\\nodejs\\node.exe";
    const files = new Map([[`${pnpmDir}\\claude.cmd`, PNPM_NODE_PATH_SHIM], [cli, ""], [node, ""]]);
    const launchFs = { read: (f: string) => files.get(f) ?? "", exists: (p: string) => files.has(p) };
    const found = await setup({ platform: "win32", claudePath: `${pnpmDir}\\claude.cmd`, launchFs, pathValue: "C:\\Program Files\\nodejs;C:\\Windows" });
    await found.service.open({ ticketKey: "PROJ-1" });
    expect(found.spawned[0].file).toBe(node);
    expect(found.spawned[0].args).toEqual([cli, "--session-id", "new-1"]);
    expect(found.spawned[0].opts.env.NODE_PATH).toBe(PNPM_NODE_PATH);
    // 登录 PATH 里没有 node：回退到 cmd.exe。
    const missing = await setup({ platform: "win32", claudePath: `${pnpmDir}\\claude.cmd`, launchFs, pathValue: "C:\\Windows" });
    await missing.service.open({ ticketKey: "PROJ-1" });
    expect(missing.spawned[0].file).toBe("cmd.exe");
  });

  it("asks for a memory catch-up sync of the ticket on every new or resumed session it starts (final review 6)", async () => {
    const synced: string[] = [];
    const { service, sessions } = await setup({ syncMemory: (key) => synced.push(key) });
    await service.open({ ticketKey: "PROJ-1" });
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1 });
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    // 已经开着的 session 只是切过去，不再同步；不存在的 ticket 什么都不做。
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    await service.open({ ticketKey: "NOPE-1" });
    expect(synced).toEqual(["PROJ-1", "PROJ-1"]);
  });

  it("opens the session anyway when starting the memory sync throws, and only logs it", async () => {
    const { service, spawned, logs } = await setup({
      syncMemory: () => {
        throw new Error("queue gone");
      },
    });
    expect(await service.open({ ticketKey: "PROJ-1" })).toMatchObject({ ok: true });
    expect(spawned).toHaveLength(1);
    expect(logs.some((l) => l.includes("memory sync for PROJ-1 not started"))).toBe(true);
  });

  it("starts a new session in the ticket workdir with Shipherd env", async () => {
    const { service, sessions, spawned, ticket } = await setup();
    expect(await service.open({ ticketKey: "PROJ-1" })).toEqual({ ok: true, termId: "new-1", alreadyOpen: false });
    expect(spawned[0].file).toBe("/bin/claude");
    expect(spawned[0].args).toEqual(["--session-id", "new-1"]);
    expect(spawned[0].opts.cwd).toBe(ticket.repos[0].worktreePath);
    expect(spawned[0].opts.env).toMatchObject({ PATH: "/login/bin", SHIPHERD_TICKET: "PROJ-1", SHIPHERD_SESSION: "new-1" });
    expect(sessions.get("new-1")).toMatchObject({ ticketKey: "PROJ-1", origin: "shipherd", cwd: ticket.repos[0].worktreePath });
  });

  it("resumes the head of a replaced chain in the session's own cwd", async () => {
    const { service, sessions, spawned } = await setup();
    sessions.insertIfAbsent({ id: "a", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "discovered", createdAt: 1 });
    sessions.insertIfAbsent({ id: "b", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 2 });
    sessions.setReplacedBy("a", "b");
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "a" })).toEqual({ ok: true, termId: "b", alreadyOpen: false });
    expect(spawned[0].args).toEqual(["--resume", "b"]);
    expect(spawned[0].opts.cwd).toBe("/elsewhere");
  });

  it("starts a session with no saved transcript fresh under the same id instead of resuming", async () => {
    const { service, sessions, spawned } = await setup({ transcripts: [] });
    sessions.insertIfAbsent({ id: "empty", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1 });
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "empty" })).toEqual({ ok: true, termId: "empty", alreadyOpen: false });
    expect(spawned[0].args).toEqual(["--session-id", "empty"]);
    expect(spawned[0].opts.cwd).toBe("/elsewhere");
  });

  it("never spawns a second claude for a session that is already open, even after /clear", async () => {
    const { service, sessions, spawned } = await setup();
    const first = await service.open({ ticketKey: "PROJ-1" });
    expect(first).toMatchObject({ ok: true, termId: "new-1" });
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "new-1" })).toEqual({ ok: true, termId: "new-1", alreadyOpen: true });

    // 终端里执行了 /clear：hook 把 new-1 链到了 c2
    sessions.insertIfAbsent({ id: "c2", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 3 });
    sessions.setReplacedBy("new-1", "c2");
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "c2" })).toEqual({ ok: true, termId: "new-1", alreadyOpen: true });
    expect(spawned).toHaveLength(1);
  });

  it("waits for the first health refresh before deciding claude is missing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { service, spawned } = await setup({ ready: () => gate });
    let settled = false;
    const p = service.open({ ticketKey: "PROJ-1" }).then((r) => ((settled = true), r));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    release();
    expect(await p).toMatchObject({ ok: true });
    expect(spawned).toHaveLength(1);
  });

  it("adds busyBy to a branch mismatch when another ticket uses the folder", async () => {
    const busy = await setup({ workMode: "branch", dirBusy: async () => ({ ticket: "PROJ-2", branch: "feature/PROJ-2" }) });
    expect(await busy.service.open({ ticketKey: "PROJ-1" })).toMatchObject({
      reason: "branch_mismatch", busyBy: { ticket: "PROJ-2", branch: "feature/PROJ-2" },
    });
    const free = await setup({ workMode: "branch", dirBusy: async () => null });
    expect(await free.service.open({ ticketKey: "PROJ-1" })).not.toHaveProperty("busyBy");
    const none = await setup({ workMode: "branch" });
    expect(await none.service.open({ ticketKey: "PROJ-1" })).not.toHaveProperty("busyBy");
  });

  it("still reports the mismatch when dirBusy throws", async () => {
    const { service, logs } = await setup({ workMode: "branch", dirBusy: async () => { throw new Error("boom"); } });
    const r = await service.open({ ticketKey: "PROJ-1" });
    expect(r).toMatchObject({ reason: "branch_mismatch" });
    expect(r).not.toHaveProperty("busyBy");
    expect(logs.some((l) => l.includes("dirBusy"))).toBe(true);
  });

  it("reports missing claude, unknown ticket and unknown session", async () => {
    const { service } = await setup({ claudePath: null });
    expect(await service.open({ ticketKey: "PROJ-1" })).toEqual({ ok: false, reason: "claude_missing" });
    expect(await service.open({ ticketKey: "NOPE-1" })).toEqual({ ok: false, reason: "no_ticket" });
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "ghost" })).toEqual({ ok: false, reason: "no_session" });
  });

  it("stops on a branch mismatch unless forced", async () => {
    const { service, spawned, repo, ticket } = await setup({ workMode: "branch" });
    expect(await service.open({ ticketKey: "PROJ-1" })).toEqual({
      ok: false, reason: "branch_mismatch", repoId: ticket.repos[0].id, current: "main", expected: "feature/PROJ-1", dirty: false,
    });
    writeFileSync(join(repo, "README.md"), "dirty\n");
    expect(await service.open({ ticketKey: "PROJ-1" })).toMatchObject({ reason: "branch_mismatch", dirty: true });
    expect(spawned).toHaveLength(0);
    expect(await service.open({ ticketKey: "PROJ-1", force: true })).toMatchObject({ ok: true });
    expect(spawned[0].opts.cwd).toBe(repo);
  });
  it("prefills a single line even when the request text has newlines", async () => {
    const { service, spawned } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    spawned[0].pty.emit("ready");
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "new-1", prefill: "继续\n做 PROJ-1\r\n" })).toMatchObject({ alreadyOpen: true });
    expect(spawned[0].pty.written).toEqual(["继续 做 PROJ-1"]);
  });
});

describe("SessionService views", () => {
  it("ticketViews hides replaced sessions and marks open/waiting ones", async () => {
    const { service, sessions } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 1 });
    sessions.insertIfAbsent({ id: "c2", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 1 });
    sessions.setReplacedBy("old", "c2");
    sessions.setWaiting("new-1", true, 2000);
    const [view] = service.ticketViews();
    expect(view.effectiveStatus).toBe("active");
    expect(view.waiting).toBe(true);
    expect(view.sessions.map((s) => [s.id, s.termId])).toEqual([["new-1", "new-1"], ["c2", null]]);
  });

  it("views carry the chain root id", async () => {
    const { service, sessions } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 1 });
    sessions.insertIfAbsent({ id: "c2", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 1 });
    sessions.setReplacedBy("old", "c2");
    const [view] = service.ticketViews();
    expect(view.sessions.map((s) => [s.id, s.rootId])).toEqual([["new-1", "new-1"], ["c2", "old"]]);
  });

  it("ticketHeads matches ticketViews().sessions: dismissed with an open terminal stays, dismissed without goes", async () => {
    const { service, sessions } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    sessions.insertIfAbsent({ id: "gone", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 1 });
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 1 });
    sessions.insertIfAbsent({ id: "c2", ticketKey: "PROJ-1", cwd: "/x", origin: "shipherd", createdAt: 1 });
    sessions.setReplacedBy("old", "c2");
    sessions.dismiss("gone", 5);
    sessions.dismiss("new-1", 5);
    const ids = service.ticketHeads("PROJ-1").map((s) => s.id);
    expect(ids).toContain("new-1");
    expect(ids).not.toContain("gone");
    expect(ids).not.toContain("old");
    expect(ids).toEqual(service.ticketViews()[0].sessions.map((s) => s.id));
    expect(service.ticketHeads("NOPE")).toEqual([]);
  });

  it("unclaimed is empty while showOutsideSessions is off (the default)", async () => {
    const { service, sessions } = await setup();
    sessions.insertIfAbsent({ id: "u1", ticketKey: null, cwd: "/w", origin: "discovered", lastActivityAt: 900, createdAt: 900 });
    expect(service.unclaimed()).toEqual([]);
    expect(service.unclaimedCount()).toBe(0);
  });

  it("unclaimedCount is unclaimed().length without building the list (BTL-275)", async () => {
    const { service, sessions, settings } = await setup();
    settings.set("showOutsideSessions", "1");
    for (const id of ["u1", "u2", "u3"]) sessions.insertIfAbsent({ id, ticketKey: null, cwd: "/w", origin: "discovered", lastActivityAt: 900, createdAt: 900 });
    // 7 天之前的不算
    sessions.insertIfAbsent({ id: "old", ticketKey: null, cwd: "/w", origin: "discovered", lastActivityAt: -1e12, createdAt: -1e12 });
    service.dismiss("u3");
    const list = vi.spyOn(sessions, "listUnclaimed");
    expect(service.unclaimedCount()).toBe(2);
    expect(list).not.toHaveBeenCalled();
    expect(service.unclaimedCount()).toBe(service.unclaimed().length);
  });

  it("unclaimed suggests tickets and claim/dismiss work", async () => {
    const { service, sessions, settings } = await setup();
    settings.set("showOutsideSessions", "1");
    sessions.insertIfAbsent({ id: "u1", ticketKey: null, cwd: "/w", origin: "discovered", gitBranch: "feature/proj-1-x", lastActivityAt: 900, createdAt: 900 });
    sessions.insertIfAbsent({ id: "u2", ticketKey: null, cwd: "/w", origin: "discovered", firstPrompt: "看 PROJ-77", lastActivityAt: 900, createdAt: 900 });
    const list = service.unclaimed();
    expect(list.map((s) => [s.id, s.suggestedTicket, s.suggestionExists])).toEqual([["u1", "PROJ-1", true], ["u2", "PROJ-77", false]]);
    service.claim("u1", "PROJ-1");
    service.dismiss("u2");
    expect(service.unclaimed()).toEqual([]);
    expect(() => service.claim("u2", "NOPE-1")).toThrow();
  });
});

describe("SessionService orphan rows", () => {
  it("removes the row it inserted when claude cannot be spawned", async () => {
    const { service, sessions } = await setup({
      factory: () => {
        throw new Error("spawn ENOENT");
      },
    });
    await expect(service.open({ ticketKey: "PROJ-1" })).rejects.toThrow("spawn ENOENT");
    expect(sessions.listByTicket("PROJ-1")).toEqual([]);
  });

  it("forgets a new session that exited before the first message and keeps real ones", async () => {
    const { service, sessions } = await setup({ transcripts: [] });
    await service.open({ ticketKey: "PROJ-1" });
    await service.open({ ticketKey: "PROJ-1" });
    sessions.fillDetails("new-2", { firstPrompt: "修登录" });
    service.handleExit("new-1");
    service.handleExit("new-2");
    expect(sessions.get("new-1")).toBeNull();
    expect(sessions.get("new-2")).not.toBeNull();
  });

  it("keeps a new session that the terminal host took down: it is resumed under the same id (BTL-300)", async () => {
    const { service, sessions } = await setup({ transcripts: [] });
    await service.open({ ticketKey: "PROJ-1" });
    service.handleExit("new-1", { hostLost: true });
    expect(sessions.get("new-1")).not.toBeNull();
  });

  it("keeps the row when the transcript state cannot be determined", async () => {
    const { service, sessions } = await setup({ transcriptState: "unknown" });
    await service.open({ ticketKey: "PROJ-1" });
    service.handleExit("new-1");
    expect(sessions.get("new-1")).not.toBeNull();
  });

  it("keeps sessions that have a transcript", async () => {
    const { service, sessions } = await setup({ transcripts: ["new-1"] });
    await service.open({ ticketKey: "PROJ-1" });
    service.handleExit("new-1");
    expect(sessions.get("new-1")).not.toBeNull();
  });
});

describe("SessionService.handleExit clears the waiting mark (a dead process cannot be waiting)", () => {
  const row = (id: string) => ({ id, ticketKey: "PROJ-1", cwd: "/w", origin: "shipherd" as const, firstPrompt: "修登录", lastActivityAt: 500, createdAt: 1 });

  it("clears it on a session that stays, and leaves its last activity alone: ending it is not activity", async () => {
    const { service, sessions } = await setup();
    sessions.insertIfAbsent(row("s-1"));
    sessions.setWaiting("s-1", true, 600);
    service.handleExit("s-1");
    expect(sessions.get("s-1")).toMatchObject({ waitingForInput: false, lastActivityAt: 600 });
  });

  it("clears it on the head after /clear: the terminal keeps the id it started with", async () => {
    const { service, sessions } = await setup();
    sessions.insertIfAbsent(row("s-1"));
    sessions.insertIfAbsent(row("after-clear"));
    sessions.setReplacedBy("s-1", "after-clear", "clear");
    sessions.setWaiting("after-clear", true, 600);
    service.handleExit("s-1");
    expect(sessions.get("after-clear")).toMatchObject({ waitingForInput: false, lastActivityAt: 600 });
  });

  it("leaves other sessions of the ticket waiting", async () => {
    const { service, sessions } = await setup();
    sessions.insertIfAbsent(row("s-1"));
    sessions.insertIfAbsent(row("s-2"));
    sessions.setWaiting("s-1", true, 600);
    sessions.setWaiting("s-2", true, 600);
    service.handleExit("s-1");
    expect(sessions.get("s-2")?.waitingForInput).toBe(true);
  });

  it("still forgets an empty session", async () => {
    const { service, sessions } = await setup({ transcripts: [] });
    await service.open({ ticketKey: "PROJ-1" });
    sessions.setWaiting("new-1", true, 600);
    service.handleExit("new-1");
    expect(sessions.get("new-1")).toBeNull();
  });

  it("does not touch a session that was not waiting", async () => {
    const { service, sessions } = await setup();
    sessions.insertIfAbsent({ ...row("s-1"), lastActivityAt: null });
    service.handleExit("s-1");
    expect(sessions.get("s-1")).toMatchObject({ waitingForInput: false, lastActivityAt: null });
  });
});

describe("SessionService.pruneEmptySessions (startup, after a quit that skipped handleExit)", () => {
  const row = (id: string, extra: Partial<{ origin: "shipherd" | "discovered"; firstPrompt: string }> = {}) => ({
    id, ticketKey: "PROJ-1", cwd: "/w", origin: extra.origin ?? ("shipherd" as const), firstPrompt: extra.firstPrompt ?? null, createdAt: 1,
  });

  it("deletes only Shipherd sessions with no prompt, no replacement and no transcript", async () => {
    const { service, sessions } = await setup({ transcripts: ["has-transcript"] });
    sessions.insertIfAbsent(row("empty"));
    sessions.insertIfAbsent(row("prompted", { firstPrompt: "修登录" }));
    sessions.insertIfAbsent(row("discovered", { origin: "discovered" }));
    sessions.insertIfAbsent(row("has-transcript"));
    sessions.insertIfAbsent(row("cleared"));
    sessions.insertIfAbsent(row("after-clear", { firstPrompt: "继续" }));
    sessions.setReplacedBy("cleared", "after-clear");
    expect(service.pruneEmptySessions()).toBe(1);
    expect(sessions.get("empty")).toBeNull();
    for (const id of ["prompted", "discovered", "has-transcript", "cleared", "after-clear"]) expect(sessions.get(id), id).not.toBeNull();
  });

  it("keeps rows whose transcript state is unknown", async () => {
    const { service, sessions } = await setup({ transcriptState: "unknown" });
    sessions.insertIfAbsent(row("empty"));
    expect(service.pruneEmptySessions()).toBe(0);
    expect(sessions.get("empty")).not.toBeNull();
  });

  it("never deletes a session whose terminal is still open", async () => {
    const { service, sessions } = await setup({ transcripts: [] });
    await service.open({ ticketKey: "PROJ-1" });
    sessions.insertIfAbsent(row("orphan"));
    expect(service.pruneEmptySessions()).toBe(1);
    expect(sessions.get("new-1")).not.toBeNull();
    expect(sessions.get("orphan")).toBeNull();
  });
});

describe("SessionService.hasOpenTerminal", () => {
  it("is true only while one of the ticket's terminals is running", async () => {
    const { service, spawned, tickets, ticketService, repo } = await setup();
    await ticketService.create({ key: "PROJ-2", repoPath: repo, workMode: "branch" });
    expect(service.hasOpenTerminal("PROJ-1")).toBe(false);
    await service.open({ ticketKey: "PROJ-1" });
    expect(service.hasOpenTerminal("PROJ-1")).toBe(true);
    expect(service.hasOpenTerminal("PROJ-2")).toBe(false);
    spawned[0].pty.emitExit(0);
    expect(service.hasOpenTerminal("PROJ-1")).toBe(false);
    expect(tickets.get("PROJ-2")).not.toBeNull();
  });
});

describe("SessionService.open after the ticket's work mode changed", () => {
  it("warns before resuming an old session in a worktree that left the ticket branch; force opens it there", async () => {
    const { service, sessions, ticket, ticketService, spawned } = await setup({ workMode: "worktree" });
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: ticket.repos[0].worktreePath!, origin: "shipherd", createdAt: 1, repoId: ticket.repos[0].id });
    await ticketService.updateRepo({ repoId: ticket.repos[0].id, workMode: "branch" }, { terminalsOpen: false });
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "old" })).toEqual({
      ok: false, reason: "old_workdir", cwd: ticket.repos[0].worktreePath, current: "HEAD", expected: "feature/PROJ-1",
    });
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "old", force: true })).toMatchObject({ ok: true, termId: "old" });
    expect(spawned[0].opts.cwd).toBe(ticket.repos[0].worktreePath);
  });

  it("does not open sessions while the ticket is being changed", async () => {
    const { service, ticketService, ticket } = await setup({ workMode: "worktree" });
    const update = ticketService.updateRepo({ repoId: ticket.repos[0].id, workMode: "branch" }, { terminalsOpen: false });
    expect(await service.open({ ticketKey: "PROJ-1", force: true })).toEqual({ ok: false, reason: "ticket_busy" });
    await update;
  });
});

describe("SessionService with several repos", () => {
  async function multi() {
    const env = await setup({ workMode: "worktree" });
    const api = makeRepo();
    await env.ticketService.addRepo({ ticketKey: "PROJ-1", repoPath: api, workMode: "worktree" });
    const t = env.tickets.get("PROJ-1")!;
    return { ...env, api, web: t.repos[0], apiRepo: t.repos[1] };
  }

  it("asks which repo when there are several, and opens in the chosen one", async () => {
    const { service, spawned, sessions, web, apiRepo } = await multi();
    expect(await service.open({ ticketKey: "PROJ-1" })).toEqual({ ok: false, reason: "pick_repo" });
    expect(await service.open({ ticketKey: "PROJ-1", repoId: 999 })).toEqual({ ok: false, reason: "no_repo" });
    await service.open({ ticketKey: "PROJ-1", repoId: apiRepo.id });
    expect(spawned[0].opts.cwd).toBe(apiRepo.worktreePath);
    expect(sessions.get("new-1")).toMatchObject({ repoId: apiRepo.id, coordinator: false, spawnedBy: null });
    await service.open({ ticketKey: "PROJ-1", repoId: web.id });
    expect(spawned[1].opts.cwd).toBe(web.worktreePath);
  });

  it("resumes an old ticket coordinator (BTL-246) as a plain ticket session in the ticket workspace", async () => {
    const asked: string[] = [];
    const seen: string[] = [];
    const env = await setup({ workMode: "worktree", guidePath: (kind) => (asked.push(kind), null), mcpConfig: (key) => (seen.push(key), null) });
    const api = makeRepo();
    await env.ticketService.addRepo({ ticketKey: "PROJ-1", repoPath: api, workMode: "worktree" });
    const ws = env.ticketService.workspaceDir("PROJ-1");
    // 迁移以后的样子：隐藏、没有仓库、coordinator 清掉了。
    env.sessions.insertIfAbsent({ id: "old-boss", ticketKey: "PROJ-1", cwd: ws, origin: "shipherd", createdAt: 1, repoId: null });
    expect(await env.service.open({ ticketKey: "PROJ-1", sessionId: "old-boss" })).toMatchObject({ ok: true });
    expect(env.spawned[0].opts.cwd).toBe(ws);
    // 不再给每个仓库一个 --add-dir；工具和说明都是 ticket session 的。
    expect(env.spawned[0].args).toEqual(["--resume", "old-boss"]);
    expect(asked).toEqual(["ticket"]);
    expect(seen).toEqual(["PROJ-1"]);
  });

  it("opens nothing on a ticket without repos", async () => {
    const { service, ticketService } = await setup();
    await ticketService.create({ key: "BARE-1" });
    expect(await service.open({ ticketKey: "BARE-1" })).toEqual({ ok: false, reason: "no_repo" });
  });

  it("counts terminals per repo: the repo's own and sessions of no known repo", async () => {
    const { service, sessions, web, apiRepo, ticketService } = await multi();
    await service.open({ ticketKey: "PROJ-1", repoId: web.id });
    expect(service.hasOpenTerminal("PROJ-1", web.id)).toBe(true);
    expect(service.hasOpenTerminal("PROJ-1", apiRepo.id)).toBe(false);
    sessions.insertIfAbsent({ id: "nowhere", ticketKey: "PROJ-1", cwd: ticketService.workspaceDir("PROJ-1"), origin: "shipherd", createdAt: 1, repoId: null });
    await service.open({ ticketKey: "PROJ-1", sessionId: "nowhere" });
    expect(service.hasOpenTerminal("PROJ-1", apiRepo.id)).toBe(true);
    expect(service.hasOpenTerminal("PROJ-2", web.id)).toBe(false);
    expect(service.openTerminalCount("PROJ-1")).toBe(2);
  });

  it("liveSessionCheck answers like hasLiveSession, from one read of the open and hibernated heads (BTL-299: the PR watcher asks per repo and per PR)", async () => {
    const { service, sessions, web, apiRepo, ticketService } = await multi();
    await service.open({ ticketKey: "PROJ-1", repoId: web.id });
    await ticketService.create({ key: "PROJ-2" });
    sessions.insertIfAbsent({ id: "asleep", ticketKey: "PROJ-2", cwd: ticketService.workspaceDir("PROJ-2"), origin: "shipherd", createdAt: 1, repoId: apiRepo.id });
    sessions.setHibernated("asleep", 5, "idle", null);
    const listed = vi.spyOn(sessions, "listHibernated");
    const live = service.liveSessionCheck();
    const asks: [string, number | undefined][] = [["PROJ-1", web.id], ["PROJ-1", apiRepo.id], ["PROJ-1", undefined], ["PROJ-2", apiRepo.id], ["PROJ-2", web.id], ["PROJ-3", undefined]];
    expect(asks.map(([k, id]) => live(k, id))).toEqual([true, false, true, true, false, false]);
    expect(listed).toHaveBeenCalledTimes(1);
    expect(asks.map(([k, id]) => service.hasLiveSession(k, id))).toEqual([true, false, true, true, false, false]);
  });

  it("files a claimed session under the repo its directory is in", async () => {
    const { service, sessions, apiRepo } = await multi();
    sessions.insertIfAbsent({ id: "ext", ticketKey: null, cwd: join(apiRepo.worktreePath!, "src"), origin: "discovered", createdAt: 1 });
    service.claim("ext", "PROJ-1");
    expect(sessions.get("ext")).toMatchObject({ ticketKey: "PROJ-1", repoId: apiRepo.id });
  });
});

describe("SessionService.hide / unhide", () => {
  it("hides a finished session from the ticket list (records kept), refuses a running one, and can bring it back", async () => {
    const { service, sessions, spawned } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    expect(() => service.hide("new-1")).toThrow(expect.objectContaining({ code: "sessions_open" }));
    spawned[0].pty.emitExit(0);
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/w", origin: "shipherd", createdAt: 1, firstPrompt: "旧的对话" });
    service.hide("old");
    const [view] = service.ticketViews();
    expect(view.sessions.map((s) => s.id)).not.toContain("old");
    expect(view.hiddenSessions.map((s) => s.id)).toEqual(["old"]);
    expect(sessions.get("old")).toMatchObject({ ticketKey: "PROJ-1", firstPrompt: "旧的对话", dismissed: true });

    // 隐藏的 session 等你输入也不在侧栏亮灯。
    sessions.setWaiting("old", true, 2000);
    expect(service.ticketViews()[0].waiting).toBe(false);

    service.unhide("old");
    expect(service.ticketViews()[0].sessions.map((s) => s.id)).toContain("old");
    expect(service.ticketViews()[0].hiddenSessions).toEqual([]);
    expect(() => service.hide("no-such")).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("keeps showing a hidden session while its terminal runs again", async () => {
    const { service, sessions } = await setup({ transcripts: ["old"] });
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/w", origin: "shipherd", createdAt: 1 });
    service.hide("old");
    await service.open({ ticketKey: "PROJ-1", sessionId: "old", force: true });
    const [view] = service.ticketViews();
    expect(view.sessions.map((s) => s.id)).toContain("old");
    expect(view.hiddenSessions).toEqual([]);
  });
});

describe("FeatureView.activity", () => {
  const activity = (sessionId: string, over: Partial<SessionActivity> = {}): SessionActivity => ({
    sessionId, kind: "command", detail: null, background: false, startedAt: null, lastOutputAt: null, stuck: false, reason: null, action: null, lastOutput: [], ...over,
  });

  /** 一个 feature 下的 DMS-1，上面开着 terminals 里的这些终端；activities 是假的 ActivityMonitor.get。 */
  function setupFeature(terminals: string[], activities: Record<string, SessionActivity>) {
    const db = memDb();
    const tickets = new TicketsRepo(db);
    const sessions = new SessionsRepo(db);
    const features = new FeaturesRepo(db);
    const settings = new SettingsRepo(db);
    const featureId = features.insert({ name: "f", workspaceDir: tempDir("shipherd-fv-"), createdAt: 1 });
    tickets.insert({ key: "DMS-1", title: null, status: "active", statusManual: null, createdAt: 1, archivedAt: null, featureId });
    const { factory } = fakePtyFactory();
    const pty = new PtyManager(factory, { data: () => undefined, exit: () => undefined });
    for (const id of terminals) {
      sessions.insertIfAbsent({ id, ticketKey: "DMS-1", cwd: "/w", origin: "shipherd", createdAt: 1 });
      pty.open(id, { file: "/bin/claude", args: [] }, { cwd: "/w", env: {} });
    }
    const service = new SessionService({
      tickets, sessions, settings, features, pty,
      ticketService: new TicketService({ tickets, features, settings, now: () => 1, workspacesDir: tempDir("shipherd-ws-") }),
      ready: async () => undefined,
      transcriptExists: () => true,
      transcriptState: () => "present",
      claude: () => ({ path: "/bin/claude", pathValue: "" }),
      newId: () => "x",
      now: () => 1000,
      platform: "darwin",
      baseEnv: {},
      activity: (id) => activities[id] ?? null,
    });
    return { service, sessions };
  }

  it("is empty for a ticket without a live session", () => {
    const { service, sessions } = setupFeature([], { gone: activity("gone") });
    sessions.insertIfAbsent({ id: "gone", ticketKey: "DMS-1", cwd: "/w", origin: "shipherd", createdAt: 1 });
    expect(service.featureViews()[0].activity).toEqual({});
  });

  it("keys the activity by ticket", () => {
    const a = activity("s1", { kind: "edit", detail: "a.ts" });
    expect(setupFeature(["s1"], { s1: a }).service.featureViews()[0].activity).toEqual({ "DMS-1": a });
  });

  it("skips a session the monitor has not read yet", () => {
    const a = activity("s2");
    expect(setupFeature(["s1", "s2"], { s2: a }).service.featureViews()[0].activity["DMS-1"]).toEqual(a);
  });

  it.each<[string, Partial<SessionActivity>, Partial<SessionActivity>]>([
    ["stuck over approval", { stuck: true }, { kind: "approval" }],
    ["stuck over waiting", { stuck: true, lastOutputAt: 1 }, { kind: "waiting", lastOutputAt: 9 }],
    ["approval over waiting", { kind: "approval" }, { kind: "waiting", lastOutputAt: 9 }],
    ["waiting over recent activity", { kind: "waiting", lastOutputAt: 1 }, { kind: "edit", lastOutputAt: 9 }],
    ["the most recent activity", { kind: "test", lastOutputAt: 9 }, { kind: "edit", lastOutputAt: 1 }],
  ])("picks %s, in either order", (_name, winner, loser) => {
    const w = activity("w", winner);
    const l = activity("l", loser);
    expect(setupFeature(["w", "l"], { w, l }).service.featureViews()[0].activity["DMS-1"]).toEqual(w);
    expect(setupFeature(["l", "w"], { w, l }).service.featureViews()[0].activity["DMS-1"]).toEqual(w);
  });
});

describe("SessionService.openLessonRun (lessons visibility task 7)", () => {
  async function lessonSetup() {
    const lessonsWorkspace = join(tempDir("shipherd-home-"), "workspaces", "_lessons");
    const guides: [GuideKind, string[]][] = [];
    const h = await setup({ lessonsWorkspace, guidePath: (kind, paths) => (guides.push([kind, paths]), null), mcpSettings: () => "/mcp/approve.json" });
    h.db.prepare(`INSERT INTO lesson_repos (slug, local_path, created_at) VALUES ('acme/app', ?, 1)`).run(h.repo);
    const runId = Number(h.db.prepare(`INSERT INTO lesson_runs (repo_slug, pr_number, origin, status, started_at) VALUES ('acme/app', 7, 'merged', 'failed', 1)`).run().lastInsertRowid);
    const req = { runId, repoPath: h.repo, file: join(lessonsWorkspace, `run-${runId}.md`), label: `lesson run ${runId}` };
    return { ...h, lessonsWorkspace, guides, runId, req };
  }

  it("openLessonRun starts in _lessons with the repo added and submits the task", async () => {
    const { service, spawned, sessions, submitted, guides, lessonsWorkspace, repo, runId, req } = await lessonSetup();
    expect(await service.openLessonRun(req)).toEqual({ ok: true, termId: "new-1", alreadyOpen: false });
    expect(spawned[0].opts.cwd).toBe(lessonsWorkspace);
    expect(existsSync(lessonsWorkspace)).toBe(true);
    // 没有 Shipherd 的 MCP；仓库加进来，它的 .mcp.json 审批照旧。
    expect(spawned[0].args).toEqual(["--session-id", "new-1", "--settings", "/mcp/approve.json", "--add-dir", repo]);
    expect(guides).toEqual([["lessons", []]]);
    expect(sessions.get("new-1")).toMatchObject({ ticketKey: null, featureId: null, shipherd: false, coordinator: false, lessonRunId: runId, origin: "shipherd" });
    await new Promise((r) => setImmediate(r));
    expect(submitted).toEqual([["new-1", M().lessonRunTask(req.file)]]);
  });

  it("openLessonRun returns the open terminal", async () => {
    const { service, spawned, submitted, req } = await lessonSetup();
    await service.openLessonRun(req);
    expect(await service.openLessonRun(req)).toEqual({ ok: true, termId: "new-1", alreadyOpen: true });
    expect(spawned).toHaveLength(1);
    await new Promise((r) => setImmediate(r));
    expect(submitted).toHaveLength(1);
  });

  it("shipherdView lesson sessions carry their root id", async () => {
    const { service, sessions, runId } = await lessonSetup();
    sessions.insertIfAbsent({ id: "l1", ticketKey: null, cwd: "/x", origin: "shipherd", createdAt: 1, lessonRunId: runId });
    expect(service.shipherdView().lessonSessions.map((s) => [s.id, s.rootId])).toEqual([["l1", "l1"]]);
  });

  it("openLessonRun reopens a closed session without submitting", async () => {
    const { service, spawned, sessions, submitted, runId, req } = await lessonSetup();
    const elsewhere = tempDir("shipherd-lessons-old-");
    sessions.insertIfAbsent({ id: "old", ticketKey: null, cwd: elsewhere, origin: "shipherd", createdAt: 1, lessonRunId: runId });
    sessions.insertIfAbsent({ id: "old-2", ticketKey: null, cwd: elsewhere, origin: "shipherd", createdAt: 2 });
    sessions.setReplacedBy("old", "old-2", "clear");
    sessions.dismiss("old-2");
    expect(await service.openLessonRun(req)).toEqual({ ok: true, termId: "old-2", alreadyOpen: false });
    expect(spawned[0].args.slice(0, 2)).toEqual(["--resume", "old-2"]);
    expect(spawned[0].opts.cwd).toBe(elsewhere);
    // 用户点了打开：隐藏着的也重新显示。
    expect(sessions.get("old-2")?.dismissed).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(submitted).toEqual([]);
  });

  it("openLessonRun reports a missing claude", async () => {
    const lessonsWorkspace = join(tempDir("shipherd-home-"), "workspaces", "_lessons");
    const { service, spawned } = await setup({ lessonsWorkspace, claudePath: null });
    expect(await service.openLessonRun({ runId: 1, repoPath: "/r", file: "/f.md", label: "x" })).toEqual({ ok: false, reason: "claude_missing" });
    expect(spawned).toEqual([]);
  });

  it("shipherdView lists lesson sessions with their terminals, not among the Shipherd sessions", async () => {
    const { service, sessions, runId, req } = await lessonSetup();
    await service.openLessonRun(req);
    sessions.insertIfAbsent({ id: "closed", ticketKey: null, cwd: "/x", origin: "shipherd", createdAt: 1, lessonRunId: runId });
    sessions.insertIfAbsent({ id: "hidden", ticketKey: null, cwd: "/x", origin: "shipherd", createdAt: 1, lessonRunId: runId });
    sessions.dismiss("hidden");
    const view = service.shipherdView();
    expect(view.sessions).toEqual([]);
    expect(view.lessonSessions.map((s) => [s.id, s.termId])).toEqual([["new-1", "new-1"], ["closed", null]]);
  });
});

describe("default model (BTL-311)", () => {
  const argModel = (args: string[]) => (args.includes("--model") ? args[args.indexOf("--model") + 1] : null);

  it("launches new, resumed and fix sessions with the default", async () => {
    const { service, sessions, settings, spawned, pty } = await setup({ shipherdWorkspace: tempDir("shipherd-ctl-") });
    settings.set("defaultModel", "sonnet");
    await service.open({ ticketKey: "PROJ-1" });
    await service.open({ ticketKey: "PROJ-1" }, { model: "opus" });
    await service.openShipherd({});
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1, model: "opus" });
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    pty.kill("new-1");
    service.handleExit("new-1");
    expect(await service.open({ ticketKey: "PROJ-1", sessionId: "new-1" })).toMatchObject({ ok: true, alreadyOpen: false });
    expect(spawned.map((s) => argModel(s.args))).toEqual(["sonnet", "sonnet", "sonnet", "sonnet", "sonnet"]);
    expect(spawned[0].opts.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("sonnet");
  });

  it("uses the current setting on reopen, not the one at creation", async () => {
    const { service, settings, spawned, pty } = await setup();
    settings.set("defaultModel", "sonnet");
    await service.open({ ticketKey: "PROJ-1" });
    pty.kill("new-1");
    service.handleExit("new-1");
    settings.set("defaultModel", "opus");
    await service.open({ ticketKey: "PROJ-1", sessionId: "new-1" });
    expect(argModel(spawned[1].args)).toBe("opus");
  });

  it("keeps what the user picked with /model, even above the default", async () => {
    const { service, sessions, settings, spawned } = await setup();
    settings.set("defaultModel", "sonnet");
    sessions.insertIfAbsent({ id: "old", ticketKey: "PROJ-1", cwd: "/elsewhere", origin: "shipherd", createdAt: 1 });
    sessions.setModel("old", "opus", true);
    await service.open({ ticketKey: "PROJ-1", sessionId: "old" });
    expect(argModel(spawned[0].args)).toBe("opus");
  });

  it("keeps a session's lower model (a limit switch) instead of replacing it with the default", async () => {
    const { service, sessions, settings, spawned, pty } = await setup();
    settings.set("defaultModel", "sonnet");
    await service.open({ ticketKey: "PROJ-1" });
    sessions.setModel("new-1", "haiku");
    expect(service.modelStale("new-1")).toBe(true);
    pty.kill("new-1");
    service.handleExit("new-1");
    await service.open({ ticketKey: "PROJ-1", sessionId: "new-1" });
    expect(argModel(spawned[1].args)).toBe("haiku");
    expect(service.modelStale("new-1")).toBe(false);
  });

  it("says whether an open terminal runs on something else than the setting asks for", async () => {
    const { service, settings } = await setup();
    await service.open({ ticketKey: "PROJ-1" });
    expect(service.modelStale("new-1")).toBe(false);
    settings.set("defaultModel", "sonnet");
    expect(service.modelStale("new-1")).toBe(true);
    await service.open({ ticketKey: "PROJ-1" });
    expect(service.modelStale("new-2")).toBe(false);
  });
});
