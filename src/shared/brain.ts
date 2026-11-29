/**
 * 大脑账本（BTL-280）里两边（主进程、shipherd-sessions 的 MCP 进程）都要用的常量。控制请求的 brain_remember 也按这里验。
 */

/** 账本里一条的种类：要点的五种（BTL-272），加上交接、汇报（status）和记忆里的笔记（note）。 */
export type BrainKind = "decision" | "convention" | "constraint" | "state_change" | "fyi" | "status" | "note";
export const BRAIN_KINDS: readonly BrainKind[] = ["decision", "convention", "constraint", "state_change", "fyi", "status", "note"];
/** brain_remember 能记的种类：status 是交接和汇报自动记的，不能手写。 */
export const BRAIN_REMEMBER_KINDS: readonly BrainKind[] = ["decision", "convention", "constraint", "state_change", "fyi", "note"];
/** brain_remember 一条最长多少字：超了直接拒绝，不截断。 */
export const BRAIN_REMEMBER_MAX = 500;
/** 一种范围写法（global、product:<名字>……）最长多少字。 */
export const BRAIN_SCOPE_REF_MAX = 200;

export const isBrainKind = (k: unknown): k is BrainKind => typeof k === "string" && (BRAIN_KINDS as readonly string[]).includes(k);
export const isBrainRememberKind = (k: unknown): k is BrainKind => typeof k === "string" && (BRAIN_REMEMBER_KINDS as readonly string[]).includes(k);
