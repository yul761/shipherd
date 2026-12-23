import type { Page } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { S } from "../src/renderer/src/strings";
import { completeWizard, expect, type Sandbox, terminalText, test } from "./fixtures";

/** 额度用完（BTL-312）：能换就自动换下一档接着做，换不了马上通知。SHIPHERD_E2E_SHOTS 给了目录就顺手截图。 */

const shot = async (page: Page, name: string): Promise<void> => {
  const dir = process.env.SHIPHERD_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
};
const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
const mainLog = (s: Sandbox): string => read(join(s.shipherdHome, "logs", "main.log"));

async function hitLimit(page: Page, message: string): Promise<void> {
  await page.locator(".sidebar").getByRole("button", { name: S.shipherdNav, exact: true }).click();
  await page.locator(".shipherd-page").getByRole("button", { name: `+ ${S.newShipherdSession}`, exact: true }).click();
  await expect.poll(() => terminalText(page)).toContain("fake claude ready");
  await page.locator(".terminal-wrap:visible .xterm").click();
  await page.keyboard.type(`/fake-limit ${message}`);
  await page.keyboard.press("Enter");
}

test("an Opus limit switches the session to Sonnet and carries on, and leaves a record", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  s.env = { SHIPHERD_ACTIVITY_TICK_MS: "200" };
  const { page } = await launch(s);
  await completeWizard(page, s);
  await hitLimit(page, "You've reached your Opus limit · resets 3pm (UTC)");
  // 不带 --model 开的 session：重开时带上 sonnet，再把“接着做”那句打进去。
  await expect.poll(() => read(s.fakeLog), { timeout: 30_000 }).toMatch(/ interactive-model \S+ sonnet\n/);
  await expect.poll(() => read(s.fakeLog), { timeout: 30_000 }).toMatch(/ prompt ".*已换成 sonnet。接着做/);
  await expect(page.getByTestId("session-switched")).toBeVisible();
  await shot(page, "session-switched");
  await page.locator(".sidebar").getByRole("button", { name: S.home, exact: true }).click();
  await expect(page.locator(".main")).toContainText("已换成 sonnet");
  await shot(page, "home-switched");
});

test("an account-wide limit notifies once and puts one card on the home page", async ({ makeSandbox, launch }) => {
  const s = makeSandbox();
  s.env = { SHIPHERD_ACTIVITY_TICK_MS: "200" };
  const { page } = await launch(s);
  await completeWizard(page, s);
  await hitLimit(page, "You've hit your limit · resets 3pm (UTC)");
  await expect.poll(() => mainLog(s), { timeout: 30_000 }).toContain("system notification: 额度用完，停住了");
  await shot(page, "session-blocked");
  await page.locator(".sidebar").getByRole("button", { name: S.home, exact: true }).click();
  await expect(page.locator(".main")).toContainText("换不了别的");
  await shot(page, "home-blocked");
  expect(mainLog(s).match(/system notification:/g)).toHaveLength(1);
  expect(read(s.fakeLog)).not.toMatch(/ interactive resume /);
});
