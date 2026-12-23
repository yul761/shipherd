import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { NowTarget, ShipherdView, OpenSessionResult } from "../../../shared/types";
import { api, ShipherdError } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { defaultConvRoot } from "../ticket-view";
import { DailyBriefPanel } from "./DailyBriefPanel";
import { ControlConversation } from "./ControlConversation";
import { Messages } from "./MessageList";
import { ControlSplit } from "./ScopeParts";
import { SessionArea, useSessionPanes } from "./WorkspaceParts";
import { LIVE_SCOPES } from "../state-bus";

/** hook 事件一来一串：合并成一次重读（和 App 的刷新一样）。 */
const STATE_DEBOUNCE_MS = 80;

/** Shipherd 总控页的数据：打开时取一次，之后每次 stateChanged 重取。还没取到时为 null。 */
function useShipherdView(): ShipherdView | null {
  const [view, setView] = useState<ShipherdView | null>(null);
  useEffect(() => {
    let live = true;
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = () => {
      const n = ++seq;
      api.shipherdView().then((v) => live && n === seq && setView(v), reportError);
    };
    load();
    // Shipherd 页带着各个 session 在干什么（BTL-242）。
    const off = api.onStateChanged(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(load, STATE_DEBOUNCE_MS);
    }, LIVE_SCOPES);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      off();
    };
  }, []);
  return view;
}

interface Props {
  /** 打开时先切到这个 session 的终端（从首页卡片点进来时）。 */
  focusSession?: string | null;
  /** 点开简报里的一条。 */
  onOpen: (t: NowTarget) => void;
}

/** 总控页的版面：标题 + 一句话说明 + 左终端右对话。没有 tab。 */
export function ShipherdLayout(p: { title: string; lede: string; meta?: ReactNode; brief?: ReactNode; left: ReactNode; right: ReactNode }) {
  return (
    <div className="ticket-page shipherd-page">
      <header className="ticket-header">
        <h2>{p.title}</h2>
        {p.meta}
      </header>
      <p className="muted shipherd-intro">{p.lede}</p>
      {p.brief}
      <ControlSplit page="shipherd" left={p.left} right={p.right} />
    </div>
  );
}

/**
 * Shipherd 总控页：左边是 Shipherd 总控的 session 和终端，右边是所有范围的汇报对话。
 * 没有仓库条：Shipherd 总控在自己的工作目录里，只读不改代码。
 */
export function ShipherdPage({ focusSession, onOpen }: Props) {
  const view = useShipherdView();
  // 取到数据再建终端面板：面板一开始就要知道哪些终端开着。
  if (!view) return <div className="ticket-page shipherd-page" />;
  return <ShipherdArea view={view} focusSession={focusSession} onOpen={onOpen} />;
}

function ShipherdArea({ view, focusSession, onOpen }: Props & { view: ShipherdView }) {
  const [error, setError] = useState<string | null>(null);
  const errorText = (e: unknown) => (e instanceof ShipherdError ? (S.createErrors[e.code] ?? e.message) : (e as Error).message);
  const panes = useSessionPanes(view.sessions, {
    openSession: (sessionId) => api.openShipherdSession({ sessionId }),
    openFailure: (reason) => S.shipherdOpenErrors[reason] ?? S.openErrors[reason] ?? reason,
    errorText,
    setError,
    initialActive: focusSession,
  });

  return (
    <ShipherdLayout
      title={S.shipherdTitle}
      lede={S.shipherdIntro}
      brief={<DailyBriefPanel onOpen={onOpen} />}
      meta={<span className="muted" title={view.workspaceDir}>{S.labelled(S.shipherdWorkspace, view.workspaceDir)}</span>}
      left={
        <SessionArea
          sessions={view.sessions}
          hiddenSessions={view.hiddenSessions}
          panes={panes}
          placeOf={() => S.shipherdSession}
          noSessions={S.noShipherdSessions}
          newSession={S.newShipherdSession}
          newSessionHint={S.shipherdSessionHint}
          error={error}
          onError={(e) => setError(errorText(e))}
        >
        </SessionArea>
      }
      right={
        <ControlConversation
          scope={{ all: true }}
          rootSessionId={defaultConvRoot(view.sessions)}
          sessions={view.sessions.map((s) => ({ id: s.rootId, label: S.shipherdSession }))}
          footer={<Messages scope={{ shipherd: true }} />}
        />
      }
    />
  );
}

