import { describe, expect, it } from "vitest";
import type { LimitHit } from "../../shared/availability";
import { LimitReporter, type LimitSession } from "./limit-reporter";

const ticket = (id: string, over: Partial<LimitSession> = {}): LimitSession => ({
  id, title: `T ${id}`, ticketKey: id.toUpperCase(), featureId: 1, coordinator: false,
  target: { page: "ticket", key: id.toUpperCase(), sessionId: id }, ...over,
});

const hit = (over: Partial<LimitHit> = {}): LimitHit => ({ kind: "usage_limit", resetsAt: 10_000, message: "You've hit your weekly limit", ...over });
const blocked = (model: string | null = "opus") => ({ kind: "blocked" as const, model, scope: "model" as const });

function setup(sessions: LimitSession[] = [ticket("a"), ticket("b"), ticket("c")]) {
  let now = 1_000;
  const system: { title: string; body: string }[] = [];
  const mail: { to: string; body: string }[] = [];
  const reporter = new LimitReporter({
    session: (id) => sessions.find((s) => s.id === id) ?? null,
    controllerOf: (s) => (s.featureId === 1 && !s.coordinator ? "boss" : null),
    mail: (to, _featureId, body) => mail.push({ to, body }),
    system: (title, body) => system.push({ title, body }),
    text: {
      title: (all) => (all ? "stuck" : "switched"),
      blocked: (who, models, resetsAt) => `${who.join(",")} blocked on ${models.join(",")} until ${resetsAt}`,
      switched: (who, from, to) => `${who} ${from}>${to}`,
      account: "整个账号",
      unknownModel: "default",
    },
    now: () => now,
  });
  return { reporter, system, mail, at: (t: number) => void (now = t) };
}

describe("LimitReporter", () => {
  it("several sessions hitting the same limit: one system notification, one card, one letter each", () => {
    const { reporter, system, mail } = setup();
    reporter.report("a", hit(), blocked());
    reporter.report("b", hit(), blocked());
    reporter.report("c", hit({ resetsAt: 12_000 }), blocked("sonnet"));
    reporter.report("a", hit(), blocked());
    expect(system).toEqual([{ title: "stuck", body: "T a blocked on opus until 10000" }]);
    expect(reporter.card()).toMatchObject({ models: ["opus", "sonnet"], resetsAt: 12_000, sessions: [{ id: "a" }, { id: "b" }, { id: "c" }] });
    expect(mail.map((m) => m.to)).toEqual(["boss", "boss", "boss"]);
    expect(mail[1].body).toBe("T b blocked on opus until 10000");
    expect(reporter.covers("b")).toBe(true);
  });

  it("after the reset time the incident is over, and the next one notifies again", () => {
    const { reporter, system, at } = setup();
    reporter.report("a", hit(), blocked());
    at(10_001);
    expect(reporter.card()).toBeNull();
    expect(reporter.covers("a")).toBe(false);
    reporter.report("a", hit({ resetsAt: 20_000 }), blocked());
    expect(system).toHaveLength(2);
  });

  it("no reset time: the card stays for six hours", () => {
    const { reporter, at } = setup();
    reporter.report("a", hit({ resetsAt: null }), blocked(null));
    expect(reporter.card()).toMatchObject({ models: ["default"], resetsAt: null });
    at(1_000 + 6 * 3_600_000 + 1);
    expect(reporter.card()).toBeNull();
  });

  it("sessions that got going again drop off; an empty incident disappears", () => {
    const { reporter } = setup();
    reporter.report("a", hit(), blocked());
    reporter.report("b", hit(), blocked());
    reporter.resolved("a");
    expect(reporter.card()?.sessions.map((s) => s.id)).toEqual(["b"]);
    reporter.resolved("b");
    expect(reporter.card()).toBeNull();
  });

  it("switching a ticket session writes to the epic controller, without a system notification", () => {
    const { reporter, system, mail } = setup();
    reporter.report("a", hit(), { kind: "switched", from: "opus", to: "sonnet" });
    expect(mail).toEqual([{ to: "boss", body: "T a opus>sonnet" }]);
    expect(system).toEqual([]);
  });

  it("the epic controller's own limit is told to the user", () => {
    const { reporter, system, mail } = setup([ticket("boss", { ticketKey: null, title: "Epic", coordinator: true, target: { page: "feature", id: 1, sessionId: "boss" } })]);
    reporter.report("boss", hit(), { kind: "switched", from: "opus", to: "sonnet" });
    expect(system).toEqual([{ title: "switched", body: "Epic opus>sonnet" }]);
    expect(mail).toEqual([]);
  });

  it("ignored outcomes and unknown sessions do nothing", () => {
    const { reporter, system, mail } = setup();
    reporter.report("a", hit(), { kind: "ignored" });
    reporter.report("nope", hit(), blocked());
    expect([system, mail, reporter.card()]).toEqual([[], [], null]);
  });
});

describe("LimitReporter account-wide limit (BTL-312)", () => {
  it("says the whole account is out, not a model", () => {
    const r = new LimitReporter({
      session: () => ({ id: "a", title: "BTL-1", ticketKey: "BTL-1", featureId: null, coordinator: false, target: { page: "ticket", key: "BTL-1", sessionId: "a" } }),
      controllerOf: () => null, mail: () => {}, system: () => {}, now: () => 1,
      text: { title: () => "t", blocked: () => "b", switched: () => "s", unknownModel: "默认模型", account: "整个账号" },
    });
    r.report("a", { kind: "usage_limit", resetsAt: null, message: "limit" }, { kind: "blocked", model: "opus", scope: "account" });
    expect(r.card()?.models).toEqual(["整个账号"]);
  });
});
