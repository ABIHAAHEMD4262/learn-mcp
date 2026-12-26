import { ProtocolError, type ServerContext, requireScopes } from "@modelcontextprotocol/server";

// Step 16, prompt 3: what an APP may do with a person's token.
//
// A scope and a role answer two different questions, and both must say yes:
// - the scope is in the token: what did the person allow THIS APP to do? The person chooses on the
//   consent page (src/auth/pages.ts). The SDK checks it before the tool runs.
// - the role is in D1, read fresh on every request (src/tenant/): what may THIS PERSON do in the company
//   today? The SDK knows nothing about it, so every admin tool still checks tenant.role itself.
//
// So a member who allows everything still can't remove anyone, and an admin's chart app, allowed only to
// read, can't either.

export const SALES_READ = "sales:read";
export const SALES_WRITE = "sales:write";
export const COMPANY_ADMIN = "company:admin";

export const TOOL_SCOPES = [SALES_READ, SALES_WRITE, COMPANY_ADMIN];

// The sign-in scopes Better Auth offers by default. offline_access lets an app stay connected.
export const SIGN_IN_SCOPES = ["openid", "profile", "email", "offline_access"];

// Every tool names one of these as its scopeChallenge (test/scopes.test.ts fails if one doesn't). A token
// without the scope gets HTTP 403 with a WWW-Authenticate header that names what is missing, so an app
// can ask the person for it. sales:read is named each time, so an app that asks again keeps it.
export const canRead = requireScopes(SALES_READ);
export const canWrite = requireScopes(SALES_READ, SALES_WRITE);
// The tools that only a company's admins can use.
export const canAdminister = requireScopes(SALES_READ, COMPANY_ADMIN);

// requireScopes covers tools, resources and prompts. Other methods that change something, such as
// tasks/cancel, call this in their handler. By then the answer has started, so it is an error in the
// answer and not an HTTP 403.
export function requireWriteScope(ctx: ServerContext): void {
  if (ctx.http?.authInfo?.scopes.includes(SALES_WRITE)) return;
  throw new ProtocolError(-32003, `Forbidden: this app may only read. Connect it again and allow "${SALES_WRITE}". Nothing was changed.`);
}
