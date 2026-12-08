// BTL-310：e2e 测试钩子开没开，交给渲染进程。主进程按 testHooksEnabled（没打包、SHIPHERD_TEST_HOOKS=1）决定，开着时给窗口加这个
// 启动参数（webPreferences.additionalArguments）；preload 从 process.argv 读，页面不自己再判断一遍。正式版不会有这个参数。
export const TEST_HOOKS_ARG = "--shipherd-test-hooks";

export const testHooksFromArgv = (argv: readonly string[]): boolean => argv.includes(TEST_HOOKS_ARG);

/** 渲染进程里 e2e 装的终端数据探针：window 上这个名字的函数，每块终端输出到了页面（写进 xterm 之前）就调一次。 */
export const TERM_PROBE_GLOBAL = "__shipherdTermProbe";
export type TermProbe = (id: string, data: string) => void;
