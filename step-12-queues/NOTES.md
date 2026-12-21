Live MCP URL: https://learn-mcp-step-12.abiha-mcp-2.workers.dev/mcp


# Step 12: Background Work with Queues

## What I built

A big import takes too long for one tool call. In this step the tool only starts the work, and the server finishes it in the background.

- **`bulk_import_orders`** takes CSV text (up to 1,000 orders and 100 KB). It checks the header and the size, writes one record in the `imports` table, puts the rows on a **queue** (50 rows in each message) and returns an import ID straight away. Only company admins can use it.
- **The consumer** (`src/imports/consume.ts`) is the part of the same Worker that takes messages from the queue. It checks each row, saves the good ones as orders and records why each bad one failed.
- **`get_import_status`** shows how many rows are saved, failed and left. Failed rows are grouped by reason, so the answer stays small.

The path of an import: tool → `imports` table → queue → consumer → orders in Neon → status tool.

## A message can arrive twice

Cloudflare Queues deliver every message **at least once**, so sometimes the same message comes twice. Two things stop double orders:

1. Every finished row is written in `import_rows`. If the message comes again, those rows are skipped.
2. Every imported order keeps its import ID and row number, and a unique index in the database (migration `0014`) refuses a second one.

The tests deliver the same message twice, and also at the same moment. Each order is saved once.

## Which errors are tried again

| Problem | Tried again? | Why |
| --- | --- | --- |
| Neon or D1 can't be reached | Yes, 3 more times, 30 seconds apart | It usually passes |
| Another order took the same order number | Yes, straight away | The next number is free |
| A bad row | No, it is recorded with a reason | The answer would be the same |
| The person may no longer import | No, the import is refused | The answer would be the same |

A message that fails every time goes to the **dead-letter queue**. Its own consumer marks those rows as failed, so the import still finishes and the user knows which rows to import again.

## Tenant isolation

- Every message carries the tenant envelope: company, user and request ID. It comes from the sign-in token, never from the CSV. A `company` column in the CSV is refused.
- The consumer checks that the import really belongs to that company and that person. A message changed to name another company saves nothing.
- **Rights are checked again** in the database right before each write. If the person was removed or is no longer an admin, the rest of the import is refused, and the reason is recorded. Orders already saved stay. Tests do both, a removal and a demotion, in the middle of an import.
- Orders are saved through `forTenant`, so row-level security applies, and a company with its own database gets its orders there.
- `get_import_status` shows only imports I started. Someone else's import looks the same as a made-up ID.

## If users could upload files

Now the CSV travels inside the chat, through the model, so it must stay small. With file uploads, `bulk_import_orders` would change like this:

1. A first tool gives the user a **pre-signed upload link** to Cloudflare R2. The link works for a few minutes, for one file, with a size limit.
2. The file is stored under a key that starts with the company: `org:<orgId>:imports/<importId>.csv`. The server chooses the key, never the user.
3. `bulk_import_orders` takes the import ID instead of the CSV text. The server builds the key from the sign-in token, so nobody can point it at another company's file.
4. The queue message says which part of the file to read, and the consumer reads the rows from R2.
5. The file is deleted when the import ends.

The model never sees the file, so an import could have many thousands of rows. The rest stays the same: the envelope, the fresh check of rights, no double orders, and the status tool.

## Tests

There are 395 tests, and all of them pass. I ran them in four groups at the same time.

## Resources this step owns

In my second Cloudflare account, like step 11:

- Worker `learn-mcp-step-12`, with the Durable Object class `UserState`
- Queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`
- D1 `learn-mcp-step-12-auth`
- KV `learn-mcp-step-12-config`
- Hyperdrive `learn-mcp-step-12-db` and `learn-mcp-step-12-enterprise-db`, with caching off
- Neon branches `step-12` (deployed) and `step-12-dev` (local and tests), in the Neon project `learn-mcp-2`

## How to run, test and deploy

Inside the `step-12-queues` folder. Secrets stay in `.dev.vars`, which is never committed.

1. `npm install`
2. `npx cf auth activate second-account`
3. `npm run db:migrate`, then `node --env-file=.dev.vars scripts/migrate.ts --target=step-12` for the deployed branch
4. `npm run typecheck` and `npm test`
5. `node --env-file=.dev.vars scripts/connector-password.ts --target=step-12`
6. `npm run deploy:first` the first time, then `npm run deploy`
7. `node --env-file=.dev.vars scripts/seed-company.ts <company-id> --target=step-12`

To see how many messages are waiting: `npx cf queues list` shows each queue's ID, then `npx cf queues metrics get <queue-id>`. After both imports, both queues had 0 messages waiting.

## How each client showed it

Each sample file has rows that are wrong on purpose.

| | Claude | ChatGPT |
| --- | --- | --- |
| File | [samples/orders.csv](samples/orders.csv), 12 orders | [samples/orders-2.csv](samples/orders-2.csv), 6 orders |
| Result | 7 saved, 5 failed | 3 saved, 3 failed |
| Import started | [claude.png](claude.png) | [chatgpt.png](chatgpt.png) |
| Status with failed rows | [claude-02.png](claude-02.png) | [chatgpt-02.png](chatgpt-02.png) |

Both clients said that the orders were not saved yet when the import started, and both warned me to import only the failed rows again.

## Reflection

- **What I learned:** In this step I learned about queues. It is like a waiter who writes an order ticket, puts it on the rail and goes back to the customer, as our import tool does. The queue is the rail. The consumer is the cook, who takes the tickets and does the work later. The cook also takes several tickets at once, and this is called batching.
- **What was hard and how I got past it:** In this step nothing was hard, but the concept of queues takes time to understand.
- **What I will learn next on my own:** Next I will learn about Cloudflare Workflows.
