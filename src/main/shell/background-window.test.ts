import { describe, expect, it } from "vitest";
import { concealWindow, isBackgroundRun, muteDesktop, prepareBackgroundApp } from "./background-window";

function fakeApp() {
  const calls: unknown[][] = [];
  return {
    calls,
    app: {
      commandLine: { appendSwitch: (...a: unknown[]) => void calls.push(["switch", ...a]) },
      setActivationPolicy: (p: string) => void calls.push(["policy", p]),
    },
  };
}

describe("background window (BTL-321)", () => {
  it("is only on for unpackaged runs that carry the e2e marker", () => {
    expect(isBackgroundRun({ SHIPHERD_BACKGROUND_WINDOWS: "1" }, false)).toBe(true);
    expect(isBackgroundRun({ SHIPHERD_BACKGROUND_WINDOWS: "1" }, true)).toBe(false);
    expect(isBackgroundRun({ SHIPHERD_BACKGROUND_WINDOWS: "0" }, false)).toBe(false);
    expect(isBackgroundRun({}, false)).toBe(false);
  });

  it("makes the app a background app on macOS and keeps covered windows rendering", () => {
    const mac = fakeApp();
    prepareBackgroundApp(mac.app, "darwin");
    expect(mac.calls).toEqual([["switch", "disable-backgrounding-occluded-windows"], ["switch", "use-mock-keychain"], ["policy", "accessory"]]);
    const win = fakeApp();
    prepareBackgroundApp(win.app, "win32");
    expect(win.calls).toEqual([["switch", "disable-backgrounding-occluded-windows"], ["switch", "disable-features", "CalculateNativeWinOcclusion"]]);
  });

  it("makes a window invisible and click-through without hiding it", () => {
    const calls: unknown[][] = [];
    const rec = (name: string) => (...a: unknown[]) => void calls.push([name, ...a]);
    concealWindow({ setOpacity: rec("opacity"), setIgnoreMouseEvents: rec("ignoreMouse"), setSkipTaskbar: rec("skipTaskbar"), setHiddenInMissionControl: rec("missionControl"), setFocusable: rec("focusable") }, "darwin");
    expect(calls).toEqual([["opacity", 0], ["ignoreMouse", true], ["skipTaskbar", true], ["missionControl", true]]);
  });

  it("on Windows also makes the window impossible to activate (CI saw test windows take the foreground)", () => {
    const calls: unknown[][] = [];
    const rec = (name: string) => (...a: unknown[]) => void calls.push([name, ...a]);
    const window = { setOpacity: rec("opacity"), setIgnoreMouseEvents: rec("ignoreMouse"), setSkipTaskbar: rec("skipTaskbar"), setFocusable: rec("focusable") };
    concealWindow(window, "win32");
    expect(calls).toContainEqual(["focusable", false]);
    calls.length = 0;
    concealWindow(window, "darwin");
    expect(calls.map((c) => c[0])).not.toContain("focusable");
  });

  it("answers every dialog as cancelled and opens nothing outside the app", async () => {
    const real = () => {
      throw new Error("the real desktop was touched");
    };
    const dialog = { showMessageBox: real, showMessageBoxSync: real, showOpenDialog: real, showSaveDialog: real, showErrorBox: real } as never;
    const shell = { openExternal: real, openPath: real, showItemInFolder: real } as never;
    const lines: string[] = [];
    muteDesktop(dialog, shell, (l) => void lines.push(l));
    const d = dialog as unknown as Record<string, (...a: unknown[]) => unknown>;
    const s = shell as unknown as Record<string, (...a: unknown[]) => unknown>;
    expect(await d.showMessageBox({}, { cancelId: 2 })).toEqual({ response: 2, checkboxChecked: false });
    expect(d.showMessageBoxSync({ message: "m" })).toBe(0);
    expect(await d.showOpenDialog({})).toEqual({ canceled: true, filePaths: [] });
    expect(await d.showSaveDialog({})).toEqual({ canceled: true, filePath: "" });
    d.showErrorBox("title", "text");
    await s.openExternal("https://example.com/");
    expect(await s.openPath("/tmp/x")).toBe("");
    s.showItemInFolder("/tmp/x");
    expect(lines).toHaveLength(8);
    expect(lines.join("\n")).toContain("https://example.com/");
  });
});
