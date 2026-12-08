import path from "node:path";
import { describe, expect, it } from "vitest";
import { memoryPortPair, RpcEndpoint, typedCaller } from "../../shared/rpc-endpoint";
import type { HostRequests } from "../../shared/host-api";
import { fakeSecretBox } from "../testing/fake-secret-box";
import { registerHostServices, type ElectronLike } from "./host-service";

function setup() {
  const calls: unknown[][] = [];
  const electron: ElectronLike = {
    app: {
      getAppMetrics: () => [{ pid: 7, type: "Utility", cpu: { percentCPUUsage: 1.5, cumulativeCPUUsage: 3 }, memory: { workingSetSize: 10, peakWorkingSetSize: 20 } }],
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings: (s) => void calls.push(["login", s]),
      getPath: (n) => `/p/${n}`,
    },
    dialog: {
      showSaveDialog: async (...a) => (calls.push(["save", ...a]), { canceled: false, filePath: "/p/documents/x.json" }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showMessageBox: async () => ({ response: 1 }),
    },
    shell: { openExternal: async (u) => void calls.push(["open", u]), openPath: async () => "", showItemInFolder: (p) => void calls.push(["reveal", p]) },
    clipboard: { readText: () => "clip", writeText: (t) => void calls.push(["clip", t]) },
    powerMonitor: { getSystemIdleTime: () => 33, getSystemIdleState: () => "locked" },
  };
  const box = fakeSecretBox();
  const [a, b] = memoryPortPair({ json: true });
  const main = new RpcEndpoint(a);
  registerHostServices(main, {
    electron: () => electron, window: () => null, showWindow: () => calls.push(["show"]), quit: () => calls.push(["quit"]),
    keepAwake: (on) => on, legacyBox: box, rendererEvents: () => [{ kind: "gone" }],
    termHostRevive: () => void calls.push(["revive"]),
  });
  return { call: typedCaller<HostRequests>(new RpcEndpoint(b)), calls, box };
}

describe("registerHostServices", () => {
  it("builds the save dialog's default path in main from the documents folder", async () => {
    const { call, calls } = setup();
    await expect(call("dialog.save", { defaultName: "x.json" })).resolves.toEqual({ path: "/p/documents/x.json" });
    expect(calls[0]).toEqual(["save", { defaultPath: path.join("/p/documents", "x.json") }]);
  });

  it("answers idle, metrics, clipboard and shell requests through Electron", async () => {
    const { call, calls } = setup();
    await expect(call("power.idle", null)).resolves.toEqual({ idleSeconds: 33, locked: true });
    await expect(call("app.metrics", null)).resolves.toEqual([{ pid: 7, type: "Utility", cpu: 1.5, cumulativeCpu: 3, memoryKb: 10, peakKb: 20 }]);
    await expect(call("clipboard.read", null)).resolves.toBe("clip");
    await call("shell.openExternal", { url: "https://github.com/x" });
    expect(calls).toContainEqual(["open", "https://github.com/x"]);
  });

  it("asks main to start the terminal host when the core needs it (BTL-310: only main forks the host)", async () => {
    const { call, calls } = setup();
    await expect(call("termHost.revive", null)).resolves.toBeNull();
    expect(calls).toContainEqual(["revive"]);
  });

  it("decrypts older safeStorage values and gives null for the ones it cannot", async () => {
    const { call, box } = setup();
    const ok = Buffer.from(box.encrypt("hook-url")).toString("base64");
    box.setBroken(false);
    await expect(call("secrets.decryptLegacy", { cipherB64: [ok] })).resolves.toEqual(["hook-url"]);
    box.setBroken(true);
    await expect(call("secrets.decryptLegacy", { cipherB64: [ok] })).resolves.toEqual([null]);
  });
});
