import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth/auth";
import { resolveCaller } from "./auth/identity";
import { chooseCompanyPage, consentPage, signInPage } from "./auth/pages";
import { setNotesNotifier } from "./notes/changes";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler keeps no request data:
// for every request it calls createServer to build a fresh McpServer.
// We pass the factory itself, never a server instance (Cloudflare handler API docs).
// `legacy` is left at its default ("stateless"), so older clients can still connect.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// The handler's notify controls publish list-changed events to open `subscriptions/listen`
// streams. The notes store uses them to say "the note resources changed" after a write.
setNotesNotifier(handler.notify);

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
    // Then the company check, on every request: the token's company must be one the user
    // still belongs to in D1.
    const caller = await resolveCaller(claims);
    if (!caller) return notAMember();

    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    return handler.fetch(request, {
      authInfo: {
        token,
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(MCP_RESOURCE),
        // The verified caller, read by createServer and handed to the tools.
        extra: { caller },
      },
    });
  },
  { resource: MCP_RESOURCE, issuer: ISSUER },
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
// Wrangler treats a function default export as a WorkerEntrypoint class.
export default {
  async fetch(request) {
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

    // /mcp only with a valid token for a company the user belongs to.
    if (path === "/mcp") return protectedMcp(request);

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
