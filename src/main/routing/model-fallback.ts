import type { LimitHit } from "../../shared/availability";
import { isModelName } from "../../shared/model-routing";
import { BACKOFF_MINUTES, MODEL_RETRY_MS, RESUME_SLACK_MS } from "../claude/availability";
import { M } from "../strings";
import { FAMILIES, modelFamily, type ModelFamily } from "./limit-scope";

/** start_session 的 model：opus / sonnet / haiku / fable 或完整模型名，原样传给 --model；不传用默认模型。 */
export type SessionModelChoice = { ok: true; model: string | null } | { ok: false; error: string };

/** 删掉的档位词：claude --model 不认，明说，不要原样传过去。 */
const TIER_WORDS = new Set(["high", "mid", "low"]);

export function sessionModelChoice(requested: string | null | undefined, modelFlag: boolean): SessionModelChoice {
  if (requested === null || requested === undefined || requested === "") return { ok: true, model: null };
  if (TIER_WORDS.has(requested) || !isModelName(requested)) return { ok: false, error: M().routing.sessionBadModel(requested) };
  return { ok: true, model: modelFlag ? requested : null };
}

/**
 * 撞限后往下换模型（BTL-312）：记住哪个模型自己撞限了、到什么时候，按 fable → opus → sonnet → haiku 找下一个能用的。
 * 只在内存里：重启后忘了，再撞一次就又往下换。账号级的限额换模型没用，不记。
 */
export class ModelFallback {
  private until = new Map<ModelFamily, number>();

  constructor(private readonly now: () => number) {}

  onSessionLimit(model: string | null, hit: LimitHit, accountLevel: boolean): void {
    const family = modelFamily(model);
    if (!family || accountLevel) return;
    const now = this.now();
    if (hit.kind === "model_unavailable") this.until.set(family, now + MODEL_RETRY_MS);
    else if (hit.kind === "usage_limit") {
      this.until.set(family, hit.resetsAt !== null && hit.resetsAt > now ? hit.resetsAt + RESUME_SLACK_MS : now + BACKOFF_MINUTES[0]! * 60_000);
    }
  }

  /** 没记模型的按 opus 算；认不出的模型不换。没有可换的为 null。 */
  nextModel(current: string | null): string | null {
    const family = modelFamily(current);
    if (current !== null && family === null) return null;
    const now = this.now();
    return FAMILIES.slice(FAMILIES.indexOf(family ?? "opus") + 1).find((m) => (this.until.get(m) ?? 0) <= now) ?? null;
  }
}
