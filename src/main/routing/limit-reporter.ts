import type { LimitHit } from "../../shared/availability";
import type { NowTarget } from "../../shared/types";
import { SESSION_LIMIT_TTL_MS, type LimitOutcome } from "./session-switch";

/** 撞限的 session，通知和卡片里要写的东西。 */
export interface LimitSession {
  id: string;
  title: string;
  ticketKey: string | null;
  featureId: number | null;
  /** epic 总控或 Shipherd 总控。 */
  coordinator: boolean;
  target: NowTarget;
}

export interface LimitText {
  /** blocked：换不了、停住了；否则是换了模型。 */
  title: (blocked: boolean) => string;
  blocked: (who: string[], models: string[], resetsAt: number | null) => string;
  switched: (who: string, from: string, to: string) => string;
  unknownModel: string;
  /** 账号级的限额（5 小时、本周）：不是某个模型的事。 */
  account: string;
}

export interface LimitReporterDeps {
  session: (sessionId: string) => LimitSession | null;
  /** ticket session 的上级（epic 总控的 session id）；没有为 null。 */
  controllerOf: (s: LimitSession) => string | null;
  mail: (to: string, featureId: number, body: string, s: LimitSession) => void;
  /** 系统通知。 */
  system: (title: string, body: string, target: NowTarget) => void;
  text: LimitText;
  now: () => number;
  onChange?: () => void;
  log?: (msg: string, err?: unknown) => void;
}

/** 「轮到你」上那一张卡：这次限额影响了哪些模型、哪些 session，什么时候恢复。 */
export interface LimitCard {
  models: string[];
  sessions: LimitSession[];
  resetsAt: number | null;
  at: number;
}

interface Incident {
  at: number;
  until: number;
  resetsAt: number | null;
  models: Set<string>;
  sessions: Map<string, LimitSession>;
}

/**
 * 撞限之后告诉该知道的人（BTL-312）。换不了的合成一次事件：系统通知只发一次，卡片只有一张，
 * 到恢复时间（不知道就 6 小时）或受影响的 session 都接着干了为止。ticket session 的上级总控信箱里各留一条。
 * 只存内存：重启后还在限额里会再通知一次。
 */
export class LimitReporter {
  private incident: Incident | null = null;

  constructor(private readonly d: LimitReporterDeps) {}

  session(sessionId: string): LimitSession | null {
    return this.d.session(sessionId);
  }

  report(sessionId: string, hit: LimitHit, outcome: LimitOutcome): void {
    if (outcome.kind === "ignored") return;
    const s = this.d.session(sessionId);
    if (!s) return;
    const t = this.d.text;
    if (outcome.kind === "switched") {
      this.resolved(s.id);
      const line = t.switched(s.title, outcome.from ?? t.unknownModel, outcome.to);
      if (s.coordinator) this.d.system(t.title(false), line, s.target);
      this.tell(s, line);
      this.d.onChange?.();
      return;
    }
    const now = this.d.now();
    const model = outcome.scope === "account" ? t.account : (outcome.model ?? t.unknownModel);
    const until = hit.resetsAt ?? now + SESSION_LIMIT_TTL_MS;
    const open = this.current();
    const known = open?.sessions.has(s.id) ?? false;
    const i: Incident = open ?? { at: now, until, resetsAt: hit.resetsAt, models: new Set(), sessions: new Map() };
    this.incident = i;
    i.until = Math.max(i.until, until);
    if (hit.resetsAt !== null) i.resetsAt = Math.max(i.resetsAt ?? 0, hit.resetsAt);
    i.models.add(model);
    i.sessions.set(s.id, s);
    const line = t.blocked([s.title], [model], hit.resetsAt);
    if (!open) this.d.system(t.title(true), line, s.target);
    if (!known) this.tell(s, line);
    this.d.onChange?.();
  }

  private tell(s: LimitSession, body: string): void {
    const to = s.featureId === null ? null : this.d.controllerOf(s);
    if (to === null || to === s.id) return;
    try {
      this.d.mail(to, s.featureId!, body, s);
    } catch (e) {
      this.d.log?.(`limit: telling the controller about ${s.id} failed`, e);
    }
  }

  private current(): Incident | null {
    if (this.incident && this.incident.until <= this.d.now()) this.incident = null;
    return this.incident;
  }

  card(): LimitCard | null {
    const i = this.current();
    return i ? { models: [...i.models], sessions: [...i.sessions.values()], resetsAt: i.resetsAt, at: i.at } : null;
  }

  /** 这个 session 已经在那张卡片里：它自己那行不再单独要你处理。 */
  covers(sessionId: string): boolean {
    return this.current()?.sessions.has(sessionId) ?? false;
  }

  /** 接着干上了（换了模型、有了新回复）或者你点了知道了。 */
  resolved(sessionId: string): void {
    const i = this.current();
    if (!i?.sessions.delete(sessionId)) return;
    if (i.sessions.size === 0) this.incident = null;
    this.d.onChange?.();
  }
}
