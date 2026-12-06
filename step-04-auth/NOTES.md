Live MCP URL: https://learn-mcp-step-04.abiha-dev.workers.dev/mcp

**Graders:** sign up with any email and password. Add the URL above as a custom connector in Claude or ChatGPT, choose "Create an account" on the sign-in page, then allow access. There is no email check.

# Step 04: Auth

## What I built
In step 03 the notes worked, but every user could see everyone's notes, and anyone with the URL could get in without permission. It was like an open gate.

In this step I added sign-in with Better Auth, and the server data is saved in a D1 database (users, sessions, companies, roles and registered apps). Now one company cannot see another company's data.

**Flow:** When a user adds the connector in Claude or ChatGPT, they see a sign-in page and enter an email and password. Then a consent screen asks if the app may use their notes. Without consent, the app cannot reach the notes. After that, Claude or ChatGPT gets a signed access token for that user and sends it with every request.

**Roles:** There are two roles, admin and member. Every user becomes admin of their own company when they sign up. An admin has one extra tool, `list_company_members`. If a member tries it, the tool returns an "admins only" error.

**Separate notes:** Every user has their own notes. The storage key is `org:<company>:user:<user>:note:<id>`.

**Four checks on every request:**
1. Signature: is the token genuine?
2. Audience: is the token meant for this server?
3. Expiry: is the token still valid?
4. Membership: is this user still a member of this company?

If there is no token or a bad one, the server answers 401 and tells the client where to sign in. If the user is no longer in the company, it answers 403 and returns no data. No tool takes a user ID or company ID as input; identity comes only from the token.

## How to run, test and deploy
- `npx wrangler d1 create learn-mcp-auth`: created the database.
- `npx wrangler d1 migrations apply learn-mcp-auth --local`, then `--remote`: created the tables on my computer, then in Cloudflare.
- `npx wrangler d1 migrations list learn-mcp-auth --remote`: checked that the migration was applied.
- `npx wrangler d1 execute learn-mcp-auth --remote --command "SELECT name FROM sqlite_master WHERE type='table'"`: listed the tables to confirm them.
- `npx wrangler secret put BETTER_AUTH_SECRET`: saved the secret, encrypted, in Cloudflare for the deployed Worker. It is never in git. Locally the secret is in `.dev.vars`, which is in `.gitignore`.
- `npm run typecheck` and `npm test`: all 38 tests in 3 test files passed. They cover sign-in and discovery, company membership, isolation between users and companies, the admin tool, and the notes tools from step 03.
- `npx wrangler deploy`: deployed the Worker and gave me the live URL above.

## Why DCR and not CIMD
With DCR, Claude or ChatGPT registers itself at the server's registration endpoint and the server saves a client ID. With CIMD, the app uses a web address as its client ID and the server downloads a page that describes the app. I chose DCR because a server that fetches URLs given by strangers can be tricked into calling internal addresses (SSRF), and Better Auth's CIMD fetcher is made for Node, not Workers. DCR was simpler and safer, and both Claude and ChatGPT support it.

## Security notes
- Tokens are checked for signature, issuer, audience and expiry, and each failure has its own test.
- Only PKCE S256 is accepted. Redirect URIs must match exactly, and registered apps must use https.
- Sign-in and sign-up are limited to 5 tries per minute per IP, with a test for the 6th try.
- `BETTER_AUTH_SECRET` is a Wrangler secret. Passwords and OAuth tokens are stored hashed. The one plain-text item is the browser session ID, so sessions last only 1 day.

## SSO vs Enterprise-Managed Authorization
SSO means a person signs in with their company account (like Okta) instead of a new password. Enterprise-Managed Authorization goes further: the company admin approves apps centrally, so each person skips the separate sign-in and consent screens. I did not build either one. Better Auth does not support the ID-JAG part yet, so I only wrote about them, as the step says.

## How each client showed it
- **claude.ai:** [write: how you added the connector, signed in, allowed access, which tools you used, and what a second account saw] Screenshot: `claude.png`
- **ChatGPT:** [write: how you added the connector, the consent screen, which tools you used] Screenshot: `chatgpt.png`

## Problems
- `wrangler dev` crashed with "ZodLazy is not a constructor" because the bundle loaded zod in the wrong order. I fixed it with a `"zod/v4": "zod"` alias in `wrangler.jsonc`.
- Better Auth's CLI can't reach D1, so the schema was generated from an in-memory SQLite copy (`scripts/auth-schema.config.ts`).
- [write: anything else you hit, for example the network "fetch failed" error that went away on retry]

## Reflection
- **What I learned:** I learned that DCR lets the client register itself, and why I picked it over CIMD (safer on Workers, no SSRF risk). I also learned that SSO means signing in with a company account, and that Enterprise-Managed Authorization lets the company admin approve apps so people skip the extra sign-in.
- **What was hard and how I got past it:** The zod crash, and the schema generation because the CLI couldn't reach D1. Choosing between DCR and CIMD was also hard; I compared the safety and effort of each.
- **What I will learn next on my own:** How relational databases work and how to connect a real business database to a remote MCP server.

Video : [Coming]
