import { describe, expect, it } from "vitest";
import type { CoreInit } from "../../shared/host-api";
import { memoryPortPair, RpcEndpoint } from "../../shared/rpc-endpoint";
import { CoreHost } from "./host";

const init: CoreInit = {
  version: "9.9.9", isPackaged: false, resourcesPath: null,
  appPaths: { userData: "/u", temp: "/t", downloads: "/d", documents: "/doc", desktop: "/desk", exe: "/exe", appData: "/ad", home: "/h" },
  preferredSystemLanguages: ["en-US"], secretKeyB64: null, skipBackupOnce: false, generation: 1, usingLegacyUserData: false, shellPid: 1, windowVisible: false,
};
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const [a, b] = memoryPortPair({ json: true });
  const core = new RpcEndpoint(a);
  const main = new RpcEndpoint(b);
  const calls: [string, unknown][] = [];
  main.setFallback((m, p) => {
    calls.push([m, p]);
    if (m === "power.idle") return { idleSeconds: 42, locked: false };
    if (m === "app.metrics") return [{ pid: 1, type: "Browser", cpu: 3, cumulativeCpu: 9, memoryKb: 100, peakKb: 200 }];
    if (m === "dialog.save") return { path: "/d/x.json" };
    if (m === "clipboard.read") return "clip";
    return null;
  });
  return { host: new CoreHost({ ep: core, init }), main, calls };
}

describe("CoreHost", () => {
  it("starts from the window visibility main had when it forked this core (a restart must not treat a shown window as hidden)", () => {
    const [a2] = memoryPortPair({ json: true });
    expect(new CoreHost({ ep: new RpcEndpoint(a2), init: { ...init, windowVisible: true } }).windowVisible()).toBe(true);
    expect(new CoreHost({ ep: new RpcEndpoint(a2), init }).windowVisible()).toBe(false);
  });

  it("answers the init-time app values synchronously", () => {
    const { host } = setup();
    expect(host.app.getVersion()).toBe("9.9.9");
    expect(host.app.getPath("downloads")).toBe("/d");
  });

  it("mirrors idle time and app metrics after a refresh", async () => {
    const { host } = setup();
    expect(host.powerMonitor.getSystemIdleTime()).toBe(0);
    await host.refreshIdle();
    await host.refreshMetrics();
    expect(host.powerMonitor.getSystemIdleTime()).toBe(42);
    expect(host.powerMonitor.getSystemIdleState(60)).toBe("active");
    expect(host.powerMonitor.getSystemIdleState(10)).toBe("idle");
    expect(host.app.getAppMetrics()[0]).toMatchObject({ pid: 1, type: "Browser", memory: { workingSetSize: 100 } });
  });

  it("forwards power events from main to powerMonitor listeners, and window focus to browser-window-focus", async () => {
    const { host, main } = setup();
    const seen: string[] = [];
    host.powerMonitor.on("resume", () => seen.push("resume"));
    host.app.on("browser-window-focus", () => seen.push("focus"));
    main.emit("power", { event: "resume" });
    main.emit("window.state", { kind: "focus", visible: true, focused: true });
    await flush();
    expect(seen).toEqual(["resume", "focus"]);
    expect(host.windowVisible()).toBe(true);
  });

  it("calls main for dialogs and the clipboard", async () => {
    const { host, calls } = setup();
    await expect(host.dialog.save("a.json")).resolves.toBe("/d/x.json");
    await expect(host.clipboard.readText()).resolves.toBe("clip");
    host.clipboard.writeText("hi");
    await flush();
    expect(calls).toContainEqual(["clipboard.write", { text: "hi" }]);
  });

  it("keeps a local keep-awake id and turns main's blocker off only when the last one stops", async () => {
    const { host, calls } = setup();
    const id = host.powerSaveBlocker.start("prevent-display-sleep");
    expect(host.powerSaveBlocker.isStarted(id)).toBe(true);
    host.powerSaveBlocker.stop(id);
    expect(host.powerSaveBlocker.isStarted(id)).toBe(false);
    await flush();
    expect(calls.filter(([m]) => m === "power.keepAwake")).toEqual([["power.keepAwake", { on: true }], ["power.keepAwake", { on: false }]]);
  });

  it("asks main for the login item every time (no mirror), and a set waits for main and fails when main fails", async () => {
    const { host, main, calls } = setup();
    let open = true;
    main.handle("app.loginItem.get", () => ({ openAtLogin: open }));
    main.handle("app.loginItem.set", (p) => {
      if ((p as { openAtLogin: boolean }).openAtLogin) throw new Error("denied");
      open = false;
      return null;
    });
    expect(await host.app.getLoginItemSettings()).toEqual({ openAtLogin: true });
    // 用户在系统设置里关掉了：下一次读到的就是新的。
    open = false;
    expect(await host.app.getLoginItemSettings()).toEqual({ openAtLogin: false });
    await host.app.setLoginItemSettings({ openAtLogin: false });
    expect(calls.filter(([m]) => m === "app.loginItem.set")).toEqual([]);
    await expect(host.app.setLoginItemSettings({ openAtLogin: true })).rejects.toThrow();
    expect(await host.app.getLoginItemSettings()).toEqual({ openAtLogin: false });
  });
});
