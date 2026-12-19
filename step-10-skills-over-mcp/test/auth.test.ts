import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ISSUER, MCP_URL, createUser, mintToken, tokenFor } from "./helpers";

// Prompt 5: /mcp only answers a valid token for a company the user still belongs to.

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

// Sends one JSON-RPC request to /mcp with the given bearer token (or none).
function callMcp(method: string, token?: string, params: Record<string, unknown> = {}): Promise<Response> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }),
    }),
  );
}

// The handler may answer as plain JSON or as one Server-Sent Event; accept both.
async function readResult<T>(response: Response): Promise<T> {
  const body = await response.text();
  const json = body.startsWith("{") ? body : (body.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
  return (JSON.parse(json) as { result: T }).result;
}

// A 401 must carry the challenge Claude and ChatGPT use to discover where to sign in.
async function expectSignInChallenge(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  const challenge = response.headers.get("WWW-Authenticate") ?? "";
  expect(challenge).toMatch(/^Bearer /);
  expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');
  // And no data leaks in the body.
  expect(await response.text()).not.toContain('"result"');
}

describe("/mcp authentication", () => {
  it("answers a request with no token with 401 and a WWW-Authenticate header pointing at the metadata", async () => {
    await expectSignInChallenge(await callMcp("tools/list"));
  });

  it("serves protected-resource metadata that names this server and our auth server", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource/mcp", { headers: { Host: "localhost" } }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resource: MCP_URL, authorization_servers: [ISSUER] });
  });

  it("rejects a malformed token with 401", async () => {
    await expectSignInChallenge(await callMcp("tools/list", "not-a-real-token"));
  });

  it("rejects a token meant for another server (wrong audience) with 401", async () => {
    const user = await createUser("Audience");
    const token = await mintToken({ sub: user.userId, org_id: user.orgId, aud: "https://another-server.example/mcp" });
    await expectSignInChallenge(await callMcp("tools/list", token));
  });

  it("rejects a token from another issuer with 401", async () => {
    const user = await createUser("Issuer");
    const token = await mintToken({ sub: user.userId, org_id: user.orgId, iss: "https://evil.example/api/auth" });
    await expectSignInChallenge(await callMcp("tools/list", token));
  });

  it("rejects an expired token with 401", async () => {
    const user = await createUser("Expired");
    const past = Math.floor(Date.now() / 1000) - 3600;
    const token = await mintToken({ sub: user.userId, org_id: user.orgId, iat: past - 300, exp: past });
    await expectSignInChallenge(await callMcp("tools/list", token));
  });

  it("serves a valid token for the user's own company", async () => {
    const user = await createUser("Valid");
    const response = await callMcp("tools/list", await tokenFor(user));
    expect(response.status).toBe(200);
    const result = await readResult<{ tools: { name: string }[] }>(response);
    expect(result.tools.length).toBeGreaterThan(0);
  });
});

describe("/mcp company membership, checked on every request", () => {
  it("answers 403 with no data when the token names a company the user doesn't belong to", async () => {
    const alice = await createUser("Alice");
    const bob = await createUser("Bob");
    // A validly signed token for Alice, but naming Bob's company.
    const token = await mintToken({ sub: alice.userId, org_id: bob.orgId });
    const response = await callMcp("tools/list", token);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('"result"');
  });

  it("answers 403 on the next request after the user is removed from the company", async () => {
    const user = await createUser("Removed");
    const token = await tokenFor(user);
    expect((await callMcp("tools/list", token)).status).toBe(200);

    // Remove the membership directly in D1; the token itself is still valid and unexpired.
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(user.userId, user.orgId)
      .run();

    const after = await callMcp("tools/list", token);
    expect(after.status).toBe(403);
    expect(await after.text()).not.toContain('"result"');
  });

  it("answers 403 to a token that carries no company at all", async () => {
    const user = await createUser("NoCompany");
    const response = await callMcp("tools/list", await mintToken({ sub: user.userId }));
    expect(response.status).toBe(403);
  });
});

describe("identity never comes from tool input", () => {
  // Any argument that could name a user or a company is forbidden.
  const IDENTITY_ARGUMENT = /^(user|org|organization|company|tenant|member)[_-]?(id)?$/i;

  it("no tool, resource template or prompt takes a user or company ID", async () => {
    const token = await tokenFor(await createUser("Schema"));

    const { tools } = await readResult<{ tools: { name: string; inputSchema?: { properties?: object } }[] }>(
      await callMcp("tools/list", token),
    );
    for (const tool of tools) {
      for (const argument of Object.keys(tool.inputSchema?.properties ?? {})) {
        expect(argument, `${tool.name}.${argument}`).not.toMatch(IDENTITY_ARGUMENT);
      }
    }

    // From step 05 the server has no resources or prompts, so these lists may be absent
    // (method not found); the check still runs whenever a later step adds some.
    const { resourceTemplates } = (await readResult<{ resourceTemplates: { uriTemplate: string }[] } | undefined>(
      await callMcp("resources/templates/list", token),
    )) ?? { resourceTemplates: [] };
    for (const { uriTemplate } of resourceTemplates) {
      for (const [, variable] of uriTemplate.matchAll(/\{([^}]+)\}/g)) {
        expect(variable, uriTemplate).not.toMatch(IDENTITY_ARGUMENT);
      }
    }

    const { prompts } = (await readResult<{ prompts: { name: string; arguments?: { name: string }[] }[] } | undefined>(
      await callMcp("prompts/list", token),
    )) ?? { prompts: [] };
    for (const prompt of prompts) {
      for (const argument of prompt.arguments ?? []) {
        expect(argument.name, `${prompt.name}.${argument.name}`).not.toMatch(IDENTITY_ARGUMENT);
      }
    }
  });
});

// Prompt 8: the security review's checks on the sign-in side, so a later change can't undo them.
describe("the OAuth front door", () => {
  // A POST to Better Auth's API the way a browser on our own pages sends it, from one client IP.
  function postAuth(path: string, body: unknown, ip = "203.0.113.10"): Promise<Response> {
    return exports.default.fetch(
      new Request(`http://localhost/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", "cf-connecting-ip": ip },
        body: JSON.stringify(body),
      }),
    );
  }

  it("advertises only S256 PKCE and only the grants a signed-in person needs", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/.well-known/oauth-authorization-server/api/auth"));
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { code_challenge_methods_supported?: string[]; grant_types_supported?: string[] };
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.grant_types_supported).not.toContain("client_credentials");
  });

  it("refuses an authorization request with no PKCE or with the weak 'plain' method", async () => {
    const base = "http://localhost/api/auth/oauth2/authorize?response_type=code&client_id=x&redirect_uri=https%3A%2F%2Fexample.com%2Fcb";
    for (const query of ["", "&code_challenge=abc&code_challenge_method=plain"]) {
      const response = await exports.default.fetch(new Request(base + query));
      expect(response.status, query || "no PKCE").toBe(400);
    }
  });

  it("lets an app register itself with an https redirect URI, but refuses a plain-http one", async () => {
    const ok = await postAuth("/oauth2/register", {
      client_name: "Test app",
      redirect_uris: ["https://app.example.com/callback"],
      token_endpoint_auth_method: "none",
    }, "203.0.113.20");
    expect(ok.status, await ok.clone().text()).toBeLessThan(300);

    const refused = await postAuth("/oauth2/register", {
      client_name: "Sneaky app",
      redirect_uris: ["http://attacker.example/callback"],
      token_endpoint_auth_method: "none",
    }, "203.0.113.20");
    expect(refused.status).toBe(400);
  });

  it("slows down password guessing: the 6th sign-in from one IP in a minute gets 429", async () => {
    const body = { email: "nobody@example.test", password: "wrong-password-123" };
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) statuses.push((await postAuth("/sign-in/email", body, "203.0.113.30")).status);
    expect(statuses.slice(0, 5).every((status) => status === 401)).toBe(true);
    expect(statuses[5]).toBe(429);
  });

  it("serves the sign-in, company and consent pages with a CSP that forbids framing", async () => {
    for (const path of ["/sign-in", "/choose-company", "/consent"]) {
      const response = await exports.default.fetch(new Request(`http://localhost${path}`));
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
    }
  });
});
