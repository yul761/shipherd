import type { GateAction, PrCreateAction } from "./gate-command";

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
/** 一条命令最多带多少个动作给闸门，多出来的不看。 */
export const GATE_STEPS_MAX = 20;

/**
 * prCreate：action 不是开 PR、但同一条命令里还有 `gh pr create` 时带上它，闸门先审开 PR（BTL-273；旧 hook 没有这个字段）。
 * steps：命令里的动作不止一个时，按顺序带上全部（BTL-326；旧 hook 没有这个字段，当作只有 action）。`git checkout main && git merge x`
 * 要看前面切到了哪，`git pull origin main && git merge x` 要看到后面那个合并。
 */
export type GateRequest =
  | { v: 1; phase: "pre"; action: GateAction; prCreate?: PrCreateAction; steps?: GateAction[]; cwd: string; session: string | null; ticket: string | null }
  | { v: 1; phase: "post"; action: GateAction; prCreate?: PrCreateAction; steps?: GateAction[]; cwd: string; session: string | null; ticket: string | null };

export type GateResult = { v: 1; decision: "allow" } | { v: 1; decision: "deny"; reason: string };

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
      if (a.nodeId !== undefined && !okNullable(a.nodeId)) return null;
      if (a.host !== undefined && !okStr(a.host)) return null;
      return { kind: "pr_merge", dir, pr: a.pr, repo: a.repo ?? null, ...(a.nodeId !== undefined && { nodeId: a.nodeId }), ...(a.host !== undefined && { host: a.host }) };
    case "local_merge":
      return okStr(a.source) && (a.pull === undefined || a.pull === true) ? { kind: "local_merge", dir, source: a.source, ...(a.pull && { pull: true as const }) } : null;
    case "push":
      if (!okStr(a.target) || (a.source !== undefined && !okStr(a.source))) return null;
      return a.source === undefined ? { kind: "push", dir, target: a.target } : { kind: "push", dir, target: a.target, source: a.source };
    case "switch":
      if (!okStr(a.branch) || typeof a.create !== "boolean" || (a.detach !== undefined && a.detach !== true)) return null;
      return { kind: "switch", dir, branch: a.branch, create: a.create, ...(a.detach && { detach: true as const }) };
    case "pr_create":
      if (!okNullable(a.head) || typeof a.draft !== "boolean" || !okNullable(a.repo)) return null;
      return { kind: "pr_create", dir, head: a.head, draft: a.draft, repo: a.repo };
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
  let steps: GateAction[] | undefined;
  if (o.steps !== undefined) {
    if (!Array.isArray(o.steps) || o.steps.length > GATE_STEPS_MAX) return null;
    const parsed = o.steps.map(parseAction).filter((x) => x !== null);
    if (parsed.length !== o.steps.length) return null;
    steps = parsed;
  }
  return { v: 1, phase: o.phase, action, ...(prCreate && { prCreate }), ...(steps && { steps }), cwd: o.cwd, session: o.session, ticket: o.ticket };
}
