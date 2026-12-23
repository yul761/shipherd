/** 按层放的策略（评论与 CI、栈、接活、费用）：全局、产品、仓库。 */
export type PolicyScope = { kind: "global" } | { kind: "product"; productId: number } | { kind: "repo"; slug: string };

/** 一个策略键的生效值来自哪一层。 */
export type PolicyOrigin = { kind: "default" } | { kind: "global" } | { kind: "product"; productId: number; name: string } | { kind: "repo"; slug: string };
