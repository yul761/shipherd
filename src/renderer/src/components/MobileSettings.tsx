import { useEffect, useMemo, useState } from "react";
import type { MobileBridgeView, PairStartResult } from "../../../shared/mobile-bridge";
import { encodeQr, qrPath } from "../../../shared/qr";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { fullTime } from "../time-text";
import { useStateRefetch } from "./useStateRefetch";

/** 手机桥的状态（mobile）之外照样听 data：页面读的表（settings、secrets）写了也要重取（page-reads.test 的约定）。 */
const MOBILE_SCOPES = ["data", "mobile"] as const;

/** 和主进程 relayUrlArg 一样的上限：输入框里就限制住，不在 IPC 里悄悄截断。 */
const RELAY_URL_MAX = 500;

/** 配对二维码：链接编成 SVG，扫不了时下面也给出链接原文。 */
export function PairQr({ uri }: { uri: string }) {
  const p = useMemo(() => {
    const q = encodeQr(uri);
    return q ? qrPath(q) : null;
  }, [uri]);
  if (!p) return null;
  return (
    <svg className="pair-qr" data-testid="mobile-pair-qr" viewBox={p.viewBox} width={240} height={240} shapeRendering="crispEdges" role="img" aria-label={S.mobile.scanHint}>
      <rect width="100%" height="100%" fill="#fff" />
      <path d={p.d} fill="#000" />
    </svg>
  );
}

/** 设置 → 手机（BTL-302）：开关、中转地址、配对（二维码）、解除配对、桥的状态。 */
export function MobileSettings() {
  // 桥的状态变了主进程只推 mobile（BTL-302 审查 2），只有这一页听它，别的页面不跟着重取。
  const fetched = useStateRefetch("mobile", api.mobileView, { scopes: MOBILE_SCOPES });
  const [local, setLocal] = useState<MobileBridgeView | null>(null);
  const view = local ?? fetched;
  useEffect(() => setLocal(null), [fetched]);
  const [relay, setRelay] = useState<string | null>(null);
  const [relayError, setRelayError] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!view) return <p className="muted">{S.loading}</p>;
  const m = S.mobile;
  const relayText = relay ?? view.relay;
  const st = view.status;

  async function run<T>(fn: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      reportError(e);
      return null;
    } finally {
      setBusy(false);
    }
  }
  async function toggle(on: boolean) {
    const v = await run(() => api.mobileSetEnabled(on));
    if (v) setLocal(v);
  }
  async function saveRelay() {
    const r = await run(() => api.mobileSetRelay(relayText.trim()));
    if (!r) return;
    setRelayError(!r.ok);
    if (r.ok) {
      setRelay(null);
      setLocal(r.view);
    }
  }
  async function pair() {
    setPairError(null);
    const r: PairStartResult | null = await run(() => api.mobilePair());
    if (r && !r.ok) setPairError(r.problem === "paired" || r.problem === "failed" ? m.pairProblems[r.problem] : m.problems[r.problem]);
  }
  async function unpair() {
    const v = await run(() => api.mobileUnpair());
    if (v) setLocal(v);
  }

  return (
    <section className="settings-section" data-testid="settings-mobile">
      <h2>{m.heading}</h2>
      <p className="muted">{m.intro}</p>
      <label className="inline">
        <input type="checkbox" data-testid="mobile-enabled" checked={view.enabled} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
        {m.enable}
      </label>
      <div className="field">
        <label htmlFor="mobile-relay">{m.relay}</label>
        <div className="inline">
          <input
            id="mobile-relay"
            data-testid="mobile-relay"
            type="url"
            maxLength={RELAY_URL_MAX}
            placeholder={m.relayPlaceholder}
            value={relayText}
            onChange={(e) => {
              setRelay(e.target.value);
              setRelayError(false);
            }}
          />
          <button data-testid="mobile-relay-save" disabled={busy || relayText.trim() === view.relay} onClick={() => void saveRelay()}>{m.relaySave}</button>
        </div>
        {relayError && <p className="error" data-testid="mobile-relay-error">{m.relayBad}</p>}
      </div>

      {view.enabled && st && (
        <p data-testid="mobile-status">
          {m.link[st.link]}
          {st.link === "online" && <span className="muted"> · {st.peer ? m.peerOnline : m.peerOffline}</span>}
          {st.link === "retrying" && st.retryAt !== null && <span className="muted"> · {m.retryAt(fullTime(st.retryAt))}</span>}
        </p>
      )}
      {view.enabled && st?.problem && <p className="error" data-testid="mobile-problem">{m.problems[st.problem]}</p>}

      {view.paired ? (
        <div data-testid="mobile-paired">
          <div className="inline">
            <span>{m.paired(view.paired.phoneName, fullTime(view.paired.pairedAt))}</span>
            <button data-testid="mobile-unpair" disabled={busy} onClick={() => void unpair()}>{m.unpair}</button>
          </div>
          {!view.enabled && <p className="muted">{m.offPaired}</p>}
        </div>
      ) : (
        view.enabled && !st?.pairing && (
          <div>
            <p className="muted">{view.relay ? m.notPaired : m.relayNeeded}</p>
            <button data-testid="mobile-pair" disabled={busy || !view.relay} onClick={() => void pair()}>{m.pair}</button>
          </div>
        )
      )}
      {pairError && <p className="error" data-testid="mobile-pair-error">{pairError}</p>}

      {view.enabled && st?.pairing && (
        <div className="pair-box" data-testid="mobile-pairing">
          <p>{m.scanHint}</p>
          <PairQr uri={st.pairing.uri} />
          <p className="muted" data-testid="mobile-pair-expires">{m.expires(fullTime(st.pairing.exp))}</p>
          <details>
            <summary className="muted">{m.pairLink}</summary>
            <code className="mono raw" data-testid="mobile-pair-uri">{st.pairing.uri}</code>
          </details>
          <button data-testid="mobile-cancel-pair" onClick={() => void run(() => api.mobileCancelPair())}>{m.cancelPair}</button>
        </div>
      )}
    </section>
  );
}
