import { isAutomationLevel, type AutomationLevel } from "../../shared/automation";
import type { LimitKind } from "../../shared/availability";
import { isBgKind, type BackgroundAction } from "../../shared/background";
import { isModelName, isTaskId, isTier, POLICIES, type LimitPolicy, type LimitRuleKind, type RegistryModel, type RoutingAction, type Tier } from "../../shared/model-routing";
import { CONTEXT_LIMIT, REASON_LIMIT, TASK_LIMIT } from "../../shared/control";
import { CONV_LIST_MAX, CONV_QUERY_MAX, type ConvListOpts } from "../../shared/conversation";
import { normTurnFilter, type TurnFilter } from "../../shared/turn";
import type {
  AddRepoInput, CiItemRef, CreateFeatureInput, CreateTicketInput, InboxScope, MessageScope, OpenShipherdSessionRequest, OpenFeatureSessionRequest, OpenFixSessionRequest, UpdateRepoInput, UpdateTicketInput, WorkMode,
} from "../../shared/types";
import type { PrStagesScope } from "../../shared/pr-stages";
import type { PolicyScope } from "../../shared/policy-scope";
import { parseLoopOverrides, type LoopPolicyOverrides, type LoopScope } from "../../shared/loop-policy";
import { COMMENT_CATEGORIES, type CommentAction, type CommentCategory, type FlakyAction } from "../../shared/loop";
import type { StackLayerMode, StacksFilter } from "../../shared/stacks";
import { INTAKE_RISKS, INTAKE_SIZES, type IntakeAction, type IntakeClassifyEdit } from "../../shared/intake";
import { isAbsolutePath } from "../intake/repo-map";
import { FORK_QUESTION_MAX } from "../../shared/fork";
import { DESCRIPTION_MAX, isFeedbackKind, TITLE_MAX } from "../../shared/feedback";
import type { FeedbackOpenRequest } from "../feedback/feedback-service";
import { EXTERNAL_LINK_MAX } from "../util/external-link";

/**
 * 渲染进程不可信：IPC 参数在主进程里按运行时类型检查，不合规就抛错（toIpcResult 包装成 { ok: false }）。
 * 上限在做任何规范化之前生效，超大的输入不会被逐项处理。
 */

/** ticket 号：1–200 字的字符串（格式由 ticket 正则决定；查不到就是空结果）。 */
export function ticketKeyArg(v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > 200) throw new Error("invalid ticket key");
  return v;
}

/** StateCore 的事实 / 交接 id（UUID）。 */
export function factIdArg(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(v)) throw new Error("invalid memory id");
  return v;
}

/** 开关：只接受真正的布尔值。 */
/** 更新提示里的版本号（BTL-253）：跳过、关闭的那一版。 */
export function versionArg(v: unknown): string {
  if (typeof v !== "string" || !/^[vV]?\d{1,6}\.\d{1,6}\.\d{1,6}([-+][0-9A-Za-z.+-]{1,60})?$/.test(v.trim())) throw new Error("invalid version");
  return v.trim();
}

/** 手机桥的中转地址（BTL-302）：格式由 MobileHost.setRelay 判断；这里只拦类型和过长（界面上 maxLength 一样，不悄悄截断）。 */
export const RELAY_URL_MAX = 500;
export function relayUrlArg(v: unknown): string {
  if (typeof v !== "string" || v.length > RELAY_URL_MAX) throw new Error("invalid relay address");
  return v;
}

export function boolArg(v: unknown): boolean {
  if (typeof v !== "boolean") throw new Error("invalid switch value");
  return v;
}

const optString = (v: unknown, max: number): v is string | undefined => v === undefined || (typeof v === "string" && v.length <= max);

const workModeOpt = (v: unknown): v is WorkMode | undefined => v === undefined || v === "worktree" || v === "branch";

/** 编辑 ticket 的标题。 */
export function updateTicketArg(v: unknown): UpdateTicketInput {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid ticket update");
  const key = ticketKeyArg(o.key);
  if (typeof o.title !== "string" || o.title.length > 500) throw new Error("invalid ticket update");
  return { key, title: o.title };
}

/**
 * 关 ticket（BTL-270）：原因必填、不超过 REASON_LIMIT（界面上同样限长，超了直接报错、不截断）；
 * closePrs、endSessions 是布尔或不给。
 */
export function closeTicketArg(v: unknown): { reason: string; closePrs: boolean; endSessions: boolean; prUrls?: string[] } {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("invalid ticket close");
  if (typeof o.reason !== "string" || o.reason.trim().length === 0 || o.reason.length > REASON_LIMIT) throw new Error("invalid ticket close reason");
  const flag = (x: unknown) => {
    if (x !== undefined && typeof x !== "boolean") throw new Error("invalid ticket close");
    return x === true;
  };
  // 关闭框里勾了的 PR（BTL-270 审查：用户确认过的才关）：不给就是不限；超过 CLOSE_RETRY_MAX 直接报错、不截断。
  if (o.prUrls !== undefined && (!Array.isArray(o.prUrls) || o.prUrls.length > CLOSE_RETRY_MAX)) throw new Error("invalid ticket close");
  const prUrls = Array.isArray(o.prUrls) ? o.prUrls.map(prUrlArg) : undefined;
  return { reason: o.reason, closePrs: flag(o.closePrs), endSessions: flag(o.endSessions), ...(prUrls && { prUrls }) };
}

/** 关闭以后重试剩下的（BTL-270）：上次没关成的 PR 链接、没结束的 session id，各最多 CLOSE_RETRY_MAX 个，超了直接报错、不截断。 */
export const CLOSE_RETRY_MAX = 200;
export function closeRetryArg(v: unknown): { prUrls: string[]; sessionIds: string[] } {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("invalid ticket close retry");
  const list = <T>(x: unknown, each: (y: unknown) => T): T[] => {
    if (x === undefined) return [];
    if (!Array.isArray(x) || x.length > CLOSE_RETRY_MAX) throw new Error("invalid ticket close retry");
    return x.map(each);
  };
  return { prUrls: list(o.prUrls, prUrlArg), sessionIds: list(o.sessionIds, sessionIdArg) };
}

/** ticket 仓库的 id：正整数。 */
export function repoIdArg(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new Error("invalid repo id");
  return v;
}

/** 给 ticket 加仓库：目录必填，工作方式两种之一，分支可省略。 */
export function addRepoArg(v: unknown): AddRepoInput {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid repo");
  const ticketKey = ticketKeyArg(o.ticketKey);
  if (typeof o.repoPath !== "string" || o.repoPath.length === 0 || o.repoPath.length > 4096) throw new Error("invalid repo path");
  if (o.workMode === undefined || !workModeOpt(o.workMode)) throw new Error("invalid work mode");
  if (!optString(o.branch, 250)) throw new Error("invalid branch");
  return { ticketKey, repoPath: o.repoPath, workMode: o.workMode, branch: o.branch };
}

/** 改仓库的工作方式和分支：省略的字段不变。 */
export function updateRepoArg(v: unknown): UpdateRepoInput {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid repo update");
  const repoId = repoIdArg(o.repoId);
  if (!workModeOpt(o.workMode)) throw new Error("invalid work mode");
  if (!optString(o.branch, 250)) throw new Error("invalid branch");
  return { repoId, workMode: o.workMode, branch: o.branch };
}

/** 写进剪贴板的文本：终端的选区最多是整个回放缓冲。 */
export function clipboardTextArg(v: unknown): string {
  if (typeof v !== "string" || v.length > 1024 * 1024) throw new Error("invalid clipboard text");
  return v;
}

/** session id：claude 的 UUID（也接受 Shipherd 测试里的短 id），只允许安全字符。 */
export function sessionIdArg(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(v)) throw new Error("invalid session id");
  return v;
}

/** conv:list 的选项：limit 必须是正整数（大于 CONV_LIST_MAX 的取 CONV_LIST_MAX），before 是正整数或不给，qaOnly 是布尔或不给。 */
export function convListOptsArg(v: unknown): ConvListOpts {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid conversation list options");
  const o = v as { limit?: unknown; before?: unknown; qaOnly?: unknown };
  const posInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
  if (!posInt(o.limit)) throw new Error("invalid conversation page size");
  if (o.before !== undefined && !posInt(o.before)) throw new Error("invalid conversation cursor");
  if (o.qaOnly !== undefined && typeof o.qaOnly !== "boolean") throw new Error("invalid conversation filter");
  return {
    limit: Math.min(o.limit, CONV_LIST_MAX),
    ...(o.before !== undefined && { before: o.before }),
    ...(o.qaOnly !== undefined && { qaOnly: o.qaOnly }),
  };
}

/** 搜索词：必须是字符串，超出 CONV_QUERY_MAX 的部分截掉。 */
export function convQueryArg(v: unknown): string {
  if (typeof v !== "string") throw new Error("invalid search query");
  const cps = [...v];
  return cps.length <= CONV_QUERY_MAX ? v : cps.slice(0, CONV_QUERY_MAX).join("");
}

/** null（所有对话）或 sessionIdArg。 */
export function convRootArg(v: unknown): string | null {
  return v === null ? null : sessionIdArg(v);
}

/** 一组 session id（「清理闲置」「全部删除」）：最多 500 个，每个都按 sessionIdArg 检查。 */
export function sessionIdsArg(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 500) throw new Error("invalid session ids");
  return v.map(sessionIdArg);
}

/** 「待你决定」条目的 id：正整数。 */
export function inboxIdArg(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new Error("invalid inbox item id");
  return v;
}

/**
 * 「总控已代答」提醒上的操作（BTL-269 A2）：correct 改答案（非空，最多 CONTEXT_LIMIT 字，超长直接报错、不截），dismiss 知道了。
 */
export function inboxBehalfArg(v: unknown): { op: "correct"; id: number; text: string } | { op: "dismiss"; id: number } {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid behalf action");
  const o = v as { op?: unknown; id?: unknown; text?: unknown };
  const id = inboxIdArg(o.id);
  if (o.op === "dismiss") return { op: "dismiss", id };
  if (o.op === "correct") return { op: "correct", id, text: inboxAnswerArg(o.text) };
  throw new Error("invalid behalf action");
}

/** 卡片上的回答：非空，最多 CONTEXT_LIMIT 字（送进 session 时还会按 sanitizeTask 清理）。 */
export function inboxAnswerArg(v: unknown): string {
  if (typeof v !== "string" || v.trim().length === 0 || v.length > CONTEXT_LIMIT) throw new Error("invalid answer");
  return v;
}

/** 总控对话区汇报的一页（UI 重做第 5 层）：limit 1–100；before 是上一页最早一条汇报的 id，正整数或不给。 */
export function reportsPageArg(v: unknown): { before?: number; limit: number } {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid reports page");
  const o = v as { limit?: unknown; before?: unknown };
  const posInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
  if (!posInt(o.limit) || o.limit > 100) throw new Error("invalid reports page size");
  if (o.before !== undefined && !posInt(o.before)) throw new Error("invalid reports cursor");
  return { limit: o.limit, ...(o.before !== undefined && { before: o.before }) };
}

/** 分叉讨论的 id：正整数。 */
export function forkIdArg(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new Error("invalid fork id");
  return v;
}

/** 问分叉的问题：trim 后非空，最多 FORK_QUESTION_MAX 字（按字算，和 ForkService 一样）。返回 trim 过的。 */
export function forkQuestionArg(v: unknown): string {
  if (typeof v !== "string" || v.length > FORK_QUESTION_MAX * 2) throw new Error("invalid fork question");
  const q = v.trim();
  if (!q || [...q].length > FORK_QUESTION_MAX) throw new Error("invalid fork question");
  return q;
}

/** 对话 tab 输入框发给开发 session 的话：非空白，最多 TASK_LIMIT 字（送进去时还会按 sanitizeTask 清理），原样返回。 */
export function devMessageArg(v: unknown): string {
  if (typeof v !== "string" || v.trim().length === 0 || v.length > TASK_LIMIT) throw new Error("invalid message");
  return v;
}

/** 收件箱的范围：一个 feature，或者全部。 */
export function inboxScopeArg(v: unknown): InboxScope {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid inbox scope");
  if (o.all === true) return { all: true };
  if (o.featureId !== undefined) return { featureId: featureIdArg(o.featureId) };
  throw new Error("invalid inbox scope");
}

/** 信箱消息列表（BTL-245）的范围：Shipherd 总控的，或者一个 feature 的。 */
export function messageScopeArg(v: unknown): MessageScope {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid message scope");
  if (o.shipherd === true) return { shipherd: true };
  if (o.featureId !== undefined) return { featureId: featureIdArg(o.featureId) };
  throw new Error("invalid message scope");
}

/** PR 进度的范围：一个 ticket 或一个 feature。 */
export function prStagesScopeArg(v: unknown): PrStagesScope {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid PR stages scope");
  if (o.ticketKey !== undefined) return { ticketKey: ticketKeyArg(o.ticketKey) };
  if (o.featureId !== undefined) return { featureId: featureIdArg(o.featureId) };
  throw new Error("invalid PR stages scope");
}

/** 要打开的 PR 链接：最多 2000 字的字符串（能不能开由 openKnownPr 判断）。 */
export function prUrlArg(v: unknown): string {
  if (typeof v !== "string" || v.length > 2000) throw new Error("invalid PR url");
  return v;
}

/** 终端里点的链接（BTL-257）：1–EXTERNAL_LINK_MAX 字的字符串，超长直接拒绝、不截断。scheme 由 openExternalLink 检查。 */
export function linkUrlArg(v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > EXTERNAL_LINK_MAX) throw new Error("invalid link");
  return v;
}

/** 目录：1–4096 字的字符串（存在与否由调用方检查）。 */
export function dirArg(v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > 4096) throw new Error("invalid directory");
  return v;
}

/** feature 的 id：正整数。 */
export function featureIdArg(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new Error("invalid feature id");
  return v;
}

/** 一次最多选这么多个仓库。 */
const REPO_PATHS_LIMIT = 20;

function repoPathsArg(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > REPO_PATHS_LIMIT) throw new Error("invalid repo paths");
  return (v as unknown[]).map(dirArg);
}

/** feature 名：1–100 字。 */
export function featureNameArg(v: unknown): string {
  if (typeof v !== "string" || v.trim().length === 0 || v.length > 100) throw new Error("invalid feature name");
  return v;
}

/** 新建 feature（设计文档 2026-10-26）。 */
export function createFeatureArg(v: unknown): CreateFeatureInput {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid feature");
  if (o.workspaceDir !== undefined) dirArg(o.workspaceDir);
  return { name: featureNameArg(o.name), repoPaths: repoPathsArg(o.repoPaths), workspaceDir: o.workspaceDir as string | undefined };
}

/** epic 的自动化档位（BTL-247）：manual、semi，或 null（跟随全局）。不接受 undefined：少传参数不能变成跟随全局。 */
export function automationLevelArg(v: unknown): AutomationLevel | null {
  if (v === null) return null;
  if (!isAutomationLevel(v)) throw new Error("invalid automation level");
  return v;
}

/** 新建 ticket：可以带 feature 和好几个仓库。 */
export function createTicketArg(v: unknown): CreateTicketInput {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid ticket");
  const key = ticketKeyArg(o.key);
  if (!optString(o.title, 500) || !optString(o.repoPath, 4096) || !optString(o.branch, 250)) throw new Error("invalid ticket");
  if (!workModeOpt(o.workMode)) throw new Error("invalid work mode");
  return {
    key, title: o.title, repoPath: o.repoPath, workMode: o.workMode, branch: o.branch,
    repoPaths: o.repoPaths === undefined ? undefined : repoPathsArg(o.repoPaths),
    featureId: o.featureId === undefined ? undefined : featureIdArg(o.featureId),
  };
}

/** 为卡住的 session 开修复 session。 */
export function openFixArg(v: unknown): OpenFixSessionRequest {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid fix session request");
  return { featureId: featureIdArg(o.featureId), stuckSessionId: sessionIdArg(o.stuckSessionId) };
}

/** 打开 feature 总控。 */
export function openFeatureArg(v: unknown): OpenFeatureSessionRequest {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid feature session request");
  if (!optString(o.prefill, 100_000)) throw new Error("invalid prefill");
  return {
    featureId: featureIdArg(o.featureId),
    ...(o.sessionId !== undefined && { sessionId: sessionIdArg(o.sessionId) }),
    ...(o.prefill !== undefined && { prefill: o.prefill }),
  };
}

/** 打开 Shipherd 总控（BTL-190 第 5 点）。 */
export function openShipherdArg(v: unknown): OpenShipherdSessionRequest {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid shipherd session request");
  if (!optString(o.prefill, 100_000)) throw new Error("invalid prefill");
  return {
    ...(o.sessionId !== undefined && { sessionId: sessionIdArg(o.sessionId) }),
    ...(o.prefill !== undefined && { prefill: o.prefill }),
  };
}

/** 「现在」页重发的那条 CI 结论（工作流 W）。 */
export function ciItemArg(v: unknown): CiItemRef {
  const o = v as Record<string, unknown> | null;
  const id = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (o && typeof o === "object" && !Array.isArray(o)) {
    const keys = Object.keys(o).sort().join(",");
    if (o.kind === "pr" && keys === "id,kind" && id(o.id)) return { kind: "pr", id: o.id as number };
    if (o.kind === "branch" && keys === "kind,repoId" && id(o.repoId)) return { kind: "branch", repoId: o.repoId as number };
  }
  throw new Error("invalid ci item");
}

// ---- 准入策略、导入导出（契约 4.2 / 4.3）

const objArg = (v: unknown, what: string, keys: readonly string[]): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`invalid ${what}`);
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw new Error(`invalid ${what}`);
  return v as Record<string, unknown>;
};
const posInt = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new Error(`invalid ${what}`);
  return v;
};

/** 策略的一层：global / product / repo。 */
export function repoSlugArg(v: unknown): string {
  if (typeof v !== "string" || !v || v.length > 512) throw new Error("invalid repo slug");
  return v;
}

export function policyScopeArg(v: unknown): PolicyScope {
  const o = objArg(v, "policy scope", ["kind", "productId", "slug"]);
  if (o.kind === "global" && o.productId === undefined && o.slug === undefined) return { kind: "global" };
  if (o.kind === "product" && o.slug === undefined) return { kind: "product", productId: posInt(o.productId, "policy scope") };
  if (o.kind === "repo" && o.productId === undefined) return { kind: "repo", slug: repoSlugArg(o.slug) };
  throw new Error("invalid policy scope");
}

/** 评论与 CI 策略改一层（工作流 I）：覆盖整个换掉，值按键校验。 */
export function loopSetArg(v: unknown): { scope: LoopScope; overrides: LoopPolicyOverrides } {
  const o = objArg(v, "loop policy change", ["scope", "overrides"]);
  return { scope: policyScopeArg(o.scope), overrides: parseLoopOverrides(o.overrides) };
}

export function commentActionArg(v: unknown): CommentAction {
  const o = objArg(v, "comment action", ["op", "id", "category"]);
  const id = posInt(o.id, "comment action");
  if (o.op === "categorize") {
    if (!(COMMENT_CATEGORIES as readonly unknown[]).includes(o.category)) throw new Error("invalid comment action");
    return { op: "categorize", id, category: o.category as CommentCategory };
  }
  if (o.category !== undefined) throw new Error("invalid comment action");
  if (o.op === "send" || o.op === "dismiss" || o.op === "reply") return { op: o.op, id };
  throw new Error("invalid comment action");
}

export function flakyActionArg(v: unknown): FlakyAction {
  const o = objArg(v, "flaky action", ["op", "repoSlug", "kind", "name"]);
  if (o.op !== "add" && o.op !== "remove") throw new Error("invalid flaky action");
  if (o.kind !== "check" && o.kind !== "test") throw new Error("invalid flaky action");
  if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 200) throw new Error("invalid flaky action");
  return { op: o.op, repoSlug: repoSlugArg(o.repoSlug), kind: o.kind, name: o.name.trim() };
}

const LIMIT_KINDS: readonly unknown[] = ["usage_limit", "rate_limit", "overloaded", "model_unavailable"];
const RULE_KINDS: readonly unknown[] = ["regex", "status", "field", "reset"];
const bad = (): never => {
  throw new Error("invalid routing action");
};
const str = (v: unknown, max = 500): string => (typeof v === "string" && v.length <= max ? v : bad());
const bool = (v: unknown): boolean => (typeof v === "boolean" ? v : bad());
const price = (v: unknown): number | null => (v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0) ? v : bad());
const tierOrNull = (v: unknown): Tier | null => (v === null || v === undefined ? null : isTier(v) ? v : bad());

function registryModelArg(v: unknown): RegistryModel {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") bad();
  return {
    name: str(o!.name, 200), tier: isTier(o!.tier) ? o!.tier : bad(), enabled: bool(o!.enabled), account: str(o!.account, 100),
    priceIn: price(o!.priceIn), priceOut: price(o!.priceOut), note: str(o!.note, 500),
  };
}

/** 设置页「模型路由」的操作：只查形状，内容（名字格式、是否重复等）由 RoutingService.act 查。 */
export function routingActionArg(v: unknown): RoutingAction {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return bad();
  switch (o.op) {
    case "discover":
      return { op: o.op };
    case "addModel":
      return { op: "addModel", model: registryModelArg(o.model) };
    case "updateModel": {
      const p = o.patch as Record<string, unknown> | null;
      if (!p || typeof p !== "object") return bad();
      const patch: Partial<Omit<RegistryModel, "name">> = {};
      if (p.tier !== undefined) patch.tier = isTier(p.tier) ? p.tier : bad();
      if (p.enabled !== undefined) patch.enabled = bool(p.enabled);
      if (p.account !== undefined) patch.account = str(p.account, 100);
      if (p.priceIn !== undefined) patch.priceIn = price(p.priceIn);
      if (p.priceOut !== undefined) patch.priceOut = price(p.priceOut);
      if (p.note !== undefined) patch.note = str(p.note, 500);
      return { op: "updateModel", name: str(o.name, 200), patch };
    }
    case "removeModel":
    case "clearHealth":
    case "probe":
      return o.op === "removeModel" ? { op: o.op, name: str(o.name, 200) } : { op: o.op, model: str(o.model, 200) };
    case "moveModel":
      return { op: "moveModel", name: str(o.name, 200), delta: o.delta === 1 || o.delta === -1 ? o.delta : bad() };
    case "setChain":
      if (!Array.isArray(o.models) || o.models.length > 50) return bad();
      return { op: "setChain", tier: isTier(o.tier) ? o.tier : bad(), models: o.models.map((m) => str(m, 200)) };
    case "setTaskRoute": {
      const r = o.route as Record<string, unknown> | null;
      if (!r || typeof r !== "object" || !isTaskId(r.task)) return bad();
      const policy = r.policy === null || r.policy === undefined ? null : POLICIES.includes(r.policy as LimitPolicy) ? (r.policy as LimitPolicy) : bad();
      const critical = r.critical === null || r.critical === undefined ? null : bool(r.critical);
      return { op: "setTaskRoute", route: { task: r.task, tier: tierOrNull(r.tier), minTier: tierOrNull(r.minTier), policy, critical } };
    }
    case "clearTaskRoute":
      return isTaskId(o.task) ? { op: "clearTaskRoute", task: o.task } : bad();
    case "confirmError":
      if (!Number.isInteger(o.id) || !LIMIT_KINDS.includes(o.category)) return bad();
      return { op: "confirmError", id: o.id as number, category: o.category as LimitKind, accountLevel: bool(o.accountLevel) };
    case "dismissError":
      return Number.isInteger(o.id) ? { op: "dismissError", id: o.id as number } : bad();
    case "addRule": {
      const r = o.rule as Record<string, unknown> | null;
      if (!r || typeof r !== "object" || !RULE_KINDS.includes(r.kind)) return bad();
      const category = r.category === null ? null : LIMIT_KINDS.includes(r.category) ? (r.category as LimitKind) : bad();
      return { op: "addRule", rule: { kind: r.kind as LimitRuleKind, pattern: str(r.pattern, 500), category, accountLevel: bool(r.accountLevel), note: str(r.note, 500) } };
    }
    case "removeRule":
      return { op: "removeRule", id: str(o.id, 200) };
    case "toggleRule":
      return { op: "toggleRule", id: str(o.id, 200), enabled: bool(o.enabled) };
    default:
      return bad();
  }
}

/** sessions:switchModel 的 model：省略（换下一档）或一个模型名。 */
export function switchModelArg(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return isModelName(v) ? v : bad();
}
const objOf = (v: unknown, what: string): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`invalid ${what}`);
  return v as Record<string, unknown>;
};

/** 改花费上限的一层（工作流 L）：覆盖整个换掉，值在 CostPolicyService 里按键校验（不合法的回 CostSetResult）。 */
export function costSetArg(v: unknown): { scope: PolicyScope; overrides: unknown } {
  const o = objArg(v, "cost change", ["scope", "overrides"]);
  if (!o.overrides || typeof o.overrides !== "object" || Array.isArray(o.overrides)) throw new Error("invalid cost change");
  return { scope: policyScopeArg(o.scope), overrides: o.overrides };
}

/** 「继续并提高上限」的对象：session（链的根 id）或 ticket。 */
export function costSubjectArg(v: unknown): { subjectKind: "session" | "ticket"; subjectId: string } {
  const o = objArg(v, "cost subject", ["subjectKind", "subjectId"]);
  if (o.subjectKind === "session") return { subjectKind: "session", subjectId: sessionIdArg(o.subjectId) };
  if (o.subjectKind === "ticket") return { subjectKind: "ticket", subjectId: ticketKeyArg(o.subjectId) };
  throw new Error("invalid cost subject");
}

export function backgroundActionArg(v: unknown): BackgroundAction {
  const o = objArg(v, "background action", ["op", "kind"]);
  if ((o.op === "pauseKind" || o.op === "resumeKind") && isBgKind(o.kind)) return { op: o.op, kind: o.kind };
  throw new Error("invalid background action");
}

// ---- 栈（工作流 K）

/** 栈区块的范围：feature 可以是 null。 */
export function stacksFilterArg(v: unknown): StacksFilter {
  if (v === undefined || v === null) return { featureId: null };
  const o = objArg(v, "stacks filter", ["featureId"]);
  return {
    featureId: o.featureId === undefined || o.featureId === null ? null : posInt(o.featureId, "stacks filter"),
  };
}

export function stackIdArg(v: unknown): number {
  return posInt(v, "stack id");
}

export function stackLayerModeArg(v: unknown): { layerId: number; mode: StackLayerMode } {
  const o = objArg(v, "stack layer mode", ["layerId", "mode"]);
  if (o.mode !== "draft" && o.mode !== "branch") throw new Error("invalid stack layer mode");
  return { layerId: posInt(o.layerId, "stack layer"), mode: o.mode };
}

/** 栈策略改一层：值在服务里按键校验（不合法的返回 ok:false 和是哪个键）。 */
export function stackPolicySetArg(v: unknown): { scope: PolicyScope; overrides: Record<string, unknown> } {
  const o = objArg(v, "stack policy change", ["scope", "overrides"]);
  if (typeof o.overrides !== "object" || o.overrides === null || Array.isArray(o.overrides)) throw new Error("invalid stack policy overrides");
  return { scope: policyScopeArg(o.scope), overrides: o.overrides as Record<string, unknown> };
}

// ---- 就绪和风险

/** 改一层就绪 / 风险策略：键和值在 PrPolicies.setLayer 里再校验。 */
export function prPolicySetArg(v: unknown): { scope: PolicyScope; overrides: Record<string, unknown> } {
  const o = objArg(v, "pr policy change", ["scope", "overrides"]);
  if (!o.overrides || typeof o.overrides !== "object" || Array.isArray(o.overrides)) throw new Error("invalid pr policy change");
  return { scope: policyScopeArg(o.scope), overrides: o.overrides as Record<string, unknown> };
}

// ---- 自动接活（工作流 N）

const intakeKey = (v: unknown): string => {
  if (typeof v !== "string" || v.length === 0 || v.length > 64) throw new Error("invalid intake key");
  return v;
};

export function intakeActionArg(v: unknown): IntakeAction {
  const o = objOf(v, "intake action");
  const key = intakeKey(o.key);
  switch (o.op) {
    case "start":
    case "skip":
    case "allowParallel":
    case "clarified":
    case "retry":
      return { op: o.op, key };
    case "setRepo":
      if (typeof o.repoPath !== "string" || o.repoPath.length > 1000 || !isAbsolutePath(o.repoPath)) throw new Error("invalid intake repo");
      return { op: "setRepo", key, repoPath: o.repoPath };
  }
  throw new Error("invalid intake action");
}

export function intakeClassifyArg(v: unknown): IntakeClassifyEdit {
  const o = objArg(v, "intake classification", ["key", "size", "risk", "clarify"]);
  const out: IntakeClassifyEdit = { key: intakeKey(o.key) };
  if (o.size !== undefined) {
    if (!(INTAKE_SIZES as readonly unknown[]).includes(o.size)) throw new Error("invalid intake size");
    out.size = o.size as IntakeClassifyEdit["size"];
  }
  if (o.risk !== undefined) {
    if (!(INTAKE_RISKS as readonly unknown[]).includes(o.risk)) throw new Error("invalid intake risk");
    out.risk = o.risk as IntakeClassifyEdit["risk"];
  }
  if (o.clarify !== undefined) {
    if (typeof o.clarify !== "boolean") throw new Error("invalid intake clarify");
    out.clarify = o.clarify;
  }
  if (out.size === undefined && out.risk === undefined && out.clarify === undefined) throw new Error("invalid intake classification");
  return out;
}

/** 改一层自动接活的策略：值在 IntakePolicyService.setLayer 里再校验。 */
export function intakePolicySetArg(v: unknown): { scope: PolicyScope; overrides: Record<string, unknown> } {
  const o = objArg(v, "intake policy change", ["scope", "overrides"]);
  if (typeof o.overrides !== "object" || o.overrides === null || Array.isArray(o.overrides)) throw new Error("invalid intake policy overrides");
  return { scope: policyScopeArg(o.scope), overrides: o.overrides as Record<string, unknown> };
}

const plainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const turnPosInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const shortStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

/**
 * turn:board 的范围（UI 重做第 1 层）：undefined / null → null。只看 featureId（正整数）、ticketKey（1–200 字符），
 * 别的键不看；值为 undefined 的键当没给；给了的键类型不对就拒；都给时和 normTurnFilter 一样按 ticketKey > featureId 取一个。
 */
export function turnFilterArg(v: unknown): TurnFilter | null {
  if (v === undefined || v === null) return null;
  if (!plainObj(v)) throw new Error("invalid turn filter");
  const f: TurnFilter = {};
  if (v.featureId !== undefined) {
    if (!turnPosInt(v.featureId)) throw new Error("invalid turn filter");
    f.featureId = v.featureId;
  }
  if (v.ticketKey !== undefined) {
    if (!shortStr(v.ticketKey)) throw new Error("invalid turn filter");
    f.ticketKey = v.ticketKey;
  }
  return normTurnFilter(f);
}

/** turn:send-to-agent：取 ticketKey 和 pr 的 repo、number（TurnItem.pr 带着的 title、url 等别的键不看）。 */
export function turnSendArg(v: unknown): { ticketKey: string; pr: { repo: string; number: number } } {
  if (plainObj(v) && shortStr(v.ticketKey) && plainObj(v.pr) && shortStr(v.pr.repo) && turnPosInt(v.pr.number)) {
    return { ticketKey: v.ticketKey, pr: { repo: v.pr.repo, number: v.pr.number } };
  }
  throw new Error("invalid turn send target");
}

/** 「发送反馈」（BTL-254）：类型、标题、描述、向导那一步、要不要提诊断文件。超长的先截，链接长度另由 feedbackUrl 截。 */
export function feedbackOpenArg(v: unknown): FeedbackOpenRequest {
  if (!v || typeof v !== "object") throw new Error("invalid feedback");
  const o = v as Record<string, unknown>;
  if (!isFeedbackKind(o.kind)) throw new Error("invalid feedback kind");
  const str = (x: unknown, max: number, name: string): string => {
    if (x === undefined || x === null) return "";
    if (typeof x !== "string") throw new Error(`invalid feedback ${name}`);
    return x.slice(0, max);
  };
  const step = str(o.step, 100, "step");
  return {
    kind: o.kind,
    title: str(o.title, TITLE_MAX * 2, "title"),
    description: str(o.description, DESCRIPTION_MAX, "description"),
    ...(step ? { step } : {}),
    attachDiagnostics: o.attachDiagnostics === true,
  };
}

/** 信箱消息的 id（BTL-269）：UUID，只允许安全字符。 */
export function messageIdArg(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(v)) throw new Error("invalid message id");
  return v;
}

/** 信息流转里一条（要点、轮、同步动作）的 id。 */
export function flowIdArg(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new Error("invalid flow id");
  return v;
}

export const FLOW_ACTS = ["apply", "reject", "undo", "dismiss", "retry", "accept"] as const;
export function flowActArg(v: unknown): (typeof FLOW_ACTS)[number] {
  if (typeof v !== "string" || !(FLOW_ACTS as readonly string[]).includes(v)) throw new Error("invalid flow act");
  return v as (typeof FLOW_ACTS)[number];
}
