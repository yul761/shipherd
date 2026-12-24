import { useEffect, useRef, useState } from "react";
import type { UpdateCheckResult } from "../../../shared/update";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";
import { FeedbackButton } from "./FeedbackDialog";
import { fullTime } from "../time-text";

const formatTime = (ms: number) => fullTime(ms);

/** 手动检查的结果，一句话。 */
export function updateResultText(r: UpdateCheckResult): string {
  if (r.kind === "latest") return S.update.resultLatest(r.current, r.latest);
  if (r.kind === "available") return S.update.resultAvailable(r.release.version);
  return S.update.resultFailed + S.update.reasons[r.reason];
}

/** 设置 › 基本底部的版本和更新（BTL-253）。scrollKey：菜单「检查更新…」点过来时滚到这里（每点一次换一个值）：当前版本、上次检查、手动检查更新和结果。以及「发送反馈」（BTL-254）。 */
export function AboutSettings({ scrollKey }: { scrollKey?: number }) {
  const view = useStateRefetch("update", api.updateState);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const loaded = view !== null;
  useEffect(() => {
    if (scrollKey !== undefined) ref.current?.scrollIntoView?.({ block: "start" });
  }, [scrollKey, loaded]);
  if (!view) return <p className="muted">{S.loading}</p>;
  const checking = busy || view.checking;
  const result = view.lastManual;
  async function check() {
    setBusy(true);
    try {
      await api.checkUpdates();
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section ref={ref} data-testid="settings-about">
      <h2>{S.update.aboutHeading}</h2>
      <dl className="kv">
        <dt>{S.update.currentVersion}</dt>
        <dd className="mono" data-testid="about-version">{view.current}</dd>
        <dt>{S.update.lastChecked}</dt>
        <dd>{view.lastCheckedAt ? formatTime(view.lastCheckedAt) : S.update.never}</dd>
      </dl>
      <div className="actions">
        <button data-testid="update-check-now" disabled={checking} onClick={() => void check()}>{checking ? S.update.checking : S.update.checkNow}</button>
        <FeedbackButton />
      </div>
      {!checking && result && (
        <p data-testid="update-check-result" className={result.kind === "failed" ? "error" : undefined}>
          {updateResultText(result)}
          {result.kind === "failed" && result.detail && <span className="muted"> ({result.detail})</span>}
        </p>
      )}
      {!view.enabled && <p className="muted">{S.update.autoOff}</p>}
    </section>
  );
}
