import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getCompanyEvents } from "../src/state";
import { LIFETIME, MAX_SUBSCRIPTIONS, type NewSubscription } from "../src/state/company-events";

// Step 15, prompt 4: the company's object, which holds the subscriptions. No database.

const id = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
const company = (orgId = id("company")) => getCompanyEvents({ orgId, userId: "any", requestId: "test" });
const URL_1 = "https://a.app.com/";
const wanted = (over: Partial<NewSubscription> = {}): NewSubscription => ({ id: "s1", userId: "ada", name: "order.created", url: URL_1, secret: "secret-1", lifetimeMs: LIFETIME.max, startAfter: 0, ...over });
async function subscribed(stub = company(), over: Partial<NewSubscription> = {}) {
  const w = wanted(over);
  await stub.markVerified(w.userId, w.url);
  const saved = await stub.subscribe(w);
  if (!saved.ok) throw new Error(saved.problem);
  return { stub, saved };
}
const events = (...numbers: number[]) => numbers.map((no) => ({ no, name: "order.created" }));
const age = (stub: ReturnType<typeof company>, ms: number) => runInDurableObject(stub, (_, state) => { state.storage.sql.exec("UPDATE subscriptions SET expires_at = expires_at - ?", ms); });

describe("subscriptions", () => {
  it("are kept per company", async () => {
    const { stub } = await subscribed();
    expect(await stub.readFrom()).toBe(0);
    expect(await company().readFrom()).toBeNull();
  });

  it("need an address that said yes to this same person", async () => {
    const { stub } = await subscribed();
    expect(await stub.subscribe(wanted({ id: "s2", userId: "ben" }))).toEqual({ ok: false, problem: "not_verified" });
    expect((await stub.check("s2", "ben", URL_1)).verified).toBe(false);
    expect((await stub.check("s1", "ada", URL_1)).verified).toBe(true);
  });

  it("can only be ended by their owner", async () => {
    const { stub } = await subscribed();
    expect(await stub.unsubscribe("s1", "ben")).toBe(false);
    expect(await stub.unsubscribe("s1", "ada")).toBe(true);
    expect(await stub.readFrom()).toBeNull();
  });

  it("have a limit for each person, and renewing still works at the limit", async () => {
    const stub = company();
    for (let i = 0; i < MAX_SUBSCRIPTIONS.perUser; i++) await subscribed(stub, { id: `s${i}` });
    expect(await stub.subscribe(wanted({ id: "one-more" }))).toEqual({ ok: false, problem: "too_many", max: 10 });
    expect(await stub.subscribe(wanted({ id: "s3" }))).toMatchObject({ ok: true, created: false });
    expect((await subscribed(stub, { id: "bens", userId: "ben" })).saved.ok).toBe(true);
  });

  it("live for 5 minutes to 24 hours, and are gone after that, even if nobody calls", async () => {
    const left = async (lifetimeMs: number) => Date.parse(((await subscribed(company(), { lifetimeMs })).saved as { expiresAt: string }).expiresAt) - Date.now();
    expect(await left(1)).toBeGreaterThan(LIFETIME.min - 5000);
    expect(await left(1e12)).toBeLessThanOrEqual(LIFETIME.max);

    const { stub } = await subscribed();
    await stub.plan(events(1), 1);
    await age(stub, LIFETIME.max);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const rows = await runInDurableObject(stub, (_, state) => state.storage.sql.exec<{ n: number }>("SELECT (SELECT count(*) FROM subscriptions) + (SELECT count(*) FROM deliveries) AS n").one().n);
    expect(rows).toBe(0);
  });

  it("survive when the object is removed from memory", async () => {
    const { stub } = await subscribed();
    await evictDurableObject(stub);
    expect(await stub.readFrom()).toBe(0);
  });
});

describe("who gets which event", () => {
  it("only their kind, only after their starting point, and each one once", async () => {
    const { stub } = await subscribed(company(), { startAfter: 2 });
    const mixed = [...events(1, 2, 3), { no: 4, name: "sales.threshold_reached" }, ...events(5)];
    const planned = await stub.plan(mixed, 5);
    expect(planned).toHaveLength(2);
    await stub.markQueued(planned.map((p) => p.messageId));
    expect(await stub.plan(mixed, 5)).toEqual([]);
    expect(await stub.readFrom()).toBe(5);
  });

  it("a message that never reached the queue is given out again, with the same ID", async () => {
    const { stub } = await subscribed();
    const first = await stub.plan(events(1, 2), 2);
    await stub.markQueued([first[0]!.messageId]);
    expect(await stub.plan([], 2)).toEqual([first[1]]);
  });

  it("the position an app may remember never passes an event that is still on its way", async () => {
    const { stub } = await subscribed();
    const [one, two, three] = (await stub.plan(events(1, 2, 3), 3)).map((p) => p.messageId);
    const position = async () => { const r = await stub.subscribe(wanted()); return r.ok && r.position; };
    expect(await position()).toBe(0);
    await stub.recordTry(two!, null, true); // the second arrives first
    expect(await position()).toBe(0);
    await stub.recordTry(one!, null, true);
    expect(await position()).toBe(2);
    await stub.giveUp(three!);
    expect(await position()).toBe(3);
  });

  it("a message that has arrived, or belongs to someone else, opens nothing", async () => {
    const { stub } = await subscribed();
    const [planned] = await stub.plan(events(1), 1);
    expect(await stub.openDelivery(planned!.messageId, "ben")).toBeNull();
    expect(await stub.openDelivery(planned!.messageId, "ada")).toMatchObject({ eventNo: 1, url: URL_1 });
    await stub.recordTry(planned!.messageId, null, true);
    expect(await stub.openDelivery(planned!.messageId, "ada")).toBeNull();
  });

  it("signs with both secrets for a while after the app changes its secret", async () => {
    const { stub } = await subscribed();
    const [planned] = await stub.plan(events(1), 1);
    await stub.subscribe(wanted({ secret: "secret-2" }));
    expect((await stub.openDelivery(planned!.messageId, "ada"))?.secrets).toEqual(["secret-2", "secret-1"]);
    await runInDurableObject(stub, (_, state) => { state.storage.sql.exec("UPDATE subscriptions SET old_secret_until = 1"); });
    expect((await stub.openDelivery(planned!.messageId, "ada"))?.secrets).toEqual(["secret-2"]);
  });

  it("removing a person removes only their subscriptions", async () => {
    const { stub } = await subscribed();
    await subscribed(stub, { id: "bens", userId: "ben" });
    await stub.removeUser("ada");
    expect((await stub.plan(events(1), 1)).map((p) => p.userId)).toEqual(["ben"]);
    expect((await stub.check("s1", "ada", URL_1)).verified).toBe(false);
  });
});
