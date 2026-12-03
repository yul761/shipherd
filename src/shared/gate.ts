import type { GateAction, PrCreateAction, ReviewAction } from "./gate-command";

/**
 * 合并总控的闸门（设计文档 2026-11-04）：PreToolUse hook ↔ Shipherd 主进程，走文件。
 * 请求：<gate>/requests/<id>.json；结果：<gate>/results/<id>.json（同一个 id）。
 * 不引 Node 模块（渲染进程也会打包 shared）。
 */

export const GATE_VERSION = 1;
/** hook 最多等多久拿结果；超时就放行（闸门挂了不能卡住用户）。 */
export const GATE_WAIT_MS = 5000;
/** 请求里任何字符串的长度上限。 */
const STRING_LIMIT = 4096;

/**
 * prCreate：action 不是开 PR、但同一条命令里还有 `gh pr create` 时带上它，闸门先审开 PR（BTL-273；旧 hook 没有这个字段）。
 * reviewAct：同理，action 不是标 ready / 请 Copilot、但命令里还有时带上（BTL-296）。
 */
export type GateRequest =
  | { v: 1; phase: "pre"; action: GateAction; prCreate?: PrCreateAction; reviewAct?: ReviewAction; cwd: string; session: string | null; ticket: string | null }
  | { v: 1; phase: "post"; action: GateAction; prCreate?: PrCreateAction; reviewAct?: ReviewAction; cwd: string; session: string | null; ticket: string | null };

/** note：放行，但要让 session 知道的话（BTL-296：预审停着时请 review 只提醒）；hook 当作 additionalContext 交给它。旧 hook 不认，照样放行。 */
export type GateResult = { v: 1; decision: "allow"; note?: string } | { v: 1; decision: "deny"; reason: string };

const okStr = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= STRING_LIMIT;
const okNullable = (x: unknown): x is string | null => x === null || okStr(x);

/** 不用 node:path：POSIX 的 /…，Windows 的 C:\… 、C:/… 和 \\server\…。 */
function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function parseAction(raw: unknown): GateAction | null {
  const a = raw as Record<string, unknown> | null;
  if (!a || typeof a !== "object" || !okNullable(a.dir)) return null;
  const dir = a.dir;
  switch (a.kind) {
    case "pr_merge":
      // repo 是 4.2.2 加的：旧 hook 的请求里没有，当作 null。
      if (!okNullable(a.pr) || (a.repo !== undefined && !okNullable(a.repo))) return null;
      return { kind: "pr_merge", dir, pr: a.pr, repo: a.repo ?? null };
    case "local_merge":
      return okStr(a.source) ? { kind: "local_merge", dir, source: a.source } : null;
    case "push":
      if (!okStr(a.target) || (a.source !== undefined && !okStr(a.source))) return null;
      return a.source === undefined ? { kind: "push", dir, target: a.target } : { kind: "push", dir, target: a.target, source: a.source };
    case "switch":
      return okStr(a.branch) && typeof a.create === "boolean" ? { kind: "switch", dir, branch: a.branch, create: a.create } : null;
    case "pr_create":
      if (!okNullable(a.head) || typeof a.draft !== "boolean" || !okNullable(a.repo) || (a.copilot !== undefined && a.copilot !== true)) return null;
      return { kind: "pr_create", dir, head: a.head, draft: a.draft, repo: a.repo, ...(a.copilot === true && { copilot: true as const }) };
    case "pr_ready":
    case "pr_review":
      if (!okNullable(a.pr) || !okNullable(a.repo)) return null;
      return { kind: a.kind, dir, pr: a.pr, repo: a.repo };
    default:
      return null;
  }
}

/** 主进程按运行时类型检查请求（文件谁都能写）：不合规返回 null。 */
export function parseGateRequest(raw: unknown): GateRequest | null {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || o.v !== GATE_VERSION) return null;
  if (o.phase !== "pre" && o.phase !== "post") return null;
  if (!okStr(o.cwd) || !isAbsolutePath(o.cwd)) return null;
  if (!okNullable(o.session) || !okNullable(o.ticket)) return null;
  const action = parseAction(o.action);
  if (!action) return null;
  let prCreate: PrCreateAction | undefined;
  if (o.prCreate !== undefined) {
    const p = parseAction(o.prCreate);
    if (!p || p.kind !== "pr_create") return null;
    prCreate = p;
  }
  let reviewAct: ReviewAction | undefined;
  if (o.reviewAct !== undefined) {
    const r = parseAction(o.reviewAct);
    if (!r || (r.kind !== "pr_ready" && r.kind !== "pr_review")) return null;
    reviewAct = r;
  }
  return { v: 1, phase: o.phase, action, ...(prCreate && { prCreate }), ...(reviewAct && { reviewAct }), cwd: o.cwd, session: o.session, ticket: o.ticket };
}
