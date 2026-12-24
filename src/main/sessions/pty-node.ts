import * as pty from "node-pty";
import type { PtyFactory } from "./pty-manager";

type SpawnFn = (file: string, args: string[], options: pty.IPtyForkOptions | pty.IWindowsPtyForkOptions) => pty.IPty;

export interface NodePtyOptions {
  /** 测试用：替换 node-pty 的 spawn 和平台。 */
  spawn?: SpawnFn;
}

export function createNodePtyFactory(o: NodePtyOptions = {}): PtyFactory {
  const spawn: SpawnFn = o.spawn ?? ((f, a, opts) => pty.spawn(f, a, opts));
  return (file, args, opts) => {
    const base = { name: "xterm-256color", cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows };
    const p = spawn(file, args, base);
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
