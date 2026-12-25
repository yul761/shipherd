// Electron 主进程（BTL-310 起只剩外壳）：窗口、托盘、菜单、单实例、退出、自动更新的入口，
// 以及把 port 交给核心进程（core/entry.ts，utilityProcess）和渲染进程。数据库、轮询、MCP、hook 网关等后台的活都在核心进程里；
// 核心要用 Electron 的能力（对话框、剪贴板、空闲时间……）经 RPC 回来问这里（shell/host-service.ts）。
// 核心崩了自动重启（shell/core-supervisor.ts），窗口重新加载、重新拿 port。终端现在还在核心进程里（node-pty），
// 核心崩了 session 会跟着结束；BTL-300 把终端搬进独立的终端宿主进程以后才不受影响。
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, MessageChannelMain, nativeImage, Notification, powerMonitor, powerSaveBlocker, shell, Tray, utilityProcess } from "electron";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { APP_PATH_NAMES, type AppPathName, type CoreFatal, type CoreInit, type WindowEventKind } from "../shared/host-api";
import { CORE_PORT_REQUEST, IPC } from "../shared/ipc";
import { resolveLang } from "../shared/i18n";
import { envValue } from "../shared/legacy-env";
import { RpcEndpoint } from "../shared/rpc-endpoint";
import { APP_ID, shouldSetAppId } from "./app-id";
import { appMenuTemplate } from "./app-menu";
import { CSP_VIOLATION_LOG_PREFIX, isCspViolationMessage } from "./csp-log";
import { peekSetting, startupErrorText } from "./db/database";
import { isLoopReport, startLoopReporter } from "./diag/loop-report";
import { perfTick } from "./diag/perf-stats";
import { installTestHooks, stallMessage, stallTargets, testHooksEnabled } from "./diag/test-stall";
import { TEST_HOOKS_ARG } from "../shared/test-hooks-flag";
import { RELOAD_WINDOW_MS, RendererHealth } from "./diag/renderer-health";
import { Watchdog } from "./diag/watchdog";
import { spawnWatchdogWorker } from "./diag/watchdog-host";
import { monotonicMs } from "./diag/watchdog-shared";
import { onLangChange, setLang } from "./i18n";
import { ipcHandler } from "./ipc/handle";
import { clipboardTextArg } from "./ipc/validate";
import { legacyButlerHolder, legacyUserDataDir } from "./migrate/legacy-user-data";
import { electronSecretBox } from "./notify/secret-box";
import { resolvePaths } from "./paths";
import { readProcTable } from "./procs/proc-table";
import { createQuitState } from "./quit-state";
import { CoreSupervisor, type CoreChild } from "./shell/core-supervisor";
import { DATA_KEY_FILE, loadDataKey } from "./shell/data-key";
import { concealWindow, isBackgroundRun, muteDesktop, prepareBackgroundApp } from "./shell/background-window";
import { registerHostServices, type ElectronLike } from "./shell/host-service";
import { M } from "./strings";
import { TermHostSupervisor } from "./term-host/supervisor";
import { TERM_HOST_ENTRY } from "./term-host/entry-path";
import { TRAY_ICONS } from "./tray-icons";
import { openExternalLink } from "./util/external-link";

/** 核心进程收尾最多等多久（关数据库、停定时器），超时就直接结束它。 */
const CORE_SHUTDOWN_TIMEOUT_MS = 5000;
/** 核心进程起来之前攒着的日志行最多这么多条（起来以后一起写进 main.log）。 */
const PENDING_LOG_MAX = 2000;

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
/** 启动时的第一个窗口建好以后为 true：之后窗口被关掉（崩溃对话框里选了关掉），showWindow 可以再建一个。 */
let windowReopenable = false;
/** e2e 的后台运行（shell/background-window.ts）：窗口不上屏幕、不激活，macOS 上不进 Dock。 */
const BACKGROUND_WINDOWS = isBackgroundRun(process.env, app.isPackaged);
if (BACKGROUND_WINDOWS) {
  prepareBackgroundApp(app, process.platform);
  muteDesktop(dialog, shell, (line) => logger(line));
}
const quitState = createQuitState(() => app.quit());
/** 托盘上显示的状态：核心进程推过来（tray.state）。 */
let trayState = { keepAwake: false };
let powerBlockerId: number | null = null;
let watchdog: Watchdog | null = null;
/** BTL-309：主进程每分钟的事件循环报告（送到核心进程的 perf 窗口，记成 procs.main）。 */
let mainLoop: ReturnType<typeof startLoopReporter> | null = null;
/** BTL-309 的 e2e 钩子（没打包、SHIPHERD_TEST_HOOKS=1）：主进程登记 main，每个核心子进程登记 core。 */
const TEST_HOOKS = testHooksEnabled(process.env, app.isPackaged);

const applyLangSetting = (setting: string | null | undefined): void =>
  setLang(resolveLang(setting ?? "auto", app.getPreferredSystemLanguages(), envValue(process.env, "LANG")));

// ---- 日志：写进核心进程的 main.log（诊断导出要看得到）；核心没起来时先攒着，退出时还没送出去的直接追加到文件。----
const pendingLog: string[] = [];
let coreLogReady = false;
const describe = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));
function logger(msg: string, err?: unknown): void {
  const line = `[shell] ${msg}${err === undefined ? "" : `: ${describe(err)}`}`;
  if (!app.isPackaged) console.error(line);
  if (coreLogReady && supervisor?.isReady) {
    supervisor.notice("log", { line });
    return;
  }
  pendingLog.push(line);
  if (pendingLog.length > PENDING_LOG_MAX) pendingLog.shift();
}
function flushPendingLog(): void {
  if (!supervisor?.isReady) return;
  coreLogReady = true;
  for (const line of pendingLog.splice(0)) supervisor.notice("log", { line });
}
/** 核心进程已经没了（退出、放弃重启）：还没送出去的行直接追加到 main.log。 */
function flushPendingLogToFile(): void {
  if (pendingLog.length === 0) return;
  try {
    const at = new Date().toISOString();
    appendFileSync(join(resolvePaths().logs, "main.log"), pendingLog.splice(0).map((l) => `${at} ${l}\n`).join(""));
  } catch {
    // 写不了日志不影响退出。
  }
}

// BTL-260：用的是改名前的 userData，单实例锁和旧版 Butler 共用。
let usingLegacyUserData = false;
// 隔离运行（SHIPHERD_HOME 指向别的目录）时也换一个 Electron 用户目录，否则单实例锁会和正在用的 Shipherd 冲突。
if (envValue(process.env, "HOME")?.trim()) app.setPath("userData", join(resolvePaths().home, "electron"));
else {
  const legacy = legacyUserDataDir(app.getPath("appData"), existsSync);
  if (legacy) app.setPath("userData", legacy);
  usingLegacyUserData = legacy !== null;
}
// Windows 的通知要有 AppUserModelID，否则点击通知没有反应。
if (shouldSetAppId(process.platform)) app.setAppUserModelId(APP_ID);

// ---- 渲染进程的健康（BTL-262）：崩了限频自动重新加载，用完了弹框。----
const rendererHealth = new RendererHealth({
  now: Date.now,
  log: (line) => logger(line),
  reload: () => {
    if (win && !win.isDestroyed()) win.webContents.reload();
  },
  quitting: () => quitState.quitting,
  gaveUp: (info) => void rendererGaveUp(info),
});

function closeBrokenWindow(why: string): void {
  logger(`renderer: closing the crashed window (${why}); Shipherd keeps running in the tray`);
  if (win && !win.isDestroyed()) win.destroy();
}

async function rendererGaveUp(info: { reason: string; exitCode: number; reloads: number }): Promise<void> {
  const S = M().rendererGone;
  for (;;) {
    let choice: number;
    try {
      ({ response: choice } = await dialog.showMessageBox({
        type: "error", title: S.title, message: S.message(info.reloads, Math.round(RELOAD_WINDOW_MS / 60_000)), detail: S.detail(info.reason, info.exitCode),
        // Esc / 关掉对话框算「关掉窗口」：不重新加载，也不退出。
        buttons: [S.reload, S.exportDiag, S.closeWindow, S.quit], defaultId: 0, cancelId: 2, noLink: true,
      }));
    } catch (e) {
      logger("renderer: could not show the crash dialog", e);
      closeBrokenWindow("the crash dialog could not be shown");
      return;
    }
    if (quitState.quitting) return;
    if (choice === 1) {
      await supervisor.call("diag.export", null).catch((e: unknown) => logger("renderer: diagnostics export failed", e));
      continue;
    }
    if (choice === 3) app.quit();
    else if (choice === 2) closeBrokenWindow("chosen in the crash dialog");
    else rendererHealth.userReload();
    return;
  }
}

// ---- 窗口 ----
function devRendererUrl(): string | null {
  return !app.isPackaged && process.env.ELECTRON_RENDERER_URL ? process.env.ELECTRON_RENDERER_URL : null;
}

function isOwnUrl(url: string): boolean {
  const dev = devRendererUrl();
  try {
    if (dev) return new URL(url).origin === new URL(dev).origin;
    return url === pathToFileURL(join(__dirname, "../renderer/index.html")).href;
  } catch {
    return false;
  }
}

const windowVisible = (w: BrowserWindow | null): boolean => !!w && !w.isDestroyed() && w.isVisible() && !w.isMinimized();

/** 窗口的显隐和焦点告诉核心（终端优先级、藏着时攒推送、切回前台补查）。 */
function windowState(kind: WindowEventKind, w: BrowserWindow | null): void {
  supervisor.notice("window.state", { kind, visible: windowVisible(w), focused: !!w && !w.isDestroyed() && w.isFocused() });
}

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: "Shipherd",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // e2e 测试钩子开着时告诉页面（打字压测要在渲染进程里量终端字节什么时候到）；正式版没有这个参数。
      additionalArguments: TEST_HOOKS ? [TEST_HOOKS_ARG] : [],
    },
  });
  const contentsId = w.webContents.id;
  if (BACKGROUND_WINDOWS) concealWindow(w, process.platform);
  w.on("ready-to-show", () => (BACKGROUND_WINDOWS ? w.showInactive() : w.show()));
  w.on("closed", () => {
    supervisor.forgetRenderer(contentsId);
    if (win === w) win = null;
    windowState("closed", null);
  });
  for (const kind of ["show", "restore", "focus", "hide", "minimize", "blur"] as const) w.on(kind as "show", () => windowState(kind, w));
  // Windows 注销 / 关机：不能再把关窗口拦成“藏到托盘”。
  w.on("session-end", () => quitState.requestQuit());
  // 关窗口只是藏到托盘，终端进程继续运行。
  w.on("close", (e) => {
    if (!quitState.quitting) {
      e.preventDefault();
      w.hide();
    }
  });
  w.webContents.on("will-navigate", (e, url) => {
    if (!isOwnUrl(url)) e.preventDefault();
  });
  // 新窗口一律不开；http / https 链接交给系统浏览器（BTL-257）。
  w.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url, { openExternal: (u) => shell.openExternal(u), log: logger });
    return { action: "deny" };
  });
  // （终端的订阅在宿主里跟着 port 走：重新加载后渲染进程要新的 port，宿主丢掉旧的那条和它挂着的终端，BTL-300。）
  w.webContents.on("render-process-gone", (_e, details) => {
    rendererHealth.gone({ reason: details.reason, exitCode: details.exitCode });
  });
  w.on("unresponsive", () => rendererHealth.unresponsive());
  w.on("responsive", () => rendererHealth.responsive());
  w.webContents.on("console-message", (e) => {
    if (isCspViolationMessage(e.message)) logger(`${CSP_VIOLATION_LOG_PREFIX} ${e.message}`);
  });
  const dev = devRendererUrl();
  const loaded = dev ? w.loadURL(dev) : w.loadFile(join(__dirname, "../renderer/index.html"));
  loaded.catch((e: unknown) => logger("renderer load failed", e));
  windowState("created", w);
  return w;
}

function showWindow(): void {
  if (!win && windowReopenable) {
    rendererHealth.windowReopened();
    win = createWindow();
    return;
  }
  if (!win) return;
  if (BACKGROUND_WINDOWS) {
    win.showInactive();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---- 托盘和菜单 ----
function trayTooltip(): string {
  return trayState.keepAwake ? M().trayTooltipKeepAwake : "Shipherd";
}

function trayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: M().trayOpen, click: showWindow },
    { label: M().trayKeepAwake, type: "checkbox", checked: trayState.keepAwake, click: (item) => supervisor.notice("tray.keepAwake", { on: item.checked }) },
    { type: "separator" },
    { label: M().trayQuit, click: () => app.quit() },
  ]);
}

function refreshTray(): void {
  if (!tray) return;
  tray.setContextMenu(trayMenu());
  tray.setToolTip(trayTooltip());
}

function createTray(): Tray {
  const isMac = process.platform === "darwin";
  const set = isMac ? TRAY_ICONS.macTemplate : TRAY_ICONS.win;
  const icon = nativeImage.createFromBuffer(Buffer.from(set[1], "base64"), { scaleFactor: 1 });
  icon.addRepresentation({ scaleFactor: 2, buffer: Buffer.from(set[2], "base64") });
  if (isMac) icon.setTemplateImage(true);
  const t = new Tray(icon);
  t.setToolTip(trayTooltip());
  t.setContextMenu(trayMenu());
  t.on("click", showWindow);
  return t;
}

function installAppMenu(): void {
  // 「帮助」里的项：主进程把窗口拿到前面，要界面做的事交给核心（它推给界面，「检查更新」也在那边查）。
  const action = (a: "checkUpdates" | "sendFeedback") => () => {
    showWindow();
    supervisor.notice("menu.action", { action: a });
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate({
    platform: process.platform,
    help: [{ label: M().menu.checkUpdates, click: action("checkUpdates") }, { type: "separator" }, { label: M().menu.sendFeedback, click: action("sendFeedback") }],
  })));
}

// ---- 核心进程 ----
const mainEp = new RpcEndpoint(null, { queueWhileDetached: true, log: (m, e) => logger(m, e) });

let dataKey: string | null | undefined;

/**
 * 这次运行只读一次，在第一次起核心之前：核心每次重启拿到同一把（解不开时 loadDataKey 会换新的，不能每次重启换一把）。
 * 异步读写文件：主进程的线程不做同步 fs（BTL-309）。
 */
async function readDataKeyOnce(): Promise<void> {
  if (dataKey !== undefined) return;
  try {
    dataKey = await loadDataKey({ box: electronSecretBox, file: join(app.getPath("userData"), DATA_KEY_FILE), log: logger });
  } catch (e) {
    dataKey = null;
    logger("data key: could not load the key; secrets cannot be saved", e);
  }
}

function coreInit(generation: number, skipBackupOnce: boolean): CoreInit {
  const appPaths = {} as Record<AppPathName, string>;
  for (const name of APP_PATH_NAMES) {
    try {
      appPaths[name] = app.getPath(name);
    } catch {
      appPaths[name] = "";
    }
  }
  // 第一次起核心之前已经读好（readDataKeyOnce）；读不到当作不能加密。
  const secretKeyB64 = dataKey ?? null;
  return {
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    resourcesPath: app.isPackaged ? process.resourcesPath : null,
    appPaths,
    preferredSystemLanguages: app.getPreferredSystemLanguages(),
    secretKeyB64,
    skipBackupOnce,
    generation,
    usingLegacyUserData,
    shellPid: process.pid,
    windowVisible: windowVisible(win),
  };
}

let startupDone = false;

const supervisor: CoreSupervisor = new CoreSupervisor({
  ep: mainEp,
  fork: () =>
    utilityProcess.fork(join(__dirname, "core.js"), [], { serviceName: "Shipherd Core", stdio: app.isPackaged ? "ignore" : "inherit" }) as unknown as CoreChild,
  channel: () => {
    const { port1, port2 } = new MessageChannelMain();
    return { core: port1, renderer: port2 };
  },
  init: coreInit,
  setTimer: (fn, ms) => setTimeout(() => perfTick("core restart", fn), ms).unref(),
  log: (m, e) => logger(m, e),
  onFatal: (f) => void coreFatal(f),
  // 核心一直起不来：说一句然后退出。不能留着一个没有核心的主进程（没窗口或窗口不动、占着单实例锁、hook 白等）。
  onGaveUp: () => {
    flushPendingLogToFile();
    dialog.showErrorBox(M().startupFailed, "The Shipherd core process keeps crashing. Restart Shipherd to try again; main.log has the details.");
    app.exit(1);
  },
  onDown: () => {
    coreLogReady = false;
    // 防休眠由核心记着谁要开；新核心从「没人要」开始，主进程这边跟着关掉，等新核心再要。
    if (powerBlockerId !== null) powerSaveBlocker.stop(powerBlockerId);
    powerBlockerId = null;
  },
  onSpawn: (post) => {
    // 新的核心进程：终端宿主的后端 port 交给它（BTL-310；宿主还开着的终端它接上以后收下）。
    corePost = post;
    sendTermHostPort(false);
    const offStall = TEST_HOOKS ? stallTargets.register("core", (ms) => post(stallMessage(ms))) : undefined;
    return () => {
      if (corePost === post) corePost = null;
      offStall?.();
    };
  },
  onReady: (generation) => {
    flushPendingLog();
    if (generation > 1) {
      logger(`core: the core process is back (start ${generation})`);
      // 窗口里的状态（列表、终端的连接、在途请求）都是旧核心的：重新加载一次，按新核心重新取。
      if (win && !win.isDestroyed()) win.webContents.reload();
    }
    if (!startupDone) {
      startupDone = true;
      firstWindow();
    }
  },
});

/** 往当前这个核心子进程发控制消息（带 port）；核心没在跑时是 null。 */
let corePost: ((m: unknown, transfer?: unknown[]) => void) | null = null;

/** 终端宿主放弃自动重启以后，再问用户的最短间隔（BTL-300）。 */
const TERM_HOST_PROMPT_EVERY_MS = 10 * 60_000;

/**
 * 终端宿主（BTL-300）：pty 都在这个 utilityProcess 里，终端的字节和按键经它和渲染进程之间的 MessagePort 直接走，
 * 不经过主进程，也不经过核心进程。宿主只能由主进程 fork（BTL-310）：它的后端 port 由这里交给核心进程（term-host-port），
 * 核心那边的 PtyHostClient 拿它开终端、收宿主算好的终端状态。
 */
const termHost: TermHostSupervisor = new TermHostSupervisor({
  entry: TERM_HOST_ENTRY,
  log: (m, e) => logger(m, e),
  // 卡死了（不回 ping）就 kill，走崩了重启那条路。经 parentPort 直接问宿主：核心卡住、重启时不误杀宿主。
  ping: () => termHost.ping(),
  // 宿主没了：它的 pty 都跟着没了，核心把开着的终端按退出处理（HOST_LOST_EXIT_CODE），记下来等它重启后恢复。
  onLost: () => supervisor.notice("termHost.lost", null),
  // 重启好了：新的 port 交给核心，核心把崩时带走的终端恢复回来（notice 和这条控制消息走同一条通道，lost 一定先到）。
  onRestart: () => sendTermHostPort(true),
  onGaveUp: () => {
    gaveUpPromptAt = null;
    promptTermHostGaveUp();
  },
  // 宿主每分钟的事件循环报告（BTL-309）转给核心进程，记进它的 perf 窗口（procs["terminal-host"]）。
  acceptLoopReport: (m) => {
    if (!isLoopReport(m)) return false;
    supervisor.notice("loop.report", { report: m });
    return true;
  },
  // BTL-309 打字压测的卡住钩子：只在测试钩子开着时登记成 term-host。
  stallTargets: TEST_HOOKS ? stallTargets : undefined,
});

/** 把一条接到宿主的新 port 交给核心（宿主或核心没在跑就不交：哪边起来时再交）。 */
function sendTermHostPort(restarted: boolean): void {
  const post = corePost;
  if (!post || !termHost.running) return;
  try {
    post({ type: "term-host-port", restarted }, [termHost.backendPort()]);
  } catch (e) {
    logger("handing the terminal host port to the core process failed", e);
  }
}

/** 上一次问用户「终端宿主停了，要不要重新启动」的时间：放弃以后有终端要开时再问，最多十分钟一次。 */
let gaveUpPromptAt: number | null = null;
let gaveUpPromptOpen = false;
function promptTermHostGaveUp(): void {
  const now = Date.now();
  if (!win || win.isDestroyed() || gaveUpPromptOpen || (gaveUpPromptAt !== null && now - gaveUpPromptAt < TERM_HOST_PROMPT_EVERY_MS)) return;
  gaveUpPromptOpen = true;
  gaveUpPromptAt = now;
  void dialog
    .showMessageBox(win, { type: "error", message: M().termHostGaveUp, buttons: [M().termHostRestart, M().termHostLater], defaultId: 0, cancelId: 1 })
    .then((r) => {
      if (r.response === 0) termHost.restartNow({ user: true });
    })
    .catch((e: unknown) => logger("asking about the terminal host failed", e))
    .finally(() => {
      gaveUpPromptOpen = false;
    });
}

/**
 * 核心要开终端、却没接着宿主（PtyHostClient 的 revive）。宿主在跑：核心手里没有能用的 port（上次转交失败了），再交一条；
 * 没在跑：从没起来过就起（起来后 onRestart 交 port）；崩太多次放弃了的不越过保护，再问一次用户。
 */
function reviveTermHost(): void {
  if (termHost.running) {
    sendTermHostPort(false);
    return;
  }
  if (!termHost.restartNow() && termHost.gaveUp) promptTermHostGaveUp();
}

supervisor.onNotice("tray.state", (s) => {
  trayState = s;
  refreshTray();
});
supervisor.onNotice("notify.system", ({ title, body }) => {
  logger(`system notification: ${title} | ${body}`);
  // 测试里后台跑窗口：不往桌面上弹。
  if (BACKGROUND_WINDOWS || !Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on("click", () => showWindow());
  n.show();
});
supervisor.onNotice("lang", ({ lang }) => setLang(lang as Parameters<typeof setLang>[0]));

/** 核心进程启动失败：数据库要迁移但备份失败就问用户；别的错误说一句、退出。 */
async function coreFatal(f: CoreFatal): Promise<void> {
  if (f.kind === "backup-failed") {
    const A = M().databaseBackupAsk;
    const { response } = await dialog.showMessageBox({
      type: "warning", title: A.title, message: A.title, detail: M().databaseBackupFailed(f.backup, f.reason, f.diskFull),
      buttons: [A.quit, A.continue], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response === 1) {
      logger(`startup: the database backup failed (${f.reason}); continuing without a backup as chosen`);
      supervisor.restart(true);
      return;
    }
    logger(`startup: quit after the database backup failed (${f.reason})`);
    flushPendingLogToFile();
    app.exit(1);
    return;
  }
  flushPendingLogToFile();
  if (f.kind === "startup-failed") dialog.showErrorBox(M().startupFailed, f.text);
  app.exit(1);
}

// e2e（未打包且 SHIPHERD_TEST_HOOKS=1）：从主进程看核心进程（pid、第几次启动、起来没有）。让某个进程卡住用 BTL-309 的
// globalThis.__shipherdTest.stall("core" | "main", ms)（diag/test-stall.ts）。
if (TEST_HOOKS) {
  installTestHooks();
  (globalThis as unknown as { shipherdCore: unknown }).shipherdCore = {
    pid: () => supervisor.pid ?? null,
    generation: () => supervisor.generationCount,
    ready: () => supervisor.isReady,
  };
  // 系统托盘点不到：e2e 拿同一份菜单来点（防休眠的开关在菜单里也有）。
  (globalThis as unknown as { shipherdTrayMenu: unknown }).shipherdTrayMenu = trayMenu;
}

registerHostServices(mainEp, {
  electron: () => ({ app, dialog, shell, clipboard, powerMonitor, Notification }) as unknown as ElectronLike,
  window: () => (win && !win.isDestroyed() ? win : null),
  showWindow,
  quit: () => app.quit(),
  keepAwake: (on) => {
    // prevent-display-sleep 同时阻止系统闲置睡眠（keep-awake.ts 一直这么用）。
    if (on && powerBlockerId === null) powerBlockerId = powerSaveBlocker.start("prevent-display-sleep");
    if (!on && powerBlockerId !== null) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
    }
    return powerBlockerId !== null;
  },
  legacyBox: electronSecretBox,
  rendererEvents: () => rendererHealth.events(),
  termHostRevive: reviveTermHost,
  log: (m, e) => logger(m, e),
});

// 只能在主进程里做的界面请求（核心进程没有剪贴板和挂在窗口上的选目录框）。
function registerMainOnlyIpc(): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown): void => {
    const h = ipcHandler(channel, fn, {});
    ipcMain.handle(channel, (_e, ...args: unknown[]) => h(...args));
  };
  handle(IPC.clipboardRead, () => clipboard.readText());
  handle(IPC.clipboardWrite, (text: unknown) => clipboard.writeText(clipboardTextArg(text)));
  handle(IPC.dialogPickDir, async () => {
    const options = { properties: ["openDirectory" as const] };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  // 页面（每次加载）要一条直连终端宿主的 port（BTL-300）：只给自己的窗口；宿主没在跑就先试着起（不越过崩溃保护）。
  ipcMain.on(IPC.termPortRequest, (e) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    termHost.restartNow();
    termHost.attachRenderer(e.sender);
  });
  // 页面（每次加载）要一条直连核心进程的 port。
  const watched = new WeakSet<object>();
  ipcMain.on(CORE_PORT_REQUEST, (e) => {
    const wc = e.sender;
    supervisor.connectRenderer(wc);
    if (watched.has(wc)) return;
    watched.add(wc);
    const id = wc.id;
    wc.once("destroyed", () => supervisor.forgetRenderer(id));
  });
}

function firstWindow(): void {
  win = createWindow();
  windowReopenable = true;
  tray = createTray();
}

function forwardPowerEvents(): void {
  for (const event of ["resume", "suspend", "lock-screen", "unlock-screen", "user-did-resign-active", "user-did-become-active"] as const) {
    powerMonitor.on(event as "resume", () => {
      // 心跳的卡死检测要知道机器睡过：睡眠期间 ping 没回音不算卡死。
      if (event === "suspend" || event === "resume") supervisor.power(event);
      supervisor.notice("power", { event });
    });
  }
  // 关机：和注销一样直接退出（不把关窗口拦成藏到托盘）。
  powerMonitor.on("shutdown", () => quitState.requestQuit());
}

function startMainWatchdog(): void {
  // BTL-299：主进程的线程卡住 3 秒以上，worker 线程把它写进 main.log（核心进程有自己的一只）。
  // BTL-309：主进程每分钟的事件循环延迟和阻塞（心跳晚了 200ms 以上、当时在跑什么）报给核心进程，记进 perf 窗口的 procs.main。
  // 核心不在时 notice 排着，核心起来后送到。
  mainLoop = startLoopReporter({ name: "main", kind: "main", post: (m) => supervisor.notice("loop.report", { report: m }) });
  watchdog = new Watchdog({ now: monotonicMs, logFile: join(resolvePaths().logs, "main.log"), spawn: spawnWatchdogWorker, onPause: () => undefined, onBlock: (b) => mainLoop?.block(b), log: (m) => logger(m) });
  watchdog.start();
}

/** --smoke：fork 核心进程跑同样的检查，60 秒内要报结果。 */
async function smokeCore(): Promise<number> {
  await app.whenReady();
  return new Promise<number>((resolve) => {
    const child = utilityProcess.fork(join(__dirname, "core.js"), ["--smoke"], { serviceName: "Shipherd Core", stdio: "inherit" });
    const timer = setTimeout(
      () =>
        perfTick("core smoke timeout", () => {
          console.log("core-fail timeout");
          child.kill();
          resolve(1);
        }),
      60_000,
    );
    child.on("message", (m: unknown) => {
      if (!m || typeof m !== "object" || (m as { type?: unknown }).type !== "smoke") return;
      clearTimeout(timer);
      const code = (m as { code: number }).code;
      console.log(code === 0 ? "core-ok" : `core-fail ${code}`);
      resolve(code);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? 0 : 1);
    });
  });
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  watchdog?.stop();
  watchdog = null;
  mainLoop?.stop();
  mainLoop = null;
  if (powerBlockerId !== null) powerSaveBlocker.stop(powerBlockerId);
  powerBlockerId = null;
  // 收尾这几秒的日志（包括「核心没按时收尾」）直接写文件，不交给正在退出的核心。
  coreLogReady = false;
  await supervisor.stop(CORE_SHUTDOWN_TIMEOUT_MS);
  // 宿主收到 quit 时自己结束所有 pty（term-host-entry.ts）；之后它的退出不算崩溃，开着的终端标记留到下次启动（BTL-256）。
  termHost.stop();
  flushPendingLogToFile();
  tray?.destroy();
  tray = null;
}

process.on("uncaughtException", (e) => logger("uncaughtException", e));
process.on("unhandledRejection", (e) => logger("unhandledRejection", e));
process.on("exit", () => flushPendingLogToFile());

if (process.argv.includes("--smoke")) {
  // 打包检查（verify-package 之后的 smoke）：主进程里跑一遍，再 fork 核心进程在 utilityProcess 里跑一遍（core-ok）。
  void import("./smoke")
    .then(({ runSmoke }) => runSmoke())
    .then(async (code) => (code === 0 ? await smokeCore() : code))
    .then((code) => app.exit(code))
    .catch(() => app.exit(1));
} else if (!app.requestSingleInstanceLock()) {
  if (!usingLegacyUserData) app.quit();
  else
    void readProcTable(process.platform, undefined, undefined, { read: { full: true } })
      .then((t) => legacyButlerHolder(t))
      .catch(() => "unknown" as const)
      .then(async (holder) => {
        if (holder === "none") return;
        await app.whenReady();
        applyLangSetting(peekSetting(resolvePaths().db, "language"));
        const m = holder === "butler" ? M().legacyButlerRunning : M().lockHeldUnknown;
        dialog.showMessageBoxSync({ type: "info", message: m.title, detail: m.detail, buttons: [M().dialogOk] });
      })
      .finally(() => app.quit());
} else {
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  app.on("before-quit", () => {
    quitState.markQuitting();
    // 窗口还在时先让核心结束终端、不再发起新任务。
    supervisor.notice("quit.begin", null);
  });
  // 常驻托盘：窗口全部关闭也不退出。
  app.on("window-all-closed", () => undefined);
  // 退出要等核心进程收尾（关数据库）：拦下第一次 will-quit，收完再真的退出。
  app.on("will-quit", (e) => {
    if (shuttingDown) return;
    shuttingDown = true;
    e.preventDefault();
    void shutdown().finally(() => app.quit());
  });
  void app
    .whenReady()
    .then(async () => {
      // 核心进程打开数据库之前先按设置（读得到的话）定语言：菜单、托盘和启动失败的对话框要用。
      try {
        applyLangSetting(peekSetting(resolvePaths().db, "language"));
      } catch {
        applyLangSetting(null);
      }
      installAppMenu();
      onLangChange(() => {
        installAppMenu();
        refreshTray();
      });
      registerMainOnlyIpc();
      forwardPowerEvents();
      startMainWatchdog();
      await readDataKeyOnce();
      // 终端宿主先起（BTL-300）：核心一起来就能拿到它的 port。起不来也不挡启动：开终端时（revive）、页面要 port 时再试。
      try {
        termHost.start();
      } catch (e) {
        logger("starting the terminal host failed", e);
      }
      supervisor.start();
    })
    .catch((e: unknown) => {
      flushPendingLogToFile();
      dialog.showErrorBox(M().startupFailed, startupErrorText(e));
      app.exit(1);
    });
}
