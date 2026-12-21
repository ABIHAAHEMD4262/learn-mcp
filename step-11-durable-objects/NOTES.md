Live MCP URL: https://learn-mcp-step-11.abiha-mcp-2.workers.dev/mcp


# Step 11: Per-User State with Durable Objects

## What I built

My server keeps nothing in memory between two calls, so it couldn't remember an order that a user builds over several messages. In this step each user gets their own small storage place: a **Durable Object** called `UserState` (`src/state/user-state.ts`). It holds two things:

- **The draft order.** Four new tools use it:
  - `add_to_draft` starts or changes the draft. The quantity is the total wanted, and 0 removes the product.
  - `view_draft` shows it.
  - `clear_draft` throws it away.
  - `submit_draft` saves it as a real order in Neon, then clears the draft.
- **The write limit.** Each user can make 20 changes in any 60 seconds, in each company. All 9 tools that change something check it first. Over the limit, the tool says how many seconds to wait.

An **alarm** clears a draft that nobody has changed or tried to submit for 24 hours. When no requests come, the object sleeps and its memory is emptied, but its storage is kept. Cloudflare wakes it when the alarm is due.

## Why a Durable Object

- **Memory** is lost when the Worker stops, and the next call can reach another copy of the Worker.
- **KV** can be up to a minute old. Two calls could both read "19 used", and both would go ahead.
- A **Durable Object** has one copy for each name and counts the calls one at a time, so the limit is exact.

The real orders stay in Neon. The object only holds small, short-lived state.

## One draft never becomes two orders

Submitting touches two places, Neon and the Durable Object, and the connection can break in between. So `submit_draft` has three steps:

1. Lock the draft, so nothing can be added while it is being saved.
2. Save the order in Neon with the draft's ID on it. Migration `0013` adds that column, with a unique index.
3. Clear the draft.

If it stops halfway, the user submits again. The server finds the order that was already saved and doesn't make a second one.

## Tenant isolation

- Every object is named from the company and the user in the sign-in token: `org:<orgId>:user:<userId>`. No tool takes a company or user ID as input.
- Only `src/state/index.ts` can open an object. A test checks this.
- A person in two companies has a separate draft and a separate limit in each. A colleague in the same company can't see the draft.
- The order is saved through `forTenant`, so row-level security still applies in Neon.

`test/draft-order.test.ts` checks this with two companies, and the cross-tenant suite (`test/tenancy/cross-tenant.test.ts`) still passes, 39 of 39.

## Tests

There are 344 tests. After the last code change, every one passed, but not all in one run. In the full run, many tests failed or were skipped, and the errors we checked were lost connections to Neon. The 11 affected files then passed when they ran one at a time, two of them after more than one try.

The limit has its own test with truly simultaneous calls: 50 calls are sent at the same moment, and exactly 20 get through.

## Resources this step owns

This step is in my **second Cloudflare account**. The free plan allows 10 Hyperdrive configs in an account. Steps 6 to 10 already use 9, and they must stay live for grading. This step needs 2 more.

- Worker `learn-mcp-step-11`, with the Durable Object class `UserState`
- D1 `learn-mcp-step-11-auth`
- KV `learn-mcp-step-11-config`
- Hyperdrive `learn-mcp-step-11-db` and `learn-mcp-step-11-enterprise-db`, with caching off
- Neon branches `step-11` (deployed) and `step-11-dev` (local and tests), in the Neon project `learn-mcp-2`

## How to run, test and deploy

Inside the `step-11-durable-objects` folder. Secrets stay in `.dev.vars`, which is never committed.

1. `npm install`
2. `npx cf auth activate second-account` connects only this folder to the second Cloudflare account
3. `npm run db:migrate`, then `node --env-file=.dev.vars scripts/migrate.ts --target=step-11` for the deployed branch
4. `npm run typecheck` and `npm test`
5. `node --env-file=.dev.vars scripts/connector-password.ts --target=step-11` sets the database password and makes the two Hyperdrive configs
6. `npm run deploy:first` the first time (it makes a new `BETTER_AUTH_SECRET`), then `npm run deploy`
7. `node --env-file=.dev.vars scripts/seed-company.ts <company-id> --target=step-11` adds the sample sales to my company

To see the Durable Object: `npx cf durable-objects namespaces list`

## How each client showed it

I asked both to build an order for Greenleaf Market over several messages, change it, show it and submit it. Then I asked for 40 separate changes to test the limit.

| | Claude | ChatGPT |
| --- | --- | --- |
| Draft built and submitted | Order `SO-00261`, total 102.25 | Order `SO-00262`, total 102.25 |
| Draft after submitting | Empty | Empty |
| Write limit | 20 worked, then 3 were refused, and Claude stopped | 40 calls, and some were refused |
| Screenshots | [claude.png](claude.png), [claude-02.png](claude-02.png), [claude-03.png](claude-03.png) | [chatgpt.png](chatgpt.png), [chatgpt-02.png](chatgpt-02.png), [chatgpt-03.png](chatgpt-03.png) |

- **Claude** sent the calls one after another, about 1.5 seconds apart by its own count. The 21st call was refused.
- **ChatGPT** first said 25 worked and 15 were refused, then corrected itself to 21 and 19. More than 20 can work when the calls take longer than a minute, because the limit looks at the last 60 seconds. A model can count wrongly, so the exact proof is the test above.

## Problems

1. My free Cloudflare account was almost out of Hyperdrive configs, so I made a second account. Only the step 11 folder uses it.
2. The password script stopped with "cf hyperdrive list failed". The most likely reason was the account ID in `.dev.vars`. With the new account's ID in the file, it worked.
3. Many tests failed with "Connection terminated unexpectedly" from Neon. When many connections open at once from my computer, some don't get through. Now the tests run two files at a time, and running the failed files again one by one worked.

## Reflection

- **What I learned:** In this step i learned about Durable Objects and how they work. Each one has a label, for a specific locker. The storage inside the locker stays consistent and secure when nobody visits it. Each has its own alarm. When it rings, the locker can tidy itself. Each locker has only one clock.
- **What was hard and how I got past it:** This step was easy, but i faced one problem: my Cloudflare account reached its limit for creating Hyperdrive, so i decided to create a new account on Cloudflare.
- **What I will learn next on my own:** Next i will learn about Step 12: Background Work with Queues.
