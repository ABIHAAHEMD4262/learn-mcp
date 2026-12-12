# TENANCY.md: how this server keeps companies apart

> Step 7, prompt 2. The comparison was drafted with Claude; the decisions below are mine. The test results section is filled in at prompt 7.

## The problem

Stockroom sells one server to many companies (tenants). Most are small distributors on a shared plan. One large retailer insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve all of them, and no company may ever see, change or even count another company's data.

## Three ways to keep company data apart

| | Shared tables with row-level security ("pool") | A schema per company ("bridge") | A database per company ("silo") |
| --- | --- | --- | --- |
| **What it is** | Every company's rows sit in the same tables, each with an `org_id`. Postgres row-level security (RLS) shows a transaction only the rows of the company it was set for. | Each company gets its own Postgres schema (`org_abc.orders`, `org_xyz.orders`) in one database. | Each company gets its own Neon database, ideally its own Neon project. |
| **Isolation** | Good, and enforced by the database: even a query that forgets its `WHERE org_id` sees only its own rows, because the policy is forced on every table. The guard is one policy, so one bad policy affects everyone. | Depends on the connection's `search_path` being set to the right schema every time. A forgotten or wrong setting reads another company. | Strongest. Another company's rows are in a different database the connection can't reach. The risk moves to picking the right connection. |
| **Cost** | Lowest: one database, one compute, one bill. | About the same as shared, but with more operational work (Neon: it "doesn't reduce operational complexity or costs"). | Highest per company: each project has its own compute and its own bill. Neon scales idle projects to zero, so a quiet one costs little, but plans cap the number of projects. |
| **Migrations** | One migration, run once. | The same migration run once per schema. With 800 companies that is 800 runs, and a failure halfway leaves schemas out of step. | The same migration run once per database. Needs a script that runs every pending migration on every tenant database, or one database drifts behind. |
| **Noisy neighbours** | One company's heavy import or report slows everyone. Fixed with per-company limits; a dedicated tier is the next step. | Same as shared: one compute. | None between companies: each has its own compute. |
| **Backups and restore** | One backup for all. Restoring one company means restoring the whole database somewhere else and copying that company's rows back. | Same database, so the same problem, and Neon notes it limits instant point-in-time restore per company. | Each company restores on its own, to its own point in time, without touching anyone else. |
| **Compliance and residency** | All companies' data in one region and one database. Hard to promise "your data is only in the EU" to one customer. | Same as shared. | Each Neon project can live in its own region, so a contract that names a country can be met. |
| **Scale limits** | Very large tables need indexes on `org_id` and tuning. | Thousands of schemas strain Postgres's catalog. | Connection limits and the plan's project cap. |

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy) (which recommends a project per tenant where you can), book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/) and [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/).

## Decision

1. **Every company starts in shared tables with row-level security** (the "shared" tier). This is what step 6 already built: `org_id` on every business row, one `tenant_rows` policy per table, the company set per transaction with `set_config('app.tenant_id', $1, true)`, and the `mcp_connector` role without `BYPASSRLS`. It is cheap, needs one migration, and the database itself blocks a forgotten filter.
2. **A company moves to its own Neon database (the "enterprise" tier) only for a written reason**: a contract that requires its own database, its own backup schedule, or a size that slows the others. Stockroom's large retailer is the first. For this step that database is a second database in the current Neon project (see below), which does not give a separate region or compute. Its database gets the same numbered migrations, the same `mcp_connector` role and the same RLS policies, so a bug in routing still can't show it another company's rows.
3. **Not a schema per company.** It costs as much work as a database per company without the isolation, restore or residency benefits.
4. **Tools never know the tier.** One tenant router turns the tenant context into the right database connection. A tool asks for "this company's data" and gets a transaction already scoped to it.

### Trade-offs we accept

- A shared-tier company can be slowed by a busy neighbour until per-company limits arrive (step 11 rate limits, step 20 plan limits).
- Each dedicated company needs its own Hyperdrive config and binding in `cloudflare.config.ts`, so adding one is a config change and a deploy, not a database row alone. That is acceptable for a handful of enterprise customers, not for hundreds.
- Migrations must run on every tenant database. `npm run db:migrate` will be extended to do that in one run (prompt 4), so no database is left behind.
- Closing a company means deleting its rows (shared) or its database (dedicated), plus its KV keys and, from later steps, its Durable Objects and queued work.

## Where the server touches company data today

| Place | What it touches | How it gets the company today | Plan for step 7 |
| --- | --- | --- | --- |
| Access token (`/choose-company` page) | The company the user picks when they connect | `org_id` claim, chosen once at connect time | Unchanged. A token speaks for one company for its whole life; to work in another company the user reconnects. |
| `src/index.ts` and `src/auth/identity.ts` | D1 `member` table | `resolveCaller` reads the role from D1 on every request | Becomes the **tenant module**: resolves `{ orgId, userId, role, tier, requestId }` once per request, re-checking membership and role every time. |
| `describe_schema` | Postgres catalog only, no company rows | No company needed | Unchanged, but routed through the tenant router so a dedicated company sees its own database's schema. |
| `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary` | Neon sales tables, read only | `forTenant(caller, ...)` plus their own `WHERE org_id` | Same call, but `forTenant` asks the tenant router which database to use. No change in the tools. |
| `create_order` | Neon orders and order lines, writes | `forTenant(caller, ..., "write")` | Same as above. |
| `list_company_members` | D1 `member` and `user` tables | `caller.orgId`, admin only | Takes the tenant context instead of the caller. |
| Resources and prompts | None since step 5 | n/a | None planned. If one is added, it gets the tenant context the same way tools do. |
| Workers KV | None yet | n/a | New in prompt 5: company settings cached under `tenantKey(ctx, "settings")`, which is `org:<orgId>:settings`. |
| Logs (`database.ts`, `tools/result.ts`, `list-company-members.ts`) | Error messages, no row data | No company in the log line | Every log line gets `orgId` and `requestId` from the tenant context, never row data or connection strings. |
| Background work | None yet | n/a | A `TenantEnvelope` type (`orgId`, `userId`, `requestId`) for queue messages, Workflow params, tasks and events in later steps, re-checked when handled. |

## Rules every change must keep

- The company comes only from the verified token. No tool, resource or prompt takes an `org_id` or `user_id` as input.
- Membership and role are checked against the database on every request, so a removal or demotion counts from the next call.
- Only the tenant router opens a database transaction or sets `app.tenant_id`. Tools never import the database driver.
- Every KV key, Durable Object name, cache entry and log field starts with the company, built with the tenant helpers.

### Where the tenants table lives: D1

The `tenants` table (org_id, tier, Hyperdrive binding name) lives in D1, in step 7's auth database (`learn-mcp-step-07-auth`), next to Better Auth's `organization` and `member` tables, not in Neon. The server must read a company's tier before it knows which database to open, and a table under row-level security can only be read once a company is set in a transaction on a database already chosen. Reading the tier from D1 avoids that circle. The tenant module reads it on every request, together with the membership and role check, so a company moved to another tier is routed correctly from the next call. A company with no row in `tenants` is treated as shared.

### Where the enterprise database lives: a second database in the current Neon project

The enterprise company's database is a second Postgres database in the current Neon project (on the `step-07` branch for the deployed server, and on `step-07-dev` for local work and tests), reached through its own Hyperdrive config. It gets the same numbered migrations, the same `mcp_connector` role and the same RLS policies as the shared database.

**What this does not give:** a database in the same Neon project shares that project's compute and region. So this choice keeps the enterprise company's rows in a separate database, with separate migrations and the option to restore it on its own, but it does **not** give it a separate region (no data-residency promise) or separate compute (a busy shared tier can still slow it, and the reverse). A customer whose contract needs either would move to its own Neon project, which is Neon's recommendation, behind the same tenant router with no change to the tools.

### Hyperdrive configs and the plan limit

Checked on 2026-12-11 with `npx cf hyperdrive list`: the account has **1** Hyperdrive config (`learn-mcp-step-06-db`). Cloudflare's [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/) allow **10 per account on the Workers Free plan** and 100 on Workers Paid. Step 7 needs two more (`learn-mcp-step-07-db` for the shared database and one for the enterprise database), which makes 3 of 10. Every later step that copies this design needs two more again, so old steps' configs should be deleted once those steps are graded (see `docs/costs-and-cleanup.md`).

## Company settings, members and invitations (prompt 5)

- **Settings** live in Neon (`company_settings`, migration 0009) under the same forced `tenant_rows` policy, so an enterprise company's settings sit in its own database. They are cached in Workers KV under `org:<orgId>:settings` (built with `tenantKey`) for 5 minutes, and the key is deleted after every change. KV is eventually consistent, so another Cloudflare location may show the old value for up to about a minute after a change. `mcp_connector` may insert a company's row and update its setting columns, but never `org_id`, never delete and never truncate. Only admins may change settings; the tool checks the role read on that request.
- **Members.** `invite_member` and `remove_member` are admin only and always act on the caller's own company from the token. People are named by email, never by an ID. Better Auth's organization endpoints need a signed-in browser session, not the connector's OAuth token, so the tools write through Better Auth's own database adapter. A removed member's token gets a 403 on its next request, because every request re-checks membership.
- **Invitations, and their limit.** The server sends no email. `invite_member` returns a link (`/accept-invitation?id=...`, valid 7 days, one open invitation per person) that the admin sends to the person themselves. The person signs in or signs up on that page and accepts; Better Auth checks that the signed-in email matches the invitation, that it is still pending and that it hasn't expired. **What this does not prove:** sign-up has no email verification in this bootcamp, so nobody's email address is verified. Anyone who gets hold of the link can sign up with the invited address and join. The protection is the unguessable invitation id in the link, plus the email match, not a verified mailbox. A production server would verify email addresses (or use the company's own sign-in, SSO) before accepting invitations, and Better Auth's `requireEmailVerificationOnInvitation` would then enforce it.

## Test results

Run on 2026-12-11 with `npx vitest run test/tenancy` (also part of `npm test`), against the step-07-dev branch: `neondb` (shared) and `stockroom_enterprise` (dedicated).

`test/tenancy/` sets up two companies: **A** on the shared tier, and **B** on the dedicated tier, routed to `stockroom_enterprise` by its row in D1's `tenants` table. Each has an admin and its own customer, product, order, flat-sheet row and settings, every name carrying the company's marker. Cara is a member of both. The dedicated database also holds the demo company's sample rows, so B's tests check row-level security inside a dedicated database too, not only that the two databases are apart.

| Attempt to cross the line | What the suite does | Result |
| --- | --- | --- |
| Every tool, every argument | A calls all 8 read tools with 19 argument sets and must never see B's marker or email; B the same for A, and must not see the demo rows that share its database. Cara, in both companies, sees only the company her token names. A coverage test fails if a tool is added without being listed. | Refused: no leak (3 tests + coverage) |
| Guessed names | A calls `create_order` with B's customer and product: refused with the same error as a made-up name, and B's order count is unchanged. B tries A's and the demo company's names. `list_orders` filtered by the other company's customer or product finds nothing. | Refused (3 tests) |
| Guessed order IDs | A `list_orders` cursor built from B's real order ID, and a B cursor built from a demo order ID in its own database, return only the caller's orders. | Refused (1 test) |
| Resource URIs and prompts | Lists name nothing of B. Guessed URIs (`orders://<B>/1`, `org:<B>:settings`, `note://<B>/x`) and a prompt called with B's `org_id` return an error and no data. | Refused (2 tests) |
| KV keys | Each company reads only its own settings, cached under `org:<orgId>:settings`. A value planted under the unscoped key `settings` and under B's key never reaches A. A key built for A can't be made to reach B's entry (`:` in a part is refused). | Refused (3 tests) |
| A query with its WHERE removed | `SELECT DISTINCT org_id FROM <table>` with no WHERE, through `forTenant`, on all 10 company tables: A sees only A; B, routed to its own database, sees only B and none of the demo rows there. A control test shows each database really holds more than one company, so these tests could fail. | Blocked by RLS (21 tests) |
| Switching company | A token for Ada naming B, and for Ben naming A: 403 and no data. A's admin can't change B's settings or remove B's admin. | Refused (2 tests) |
| Access after removal | B's admin removes Cara: her B token gets 403 on the next request, her A token still works and still shows only A. | Refused at once (1 test) |

**Result: 37 of 37 tests pass.** Every attempt to reach the other company failed.

**Does the suite catch a real leak?** A suite that has never failed proves little (practice question 7). So we planted a bug, with Claude: `forTenant` set the company to the demo company instead of the caller's (`set_config('app.tenant_id', 'demo', true)`). With that bug, **26 of the 37 tests failed**, including the WHERE-removed tests, the tool tests and the KV tests. The bug was then removed, and the suite passed again.

The whole step's suite (`npm test`, all files) also passes. When run on a home connection, a local run sometimes has one test fail with "the sales database could not be reached": that is the 5-second local connection limit to Neon, and the test passes when run again. The deployed Worker reaches Neon through Hyperdrive and doesn't have this problem.
