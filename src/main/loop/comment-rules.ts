import { compilePattern } from "../../shared/loop-policy";
import type { CommentCategory, CommentKind, CommentWho } from "../../shared/loop";
import { reviewerKind, type PrComment, type PrReview } from "../tickets/gh";
import type { CommentAuthor, ReviewThread } from "../tickets/gh-loop";

/**
 * 评论闭环的候选评论和确定性预筛（工作流 I，设计补充第 2.2、2.3 节）。纯函数。
 * 行内评论按 thread 算一条（第一条是评论，后面的是讨论）；有正文的 review 和 PR 级评论各算一条，没有文件和行号。
 */

export interface FollowUp { author: string; who: CommentWho; body: string }

export interface Candidate {
  key: string;
  kind: CommentKind;
  threadId: string | null;
  databaseId: number | null;
  author: string;
  who: CommentWho;
  /** 人写的，作者又不是仓库的 OWNER / MEMBER / COLLABORATOR（或者查不到）：不自动送进 session（BTL-324）。 */
  outsider: boolean;
  path: string | null;
  line: number | null;
  body: string;
  url: string | null;
  commentedAt: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  /** thread 里后面的讨论（行内评论才有）。 */
  followUps: FollowUp[];
}

export interface PrForComments {
  author: string;
  reviews: PrReview[];
  comments: PrComment[];
  /** review 和 PR 级评论的 id → 作者类型和 association（gh pr view 不给类型）；没有的按名字认机器人，人算仓库外的。 */
  authors?: ReadonlyMap<string, CommentAuthor>;
}

const time = (s: string): number | null => {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

/**
 * 作者种类：GraphQL 说是 Bot 的、又不是 Copilot 的按 bot。Copilot 要 GraphQL 也说是 Bot 才算：名字里带 copilot 的账号谁都能注册，
 * 只按名字认的话，陌生人的评论会当成 Copilot 的自动送进 session（BTL-324）。
 */
export function whoOf(login: string, prAuthor: string, authorType = ""): CommentWho {
  const k = reviewerKind(login, prAuthor);
  if (k === "copilot" && authorType !== "Bot") return "human";
  return k === "human" && authorType === "Bot" ? "bot" : k;
}

/** 评论可以自动送进 session 的作者（GitHub 的 authorAssociation）。仓库公开时谁都能在 PR 上留言，别人写的要你看过再送。 */
const TRUSTED_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];
const isOutsider = (who: CommentWho, association: string): boolean => who === "human" && !TRUSTED_ASSOCIATIONS.includes(association);

export function candidates(pr: PrForComments, threads: readonly ReviewThread[]): Candidate[] {
  const out: Candidate[] = [];
  const by = (login: string, type: string, association: string): Pick<Candidate, "author" | "who" | "outsider"> => {
    const who = whoOf(login, pr.author, type);
    return { author: login, who, outsider: isOutsider(who, association) };
  };
  const byId = (id: string, login: string): Pick<Candidate, "author" | "who" | "outsider"> => {
    const a = pr.authors?.get(id);
    return by(login, a?.type ?? "", a?.association ?? "");
  };
  for (const t of threads) {
    const [root, ...rest] = t.comments;
    if (!root) continue;
    out.push({
      key: String(root.databaseId), kind: "inline", threadId: t.id, databaseId: root.databaseId, ...by(root.author, root.authorType, root.association),
      path: root.path ?? t.path, line: t.line ?? root.line, body: root.body, url: root.url || null, commentedAt: time(root.createdAt),
      isResolved: t.isResolved, isOutdated: t.isOutdated,
      followUps: rest.map((c) => ({ author: c.author, who: whoOf(c.author, pr.author, c.authorType), body: c.body })),
    });
  }
  for (const r of pr.reviews) {
    if (r.state === "PENDING" || r.state === "DISMISSED" || r.body.trim() === "") continue;
    out.push({
      key: `review:${r.id}`, kind: "review", threadId: null, databaseId: null, ...byId(r.id, r.author), path: null, line: null, body: r.body,
      url: null, commentedAt: r.submittedAt || null, isResolved: false, isOutdated: false, followUps: [],
    });
  }
  for (const c of pr.comments) {
    if (c.path !== null) continue;
    out.push({
      key: `issue:${c.id}`, kind: "issue", threadId: null, databaseId: null, ...byId(c.id, c.author), path: null, line: null, body: c.body,
      url: c.url, commentedAt: c.createdAt || null, isResolved: false, isOutdated: false, followUps: [],
    });
  }
  return out;
}

export type RuleOutcome = { skip: true; reason: "resolved" | "own" | "bot" } | { skip: false; category: CommentCategory; reason: string } | null;

/** 只是表示认可、感谢的短评论。 */
const ACK = /^(lgtm|looks good( to me)?|thanks?( you)?|thx|ty|nice|great|ok(ay)?|done|\+1|ship it|approved?|好的|谢谢|没问题|可以)[.!。！~\s]*$/i;
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f|\s)*$/u;
const SHORTCODES = /^(:[a-z0-9_+-]+:\s*)+$/i;
const SUGGESTION = /```suggestion\b/;
/** Copilot review 正文开头那段总述。 */
const COPILOT_OVERVIEW = /pull request overview|reviewed \d+ out of \d+ changed files|copilot reviewed/i;

export function isAck(body: string): boolean {
  const t = body.trim();
  return t === "" || EMOJI_ONLY.test(t) || SHORTCODES.test(t) || ACK.test(t);
}

/** thread 里最后说话的是 PR 作者：已经在 GitHub 上答过了。 */
export const answeredByAuthor = (c: Candidate): boolean => c.followUps[c.followUps.length - 1]?.who === "author";

/** 确定性预筛。null = 规则判断不了，交给模型。 */
export function classifyCommentByRule(c: Candidate, ignorePatterns: readonly string[]): RuleOutcome {
  if (c.isResolved) return { skip: true, reason: "resolved" };
  if (c.who === "author") return { skip: true, reason: "own" };
  if (c.who === "bot") return { skip: true, reason: "bot" };
  if (c.kind === "inline" && (c.isOutdated || c.line === null)) return { skip: false, category: "ignore", reason: "outdated" };
  if (answeredByAuthor(c)) return { skip: false, category: "ignore", reason: "answered" };
  if (isAck(c.body)) return { skip: false, category: "ignore", reason: "ack" };
  if (c.kind === "review" && c.who === "copilot" && COPILOT_OVERVIEW.test(c.body)) return { skip: false, category: "ignore", reason: "overview" };
  for (const p of ignorePatterns) if (compilePattern(p)?.(c.body)) return { skip: false, category: "ignore", reason: "pattern" };
  if (SUGGESTION.test(c.body)) return { skip: false, category: "fix", reason: "suggestion" };
  return null;
}
