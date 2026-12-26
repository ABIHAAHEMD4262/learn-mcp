import { mcp } from "@better-auth/mcp";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { SIGN_IN_SCOPES, TOOL_SCOPES } from "./scopes";

// Better Auth's settings, kept apart from the Worker so two callers can share them:
// - src/auth/auth.ts builds the real auth instance on the D1 binding;
// - scripts/auth-schema.config.ts builds one on an empty in-memory SQLite database,
//   only so Better Auth's CLI can write the D1 schema as SQL (the CLI can't reach D1).
// Nothing here imports `cloudflare:workers`, which Node can't load.
//
// The plugin list decides which tables exist, so any plugin change here means
// generating a new migration.

export type AuthSettings = {
  database: BetterAuthOptions["database"];
  // The Worker's own origin, such as https://learn-mcp-step-16.<subdomain>.workers.dev.
  baseURL: string;
  // Signs sessions and encrypts secrets at rest. Never committed (see .dev.vars.example).
  secret: string;
  // The IDs of the companies a user belongs to, read fresh from the member table.
  // Passed in (not imported) so this file stays free of `cloudflare:workers`.
  companyIdsFor: (userId: string) => Promise<string[]>;
};

export function buildAuthOptions({ database, baseURL, secret, companyIdsFor }: AuthSettings) {
  return {
    database,
    baseURL,
    secret,
    basePath: "/api/auth",

    // People sign in to *our* server with an email and password. Sign-up stays open with no
    // email verification, so graders can create their own accounts.
    emailAndPassword: { enabled: true },

    // Browser sessions on our sign-in pages last 1 day (Better Auth's default is 7). Session ids
    // are stored as plain text in D1, so a short life limits what a leaked database row is worth.
    // This doesn't change the access tokens Claude and ChatGPT hold, which have their own expiry.
    session: { expiresIn: 60 * 60 * 24 },

    // Counters live in D1 (a `rateLimit` table), not in memory: Cloudflare runs many copies of
    // the Worker, and an in-memory counter would reset per copy. Sign-in and sign-up get a much
    // tighter limit than the rest, to slow down password guessing.
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 5 },
      },
    },

    // On Cloudflare the caller's real IP is in cf-connecting-ip, set by Cloudflare itself.
    // X-Forwarded-For (Better Auth's default) can be sent by anyone, so we don't trust it.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    // The JWT plugin's own /token endpoint hands out session JWTs signed with the same key as
    // our access tokens. MCP clients never need it, so it is switched off (Better Auth MCP docs).
    disabledPaths: ["/token"],

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company from their first sign-up: a personal one, where
          // they are the admin. Later steps add ways to join a real company.
          after: async (user, context) => {
            // context is null only for internal calls without a request; sign-up always has one.
            if (!context) return;
            const adapter = context.context.adapter;
            const company = await adapter.create<{ name: string; slug: string; createdAt: Date }, { id: string }>({
              model: "organization",
              data: { name: `${user.name}'s company`, slug: `personal-${user.id.toLowerCase()}`, createdAt: new Date() },
            });
            await adapter.create({
              model: "member",
              data: { organizationId: company.id, userId: user.id, role: "admin", createdAt: new Date() },
            });
          },
        },
      },
      session: {
        create: {
          // Start each new session in one of the user's companies, so a user with a single
          // company never has to pick. The company picker can change it during sign-in.
          before: async (session) => {
            if (session.activeOrganizationId) return;
            const [first] = await companyIdsFor(session.userId);
            return { data: { ...session, activeOrganizationId: first ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs, so /mcp can verify them with the published keys.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants) with members and roles. The creator is an admin, so the only roles
      // are admin and member.
      organization({ creatorRole: "admin" }),

      // The OAuth 2.1 authorization server for MCP clients. It *is* Better Auth's OAuth
      // provider, so oauthProvider() is never registered beside it.
      mcp({
        // Tokens are audience-bound to this URL, and /mcp rejects any token meant for another server.
        resource: `${baseURL}/mcp`,

        // Our own pages (src/auth/pages.ts). Better Auth sends the user to each with a signed
        // copy of the original authorization request, which the page sends back unchanged.
        loginPage: "/sign-in",
        consentPage: "/consent",

        // Dynamic Client Registration: Claude and ChatGPT register themselves without an
        // account. We don't add CIMD (see NOTES.md for why). PKCE stays required for every
        // registered client (clientRegistrationRequirePKCE defaults to true), and redirect URIs
        // are matched exactly because we never set validateRedirectUri.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // Only the grants a person signing in needs. client_credentials (a machine acting with
        // no user behind it) is left out, so every token belongs to a signed-in user.
        grantTypes: ["authorization_code", "refresh_token"],

        // What an app can ask for (step 16, ./scopes.ts). Nothing outside this list is ever granted.
        scopes: [...SIGN_IN_SCOPES, ...TOOL_SCOPES],

        // In seconds. The same as the library's defaults today, but written here so that an upgrade can't
        // make them longer without us noticing. A stolen access token is useless after an hour.
        accessTokenExpiresIn: 60 * 60,
        refreshTokenExpiresIn: 60 * 60 * 24 * 30,

        // The company picker. After sign-in, and before consent, the user chooses which
        // company this connection works in. That choice ends up in the token.
        postLogin: {
          page: "/choose-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const companies = await companyIdsFor(user.id);
            const active = session.activeOrganizationId as string | null | undefined;
            const activeIsValid = typeof active === "string" && companies.includes(active);
            // Returning from the picker: the request alone proves nothing (Better Auth docs),
            // so check that the session now names a company the user really belongs to.
            if (isContinuation) return !activeIsValid;
            // First pass: skip the picker only when there's nothing to choose.
            return !(companies.length === 1 && activeIsValid);
          },
          // Consent, and the tokens issued from it, are tied to the chosen company.
          consentReferenceId: async ({ user, session }) => {
            const active = session.activeOrganizationId as string | null | undefined;
            const companies = await companyIdsFor(user.id);
            if (typeof active !== "string" || !companies.includes(active)) {
              throw new APIError("BAD_REQUEST", { message: "Choose a company before continuing." });
            }
            return active;
          },
        },

        // Puts the chosen company in every access token as `org_id`. /mcp still checks the
        // member table on each request, so a removed user loses access straight away.
        customAccessTokenClaims: async ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),
    ],
  } satisfies BetterAuthOptions;
}
