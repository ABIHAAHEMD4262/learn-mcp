import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth/auth";
import { SALES_READ, TOOL_SCOPES } from "./auth/scopes";
import { resolveTenant } from "./tenant";
import { acceptInvitationPage, chooseCompanyPage, consentPage, signInPage } from "./auth/pages";
import { consumeEvents } from "./events/deliver";
import { consumeImports } from "./imports/consume";
import { audit } from "./guard/log";
import { createServer } from "./server";

// The Durable Object class must be exported from the Worker's entry file, where Cloudflare looks for
// it (cloudflare.config.ts, exports). The /mcp handler below stays stateless: tools reach a user's
// object through src/state/.
export { UserState } from "./state/user-state";
// Step 15: one per company, for its event subscriptions.
export { CompanyEvents } from "./state/company-events";
// Step 13: the report Workflow's class, for the same reason. It runs in this Worker, not in a request.
export { GenerateSalesReport } from "./reports/workflow";

// Created once, when the Worker starts. The handler keeps no request data:
// for every request it calls createServer to build a fresh McpServer.
// We pass the factory itself, never a server instance (Cloudflare handler API docs).
// `legacy` is left at its default ("stateless"), so older clients can still connect.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// This server's identity as an OAuth protected resource. Tokens must name it as their audience
// and our auth server as their issuer (the `issuer` in /.well-known/oauth-authorization-server).
const MCP_RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;
const ISSUER = `${env.BETTER_AUTH_URL}/api/auth`;

// The token is valid, but the user isn't (or is no longer) a member of the company it names.
// 403 with no data; the message tells the person how to recover.
function notAMember(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32003,
        message:
          "You're not a member of the company this connection was made for. Disconnect the server, connect again and choose a company you belong to.",
      },
      id: null,
    },
    { status: 403 },
  );
}

// requireMcpAuth checks the bearer token's signature (against our own keys in D1), issuer,
// audience and expiry. A missing or bad token gets a 401 whose WWW-Authenticate header points at
// /.well-known/oauth-protected-resource/mcp, which is how Claude and ChatGPT find where to sign in.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    // Then the tenant module, once per request: the token's company must be one the user still
    // belongs to in D1, with their current role and the company's tier read fresh. A removed
    // member or a demoted admin is caught here on their very next call.
    const requestId = crypto.randomUUID();
    const tenant = await resolveTenant(claims, requestId);
    if (!tenant) {
      const known = (value: unknown) => (typeof value === "string" ? value : "unknown");
      audit({ orgId: known(claims.org_id), userId: known(claims.sub), requestId }, "connect", "forbidden", { app: known(claims.azp) });
      return notAMember();
    }

    return handler.fetch(request, {
      authInfo: {
        // Left empty on purpose. The token has done its job, and no tool needs it. So no tool can log it
        // or pass it on to another service, even by mistake.
        token: "",
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(MCP_RESOURCE),
        // The tenant context, read by createServer and handed to every handler.
        extra: { tenant },
      },
    });
  },
  {
    resource: MCP_RESOURCE,
    issuer: ISSUER,
    // Every request needs at least this: also the ones that aren't tools, such as skills, tasks and
    // events. Without it: 403. What each tool needs on top of it is in src/auth/scopes.ts.
    requiredScopes: [SALES_READ],
    // An app that signs in for the first time is told about all three. The person then chooses on the
    // consent page which of them it really gets.
    challengeScopes: TOOL_SCOPES,
  },
);

// OAuth 2.1 allows only the S256 PKCE method. Better Auth 1.7.29 already requires PKCE and refuses
// "plain" (checked in @better-auth/oauth-provider's source), but its docs don't promise it, so we
// keep this explicit gate in front as a second line of defence that a later upgrade can't remove.
// It checks GET requests only: the parameters of a POST to /oauth2/authorize are in the body,
// which Better Auth validates itself, and reading the body here would consume it.
function rejectWeakPkce(url: URL): Response | null {
  if (url.searchParams.get("code_challenge") && url.searchParams.get("code_challenge_method") === "S256") return null;
  return Response.json(
    { error: "invalid_request", error_description: "PKCE with code_challenge_method=S256 is required." },
    { status: 400 },
  );
}

// Wrap the handler in a fetch method instead of exporting it directly:
// a function default export is treated as a WorkerEntrypoint class. The explicit types on fetch
// break a loop: cloudflare.config.ts imports this module to type Env, so Env must not be needed
// to work out the type of this export.
export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/auth/oauth2/authorize" && request.method === "GET") {
      const refusal = rejectWeakPkce(url);
      if (refusal) return refusal;
    }

    // Better Auth answers its own API and every discovery document MCP clients look for:
    // /.well-known/oauth-protected-resource[/mcp]       which auth server protects /mcp (RFC 9728)
    // /.well-known/oauth-authorization-server/api/auth  that server's endpoints (RFC 8414)
    // /api/auth/.well-known/openid-configuration        the same, in OpenID Connect form
    if (path.startsWith("/api/auth/") || path.startsWith("/.well-known/")) return auth.handler(request);

    if (path === "/sign-in") return signInPage();
    if (path === "/choose-company") return chooseCompanyPage();
    if (path === "/consent") return consentPage();
    if (path === "/accept-invitation") return acceptInvitationPage();

    // /mcp only with a valid token for a company the user belongs to.
    if (path === "/mcp") return protectedMcp(request);

    return new Response("Not Found", { status: 404 });
  },

  // Background work: messages from the import queue (step 12), the events queue (step 15), and their
  // dead-letter queues. No user is waiting, and there is no token: see src/imports/consume.ts and
  // src/events/deliver.ts.
  async queue(batch: MessageBatch): Promise<void> {
    if (/-events(-dlq)?$/.test(batch.queue)) await consumeEvents(batch);
    else await consumeImports(batch);
  },
} satisfies ExportedHandler<Env>;
