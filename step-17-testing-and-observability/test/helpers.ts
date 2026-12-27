import { env, exports } from "cloudflare:workers";
import { neon } from "@neondatabase/serverless";
import { expect } from "vitest";
import { auth } from "../src/auth/auth";
import { companyIdsFor } from "../src/auth/companies";

// Shared by the test files: make users and sign access tokens the way our auth server does.
// Tokens are signed with the server's own key (Better Auth's JWT plugin, key kept in the test D1),
// so /mcp verifies them exactly as it verifies a real token from Claude or ChatGPT.

export const MCP_URL = "http://localhost/mcp";
export const ISSUER = "http://localhost/api/auth";

// What a person allows who ticks every box on the consent page.
export const ALL_SCOPES = "openid sales:read sales:write company:admin";

export type TestUser = { userId: string; orgId: string };

// Signs up a user through Better Auth (which also creates their personal company) and returns
// their IDs. Server-side auth.api calls skip the sign-up rate limit, so tests can make many users.
export async function createUser(label: string): Promise<TestUser> {
  const email = `${label.toLowerCase().replace(/\W+/g, "-")}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const { user } = await auth.api.signUpEmail({ body: { name: label, email, password: "correct-horse-battery" } });
  const [orgId] = await companyIdsFor(user.id);
  if (!orgId) throw new Error(`Sign-up created no personal company for ${email}`);
  return { userId: user.id, orgId };
}

// Signs an access token. The defaults are what a real token for /mcp carries; a test overrides
// one claim at a time (audience, issuer, expiry, company) to prove each check.
export async function mintToken(claims: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth.api.signJWT({
    body: {
      payload: { iss: ISSUER, aud: MCP_URL, azp: "test-client", scope: ALL_SCOPES, iat: now, exp: now + 300, ...claims },
    },
  });
  return token;
}

// Adds an existing user to another company with the given role, by writing the member row
// directly (an admin inviting someone does the same thing through Better Auth's organization API).
export async function addMember(userId: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export function tokenFor(user: TestUser): Promise<string> {
  return mintToken({ sub: user.userId, org_id: user.orgId });
}

// Calling /mcp the way Claude or ChatGPT does: one JSON-RPC request with the 2026-07-28 envelope.

// What a client says it can do, on every request. By default nothing, like a client without extensions.
export const WITH_TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

export type Reply = {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    tools?: { name: string; description?: string; annotations?: Record<string, unknown>; inputSchema?: { properties?: object } }[];
  };
  error?: { code: number; message: string };
};

async function send(token: string, method: string, params: Record<string, unknown>, capabilities: object): Promise<Response> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    Authorization: `Bearer ${token}`,
  };
  // The 2026-07-28 transport repeats the tool name in a header, for routing.
  if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
  // ... and the resource's URI for resources/read (step 09: reading a widget).
  if (method === "resources/read") headers["Mcp-Name"] = String(params.uri);
  // ... and the event's name for events/poll (step 15).
  if (method.startsWith("events/") && params.name) headers["Mcp-Name"] = String(params.name);
  // ... and the task's ID for tasks/get and the like (step 14).
  if (method.startsWith("tasks/")) headers["Mcp-Name"] = String(params.taskId);
  return exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": capabilities } } }),
    }),
  );
}

// The whole answer as text, whatever its HTTP status: for requests that must be refused.
export const rawRpc = async (token: string, method: string, params: Record<string, unknown> = {}, capabilities: object = {}) =>
  (await send(token, method, params, capabilities)).text();

// Sends one JSON-RPC request to /mcp as the holder of `token`.
export async function rpc(token: string, method: string, params: Record<string, unknown> = {}, capabilities: object = {}): Promise<Reply> {
  const response = await send(token, method, params, capabilities);
  if (response.status !== 200) expect.fail(`HTTP ${response.status}: ${await response.text()}`);
  const body = await response.text();
  const json = body.startsWith("{") ? body : (body.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
  return JSON.parse(json) as Reply;
}

export const call = (token: string, name: string, args: Record<string, unknown> = {}) =>
  rpc(token, "tools/call", { name, arguments: args });

// Calls a tool that asks for confirmation first (step 16), says yes, and returns the final answer. A call
// that is refused before the question returns that refusal.
export async function callAndConfirm(token: string, name: string, args: Record<string, unknown> = {}): Promise<Reply> {
  const asked = await call(token, name, args);
  const confirmationToken = asked.result?.structuredContent?.confirmationToken;
  return confirmationToken === undefined ? asked : call(token, name, { ...args, confirmationToken });
}

// Makes a company with a fixed ID in the test D1, such as the "demo" company that owns the
// sample sales in Neon, so a test user can join it with addMember.
export async function ensureCompany(orgId: string, name: string): Promise<void> {
  await env.AUTH_DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
  )
    .bind(orgId, name, `${orgId}-${crypto.randomUUID().slice(0, 8)}`, new Date().toISOString())
    .run();
}

// Runs statements in ONE transaction with app.tenant_id set to a company, the way forTenant()
// does in the Worker (db/migrations/0008). Tests that seed, count or clean up company rows say
// which company they act as, like the seed script. (On Neon the owner has BYPASSRLS, so for the
// owner this is good practice rather than a lock; every statement filters by org_id as well.)
// Returns each statement's rows, in order.
export async function asTenant(
  connectionString: string,
  orgId: string,
  statements: [text: string, params?: unknown[]][],
  { write = true }: { write?: boolean } = {},
): Promise<[Record<string, unknown>[], ...Record<string, unknown>[][]]> {
  const sql = neon(connectionString);
  const results = await sql.transaction(
    [
      sql.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]),
      ...statements.map(([text, params]) => sql.query(text, params ?? [])),
    ],
    { readOnly: !write },
  );
  // At least one statement is always given, so there is always a first result.
  return results.slice(1) as [Record<string, unknown>[], ...Record<string, unknown>[][]];
}
