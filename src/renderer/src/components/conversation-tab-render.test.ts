import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TASK_LIMIT } from "../../../shared/control";
import type { ConvMessage } from "../../../shared/conversation";
import type { InboxItemView } from "../../../shared/types";
import { resetClock } from "../availability-view";
import type { TimelineItem } from "../conversation-view";
import { S } from "../strings";
import { Composer, ConversationFeed, ConversationTab, runSend, SearchHits, SendBar } from "./ConversationTab";

const prefs = vi.hoisted(() => ({ split: false }));
vi.mock("../local-prefs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../local-prefs")>()),
  savedConvSplit: () => prefs.split,
}));

const NOW = new Date(2026, 10, 20, 15, 0).getTime();
const AT = new Date(2026, 10, 20, 14, 32).getTime();
const noop = () => {};

const msg = (id: number, over: Partial<ConvMessage> = {}): ConvMessage => ({
  id, rootSessionId: "r", sessionId: "s1", role: "assistant", text: `m${id}`, at: AT + id, qa: true, turnId: id, ...over,
});
const report = (id: number): InboxItemView => ({
  id, kind: "report", sessionId: "s1", role: "ticket", ticketKey: "T-1", featureId: null, repo: null,
  text: `汇报${id}`, options: [], context: null, reportKind: "done", answer: null, createdAt: AT, open: true, target: {} as never,
});
/** 文字是 label 的那个按钮的开标签（含属性）。 */
const buttonTag = (html: string, label: string): string => {
  const at = html.indexOf(`>${label}</button>`);
  if (at < 0) throw new Error(`no button ${label}`);
  return html.slice(html.lastIndexOf("<button", at), at + 1);
};
const isDisabled = (html: string, label: string) => /\sdisabled=""/.test(buttonTag(html, label));

describe("ConversationFeed", () => {
  const feed = (items: TimelineItem[], hasOlder = false) =>
    renderToStaticMarkup(createElement(ConversationFeed, { items, hasOlder, onOlder: noop, now: NOW }));

  it("renders every kind of item", () => {
    const html = feed([
      { kind: "msg", key: "m1", msg: msg(1, { role: "user", text: "改一下" }) },
      { kind: "msg", key: "m2", msg: msg(2, { text: "好的" }) },
      { kind: "sep", key: "s", at: AT, sessionId: "s2" },
      { kind: "report", key: "r1", report: report(1) },
    ]);
    expect(html).toMatch(/class="msg-u">你：(<!-- -->)?改一下/);
    expect(html).toMatch(/class="msg-a"[^>]*>.*好的/);
    expect(html).toContain('class="sep"');
    expect(html).toContain(S.conv.refreshSep(resetClock(AT, NOW)));
    expect(html).toContain("inbox-report");
    expect(html).toContain(S.inboxReportKinds.done);
    expect(html).toContain("汇报1");
  });

  it("assistant messages of the same turn show as one block", () => {
    const html = feed([
      { kind: "msg", key: "m1", msg: msg(1, { turnId: 5, text: "第一段" }) },
      { kind: "msg", key: "m2", msg: msg(2, { turnId: 5, text: "第二段" }) },
      { kind: "msg", key: "m3", msg: msg(3, { turnId: 6, text: "下一轮" }) },
    ]);
    expect(html.match(/class="msg-a"/g)).toHaveLength(2);
    expect(html).toMatch(/class="msg-a"[^>]*>(?:(?!class="msg-a").)*第一段(?:(?!class="msg-a").)*第二段/);
  });

  it("earlier button only when there are earlier pages", () => {
    expect(feed([{ kind: "msg", key: "m1", msg: msg(1) }], true)).toContain(`>${S.conv.older}</button>`);
    expect(feed([{ kind: "msg", key: "m1", msg: msg(1) }], false)).not.toContain(S.conv.older);
  });

  it("empty", () => {
    expect(feed([])).toContain(S.conv.empty);
  });

  it("a report-only feed (control conversation) lists the reports in the given order", () => {
    const html = feed([{ kind: "report", key: "r1", report: report(1) }, { kind: "report", key: "r2", report: report(2) }]);
    expect(html.indexOf("汇报1")).toBeLessThan(html.indexOf("汇报2"));
    expect(html).not.toContain(S.conv.empty);
  });
});

describe("Composer (BTL-242: the draft lives here, so typing does not re-render the timeline)", () => {
  const sink = () => {
    const log: string[] = [];
    return { log, set: { draft: (v: string) => log.push(`draft:${v}`), busy: (v: boolean) => log.push(`busy:${v}`), notice: (v: string | null) => log.push(`notice:${v}`) } };
  };

  it("starts with an empty draft and send disabled", () => {
    const html = renderToStaticMarkup(createElement(Composer, { resetKey: "s1", send: async () => ({ clear: true }) }));
    expect(html).toContain("<textarea");
    expect(isDisabled(html, S.conv.send)).toBe(true);
  });

  it("sends, then clears the draft when told to", async () => {
    const { log, set } = sink();
    const sent: string[] = [];
    await runSend({ draft: "问一句", busy: false }, async (t) => (sent.push(t), { clear: true }), set);
    expect(sent).toEqual(["问一句"]);
    expect(log).toEqual(["busy:true", "notice:null", "draft:", "busy:false"]);
  });

  it("keeps the draft and shows the notice when refused; stays quiet when the session changed meanwhile", async () => {
    const a = sink();
    await runSend({ draft: "改一下", busy: false }, async () => ({ clear: false, notice: "挡下了" }), a.set);
    expect(a.log).toEqual(["busy:true", "notice:null", "notice:挡下了", "busy:false"]);
    const b = sink();
    await runSend({ draft: "改一下", busy: false }, async () => ({ clear: false }), b.set);
    expect(b.log).toEqual(["busy:true", "notice:null", "busy:false"]);
  });

  it("does nothing for blank text or while busy", async () => {
    const { log, set } = sink();
    let calls = 0;
    const send = async () => (calls++, { clear: true });
    await runSend({ draft: "  ", busy: false }, send, set);
    await runSend({ draft: "问", busy: true }, send, set);
    expect([calls, log]).toEqual([0, []]);
  });
});

describe("SendBar", () => {
  const bar = (o: Partial<Parameters<typeof SendBar>[0]> = {}) =>
    renderToStaticMarkup(createElement(SendBar, { busy: false, notice: null, draft: "说一句", onDraft: noop, onSend: noop, ...o }));

  it("shows the notice", () => {
    expect(bar({ notice: "你在终端里打了半句，先发完或清掉" })).toContain("你在终端里打了半句，先发完或清掉");
  });

  it("send is disabled while busy and for blank text", () => {
    expect(isDisabled(bar(), S.conv.send)).toBe(false);
    expect(isDisabled(bar({ busy: true }), S.conv.send)).toBe(true);
    expect(isDisabled(bar({ draft: "  \n " }), S.conv.send)).toBe(true);
  });

  it("too long: send is disabled and the limit is shown", () => {
    expect(isDisabled(bar({ draft: "x".repeat(TASK_LIMIT) }), S.conv.send)).toBe(false);
    const over = bar({ draft: "x".repeat(TASK_LIMIT + 1) });
    expect(isDisabled(over, S.conv.send)).toBe(true);
    expect(over).toContain(S.conv.tooLong(TASK_LIMIT));
  });
});

describe("SearchHits", () => {
  const hits = (h: ConvMessage[] | null) => renderToStaticMarkup(createElement(SearchHits, { hits: h }));

  it("nothing searched yet: nothing", () => {
    expect(hits(null)).toBe("");
  });

  it("no matches", () => {
    expect(hits([])).toContain(S.conv.noMatch);
  });

  it("flat results; the user one says 你：", () => {
    const html = hits([msg(1, { role: "user", text: "先问" }), msg(2, { text: "再答" })]);
    expect(html).toMatch(/class="msg-u">(<!-- -->)?你：(<!-- -->)?先问/);
    expect(html).toMatch(/class="msg-a">再答/);
  });
});

describe("ConversationTab", () => {
  it("the footer (Shipherd replies) sits above the send bar", () => {
    const html = renderToStaticMarkup(createElement(ConversationTab, { rootSessionId: "r", sessions: [], footer: createElement("div", { className: "the-footer" }) }));
    expect(html).toContain("the-footer");
    expect(html.indexOf("the-footer")).toBeLessThan(html.indexOf("conv-input"));
  });

  // BTL-242 审查：草稿在 Composer 里，切换并排时树的形状一变 Composer 就重建、草稿丢了。两种都是同一个外壳，.conv 在同一格。
  it("side by side or not, the conversation sits in the same wrapper slot (the composer and its draft survive the toggle)", () => {
    const render = (split: boolean) => {
      prefs.split = split;
      return renderToStaticMarkup(createElement(ConversationTab, { rootSessionId: "r", sessions: [], renderTerminal: () => createElement("div", { className: "the-term" }) }));
    };
    try {
      expect(render(false)).toMatch(/^<div class="conv-shell"><div class="conv">/);
      expect(render(true)).toMatch(/^<div class="conv-split"><div class="conv-term"><div class="the-term"><\/div><\/div><div class="conv">/);
    } finally {
      prefs.split = false;
    }
  });
});
