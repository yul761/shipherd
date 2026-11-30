import { describe, expect, it } from "vitest";
import { appMenuTemplate } from "./app-menu";
import { setLang } from "./i18n";

describe("appMenuTemplate", () => {
  it("keeps Electron's standard menus and ends with Shipherd's Help items", () => {
    setLang("en");
    const click = () => undefined;
    const mac = appMenuTemplate({ platform: "darwin", help: [{ label: "Check for Updates…", click }] });
    expect(mac.map((m) => m.role)).toEqual(["appMenu", "fileMenu", "editMenu", "viewMenu", "windowMenu", "help"]);
    const help = mac.at(-1)!;
    expect(help.label).toBe("Help");
    expect(help.submenu).toEqual([{ label: "Check for Updates…", click }]);
    expect(appMenuTemplate({ platform: "win32", help: [] }).map((m) => m.role)).toEqual(["fileMenu", "editMenu", "viewMenu", "windowMenu", "help"]);
  });

  // 自己写的「编辑」菜单不能比 Electron 默认的少项：macOS 上最后是「语音」（开始、停止朗读）。
  it("keeps the Speech submenu at the end of the macOS Edit menu", () => {
    setLang("zh");
    const edit = (platform: NodeJS.Platform) => appMenuTemplate({ platform, help: [] }).find((m) => m.role === "editMenu")!.submenu as Electron.MenuItemConstructorOptions[];
    const speech = edit("darwin").at(-1)!;
    expect(speech.label).toBe("语音");
    expect((speech.submenu as Electron.MenuItemConstructorOptions[]).map((m) => m.role)).toEqual(["startSpeaking", "stopSpeaking"]);
    expect(edit("win32").flatMap((m) => (m.submenu ? ["sub"] : [m.role]))).not.toContain("sub");
    setLang("en");
  });

  it("names Help in the current language", () => {
    setLang("zh");
    expect(appMenuTemplate({ platform: "win32", help: [] }).at(-1)!.label).toBe("帮助");
    setLang("en");
  });

  // BTL-289：只写 role 时 Electron 用自带的英文文字，中文界面的菜单栏会一半中文一半英文。
  it("labels every standard item in the current language, keeping the roles", () => {
    const items = (ms: Electron.MenuItemConstructorOptions[]): Electron.MenuItemConstructorOptions[] =>
      ms.flatMap((m) => [m, ...(Array.isArray(m.submenu) ? items(m.submenu) : [])]);
    for (const platform of ["darwin", "win32", "linux"] as const) {
      setLang("zh");
      const zh = items(appMenuTemplate({ platform, help: [] }));
      // macOS 的应用菜单标题总是 app 名，不需要 label。
      const labelled = zh.filter((m) => m.type !== "separator" && m.role !== "appMenu");
      expect(labelled.every((m) => typeof m.label === "string" && /[一-鿿]/.test(m.label))).toBe(true);
      setLang("en");
      const en = items(appMenuTemplate({ platform, help: [] }));
      expect(en.map((m) => m.role)).toEqual(zh.map((m) => m.role));
      expect(en.filter((m) => m.type !== "separator" && m.role !== "appMenu").every((m) => typeof m.label === "string" && !/[一-鿿]/.test(m.label))).toBe(true);
    }
    expect(items(appMenuTemplate({ platform: "darwin", help: [] })).map((m) => m.role)).toEqual(expect.arrayContaining(["about", "hide", "quit", "undo", "copy", "paste", "selectAll", "startSpeaking", "stopSpeaking", "reload", "toggleDevTools", "minimize", "front"]));
  });
});
