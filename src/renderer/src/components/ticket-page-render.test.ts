import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCollapsed } from "../local-prefs";
import { S } from "../strings";
import { TicketPrRows } from "./PrStages";
import { TicketDodBody } from "./TicketDod";
import { TicketPrBody } from "./TicketPr";
import { TicketRecords, TicketRecordsBody } from "./TicketRecords";
import type { HandoffRecord } from "../../../shared/types";
import type { DodItemStatus } from "../../../shared/dod";
import type { EvidenceItem } from "../../../shared/evidence";

describe("TicketPrBody", () => {
  // 「阶段」的开合读写 localStorage：给一个内存里的。
  const store = new Map<string, string>();
  beforeEach(() => vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
  }));
  afterEach(() => { store.clear(); vi.unstubAllGlobals(); });
  const render = () => renderToStaticMarkup(
    createElement(TicketPrBody, { ticketKey: "BTL-1", summary: "SUMMARY", stages: createElement(TicketPrRows, { rows: [] }), review: "REVIEW", comments: "COMMENTS" }),
  );
  it("the six stages start collapsed (BTL-244); review and comments stay open", () => {
    const html = render();
    expect(html).toContain(S.lay.prSecStages);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain(S.prNoRepos);
    // 收起时小标题旁说走到哪了；展开后格子自己说，不再重复。
    expect(html).toContain("SUMMARY");
    expect(html).toContain("REVIEW");
    expect(html).toContain("COMMENTS");
  });
  it("stacks stages, review and comments under their own headings", () => {
    setCollapsed("ticket-pr-stages:BTL-1", false, true);
    const html = render();
    expect(html).toContain(`${S.lay.prSecStages}</button></h3>`);
    expect(html).not.toContain("SUMMARY");
    expect(html).toContain(`<h3>${S.lay.prSecReview}</h3>`);
    expect(html).toContain(`<h3>${S.lay.prSecComments}</h3>`);
    expect(S.lay.prSecStages).toBe("阶段");
    expect(S.lay.prSecReview).toBe("CI · review · 风险 · 就绪");
    expect(S.lay.prSecComments).toBe("未处理的评论");
    expect(html.indexOf(S.lay.prSecStages)).toBeLessThan(html.indexOf("REVIEW"));
    expect(html.indexOf("REVIEW")).toBeLessThan(html.indexOf("COMMENTS"));
  });
  it("with no PR the stages part says so instead of throwing", () => {
    setCollapsed("ticket-pr-stages:BTL-1", false, true);
    expect(render()).toContain(S.prNoRepos);
  });
});

describe("TicketRecords", () => {
  const store = new Map<string, string>();
  beforeEach(() => vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
  }));
  afterEach(() => { store.clear(); vi.unstubAllGlobals(); });
  const record = (id: number, done: string) => ({
    id, ticketKey: "BTL-1", sessionId: null, sourceRef: null, createdAt: 0, trigger: "command", degraded: false, rawText: null,
    payload: { done_today: [done], next_steps: [], blockers: [], open_questions: [] },
  } as unknown as HandoffRecord);

  it("starts collapsed", () => {
    const html = renderToStaticMarkup(createElement(TicketRecords, { ticketKey: "BTL-1" }));
    expect(html).toContain(S.lay.logTitle);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain(S.lay.logMemory);
  });
  const body = (history: HandoffRecord[]) => renderToStaticMarkup(createElement(TicketRecordsBody, { history, memory: "MEMORY" }));
  it("lists only the earlier statuses: the latest one is already on the overview", () => {
    const html = body([record(2, "newest"), record(1, "older")]);
    expect(html).toContain(`>${S.lay.logHandoffs}<`);
    expect(html).toContain("older");
    expect(html).not.toContain("newest");
    expect(html.indexOf(S.lay.logHandoffs)).toBeLessThan(html.indexOf("MEMORY"));
  });
  it("has no status section when there is nothing earlier", () => {
    for (const history of [[], [record(1, "only")]]) {
      const html = body(history);
      expect(html).not.toContain(S.lay.logHandoffs);
      expect(html).toContain(`>${S.lay.logMemory}<`);
    }
  });
});

describe("TicketDodBody (BTL-318)", () => {
  const ev = (o: Partial<EvidenceItem> & { id: number }): EvidenceItem => ({
    prId: null, ticketKey: "BTL-1", sessionId: "s", target: { repoSlug: "o/a", branch: "b", headSha: "h" }, kind: "check", category: "test",
    name: "n", command: null, claimed: "pass", summary: "OUTPUT", createdAt: 1, dodId: 1, image: null, ...o,
  });
  const item = (o: Partial<DodItemStatus> & { id: number }): DodItemStatus => ({ text: `item ${o.id}`, updatedAt: 1, met: false, stale: false, evidence: [], noPr: [], ...o });
  const render = (items: DodItemStatus[]) => renderToStaticMarkup(createElement(TicketDodBody, {
    view: { items, met: items.filter((i) => i.met).length, total: items.length }, onEdit: async () => {}, loadImage: async () => null,
  }));

  it("lists every criterion with whether it has evidence, its screenshots and its outputs", () => {
    const html = render([
      item({ id: 1, met: true, evidence: [ev({ id: 10, kind: "ui", image: "a.png", name: "shot.png", claimed: null }), ev({ id: 11, name: "api check", command: "curl /x" })] }),
      item({ id: 2 }),
      item({ id: 3, stale: true }),
    ]);
    expect(html).toContain(S.dod.count(1, 3));
    expect(html).toContain(S.dod.has);
    expect(html).toContain(S.dod.none);
    expect(html).toContain(S.dod.stale);
    expect(html).toContain("shot.png");
    expect(html).toContain("<details");
    expect(html).toContain("OUTPUT");
    expect(html).toContain("curl /x");
    expect(html.indexOf("item 1")).toBeLessThan(html.indexOf("item 2"));
  });
  it("says which repository has no PR yet, and marks a check that did not pass (BTL-323)", () => {
    const html = render([item({ id: 1, met: true, noPr: ["o/api"], evidence: [ev({ id: 10 }), ev({ id: 11, claimed: "fail" })] })]);
    expect(html).toContain(S.dod.noPr("o/api"));
    expect(html.split(S.dod.failed)).toHaveLength(2);
    const plain = render([item({ id: 1, met: true, evidence: [ev({ id: 10 })] })]);
    expect(plain).not.toContain("dod-nopr");
    expect(plain).not.toContain(S.dod.failed);
  });
  it("still offers to add criteria when there are none", () => {
    const html = render([]);
    expect(html).toContain(S.dod.empty);
    expect(html).toContain("<textarea");
  });
});
