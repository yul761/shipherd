// PreToolUse Bash 的 shell 预筛选（BTL-292）：大多数 Bash 命令（pnpm test、ls、cat…）合并闸门和 push 前检查都不管，
// 用不着起一个 shipherd-hook（一整个 Node 运行时）。先在 hook 的 shell 里（macOS 的 sh、Windows 的 Git Bash）用内置命令看一眼命令，
// 只有可能被认出的才 exec shipherd-hook，并把读到的 stdin 原样交给它。
import { HOOK_PREFILTER_WORDS } from "./gate-command";

/** 字样里不能有 sh 的模式字符和引号：它们原样写进 case 的模式里。 */
const SAFE_WORD = /^[A-Za-z0-9._-]+$/;

/**
 * 超过这么长（字符数）的输入不筛，直接交给 shipherd-hook：macOS 的 /bin/sh（bash 3.2）在 UTF-8 下做 `${c%%\"*}` 这类模式删除
 * 是平方级的（300 KB 的命令要 10 秒），会拖到 hook 超时，超时的 hook 不拦命令。读 stdin 和 `${#x}` 是线性的，大输入照样很快。
 */
export const PREFILTER_MAX_CHARS = 16384;

/**
 * 包一层预筛选的 hook 命令。读整份 stdin（只用 read，不起进程），取出 tool_input.command 的原文（JSON 里 `"command":"` 之后、
 * 下一个 `"` 之前），这几种情况都满足才跳过（退出 0，不说话）：
 * - 输入不超过 PREFILTER_MAX_CHARS；
 * - 恰好有一个 `"command":"`（没有，或者 JSON 的写法不一样、有两个，都照常起 shipherd-hook）；
 * - 命令里没有反斜杠（JSON 的转义、命令里的转义、换行都会带出反斜杠）、没有单引号（双引号在 JSON 里是 \"，也算反斜杠）：
 *   这样 shell 分词后的每个词都是命令里原样的一段；
 * - 命令里没有 HOOK_PREFILTER_WORDS 的任何一个。
 * 其余情况 exec `hook`，stdin 用 here-doc 交过去（展开后的内容不会再被解释）。拿不准一律交给 shipherd-hook：宁可多起一次，不能漏审。
 * 跳过时和 shipherd-hook 自己的结果一样：认不出的命令它也是不写文件、不说话、退出 0。
 * 变量名带前缀：用户环境里 export 过的 x、c 之类不会被改掉再传给 hook 和它起的检查命令。
 * 脚本里不能出现连续两个反斜杠：Windows 上命令经命令行交给 Git Bash（MSYS），那一层会把 `\\` 折成 `\`，
 *   `*\\*` 就成了只认星号的 `*\*`，带反斜杠的命令会被放过。所以反斜杠写成单引号里的 `'\'`。
 * hook 是带引号的程序路径加参数（`"…/shipherd-hook" gate+check-push --budget-ms 600000`）。
 */
export function prefilterBashHook(hook: string): string {
  for (const w of HOOK_PREFILTER_WORDS) if (!SAFE_WORD.test(w)) throw new Error(`unsafe prefilter word: ${w}`);
  const words = HOOK_PREFILTER_WORDS.map((w) => `*${w}*`).join("|");
  return [
    `__shp_x=;while IFS= read -r __shp_l;do __shp_x="$__shp_x$__shp_l`,
    `";done;__shp_x="$__shp_x$__shp_l";if [ \${#__shp_x} -le ${PREFILTER_MAX_CHARS} ];then __shp_c=\${__shp_x#*\\"command\\":\\"};` +
      `case $__shp_c in "$__shp_x"|*\\"command\\":\\"*) ;; *) case \${__shp_c%%\\"*} in *'\\'*|*\\'*|${words}) ;; *) exit 0;; esac;; esac;fi;exec ${hook} <<SHIPHERD_STDIN`,
    `$__shp_x`,
    `SHIPHERD_STDIN`,
    ``,
  ].join("\n");
}
