import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MCP_URL, WITH_TASKS, addMember, createUser, mintToken, rawRpc, rpc } from "./helpers";

// Step 16, prompt 3: what an app may do with a person's token (src/auth/scopes.ts).

const WRITE = ["add_to_draft", "clear_draft", "create_order", "generate_sales_report", "start_sales_report", "submit_draft"];
const ADMIN = [
  "add_policy_document", "approve_report", "bulk_import_orders", "invite_member",
  "list_company_members", "remove_member", "update_company_playbook", "update_company_settings",
];

type User = { userId: string; orgId: string };
const tokenWith = (user: User, scope: string) => mintToken({ sub: user.userId, org_id: user.orgId, scope });

async function mcp(token: string | null, method: string, params: Record<string, unknown> = {}): Promise<Response> {
  return exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(typeof params.name === "string" && { "Mcp-Name": params.name }),
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          },
        },
      }),
    }),
  );
}
const callTool = (token: string, name: string, args: Record<string, unknown> = {}) => mcp(token, "tools/call", { name, arguments: args });

// 403, and the header an app needs to ask the person for more.
async function expectMissing(response: Response, scope: string, label: string): Promise<void> {
  const body = await response.text();
  expect(response.status, `${label}: ${body}`).toBe(403);
  const header = response.headers.get("WWW-Authenticate") ?? "";
  expect(header, label).toContain('error="insufficient_scope"');
  expect(header, label).toContain(`scope="${scope}"`);
  expect(header, label).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');
  expect(body, label).not.toContain('"result"');
}

describe("scopes: what the app may do", () => {
  it("every tool needs exactly the scope it should, and no tool was forgotten", async () => {
    const user = await createUser("Scopes");
    const reader = await tokenWith(user, "sales:read");
    const { tools } = (await rpc(reader, "tools/list")).result!;
    const names = tools!.map((t) => t.name);
    // Each list names only real tools.
    expect(names).toEqual(expect.arrayContaining([...WRITE, ...ADMIN]));

    // With read alone, exactly the write and admin tools are refused, before they run. The rest say in
    // their annotations that they only read. (They aren't called here: most of them need Neon.)
    for (const name of WRITE) await expectMissing(await callTool(reader, name), "sales:read sales:write", name);
    for (const name of ADMIN) await expectMissing(await callTool(reader, name), "sales:read company:admin", name);
    for (const tool of tools!.filter((t) => !WRITE.includes(t.name) && !ADMIN.includes(t.name))) {
      expect(tool.annotations?.readOnlyHint, `${tool.name} changes something, so it needs more than sales:read`).toBe(true);
    }
  });

  it("write doesn't open the admin tools, and admin doesn't open the write tools", async () => {
    const user = await createUser("Apart");
    await expectMissing(await callTool(await tokenWith(user, "sales:read sales:write"), "remove_member", { email: "a@example.test" }), "sales:read company:admin", "remove_member");
    await expectMissing(await callTool(await tokenWith(user, "sales:read company:admin"), "clear_draft"), "sales:read sales:write", "clear_draft");
  });

  it("a token with no scope of ours gets 403 for everything, also what isn't a tool", async () => {
    const token = await tokenWith(await createUser("SignInOnly"), "openid profile email");
    for (const method of ["tools/list", "skills/list", "events/list", "resources/list"]) await expectMissing(await mcp(token, method), "sales:read", method);
  });

  it("a scope that only looks like ours doesn't count", async () => {
    const user = await createUser("Lookalike");
    for (const scope of ["sales:read sales:write2", "sales:read SALES:WRITE", "sales:read sales:*", "sales:read,sales:write"]) {
      expect((await callTool(await tokenWith(user, scope), "clear_draft")).status, scope).toBe(403);
    }
  });

  it("a task can't be cancelled or answered with read alone", async () => {
    const token = await tokenWith(await createUser("TaskReader"), "sales:read");
    for (const method of ["tasks/cancel", "tasks/update"]) {
      const body = await rawRpc(token, method, { taskId: crypto.randomUUID() }, WITH_TASKS);
      expect(body, method).toContain("sales:write");
      expect(body, method).toContain("Forbidden");
    }
  });
});

describe("the scope and the role must both say yes", () => {
  it("a member whose app has every scope is still refused an admin tool, by the role in the database", async () => {
    const boss = await createUser("Boss");
    const member = await createUser("Member");
    await addMember(member.userId, boss.orgId, "member");
    const token = await mintToken({ sub: member.userId, org_id: boss.orgId });
    const { result } = await rpc(token, "tools/call", { name: "list_company_members", arguments: {} });
    expect(result?.isError).toBe(true);
    expect(result?.content?.[0]?.text).toContain("Forbidden: only company admins");
  });

  it("an admin whose app may only read is refused by the scope; with the scope, it works", async () => {
    const boss = await createUser("Boss2");
    await expectMissing(await callTool(await tokenWith(boss, "sales:read sales:write"), "list_company_members"), "sales:read company:admin", "list_company_members");
    const { result } = await rpc(await tokenWith(boss, "sales:read company:admin"), "tools/call", { name: "list_company_members", arguments: {} });
    expect(result?.isError).toBeFalsy();
  });
});

// The whole way a real app takes: register, send the person to sign in, and swap the code for a token.
describe("signing in, with the person choosing", () => {
  const REDIRECT = "https://app.example.com/callback";
  const VERIFIER = "a-verifier-that-is-long-enough-for-pkce-0123456789";
  let ip = 40;

  async function connect(requested: string | null, allowed: string | null) {
    const address = `203.0.113.${ip++}`;
    let cookie = "";
    const api = async (path: string, body?: unknown, form = false): Promise<Response> => {
      const response = await exports.default.fetch(
        new Request(`http://localhost/api/auth${path}`, {
          method: body === undefined ? "GET" : "POST",
          redirect: "manual",
          headers: {
            accept: "application/json",
            origin: "http://localhost",
            "cf-connecting-ip": address,
            ...(cookie && { cookie }),
            ...(body !== undefined && { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" }),
          },
          ...(body !== undefined && { body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body) }),
        }),
      );
      const set = response.headers.getSetCookie().map((c) => c.split(";")[0]!);
      if (set.length) cookie = [...cookie.split("; ").filter((c) => c && !set.some((s) => s.split("=")[0] === c.split("=")[0])), ...set].join("; ");
      return response;
    };
    const target = async (response: Response) => new URL(response.headers.get("location") ?? ((await response.json()) as { url: string }).url, "http://localhost");

    const signUp = await api("/sign-up/email", { name: "Person", email: `person-${crypto.randomUUID()}@example.test`, password: "correct-horse-battery" });
    expect(signUp.status, await signUp.clone().text()).toBe(200);
    const registered = await api("/oauth2/register", { client_name: "An app", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
    const { client_id } = (await registered.json()) as { client_id: string };

    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)));
    const challenge = btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: REDIRECT, state: "s", resource: MCP_URL,
      code_challenge: challenge, code_challenge_method: "S256", ...(requested !== null && { scope: requested }),
    });
    let consent = await target(await api(`/oauth2/authorize?${query}`));
    // A new account first picks its company, on the page before the consent page.
    if (consent.pathname === "/choose-company") {
      const [company] = (await (await api("/organization/list")).json()) as { id: string }[];
      await api("/organization/set-active", { organizationId: company!.id });
      consent = await target(await api("/oauth2/continue", { postLogin: true, oauth_query: consent.search.slice(1) }));
    }
    if (consent.pathname !== "/consent") return { sentTo: consent, token: null, granted: "" };

    const answer = await api("/oauth2/consent", { accept: true, ...(allowed !== null && { scope: allowed }), oauth_query: consent.search.slice(1) });
    if (answer.status >= 400) return { sentTo: consent, token: null, granted: "", refusal: await answer.text() };
    const back = await target(answer);
    const code = back.searchParams.get("code")!;
    const swapped = await api("/oauth2/token", { grant_type: "authorization_code", code, client_id, redirect_uri: REDIRECT, code_verifier: VERIFIER, resource: MCP_URL }, true);
    const tokens = (await swapped.json()) as { access_token: string; scope: string; expires_in: number; refresh_token?: string };
    expect(swapped.status, JSON.stringify(tokens)).toBe(200);
    return { sentTo: consent, token: tokens.access_token, granted: tokens.scope, expiresIn: tokens.expires_in, refresh: tokens.refresh_token };
  }

  it("a 401 and the metadata tell an app which scopes there are", async () => {
    const refused = await mcp(null, "tools/list");
    expect(refused.status).toBe(401);
    expect(refused.headers.get("WWW-Authenticate")).toContain('scope="sales:read sales:write company:admin"');
    const metadata = await exports.default.fetch(new Request("http://localhost/.well-known/oauth-protected-resource/mcp"));
    expect(((await metadata.json()) as { scopes_supported: string[] }).scopes_supported).toEqual(["sales:read", "sales:write", "company:admin"]);
  });

  it("the token gets only what the person ticked, though the app asked for everything", async () => {
    const all = "openid offline_access sales:read sales:write company:admin";
    const { token, granted, expiresIn, refresh } = await connect(all, "openid offline_access sales:read");
    expect(granted.split(" ").sort()).toEqual(["offline_access", "openid", "sales:read"]);
    expect(expiresIn).toBe(3600);
    expect(refresh).toBeTruthy();
    expect((await callTool(token!, "list_my_companies")).status).toBe(200);
    await expectMissing(await callTool(token!, "clear_draft"), "sales:read sales:write", "clear_draft");
    await expectMissing(await callTool(token!, "list_company_members"), "sales:read company:admin", "list_company_members");
  });

  it("works for an app that asks only for our three scopes", async () => {
    const { token } = await connect("sales:read sales:write company:admin", null);
    expect((await callTool(token!, "list_company_members")).status).toBe(200);
  });

  it("nobody can add a scope the app didn't ask for", async () => {
    const { token, refusal } = await connect("sales:read", "sales:read company:admin");
    expect(token).toBeNull();
    expect(refusal).toContain("Scope not originally requested");
  });

  it("an app that asks for a scope we don't have is sent back with an error", async () => {
    const { sentTo, token } = await connect("sales:read sales:everything", null);
    expect(token).toBeNull();
    expect(sentTo.searchParams.get("error")).toBe("invalid_scope");
  });
});
