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

/** 每读一块 stdin 最多等这么多秒（和 shipherd-hook 自己的 readStdin 一样，读不到就放弃，把读到的交给它）。 */
export const PREFILTER_READ_TIMEOUT_SEC = 2;

/** 每块的字符数：超时按块算，不按整份输入算（读管道时 bash 一次只读一个字节，整份大输入读不完 2 秒）。 */
export const PREFILTER_READ_CHUNK = 1024;

/**
 * 包一层预筛选的 hook 命令。读 stdin（只用 read，不起进程），取出 tool_input.command 的原文（JSON 里 `"command":"` 之后、
 * 下一个 `"` 之前），这几种情况都满足才跳过（退出 0，不说话）：
 * - 确实读到了 stdin 的结尾（见下）；
 * - 输入不超过 PREFILTER_MAX_CHARS；
 * - 恰好有一个 `"command":"`（没有，或者 JSON 的写法不一样、有两个，都照常起 shipherd-hook）；
 * - 命令里没有反斜杠（JSON 的转义、命令里的转义、换行都会带出反斜杠）、没有单引号（双引号在 JSON 里是 \"，也算反斜杠）：
 *   这样 shell 分词后的每个词都是命令里原样的一段；
 * - 命令里没有 HOOK_PREFILTER_WORDS 的任何一个。
 * 拿不准一律交给 shipherd-hook：宁可多起一次，不能漏审。跳过时和 shipherd-hook 自己的结果一样：认不出的命令它也是不写文件、不说话、退出 0。
 *
 * 读 stdin：一块一块读（`read -d '' -n PREFILTER_READ_CHUNK`，换行也原样读进来），每块最多等 PREFILTER_READ_TIMEOUT_SEC 秒，
 * 超过 PREFILTER_MAX_CHARS 就不读了。stdin 一直不关时不能等到 hook 超时（那时 Claude Code 当它没说话，闸门就被跳过了）；
 * 超时按块算，输入再大也不会因为读得慢就超时。确实读到结尾，是 read 返回 1 并且最后一块不为空：
 * macOS 的 /bin/sh（bash 3.2）超时也返回 1，但会把读到一半的那块丢掉、变量不动（所以每次读前先清空）；
 * bash 4 起超时返回大于 128；dash 之类不认这些选项的返回 2。最后一块为空（输入正好是块长的整数倍、空输入）也当没读完。
 * 没读完就不筛，把已读到的加上 stdin 剩下的（cat）交给 hook。bash 3.2 超时丢掉的那一块拿不回来：stdin 不关本来就不该发生，
 * 这里只保证不卡住。cat 只在没读完时才起，在管道左边那段里再放到后台：wait 等的是整条管道，stdin 不关时 cat 不会退出，
 * 它要是管道里的一段，shell 就得陪它等下去；这样 shell 只等 hook，cat 等 stdin 关掉（或 hook 走了、写不进去）自己退出。
 * 后台命令的 stdin 默认是 /dev/null（dash 照 POSIX 这么做），所以先把 stdin 复制到 fd 3 给 cat 读，hook 那边关掉 fd 3。
 *
 * 交给 hook：管道，不用 here-doc（bash 3.2 的 here-doc 要写临时文件，写不出来时 shell 退出 1、命令就放行了，
 * 命令原文还会落到磁盘上）。hook 不再 exec 顶替 shell，所以在后台起、shell 等它，Claude Code 到点杀 shell 时（TERM、INT、HUP）
 * 转给 hook，它照旧杀掉还在跑的检查命令；hook 的退出码原样传出去。wait 被信号打断（大于 128）而 hook 还活着才接着等，
 * 别的情况直接退出：hook 的 pid 回收后被别的进程用上，也不会一直空转。
 *
 * 变量名带前缀：用户环境里 export 过的 x、c 之类不会被改掉再传给 hook 和它起的检查命令。
 * 脚本里不能出现连续两个反斜杠：Windows 上命令经命令行交给 Git Bash（MSYS），那一层会把它们折成一个，
 *   `*\\*` 就成了只认星号的 `*\*`，带反斜杠的命令会被放过。所以反斜杠写成单引号里的 `'\'`。
 * hook 是带引号的程序路径加参数（`"…/shipherd-hook" gate+check-push --budget-ms 600000`）。
 */
export function prefilterBashHook(hook: string): string {
  for (const w of HOOK_PREFILTER_WORDS) if (!SAFE_WORD.test(w)) throw new Error(`unsafe prefilter word: ${w}`);
  const words = HOOK_PREFILTER_WORDS.map((w) => `*${w}*`).join("|");
  return [
    `__shp_x=;while __shp_l=;IFS= read -r -d '' -n ${PREFILTER_READ_CHUNK} -t ${PREFILTER_READ_TIMEOUT_SEC} __shp_l 2>/dev/null;__shp_s=$?;` +
      `__shp_x="$__shp_x$__shp_l";[ $__shp_s -eq 0 ] && [ \${#__shp_x} -le ${PREFILTER_MAX_CHARS} ];do :;done;` +
      `__shp_e=;[ $__shp_s -eq 1 ] && [ -n "$__shp_l" ] && __shp_e=1;` +
      `if [ -n "$__shp_e" ] && [ \${#__shp_x} -le ${PREFILTER_MAX_CHARS} ];then __shp_c=\${__shp_x#*\\"command\\":\\"};` +
      `case $__shp_c in "$__shp_x"|*\\"command\\":\\"*) ;; *) case \${__shp_c%%\\"*} in *'\\'*|*\\'*|${words}) ;; *) exit 0;; esac;; esac;fi;` +
      `__shp_p=;trap 'kill -TERM $__shp_p 2>/dev/null' TERM INT HUP;` +
      `exec 3<&0;{ printf '%s' "$__shp_x";if [ -z "$__shp_e" ];then cat <&3 2>/dev/null & fi;} | ${hook} 3<&- & __shp_p=$!;exec 3<&-;` +
      `while :;do wait $__shp_p;__shp_s=$?;[ $__shp_s -gt 128 ] && kill -0 $__shp_p 2>/dev/null||exit $__shp_s;done`,
    ``,
  ].join("\n");
}
