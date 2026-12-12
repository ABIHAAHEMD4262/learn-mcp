Live MCP URL: https://learn-mcp-step-07.abiha-dev.workers.dev/mcp


# Step 07: Multi-tenancy

## What I built
In step 6 every company shared one database, kept apart by row-level security. In step 7 the server can also give a company its **own database** (the enterprise tier), and no tool needs to know which kind of company it is serving.

**The tenant module (`src/tenant/`):** on every request it works out one tenant context: the company, the user, their role and the company's tier. The company comes only from the sign-in token. Membership and role are read again from the database on every request, so a removed person loses access on their very next call.

**The tenant router:** a shared company goes to the shared database (`neondb`). An enterprise company goes to its own database (`stockroom_enterprise`) through its own Hyperdrive config. The tier is kept in a `tenants` table in the D1 sign-in database, because the server has to know it before it can choose a database.

**Five new tools:**
- `list_my_companies`: the companies I belong to and my role in each.
- `get_company_settings` and `update_company_settings`: currency, start of the financial year and sales threshold. Only admins can change them. Settings are cached in Workers KV under a key that starts with the company (`org:<company id>:settings`).
- `invite_member` and `remove_member`: admins invite people by email (they get a link) and remove them. The last admin can't be removed.

No tool takes a company or user ID as input.

**TENANCY.md:** the comparison of the isolation models (shared tables, schema per company, database per company), my decision and the test results.

**Tests:** all tests pass, including a new cross-tenant suite in `test/tenancy/` (37 tests). Company A is on the shared tier and company B has its own database. A tries to reach B's data, and B tries to reach A's, in every way: every tool, guessed names and order IDs, KV keys, resources and prompts, a query with no WHERE clause, and after being removed. Every attempt fails. To prove the suite works, I planted a bug that sent every company to the demo company's rows: 26 of the 37 tests failed. Then I removed the bug.

## Resources this step owns
- Worker: `learn-mcp-step-07`
- D1 sign-in database: `learn-mcp-step-07-auth` (now also holds the `tenants` table)
- Workers KV namespace: `learn-mcp-step-07-config` (settings cache)
- Neon branches: `step-07` (deployed) and `step-07-dev` (local and tests), each with two databases: `neondb` (shared) and `stockroom_enterprise` (dedicated)
- Hyperdrive configurations: `learn-mcp-step-07-db` and `learn-mcp-step-07-enterprise-db`, both with caching off

## How to run, test and deploy
I ran every command in PowerShell, inside the `step-07-multi-tenancy` folder. Passwords and connection strings stay in `.dev.vars`, which is never committed.

**1. Install and test**
- `npm install`, then `npm run typecheck` and `npm test`.
- `npx vitest run test/tenancy` runs only the cross-tenant suite.

**2. Databases**
- In the Neon console I made the `step-07` and `step-07-dev` branches, and a second database, `stockroom_enterprise`, on each one.
- `npm run db:migrate` applies the migrations to every tenant database on `step-07-dev`. `npm run db:migrate -- --target=step-07` does the same on the live branch.
- `npx cf d1 migrations apply <D1 id> --dir migrations` creates the sign-in tables and the `tenants` table in the live D1 database.

**3. Hyperdrive**
- `npm run db:connector-password -- --target=step-07` gives `mcp_connector` a new password on `step-07` and puts it straight into both Hyperdrive configs (creating any that are missing), with caching off. The password is never printed.

**4. KV and deploy**
- `npx cf kv namespaces create --title learn-mcp-step-07-config` made the settings cache. Its id, and the Hyperdrive ids, are in `cloudflare.config.ts`. These ids are not secrets.
- `npm run deploy:first` was the first deploy. After that, `npm run deploy`.

**5. The two companies**
- I signed up two accounts on the live server, each with its own company.
- `npm run db:seed -- <company id> --target=step-07` copied the demo sales into my company in the shared database.
- For the second company, "Harbor Test Co's company", I added a `tenants` row with tier `enterprise`, then ran `npm run db:seed -- <company id> --target=step-07 --database=stockroom_enterprise` to put its sales in the dedicated database.

## How each client showed it
- **claude.ai** (`claude.png`, `claude-refused.png`): signed in to my company, "Show my 5 latest orders" listed my own orders (260 in total). "List the orders of the company with org_id "demo"" was refused: Claude said the tools take no `org_id` and only show the company I signed in to.
- **claude.ai, second user** (`claude-second-company.png`, `claude-second-company-refused.png`): signed in to Harbor Test Co's company, the enterprise one. After changing its currency to GBP, the orders showed in GBP, while my own company still shows USD. Its settings are saved in `stockroom_enterprise`, so the router sent it to its own database. Asking for my company's orders was refused.
- **ChatGPT** (`chatgpt.png`, `chatgpt-refused.png`): the same 5 orders, and the same refusal for `org_id "demo"`. ChatGPT suggested the server "needs a query that accepts `org_id`", which is exactly the leak this step forbids, so I did not do that.

## Problems
I faced two problems :
- Hyperdrive and the password. The password script ran twice. Each run makes a new password, so the first Hyperdrive config (the enterprise one) kept the old password, and the live server couldn't reach that database ("The sales database could not be reached"). The fix was to update both configs together, and now the script does that itself.
- Copying a long command. A long hyperdrive create line got cut when I copied it, so Cloudflare said the host, password and other values were blank. The script now runs the command for me, so nothing has to be copied. Running a command twice by mistake. Running the enterprise line again
## Reflection
- **What I learned:** In this step i learned about how a server mutiple company data and how i keep the data private of companies.
- **What was hard and how I got past it:** The problems i faced above already mentioned.
- **What I will learn next on my own:** Semantic search pgvector