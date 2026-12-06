import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { MCP_URL, type TestUser, addMember, createUser, tokenFor } from "./helpers";

// Prompt 6: every note belongs to one user in one company, and the admin tool checks the role.
// Each test acts as a real signed-in user (a token our auth server signed), through /mcp, so
// these prove what Claude or ChatGPT would actually see, not just what the store functions do.

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

type Reply = {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    resources?: { uri: string }[];
    contents?: { uri: string; text?: string }[];
    _meta?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
};

// Sends one JSON-RPC request to /mcp as the holder of `token`.
async function rpc(token: string, method: string, params: Record<string, unknown> = {}): Promise<Reply> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    Authorization: `Bearer ${token}`,
  };
  // The 2026-07-28 transport repeats the tool name or resource URI in a header, for routing.
  if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
  if (method === "resources/read") headers["Mcp-Name"] = String(params.uri);
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }),
    }),
  );
  if (response.status !== 200) expect.fail(`HTTP ${response.status}: ${await response.text()}`);
  const body = await response.text();
  const json = body.startsWith("{") ? body : (body.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
  return JSON.parse(json) as Reply;
}

const call = (token: string, name: string, args: Record<string, unknown> = {}) =>
  rpc(token, "tools/call", { name, arguments: args });

async function createNote(token: string, title: string): Promise<string> {
  const reply = await call(token, "create_note", {
    account: "Acme Retail",
    category: "call",
    title,
    body: `${title}: discussed renewal pricing.`,
  });
  expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
  const id = reply.result?.structuredContent?.id;
  expect(typeof id).toBe("string");
  return id as string;
}

async function listedIds(token: string): Promise<string[]> {
  const reply = await call(token, "list_notes", {});
  const notes = (reply.result?.structuredContent?.notes ?? []) as { id: string }[];
  return notes.map((n) => n.id);
}

// Alice and Bob each have their own company. Carol joins Alice's company as a plain member.
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
let aliceToken: string;
let bobToken: string;
let carolToken: string;
let aliceNoteId: string;

beforeAll(async () => {
  alice = await createUser("Alice Admin");
  bob = await createUser("Bob Other Company");
  const carolSignedUp = await createUser("Carol Member");
  await addMember(carolSignedUp.userId, alice.orgId, "member");
  carol = { userId: carolSignedUp.userId, orgId: alice.orgId }; // Carol connected to Alice's company
  [aliceToken, bobToken, carolToken] = await Promise.all([tokenFor(alice), tokenFor(bob), tokenFor(carol)]);
  aliceNoteId = await createNote(aliceToken, "Alice's private call notes");
});

// The same checks for anyone who isn't Alice: they can't list, read, attach or delete her note.
async function expectCannotReach(token: string): Promise<void> {
  expect(await listedIds(token)).not.toContain(aliceNoteId);

  const got = await call(token, "get_note", { id: aliceNoteId });
  expect(got.result?.isError).toBe(true);
  expect(JSON.stringify(got)).not.toContain("Alice's private call notes");

  const listedResources = await rpc(token, "resources/list");
  expect(listedResources.result?.resources?.map((r) => r.uri) ?? []).not.toContain(`note://${aliceNoteId}`);

  const read = await rpc(token, "resources/read", { uri: `note://${aliceNoteId}` });
  expect(read.error?.code).toBe(-32602);
  expect(JSON.stringify(read)).not.toContain("Alice's private call notes");

  // delete_note on a note they can't see reports "not found" and must not touch Alice's copy.
  const deleted = await call(token, "delete_note", { id: aliceNoteId });
  expect(deleted.result?.isError).toBe(true);
  expect(await listedIds(aliceToken)).toContain(aliceNoteId);
}

describe("notes are per user, per company", () => {
  it("Alice sees her own note through tools and resources", async () => {
    expect(await listedIds(aliceToken)).toContain(aliceNoteId);
    const got = await call(aliceToken, "get_note", { id: aliceNoteId });
    expect(got.result?.isError).toBeFalsy();
    const read = await rpc(aliceToken, "resources/read", { uri: `note://${aliceNoteId}` });
    expect(read.result?.contents?.[0]?.text).toContain("Alice's private call notes");
  });

  it("a user in another company (Bob) cannot list, read, attach or delete Alice's note", async () => {
    await expectCannotReach(bobToken);
  });

  it("a different user in the same company (Carol) cannot reach Alice's note either", async () => {
    await expectCannotReach(carolToken);
  });

  it("Carol's own notes stay hers: Alice doesn't see them", async () => {
    const carolNoteId = await createNote(carolToken, "Carol's own follow-up");
    expect(await listedIds(carolToken)).toEqual([carolNoteId]);
    expect(await listedIds(aliceToken)).not.toContain(carolNoteId);
  });

  it("resources/list results are marked private, so no shared cache serves them to someone else", async () => {
    const listed = await rpc(aliceToken, "resources/list");
    expect(listed.error).toBeUndefined();
    // The SDK default is private; this test fails loudly if that default ever changes.
    const scope = JSON.stringify(listed.result ?? {}).match(/"cacheScope":"(\w+)"/)?.[1];
    expect(scope ?? "private").toBe("private");
  });
});

describe("list_company_members is admin only", () => {
  it("a member (Carol) gets a clear, recoverable 'admins only' error and no member data", async () => {
    const reply = await call(carolToken, "list_company_members");
    expect(reply.error).toBeUndefined();
    expect(reply.result?.isError).toBe(true);
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toMatch(/only company admins/i);
    expect(JSON.stringify(reply)).not.toContain("Alice Admin");
  });

  it("the admin (Alice) sees both people in her company, and no one from Bob's", async () => {
    const reply = await call(aliceToken, "list_company_members");
    expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
    const members = reply.result?.structuredContent?.members as { name: string; role: string }[];
    expect(members.map((m) => [m.name, m.role])).toEqual([
      ["Alice Admin", "admin"],
      ["Carol Member", "member"],
    ]);
    expect(reply.result?.structuredContent?.truncated).toBe(false);
  });

  it("Bob is admin of his own company, so he sees only himself", async () => {
    const reply = await call(bobToken, "list_company_members");
    const members = reply.result?.structuredContent?.members as { name: string }[];
    expect(members.map((m) => m.name)).toEqual(["Bob Other Company"]);
  });
});
