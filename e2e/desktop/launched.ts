import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const LAUNCHED_ENV = "SHIPHERD_E2E_GUARD_DIR";

/** 告诉桌面守卫（guard.ts）：这次运行真的起过应用，所以采样里一定要认得出它。 */
export function noteLaunched(): void {
  const dir = process.env[LAUNCHED_ENV];
  if (dir) writeFileSync(join(dir, "launched"), "");
}
