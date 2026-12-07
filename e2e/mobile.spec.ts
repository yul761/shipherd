import { S } from "../src/renderer/src/strings";
import { IPC } from "../src/shared/ipc";
import { startLoopbackRecorder } from "../src/main/testing/loopback-recorder";
import { createMockRelay } from "../src/main/testing/mock-relay";
import { fullTime } from "../src/renderer/src/time-text";
import { completeWizard, expect, openSettingsTab, test } from "./fixtures";

// 手机桥（BTL-302）：设置 → 手机。真的 worker 线程（经 ?nodeWorker 打包的那个）连本机的假中转。
test.describe("phone bridge", () => {
  test("without the internal switch there is no phone tab or audit section, and the bridge cannot be turned on (BTL-307)", async ({ makeSandbox, launch }) => {
    const s = makeSandbox();
    const { page } = await launch(s);
    await completeWizard(page, s);
    await openSettingsTab(page, "about");
    await expect(page.getByTestId("settings-tab-mobile")).toHaveCount(0);
    const r = await page.evaluate((channel) => (window as unknown as { shipherd: { invoke(c: string, on: boolean): Promise<unknown> } }).shipherd.invoke(channel, true), IPC.mobileSetEnabled);
    expect(r).toMatchObject({ ok: false });
    await page.locator(".sidebar").getByRole("button", { name: S.audit, exact: true }).click();
    await expect(page.getByTestId("external-audit")).toBeVisible();
    await expect(page.getByTestId("mobile-audit")).toHaveCount(0);
  });

  test("off by default; turned on it pairs through a local relay, shows the QR code, audits what it sends, and turns off cleanly", async ({ makeSandbox, launch }) => {
    const relay = createMockRelay();
    const server = await startLoopbackRecorder((r) => relay.http(r), (r, s, h) => relay.upgrade(r, s, h));
    try {
      const s = makeSandbox();
      // 手机端的内部开关（BTL-307）：默认关，这条用例打开它跑。
      s.env.SHIPHERD_MOBILE_UI = "1";
      const { page } = await launch(s);
      await completeWizard(page, s);
      await openSettingsTab(page, "mobile");

      // 默认关着：没有状态、没有配对按钮，中转上什么都没发生。
      await expect(page.getByTestId("mobile-enabled")).not.toBeChecked();
      await expect(page.getByTestId("mobile-status")).toBeHidden();
      await expect(page.getByTestId("mobile-pair")).toBeHidden();

      // 不是 https 的地址不收。
      await page.getByTestId("mobile-relay").fill("http://relay.example.com");
      await page.getByTestId("mobile-relay-save").click();
      await expect(page.getByTestId("mobile-relay-error")).toHaveText(S.mobile.relayBad);
      await page.getByTestId("mobile-relay").fill(server.url("").replace(/\/$/, ""));
      await page.getByTestId("mobile-relay-save").click();
      await expect(page.getByTestId("mobile-relay-error")).toBeHidden();
      expect(relay.rooms.size).toBe(0);

      // 开关是受控的（等主进程回了新状态才打勾），用 click 再等它勾上。
      await page.getByTestId("mobile-enabled").click();
      await expect(page.getByTestId("mobile-enabled")).toBeChecked();
      await page.getByTestId("mobile-pair").click();
      await expect(page.getByTestId("mobile-pair-qr")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("mobile-status")).toContainText(S.mobile.link.online, { timeout: 15_000 });
      expect(relay.rooms.size).toBe(1);
      // 过期时间按毫秒显示（链接里的 exp 是毫秒）：大约 10 分钟以后。
      const exp = Number(new URL((await page.getByTestId("mobile-pair-uri").textContent())!).searchParams.get("exp"));
      expect(exp - Date.now()).toBeGreaterThan(5 * 60_000);
      expect(exp - Date.now()).toBeLessThan(11 * 60_000);
      await expect(page.getByTestId("mobile-pair-expires")).toHaveText(S.mobile.expires(fullTime(exp)));

      // 取消配对：房间删掉。
      await page.getByTestId("mobile-cancel-pair").click();
      await expect(page.getByTestId("mobile-pairing")).toBeHidden();
      await expect.poll(() => relay.rooms.size, { timeout: 10_000 }).toBe(0);

      // 往中转发的每一次都在审计页：单独一栏，不混进对外动作那一栏（审查 3）。
      await page.locator(".sidebar").getByRole("button", { name: S.audit, exact: true }).click();
      await expect(page.getByTestId("mobile-audit").locator("tbody tr").filter({ hasText: S.mobile.auditKind }).first()).toBeVisible();
      await expect(page.getByTestId("external-audit").locator("tbody tr").filter({ hasText: S.mobile.auditKind })).toHaveCount(0);

      // 关掉：连接断开。
      await openSettingsTab(page, "mobile");
      await page.getByTestId("mobile-enabled").click();
      await expect(page.getByTestId("mobile-enabled")).not.toBeChecked();
      await expect(page.getByTestId("mobile-status")).toBeHidden();
      await expect.poll(() => relay.conns.every((c) => c.closed), { timeout: 10_000 }).toBe(true);
    } finally {
      await server.close();
    }
  });
});
