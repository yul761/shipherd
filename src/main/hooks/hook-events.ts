import { isHeadlessEnvelope, type HookEnvelope } from "../../shared/hook-envelope";
import type { SessionsRepo } from "../db/sessions-repo";
import type { TicketsRepo } from "../db/tickets-repo";
import { normalizePromptText, type TranscriptState } from "../sessions/discovery";

export type HookEffect =
  /**
   * resumed：Shipherd 终端里 resume 起来的 session，停在输入框等着（BTL-190 第 2+3 点：马上递卡片上答好的回答）。
   * fresh：Shipherd 终端里全新启动（source startup）的 session，同样停在空输入框上（BTL-190 follow-up D）。
   * cleared：Shipherd 终端里的 claude 刚 /clear 过（Shipherd 换新发的、用户自己敲的都算）：这个终端的回滚区要清掉（BTL-306）。
   */
  | { kind: "session_started"; sessionId: string; ticketKey: string | null; replaced: string | null; resumed?: true; fresh?: true; cleared?: true }
  | { kind: "nested"; sessionId: string }
  | { kind: "waiting"; sessionId: string; waiting: boolean }
  | { kind: "ended"; sessionId: string }
  | { kind: "ignored"; reason: string };

interface HookPayload {
  hook_event_name?: unknown;
  session_id?: unknown;
  cwd?: unknown;
  source?: unknown;
  prompt?: unknown;
  transcript_path?: unknown;
}

/** 只有这些来源才是同一个终端里“换了 id 的延续”；其余视为嵌套的 claude 进程。 */
const CHAIN_SOURCES = new Set(["clear", "compact", "resume"]);

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

export function applyHookEnvelope(
  env: HookEnvelope,
  deps: {
    sessions: SessionsRepo;
    tickets: TicketsRepo;
    transcriptState?: (sessionId: string) => TranscriptState;
    /** 挂到 ticket 上的 session 在哪个仓库（按目录判断，多仓库 ticket）。 */
    placement?: (ticketKey: string, cwd: string) => { repoId: number | null };
    /** cwd 恰好是哪个未归档 feature 的工作区：那里的 claude 是 feature 总控（设计文档 2026-10-26）。 */
    featureForCwd?: (cwd: string) => number | null;
    /** 这个 transcript 是从哪些 session 接着来的（claude 写在开头的 derived-from，只认 /clear、compact）。 */
    derivedFrom?: (transcriptPath: string) => string[];
  },
): HookEffect {
  // 晚间 handoff、早间刷新、MCP 探测这些 Shipherd 自己的 claude 进程也会触发用户级 hook，全部忽略。
  if (isHeadlessEnvelope(env)) return { kind: "ignored", reason: "headless" };
  const p = (env.payload && typeof env.payload === "object" ? env.payload : {}) as HookPayload;
  const event = str(p.hook_event_name);
  const id = str(p.session_id);
  if (!event || !id) return { kind: "ignored", reason: "missing_fields" };

  const { sessions, tickets } = deps;
  const at = env.receivedAt;
  const cwd = str(p.cwd) ?? "";
  // 这个终端当前对应的 session（/clear 之后 id 会变，SHIPHERD_SESSION 不变）。
  const prevHead = env.shipherdSession ? sessions.head(env.shipherdSession) : null;
  const envTicket = env.ticket && tickets.get(env.ticket) ? env.ticket : null;
  const ticketKey = envTicket ?? prevHead?.ticketKey ?? null;
  const fromShipherd = Boolean(env.shipherdSession || env.ticket);

  // 事件可能乱序到达（例如 Stop 先于 SessionStart 被处理），所以每种事件都先确保 session 存在。
  // 没有 ticket 的 session：终端里 /clear 之后的新段沿用上一段的 feature，不再看目录；在 feature 工作区里打开的 claude 算 feature 总控。
  const featureId = ticketKey ? null : (prevHead?.featureId ?? (cwd ? (deps.featureForCwd?.(cwd) ?? null) : null));
  const ensure = (key: string | null = ticketKey, feature: number | null = featureId) => {
    // 修复 session 终端里 /clear 之后的新段还是修复 session，不是总控。嵌套的 claude（ensure(null, null)）不算。
    const fixes = feature !== null ? (prevHead?.fixesSession ?? null) : null;
    // handleExit 删掉的空 session：迟到的事件不能把它插回来。只有真正的 prompt，或者已有 transcript，才允许重建。
    if (sessions.wasForgotten(id) && event !== "UserPromptSubmit" && deps.transcriptState?.(id) !== "present") return;
    const place = key && cwd ? deps.placement?.(key, cwd) : undefined;
    const inserted = sessions.insertIfAbsent({
      id, ticketKey: key, cwd, origin: fromShipherd ? "shipherd" : "discovered", lastActivityAt: at, createdAt: at,
      repoId: place?.repoId ?? null, coordinator: !key && feature !== null && !fixes, featureId: key ? null : feature, fixesSession: fixes,
    });
    if (inserted) return;
    sessions.fillDetails(id, { cwd, lastActivityAt: at });
    const cur = sessions.get(id);
    // 先被磁盘扫描发现、后来在 Shipherd 终端里续接的 session：来源升级为 shipherd。
    if (fromShipherd && cur && cur.origin === "discovered" && !cur.dismissed) sessions.setOrigin(id, "shipherd");
    // 被忽略（dismissed）的 session，例如嵌套的 claude 进程（还有迁移时隐藏的以前的 epic session，BTL-246），永远不挂 ticket。
    if (key && cur && !cur.ticketKey && !cur.dismissed) sessions.setTicket(id, key, cwd ? (deps.placement?.(key, cwd).repoId ?? null) : null);
    if (!key && feature !== null && !fixes && cur && !cur.ticketKey && cur.featureId === null && !cur.dismissed) sessions.setFeature(id, feature);
  };

  // /clear 的 SessionStart 丢了或者来晚了（BTL-313）：新对话的第一条输入、第一次停下时，按它的 transcript 补上接替链。
  // 嵌套的 claude 的记录不会写着是从这个终端现在的 session 接来的。
  const path = str(p.transcript_path);
  if (prevHead && prevHead.id !== id && (event === "UserPromptSubmit" || event === "Stop") && path && deps.derivedFrom?.(path).includes(prevHead.id)) {
    ensure();
    if (sessions.get(id)) sessions.setReplacedBy(prevHead.id, id, "clear");
  }

  switch (event) {
    case "SessionStart": {
      const source = str(p.source);
      if (prevHead && prevHead.id !== id && !(source && CHAIN_SOURCES.has(source))) {
        // 终端里嵌套启动的 claude（如 `claude -p`）继承了 SHIPHERD_SESSION，但不是这个终端的会话。
        ensure(null, null);
        if (sessions.get(id)?.ticketKey) sessions.setTicket(id, null);
        sessions.dismiss(id);
        return { kind: "nested", sessionId: id };
      }
      ensure();
      let replaced: string | null = null;
      // 只有新行真的存在时才指过去（ensure 可能因 tombstone 跳过了插入）；否则前一个 head 会指向一个不存在的行。
      if (prevHead && prevHead.id !== id && sessions.get(id)) {
        sessions.setReplacedBy(prevHead.id, id, source);
        replaced = prevHead.id;
        // /clear 之后 claude 停在空的输入框上，后面不会再有 Stop：新 head 现在就算在等输入（计划 16 R28，换新的最后一步要等它停着）。
        if (source === "clear") sessions.setWaiting(id, true, at);
      }
      // 重新打开终端（claude --resume，id 往往不变）或者终端里 /resume：claude 也停在输入框上，不会先有 Stop。不记成在等，
      // 关着终端时在卡片上答好的回答就一直递不进去（BTL-190 第 2+3 点）。只管 Shipherd 终端里的。
      const resumed = source === "resume" && Boolean(env.shipherdSession) && sessions.get(id) !== null;
      if (resumed) sessions.setWaiting(id, true, at);
      // 全新启动（startup）的 claude 也停在空输入框上，没人打过字就不会有 Stop；不记成在等，guard 就一直说它忙。
      // 只管 Shipherd 终端里的（嵌套的 claude 上面已经返回）。
      const fresh = source === "startup" && env.shipherdSession === id && sessions.get(id) !== null;
      if (fresh) sessions.setWaiting(id, true, at);
      // /clear 过的 Shipherd 终端：claude 经典界面的 /clear 不清回滚区，旧对话留在新 session 上面，Shipherd 自己清（BTL-306）。
      // 只看 hook 本身（SessionStart 的 source），不看链接没接上：终端里的旧内容不管库里怎么记都该清。普通消息里写着 /clear 不会有 SessionStart。
      const cleared = source === "clear" && Boolean(env.shipherdSession);
      return {
        kind: "session_started", sessionId: id, ticketKey, replaced,
        ...(resumed && { resumed: true as const }), ...(fresh && { fresh: true as const }), ...(cleared && { cleared: true as const }),
      };
    }
    case "Stop":
      ensure();
      sessions.setWaiting(id, true, at);
      return { kind: "waiting", sessionId: id, waiting: true };
    case "UserPromptSubmit":
      ensure();
      sessions.setWaiting(id, false, at);
      {
        const prompt = typeof p.prompt === "string" ? normalizePromptText(p.prompt) : null;
        if (prompt) sessions.fillDetails(id, { firstPrompt: prompt });
      }
      return { kind: "waiting", sessionId: id, waiting: false };
    case "SessionEnd":
      ensure();
      // 休眠（WS-M B）是 Shipherd 结束的进程：session 还在等（等你、等 CI……），等待标记留着（同 handleExit）。
      if (!sessions.head(id)?.hibernatedAt) sessions.setWaiting(id, false, at);
      return { kind: "ended", sessionId: id };
    default:
      return { kind: "ignored", reason: `unhandled_event:${event}` };
  }
}
