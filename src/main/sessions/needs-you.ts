import { z } from "zod";
import type { ActivityKind } from "../../shared/activity";
import { headlessArgs } from "../claude/headless";
import { execHeadlessJson, type HeadlessExecDeps } from "../handoff/headless-exec";
import { toCliJsonSchema, validate } from "../handoff/schema";
import { currentLang } from "../i18n";
import { INTERRUPT_CATEGORIES, isInterruptCategory, type InterruptCategory } from "../../shared/interrupts";
import { sanitizeJudgeReason } from "../util/judge-text";

/** 给判断看的最后一条回复最多多少个字符（取结尾）。 */
export const NEEDS_YOU_REPLY_CHARS = 1500;
/** 模型没给理由时用的最后一句最多多少个字符。 */
const REASON_FALLBACK_CHARS = 80;
/** 同时最多几个判断。 */
const MAX_JUDGES = 2;

// category（打断原因）和判断同一次调用给出，不多调一次模型；不认识或没给的记成 question。
const AnswerSchema = z.object({ needs_user: z.boolean(), reason: z.string(), category: z.string().optional() });
const NEEDS_YOU_JSON_SCHEMA = toCliJsonSchema(AnswerSchema);

export interface NeedsYouVerdict {
  needsYou: boolean;
  reason: string;
  /** 在等用户什么（ws-h）：权限确认、选择题、缺信息、真问题、卡住。旧的结论没有。 */
  category?: InterruptCategory;
}

/** 模型给的类别归一化：不认识的、没给的都是 question。 */
export const toCategory = (v: unknown): InterruptCategory => (isInterruptCategory(v) ? v : "question");

/** 按字符（不切开代理对）取结尾。 */
function tail(text: string, chars: number): string {
  const all = [...text];
  return all.length <= chars ? text : all.slice(-chars).join("");
}

function prompt(reply: string): string {
  if (currentLang() === "en") {
    return [
      "Below is the last message a coding Claude session showed the user when it stopped.",
      "Decide: is it really waiting for the user to answer a specific question or make a decision (for example, which of several approaches to take, whether to do something risky, or information only the user has), or for the user to go do something specific, before it can continue?",
      'None of these count: reporting progress or results, saying "done", "waiting for CI" or "waiting for another session", ' +
        'and open-ended offers such as "shall I continue?", "anything else?" or "what should I do next?" (that is just waiting for the next instruction).',
      "When unsure, answer false.",
      "Answer as JSON: needs_user (boolean), reason (one sentence in English on what it is waiting for from the user, at most 15 words; leave empty if not needed),",
      `category (one of ${INTERRUPT_CATEGORIES.join(", ")}: permission = asking to be allowed to do something; choice = pick one of the options it listed; ` +
        "missing_info = it lacks a fact, file, access or credential only the user has; question = a real open question that needs the user's judgement; " +
        "stuck = it tried and cannot get past an error or blocker; use question when not needed).",
      "",
      "Message:",
      reply,
    ].join("\n");
  }
  return [
    "下面是一个写代码的 Claude session 停下来时给用户看的最后一条消息。",
    "判断：它是不是真的在等用户回答一个具体的问题、做一个决定（比如几个方案选哪个、要不要做有风险的操作、缺了只有用户知道的信息），或者等用户去做某件具体的事，才能继续？",
    '下面这些都不算：单纯汇报进度或结果、说"做完了"、说"在等 CI"或"在等别的 session"，' +
      '以及"要我继续吗""还有别的吗""下一步做什么"这类泛泛的问法（那只是在等下一条命令）。',
    "拿不准就答 false。",
    "用 JSON 回答：needs_user（布尔），reason（一句话，说它在等用户什么，不超过 30 个字；不需要就留空），",
    `category（${INTERRUPT_CATEGORIES.join("、")} 之一：permission = 请你允许它做某件事；choice = 在它列出的几个选项里选一个；` +
      "missing_info = 缺一个只有用户有的信息、文件、权限或凭据；question = 需要用户拿主意的真问题；stuck = 试过了，被报错或障碍卡住过不去；不需要时填 question）。",
    "",
    "消息：",
    reply,
  ].join("\n");
}

/** 请低档模型（没配置路由时是 Haiku）判断一条回复是不是在等用户。不给任何工具，只看回复的最后 1500 字；失败返回 null。 */
export async function judgeNeedsYou(d: HeadlessExecDeps, reply: string, cwd: string, ticketKey: string | null = null): Promise<NeedsYouVerdict | null> {
  const args = headlessArgs({ schema: NEEDS_YOU_JSON_SCHEMA, allowedTools: [] });
  const r = await execHeadlessJson(d, { task: "needs_you", label: "needs-you judge", args, prompt: prompt(tail(reply, NEEDS_YOU_REPLY_CHARS)), cwd, ticketKey });
  if (!r.ok) return null;
  const v = validate(AnswerSchema, r.value);
  // 理由会显示在「现在」页上：去掉混进来的标签，压成一行，最多 80 字（R34）。
  return v.ok ? { needsYou: v.value.needs_user, reason: sanitizeJudgeReason(v.value.reason), category: toCategory(v.value.category) } : null;
}

/** 回复末尾的包装：空白、Markdown 的强调和代码标记、右括号、右引号。 */
const TRAILING_WRAPPERS_RE = /[\s*_`)）」』"”']+$/;

/** 去掉末尾的包装：“**要拆吗？**”的结尾其实是问号。 */
const unwrapEnd = (text: string): string => text.replace(TRAILING_WRAPPERS_RE, "");

/** 最后一句（连同句末的标点，不带末尾的包装），最多 80 字，取结尾。模型说需要你却没给理由时用它。 */
export function lastSentence(text: string): string {
  const t = unwrapEnd(text);
  // 先把句末的标点放到一边，再找它前面的最后一个句子边界：中文句末标点、换行，或者后面跟空白的英文标点。
  const body = t.slice(0, t.length - (/[。！？.!?]*$/.exec(t)?.[0].length ?? 0));
  let start = 0;
  for (const m of body.matchAll(/[。！？\n]|[.!?](?=\s)/g)) start = m.index + 1;
  // 句首的强调和代码标记也去掉，免得理由里留半截 Markdown。
  return tail(t.slice(start).replace(/^[\s*_`]+/, ""), REASON_FALLBACK_CHARS);
}

/** 判断失败（BTL-190 第 2+3 点）：不算需要你，不再看问号。 */
const NOT_NEEDED: NeedsYouVerdict = { needsYou: false, reason: "" };

export interface NeedsYouHead {
  id: string;
  cwd: string;
  waiting: boolean;
  kind: ActivityKind | null;
  reply: { id: string; text: string } | null;
}

export interface NeedsYouDeps {
  /** sessionId 只用来把用量记到它的 ticket 名下（工作流 L）。 */
  judge: (reply: string, cwd: string, sessionId: string) => Promise<NeedsYouVerdict | null>;
  /** 开着终端的 Shipherd session 的 head：id、cwd、是否停着等输入、活动、最后一条回复。 */
  sessions: () => NeedsYouHead[];
  notify: () => void;
  log?: (msg: string, err?: unknown) => void;
}

interface Entry {
  replyId: string;
  /** null：还在排队或者在判断。 */
  verdict: NeedsYouVerdict | null;
  /** 停在这条回复上之后又忙起来过（用户回答了）：之后哪怕又停在同一条回复上，也不再算需要你。 */
  answered: boolean;
}

interface Job {
  sessionId: string;
  replyId: string;
  text: string;
  cwd: string;
}

/** 停着、活动是 waiting、有最后一条回复：才可能是在等用户。 */
const stoppedReply = (s: NeedsYouHead): { id: string; text: string } | null => (s.waiting && s.kind === "waiting" ? s.reply : null);

/**
 * “需要你”：每个 session 只记最后一条回复的结论，按 message.id 每条只判断一次（失败记成不需要，不再重判）。
 * 它只是 session 没用 ask_user 时的退路（BTL-190 第 2+3 点）：有未决 ask_user 的 session 和总控的去重在「现在」页上做。
 * 全部只存内存。
 */
export class NeedsYouTracker {
  private readonly entries = new Map<string, Entry>();
  /** 等名额的判断，键是 session id：同一个 session 有了新回复就顶掉排着的旧的。 */
  private readonly queue = new Map<string, Job>();
  private running = 0;

  constructor(private readonly d: NeedsYouDeps) {}

  /** 每个活动 tick 之后调：停着、活动是 waiting、回复 id 没判断过的，排队判断（最多 2 个同时）。 */
  update(): void {
    const heads = this.d.sessions();
    const live = new Set(heads.map((s) => s.id));
    for (const id of this.entries.keys()) if (!live.has(id)) this.entries.delete(id);
    for (const id of this.queue.keys()) if (!live.has(id)) this.queue.delete(id);
    for (const s of heads) {
      const reply = stoppedReply(s);
      const e = this.entries.get(s.id);
      if (!reply) {
        // 只有先停在这条回复上、现在又忙起来，才算回答过。没停过的回复不算：transcript 已经写完、“停着”还没跟上时，
        // 最后那条回复看起来也是忙着的，记成回答过就永远判断不到它了。
        if (e && s.reply && e.replyId === s.reply.id) this.markAnswered(s.id, e);
        continue;
      }
      if (e?.replyId === reply.id) continue;
      this.entries.set(s.id, { replyId: reply.id, verdict: null, answered: false });
      this.queue.set(s.id, { sessionId: s.id, replyId: reply.id, text: tail(reply.text, NEEDS_YOU_REPLY_CHARS), cwd: s.cwd });
    }
    this.pump();
  }

  /** 需要你时返回理由，否则 null。session 不再停着（或活动不是 waiting）时立刻返回 null。 */
  reasonOf(sessionId: string): string | null {
    const s = this.d.sessions().find((x) => x.id === sessionId);
    return s ? this.reasonFor(s) : null;
  }

  /**
   * 停在一条回复上、还没有结论（没排上、排着队或者正在判断）。自动换新等它判断完再说（计划 16）：
   * 刚停下来问了用户问题的 session，结论出来之前 reasonOf 是 null，不能当作不需要你。
   */
  undecided(sessionId: string): boolean {
    const s = this.d.sessions().find((x) => x.id === sessionId);
    const reply = s ? stoppedReply(s) : null;
    if (!reply) return false;
    const e = this.entries.get(sessionId);
    return !e || e.replyId !== reply.id || (e.verdict === null && !e.answered);
  }

  /** 所有需要你的 session 和理由：只列一遍 session（「现在」页每次取一整份，不用每行都调 reasonOf）。 */
  reasons(): Map<string, string> {
    const out = new Map<string, string>();
    for (const s of this.d.sessions()) {
      const r = this.reasonFor(s);
      if (r !== null) out.set(s.id, r);
    }
    return out;
  }

  /** 需要你的 session 各自在等什么（ws-h 的等人时间段用，一次取齐）；不需要你的不在里面。 */
  categories(): Map<string, InterruptCategory> {
    const out = new Map<string, InterruptCategory>();
    for (const s of this.d.sessions()) {
      if (this.reasonFor(s) !== null) out.set(s.id, this.entries.get(s.id)?.verdict?.category ?? "question");
    }
    return out;
  }

  private reasonFor(s: NeedsYouHead): string | null {
    const reply = stoppedReply(s);
    const e = this.entries.get(s.id);
    if (!reply || e?.replyId !== reply.id || e.answered || !e.verdict?.needsYou) return null;
    // 模型说需要却没给理由：用最后一句代替，界面上不能是空的。
    return e.verdict.reason.trim() || lastSentence(reply.text);
  }

  /** 回答过的回复不用再判断：还在排队的撤掉。 */
  private markAnswered(sessionId: string, e: Entry): void {
    e.answered = true;
    if (this.queue.get(sessionId)?.replyId === e.replyId) this.queue.delete(sessionId);
  }

  /** 有名额就开始排着的判断；判断要几秒到几十秒，不等它。 */
  private pump(): void {
    for (const [id, job] of this.queue) {
      if (this.running >= MAX_JUDGES) return;
      this.queue.delete(id);
      this.running++;
      void this.judge(job);
    }
  }

  private async judge(job: Job): Promise<void> {
    let verdict: NeedsYouVerdict | null = null;
    try {
      verdict = await this.d.judge(job.text, job.cwd, job.sessionId);
    } catch (e) {
      this.d.log?.(`needs-you judge of session ${job.sessionId} failed`, e);
    } finally {
      this.running--;
    }
    const e = this.entries.get(job.sessionId);
    // 判断期间有了新回复或者终端关了：这个结论已经无关。
    if (e?.replyId === job.replyId) {
      e.verdict = verdict ?? NOT_NEEDED;
      if (e.verdict.needsYou && !e.answered) this.d.notify();
    }
    this.pump();
  }
}

/**
 * 递 CI 结果、合并通知那道 guard 的「需要你」（I1）：真判断出需要你挡；停在一条还没判断完的回复上也挡——Stop 的那一刻新回复的
 * 判断还在排队，这时贴进去，可能正好贴在一个问了用户问题的 session 里。判断说不需要之后，下一次 flush（PrWatcher 每轮的 roundDone、
 * HoldWatcher 的定时检查）再递。
 */
export function deliveryNeedsYou(t: Pick<NeedsYouTracker, "reasonOf" | "undecided">, sessionId: string): boolean {
  return t.reasonOf(sessionId) !== null || t.undecided(sessionId);
}
