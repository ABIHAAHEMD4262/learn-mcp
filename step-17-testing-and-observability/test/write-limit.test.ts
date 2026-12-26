import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { getUserState } from "../src/state";
import { WRITE_LIMIT } from "../src/state/user-state";
import type { TenantContext } from "../src/tenant";
import { addMember, call, createUser, ensureCompany, mintToken, rpc } from "./helpers";

// Step 11, prompt 5: at most 20 write-tool calls per user in any 60 seconds. No test here needs
// Neon: the calls are refused before they reach it, or only touch the draft.

const id = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
function tenant(orgId = id("company"), userId = id("user")): TenantContext {
  return { orgId, userId, role: "admin", tier: "shared", requestId: "test" };
}

// Makes the calls already counted look `ms` older, instead of waiting for real time to pass.
const age = (stub: ReturnType<typeof getUserState>, ms: number) =>
  runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("UPDATE write_calls SET called_at = called_at - ?", ms);
  });

async function useUp(stub: ReturnType<typeof getUserState>): Promise<void> {
  for (let i = 0; i < WRITE_LIMIT.calls; i++) expect((await stub.countWrite()).allowed).toBe(true);
}

describe("the count", () => {
  it("is 20 calls in 60 seconds", () => {
    expect(WRITE_LIMIT).toEqual({ calls: 20, windowMs: 60_000 });
  });

  it("lets exactly 20 of 50 truly simultaneous calls through", async () => {
    const stub = getUserState(tenant());
    // All 50 are sent before any answer is awaited.
    const results = await Promise.all(Array.from({ length: 50 }, () => stub.countWrite()));
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
    for (const r of results) {
      if (r.allowed) continue;
      expect(r.retryAfterSeconds).toBeGreaterThan(0);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("frees a place when a call is 60 seconds old, and says how long that will take", async () => {
    const stub = getUserState(tenant());
    expect((await stub.countWrite()).allowed).toBe(true);
    await age(stub, 45_000); // one old call, then 19 new ones
    for (let i = 0; i < 19; i++) expect((await stub.countWrite()).allowed).toBe(true);

    const refused = await stub.countWrite();
    if (refused.allowed) throw new Error("The 21st call was allowed.");
    expect(refused.retryAfterSeconds).toBeGreaterThan(5);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(15);

    await age(stub, 15_000); // the old call is now 60 seconds old: one place, not twenty
    expect((await stub.countWrite()).allowed).toBe(true);
    expect((await stub.countWrite()).allowed).toBe(false);
  });

  it("doesn't count refused calls, so trying too early never makes the wait longer", async () => {
    const stub = getUserState(tenant());
    await useUp(stub);
    for (let i = 0; i < 30; i++) expect((await stub.countWrite()).allowed).toBe(false);
    await age(stub, 60_000);
    await useUp(stub);
  });

  it("survives the object being removed from memory", async () => {
    const stub = getUserState(tenant());
    await useUp(stub);
    await evictDurableObject(stub);
    expect((await stub.countWrite()).allowed).toBe(false);
  });

  it("is separate for each user, and for the same user in another company", async () => {
    const busy = tenant();
    await useUp(getUserState(busy));
    expect((await getUserState(busy).countWrite()).allowed).toBe(false);
    expect((await getUserState(tenant(busy.orgId)).countWrite()).allowed).toBe(true);
    expect((await getUserState(tenant(undefined, busy.userId)).countWrite()).allowed).toBe(true);
  });
});

describe("the tools", () => {
  // Every write tool, with arguments its input schema accepts. A tool that isn't marked read-only
  // and isn't listed here fails the first test.
  const WRITE_CALLS: Record<string, Record<string, unknown>> = {
    create_order: { customer: "Nobody", items: [{ product: "Nothing", quantity: 1 }] },
    start_sales_report: { year: 2025 },
    generate_sales_report: { from: "2025-01", to: "2025-06" },
    approve_report: { runId: crypto.randomUUID() },
    bulk_import_orders: { csv: "customer,order_date,product,quantity\nNobody,2026-01-01,Nothing,1" },
    add_to_draft: { customer: "Nobody" },
    clear_draft: {},
    submit_draft: {},
    update_company_settings: { currency: "EUR" },
    update_company_playbook: { monthlySalesTarget: 100 },
    invite_member: { email: "someone@example.test" },
    remove_member: { email: "someone@example.test" },
    add_policy_document: { name: "limit-test", text: "- A rule that is long enough to be a rule." },
  };
  const org = id("limited");
  let person: { token: string; context: TenantContext };

  async function admin() {
    const { userId } = await createUser("Lima Limit");
    await addMember(userId, org, "admin");
    return { token: await mintToken({ sub: userId, org_id: org }), context: tenant(org, userId) };
  }

  beforeAll(async () => {
    await ensureCompany(org, "Limit test");
    person = await admin();
    await useUp(getUserState(person.context));
  });

  it("every tool that isn't read-only is listed here", async () => {
    const tools = (await rpc(person.token, "tools/list")).result?.tools ?? [];
    const writers = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writers.sort()).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it.each(Object.entries(WRITE_CALLS))("%s is refused over the limit, and says when to try again", async (name, args) => {
    const reply = await call(person.token, name, args);
    expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toMatch(/^Write limit reached: at most 20 changes per user in any 60 seconds\. Nothing was changed/);
    expect(text).toMatch(/Try again in \d+ seconds?\./);
  });

  it("reading still works over the limit", async () => {
    const reply = await call(person.token, "view_draft");
    expect(reply.result?.isError).toBeFalsy();
    // The refused add_to_draft above really changed nothing.
    expect(reply.result?.structuredContent).toEqual({ draft: null });
  });

  it("25 simultaneous tool calls: exactly 20 change the draft", async () => {
    const { token } = await admin();
    const replies = await Promise.all(
      Array.from({ length: 25 }, (_, i) => call(token, "add_to_draft", { items: [{ product: `Product ${i}`, quantity: 1 }] })),
    );
    expect(replies.filter((r) => !r.result?.isError)).toHaveLength(20);
    const draft = (await call(token, "view_draft")).result?.structuredContent?.draft as { lines: unknown[] };
    expect(draft.lines).toHaveLength(20);
  });
});
