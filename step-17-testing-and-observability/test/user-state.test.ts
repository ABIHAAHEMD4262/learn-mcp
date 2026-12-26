import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getUserState } from "../src/state";
import { DRAFT_LIFETIME_MS } from "../src/state/user-state";
import type { TenantContext } from "../src/tenant";

// Step 11: the UserState Durable Object. These tests need no database. Each one uses its own made-up
// company and user, because tests that share a user share an object.

function tenant(orgId: string, userId: string): TenantContext {
  return { orgId, userId, role: "member", tier: "shared", requestId: crypto.randomUUID() };
}
const id = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;

describe("who shares an object", () => {
  it("the same user ID in two companies never shares one", async () => {
    const user = id("user");
    const inA = tenant(id("company-a"), user);
    const inB = tenant(id("company-b"), user);
    expect(getUserState(inA).id.equals(getUserState(inB).id)).toBe(false);

    await getUserState(inA).addToDraft({ customer: "Only In A", items: [{ product: "Soap", quantity: 2 }] });
    expect(await getUserState(inB).viewDraft()).toBeNull();

    await getUserState(inB).addToDraft({ customer: "Only In B", items: [{ product: "Mop", quantity: 1 }] });
    expect((await getUserState(inA).viewDraft())?.customer).toBe("Only In A");
    expect((await getUserState(inB).viewDraft())?.lines).toEqual([{ product: "Mop", quantity: 1 }]);
  });

  it("two users in one company never share one", async () => {
    const company = id("company");
    const ada = tenant(company, id("ada"));
    const ben = tenant(company, id("ben"));
    await getUserState(ada).addToDraft({ items: [{ product: "Soap", quantity: 2 }] });
    expect(await getUserState(ben).viewDraft()).toBeNull();
  });

  it("the same user in the same company always reaches the same one, with a new request, role or tier", async () => {
    const first = tenant(id("company"), id("user"));
    const later: TenantContext = { ...first, role: "admin", tier: "enterprise", requestId: crypto.randomUUID() };
    await getUserState(first).addToDraft({ items: [{ product: "Soap", quantity: 2 }] });
    expect((await getUserState(later).viewDraft())?.lines).toEqual([{ product: "Soap", quantity: 2 }]);
  });

  it("an ID that could be split two ways is refused, not guessed", () => {
    expect(() => getUserState(tenant("a:user:b", "c"))).toThrow(/can't contain ":"/);
    expect(() => getUserState(tenant("", "c"))).toThrow(/can't be empty/);
  });
});

describe("what the object stores", () => {
  it("keeps the draft when the object is removed from memory", async () => {
    const stub = getUserState(tenant(id("company"), id("user")));
    await stub.addToDraft({ customer: "Acme", items: [{ product: "Soap", quantity: 2 }] });
    const before = await stub.viewDraft();
    await evictDurableObject(stub);
    expect(await stub.viewDraft()).toEqual(before);
  });

  it("builds one draft over several calls; a repeated product replaces its quantity", async () => {
    const stub = getUserState(tenant(id("company"), id("user")));
    await stub.addToDraft({ customer: "Acme", items: [{ product: "Soap", quantity: 2 }] });
    const first = await stub.viewDraft();
    await stub.addToDraft({ orderDate: "2026-12-01", items: [{ product: "SOAP", quantity: 5 }, { product: "Mop", quantity: 1 }] });
    const draft = await stub.viewDraft();
    expect(draft).toMatchObject({
      draftId: first?.draftId,
      customer: "Acme",
      orderDate: "2026-12-01",
      lines: [{ product: "SOAP", quantity: 5 }, { product: "Mop", quantity: 1 }],
    });
  });

  it("refuses a change that makes the draft too long, and keeps none of it", async () => {
    const stub = getUserState(tenant(id("company"), id("user")));
    const items = Array.from({ length: 50 }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    expect((await stub.addToDraft({ items })).ok).toBe(true);
    expect(await stub.addToDraft({ customer: "Acme", items: [{ product: "One more", quantity: 1 }] })).toEqual({ ok: false, problem: "too_many_lines" });
    const draft = await stub.viewDraft();
    expect(draft?.lines).toHaveLength(50);
    expect(draft?.customer).toBeNull();
  });

  it("uses SQLite storage", async () => {
    const stub = getUserState(tenant(id("company"), id("user")));
    const tables = await runInDurableObject(stub, (_, state) =>
      state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name),
    );
    expect(tables).toEqual(expect.arrayContaining(["draft", "draft_lines"]));
  });
});

describe("the alarm", () => {
  const HOUR = 60 * 60 * 1000;
  const newDraft = async () => {
    const stub = getUserState(tenant(id("company"), id("user")));
    await stub.addToDraft({ customer: "Acme", items: [{ product: "Soap", quantity: 2 }] });
    return stub;
  };
  // Makes the draft look `ms` older, instead of waiting for real time to pass.
  const age = (stub: Awaited<ReturnType<typeof newDraft>>, ms: number) =>
    runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("UPDATE draft SET updated_at = updated_at - ?", ms);
    });
  const alarmIn = (stub: Awaited<ReturnType<typeof newDraft>>) =>
    runInDurableObject(stub, async (_, state) => {
      const at = await state.storage.getAlarm();
      return at === null ? null : at - Date.now();
    });

  it("is set 24 hours ahead by a change, and moved by the next one", async () => {
    expect(DRAFT_LIFETIME_MS).toBe(24 * HOUR);
    const stub = await newDraft();
    const first = await alarmIn(stub);
    expect(first).toBeGreaterThan(24 * HOUR - 60_000);
    expect(first).toBeLessThanOrEqual(24 * HOUR);

    await runInDurableObject(stub, (_, state) => state.storage.setAlarm(Date.now() + HOUR));
    await stub.addToDraft({ items: [{ product: "Mop", quantity: 1 }] });
    expect(await alarmIn(stub)).toBeGreaterThan(24 * HOUR - 60_000);
  });

  it("clears a draft left for 24 hours, even after the object left memory, and isn't set again", async () => {
    const stub = await newDraft();
    await age(stub, 24 * HOUR);
    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true); // true: there was an alarm to run
    expect(await stub.viewDraft()).toBeNull();
    expect(await alarmIn(stub)).toBeNull();
  });

  it("keeps a draft that was touched since, and rings again when its 24 hours are up", async () => {
    const stub = await newDraft();
    await age(stub, 23 * HOUR);
    await runDurableObjectAlarm(stub);
    expect((await stub.viewDraft())?.customer).toBe("Acme");
    const next = await alarmIn(stub);
    expect(next).toBeGreaterThan(HOUR - 60_000);
    expect(next).toBeLessThanOrEqual(HOUR);
  });

  it("starts 24 new hours when a submit begins, so it can't clear a draft that is being saved", async () => {
    const stub = await newDraft();
    await age(stub, 24 * HOUR);
    expect((await stub.beginSubmit()).ok).toBe(true);
    await runDurableObjectAlarm(stub);
    expect(await stub.viewDraft()).toMatchObject({ customer: "Acme", submitStarted: true });
  });

  it("does nothing when the draft is already gone, and never touches the write count", async () => {
    const stub = await newDraft();
    await stub.countWrite();
    await stub.clearDraft();
    await runDurableObjectAlarm(stub);
    expect(await stub.viewDraft()).toBeNull();
    const counted = await runInDurableObject(stub, (_, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM write_calls").one().n);
    expect(counted).toBe(1);
  });

  it("looking at a draft doesn't keep it alive", async () => {
    const stub = await newDraft();
    await age(stub, 24 * HOUR);
    await stub.viewDraft();
    await runDurableObjectAlarm(stub);
    expect(await stub.viewDraft()).toBeNull();
  });
});
