// e2e 的桌面守卫（macOS，e2e/desktop/guard.ts 起它）。JXA：不用编译、不要任何系统授权。
/* global ObjC, $ */
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.import("unistd");

// osascript 的入口。
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function run(argv) {
  const marker = argv[0];
  const out = $.NSFileHandle.fileHandleWithStandardOutput;
  const print = (line) => out.writeData($(line + "\n").dataUsingEncoding($.NSUTF8StringEncoding));
  const seen = {};
  const violation = (kind, pid, detail) => {
    if (seen[kind + pid]) return;
    seen[kind + pid] = true;
    print(`V ${kind} ${pid} ${detail}`);
  };
  const ours = (app) => {
    if (app.isNil()) return false;
    const url = app.executableURL;
    return !url.isNil() && ObjC.unwrap(url.path).indexOf(marker) === 0;
  };
  const parent = $.getppid();
  print("R");
  for (let n = 1; $.getppid() === parent; n++) {
    // NSWorkspace 的前台应用要转一下 run loop 才会更新。
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (ours(front)) violation("front", front.processIdentifier, "became the frontmost app");
    const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
    const mine = {};
    for (let i = 0; i < apps.count; i++) {
      const app = apps.objectAtIndex(i);
      if (!ours(app)) continue;
      mine[app.processIdentifier] = true;
      if (!seen["S" + app.processIdentifier]) {
        seen["S" + app.processIdentifier] = true;
        print(`S ${app.processIdentifier}`);
      }
      if (Number(app.activationPolicy) === 0) violation("dock", app.processIdentifier, "has a Dock icon");
    }
    // 没有我们的应用时不列窗口。
    if (Object.keys(mine).length > 0) {
      const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID))) || [];
      for (const w of windows) {
        // 层级 20 起是菜单栏（托盘图标）那一类。
        if (!mine[w.kCGWindowOwnerPID] || w.kCGWindowLayer >= 20 || !(w.kCGWindowAlpha > 0)) continue;
        violation("window", w.kCGWindowOwnerPID, `is on screen: ${w.kCGWindowBounds.Width}x${w.kCGWindowBounds.Height} alpha ${w.kCGWindowAlpha}`);
      }
    }
    if (n % 50 === 0) print(`H ${n}`);
  }
}
