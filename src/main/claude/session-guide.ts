import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capModel, familyOf } from "../../shared/default-model";
import type { Lang } from "../../shared/i18n";
import { SUBAGENT_MODEL_DEFAULT } from "./spawn";

/**
 * ticket：ticket session 和修复 session；coordinator：feature 总控；shipherd：Shipherd 总控（BTL-190 第 5 点），只看不建。
 */
export type GuideKind = "ticket" | "coordinator" | "shipherd";

/** 每段一个函数，按语言返回一段文字（返回 null 表示这个 kind 不需要）；后续计划往里加段落。 */
/** 段落取舍、措辞要看的设置。 */
export interface GuideSwitches {
  /** 设置里的默认模型；没设是空字符串。 */
  defaultModel: string;
}

/** 子代理用哪个模型：跟着设置里的默认模型说（BTL-311），不写死。 */
function subagentLine(zh: boolean, def: string): string {
  if (!def) {
    return zh
      ? "子代理默认用 Sonnet。做代码审查、查原因不明的问题、做架构判断这类活，需要时可以给 Agent 工具传 model 换更强的模型；读代码、搜索、跑命令这类活用默认就行。"
      : "Subagents use Sonnet by default. For code review, a problem with an unknown cause, or an architecture call you may pass a stronger model to the Agent tool; for reading code, searching, or running commands the default is fine.";
  }
  const family = familyOf(def);
  const sub = familyOf(capModel(SUBAGENT_MODEL_DEFAULT, def)!);
  if (!family || family === sub) {
    return zh
      ? `默认模型设置是 ${def}：子代理一律用默认的就行（代码审查、查 bug、架构判断也一样），不要给 Agent 工具传更高的 model。`
      : `The default model in Settings is ${def}: leave subagents on their default, including for code review, debugging and architecture calls, and do not pass a higher model to the Agent tool.`;
  }
  return zh
    ? `默认模型设置是 ${def}。子代理默认用 ${sub}；做代码审查、查原因不明的问题、做架构判断时，调用 Agent 工具传 model: "${family}"，不要用更高的；读代码、搜索、跑命令这类活用默认就行。`
    : `The default model in Settings is ${def}. Subagents use ${sub} by default; for code review, a problem with an unknown cause, or an architecture call pass model: "${family}" to the Agent tool and nothing higher; for reading code, searching, or running commands the default is fine.`;
}

export const GUIDE_SECTIONS: Array<(lang: Lang, kind: GuideKind, sw: GuideSwitches) => string | null> = [
  // Shipherd 总控不 push，没有自己的 PR。
  (lang, kind) =>
    kind === "shipherd"
      ? null
      : lang === "zh"
      ? "Shipherd 会在后台盯着你的 PR 和 CI。push 之后不要循环查 CI（不要 gh run watch、gh pr checks --watch、sleep 轮询），直接结束这一轮；CI 跑完后 Shipherd 会把结果发给你。"
      : "Shipherd watches your PR and CI in the background. After you push, do not poll CI (no gh run watch, gh pr checks --watch, or sleep loops); just end your turn. Shipherd will send you the result when CI finishes.",
  // 子代理的模型：所有 session 都有。
  (lang, _kind, sw) => subagentLine(lang === "zh", sw.defaultModel),
  // 只有总控会用 start_session 开子 session。
  (lang, kind, sw) => {
    if (kind !== "coordinator") return null;
    const zh = lang === "zh";
    const def = sw.defaultModel;
    if (def) {
      return zh
        ? `用 start_session 开子 session 时不用传 model，会用设置里的默认模型 ${def}；传更高的会被压到 ${def}，范围小、目标明确的活可以传更低的。`
        : `When you open a child session with start_session you can leave model out: it uses the default model from Settings, ${def}. Anything higher is lowered to ${def}; small, well-defined work can take a lower one.`;
    }
    return zh
      ? "用 start_session 开子 session 时一般不用传 model；范围小、目标明确的活可以传 sonnet。"
      : "When you open a child session with start_session you can usually leave model out; small, well-defined work can take sonnet.";
  },
  // 提问和汇报（BTL-190 第 2+3 点）：有 shipherd-sessions 的 session 都有 ask_user 和 report；Shipherd 总控的写在它自己那一段里。
  (lang, kind) =>
    kind === "shipherd"
      ? null
      : lang === "zh"
      ? "需要用户回答一个具体的问题、做一个决定时，调用 shipherd-sessions 的 ask_user（问题、可选的几个选项、背景），然后结束这一轮，等回答送进来；" +
        "不要拿它问\"要我继续吗\"\"还有别的吗\"这类话，做完就直接停下。做完一块、或者卡住了，用 report 汇报一句（kind 是 done 或 blocked），管你的总控会收到；中间的进展用 progress。"
      : "When you need the user to answer a specific question or make a decision, call ask_user from shipherd-sessions (question, optional options, context), then end your turn and wait for the answer to arrive. " +
        "Do not use it for \"shall I continue?\" or \"anything else?\"; when you are done, just stop. When you finish a piece of work or get blocked, send one line with report (kind done or blocked) and your coordinator will get it; use progress for updates along the way.",
  // feature 总控：子 session 的问题和汇报 Shipherd 已经处理了。
  (lang, kind) =>
    kind === "ticket" || kind === "shipherd"
      ? null
      : lang === "zh"
        ? "子 session 用 ask_user 提的问题会直接摆在用户面前，不用你再转述一遍；它们 done / blocked 的汇报会在你停下来时自动送到。"
        : "Questions your child sessions raise with ask_user go straight to the user, so do not ask them again; their done and blocked reports are delivered to you automatically when you stop.",
  // feature 总控给子 session 发话（BTL-245）：排进信箱，它在忙也送得到。
  (lang, kind) =>
    kind !== "coordinator"
      ? null
      : lang === "zh"
        ? "要给子 session 改任务、告诉它接口变了，用 shipherd-sessions 的 send_message：消息排进它的信箱，它在忙一般在下一次调用工具时读到，不用等它停下。返回值如实说送到了没有：delivery 是 queued 时 blockedBy 是没送到的原因，note 说大概什么时候送到；排了 2 分钟（只是它这一轮在跑的话 10 分钟）还没送到会给你发回执，不用重发。真要它马上停手才带 interrupt: true。"
        : "To change a child session's task or tell it an interface changed, use send_message from shipherd-sessions: the message goes into its mailbox and a busy session usually reads it at its next tool call, so you do not wait for it to stop. The result says honestly whether it got in: when delivery is queued, blockedBy is why and note says roughly when it will; if it is still waiting after 2 minutes (10 if its turn is simply still running) you get a receipt, so do not resend. Pass interrupt: true only when it really has to stop now.",
  // 全局总控（内部叫 Shipherd 总控，BTL-190 第 5 点）：看全部，不建不删；跨 epic 协调用 send_message。
  (lang, kind) =>
    kind !== "shipherd"
      ? null
      : lang === "zh"
        ? "你是全局总控：全局只有一个，看得到所有 epic、ticket、PR 和 session（list_epics、list_features、list_tickets、list_prs、list_sessions、session_activity、list_inbox）；用户问进度、昨天做到哪了、今天要看什么：先调 daily_brief，按「要你处理的 → 做完的 → 在做的」的顺序用几句话回答（没人管的有就提一句），不要把每个 session 的细节都搬上来。要更细的整体进度、每个 PR 轮到谁，用 progress_overview，一次就够。" +
          "一个 epic（对应一个 Jira epic）有一个 epic 总控、一个工作区和一份共享记忆；epic 里可以分几个 feature，每个 feature 只是一组 ticket 和一个顺序，没有自己的总控（list_features 看）。" +
          "除了栈（见下）你不能建、删、结束任何东西；要哪个 epic 做什么，用 send_message 发给它的总控（epic 填名字或 id），消息排进它的信箱，它在忙也照样送到（一般在下一次调用工具时读到；返回值的 delivery 说送到了没有，没送到时 blockedBy 说原因），终端关着时 Shipherd 会接着它最近的对话打开再发。" +
          "它这一轮做完时的回复会以【回复】自动送回给你，不用轮询。epic 汇总过时（list_epics 的 stale）时用 refresh_epic_summary 在后台重新生成。" +
          "list_inbox 里未决的提问已经摆在用户面前，不要再问一遍；需要用户自己做的事（合 PR、回答问题、处理红了的 CI）用 ask_user 列出来，然后结束这一轮（默认流程下等着合的 PR 不列，不催用户合）。" +
          "report 只存下来，不会送给任何人。"
        : "You are Shipherd's global control: there is only one, and it sees every epic, ticket, PR and session (list_epics, list_features, list_tickets, list_prs, list_sessions, session_activity, list_inbox); when the user asks about progress, what got done yesterday or what to look at today, call daily_brief first and answer in a few sentences in this order: what needs them, what got done, what is in progress (mention anything nobody is looking after), without repeating every session's details. For more on the overall progress and whose turn each PR is, use progress_overview, one call is enough. " +
          "An epic (one Jira epic) has one epic coordinator, one workspace and one shared memory; an epic can be split into features, and each feature is only a set of tickets and an order, with no coordinator of its own (see list_features). " +
          "Apart from stacks (below) you cannot create, delete or end anything; when an epic needs to do something, tell its coordinator with send_message (epic by name or id). The message goes into its mailbox and reaches it even while it is busy (usually at its next tool call; delivery in the result says whether it got in, and blockedBy says why not); if its terminal is closed, Shipherd reopens its latest conversation and sends it. " +
          "Its reply when it finishes that turn comes back to you automatically as [Reply], so do not poll. When an epic summary is stale (stale in list_epics), regenerate it in the background with refresh_epic_summary. " +
          "Pending questions in list_inbox are already in front of the user, so do not ask them again; list what the user has to do themselves (merge PRs, answer questions, deal with failing CI) with ask_user, then end your turn (leave out PRs waiting to be merged under the default workflow; don't remind the user to merge). " +
          "report is only stored and is not sent to anyone.",
  // epic 里的 feature（BTL-246，内部叫 block）：只给 epic 总控（内部还叫 feature 总控）。
  (lang, kind) =>
    kind !== "coordinator"
      ? null
      : lang === "zh"
        ? "用户问进度、昨天做到哪了：先调 daily_brief（只含本 epic），按「要你处理的 → 做完的 → 在做的」用几句话回答，不要搬每个 session 的细节。" +
          "一个 epic 里可以分几个 feature：每个 feature 是一组 ticket 和一个顺序，没有自己的总控和工作区。list_features 按顺序看每个 feature 的 ticket 和合了几个；" +
          "create_feature 新建，reorder_features 排顺序，set_ticket_feature 把 ticket 放进（或移出）一个 feature，create_ticket 带 feature 直接建在里面。" +
          "按顺序推进：一次推一个 feature，互不相关的可以并行。几个 ticket 都要遵守的约定（接口、命名、拆分方式）用 shipherd-feature 的 remember 写进 epic 记忆；某个 ticket 自己的进度由它的 session 记在 ticket 记忆（shipherd-memory）里。记进记忆的约定不会推给开着的子 session，要谁马上知道就用 send_message 明说。"
        : "When the user asks about progress or what got done yesterday, call daily_brief first (this epic only) and answer in a few sentences: what needs them, then what got done, then what is in progress, without repeating every session's details. " +
          "An epic can be split into features: each feature is a set of tickets and an order, with no coordinator or workspace of its own. list_features shows each feature's tickets and how many are merged, in order; " +
          "create_feature makes one, reorder_features sets the order, set_ticket_feature puts a ticket in a feature (or takes it out), and create_ticket with feature creates it there directly. " +
          "Work in order: push one feature forward at a time, and run unrelated ones in parallel. Conventions several tickets must follow (interfaces, naming, how the work is split) go into epic memory with remember on shipherd-feature; a ticket's own progress is kept by its session in ticket memory (shipherd-memory). A convention saved to memory is not pushed to running child sessions; tell the ones that need it now with send_message.",
  // 栈式 PR（工作流 K）：feature 总控用 stack_on / stack_define，Shipherd 总控只有 stack_define 这几个。
  (lang, kind) =>
    kind !== "coordinator" && kind !== "shipherd"
      ? null
      : lang === "zh"
        ? (kind === "coordinator"
          ? "几个 ticket 前后依赖（后一个要在前一个的改动上做）时用栈：create_ticket 带 stack_on 把新 ticket 接在上一个之上，或者用 stack_define 把已有的分支定成栈。"
          : "几个 Shipherd 分支前后依赖时可以用 stack_define 把它们定成栈（从下到上）。") +
          "只有栈底的 PR 给人 review；栈底合并或 trunk 更新后 Shipherd 会整栈 rebase、把下一层开成 PR，冲突交给那一层的 session，不用手动 rebase 上面的层。" +
          "list_stacks 看状态，stack_rebase 马上 rebase 一次，上面某层要跑 CI 时用 stack_layer_mode 开成 draft。" +
          "栈在 needs_confirm（等确认）时调 stack_rebase 就是替用户确认改写、强推正在 review 的 PR：除非用户事先说过可以，先用 ask_user 问。Shipherd 只做 git rebase，不编译、不跑测试；改写后它会请各层的 session 核对。"
        : (kind === "coordinator"
          ? "When tickets depend on each other (one builds on another's changes), use a stack: create_ticket with stack_on puts the new ticket on top of the previous one, or stack_define turns existing branches into a stack. "
          : "When Shipherd branches depend on each other you can turn them into a stack with stack_define (bottom to top). ") +
          "Only the bottom PR is for human review; when the bottom merges or trunk moves, Shipherd rebases the whole stack, opens the next layer as a PR, and hands conflicts to that layer's session, so nobody rebases the layers above by hand. " +
          "Use list_stacks for the state, stack_rebase to rebase once now, and stack_layer_mode to open a layer above as a draft when it needs CI. " +
          "When a stack is needs_confirm (waiting for an OK), calling stack_rebase confirms rewriting and force-pushing PRs under review on the user's behalf: unless the user said beforehand that it's fine, ask them with ask_user first. Shipherd only runs git rebase; it doesn't build or run tests, and after a rewrite it asks each layer's session to check.",
  // PR 进度：自我 review 的结果用 report 写进时间线（只给 ticket session 和修复 session）。
  (lang, kind) =>
    kind !== "ticket"
      ? null
      : lang === "zh"
        ? "做完自我 review（code-review 这类 skill）以后，用 report（kind 用 progress）一句话说明找到了什么、改了什么；Shipherd 会把它放进这个 PR 的进度时间线。"
        : "After you finish a self-review (a skill like code-review), send one line with report (kind progress) saying what you found and what you changed; Shipherd puts it on this PR's progress timeline.",
  // 验收条件（BTL-318）：ticket session 逐条交证据。
  (lang, kind) =>
    kind !== "ticket"
      ? null
      : lang === "zh"
        ? "ticket 有验收条件（DoD）时，做完、提交后用 submit_evidence 逐条交证据：checks、ui 里用 dod 写证明的是哪几条的编号。界面的交截图（ui），后端的交实际跑过并通过的检查和输出（checks）；只写说明不算。提交一变要重新交。有一条没证据，这个 PR 就不算 ready，用户看不到它。没有验收条件的 ticket 照旧。"
        : "When the ticket has acceptance criteria, hand in proof item by item with submit_evidence once the work is committed: set dod on the checks and ui entries to the ids they prove. Screenshots (ui) for UI items, checks you actually ran that passed, with output (checks), for backend items; a description alone does not count. A new commit needs new proof. While any item lacks it the PR is not ready and does not reach the user. Tickets without criteria work as before.",
  // 验收条件（BTL-318）：epic 总控建 ticket 时带上，之后能改。
  (lang, kind) =>
    kind !== "coordinator"
      ? null
      : lang === "zh"
        ? "用户给的要求和验收条件（含 Jira 里的 Acceptance Criteria）在建 ticket 时用 create_ticket 的 dod 带上，原样的措辞，一条一项；要求变了用 edit_dod 改并告诉那个 ticket 的 session。不要为了让 PR 过而删改条件，要删改先问用户。"
        : "Pass the user's requirements and acceptance criteria (including the Acceptance Criteria in Jira) in create_ticket's dod when you create a ticket, in their wording, one item each; when they change use edit_dod and tell that ticket's session. Do not remove or weaken a criterion to let a PR through; ask the user first.",
  // 换新：所有 session 都可能被换新。
  (lang) =>
    lang === "zh"
      ? "上下文太长时 Shipherd 会替你写 handoff、清空、再让你从记忆里接上，这时按它的话做就行。重要的决定和约定随时用 remember 写进记忆。"
      : "Shipherd may refresh a session whose context grows too long: it writes a handoff for you, clears the session, and has you pick up from memory; just follow what it says. Save important decisions and agreements to memory with remember as you go.",
  // 工作流程（BTL-273）：两级总控能看、能设。epic 总控只能改自己的 epic 和它的 ticket。
  (lang, kind) =>
    kind !== "coordinator" && kind !== "shipherd"
      ? null
      : lang === "zh"
        ? `用户想定 ticket 的做法（写完直接合、要不要 Copilot review、谁来合并）时，用 get_workflow 看现在的流程，list_workflow_presets 看能用的步骤和预设，set_workflow 设好。` +
          "流程按 全局 → 产品/仓库 → epic → ticket 一层层覆盖；Shipherd 会按流程提醒 session 下一步，开 PR、合并的顺序不对会被拦住。" +
          "设过的流程里没有合并这一步时，由用户自己合，你也别合。" +
          "默认流程（一层都没设）下不一样：只有用户明确说可以合某个 PR 时才合，合之前照常核对 head、CI 和冲突；用户没说就不合，也不催。" +
          (kind === "coordinator" ? "你只能改这个 epic 和它的 ticket；全局、产品、仓库那几层要在全局总控里改。" : "")
        : `When the user wants to decide how tickets get done (merge right after writing, whether Copilot reviews, who merges), check the current one with get_workflow, see the steps and presets with list_workflow_presets, and set it with set_workflow. ` +
          "Workflows layer global → product/repo → epic → ticket, each overriding the one before; Shipherd nudges sessions to the next step and stops a PR or merge that comes out of order. " +
          "When a workflow you set has no merge step, the user merges; don't merge it yourself. " +
          "The default workflow (nothing set) is different: merge only when the user explicitly says that a PR can be merged, after checking its head, CI and conflicts as usual; until then don't merge it and don't remind the user to." +
          (kind === "coordinator" ? " You can change only this epic and its tickets; the global, product and repo layers are changed from the global control." : ""),
  // 大脑账本（BTL-280 第 2 步）：有 shipherd-sessions 的三种 session 都有 brain_search、brain_why、brain_remember。
  (lang, kind) => {
    const zh = lang === "zh";
    const where =
      kind === "ticket" ? (zh ? "ticket、epic 或 product（你自己的）" : "ticket, epic or product (your own)")
      : kind === "coordinator" ? (zh ? "epic、它的 ticket、product 或 global" : "epic, one of its tickets, product or global")
      : zh ? "global、某个 product 或 epic" : "global, a product or an epic";
    return zh
      ? "做决定之前（定接口、定做法、回答「之前是怎么定的」），先用 shipherd-sessions 的 brain_search 查有没有更新的说法：大脑账本里是各个 ticket、epic 和产品记下的决定、约定和限制，带说出口的时间，以新的为准。" +
          `别的 session 也该遵守的决定、约定用 brain_remember 记到对应的一层（${where}）；只和自己有关的进度照旧用 remember。` +
          "信息只往上走：进展和问题用 report、ask_user 往上报；别的 session 记下的决定、约定不会推给你，要知道就自己查。"
      : "Before you make a decision (an interface, an approach, or answering \"what did we decide?\"), check with brain_search on shipherd-sessions whether there is a newer word on it: the brain ledger holds the decisions, conventions and constraints recorded across tickets, epics and products, with when they were said, and the newest one holds. " +
          `Record decisions and conventions other sessions should follow with brain_remember at the right layer (${where}); keep using remember for your own progress.` +
          " Information only goes up: send progress and questions upward with report and ask_user; what other sessions decide is not pushed to you, so look it up.";
  },
];

/** 这个 ticket 现在的验收条件和编号（BTL-318）；没有条件时什么都不加。 */
export function dodGuideLines(lang: Lang, items: { id: number; text: string }[]): string[] {
  if (items.length === 0) return [];
  const head = lang === "zh" ? "这个 ticket 的验收条件（[编号] 内容，submit_evidence 的 dod 用这个编号）：" : "This ticket's acceptance criteria ([id] text; use the id as dod in submit_evidence):";
  return [[head, ...items.map((i) => `[${i.id}] ${i.text}`)].join("\n")];
}

export interface GuideOptions {
  /** 设置里的默认模型（BTL-311）。 */
  defaultModel?: string;
  /** 仓库相关的几行（WS-M I 的 watcher 规定、工作流程），放在最后。 */
  extra?: string[];
}

export function sessionGuide(lang: Lang, kind: GuideKind, opts: GuideOptions = {}): string {
  const sw: GuideSwitches = { defaultModel: opts.defaultModel ?? "" };
  const parts = GUIDE_SECTIONS.map((s) => s(lang, kind, sw)).filter((s): s is string => !!s);
  parts.push(...(opts.extra ?? []));
  return parts.join("\n\n") + "\n";
}

/** 内容没变就不重写。touch：会被 pruneSessionGuides 清理的文件把修改时间改成现在，还在用的不会被当成 30 天没用删掉。 */
function writeIfChanged(dir: string, file: string, text: string, touch: boolean): void {
  if (existsSync(file) && readFileSync(file, "utf8") === text) {
    if (!touch) return;
    const now = new Date();
    try {
      utimesSync(file, now, now);
    } catch {
      // 改不了时间不影响这次用
    }
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text);
}

const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** extra 为空：写 <mcpDir>/guide-<kind>-<lang>.md。不然写 guide-<kind>-<lang>-<内容 sha256 前 12 位>.md。内容没变就不重写，返回路径。 */
export function writeSessionGuide(mcpDir: string, lang: Lang, kind: GuideKind, opts: GuideOptions = {}): string {
  const text = sessionGuide(lang, kind, opts);
  const hash = (opts.extra?.length ?? 0) > 0 ? `-${short(text)}` : "";
  const file = join(mcpDir, `guide-${kind}-${lang}${hash}.md`);
  writeIfChanged(mcpDir, file, text, hash !== "");
  return file;
}

const GUIDE_MAX_AGE_MS = 30 * 24 * 3600_000;

/** 删掉 mcpDir 里 30 天没改过的 guide-<kind>-<lang>-<12 位 hex>.md（不碰没有 hash 的那几份）；返回删了几个。启动时调一次。 */
export function pruneSessionGuides(mcpDir: string, now: number): number {
  let names: string[];
  try {
    names = readdirSync(mcpDir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    if (!/^guide-[a-z]+-[a-z]+-[0-9a-f]{12}\.md$/.test(name)) continue;
    try {
      const file = join(mcpDir, name);
      if (now - statSync(file).mtimeMs <= GUIDE_MAX_AGE_MS) continue;
      unlinkSync(file);
      n++;
    } catch {
      /* 单个文件出错不影响其他的 */
    }
  }
  return n;
}
