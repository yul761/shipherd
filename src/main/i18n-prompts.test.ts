import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { taskMessage } from "../shared/control";
import { SettingsRepo } from "./db/settings-repo";
import { handoffCommandPath, handoffCommandStatus, installHandoffCommand } from "./handoff/command";
import { buildPrompt, retryPrompt } from "./handoff/prompt";
import { defaultHandoffPrompt, defaultRefreshPrompt, handoffCommandBody } from "./handoff/templates";
import { setLang } from "./i18n";
import { handoffSummaryFor } from "./memory/notes";
import { memDb, tempDir } from "./test-utils";

// 汉字，加上全角标点（「」、：；，。 等）：英文提示里混进一个全角冒号也算漏翻（BTL-289）。
const hasChinese = (s: string) => /[一-鿿\u3000-\u303f\uff00-\uffef]/.test(s);
const URL_LINE = { zh: "PR 的 url 照 gh 输出的原样复制，不要自己拼或猜。", en: "Copy each PR url exactly as gh prints it; never build or guess one." } as const;

afterEach(() => setLang("zh"));

describe("prompts follow the language (design 2026-10-26 i18n)", () => {
  it("serves the English default prompts in English", () => {
    const settings = new SettingsRepo(memDb());
    setLang("en");
    expect(settings.get("handoffPrompt")).toBe(defaultHandoffPrompt("en"));
    expect(settings.get("refreshPrompt")).toBe(defaultRefreshPrompt("en"));
    settings.set("handoffPrompt", "my own prompt {{ticket}}");
    expect(settings.get("handoffPrompt")).toBe("my own prompt {{ticket}}");
    setLang("zh");
    expect(settings.get("refreshPrompt")).toBe(defaultRefreshPrompt("zh"));
  });

  it("the default prompts say to copy each PR url exactly and no longer mention the brief", () => {
    for (const lang of ["zh", "en"] as const) {
      expect(defaultHandoffPrompt(lang)).toContain(URL_LINE[lang]);
      expect(defaultHandoffPrompt(lang)).not.toMatch(/简报|brief/i);
      expect(handoffCommandBody(lang)).not.toMatch(/简报|brief/i);
    }
  });

  it("builds an English handoff prompt with no Chinese in it", () => {
    setLang("en");
    const ticket = { key: "DMS-1", title: null, repos: [], status: "active" as const, statusManual: null, createdAt: 1, archivedAt: null, featureId: null };
    const p = buildPrompt(defaultHandoffPrompt("en"), { ticket, status: "active", previous: null, trackerTools: [] });
    expect(hasChinese(p)).toBe(false);
    expect(hasChinese(retryPrompt(p, "bad"))).toBe(false);
    expect(hasChinese(defaultRefreshPrompt("en"))).toBe(false);
  });

  it("marks the other language's /handoff command as stale, and installs the current one", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "commands"));
    const file = handoffCommandPath(join(dir, "commands"));
    await installHandoffCommand(file);
    expect(await handoffCommandStatus(file)).toBe("installed");
    setLang("en");
    expect(await handoffCommandStatus(file)).toBe("stale");
    expect(await installHandoffCommand(file)).toBe("installed");
    expect(hasChinese(readFileSync(file, "utf8"))).toBe(false);
  });

  it("writes the coordinator's task and memory handoff summary in English", () => {
    expect(taskMessage("build it", "en", "feature")).toBe("Task from the coordinator session:\nbuild it\n\nRead the background and agreements from the epic memory (shipherd-feature) with recall before you start.");
    expect(taskMessage("build it", "en", "ticket")).toContain("(shipherd-memory)");
    expect(taskMessage("build it", "zh", "feature")).toBe("总控 session 交给你的任务：\nbuild it\n\n开始之前先用 recall 读一下 epic 记忆（shipherd-feature）里的背景和约定。");
    expect(taskMessage("build it", "zh", "ticket")).toContain("ticket 记忆（shipherd-memory）");
    setLang("en");
    expect(handoffSummaryFor({ status: "done", done_today: ["a", "b"] })).toBe("Status: done. Done: a; b");
  });

});
