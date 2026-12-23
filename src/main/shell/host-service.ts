// 主进程替核心进程代办的 Electron 能力（BTL-310，host-api.ts 的 HostRequests）。
// Electron 的对象按调用时取（deps.electron()）：e2e 在主进程里把 dialog.showSaveDialog、shell.openExternal 换成桩，照样生效。
import type { BrowserWindow, OpenDialogOptions, SaveDialogOptions } from "electron";
import type { HostAppMetric, HostRequests } from "../../shared/host-api";
import { typedHandler, type RpcEndpoint } from "../../shared/rpc-endpoint";
import { defaultSavePath } from "../config-io/facade";
import type { SecretBox } from "../notify/secret-box";

/** 用得到的 Electron 部分（测试注入假的）。 */
export interface ElectronLike {
  app: {
    getAppMetrics(): { pid: number; type: string; cpu: { percentCPUUsage: number; cumulativeCPUUsage?: number }; memory: { workingSetSize: number; peakWorkingSetSize: number } }[];
    getLoginItemSettings(): { openAtLogin: boolean };
    setLoginItemSettings(s: { openAtLogin: boolean }): void;
    getPath(name: string): string;
  };
  dialog: {
    showSaveDialog(...a: unknown[]): Promise<{ canceled: boolean; filePath?: string }>;
    showOpenDialog(...a: unknown[]): Promise<{ canceled: boolean; filePaths: string[] }>;
    showMessageBox(...a: unknown[]): Promise<{ response: number }>;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    openPath(path: string): Promise<string>;
    showItemInFolder(path: string): void;
  };
  clipboard: { readText(): string; writeText(text: string): void };
  /** 系统通知（BTL-319）；测试里可以不给。 */
  Notification?: {
    isSupported(): boolean;
    new (o: { title: string; body: string }): { on(e: "click", f: () => void): unknown; show(): void };
  };
  powerMonitor: { getSystemIdleTime(): number; getSystemIdleState(threshold: number): string };
}

export interface HostServiceDeps {
  electron: () => ElectronLike;
  window: () => BrowserWindow | null;
  showWindow: () => void;
  quit: () => void;
  /** 防休眠开关（真的 powerSaveBlocker，托盘菜单的勾跟着它）。 */
  keepAwake: (on: boolean) => boolean;
  /** 旧版 safeStorage 密文的解密（electronSecretBox）。 */
  legacyBox: SecretBox;
  rendererEvents: () => unknown[];
  /** 核心要开终端、终端宿主却没在跑（BTL-300 / BTL-310）：主进程按崩溃保护决定起不起、要不要问用户。 */
  termHostRevive: () => void;
  log?: (m: string, e?: unknown) => void;
}

/** 有窗口就挂在窗口上（模态），没有就不挂。 */
function withParent<O>(w: BrowserWindow | null, o: O): unknown[] {
  return w && !w.isDestroyed() ? [w, o] : [o];
}

export function registerHostServices(ep: RpcEndpoint, d: HostServiceDeps): void {
  const handle = typedHandler<HostRequests>(ep);
  const E = d.electron;
  handle("dialog.messageBox", async (o) => ({ response: (await E().dialog.showMessageBox(...withParent(d.window(), o))).response }));
  handle("dialog.save", async ({ defaultName, filters }) => {
    const opts: SaveDialogOptions = { defaultPath: defaultSavePath((n) => E().app.getPath(n), defaultName), ...(filters ? { filters } : {}) };
    const r = await E().dialog.showSaveDialog(...withParent(d.window(), opts));
    return { path: r.canceled || !r.filePath ? null : r.filePath };
  });
  handle("dialog.open", async ({ directory, filters }) => {
    const opts: OpenDialogOptions = { properties: [directory ? "openDirectory" : "openFile"], ...(filters ? { filters } : {}) };
    const r = await E().dialog.showOpenDialog(...withParent(d.window(), opts));
    return { path: r.canceled ? null : (r.filePaths[0] ?? null) };
  });
  handle("app.notify", ({ title, body }) => {
    const N = E().Notification;
    if (N?.isSupported()) {
      const n = new N({ title, body });
      n.on("click", () => d.showWindow());
      n.show();
    }
    return null;
  });
  handle("shell.openExternal", async ({ url }) => {
    await E().shell.openExternal(url);
    return null;
  });
  handle("shell.openPath", ({ path }) => E().shell.openPath(path));
  handle("shell.showItemInFolder", ({ path }) => {
    E().shell.showItemInFolder(path);
    return null;
  });
  handle("clipboard.read", () => E().clipboard.readText());
  handle("clipboard.write", ({ text }) => {
    E().clipboard.writeText(text);
    return null;
  });
  handle("app.metrics", (): HostAppMetric[] =>
    E().app.getAppMetrics().map((m) => ({
      pid: m.pid, type: m.type, cpu: m.cpu.percentCPUUsage, cumulativeCpu: m.cpu.cumulativeCPUUsage ?? 0,
      memoryKb: m.memory.workingSetSize, peakKb: m.memory.peakWorkingSetSize,
    })),
  );
  handle("app.loginItem.get", () => ({ openAtLogin: E().app.getLoginItemSettings().openAtLogin }));
  handle("app.loginItem.set", ({ openAtLogin }) => {
    E().app.setLoginItemSettings({ openAtLogin });
    return null;
  });
  handle("app.quit", () => {
    d.quit();
    return null;
  });
  handle("app.getPath", ({ name }) => E().app.getPath(name));
  handle("power.idle", () => {
    const pm = E().powerMonitor;
    let idleSeconds: number;
    let locked: boolean;
    try {
      idleSeconds = pm.getSystemIdleTime();
    } catch {
      idleSeconds = 0;
    }
    try {
      locked = pm.getSystemIdleState(1) === "locked";
    } catch {
      locked = false;
    }
    return { idleSeconds, locked };
  });
  handle("power.keepAwake", ({ on }) => ({ on: d.keepAwake(on) }));
  handle("window.show", () => {
    d.showWindow();
    return null;
  });
  handle("secrets.decryptLegacy", ({ cipherB64 }) =>
    cipherB64.map((b64) => {
      try {
        return d.legacyBox.available() ? d.legacyBox.decrypt(new Uint8Array(Buffer.from(b64, "base64"))) : null;
      } catch {
        return null;
      }
    }),
  );
  handle("renderer.events", () => d.rendererEvents());
  handle("termHost.revive", () => {
    d.termHostRevive();
    return null;
  });
}
