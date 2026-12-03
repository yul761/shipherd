// shipherd-hook 的组合模式（BTL-292）：一个进程里同时做几步。hook/combo.ts 解析它们，project-mcp.ts 把它们写进 session 的 settings；
// 两边用这同一份字符串。

/** PreToolUse Bash（检查打开时）：先过合并闸门，再跑 push 前检查。 */
export const PRE_BASH_COMBO = "gate+check-push";
/** PostToolUse、PostToolUseFailure Bash：释放合并闸门的占位，再记下推送、开 PR（写信封）。 */
export const POST_BASH_COMBO = "gate+ship";
