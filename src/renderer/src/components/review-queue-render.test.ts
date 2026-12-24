import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ReviewQueueItem } from "../../../shared/assess";
import { S } from "../strings";
import { HomeBody } from "./HomePage";
import { ReviewQueueList } from "./ReviewQueue";

const noop = () => {};
const q = (prId: number, o: Partial<ReviewQueueItem> = {}): ReviewQueueItem => ({
  prId, ticketKey: "T-1", url: `u${prId}`, number: prId, title: `PR ${prId}`, repoSlug: "o/app", risk: "high", ready: false,
  missing: [{ key: "checks", state: "fail", detail: "" }], openedAt: 1, ...o,
});
const html = (items: ReviewQueueItem[] | null) => renderToStaticMarkup(createElement(ReviewQueueList, { items, onOpenTicket: noop }));

describe("ReviewQueueList (待 review，首页的「更多」里)", () => {
  it("one row per PR with repo#number, ticket, risk and readiness badges, missing conditions", () => {
    const h = html([q(51, { ready: true, missing: [] }), q(52)]);
    expect(h).toContain('data-testid="review-queue"');
    expect(h).toContain('data-testid="review-queue-51"');
    expect(h).toContain('data-testid="review-queue-52"');
    expect(h).toContain("o/app#51");
    expect(h).toContain(">T-1</button>");
    expect(h).toContain(S.rv.ready);
    expect(h).toContain(S.rv.notReady);
    expect(h).toContain(S.rv.riskBadge(S.rv.level.high));
    expect(h).toContain(S.rv.missing(S.rv.cond.checks));
  });
  it("before the queue is read: heading only, no rows and no empty note", () => {
    const h = html(null);
    expect(h).toContain(S.rv.queueTitle);
    expect(h).not.toContain(S.rv.queueNone);
    expect(h).not.toContain("<table");
  });
  it("says so when nothing waits for review", () => {
    const h = html([]);
    expect(h).toContain(S.rv.queueNone);
    expect(h).not.toContain("<table");
  });
});

describe("the home page's more section", () => {
  const props = {
    board: null, error: null, noWork: false, firstRun: null, ctx: { features: new Map(), tickets: new Map() }, now: 0, nowView: null, liveTickets: new Set<string>(),
    features: [], tickets: [], unclaimedCount: 0, onRetry: noop, onFix: noop, onOpen: noop, onGo: noop, onOpenTicket: noop, onChanged: noop, onResumeSetup: noop, onNewTicket: noop, onNewFeature: noop,
  };
  it("has the review queue next to stacks when opened", () => {
    // focusMore 打开「更多」；静态渲染里队列还没取到数据，只有标题。
    const h = renderToStaticMarkup(createElement(HomeBody, { ...props, focusMore: "stacks" }));
    expect(h).toContain('data-testid="review-queue"');
    expect(h).toContain(S.rv.queueTitle);
  });
});
