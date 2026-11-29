import { describe, expect, it } from "vitest";
import { parseControlRequest } from "../../shared/control";
import type { Session } from "../../shared/types";
import { openBrainDb } from "../brain/brain-db";
import { BrainService, type BrainServiceDeps } from "../brain/brain-service";
import { BrainStore } from "../brain/brain-store";
import { controlHandler, type ControlHandlerDeps } from "./control-handler";

const session = (id: string, o: Partial<Session> = {}): Session => ({
  id, ticketKey: null, cwd: "/w", origin: "shipherd", gitBranch: null, firstPrompt: null, lastActivityAt: null, waitingForInput: false, replacedBy: null,
  dismissed: false, createdAt: 1, repoId: null, coordinator: false, spawnedBy: null, featureId: null, fixesSession: null, model: null, shipherd: false, lessonRunId: null, ...o,
});

describe("brain_remember control request (BTL-280 step 2)", () => {
  it("parses for every scope and refuses empty, too long or status entries without cutting them", () => {
    for (const base of [{ ticketKey: "A-1" }, { featureId: 7 }, { shipherd: true }]) {
      expect(parseControlRequest({ v: 1, ...base, from: "s", op: "brain_remember", text: "用 pnpm", scope: "global", kind: "convention" })).toEqual({
        v: 1, ...base, from: "s", op: "brain_remember", text: "用 pnpm", scope: "global", kind: "convention",
      });
    }
    const bad = (o: object) => parseControlRequest({ v: 1, ticketKey: "A-1", from: "s", op: "brain_remember", text: "x", scope: "ticket", ...o });
    expect(bad({})).toMatchObject({ op: "brain_remember" });
    expect(bad({ text: "  " })).toBeNull();
    expect(bad({ text: "x".repeat(501) })).toBeNull();
    expect(bad({ scope: "" })).toBeNull();
    expect(bad({ scope: "x".repeat(201) })).toBeNull();
    expect(bad({ kind: "status" })).toBeNull();
    expect(bad({ kind: "nope" })).toBeNull();
  });

  /** 真的账本和 BrainService（不是替身）：一个 ticket（A-1，epic 7）、一个 epic 总控、一个全局总控。 */
  function setup(withBrain = true) {
    const heads: Record<string, Session> = {
      a1: session("a1", { ticketKey: "A-1", featureId: 7 }),
      lead: session("lead", { featureId: 7, coordinator: true }),
      boss: session("boss", { shipherd: true }),
    };
    const db = openBrainDb(":memory:");
    const store = new BrainStore(db, () => 5);
    store.upsertScope({ scope: "global", kind: "global", label: null, productIds: [], epicId: null, ticketStatus: null });
    store.upsertScope({ scope: "epic:7", kind: "epic", label: "Auth", productIds: [], epicId: 7, ticketStatus: null });
    store.upsertScope({ scope: "ticket:A-1", kind: "ticket", label: "A-1 login", productIds: [], epicId: 7, ticketStatus: "active" });
    const brain = new BrainService({
      store, head: (id: string) => (heads[id] ? { id, ticketKey: heads[id].ticketKey, featureId: heads[id].featureId } : null), ticketFeature: () => 7, now: () => 5, log: () => undefined,
    } as unknown as BrainServiceDeps);
    const handle = controlHandler({
      tickets: { get: (key: string) => ({ key, archivedAt: key === "OLD-1" ? 5 : null }) } as unknown as ControlHandlerDeps["tickets"],
      features: { get: (id: number) => ({ id, archivedAt: null }), list: () => [] } as unknown as ControlHandlerDeps["features"],
      ticketService: {} as never, sessionService: {} as never,
      sessions: { head: (id: string) => heads[id] ?? null } as unknown as ControlHandlerDeps["sessions"],
      kill: () => undefined, screenNeedsUser: () => false, submit: async () => "sent", notify: () => undefined,
      ...(withBrain && { brain }),
    });
    return { handle, store };
  }

  it("stores what the caller's own session asks for, at the layer it may write", async () => {
    const { handle, store } = setup();
    expect(await handle({ v: 1, ticketKey: "A-1", from: "a1", op: "brain_remember", text: "接口用 snake_case", scope: "epic", kind: "convention" })).toMatchObject({
      ok: true, value: { scope: "epic:7", label: "Auth" },
    });
    expect(store.active("epic:7")).toMatchObject([{ text: "接口用 snake_case", kind: "convention", sourceSession: "a1", sourceTicket: "A-1", origin: "brain" }]);
    expect(await handle({ v: 1, ticketKey: "A-1", from: "a1", op: "brain_remember", text: "接口用 snake_case", scope: "epic:7" })).toMatchObject({ ok: true, value: { duplicate: true } });
    expect(await handle({ v: 1, featureId: 7, from: "lead", op: "brain_remember", text: "全局约定", scope: "global" })).toMatchObject({ ok: true, value: { scope: "global" } });
    expect(await handle({ v: 1, shipherd: true, from: "boss", op: "brain_remember", text: "给 A-1", scope: "ticket:A-1" })).toMatchObject({ ok: true, value: { scope: "ticket:A-1" } });
  });

  it("refuses another scope's session, archived tickets, a layer the caller may not write, and says so when the ledger is off", async () => {
    const { handle, store } = setup();
    const r = (o: object) => handle({ v: 1, ticketKey: "A-1", from: "a1", op: "brain_remember", text: "x", scope: "ticket", ...o } as never);
    expect(await r({ from: null })).toMatchObject({ ok: false });
    expect(await r({ from: "lead" })).toMatchObject({ ok: false });
    expect(await handle({ v: 1, featureId: 7, from: "a1", op: "brain_remember", text: "x", scope: "global" })).toMatchObject({ ok: false });
    expect(await handle({ v: 1, ticketKey: "OLD-1", from: "a1", op: "brain_remember", text: "x", scope: "ticket" })).toMatchObject({ ok: false });
    const refused = await r({ scope: "global" });
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(refused)).toContain("global");
    expect(store.count()).toBe(0);
    expect(await setup(false).handle({ v: 1, ticketKey: "A-1", from: "a1", op: "brain_remember", text: "x", scope: "ticket" })).toMatchObject({ ok: false });
  });
});
