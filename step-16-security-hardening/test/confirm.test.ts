import { env } from "cloudflare:workers";
import { type ServerContext, createRequestStateCodec } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it } from "vitest";
import { boundTo } from "../src/confirm";
import type { TenantContext } from "../src/tenant";
import { type Reply, addMember, call, createUser, ensureCompany, mintToken, rpc } from "./helpers";

// Step 16, prompt 4: destructive tools do nothing without a real yes. Tested through /mcp with
// remove_member and clear_draft, which need no Neon. All the tools share src/confirm/.

const FORMS = { elicitation: { form: {} } };

type Asked = { requestState?: string; inputRequests?: Record<string, { method: string; params: { message: string; mode?: string; requestedSchema: { properties: object } } }>; resultType?: string };
type Person = { token: string; userId: string; email: string; context: TenantContext };

const emailOf = async (userId: string) => (await env.AUTH_DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>())!.email;
const isMember = async (userId: string, org: string) =>
  (await env.AUTH_DB.prepare('SELECT 1 FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, org).first()) !== null;

async function join(org: string, role: "admin" | "member", userId?: string): Promise<Person> {
  const id = userId ?? (await createUser(`Con ${role}`)).userId;
  await addMember(id, org, role);
  return { token: await mintToken({ sub: id, org_id: org }), userId: id, email: await emailOf(id), context: { orgId: org, userId: id, role, tier: "shared", requestId: "test" } };
}

let A: string;
let B: string;
let admin: Person;
let victim: Person;

beforeEach(async () => {
  [A, B] = [`confirm-a-${crypto.randomUUID()}`, `confirm-b-${crypto.randomUUID()}`];
  await ensureCompany(A, "Confirm A");
  await ensureCompany(B, "Confirm B");
  admin = await join(A, "admin");
  victim = await join(A, "member");
});

const typed = (text: string) => ({ confirm: { action: "accept", content: { typed: text } } });
const withForm = (token: string, name: string, args: object, extra: object = {}) => rpc(token, "tools/call", { name, arguments: args, ...extra }, FORMS);
const ask = async (person: Person, name = "remove_member", args: object = { email: victim.email }) => (await withForm(person.token, name, args)).result as Asked;

function refused(reply: Reply, pattern: RegExp) {
  expect(reply.result?.isError, JSON.stringify(reply)).toBe(true);
  expect(reply.result?.content?.[0]?.text).toMatch(pattern);
}
const NOT_VALID = /^This confirmation is not valid.*Nothing was changed/;
const stillThere = async () => expect(await isMember(victim.userId, A)).toBe(true);

describe("an app with forms", () => {
  it("asks with a form that says exactly what will happen, and acts only after the typed yes", async () => {
    const asked = await ask(admin);
    expect(asked.resultType).toBe("input_required");
    const form = asked.inputRequests!.confirm!;
    expect(form.method).toBe("elicitation/create");
    expect(form.params.message).toContain(`removes ${victim.email} from your company`);
    // One text field, and nothing that asks for a secret.
    expect(Object.keys(form.params.requestedSchema.properties)).toEqual(["typed"]);
    expect(JSON.stringify(form)).not.toMatch(/password|token|card/i);
    await stillThere();

    const done = await withForm(admin.token, "remove_member", { email: victim.email }, { requestState: asked.requestState, inputResponses: typed(victim.email) });
    expect(done.result?.structuredContent, JSON.stringify(done)).toEqual({ email: victim.email, role: "member" });
    expect(await isMember(victim.userId, A)).toBe(false);
  });

  it("the sealed state shows no email, user ID or company ID to the app that carries it", async () => {
    const { requestState } = await ask(admin);
    const readable = requestState!.split(".").map((part) => { try { return atob(part.replaceAll("-", "+").replaceAll("_", "/")); } catch { return part; } }).join(" ");
    for (const secret of [victim.email, admin.userId, A]) expect(readable + requestState).not.toContain(secret);
  });

  it("refuses the wrong word, a no, and a closed form", async () => {
    for (const [inputResponses, text] of [
      [typed("yes"), /typed something other than/],
      [{ confirm: { action: "decline" } }, /did not confirm/],
      [{ confirm: { action: "cancel" } }, /did not confirm/],
      [{}, /did not confirm/],
    ] as const) {
      const { requestState } = await ask(admin);
      refused(await withForm(admin.token, "remove_member", { email: victim.email }, { requestState, inputResponses }), text);
    }
    await stillThere();
  });

  it("refuses a missing state", async () => {
    refused(await withForm(admin.token, "remove_member", { email: victim.email }, { inputResponses: typed(victim.email) }), /without its sealed state/);
    await stillThere();
  });

  it("refuses a changed state, and one sealed with another key", async () => {
    const { requestState } = await ask(admin);
    const middle = Math.floor(requestState!.length / 2);
    const changed = requestState!.slice(0, middle) + (requestState![middle] === "A" ? "B" : "A") + requestState!.slice(middle + 1);
    const bind = () => boundTo(admin.context, "remove_member", { email: victim.email });
    const forged = await createRequestStateCodec({ key: "x".repeat(32), bind }).mint({ id: "1", via: "form" }, {} as ServerContext);
    for (const state of [changed, forged, "nonsense"]) {
      refused(await withForm(admin.token, "remove_member", { email: victim.email }, { requestState: state, inputResponses: typed(victim.email) }), NOT_VALID);
    }
    await stillThere();
  });

  it("refuses an expired state", async () => {
    // Sealed with the real key and the right binding, but its time is over.
    const bind = () => boundTo(admin.context, "remove_member", { email: victim.email });
    const mint = (ttlSeconds: number) => createRequestStateCodec({ key: env.CONFIRMATION_KEY, ttlSeconds, bind }).mint({ id: crypto.randomUUID(), via: "form" }, {} as ServerContext);
    const old = await mint(1);
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    refused(await withForm(admin.token, "remove_member", { email: victim.email }, { requestState: old, inputResponses: typed(victim.email) }), NOT_VALID);
    await stillThere();
    // The same state, still in time, works: so it was the time that refused the first one.
    const fresh = await withForm(admin.token, "remove_member", { email: victim.email }, { requestState: await mint(60), inputResponses: typed(victim.email) });
    expect(fresh.result?.isError, JSON.stringify(fresh)).toBeFalsy();
  });

  it("refuses a yes for other arguments, or for another tool", async () => {
    const other = await join(A, "member");
    const { requestState } = await ask(admin);
    refused(await withForm(admin.token, "remove_member", { email: other.email }, { requestState, inputResponses: typed(other.email) }), NOT_VALID);
    refused(await withForm(admin.token, "invite_member", { email: victim.email }, { requestState, inputResponses: typed(victim.email) }), NOT_VALID);
    // Only the tool's name differs here: the same person, company and input, and the real key.
    const bind = () => boundTo(admin.context, "another_tool", { email: victim.email });
    const forOther = await createRequestStateCodec({ key: env.CONFIRMATION_KEY, bind }).mint({ id: crypto.randomUUID(), via: "form" }, {} as ServerContext);
    refused(await withForm(admin.token, "remove_member", { email: victim.email }, { requestState: forOther, inputResponses: typed(victim.email) }), NOT_VALID);
    expect(await isMember(other.userId, A)).toBe(true);
    await stillThere();
  });

  it("refuses a yes replayed by another admin of the same company", async () => {
    const colleague = await join(A, "admin");
    const { requestState } = await ask(admin);
    refused(await withForm(colleague.token, "remove_member", { email: victim.email }, { requestState, inputResponses: typed(victim.email) }), NOT_VALID);
    await stillThere();
  });

  it("refuses a yes replayed by a user from another company, and by the same person in another company", async () => {
    // The victim belongs to B as well, so B's admins could really remove them there.
    await join(B, "member", victim.userId);
    const stranger = await join(B, "admin");
    const sameAdminInB = await join(B, "admin", admin.userId);
    const { requestState } = await ask(admin);
    for (const person of [stranger, sameAdminInB]) {
      refused(await withForm(person.token, "remove_member", { email: victim.email }, { requestState, inputResponses: typed(victim.email) }), NOT_VALID);
    }
    await stillThere();
    expect(await isMember(victim.userId, B)).toBe(true);
  });

  it("one yes works once, even when it is sent five times together", async () => {
    ok(await call(admin.token, "add_to_draft", { customer: "Acme" }));
    const { requestState } = await ask(admin, "clear_draft", {});
    const replies = await Promise.all(Array.from({ length: 5 }, () => withForm(admin.token, "clear_draft", {}, { requestState, inputResponses: typed("clear") })));
    expect(replies.filter((r) => r.result?.structuredContent?.cleared === true)).toHaveLength(1);
    // After that the draft is gone, so a new draft must not be cleared by the old yes.
    ok(await call(admin.token, "add_to_draft", { customer: "Bolt" }));
    refused(await withForm(admin.token, "clear_draft", {}, { requestState, inputResponses: typed("clear") }), NOT_VALID);
    expect((await call(admin.token, "view_draft")).result?.structuredContent?.draft).toMatchObject({ customer: "Bolt" });
  });

  it("checks the role again when the yes arrives", async () => {
    const { requestState } = await ask(admin);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(admin.userId, A).run();
    refused(await withForm(admin.token, "remove_member", { email: victim.email }, { requestState, inputResponses: typed(victim.email) }), /Forbidden: only company admins/);
    await stillThere();
  });

  it("can't be skipped with a confirmationToken from the model", async () => {
    const token = (await call(admin.token, "remove_member", { email: victim.email })).result?.structuredContent?.confirmationToken;
    const reply = (await withForm(admin.token, "remove_member", { email: victim.email, confirmationToken: token })).result as Asked;
    expect(reply.resultType).toBe("input_required");
    await stillThere();
  });
});

function ok(reply: Reply) {
  expect(reply.result?.isError ?? Boolean(reply.error), JSON.stringify(reply)).toBeFalsy();
  return reply.result!.structuredContent!;
}

describe("an app without forms: two calls", () => {
  const remove = (person: Person, args: object = {}) => call(person.token, "remove_member", { email: victim.email, ...args });

  it("the first call only returns the summary and a sealed token, and the second one acts, once", async () => {
    const first = await remove(admin);
    expect(ok(first)).toEqual({ needsConfirmation: true, confirmationToken: expect.any(String) });
    expect(first.result?.content?.[0]?.text).toMatch(/^NOT DONE YET\. This removes .* ask for a clear yes/);
    await stillThere();
    const { confirmationToken } = ok(first);
    expect(ok(await remove(admin, { confirmationToken }))).toEqual({ email: victim.email, role: "member" });

    // Invited back later: the old token must not remove them again.
    await addMember(victim.userId, A, "member");
    refused(await remove(admin, { confirmationToken }), /already used/);
    await stillThere();
  });

  it("refuses a made-up token, a form's state, and a token from another user or company", async () => {
    const stranger = await join(B, "admin");
    const colleague = await join(A, "admin");
    const formState = (await ask(admin)).requestState;
    const { confirmationToken } = ok(await remove(admin));
    refused(await remove(admin, { confirmationToken: "yes" }), NOT_VALID);
    refused(await remove(admin, { confirmationToken: formState }), NOT_VALID);
    refused(await remove(colleague, { confirmationToken }), NOT_VALID);
    refused(await remove(stranger, { confirmationToken }), NOT_VALID);
    await stillThere();
  });
});

it("every tool marked destructive asks first", async () => {
  const tools = (await rpc(admin.token, "tools/list")).result?.tools ?? [];
  const destructive = tools.filter((t) => t.annotations?.destructiveHint === true);
  expect(destructive.length).toBeGreaterThan(0);
  for (const tool of destructive) expect(Object.keys(tool.inputSchema?.properties ?? {}), tool.name).toContain("confirmationToken");
});
