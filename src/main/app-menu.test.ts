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
    expect(items(appMenuTemplate({ platform: "darwin", help: [] })).map((m) => m.role)).toEqual(expect.arrayContaining(["about", "hide", "quit", "undo", "copy", "paste", "selectAll", "reload", "toggleDevTools", "minimize", "front"]));
  });
});
