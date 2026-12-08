import type { Allowlist, Kind } from "./main-thread-rule.mjs";
export const ROOT: string;
export function countMainThread(cwd?: string): Promise<Allowlist>;
export function formatAllowlist(counts: Allowlist): string;
export function totals(list: Allowlist): Record<Kind, number>;
