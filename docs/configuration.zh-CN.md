# 配置 Shipherd

[English](configuration.md) | **简体中文**

Shipherd 没有配置文件。所有设置都在 **设置** 页里改，存在 `~/.shipherd/app.db`。本文列出每一项设置的作用和可填的值，也说明怎么让 Shipherd 适配别的公司的 tracker 和习惯。

界面有中文和英文两种（见下面的 `language`）。本文引用的是中文界面的标签；[英文版](configuration.md)引用的是英文界面的标签。`代码` 格式的名字是内部的设置键，看日志或数据库时用得上。

设置页有三个标签：

1. **基本**：[常规](#常规)、[记忆（StateCore）](#记忆statecore)（从对话里记决定的开关也在这里）、[权限档案](#权限档案)、重新运行首次启动向导的按钮，以及版本、检查更新和发送反馈。
2. **工作流程**：ticket 的[工作流程](#工作流程)，以及 Shipherd 能[在 GitHub 上](#对外动作)和对你的[本地分支](#栈)做什么的开关。
3. **健康检查**：见[健康检查](#健康检查)；安装、卸载 hook 也在这里。

其余都按固定的默认值运行。本文讲到这类行为时会说明；它们没有设置项，旧版本存下的值会被忽略。

合并总控，以及给 epic 总控用的 `end_session` 工具，见[合并总控](#合并总控)和 [Shipherd 是怎么工作的](how-it-works.zh-CN.md#合并总控)，两者都没有设置项。

对外动作仍然记在本地数据库里（`external_action_audit`），应用里没有单独的页面列它们。

## 工作流程

**工作流程** 标签设一个 ticket 要走哪些步骤；Shipherd 拿它们做什么，见 [Shipherd 是怎么工作的](how-it-works.zh-CN.md#工作流程)。工作流程单独存放，不算这里列出的设置项。一层都没设时，标签上写着「还没设任何一层，ticket 按默认流程做。」默认流程是 **写代码**、**自我 review**、**独立审查**、**开 PR**、**CI 通过**、**bot review**、**处理意见**、**人工 review**，之后你自己合，或者让总控合。仓库没有 GitHub 远端时，默认流程只有 **写代码** 和 **自我 review**。默认流程上线前就有的 ticket，走到别的步骤以后才开始提醒。

- **层。** **加一层**，选 **全局**、**仓库**、**epic** 或 **ticket**。对一个 ticket 生效的层里，最下面那层说了算，整个替换上面的层。**改** 和 **清掉** 修改或去掉一层。
- **步骤。** 从预设（**快速** 或 **严格**）开始，改过步骤后显示 **自定义**；再 **加一步**、**上移**、**下移** 或 **去掉**。**开 PR** 可以选 **先开 draft**。**bot review** 和 **再请 review** 要选 **请谁**（Copilot 或 Codex），**再请 review** 还有 **最多几轮**（1 到 5，默认 2）。**合并** 选 **总控合** 或 **我自己合**，而且必须是最后一步。没有 **合并** 这一步时，session 都不能合，要你自己合。
- **说明。** 每一步可以写 **这一步的要求**（最多 2000 字），整个流程可以写 **整体说明**（最多 4000 字）。它们原样发给 session，所以太长的流程存不了。
- **用 Claude 设置** 打开 **全局总控**，输入框里已经填好「帮我设一下 ticket 的工作流程：」；把话说完，它会用 `set_workflow` 设好。

流程走到 **bot review** 时，**请 bot review**（`externalPrReviewRequest`，默认关，在 **设置 → 工作流程** 里，见[对外动作](#对外动作)）开着，Shipherd 就按这一步的 **请谁** 自己去请：请 Copilot review，或者在 PR 上评论 `@codex review`。否则提醒 session 自己去请。请不动 bot 时这一步会[写明原因跳过](how-it-works.zh-CN.md#工作流程)，由总控来合的流程除外。review 评论一律转给 session；回复要不要发到 GitHub，看 **回复 review 评论** 这个开关。

## 健康检查

这一节显示：

- Shipherd 找到的 `claude`、它的版本，以及它的 `--help` 里缺了哪些必需的参数
- hook 的状态和 `/handoff` 命令的状态
- Shipherd 的数据文件夹，以及 Shipherd 会去改的 Claude Code `settings.json`

这一节有三个按钮：

- **重新检测**
- **安装 / 修复。** 把 `shipherd-hook` 复制到 `~/.shipherd/bin`，把四个 hook 合并写进 `settings.json`，并写入 `commands/handoff.md`。第一次运行时会先备份一份 `settings.json.shipherd-backup`。如果 `settings.json` 不是合法的 JSON，Shipherd 不会动它。不是 Shipherd 写的 `handoff.md`，它也不会覆盖。
- **卸载。** 只移除 Shipherd 自己的 hook 条目和它自己的 `handoff.md`。

Shipherd 只会通过这几个按钮，以及首次启动向导里的同一步，去写你的 Claude Code 配置。

### 导出诊断

这一节最下面的 **导出诊断** 会存一个 JSON 文件，反馈「Shipherd 卡」的时候可以附上。里面有：

- Shipherd、Electron 和系统的版本，CPU 和内存，以及 Shipherd 每个进程的 CPU 和内存
- 最近一小时、每分钟一个的性能窗口：主进程的事件循环延迟（p50 / p99）、每类事件发给窗口的次数、IPC 调用、超过 50 ms 的重活、窗口里的长任务，以及终端是用 WebGL 画的还是退回了 DOM
- 主进程卡住超过 200 ms 的每一次：卡了多久、当时在做什么（最长的几次单独列出来）
- 每个进程（主进程、窗口，以及之后的终端和后台进程）每分钟的事件循环延迟（p50 / p99 / 最大值），按进程排在一起
- `main.log` 的最后 1000 行

里面不会有 transcript 的内容、提示词或记忆。这些计数一直开着，几乎没有开销；一分钟里没什么值得记的，就不往日志里写。环境变量 `SHIPHERD_PERF_DIAG=off` 关掉它们，`SHIPHERD_PERF_DIAG=verbose` 每分钟都写一行。

### 发送反馈

菜单栏的 **帮助 → 发送反馈…**，和 **设置 → 基本** 底部的同一个按钮，会打开一个小表单：选反馈的类型（bug、想法、首次使用时遇到的问题），标题可以不填，再写几句描述。点 **在 GitHub 上打开** 会在浏览器里打开 github.com/yul761/shipherd 的新 issue 页，套好对应的模板，填好你写的内容，以及 Shipherd 版本、系统和版本、架构、Claude Code 版本（拿不到就写 `unknown`）。Shipherd 自己不往外发任何东西：issue 由你看过以后自己点 **Submit**。内容太长、链接放不下时，描述会被截断，全文复制到剪贴板，粘贴进去就行。

首次使用向导里，某一步过不去时（找不到能用的 `claude`、hook 装不上、或者检测本身出错），会出现 **卡住了？告诉我们**，打开的是同一个表单，类型已经选好「首次使用时遇到的问题」，并填上是哪一步。

**附上诊断** 默认不勾。勾上以后，Shipherd 生成一份和 **导出诊断** 一样的文件，但把用户目录、所有绝对路径、仓库名、ticket 号和标题、epic 名、分支名、网址、邮箱和公司内部的主机名都换成 `<path>`、`<repo>` 这样的占位符，日志里引号括起来的内容和非英文的文字换成 `<text>`。你先看到完整内容；点 **存到下载目录，打开 GitHub** 以后才存进下载目录，文件名是 `shipherd-diagnostics-redacted-<时间>.json`，并在 Finder 或资源管理器里选中。把它拖进 issue 的 **Diagnostics** 框。提问和开放的讨论请去 [Discussions](https://github.com/yul761/shipherd/discussions)。

## 常规

| 设置 | 键 | 默认值 | 可填的值和说明 |
|------|----|--------|----------------|
| claude 路径 | `claudePath` | 空 | 留空表示 Shipherd 在你登录 shell 的 `PATH` 里找。否则填公司那份 `claude` 的绝对路径，也就是 `which claude`（Windows 上是 `where claude`）打印出来的路径。保存后会重新做一次健康检查。 |
| 默认模型 | `defaultModel` | 空 | 模型别名（`opus`、`sonnet`、`haiku`、`fable`）或完整的模型名。Shipherd 开的 session（总控、子 session、修复 session）和后台的 `claude -p` 最高用到它；`start_session` 要更高的会压下来。改了以后，新开、重开、重启后恢复和换新的 session 按新值来。你在终端里用 `/model` 选的会记住，不受限制。留空跟 Claude Code 自己的默认。 |
| 分支名模板 | `branchTemplate` | `feature/{key}` | Shipherd 为 ticket 建分支、而你没填分支名时使用。`{key}` 换成 ticket 号，`{key_lower}` 换成小写的 ticket 号，`{title}` 换成 ticket 标题转成的小写字母、数字和 `-`（最多 50 个字符）。标题里没有这类字符时，`{title}` 连同它旁边的 `-` 或 `/` 一起省掉。模板必须包含 `{key}` 或 `{key_lower}`，最长 100 个字符，只能用字母、数字和 `. _ / -`。不能以 `-` 或 `/` 开头，不能包含 `..`、`//` 或 `/.`，不能以 `/`、`.` 或 `.lock` 结尾。例如：`users/alice/{key}`、`{key}`、`{key_lower}-{title}`（得到 `dms-1234-add-payment-api`）。新分支从远端的默认分支开：Shipherd 先从 `origin` fetch 默认分支（`origin/HEAD` 指的那个，没有就是 `main` / `master`），再从 `origin/<默认分支>` 开，不管你自己的 checkout 停在哪个分支，也不动它。fetch 失败或离线时用上一次 fetch 到的 `origin/<默认分支>`，并在 `main.log` 里写明。没有 `origin` 的仓库用本地的 `main`（或 `master`）。新分支不设上游。用 `stack_on` 建的 ticket 从下层 ticket 的分支开。 |
| ticket 号正则 | `ticketPattern` | `[A-Z][A-Z0-9]+-\d+` | 匹配 ticket 号的 JavaScript 正则表达式。见下面的 [ticket 号正则](#ticket-号正则)。 |
| 语言 / Language | `language` | `auto` | `auto`、`zh` 或 `en`。`auto` 跟随系统的首选语言：任何 `zh` 开头的区域设置用中文，其他都用英文。界面、Shipherd 的提示和发给 `claude` 的默认提示词（handoff、刷新、记忆笔记）都会切换；你自己改过的提示词保持原样。以前生成的内容不会翻译。从 1.2.0 或更早版本升级上来的安装从 `zh` 开始。切换之后，**健康检查** 里的 `/handoff` 命令会显示需要更新；点 **安装 / 修复**，session 里的 `/handoff` 也会换成新语言。环境变量 `SHIPHERD_LANG=zh` 或 `SHIPHERD_LANG=en` 会覆盖这项设置。 |
| 开机时自动启动 Shipherd | — | 关 | 只在安装好的 Shipherd 里可用，开发模式下不可用。 |
| 检查更新 | `updateCheckEnabled` | `1`（开） | `1` 或 `0`。Shipherd 每天经你自己的 `gh` 查一次 GitHub 上 Shipherd 的最新 release（相当于 `gh api repos/<Shipherd 的仓库>/releases/latest`）；Shipherd 自己不发任何 HTTP 请求。有新版本时顶部出现提示条：「X.Y.Z 可用」、可以展开的更新说明、**下载**（在浏览器里打开 release 页）、**跳过这个版本** 和关闭按钮。只提示，从不下载、不安装。草稿和预发布版本不算新版本。启动后不久查第一次，之后最多每 24 小时一次，查失败也算一次。没装 `gh`、`gh` 没登录、离线、被限流时静默跳过，不弹任何东西。每次真的查了，都在本地审计表里记一条检查更新。点了 **跳过这个版本**，只有更新的版本才再提示；关闭按钮只管到 Shipherd 重启。关着时 Shipherd 不自己查，也不显示提示条。菜单栏的 **帮助 → 检查更新…** 和 **设置 → 基本** 底部的按钮不管开没开都马上查，并告诉你结果：已是最新、有新版本，或者为什么没查成。这是唯一默认开着的开关：它只读，不在 GitHub 上留下任何东西。 |
| 显示 Shipherd 之外开的 session | `showOutsideSessions` | `0` | `1` 或 `0`。打开后，Shipherd 在启动时和每 5 分钟看一遍 `~/.claude/projects`，把最近 7 天你在 Shipherd 之外开的 Claude Code session 列在 **轮到你 → 未认领 session** 下，可以认领到 ticket。关着（默认）时不扫描 `~/.claude/projects` 去找它们，也没有这个入口。Shipherd 自己开的 session 不受影响。打开时马上扫一次。 |
| 重启后自动恢复之前在工作的 session | `autoResumeAfterRestart` | `0` | `1` 或 `0`。打开后，Shipherd 启动时把上次退出（或崩溃）时终端还开着（在工作或在等回复）、由总控管的 session 在后台各自接着原来的对话恢复回来：有未读信箱消息的最先，然后是 ticket 有 PR 在等的，再按最近活动。每个都和 `start_session` 一样先看内存，第一次不够就停下，剩下的保持关着。你自己点 × 结束的永远不自动恢复。不管这个开没开，总控给它开的、关着的 session 发消息时，Shipherd 都会在后台恢复它（你结束的除外）再把消息送进去，并告诉总控是已恢复、在等内存还是被你结束了。 |
| 重新运行首次启动向导 | `onboardingDone` | 新安装为 `0` | 这是一个按钮，不是输入框。你完成或跳过向导时它被设为 `1`，点这个按钮会把它改回 `0`。已经有 ticket 的旧安装在迁移时被设为 `1`。 |

请你 review 的 PR 列的是 `gh` 账号能看到的所有仓库里的。Shipherd 每 5 分钟跑一次 `gh search prs --review-requested=@me --state=open`（电脑空闲或锁屏时每 15 分钟一次；窗口切到前台、打开「轮到你」时，离上次超过 1 分钟就补查一次）。搜索只查 `gh` 的默认主机，企业版 GitHub 上请你 review 的 PR 查不到。

### ticket 号正则

Shipherd 在两个地方用到这个正则：

- 新建 ticket 时检查 ticket 号
- 给还没归属的 session 推荐 ticket

ticket 号在检查前会先转成大写，所以正则按大写来写。Shipherd 在文字里找 ticket 号时不区分大小写，而且 ticket 号前面不能紧挨着字母或数字，后面不能紧跟数字。

默认的正则能匹配 Jira 和 Linear 风格的号，例如 `PROJ-123` 或 `ENG-42`。

GitHub 的 issue 号（例如 `#123`）**不能**当 ticket 号用。分支名里不允许出现 `#`，所以像 `#\d+` 这样的正则无论配哪个分支名模板都会被拒绝。请改用带前缀的号，例如 `GH-123`，默认正则已经能匹配。

保存前，Shipherd 会拒绝这样的正则：

- 为空，或超过 100 个字符
- 编译不通过
- 用了反向引用（`\1`、`\k<name>`）
- 能匹配空字符串
- **回溯严重。** Shipherd 会在隔离的 `vm` 环境里，用一组约 5,000 个字符的刁钻输入跑这个正则，每个输入有约 250 ms 的硬超时。只要有一次超时，就拒绝。常见的原因是嵌套或重复的量词，例如 `(a+)+`。

Shipherd 还会把正则和分支名模板放在一起检查。如果正则接受的某个样例号（例如 `-1`、`#1` 或 `..-1`）会生成不合法的分支名，改其中任何一个都会被拒绝。

## 同时开几个 session

能同时开几个 session 只看这台电脑的内存，没有写死的数。Shipherd 为 `start_session`，或者全局总控给关着的 epic 总控发消息而新开终端之前，会用现在可用的内存减去一个新 session 的预估占用，剩下的不少于保留量才开。最近两分钟里刚开的 session 还没长起来，每个也按预估占用先扣掉。macOS 报告内存压力为「严重」时不开新的。不放行时总控会看到现在可用多少、再开一个要多少、要留多少；`start_session` 和 `list_sessions` 的结果会多一行「现在还能再开几个」。读不到内存时照样放行，并记日志。

macOS 上的可用内存按 Activity Monitor 的算法从 `vm_stat` 算：总量减去 wired、压缩器占用和匿名页（扣掉可清除的部分），文件缓存算可用。这里不用 `os.freemem()`，因为它只算空闲页，几十 GB 空余的机器上也常常只有几 GB。`vm_stat` 读不到时用 `memory_pressure -Q` 的空闲百分比，再不行才用 `os.freemem()`。Windows 上 `os.freemem()` 就是可用物理内存（空闲加 standby），Linux 上是 `MemAvailable`，都直接用。

日志（Shipherd 数据目录里的 `logs/main.log`）会记下启动时的读数，旁边附上 macOS 自己的空闲百分比和 `os.freemem()` 作对照；每次放行或拒绝也会连同用到的数一起记下来。如果机器看着还有空、session 却被拒了，从这几行就能看出原因。

这些数字是固定的。一个新 session 按 1024 MB 预计（Claude 加它的 MCP server 和子进程）。保留量是物理内存的 10%，最少 512 MB、最多 2048 MB（8 GB 的机器是 819 MB，16 GB 是 1638 MB，20 GB 以上是 2048 MB）。开几个终端没有上限。

## 记忆（StateCore）

| 设置 | 键 | 默认值 | 可填的值和说明 |
|------|----|--------|----------------|
| 把状态里的进度、决策和经验写进 StateCore，并在 Shipherd 打开的 session 里挂上记忆 | `memoryEnabled` | `1`（开） | `1` 或 `0`。关掉后，Shipherd 不往 StateCore 写任何东西，启动 session 时也不挂记忆 MCP server。已有的记忆会保留。重新打开后，Shipherd 会把漏掉的 ticket 补上。 |
| 自动整理每轮对话里的要点 | `flowExtract` | `1`（开） | `1` 或 `0`。任何 session（全局总控、epic 总控、ticket 和修复 session）每说完一轮，Shipherd 先跳过太短、没有决定的轮，再让模型挑出决定、约定、限制、状态变化和该让别人知道的事。每条写进覆盖相关对象的最小一级记忆（ticket、epic 或整个工作区），记忆里已经有的不写（意思跟记忆里那条相反的，比如一个有「不」一个没有、一个「开启」一个「关闭」，算新的）；写下的同时记进决定账本，总控通过摘要收到，别的 session 用 `brain_search` 查。关掉就不再抽。 |
| 对话里说的状态变化直接同步 | `flowAutoApply` | `1`（开） | `1` 或 `0`。你在对话里明确说了某个 ticket 不做了、换到别的 feature、哪个 feature 先做，而且模型有把握时，Shipherd 直接改好，在「轮到你」里显示「已替你同步：……」，可以撤销。相关的总控从摘要里看到。要关 PR 的、agent 说的、拿不准的都先等你确认。本来就是这样的不会重做。ticket 关了、但有 PR 没关上时不算同步完：「轮到你」里逐条列出原因，可以重试剩下的、就这样或者撤销，这条要点等你定了再记。关掉就全部等你确认。要 `flowExtract` 开着。 |
| 每天最多问模型几次 | `flowDailyAsks` | `300` | 1 到 10000 的整数。抽要点每轮问一次模型，最近 24 小时问到这个数就先停：「轮到你」页上说一声，写明什么时候接着（等到足够多的那几次超过 24 小时、回到上限以下）。这期间说完的轮先等着，等了 2 个小时还没轮到的就不再处理，「轮到你」页上写明丢了几轮。超时、被中止的那次也算一次。改了马上生效。要 `flowExtract` 开着。 |
| 上下文超过多少 token 时自动换新（0 = 关） | `refreshThresholdTokens` | `150000` | `0` 表示关掉自动换新，否则填一个 token 整数（最多 7 位）。当 Shipherd 的某个 session 已经停下、没在等你，而且上一轮的上下文至少有这么长时，Shipherd 会输入 `/handoff`，等记忆真的存好 handoff，把最近几轮对话存到 `~/.shipherd/refresh/<session>.md`（不调用模型），再输入 `/clear`，然后让 session recall 那份 handoff、读这个文件，接着做换新前在做的事（如果当时在等你、等 CI 或等子 session，就说一句在等什么并继续等）。需要打开记忆。运行中的 session 旁边的 ↻ 按钮，以及总控的 `refresh_session`，可以随时手动换新，不受这项设置影响。 |

闲置的 session 会自动关闭。当 Shipherd 的某个 session 开着终端、停下超过 180 分钟（电脑睡着的时间不算），没有要你决定的事、没有后台任务、没在等合并或 CI、不在换新中，如果是总控、它管的子 session 也都没在干活时，Shipherd 会先让它写 handoff（`/handoff`），等记忆写完，再像 `end_session` 一样结束终端，以后可以恢复。记忆关着时 ticket 的 session 和 epic 总控照样写 `/handoff`（Shipherd 自己存着，每日简报要用）。你隐藏的 session 超过 14 天会从 Shipherd 里删掉，transcript 留在磁盘上。session 栏的 **清理闲置** 会立刻对那里停下至少 5 分钟的 session 做同样的事。

这一节还显示：

- StateCore 的数据文件夹（`~/.shipherd/statecore`）
- 有没有找到记忆 MCP 的程序包
- 如果装了 StateCore 自己的 Claude Code 采集插件，会显示警告。不要把这个插件和 Shipherd 一起用，否则记忆会被记两遍。

### 记忆是怎么工作的

- **scope。** 每个 ticket 有自己的 StateCore scope（`ticket:<KEY>`）。跨 ticket 共用的经验写进 `workspace` scope。
- **挂载。** 每次你为某个 ticket 打开 session，Shipherd 都会重写 `~/.shipherd/mcp/tickets/<ticket>.json`，并用指向它的 `--mcp-config` 启动 `claude`。这个文件挂上两个 server：`shipherd-memory`（ticket 的 scope）和 `shipherd-workspace`。两者都用 Shipherd 自带的 Electron 以 Node 模式运行，环境里没有任何模型 key。Claude Code 自己的 MCP 配置里什么都不注册。
- **Shipherd 写什么。** 每次完整的 handoff 之后（不完整的 handoff 不算），Shipherd 会写入：
  - 一个新的 handoff 版本：状态、做完了什么、下一步和待定的问题
  - 这个 ticket 最新的决定，作为笔记。Shipherd 每个 ticket 最多保留 24 条自己的笔记，给 Claude 自己的 `remember` 留出位置。
  - handoff 里的经验，写进 `workspace` scope

  Shipherd 在启动时和你为某个 ticket 打开 session 时也会同步这个 ticket。
- **30 条笔记的上限。** StateCore 每个 scope 最多保留 30 条有效笔记。从 statecore-mcp 1.1 起，被遗忘的笔记（被替换的决定）会让出位置，别的东西也不会把 Shipherd 或 Claude 的 `remember` 写的笔记挤出去。每次写入前，Shipherd 会数还剩几个空位。一个都不剩时，它跳过这次写入，而不是让 StateCore 淘汰最旧的一条，所以 Shipherd 从不淘汰自己的笔记。空位不够时，先写新的决定。跳过的条目仍然在 Shipherd 自己的数据库里，一有空位就会写进去。在 `workspace` scope 里，笔记满 30 条后，StateCore 会淘汰最旧的经验。
- **ticket 概况 tab 里「记录」下的记忆** 显示最新的 handoff、决定和其他笔记。点某条上的 **来历** 可以看它的版本链。它在 Shipherd 每次同步后刷新，Claude 在 session 里写记忆时不会实时更新。
- **长内容。** Claude 调用 `remember` 时带上 `consolidate: true`，StateCore 会把这段文字（最多 2000 个字符）作为一条事件原样存下，不算笔记，所以不占那 30 条的位置。Shipherd 不调用任何模型，所以没有什么会把事件蒸馏成笔记：`recall` 在字数上限之内，把最近的事件（带查询时是最相关的事件）完整地和笔记一起返回。记忆工具的说明也这样写，`remember` 回的是 `{"ok": true, "mode": "event"}`。旧版本留下的、还在等蒸馏的事件，就一直作为事件留着，`recall` 照样能读到。

## 内存与性能

有两件事自己在跑，没有设置项：

- **每个 session 用了多少内存。** Shipherd 每分钟读一次进程表（macOS 用 `ps`；Windows 直接读系统的进程列表，读不了才退回 PowerShell 的 `Get-CimInstance Win32_Process`，这时改成每两分钟一次；不调用任何模型），把每个开着的 session 的整棵进程树（claude、它的 MCP server、shell、watcher、dev server）和 Shipherd 自己的进程加起来，再读系统还有多少可用内存。**轮到你** 页的「更多」里有一张 **内存** 卡片：Shipherd、session、系统可用、Shipherd 的 MCP，展开后有最近 24 小时的曲线。每 5 分钟往 Shipherd 的数据库存一个点，保留 14 天。只读，不动任何进程。
- **清理孤儿进程。** Shipherd 记着它在每个 session 下面见过哪些进程（`~/.shipherd/procs/owned.json`，带启动时间和命令行）。session 的终端结束 5 秒后，其中还活着、又不在任何开着的 session 下面的，会被结束：先正常结束，5 秒后还在就强制结束（Windows 上先 `taskkill`，再 `taskkill /F`；每个进程单独核对、单独结束，不用 `/T`）。启动时也会清掉 Shipherd 上次异常退出留下的。启动时间或命令行对不上的（比如 pid 被别的程序重用了）绝不碰。每结束一个都写进日志。

### Shipherd 管不了、但很有用的建议

- **Windows：**在 Windows 安全中心给 Defender 加排除：放 worktree 的目录、`node_modules`、`.git` 和 `%USERPROFILE%\.shipherd`。很多 node 和 git 进程一起跑时，实时扫描开销很大。确认页面文件够大：设成**系统管理的大小**，或者至少是内存的 1.5 倍。
- **macOS：**把放 worktree 的目录加进「聚焦」的隐私列表（系统设置 → Siri 与聚焦 → 聚焦隐私），免得每次 `pnpm install` 都被重新索引。装了第三方杀毒软件的话，同样排除这些目录。macOS 自己管交换空间：磁盘至少留 15%～20% 的空闲，它才有地方换出。
- **两边都是：**你自己的 Claude 配置里装的每个 MCP server，每个 session 都会再起一份。**轮到你** 页「更多」里的 **内存** 卡片会列出你装的 MCP 里占内存最多的。不常用的可以从你的 Claude 配置里去掉；Shipherd 不会替你改这个配置。

## 定时与状态

Shipherd 内部把它为 ticket 写的状态叫 handoff，`/handoff` 命令沿用这个名字。时间和提示词都是固定的：

- **晚间状态更新** 在周一到周五的 16:00（本地时间）。到点时 Shipherd 没开、电脑在睡眠或锁屏，会在下次启动、唤醒或解锁时补跑。
- **每日简报** 在 08:00 生成，每天第一次打开 Shipherd 时也会生成。简报由代码汇总（不起 claude、不花额度），显示在全局总控页上方：要你处理的、上次简报以来做完的、正在做的、没人管的。保留最近 14 天。它不发系统通知。
- **提示词** 是当前语言的内置 handoff 模板。

晚间运行做完 ticket 之后，还会为每个自上次汇总以来总控 session 或 ticket 有新动静的 epic 写一份汇总。有总控 session 时，它会 fork 这个 session，并使用和 handoff 相同的只读参数。如果 ticket 那一轮被限流了，当晚不写 epic 汇总，留给补跑。epic 概况 tab 的 **状态** 一节还有 **立即更新**，它先为这个 epic 里有动静的 ticket 跑 handoff，再写汇总。上次汇总之后 PR 的状态、CI、review 或能不能合并有变化，也算新动静，所以就算没人打字，汇总也会标成过时。每份汇总都写着读 PR 的时间（"PR 状态截至"）。在总控 session 里运行 `/handoff`，会直接根据对话本身写汇总。

handoff、epic 汇总和别的会读你代码的后台运行，用这些参数启动 `claude`：

- `--permission-mode dontAsk`：没被允许的工具一律拒绝，所以永远不会弹确认。
- `--disallowedTools Edit Write NotebookEdit`：这几个工具总是被禁止。
- `--setting-sources user`：你用户级的 Claude Code 设置生效，托管（policy）设置也生效，Claude Code 总会加载它们。仓库自己设置里的 allow 规则和 hook 不生效。
- `--settings '{"disableAllHooks":true}'`：你用户级和插件的 hook 都不跑。这些运行里 hook 报上来的东西 Shipherd 本来就不用，而 Windows 上每个 hook 都要起一次 Git Bash。托管（policy）的 hook 照常跑。这也意味着你拿来把关的用户级 PreToolUse hook（比如拦 `npm publish` 的）管不到这些运行：它们能做什么，只看你的 allow 规则和托管设置。
- `--strict-mcp-config`：只启动 Shipherd 用 `--mcp-config` 传进去的 MCP server，不启动你配的。所以后台运行读不到你的 tracker；在 session 里输入的 `/handoff` 能用那个 session 有的工具去读。

允许的工具是 `Read`、`Grep`、`Glob`、`gh pr view`、`gh pr checks`、`git log` 和 `git status`，加上你用户级 `settings.json` 和任何托管设置里的 allow 规则。这些运行并不是严格只读的。如果这些设置允许了比如 `Bash(npm:*)`，无人值守的运行也能用。只有 `Edit`、`Write` 和 `NotebookEdit` 总是被禁止。

handoff 的输出没通过 JSON schema 校验时，Shipherd 会带上错误重试一次；还不通过，就存成一份不完整的 handoff，标为 **不完整**。

## 合并总控

几个 ticket 改同一个仓库时，合并总控让它们的合并不互相撞车。它是 Shipherd 的一部分，没有设置项。它不问模型，两个分支冲不冲突由 git 自己判断。

**它审查什么。** 只审查两类命令，而且只限 Shipherd 打开的 session（epic 总控或任何 ticket session，不管属于哪个 epic）：

- 合并进目标分支：`gh pr merge`（包括 `--auto`，目标是 PR 的 base 分支）、用 `gh api` 做同样的合并（`PUT repos/…/pulls/N/merge`，或 GraphQL 的 `mergePullRequest`、`enablePullRequestAutoMerge`）、在目标分支上 `git merge`，或 `git pull <remote> <分支>`（分支是某个 ticket 的），以及 `git push` 到目标分支。看的是合并执行时文件夹停在哪个分支，所以先切到目标分支再合也算，不管写在同一条命令里（`git checkout main && git merge x`）还是分成先后两条。带显式 `src:dst` refspec 的 push，检查的是 `src` 分支（`HEAD` 指当前分支）。不带 refspec 的 `git push origin main` 推的是本地 `main`，不管你在哪个分支上，所以算作推目标分支本身，不审查。推你自己的分支也不审查。`cd` 和 `git -C` 里的目录可以写成 Windows 路径（`"C:\Users\me\repo"`）、Git Bash 路径（`/c/Users/me/repo`）或带 `~`。
- 在共用文件夹里切分支（`git checkout`、`git switch`）。共用文件夹指"分支"工作模式下、另一个有打开 session 的 ticket 也在用的仓库文件夹。在你自己的 worktree 里切分支不审查。

写代码、commit、跑测试、推自己的分支、用 `gh api` 读 PR、把目标分支合进自己的分支，都不会被拦。它认不出的命令一律放行。

**只在 Shipherd 打开的 session 里。** 审查是 Shipherd 为每个 session 写的 `--settings` 文件里给 Bash 工具挂的 `PreToolUse` hook，再加上 `PostToolUse` 和 `PostToolUseFailure` 两个 hook，用来告诉 Shipherd 命令结束了。你全局的 `settings.json` 不会被改，所以你自己启动的 `claude` 不受影响。这些 hook 运行的是 **安装 / 修复** 复制到 `~/.shipherd/bin` 的 `shipherd-hook` 程序。这份副本和 app 里的不一样时（升级之后），Shipherd 会在启动时替换它；替换不了的话，合并就不做检查，日志里会写明原因。

**它怎么判断。**

- 先到先得。一次合并和另一个还在写的 ticket 分支冲突时，允许合并，Shipherd 记下另一个 ticket 之后要 rebase。
- 如果分支已经合不进最新的目标分支，会让 session 先 rebase，并告诉它和哪个 ticket 的改动冲突、冲突在哪些文件里，还会提醒它保留双方的意图。
- 如果它和一个已经被允许合并、但还没合完的分支冲突，会让它等。自己的合并已经被允许过的 session 可以直接再试，不用等。合并锁跟着真实的合并走：
  - 本地的 `git merge` 或 push 会一直锁到命令结束，不管成功还是失败。如果 Shipherd 一直没收到命令结束的消息，例如你拒绝了权限确认，锁会在 10 分钟后过期。
  - `gh pr merge` 会一直锁到 Shipherd 看到 PR 已合并（用 `gh pr view` 检查，只查被锁的 PR）或已关闭。如果允许合并 30 秒后 PR 还开着，而且没开 auto-merge，Shipherd 就认为合并失败了或 `--auto` 被取消了，并释放锁。`gh` 查不了的话，锁在 2 小时后过期。如果一个分支还持有本地合并的锁（比如 push 被拒之后），再对它 `gh pr merge`，这把锁会转成 PR 锁。
- 被锁住的合并完成后，等待中的 session 会收到可以合并了（rebase 之后）的消息。如果它没完成（合并失败、PR 被关、锁过期），会告诉那个 session 可以再试一次。消息放进这个 session 的信箱：在干活就在下一次调用工具时读到，停着就在你 30 秒内没在它的终端里打字时输入进去，终端关着就在你再打开这个 session 时送达。
- 文件夹在用的时候，在共用文件夹里切分支会被拒绝，并写明是哪个 ticket、哪个分支。你自己在界面上点切换分支时，Shipherd 只提醒，你仍然可以确认。

**出错时放行。** 如果 Shipherd 没在运行、5 秒内没响应，或者 hook 本身出错，命令照常执行。总控只是一道保险，永远不会成为 session 合并不了的原因。

**你会看到什么。** 它发现的每一次冲突（一次拒绝，或者一次允许外加之后的 rebase）都会在 **轮到你** 页「运行情况」的 **最近合并** 里加一条记录（哪个仓库、哪些 ticket、它定下的顺序）。不发系统通知。没有冲突的合并不加记录，Shipherd 只是锁到它合完为止。这些记录、锁和待做的 rebase 重启后都还在。

**要求。** git 2.38 或更新（为了 `git merge-tree --write-tree`）。`gh` 是可选的，只用于 PR 合并。

**它不做什么。** 它只判断 git 能看出来的冲突。合并后的代码能不能编译、行为对不对，例如一边改了字段名而另一边还在用旧名字，交给 CI。它不替你 rebase 或解决冲突，也不管你在自己终端里跑的 git。

**已知限制。** 这道检查看的是 session 将要执行的命令。它用来防误操作，不是安全边界，下面这些合并的写法拦不住：

- 包在别的东西里的命令：脚本、shell 或 git 别名、`sh -c "…"`、`( … )`、`{ …; }`、`if … then …`，或者前面带 `env`、`command`、`sudo`、`time`、`xargs`、写成 `/usr/bin/git` 这样的完整路径。
- 不经过 `gh api` 调 GitHub API（`curl`、SDK），方法写成 shell 变量的请求，从文件读的 GraphQL 查询（`--input`、`query=@file`），以及别的会移动分支的接口（`repos/…/merges`、`repos/…/git/refs/…`）。
- 本地合并的来源没写成 ticket 的分支名：commit id、`HEAD`、`-`、`FETCH_HEAD`、shell 变量，或者 `git merge` 里用了 `origin`、`upstream` 以外的远端。这时认不出是哪个 ticket 的分支，不查工作流程。一条 `git merge` 或 `git pull` 写了好几个分支时，只查第一个。
- 用别的办法移动目标分支：`git rebase`、`git reset`、`git cherry-pick`、`git branch -f`、`git update-ref`、`git fetch . x:main`。
- 目录写成 shell 变量时的 `git pull`（`cd "$DIR"`），用 `pushd`、`--git-dir`、`--work-tree` 或 `GIT_DIR` 指定的目录，以及和合并写在同一条命令里的 `git checkout -`。

要确保没有你同意谁都合不了，请在 GitHub 上给分支开保护。

## 模型和限额

**用哪个模型。**后台的 `claude -p` 每一类用固定的模型：「需要你」和卡住判断用 haiku，handoff 刷新用 sonnet，handoff 和 epic 汇总沿用 session 自己的模型，其余用你的默认模型。**默认模型**设置是它们的上限。

**`start_session`。**总控可以传 `model`：`opus`、`sonnet`、`haiku`、`fable` 或完整模型名。受**默认模型**上限约束，回复里写实际用的模型。别的值（包括以前的 `high`、`mid`、`low`）在开终端之前就拒绝。你的 `claude` 不支持 `--model` 时，session 不带这个参数打开。

**撞限时。**session 的某个模型撞限（报错里写了 Fable、Opus、Sonnet 或 Haiku，或是花费 / 额度限制）时，Shipherd 结束终端，用 `--resume` 和 `--model` 在下一个模型上接着同一段对话（fable → opus → sonnet → haiku），并叫它继续。重新打开时还用新模型。没写是哪个模型的限额往下换一次。整个账号的限额（5 小时、每周）不换：你收到一条系统通知和「轮到你」上的一张卡，epic 总控收到一条关于它的 ticket session 的消息。哪些模型在限额里只记在内存中，重启 Shipherd 就忘了。

自动换模型一直开着，没有关掉它的设置。

## 就绪和风险

每个 PR 的就绪情况和风险在 ticket 页和 epic 页上看。开发 session 用 `submit_evidence` 交完成证据（跑过的检查、命令和输出，每条验收条件怎么满足的，改了界面时的截图，没跑的检查和原因），在 ticket 概况 tab 的 **CI · review · 风险 · 就绪** 里能看到。ticket 有[验收条件](how-it-works.zh-CN.md#验收条件和证据)时，还要逐条交证据，就绪情况里多一项「验收条件几条有证据」。

每个 PR 有一个**就绪**状态（四个条件：CI 和阻塞检查、没有没处理的评论、能合并、描述讲清做了什么、为什么、怎么验证）和一个**风险等级**（低、中、高，写着原因：迁移、鉴权、公开接口、配置、CI 配置、改动大、跨几个仓库、CI 失败、ticket 类型）。两样都不用模型，也不对 GitHub 做任何事，只用来解释和排序「待 review」列表。

条件和规则都是内置的，不能改。

## 对外动作

有些功能会让 Shipherd 代你在本机以外留下东西，比如在 PR 评论下回复。每一种动作在 **设置 → 工作流程 → 在 GitHub 上动手** 里有自己的开关，默认全关。开关关着时 Shipherd 不做这个动作，只记一条"跳过"。做了的、失败的、跳过的动作都记在本地审计表里（只读的[检查更新](#常规)也记在这里），写着仓库、ticket、目标和发了什么，保留 90 天。

| 设置 | 键 | 默认值 | 允许做什么 |
|------|----|--------|------------|
| 回复 review 评论 | `externalCommentReply` | `0`（关） | 在 PR 的评论下以你的账号回复。 |
| 把评论标成已解决 | `externalCommentResolve` | `0`（关） | 把 PR 上的 review 讨论标成 resolved。 |
| 请 Copilot / Codex review | `externalPrReviewRequest` | `0`（关） | 工作流程走到 bot review 时，由 Shipherd 请 Copilot review，或在 PR 上评论 `@codex review`。关着时提醒 session 自己请。 |
| 重跑失败的 CI | `externalCiRerun` | `0`（关） | 重新触发失败的 CI。 |
| 推送分支 | `externalBranchPush` | `0`（关） | 把 Shipherd 建的分支（比如栈里的一层）推到远端。 |
| 强推（改写远端分支） | `externalForcePush` | `0`（关） | 改写远端分支的历史。 |
| 开 PR | `externalPrOpen` | `0`（关） | 用 `gh` 新开 PR。栈里把 PR 的 base 改到 trunk、把 PR 标成 ready for review、把退回成普通分支的 draft 关掉，也归它管。 |
| 改 PR 标题 | `externalPrTitleEdit` | `0`（关） | 改 PR 的标题。 |
| 改 PR 描述 | `externalPrDescriptionEdit` | `0`（关） | 改写 PR 的正文。 |
| 加减 PR label | `externalPrLabel` | `0`（关） | 给 PR 加或去掉 label。 |
| 把栈的总览发成 issue | `externalIssuePost` | `0`（关） | 把一个 epic 的[栈](#栈)的总览放在一个 GitHub issue 里。 |

每个开关填 `1` 或 `0`。

## 评论与 CI

两个闭环让 PR 不用你来回传话也能往前走。两个都常开，按内置的规则走；要往 GitHub 上做的事，仍要打开[对外动作](#对外动作)里对应的开关。

### 评论闭环

PR 监视每读一次开着的 PR，Shipherd 就读它的 review thread、review 正文和 PR 评论，把每条新评论分成四类：

- **要改**：要求改代码；
- **提问**：reviewer 在问问题；
- **可忽略**：致谢、表态、位置已过时、你已经回复过、Copilot 的总览；
- **要拿主意**：设计或产品上的取舍、有分歧，或者分不出来的。

先用规则：已经 resolve 的 thread、你自己的评论和其他机器人的评论跳过，带 ```` ```suggestion ```` 的算要改，上面那几种情况算可忽略。规则判断不了的交给模型；模型也给不出结果的算要拿主意。

仓库自己人写的评论，不管是要改、提问还是要拿主意，都自动送进 session；Copilot 的要改和提问也一样。送到的是这个 PR 分支所属的 session，也就是 CI 结论送去的那个 session。评论放进这个 session 的信箱，不会打断它：在干活就在下一次调用工具时读到，停着就直接输入进去。一次最多送 10 条，带文件、行号和原文。看代码能回答的，session 就改，或者在终端里写清答案；该你定的，它会来问你。送进去的话里写明了不要自己去 GitHub 上回复，所以要不要回那个人由你定。ticket 没有开着的 session 时，评论先留着，有了再送；等了 30 分钟还没送出去，**轮到你** 页会有一张卡片。

仓库自己人，指 GitHub 标为仓库所有者、组织成员或协作者的人（`authorAssociation` 是 `OWNER`、`MEMBER` 或 `COLLABORATOR`）。公开仓库的 PR 谁都能留言，要是都自动送，陌生人就能往你的 session 里下指令。所以其他人写的评论（包括以前贡献过代码的人），和 GitHub 没给出身份的，都等你看，并标明来自仓库外的人。只有在那一条上点 **送进 session** 才会送；**轮到你** 页的 **送给 agent** 不会带上它。

除了你自己改过分类的，只有三种评论会在 ticket 概况 tab 的 **未处理的评论** 里等你看，并在 **轮到你** 页有卡片：仓库外的人写的、Copilot 的要拿主意的，和 push 两次都没改到的。

送出去以后不需要 push 的评论，这样算了结：thread 被 resolve 了；提问和要拿主意的，你（PR 作者）在 thread 里回了；或者你点了 **忽略**。一个 thread 只送第一条评论，后面的回复不送。升级前就在等你看的评论不会自动补送，要你自己点送出。

push 之后，Shipherd 在新的 head 上核对送出去的每条评论：行内评论的 thread 在别处 resolve 了、位置过时或没了，或者这次的改动碰到了它那几行（前后 3 行以内），就算已处理；review 正文和 PR 评论有新提交就算已处理。push 两次还没改到的，交回给你。已处理的评论，Shipherd 用英文回复 "Addressed in <提交>."（标明是 Shipherd 的自动回复）并 resolve 这个 thread；人的提问和要拿主意的，如果只是后来有了新提交，不算回答过，不回。这两件事要各自打开[对外动作](#对外动作)里的开关（`externalCommentReply`、`externalCommentResolve`），每次尝试都有记录。

在 **未处理的评论** 里，可以把评论送进 session、改分类、忽略，或者再回复一次。

### CI 分类

CI 失败的结论先分类再告诉 session。失败的检查按 workflow run 分组；不是 GitHub Actions run 的检查照旧送。先用规则：

- **环境问题**：run 没分到 runner，或者在准备 job 时就失败了；日志匹配内置的环境类关键字（网络超时、DNS 错误、包仓库或限流错误、runner 被关、磁盘满）；或者失败的那一步在安装、checkout、下载，日志看着像网络问题；
- **代码问题**：日志匹配内置的代码类关键字（类型错误、断言、测试失败、lint 或编译错误）。同时命中两类时按代码问题算；
- **flaky**：失败的检查或测试在 Shipherd 自己记的 flaky 名单上。

规则判断不了的交给模型。

代码问题照旧送进 session。环境问题和 flaky 用 `gh run rerun <run> --failed` 重跑，最多两次，不告诉 session；这要打开[对外动作](#对外动作)里的 `externalCiRerun`，关着时照常送，并注明自动重跑没开。重跑通过了，session 收到平常的"CI 全部通过"。重跑后又是同样的失败，按代码问题送；超过次数还在失败，送的时候标上"可能是 flaky"。重跑 6 小时还没有结果的也照常送。

一个检查名或测试名在 30 天里重跑后通过了 3 次，就自动列入 flaky 名单。

## 打断

### 权限档案

权限档案在 **设置 → 基本** 里。Shipherd 在本机读最近 30 天的 Claude Code transcript（不会传出本机），按仓库数出成功跑过的命令和 MCP 工具。跑过至少 3 次、出现在至少 2 个 session 里的，作为候选。你确认的规则写进这个仓库里每个 Shipherd session 的 `--settings` 文件，和 Shipherd 自己的工具放在一起，session 就不再停下来问。你自己的 Claude Code 设置不会改动。

只有只读的命令才算数。检查是固定的，每个 session 启动前都会再跑一遍：

- 可以：`gh pr view` 这类只读子命令、不带 `--output` 的 `git log`、不带 method 和字段的 `gh api`。
- 永远不行：
  - 会写、删、推送或运行别的程序的；
  - 用 `&&`、`|`、`;` 连起来的；
  - 带重定向、`$`、反引号或通配符的；
  - 跑仓库自己脚本的。

在一个仓库里被你拒绝过一次的命令，不会再在这个仓库里出现。**解释** 会请模型给每个候选写一行说明。它不能加规则；它标为有风险的候选默认不勾；MCP 工具只能按名字判断，也默认不勾。首次运行的向导里不再有这一步，只在这里。规则随时可以删。导入的规则要等你确认。

确认过的规则一直会写进 session；没有确认过的规则时，什么都不变。

### 替你做的选择

session 自己在几个选项里选了一个、并用 `report(kind: "choice")` 记下来时，这个选择列在 **轮到你** 页的 **替你做的选择** 里，新的在前，直到你标为看过。

## 栈

栈是同一个仓库里一串互相依赖的 Shipherd 分支：栈底基于 trunk，往上每一层基于下面那层。只有栈底开 PR 给人 review；上面的层在轮到它当栈底之前都只是分支，所以 reviewer 一次只看一个小 PR。

栈由 epic 总控建。epic 总控调用 `create_ticket` 时带上 `stack_on`，新 ticket 的分支就从另一个 ticket 的分支开出来，并接到那个 ticket 所在栈的顶上（它不在栈里就新建一个）；也可以用 `stack_define` 把已有的分支定成栈。`list_stacks` 看栈，`stack_rebase` 马上 rebase 一次，`stack_layer_mode` 在上面某层要跑 CI 时把它开成 draft PR，或者把 draft 关掉。epic 总控看得到有一层是它的 ticket 的栈，但只能改属于它这个 epic、或者没合并的层都是它的 ticket 的栈。全局总控也有这几个工具，但只接受它自己开着的终端发来的改动。

栈底的 PR 合并或者 trunk 更新时，Shipherd 把整栈 rebase 到新的基础上：git 2.38 以上用 `git rebase --update-refs`，旧的 git 一层一层来。rebase 在 `~/.shipherd/stack-work` 下单独的 worktree 里做，不碰开着的 session。只有分支没在别处签出着未提交的改动（或者会被新顶端覆盖的未跟踪文件）、它的 session 不在忙、远端也没人推过时，Shipherd 才挪动它，否则稍后再试。挪动之前先把旧的位置存到 `refs/shipherd/stack-backup/…`，「从备份恢复」可以放回去。有冲突时 Shipherd 停下、原样复原，把冲突文件和要执行的 `git rebase --onto` 命令放进那一层 ticket 的 session 的信箱（同一层新的冲突换掉还没送的旧冲突）；只有「强推」开着时才让 session 把结果推上去。下一次 rebase 接着 session 解好的结果做。冲突 30 分钟没交出去、或者 rebase 卡住或回滚了一天，「轮到你」页会提醒。

栈底合并后，下一层成了新的栈底：Shipherd 把它的 base 改成 trunk，`autoOpenBottomPr` 开着时把它开成 ready 的 PR。draft 层打上 `draftLabel` 的 label，标题注明不用 review。

**轮到你** 页的「更多」里有管理中的栈：从上到下列出每一层的状态、PR、落后 trunk 几个提交、有没有改写过还没推，还有最近一次 rebase 的结果，以及马上 rebase、从备份恢复、开或关 draft、不再管这个栈（分支和 PR 不动，自动检测也不会再把它建回来）这几个按钮。

开关有两个。**自动 rebase 栈**（`autoRebase`，在 **设置 → 工作流程 → 改本地分支**）是总开关，默认关；关着时 Shipherd 只看不动。**把栈的总览发成 issue**（在 **在 GitHub 上动手** 里）把一个 epic 的栈的总览放在一个 GitHub issue 里。rebase 后推上去（用 `--force-with-lease`）要 `externalForcePush`，第一次推一层要 `externalBranchPush`，开 PR 和 draft 要 `externalPrOpen`，往 PR 标题里写栈的位置、往描述里写依赖行要 `externalPrTitleEdit` 和 `externalPrDescriptionEdit`，draft 的 label 要 `externalPrLabel`，都在[对外动作](#对外动作)里。这些关着时 Shipherd 只改本地分支，并标出没推的层。

其余行为是固定的。Shipherd 按合并结果判断栈底 PR 是怎么合的，trunk 更新时和每天各 rebase 一次，某层的 review 评论处理完后把 `fixup!` 提交合进去，把新栈底开成 ready 的 PR，冲突交给那一层的 session。draft 层打 `stacked` 这个 label；一层当 draft 超过 14 天，「Shipherd 的其他提醒」里建议关掉；栈底落后 trunk 20 个提交或 3 天时提醒。

## 多家公司或多个配置

用不同的 `SHIPHERD_HOME` 启动 Shipherd。如果每家公司有自己的 Claude Code 登录，再设一个不同的 `CLAUDE_CONFIG_DIR`。每个 `SHIPHERD_HOME` 都是一个独立的 Shipherd，有自己的数据库、记忆、hook 程序、日志和设置，以及自己的 Electron 配置文件夹（`$SHIPHERD_HOME/electron`）。Shipherd 会把这两个变量传给它启动的 `claude` session，让它们的 hook 报告到正确的收件箱。

用 `BUTLER_HOME`（改名为 Shipherd 之前的变量名）启动的配置照常能用：没设 `SHIPHERD_HOME` 时 Shipherd 读 `BUTLER_HOME`，原样使用那个文件夹，不会搬动。请改用 `SHIPHERD_HOME`，旧名字会在以后的大版本里去掉。

共用同一个 Claude Code 配置文件夹的两个 Shipherd 配置会互相覆盖对方的 hook。给每个配置一个单独的 `CLAUDE_CONFIG_DIR`。
