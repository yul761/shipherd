import type { Db } from "./database";
import { READINESS_KEYS, RISK_RULES, type Readiness, type ReadinessCondition, type Risk, type RiskLevel, type RiskReason } from "../../shared/assess";

export interface StoredReadiness extends Readiness {
  prId: number;
  headSha: string | null;
  computedAt: number;
}

export interface StoredRisk extends Risk {
  prId: number;
  headSha: string | null;
  inputs: Record<string, unknown>;
  rulesVersion: number;
  computedAt: number;
}

type Row = Record<string, unknown>;
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
// 库里可能留着预审、证据时代算的条件和原因（BTL-314 删掉了）：读的时候丢掉。
const conditionsOf = <T extends { key: string }>(raw: unknown): T[] => json<T[]>(raw, []).filter((c) => c.key === "dod" || (READINESS_KEYS as readonly string[]).includes(c.key));

function json<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 就绪度、风险（工作流 G，契约 4.6；都以 ticket_prs.id 为键）。 */
export class AssessRepo {
  constructor(private readonly db: Db) {}

  readiness(prId: number): StoredReadiness | null {
    const r = this.db.prepare(`SELECT * FROM pr_readiness WHERE pr_id = ?`).get(prId) as Row | undefined;
    if (!r) return null;
    return {
      prId, headSha: s(r.head_sha), ready: Number(r.ready) === 1, conditions: conditionsOf<ReadinessCondition>(r.conditions),
      missing: conditionsOf<Readiness["missing"][number]>(r.missing), computedAt: Number(r.computed_at),
    };
  }

  /** 写就绪度；内容（提交、结论、条件）没变不写。返回之前的结论（null = 以前没有），和这次是否写了。 */
  setReadiness(prId: number, headSha: string | null, v: Readiness, at: number): { changed: boolean; before: boolean | null } {
    const prev = this.readiness(prId);
    const conditions = JSON.stringify(v.conditions);
    const missing = JSON.stringify(v.missing);
    if (prev && prev.headSha === headSha && prev.ready === v.ready && JSON.stringify(prev.conditions) === conditions) {
      return { changed: false, before: prev.ready };
    }
    this.db
      .prepare(
        `INSERT INTO pr_readiness (pr_id, head_sha, ready, conditions, missing, computed_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (pr_id) DO UPDATE SET head_sha = excluded.head_sha, ready = excluded.ready, conditions = excluded.conditions,
           missing = excluded.missing, computed_at = excluded.computed_at`,
      )
      .run(prId, headSha, v.ready ? 1 : 0, conditions, missing, at);
    return { changed: true, before: prev ? prev.ready : null };
  }

  risk(prId: number): StoredRisk | null {
    const r = this.db.prepare(`SELECT * FROM pr_risk WHERE pr_id = ?`).get(prId) as Row | undefined;
    if (!r) return null;
    return {
      prId, headSha: s(r.head_sha), level: r.level as RiskLevel, reasons: json<RiskReason[]>(r.reasons, []).filter((x) => (RISK_RULES as readonly string[]).includes(x.rule)),
      inputs: json<Record<string, unknown>>(r.inputs, {}), rulesVersion: Number(r.rules_version), computedAt: Number(r.computed_at),
    };
  }

  /** 写风险；内容（提交、级别、原因、规则版本）没变不写。返回之前的级别。 */
  setRisk(
    prId: number, headSha: string | null, v: Risk, inputs: Record<string, unknown>, rulesVersion: number, at: number,
  ): { changed: boolean; before: RiskLevel | null } {
    const prev = this.risk(prId);
    const reasons = JSON.stringify(v.reasons);
    if (prev && prev.headSha === headSha && prev.level === v.level && prev.rulesVersion === rulesVersion && JSON.stringify(prev.reasons) === reasons) {
      return { changed: false, before: prev.level };
    }
    this.db
      .prepare(
        `INSERT INTO pr_risk (pr_id, head_sha, level, reasons, inputs, rules_version, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (pr_id) DO UPDATE SET head_sha = excluded.head_sha, level = excluded.level, reasons = excluded.reasons,
           inputs = excluded.inputs, rules_version = excluded.rules_version, computed_at = excluded.computed_at`,
      )
      .run(prId, headSha, v.level, reasons, JSON.stringify(inputs), rulesVersion, at);
    return { changed: true, before: prev ? prev.level : null };
  }

  /** 一批 PR 的风险和就绪（「进度」页排序用）。 */
  summaries(prIds: number[]): Map<number, { risk: RiskLevel | null; ready: boolean | null; missing: Readiness["missing"] }> {
    const out = new Map<number, { risk: RiskLevel | null; ready: boolean | null; missing: Readiness["missing"] }>();
    if (prIds.length === 0) return out;
    const marks = prIds.map(() => "?").join(",");
    for (const id of prIds) out.set(id, { risk: null, ready: null, missing: [] });
    for (const r of this.db.prepare(`SELECT pr_id, level FROM pr_risk WHERE pr_id IN (${marks})`).all(...prIds) as Row[]) {
      out.get(Number(r.pr_id))!.risk = r.level as RiskLevel;
    }
    for (const r of this.db.prepare(`SELECT pr_id, ready, missing FROM pr_readiness WHERE pr_id IN (${marks})`).all(...prIds) as Row[]) {
      const o = out.get(Number(r.pr_id))!;
      o.ready = Number(r.ready) === 1;
      o.missing = conditionsOf<Readiness["missing"][number]>(r.missing);
    }
    return out;
  }
}
