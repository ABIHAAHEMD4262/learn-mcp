Live MCP URL: https://learn-mcp-step-06.abiha-dev.workers.dev/mcp


# Step 06: Neon production

## What I built
In step 5 the connector could only read. In step 6 I use **Hyperdrive**, which keeps database connections ready so a Worker does not open a new one on every request. The connector can now page through orders, give sales summaries and create orders safely, and the database itself refuses to show one company's rows to another company. The server's database user can insert orders but cannot update, delete or truncate any table.

**Three new tools:**
- `list_orders`: newest orders first, 20 per page, with filters for date, customer and product.
- `get_sales_summary`: totals by month, product or customer.
- `create_order`: saves an order in the database.

**Row-level security (RLS):** all companies share one database. Every business table has a rule that shows and accepts only the rows of the signed-in company. Every tool uses one `forTenant` helper that sets the company from the sign-in, never from what the model types. "Not found" errors never reveal that another company's row exists.

**Tests:** 136 tests pass. They include a matrix where company A tries to read, add, change and delete company B's rows, and it is refused each time. I planted three bugs on purpose to prove the tests work: the matrix caught two, and a new query check caught the third.

**What I found:** Neon's default owner role bypasses RLS, so the server never uses it. It connects with a separate limited role.

## Resources this step owns
- Worker: `learn-mcp-step-06`
- D1 auth database: `learn-mcp-step-06-auth`
- Neon branches: `step-06` (deployed) and `step-06-dev` (local and tests)
- Hyperdrive configuration: learn-mcp-step-06-db

## How to run, test and deploy
I ran every command in PowerShell, inside the `step-06-neon-production` folder. Passwords and connection strings stay in `.dev.vars`, which is never committed, so none of them are written here.

**1. Install and test**
- `npm install` installs the packages.
- `npm run typecheck` checks the TypeScript.
- `npm test` runs all 136 tests against my `step-06-dev` branch. It takes about 2 minutes, because on my computer there is no Hyperdrive and every call opens a new connection to Neon.

**2. The database user for the server**
- In the Neon SQL Editor, on both `step-06` and `step-06-dev`, I created the server's own user with `CREATE ROLE mcp_connector WITH LOGIN PASSWORD '...';`.
- Typing the password by hand went wrong, so I used `npm run db:connector-password`. It gives `mcp_connector` a new random password on `step-06-dev` and writes it into `.dev.vars` for me.

**3. Migrations**
- `npm run db:migrate` applies the migrations to `step-06-dev`.
- `npm run db:migrate -- --target=step-06` applies them to `step-06`, the branch the live server uses. Without `--target`, the script never touches `step-06`.
- `npx cf d1 migrations apply <D1 id> --dir migrations` creates the sign-in tables in the live D1 database. Adding `--local` does the same on my computer.

**4. Hyperdrive**
- `npm run db:connector-password -- --target=step-06` gives `mcp_connector` a new password on `step-06` and prints the `npx cf hyperdrive create` command with it. I ran that printed line myself, so the password never went into a chat.
- I called the configuration `learn-mcp-step-06-db`. It connects to the direct host of `step-06` (without `-pooler`) as `mcp_connector`.
- `npx cf hyperdrive edit <Hyperdrive id> --caching-disabled` turns the cache off, so one company can never get another company's cached answer.
- I put the Hyperdrive id in `cloudflare.config.ts`. The id is not a secret.

**5. Secrets and deploy**
- `npx cf auth login` logs me in to Cloudflare when the login has expired.
- The first deploy was `npm run deploy:first`. Cloudflare won't create a new Worker without its secret, so this makes a new `BETTER_AUTH_SECRET`, deploys with it from a temporary file, and deletes the file.
- From now on, `npm run deploy` publishes changes. To change the secret, I run `npx cf workers secrets update BETTER_AUTH_SECRET` and paste the value at its prompt.

**6. My company's data**
- After I signed up on the live server, `npm run db:seed -- <my company id> --target=step-06` copied the demo sales (260 orders) into my company.
- To check that requests go through Hyperdrive, I open the Cloudflare dashboard, then Hyperdrive, then `learn-mcp-step-06-db`, then **Metrics**.

## How each client showed it
- **claude.ai:** I give the two prompt.
1. Show my latest order. Claude called list_orders on the live server and got the newest page of orders, plus the total (260 orders, worth 19,740.53). It offers "the next page", which is the cursor at work: the server sends one small page at a time instead of every order at once.
2. Create an order for Lakeside Grocers: 2 of the first product in the top 5 list. Claude called create_order and made SO-00261 for Lakeside Grocers: 2 × LED bulb (4 pack) at 11.40. This shows:the order and its line were saved in one transaction, the price was copied from the product's current list price, the order went into your company, because the server sets the company from your sign-in, never from what Claude typed.
- **ChatGPT:** Prompts are same as in claude. Responses for prompt 
1. The same server works in a second client. ChatGPT counts 261 orders, so it sees SO-00261, which Claude created. Both apps read the same live database, through Hyperdrive.
2. ChatGPT created SO-00262, the next number, at the same price, 11.40. Writes work in both clients, and the numbering carries on.

## Problems
- Creating the Neon branches in the console took most of my time: I am confused how to set up a parent branch. After multiple attempts I finally understood how to create a branch in the Neon console through the guidance of claude code.

## Reflection
- **What I learned:** What Hyperdrive is and how to use it with Neon in production, and why the database owner role must not be used by the server.
- **What was hard and how I got past it:** The hard part for me is to run commands which is completely new for me but i read about these commands and understand it .
- **What I will learn next on my own:** Multi-tenancy.