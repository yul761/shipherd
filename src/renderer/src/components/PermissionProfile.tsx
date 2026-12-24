// 设置 › 基本 里的「权限档案」（ws-j 设计 2）：默认收起，展开才扫描记录。
import { useState } from "react";
import type { InterruptsAction, ProfileRule } from "../../../shared/interrupts";
import { api, ShipherdError } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { GroupToggle } from "./HomeMore";
import { ProfileCandidates } from "./ProfileCandidates";
import { useStateRefetch } from "./useStateRefetch";

export function PermissionProfile() {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="permission-profile">
      <h2>
        <GroupToggle open={open} onToggle={() => setOpen(!open)}>{S.ij.profileHeading}</GroupToggle>
      </h2>
      {open && <ProfileBody />}
    </div>
  );
}

function ProfileBody() {
  const state = useStateRefetch("interrupts:profiles", api.interruptsState);
  const [error, setError] = useState<string | null>(null);
  const act = async (a: InterruptsAction) => {
    setError(null);
    try {
      await api.interruptsAct(a);
    } catch (e) {
      if (e instanceof ShipherdError) setError(e.message);
      else reportError(e);
    }
  };
  return (
    <>
      <p className="muted">{S.ij.profileIntro}</p>
      {error && <p className="error">{error}</p>}
      <ProfileCandidates />
      <ProfileRules rules={state?.profiles ?? []} act={(a) => void act(a)} />
    </>
  );
}

/** 已经有记录的规则：等确认的和决定过的，都能删。 */
export function ProfileRules({ rules, act }: { rules: ProfileRule[]; act: (a: InterruptsAction) => void }) {
  const pending = rules.filter((r) => r.status === "pending");
  const decided = rules.filter((r) => r.status !== "pending");
  return (
    <>
      {pending.length > 0 && (
        <>
          <h4>{S.ij.pendingHeading}</h4>
          <ul className="plain" data-testid="profile-pending">
            {pending.map((r) => (
              <li key={`${r.slug}\n${r.rule}`}>
                <span className="mono">{r.rule}</span> <span className="muted">{r.slug}</span>{" "}
                <button onClick={() => act({ op: "profile_decide", slug: r.slug, confirm: [r.rule], dismiss: [] })}>{S.ij.confirm}</button>{" "}
                <button onClick={() => act({ op: "profile_remove", slug: r.slug, rule: r.rule })}>{S.ij.remove}</button>
              </li>
            ))}
          </ul>
        </>
      )}
      {decided.length > 0 && (
        <>
          <h4>{S.ij.decidedHeading}</h4>
          <ul className="plain" data-testid="profile-decided">
            {decided.map((r) => (
              <li key={`${r.slug}\n${r.rule}`} data-testid={`profile-rule-${r.rule}`}>
                <span className="mono">{r.rule}</span> <span className="muted">{r.slug} · {S.ij.statusLabel[r.status]}</span>{" "}
                <button onClick={() => act({ op: "profile_remove", slug: r.slug, rule: r.rule })}>{S.ij.remove}</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
