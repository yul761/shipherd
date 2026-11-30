// 应用菜单（BTL-253 / BTL-254）。标准几项照 Electron 默认菜单的结构，用 role 保留系统行为；
// 文字跟随 Shipherd 的语言设置（BTL-289）：只写 role 时 Electron 用它自带的英文，中文界面里菜单栏会一半中文一半英文。
// 外加「帮助」里 Shipherd 自己的项：BTL-253 的「检查更新…」，BTL-254 的「发送反馈…」。
import type { MenuItemConstructorOptions } from "electron";
import { M } from "./strings";

export interface AppMenuOptions {
  platform: NodeJS.Platform;
  /** 「帮助」里的项，按顺序。 */
  help: MenuItemConstructorOptions[];
}

const SEP: MenuItemConstructorOptions = { type: "separator" };

/** 菜单模板：macOS 上有应用菜单（关于、服务、隐藏、退出），其他平台没有；「帮助」放最后。 */
export function appMenuTemplate(o: AppMenuOptions): MenuItemConstructorOptions[] {
  const t = M().menu;
  const mac = o.platform === "darwin";
  const appMenu: MenuItemConstructorOptions = {
    role: "appMenu",
    submenu: [
      { role: "about", label: t.about },
      SEP,
      { role: "services", label: t.services },
      SEP,
      { role: "hide", label: t.hide },
      { role: "hideOthers", label: t.hideOthers },
      { role: "unhide", label: t.unhide },
      SEP,
      { role: "quit", label: t.quit },
    ],
  };
  return [
    ...(mac ? [appMenu] : []),
    { role: "fileMenu", label: t.file, submenu: [mac ? { role: "close", label: t.closeWindow } : { role: "quit", label: t.quit }] },
    {
      role: "editMenu",
      label: t.edit,
      submenu: [
        { role: "undo", label: t.undo },
        { role: "redo", label: t.redo },
        SEP,
        { role: "cut", label: t.cut },
        { role: "copy", label: t.copy },
        { role: "paste", label: t.paste },
        ...(mac ? [{ role: "pasteAndMatchStyle", label: t.pasteAndMatchStyle } as const] : []),
        { role: "delete", label: t.delete },
        ...(mac ? [] : [SEP]),
        { role: "selectAll", label: t.selectAll },
        // Electron 默认的 macOS「编辑」菜单最后还有「语音」（开始、停止朗读）。
        ...(mac ? [SEP, { label: t.speech, submenu: [{ role: "startSpeaking", label: t.startSpeaking }, { role: "stopSpeaking", label: t.stopSpeaking }] } satisfies MenuItemConstructorOptions] : []),
      ],
    },
    {
      role: "viewMenu",
      label: t.view,
      submenu: [
        { role: "reload", label: t.reload },
        { role: "forceReload", label: t.forceReload },
        { role: "toggleDevTools", label: t.toggleDevTools },
        SEP,
        { role: "resetZoom", label: t.resetZoom },
        { role: "zoomIn", label: t.zoomIn },
        { role: "zoomOut", label: t.zoomOut },
        SEP,
        { role: "togglefullscreen", label: t.toggleFullScreen },
      ],
    },
    {
      role: "windowMenu",
      label: t.window,
      submenu: [
        { role: "minimize", label: t.minimize },
        { role: "zoom", label: t.zoom },
        ...(mac ? [SEP, { role: "front", label: t.front } as const] : [{ role: "close", label: t.closeWindow } as const]),
      ],
    },
    { role: "help", label: t.help, submenu: o.help },
  ];
}
