import * as pty from "node-pty";
import type { PtyFactory } from "./pty-manager";

type SpawnFn = (file: string, args: string[], options: pty.IPtyForkOptions | pty.IWindowsPtyForkOptions) => pty.IPty;

export interface NodePtyOptions {
  /** 设置 winBundledConpty：开了才在 Windows 上让 node-pty 用包里自带的 conpty.dll（注意是 useConptyDll，小写 ll）。每次起终端时读，改了设置对之后的终端生效。 */
  bundledConpty?: () => boolean;
  log?: (msg: string, err?: unknown) => void;
  /** 测试用：替换 node-pty 的 spawn 和平台。 */
  spawn?: SpawnFn;
  platform?: NodeJS.Platform;
}

/**
 * 起 pty。开了自带 ConPTY 但 conpty.dll 找不到或加载失败时（node-pty 抛 "Cannot find conpty.dll at ..." 之类），
 * 写一条日志、退回系统 ConPTY 再起一次，终端不会起不来。
 */
export function createNodePtyFactory(o: NodePtyOptions = {}): PtyFactory {
  const spawn: SpawnFn = o.spawn ?? ((f, a, opts) => pty.spawn(f, a, opts));
  const log = o.log ?? (() => undefined);
  const plat = o.platform ?? process.platform;
  return (file, args, opts) => {
    const base = { name: "xterm-256color", cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows };
    let p: pty.IPty;
    if (plat === "win32" && o.bundledConpty?.() === true) {
      try {
        p = spawn(file, args, { ...base, useConptyDll: true } as pty.IWindowsPtyForkOptions);
      } catch (e) {
        log("bundled ConPTY (conpty.dll) failed, falling back to the system ConPTY", e);
        p = spawn(file, args, base);
      }
    } else {
      p = spawn(file, args, base);
    }
    return {
      get pid() {
        return p.pid;
      },
      onData: (cb) => {
        p.onData(cb);
      },
      onExit: (cb) => {
        p.onExit(({ exitCode }) => cb({ exitCode }));
      },
      write: (d) => p.write(d),
      resize: (c, r) => p.resize(c, r),
      kill: () => p.kill(),
      // 流控（终端宿主，BTL-300）：暂停读 pty 的输出；Windows 上是 ConPTY 那条管道的 socket，一样能暂停。
      pause: () => p.pause(),
      resume: () => p.resume(),
    };
  };
}
