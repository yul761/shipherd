/**
 * 手机端的内部开关（BTL-307）：手机端延后发布，默认关。关着时界面上没有任何手机入口，主进程不起手机桥、也打不开
 * （库里存着「已打开」也当成关）。开发时用 SHIPHERD_MOBILE_UI=1 启动打开。主进程和 preload 都用这一个判断。
 */
export function mobileUiEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.SHIPHERD_MOBILE_UI === "1";
}
