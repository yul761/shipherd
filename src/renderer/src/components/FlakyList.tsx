import type { FlakyItem } from "../../../shared/loop";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";

/** 名单空着时整节不出现。 */
export function FlakyRows({ rows, onRemove }: { rows: readonly FlakyItem[]; onRemove(item: FlakyItem): void }) {
  if (rows.length === 0) return null;
  const t = S.flaky;
  return (
    <section className="settings-section" data-testid="flaky-list">
      <h2>{t.heading}</h2>
      <p className="muted">{t.intro}</p>
      {rows.map((r) => (
        <div key={`${r.repoSlug}|${r.kind}|${r.name}`} data-testid="flaky-row">
          <span className="muted">{r.repoSlug} · {t.kind[r.kind]} · </span>
          <code>{r.name}</code> <button onClick={() => onRemove(r)}>{t.remove}</button>
        </div>
      ))}
    </section>
  );
}

/** 设置 → 工作流程：CI 分类自动列入的 flaky 名单，只能看和移出（BTL-317）。 */
export function FlakyList() {
  const rows = useStateRefetch("loop-flaky", api.loopFlaky);
  // 主进程移出后发 stateChanged，列表自己重取。
  return rows && <FlakyRows rows={rows} onRemove={(item) => void api.removeFlaky(item).catch(reportError)} />;
}
