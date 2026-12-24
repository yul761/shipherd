import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-utils";
import { GUIDE_SECTIONS, pruneSessionGuides, sessionGuide, writeSessionGuide, dodGuideLines } from "./session-guide";

describe("session guide", () => {
  it("包含 CI 那一段，中英各一份", () => {
    expect(sessionGuide("zh", "ticket")).toContain("不要循环查 CI");
    expect(sessionGuide("en", "coordinator")).toContain("Shipherd watches your PR and CI");
    expect(GUIDE_SECTIONS.length).toBeGreaterThan(0);
  });

  it("所有 session 都有子代理的模型准则，只有总控有 start_session 的", () => {
    expect(sessionGuide("zh", "ticket")).toContain("子代理默认用 Sonnet");
    expect(sessionGuide("en", "ticket")).toContain("Subagents use Sonnet");
    expect(sessionGuide("zh", "coordinator")).toContain("start_session");
    expect(sessionGuide("en", "coordinator")).toContain("start_session");
    expect(sessionGuide("zh", "ticket")).not.toContain("start_session");
    expect(sessionGuide("en", "ticket")).not.toContain("start_session");
  });

  it("epic 总控有 epic 里 feature 的说明（BTL-246）：按顺序推进、约定写进 epic 记忆；别的 session 没有", () => {
    for (const lang of ["zh", "en"] as const) {
      const g = sessionGuide(lang, "coordinator");
      for (const w of ["list_features", "create_feature", "set_ticket_feature", "reorder_features", "shipherd-feature", "shipherd-memory"]) expect(g, w).toContain(w);
      for (const kind of ["ticket", "shipherd"] as const) expect(sessionGuide(lang, kind)).not.toContain("set_ticket_feature");
    }
  });

  it("feature 总控和 Shipherd 总控有栈的说明（工作流 K），stack_on 只给 feature 总控", () => {
    for (const lang of ["zh", "en"] as const) {
      expect(sessionGuide(lang, "coordinator")).toContain("stack_on");
      expect(sessionGuide(lang, "shipherd")).toContain("stack_define");
      expect(sessionGuide(lang, "shipherd")).not.toContain("stack_on");
      for (const kind of ["ticket"] as const) expect(sessionGuide(lang, kind)).not.toContain("stack_define");
    }
  });

  it("tells both coordinators that stack_rebase on needs_confirm confirms the rewrite: ask the user first (BTL-278)", () => {
    for (const lang of ["zh", "en"] as const) {
      for (const kind of ["coordinator", "shipherd"] as const) expect(sessionGuide(lang, kind)).toMatch(/needs_confirm[^。.]*ask_user|needs_confirm[\s\S]{0,120}ask_user/);
    }
  });

  it("只有 ticket session 被告知自我 review 之后用 report 说明结果（PR 进度时间线）", () => {
    expect(sessionGuide("zh", "ticket")).toContain("自我 review");
    expect(sessionGuide("zh", "ticket")).toContain("进度时间线");
    expect(sessionGuide("en", "ticket")).toContain("progress timeline");
    expect(sessionGuide("en", "ticket")).toContain("self-review");
    for (const kind of ["coordinator", "shipherd"] as const) {
      expect(sessionGuide("zh", kind)).not.toContain("自我 review");
      expect(sessionGuide("en", kind)).not.toContain("self-review");
    }
  });

  it("所有 session 都被告知上下文会被换新，并要 remember 重要决定", () => {
    for (const kind of ["ticket", "coordinator"] as const) {
      expect(sessionGuide("zh", kind)).toContain("再让你从记忆里接上");
      expect(sessionGuide("zh", kind)).toContain("remember");
      expect(sessionGuide("en", kind)).toContain("refresh a session whose context grows too long");
    }
  });

  it("所有 session 都知道 ask_user 和 report，只有总控被告知不要转述子 session 的问题（BTL-190 第 2+3 点）", () => {
    for (const kind of ["ticket", "coordinator"] as const) {
      expect(sessionGuide("zh", kind)).toContain("ask_user");
      expect(sessionGuide("zh", kind)).toContain("结束这一轮");
      expect(sessionGuide("zh", kind)).toContain("要我继续吗");
      expect(sessionGuide("en", kind)).toContain("report (kind done or blocked)");
    }
    expect(sessionGuide("zh", "coordinator")).toContain("不用你再转述");
    expect(sessionGuide("en", "coordinator")).toContain("do not ask them again");
    expect(sessionGuide("zh", "ticket")).not.toContain("不用你再转述");
  });

  it("全局总控知道自己只看不建，跨 epic 协调用 send_message（BTL-190 第 5 点，BTL-246）", () => {
    const zh = sessionGuide("zh", "shipherd");
    expect(zh).toContain("全局总控");
    expect(zh).toContain("send_message");
    expect(zh).toContain("不能建");
    // BTL-246：一个 epic 有一个总控，epic 里的 feature 只是一组 ticket。
    expect(zh).toContain("list_epics");
    expect(zh).toContain("list_features");
    expect(zh).toContain("refresh_epic_summary");
    expect(zh).not.toContain("refresh_feature_summary");
    expect(zh).toContain("ask_user");
    expect(zh).toContain("再让你从记忆里接上");
    // 它不 push，也不开子 session。
    expect(zh).not.toContain("不要循环查 CI");
    expect(zh).not.toContain("start_session");
    expect(zh).not.toContain("start_feature");
    const en = sessionGuide("en", "shipherd");
    expect(en).toContain("global control");
    expect(en).toContain("send_message");
    expect(en).toContain("cannot create");
    expect(en).toContain("list_epics");
    expect(en).not.toContain("refresh_feature_summary");
    expect(/[\u4e00-\u9fff]/.test(en)).toBe(false);
    // 全局总控那一节只给它自己（epic 总控的说明里可以提到「全局总控」这个名字，指它去那里改）。
    for (const kind of ["ticket", "coordinator"] as const) expect(sessionGuide("zh", kind)).not.toContain("你是全局总控");
  });

  it("默认流程下两级总控：用户明确说可以合某个 PR 才合，不催（BTL-322）", () => {
    for (const kind of ["coordinator", "shipherd"] as const) {
      const zh = sessionGuide("zh", kind);
      expect(zh, kind).toContain("只有用户明确说可以合某个 PR 时才合");
      expect(zh, kind).toContain("不催");
      const en = sessionGuide("en", kind);
      expect(en, kind).toContain("only when the user explicitly says that a PR can be merged");
      expect(en, kind).toContain("don't remind");
    }
    // ticket session 的默认流程说明在流程段里，不在这里。
    expect(sessionGuide("zh", "ticket")).not.toContain("只有用户明确说可以合某个 PR 时才合");
  });

  it("有 shipherd-sessions 的 session 都知道做决定前先查大脑账本、约定记进对应的层（BTL-280）", () => {
    for (const lang of ["zh", "en"] as const) {
      for (const kind of ["ticket", "coordinator", "shipherd"] as const) {
        const g = sessionGuide(lang, kind);
        expect(g, `${lang} ${kind}`).toContain("brain_search");
        expect(g, `${lang} ${kind}`).toContain("brain_remember");
      }
    }
    // ticket session 不能写全局：它的说明里不叫它写 global。
    expect(sessionGuide("zh", "ticket")).not.toMatch(/brain_remember[^\n]*global/);
    expect(sessionGuide("en", "coordinator")).toMatch(/brain_remember[^\n]*global/);
  });

  it("写到 mcp 目录，内容没变就不重写", () => {
    const dir = tempDir("guide");
    const file = writeSessionGuide(dir, "zh", "ticket");
    expect(file).toBe(join(dir, "guide-ticket-zh.md"));
    expect(readFileSync(file, "utf8")).toBe(sessionGuide("zh", "ticket"));
    const old = new Date(2020, 0, 1);
    utimesSync(file, old, old);
    expect(writeSessionGuide(dir, "zh", "ticket")).toBe(file);
    expect(statSync(file).mtimeMs).toBe(old.getTime());
  });
  it("仓库相关的几行放在最后，写进带内容哈希的文件", () => {
    const dir = tempDir("guide");
    const file = writeSessionGuide(dir, "zh", "ticket", { extra: ["这个仓库的 watcher 规定"] });
    expect(file).toMatch(/guide-ticket-zh-[0-9a-f]{12}\.md$/);
    expect(readFileSync(file, "utf8").trimEnd().endsWith("这个仓库的 watcher 规定")).toBe(true);
    expect(writeSessionGuide(dir, "zh", "ticket", { extra: ["这个仓库的 watcher 规定"] })).toBe(file);
    expect(writeSessionGuide(dir, "zh", "ticket", { extra: ["别的"] })).not.toBe(file);
    expect(writeSessionGuide(dir, "zh", "ticket", { extra: [] })).toBe(join(dir, "guide-ticket-zh.md"));
  });

  it("prunes hashed guides older than 30 days only", () => {
    const dir = tempDir("guide");
    const now = Date.now();
    const day = 86400_000;
    const mk = (name: string, ageDays: number) => {
      const f = join(dir, name);
      writeFileSync(f, "x");
      const t = new Date(now - ageDays * day);
      utimesSync(f, t, t);
      return f;
    };
    const old = mk("guide-ticket-zh-0123456789ab.md", 31);
    const fresh = mk("guide-ticket-en-0123456789ab.md", 1);
    const plain = mk("guide-ticket-zh.md", 90);
    const other = mk("guide-ticket-zh-xyz.md", 90);
    expect(pruneSessionGuides(dir, now)).toBe(1);
    expect(existsSync(old)).toBe(false);
    for (const f of [fresh, plain, other]) expect(existsSync(f)).toBe(true);
    expect(pruneSessionGuides(join(dir, "missing"), now)).toBe(0);
  });

  it("reused unchanged counts as fresh, so pruning keeps it", () => {
    const dir = tempDir("guide");
    const file = writeSessionGuide(dir, "en", "ticket", { extra: ["x"] });
    utimesSync(file, 1, 1);
    expect(writeSessionGuide(dir, "en", "ticket", { extra: ["x"] })).toBe(file);
    expect(pruneSessionGuides(dir, Date.now())).toBe(0);
  });
});

describe("workflow tools in the coordinator guide (BTL-273)", () => {
  it("tells both coordinators about the workflow tools, not ticket sessions", () => {
    expect(sessionGuide("zh", "coordinator")).toContain("set_workflow");
    expect(sessionGuide("en", "coordinator")).toContain("set_workflow");
    expect(sessionGuide("zh", "shipherd")).toContain("set_workflow");
    expect(sessionGuide("en", "shipherd")).toContain("list_workflow_presets");
    for (const lang of ["zh", "en"] as const) expect(sessionGuide(lang, "ticket")).not.toContain("set_workflow");
  });
});

describe("session guide and the default model (BTL-311)", () => {
  it("never suggests opus by itself", () => {
    for (const lang of ["zh", "en"] as const) {
      for (const kind of ["ticket", "coordinator", "shipherd"] as const) expect(sessionGuide(lang, kind).toLowerCase()).not.toContain("opus");
    }
  });

  it("takes the models for subagents and child sessions from the setting", () => {
    for (const lang of ["zh", "en"] as const) {
      const sonnet = sessionGuide(lang, "coordinator", { defaultModel: "sonnet" });
      expect(sonnet.toLowerCase()).not.toContain("opus");
      expect(sonnet).toContain("sonnet");
      expect(sessionGuide(lang, "ticket", { defaultModel: "opus" })).toContain('model: "opus"');
      expect(sessionGuide(lang, "ticket", { defaultModel: "claude-opus-5-6" })).toContain('model: "opus"');
      expect(sessionGuide(lang, "coordinator", { defaultModel: "haiku" })).not.toContain("sonnet");
    }
  });
});

describe("acceptance criteria in the guide (BTL-318)", () => {
  it("tells ticket sessions to prove each criterion and coordinators to pass them, in both languages", () => {
    for (const lang of ["zh", "en"] as const) {
      const ticket = sessionGuide(lang, "ticket");
      expect(ticket).toContain("submit_evidence");
      expect(ticket).toContain("dod");
      expect(sessionGuide(lang, "coordinator")).toContain("edit_dod");
      expect(sessionGuide(lang, "shipherd")).not.toContain("edit_dod");
    }
  });
  it("lists a ticket's criteria with their ids, or nothing when it has none", () => {
    expect(dodGuideLines("zh", [])).toEqual([]);
    const [block] = dodGuideLines("en", [{ id: 3, text: "login works" }, { id: 4, text: "returns 200" }]);
    expect(block).toContain("[3] login works");
    expect(block).toContain("[4] returns 200");
  });
});
