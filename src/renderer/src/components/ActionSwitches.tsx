import { EXTERNAL_ACTION_SETTINGS } from "../../../shared/external";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { useSettingsForm } from "./useSettingsForm";
import { useStateRefetch } from "./useStateRefetch";

/** issue_post 和栈总览合成一个开关（下面）；push_notification 定死为关。 */
const GITHUB_ACTIONS = [
  "comment_reply", "comment_resolve", "pr_review_request", "ci_rerun",
  "branch_push", "force_push", "pr_open", "pr_title_edit", "pr_description_edit", "pr_label",
] as const;

function Switch({ testId, label, checked, onChange }: { testId: string; label: string; checked: boolean; onChange(on: boolean): void }) {
  return (
    <div>
      <label className="inline">
        <input type="checkbox" data-testid={testId} checked={checked} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
    </div>
  );
}

/** 设置 → 工作流程：Shipherd 能不能替你在 GitHub 上动手、能不能改本地分支（BTL-317）。默认全关。 */
export function ActionSwitches() {
  const form = useSettingsForm();
  const stacks = useStateRefetch("stack-switches", () => api.stackSwitches());
  if (!form || !stacks) return null;
  const t = S.actionSwitches;
  const setStacks = (patch: { autoRebase?: boolean; overviewIssue?: boolean }) => void api.setStackSwitches(patch).catch(reportError);
  return (
    <section className="settings-section" data-testid="action-switches">
      <h2>{t.githubHeading}</h2>
      <p className="muted">{t.githubIntro}</p>
      {GITHUB_ACTIONS.map((kind) => {
        const key = EXTERNAL_ACTION_SETTINGS[kind];
        return <Switch key={kind} testId={`external-${kind}`} label={t.actions[kind]} checked={form.current[key] === "1"} onChange={(on) => void form.save(key, on ? "1" : "0")} />;
      })}
      <Switch testId="stack-overview" label={t.overviewIssue} checked={stacks.overviewIssue} onChange={(on) => setStacks({ overviewIssue: on })} />
      <h2>{t.localHeading}</h2>
      <p className="muted">{t.localIntro}</p>
      <Switch testId="stack-autoRebase" label={t.autoRebase} checked={stacks.autoRebase} onChange={(on) => setStacks({ autoRebase: on })} />
      {stacks.others.length > 0 && (
        <p className="muted">
          {t.others(stacks.others.join(t.join))}{" "}
          <button data-testid="stack-follow" onClick={() => void api.followStackSwitches().catch(reportError)}>{t.follow}</button>
        </p>
      )}
    </section>
  );
}
