import { wakesTarget } from "../../shared/mailbox";
import { sentByPatrol } from "../schedule/patrol-turns";

/** 判断要用到的消息字段：从哪个 session 来（Shipherd 自己发的是 null）、发给谁、什么类型、附带的 meta。 */
export interface QueuedMail {
  kind: string;
  fromSession: string | null;
  toSession: string;
  meta?: unknown;
}

/**
 * 这个 head 有没有别的 session 发来、还排着、该叫醒它的消息（关掉的 session 据此在后台恢复）。
 * Shipherd 自己发的（CI、预审、回答，fromSession 为 null）不算：那些等下次打开再看；约定广播、不重要的要点（wakesTarget 为 false）也不算。
 * headOf：把消息的收件 session 换成它现在的 head（接替过的按新 head 算）。
 */
export function hasSessionMail(queued: readonly QueuedMail[], headOf: (id: string) => string, headId: string): boolean {
  return queued.some((m) => m.fromSession !== null && wakesTarget(m) && headOf(m.toSession) === headId);
}

/**
 * 重启后恢复时排在最前面的那些 head：有排着、该叫醒它的消息的（wakesTarget：约定广播、不重要的要点不算）。
 * 这里只决定先后，Shipherd 自己发的通知也算（反正都会恢复，有新消息的先恢复）。
 */
export function headsWithWakingMail(queued: readonly QueuedMail[], headOf: (id: string) => string): Set<string> {
  return new Set(queued.flatMap((m) => (wakesTarget(m) ? [headOf(m.toSession)] : [])));
}

/** 总控发的指示的两类：instruction、给 Shipherd 总控的话（shipherd）。 */
const INSTRUCTION_KINDS: ReadonlySet<string> = new Set(["instruction", "shipherd"]);
/** 用户的话、ask_user 的答案：不管谁转来都算。 */
const FROM_THE_USER = new Set(["user", "answer"]);

/**
 * 这条是收件人自己的总控直接发的指示（BTL-279、BTL-290 预审）：instruction 或 shipherd，有发件 session，不是巡检那一轮自动发的，
 * 并且 fromController 认它是收件人的总控（index.ts 里是 mailboxControls → isControllerOf）。
 * controllerMailSince（用户点 × 关掉的也为它恢复）和 wakesUrgently（刚因内存紧张休眠的也叫醒）都用这一个判断。
 */
export function controllerInstruction<M extends QueuedMail>(m: M, fromController: (m: M) => boolean): boolean {
  return INSTRUCTION_KINDS.has(m.kind) && m.fromSession !== null && !sentByPatrol(m.meta) && fromController(m);
}

/**
 * 排着的这些消息里有没有急的（BTL-290）：刚因内存紧张休眠的 session 照样为它叫醒（Hibernator.wake 的 urgent）。
 * 急的 = 总控直接发给它的指示（不是巡检那一轮自动发的）、用户的话、问题的答案；要点、大脑摘要、汇报、CI、评审这些等内存缓过来再说。
 */
export function wakesUrgently<M extends QueuedMail>(m: M, fromController: (m: M) => boolean): boolean {
  if (!wakesTarget(m)) return false;
  if (FROM_THE_USER.has(m.kind)) return true;
  return controllerInstruction(m, fromController);
}
