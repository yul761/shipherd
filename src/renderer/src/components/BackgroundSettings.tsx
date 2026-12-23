import { useCallback, useEffect, useState } from "react";
import { BG_PRIORITIES, BG_QUOTA_ORDERS, BG_WINDOWS, BG_YIELDS, type BgKindStatus } from "../../../shared/background";
import type { EditableSettingKey, EditableSettings } from "../../../shared/settings";
import { resetClock } from "../availability-view";
import { api, ShipherdError } from "../api";
import { withKindOverride } from "../background-view";
import { reportError } from "../errors";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";

const BG_KEYS = ["bgHours", "bgIdleMinutes", "bgPlentifulPercent"] as const satisfies readonly EditableSettingKey[];

/** 设置页「后台任务」（工作流 L）：时段、让路方式、额度紧张时的顺序，和每种任务的优先级 / 时段 / 停用。 */
export function BackgroundSettings() {
  const status = useStateRefetch("bg-status", api.backgroundStatus);
  const [values, setValues] = useState<EditableSettings | null>(null);
  const [draft, setDraft] = useState<Partial<EditableSettings>>({});
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api.settings().then(setValues, reportError), []);
  useEffect(() => void load(), [load]);

  const save = async (k: EditableSettingKey, v: string) => {
    setError(null);
    try {
      await api.setSetting(k, v);
      setDraft((d) => {
        const next = { ...d };
        delete next[k];
        return next;
      });
      await load();
    } catch (e) {
      if (e instanceof ShipherdError && e.code === "invalid_setting") setError(e.message);
      else reportError(e);
    }
  };
  if (!values) return <p className="muted">{S.loading}</p>;
  const value = (k: EditableSettingKey) => draft[k] ?? values[k];
  const select = (k: EditableSettingKey, options: readonly string[], labels: Record<string, string>) => (
    <label className="field">
      {S.cs[k === "bgWindow" ? "bgWindow" : k === "bgYield" ? "bgYield" : "bgQuotaOrder"]}
      <select data-testid={`setting-${k}`} value={values[k]} onChange={(e) => void save(k, e.target.value)}>
        {options.map((o) => <option key={o} value={o}>{labels[o] ?? o}</option>)}
      </select>
    </label>
  );
  const label: Record<(typeof BG_KEYS)[number], string> = { bgHours: S.cs.bgHours, bgIdleMinutes: S.cs.bgIdleMinutes, bgPlentifulPercent: S.cs.bgPlentiful };
  const kindPatch = (k: BgKindStatus, patch: Parameters<typeof withKindOverride>[2]) => void save("bgKinds", withKindOverride(values.bgKinds, k.kind, patch));

  return (
    <section className="settings-section" data-testid="bg-settings">
      <h2>{S.set.groups.cost}</h2>
      <p className="muted">{S.cs.bgIntro}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="muted" data-testid="bg-now">{S.cs.bgNow(status.idle.idle, status.idle.idleSeconds, status.inHours, S.cs.quotaLevel[status.quota.plentiful ? "plentiful" : status.quota.level])}</p>}
      {select("bgWindow", BG_WINDOWS, S.cs.window)}
      {BG_KEYS.map((k) => (
        <label key={k} className="field">
          {label[k]}
          <input data-testid={`setting-${k}`} value={value(k)} onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))} onBlur={() => draft[k] !== undefined && draft[k] !== values[k] && void save(k, draft[k])} />
        </label>
      ))}
      {select("bgYield", BG_YIELDS, S.cs.yieldMode)}
      {select("bgQuotaOrder", BG_QUOTA_ORDERS, S.cs.quotaOrder)}
      {status && (
        <>
          <h4 className="policy-group">{S.cs.kindsTitle}</h4>
          <table className="policy-table" data-testid="bg-kinds">
            <thead>
              <tr><th>{S.cs.colKind}</th><th>{S.cs.colPriority}</th><th>{S.cs.colWindow}</th><th>{S.cs.colState}</th><th>{S.cs.colQueue}</th><th /></tr>
            </thead>
            <tbody>
              {status.kinds.map((k) => (
                <tr key={k.kind} data-testid={`bg-kind-${k.kind}`}>
                  <td>{S.cs.kind[k.kind] ?? k.kind}<br /><code className="muted">{k.kind}</code></td>
                  <td>
                    <select aria-label={`${k.kind} priority`} value={k.override?.priority ?? ""} onChange={(e) => kindPatch(k, { priority: (e.target.value || undefined) as BgKindStatus["priority"] | undefined })}>
                      <option value="">{S.cs.priority[k.priority]} ({S.policyInherit})</option>
                      {BG_PRIORITIES.map((p) => <option key={p} value={p}>{S.cs.priority[p]}</option>)}
                    </select>
                  </td>
                  <td>
                    {k.idleEligible ? (
                      <select aria-label={`${k.kind} window`} value={k.override?.window ?? ""} onChange={(e) => kindPatch(k, { window: (e.target.value || undefined) as BgKindStatus["window"] | undefined })}>
                        <option value="">{S.cs.followGlobal}</option>
                        {BG_WINDOWS.map((w) => <option key={w} value={w}>{S.cs.window[w]}</option>)}
                      </select>
                    ) : <span className="muted">{S.cs.window.anytime}</span>}
                  </td>
                  <td>{k.gate.run ? S.cs.gateRun : `${S.cs.gate[k.gate.reason]}${k.gate.until !== null ? ` ${S.cs.until(resetClock(k.gate.until, Date.now()))}` : ""}`}</td>
                  <td>{k.queued} / {k.running}</td>
                  <td>
                    <button data-testid={`bg-kind-toggle-${k.kind}`} onClick={() => void api.backgroundAct({ op: k.override?.paused ? "resumeKind" : "pauseKind", kind: k.kind }).then(load, reportError)}>
                      {k.override?.paused ? S.cs.resumeKind : S.cs.pauseKind}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
