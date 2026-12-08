import { readFileSync } from "node:fs";
import { join } from "node:path";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, openSettingsTab, test } from "./fixtures";

/** 设置 → 环境检查 →「导出诊断」（BTL-242）：写一份 JSON，有性能窗口和 main.log 的最后几行。 */
test("export diagnostics writes a JSON file with perf counters and the log tail", { tag: "@smoke" }, async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  const file = join(s.dir, "diag.json");
  // 系统对话框 e2e 点不到，也不能抢焦点：换成固定路径。
  await app.evaluate(({ dialog }, f) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as unknown as typeof dialog.showSaveDialog;
  }, file);
  await openSettingsTab(page, "health");
  await page.getByTestId("diag-export").click();
  await expect(page.getByTestId("diag-export-result")).toHaveText(S.set.health.diagExported(file));
  const d = JSON.parse(readFileSync(file, "utf8"));
  expect(d.kind).toBe("shipherd-diagnostics");
  expect(d.app.mode).toBe("on");
  expect(d.perf.current.invokes["health:get"].n).toBeGreaterThan(0);
  expect(Array.isArray(d.logTail)).toBe(true);
  expect(d.logTail.length).toBeGreaterThan(0);
});

/**
 * 线程池（BTL-301）：打包后的 app 里 worker 真的起得来、真的在那里算。起不来时会悄悄回到主线程算，页面照样有数，
 * 所以看诊断里的 pool.* 计数：只有 worker 回了结果才记。
 */
test("usage summary and the metrics rollup run in the worker pool of the built app", { tag: "@smoke" }, async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  const file = join(s.dir, "diag-pool.json");
  const invoke = (js: string) => app.evaluate(({ BrowserWindow }, code) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(code), js);
  const usage = await invoke("window.shipherd.invoke(\"usage:summary\")");
  expect(usage).toMatchObject({ ok: true });
  const metrics = await invoke("window.shipherd.invoke(\"metrics:view\", 30)");
  expect(metrics).toMatchObject({ ok: true });
  await app.evaluate(({ dialog }, f) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as unknown as typeof dialog.showSaveDialog;
  }, file);
  expect(await invoke("window.shipherd.invoke(\"diag:export\")")).toEqual({ ok: true, value: file });
  const d = JSON.parse(readFileSync(file, "utf8"));
  const ops = d.perf.current.ops as Record<string, { n: number }>;
  expect(ops["pool.usage.summary"]?.n ?? 0, JSON.stringify(Object.keys(ops).filter((k) => k.startsWith("pool")))).toBeGreaterThan(0);
  expect(ops["pool.metrics.rollup"]?.n ?? 0).toBeGreaterThan(0);
  expect(d.logTail.some((l: string) => l.includes("worker pool"))).toBe(false);
});

/** 渲染进程崩了（BTL-262）：记下原因和退出码，自动重新加载，导出诊断里能看到这条记录。 */
test("a renderer crash is logged with its reason, the window reloads, and the diagnostics show it", { tag: "@smoke" }, async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  const file = join(s.dir, "diag.json");
  await app.evaluate(({ dialog }, f) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as unknown as typeof dialog.showSaveDialog;
  }, file);
  await app.evaluate(({ app: a }) => {
    const g = globalThis as unknown as { gone: number };
    g.gone = 0;
    a.on("render-process-gone", () => g.gone++);
  });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
  // Windows 上崩溃是异步生效的：先等主进程收到 render-process-gone，不然旧页面还能应答，下面的 poll 会提前通过。
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { gone: number }).gone), { timeout: 15_000 }).toBe(1);
  // 崩了以后等一秒再重新加载：新的渲染进程起来、界面又画出来了。Playwright 接不回崩过的页面，从主进程看。
  await expect.poll(() => app.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    if (wc.isCrashed() || wc.isLoading()) return false;
    return wc.executeJavaScript("document.querySelector('.sidebar') !== null").catch(() => false);
  }), { timeout: 15_000 }).toBe(true);
  const exported = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript("window.shipherd.invoke(\"diag:export\")"));
  expect(exported).toEqual({ ok: true, value: file });
  const d = JSON.parse(readFileSync(file, "utf8"));
  const gone = d.renderer.events.find((e: { kind: string }) => e.kind === "gone");
  expect(gone).toMatchObject({ action: "reload" });
  expect(typeof gone.reason).toBe("string");
  expect(typeof gone.exitCode).toBe("number");
  expect(d.renderer.events.some((e: { kind: string; by?: string }) => e.kind === "reloaded" && e.by === "auto")).toBe(true);
  expect(d.logTail.some((l: string) => l.includes("renderer: process gone (reason="))).toBe(true);
});

/**
 * 自动重新加载用完了（BTL-262 审查）：崩溃对话框按 Esc 只关掉窗口，app 和 session 照常跑，不退出；
 * 从托盘 / Dock（activate）再打开时新建一个窗口，自动重新加载重新计数。
 */
test("after the reloads run out, Esc on the crash dialog closes only the window and a new one opens from the tray", { tag: "@smoke" }, async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  // 系统对话框 e2e 点不到：换成「按了 Esc」（cancelId）。
  // Windows 上崩溃是异步生效的：forcefullyCrashRenderer 返回后旧页面还能应答一小会儿。
  // 每次崩溃先等主进程收到 render-process-gone，再等重新加载完，不然下一次崩溃会落在「等 1 秒再重新加载」里被忽略。
  await app.evaluate(({ app: a, dialog }) => {
    const g = globalThis as unknown as { crashDialogs: number; gone: number };
    g.crashDialogs = 0;
    g.gone = 0;
    a.on("render-process-gone", () => g.gone++);
    dialog.showMessageBox = (async (...a: unknown[]) => {
      const o = (a.length > 1 ? a[1] : a[0]) as { cancelId: number };
      g.crashDialogs++;
      return { response: o.cancelId, checkboxChecked: false };
    }) as unknown as typeof dialog.showMessageBox;
  });
  const loaded = () => app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w || w.webContents.isCrashed() || w.webContents.isLoading()) return false;
    return w.webContents.executeJavaScript("document.querySelector('.sidebar') !== null").catch(() => false);
  });
  const gone = () => app.evaluate(() => (globalThis as unknown as { gone: number }).gone);
  let crashes = 0;
  const crash = async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
    crashes++;
    await expect.poll(gone, { timeout: 15_000 }).toBe(crashes);
  };
  // 三次自动重新加载，第四次崩溃弹对话框。
  for (let i = 0; i < 3; i++) {
    await crash();
    await expect.poll(loaded, { timeout: 15_000 }).toBe(true);
  }
  await crash();
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), { timeout: 15_000 }).toBe(0);
  expect(await app.evaluate(() => (globalThis as unknown as { crashDialogs: number }).crashDialogs)).toBe(1);
  // app 还在（没有走 before-quit）：主进程照常应答。
  expect(await app.evaluate(({ app: a }) => a.getName().length > 0)).toBe(true);
  await app.evaluate(({ app: a }) => a.emit("activate"));
  await expect.poll(loaded, { timeout: 15_000 }).toBe(true);
  // 新窗口重新计数：再崩一次是自动重新加载，不弹对话框。
  await crash();
  await expect.poll(loaded, { timeout: 15_000 }).toBe(true);
  expect(await app.evaluate(() => (globalThis as unknown as { crashDialogs: number }).crashDialogs)).toBe(1);
});

/** 看门狗（BTL-299）：主线程卡住 3 秒以上，worker 线程把这件事写进 main.log；缓过来以后再写一条。 */
test("the watchdog worker writes a main-thread stall into main.log", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  const { app, page } = await launch(s);
  await completeWizard(page, s);
  await app.evaluate(() => {
    const end = Date.now() + 4500;
    while (Date.now() < end) {
      // 占住主线程。
    }
  });
  const log = join(s.shipherdHome, "logs", "main.log");
  await expect.poll(() => {
    try {
      return readFileSync(log, "utf8");
    } catch {
      return "";
    }
  }, { timeout: 15_000 }).toMatch(/watchdog: main thread not responding for \d+\.\ds; doing: [\s\S]*watchdog: main thread responding again after/);
});
