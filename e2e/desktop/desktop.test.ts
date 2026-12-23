import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backgroundBundle } from "./electron-app";
import { guardFailure } from "./guard";

const E2E = resolve(__dirname, "..");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("desktop guard (BTL-321)", () => {
  it("passes a sampler that ran and saw nothing", () => {
    expect(guardFailure("R\nH 20\n", true)).toBeNull();
  });
  it("fails on any violation and names it", () => {
    expect(guardFailure("R\nV dock 42 Electron\nV window 42 Electron 1280x820\n", true)).toMatch(/dock 42[\s\S]*window 42/);
  });
  it("fails when the sampler never started or died early, so a broken guard cannot pass", () => {
    expect(guardFailure("", true)).toMatch(/never started/);
    expect(guardFailure("R\n", false)).toMatch(/stopped/);
  });
  it("fails when the sampler stopped reporting, even though its process is still alive", () => {
    expect(guardFailure("R\nH 20\n", true, { silentMs: 31_000 })).toMatch(/went silent/);
    expect(guardFailure("R\nH 20\n", true, { silentMs: 5_000 })).toBeNull();
  });
  it("fails when a test launched the app but the sampler never recognised it", () => {
    expect(guardFailure("R\nH 20\n", true, { launched: true })).toMatch(/never saw/);
    expect(guardFailure("R\nS 42\n", true, { launched: true })).toBeNull();
  });
});

describe.skipIf(process.platform !== "darwin")("background Electron bundle (BTL-321)", () => {
  it("copies the bundle once and marks only the copy as a background app", () => {
    const dir = mkdtempSync(join(tmpdir(), "shipherd-bundle-"));
    dirs.push(dir);
    const src = join(dir, "dist", "Electron.app");
    mkdirSync(join(src, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(src, "Contents", "MacOS", "Electron"), "bin");
    writeFileSync(join(src, "Contents", "Info.plist"), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict></dict></plist>');
    const exe = backgroundBundle(join(src, "Contents", "MacOS", "Electron"), join(dir, "cache"));
    expect(exe).toBe(join(dir, "cache", "Electron.app", "Contents", "MacOS", "Electron"));
    const lsui = (app: string) => execFileSync("plutil", ["-convert", "json", "-o", "-", join(app, "Contents", "Info.plist")], { encoding: "utf8" });
    expect(JSON.parse(lsui(join(dir, "cache", "Electron.app"))).LSUIElement).toBe(true);
    expect(JSON.parse(lsui(src)).LSUIElement).toBeUndefined();
    writeFileSync(exe, "kept");
    expect(backgroundBundle(join(src, "Contents", "MacOS", "Electron"), join(dir, "cache"))).toBe(exe);
    expect(readFileSync(exe, "utf8")).toBe("kept");
    expect(readdirSync(join(dir, "cache"))).toEqual(["Electron.app"]);
    expect(existsSync(exe)).toBe(true);
  });
});

/** 起应用只有 fixtures.ts 一个入口：别处直接 electron.launch 会绕过后台窗口。 */
describe("e2e launch entry point (BTL-321)", () => {
  it("only fixtures.ts imports Playwright's electron launcher", () => {
    const files = (readdirSync(E2E, { recursive: true, encoding: "utf8" }) as string[]).filter((f) => /\.[cm]?[jt]s$/.test(f) && !f.endsWith(".test.ts"));
    const launching = files.filter((f) => /import\s*\{[^}]*\b_electron\b[^}]*\}\s*from/.test(readFileSync(join(E2E, f), "utf8")));
    expect(launching).toEqual(["fixtures.ts"]);
  });
});
