import { describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { createNodePtyFactory } from "./pty-node";

const fakePty = (): IPty => ({ pid: 7, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() }) as unknown as IPty;
const optsOf = (spawn: { mock: { calls: unknown[][] } }, i: number): Record<string, unknown> => spawn.mock.calls[i]![2] as Record<string, unknown>;
const opts = { cwd: "/w", env: {}, cols: 80, rows: 24 };

describe("createNodePtyFactory (BTL-294 bundled ConPTY)", () => {
  it("passes useConptyDll only on win32 with the setting on", () => {
    for (const [plat, on, want] of [["win32", true, true], ["win32", false, false], ["darwin", true, false]] as const) {
      const spawn = vi.fn<(...a: unknown[]) => IPty>(() => fakePty());
      createNodePtyFactory({ spawn, platform: plat, bundledConpty: () => on })("cmd", [], opts);
      const o = optsOf(spawn, 0);
      expect(o.useConptyDll === true, `${plat}/${on}`).toBe(want);
      if (!want) expect("useConptyDll" in o).toBe(false);
    }
  });

  it("falls back to the system ConPTY and logs when the bundled one cannot load", () => {
    const spawn = vi.fn((_f: string, _a: string[], o: Record<string, unknown>) => {
      if (o.useConptyDll) throw new Error("Cannot find conpty.dll at C:\\x\\conpty.dll");
      return fakePty();
    });
    const log = vi.fn();
    const p = createNodePtyFactory({ spawn: spawn as never, platform: "win32", bundledConpty: () => true, log })("cmd", ["/c"], opts);
    expect(p.pid).toBe(7);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(optsOf(spawn, 1).useConptyDll).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("falling back"), expect.any(Error));
  });

  it("still throws when the system ConPTY fails too, and reads the setting at every spawn", () => {
    const spawn = vi.fn(() => { throw new Error("boom"); });
    expect(() => createNodePtyFactory({ spawn, platform: "linux" })("sh", [], opts)).toThrow("boom");
    let on = false;
    const s2 = vi.fn<(...a: unknown[]) => IPty>(() => fakePty());
    const f = createNodePtyFactory({ spawn: s2, platform: "win32", bundledConpty: () => on });
    f("a", [], opts);
    on = true;
    f("a", [], opts);
    expect(optsOf(s2, 0).useConptyDll).toBeUndefined();
    expect(optsOf(s2, 1).useConptyDll).toBe(true);
  });
});
