import type { CommentItemView } from "../../shared/loop";

/** 一条评论在哪：path:line，没有位置的是整个 PR。 */
export const commentWhere = (c: Pick<CommentItemView, "path" | "line">, wholePr: string): string => (c.path ? (c.line !== null ? `${c.path}:${c.line}` : c.path) : wholePr);

/** 这条评论现在能做什么：送进 session、忽略、改完了再回复一次。 */
export function commentActions(c: Pick<CommentItemView, "state" | "repliedAt">): ("send" | "dismiss" | "reply")[] {
  const out: ("send" | "dismiss" | "reply")[] = [];
  if (c.state === "pending" || c.state === "review" || c.state === "ignored" || c.state === "dismissed") out.push("send");
  if (c.state === "pending" || c.state === "review" || c.state === "queued" || c.state === "delivered" || c.state === "ignored") out.push("dismiss");
  if (c.state === "addressed" && c.repliedAt === null) out.push("reply");
  return out;
}

/** 还能改分类（送进去了、处理了、关了的不能改）。和主进程 CommentLoop.act 的判断一致。 */
export const canCategorize = (c: Pick<CommentItemView, "state">): boolean => c.state !== "delivered" && c.state !== "addressed" && c.state !== "closed";

/** 评论正文的第一行，截短。 */
export function commentSnippet(body: string, max = 160): string {
  const line = body.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
