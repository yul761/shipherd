import type { SessionView } from "../../../shared/types";
import { S } from "../strings";

/** session 按钮的提示：第一条消息、id，上次恢复失败的说失败原因。 */
export function sessionTitle(s: SessionView): string {
  return [s.firstPrompt ?? S.untitledSession, s.id, s.wakeError ? S.wakeFailed(s.wakeError) : null].filter(Boolean).join("\n");
}

/** session 按钮里恢复失败的标记。 */
export function WakeErrorBadge({ s }: { s: SessionView }) {
  return s.wakeError ? <small className="wake-error" aria-label={S.wakeFailed(s.wakeError)}>!</small> : null;
}
