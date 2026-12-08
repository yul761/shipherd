import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrAssessmentView, ReviewQueueItem } from "../../../shared/prereview";
import { S } from "../strings";
import { AllWorkBody } from "./AllWorkPage";
import { ReviewQueueList } from "./ReviewQueue";
import { TicketReviewBody } from "./TicketReview";
import { stubReviewLessons } from "../review-lessons-switch.testkit";

const noop = () => {};
const q = (prId: number, o: Partial<ReviewQueueItem> = {}): ReviewQueueItem => ({
  prId, ticketKey: "T-1", url: `u${prId}`, number: prId, title: `PR ${prId}`, repoSlug: "o/app", risk: "high", ready: false,
  missing: [{ key: "evidence", state: "fail", detail: "" }], openedAt: 1, ...o,
});
const html = (items: ReviewQueueItem[] | null) => renderToStaticMarkup(createElement(ReviewQueueList, { items, onOpenTicket: noop }));

describe("ReviewQueueList (待 review，全部工作页的「更多」里)", () => {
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
    expect(h).toContain(S.rv.missing(S.rv.cond.evidence));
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

describe("AllWorkBody more section", () => {
  const props = { board: null, features: [], tickets: [], unclaimedCount: 0, now: 0, onNewTicket: noop, onNewFeature: noop, onGo: noop, onOpenTicket: noop };
  it("has the review queue next to stacks and intake when opened", () => {
    // focusMore 打开「更多」；静态渲染里队列还没取到数据，只有标题。
    const h = renderToStaticMarkup(createElement(AllWorkBody, { ...props, focusMore: "stacks" }));
    expect(h).toContain('data-testid="review-queue"');
    expect(h).toContain(S.rv.queueTitle);
  });
});

describe("review with pre-review switched off (BTL-308)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const pr = (o: Partial<PrAssessmentView> = {}): PrAssessmentView => ({
    prId: 7, url: "u7", number: 7, title: "PR 7", target: null, state: "open", draft: false,
    readiness: {
      ready: false, headSha: null, computedAt: 1,
      conditions: [{ key: "pre_review", state: "fail", detail: "" }, { key: "checks", state: "pass", detail: "" }],
      missing: [{ key: "pre_review", state: "fail", detail: "" }],
    },
    risk: null, preReview: null, brief: null, preReviewEnabled: false, canPost: false, ...o,
  }) as PrAssessmentView;
  const ticket = () => renderToStaticMarkup(createElement(TicketReviewBody, { view: { ticketKey: "T-1", prs: [pr()], branches: [] } }));

  it("the ticket's Review tab has no pre-review section, re-run button, off note, pre-review condition, evidence or brief; readiness and risk stay", () => {
    stubReviewLessons(false);
    const h = ticket();
    expect(h).not.toContain('data-testid="review-rerun"');
    expect(h).not.toContain(S.rv.off);
    expect(h).not.toContain(`<h5>${S.rv.preReview}`);
    expect(h).not.toContain(S.rv.preReviewNone);
    expect(h).not.toContain(`${S.rv.cond.pre_review}${S.rv.colon}`);
    expect(h).toContain(`${S.rv.cond.checks}${S.rv.colon}`);
    expect(h).toContain(`<h5>${S.rv.readiness}</h5>`);
    expect(h).toContain(`<h5>${S.rv.risk}</h5>`);
    // 简报、证据都出自一次预审：预审停用时没有它们，也没有「重新生成简报」。
    expect(h).not.toContain(`<h5>${S.rv.brief}</h5>`);
    expect(h).not.toContain('data-testid="review-regenerate"');
  });

  it("with the switch on the Review tab is as before", () => {
    stubReviewLessons(true);
    const h = ticket();
    expect(h).toContain('data-testid="review-rerun"');
    expect(h).toContain(S.rv.off);
    expect(h).toContain(S.rv.preReviewNone);
    expect(h).toContain(`${S.rv.cond.pre_review}${S.rv.colon}`);
    expect(h).toContain(`<h5>${S.rv.brief}</h5>`);
    expect(h).toContain('data-testid="review-regenerate"');
  });

  it("the review queue does not list pre-review as missing", () => {
    const item = q(53, { missing: [{ key: "pre_review", state: "fail", detail: "" }, { key: "evidence", state: "fail", detail: "" }] });
    stubReviewLessons(false);
    expect(html([item])).toContain(S.rv.missing(S.rv.cond.evidence));
    stubReviewLessons(true);
    expect(html([item])).toContain(S.rv.missing(`${S.rv.cond.pre_review}, ${S.rv.cond.evidence}`));
  });
});
