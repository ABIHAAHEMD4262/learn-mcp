# Architecture: the server's boundaries

Step 17, prompt 6. Coding agents write most of this code, so nobody reads every line. These rules guard the
shape of the server instead. `scripts/check-architecture.sh` checks them, and CI runs it on every push.
A rule and the code it governs never change in the same commit.

Abiha decides each rule.

## Rule 1: one door to the database

**Only `src/db/database.ts` may open a transaction or set the company (`app.tenant_id`).** Every tool goes
through its `forTenant` function. No other file may import the database driver.

- **What it prevents:** a query that runs without the right company, so that one company sees another's data.
- **Decided:** 2026-12-27
- **Why (Abiha's words):** "Every tool has one place to check, so a company can't forget to set the company. Option B will create a
  new place for every tool, which is difficult to check."

## Rule 2: one file builds the names

**Only `src/tenant/names.ts` may build the names of KV keys and Durable Objects** (`org:<company>:...`).
Other files ask it for a name.

- **What it prevents:** a name without the company in it, so that two companies share one cache entry or draft.
- **Decided:** 2026-12-27
- **Why (Abiha's words):** "Nobody can forget the company part. With option B each file may build its own names, and every file
  must be checked."

## Rule 3: each secret has one reader

**Only `src/auth/auth.ts` may read `BETTER_AUTH_SECRET`, and only `src/confirm/index.ts` may read
`CONFIRMATION_KEY`.**

- **What it prevents:** a tool that prints a secret in an answer or a log, or sends it to another server.
- **Decided:** 2026-12-27
- **Why (Abiha's words):** "Each secret may be read only by the one file that needs it. A tool can then never print a secret or
  send it anywhere by mistake. With option B a leak could come from any tool."

## Rule 4: tools sit on top

**`src/db`, `src/tenant`, `src/auth`, `src/sales` and `src/state` may never import from `src/tools`,
`src/widgets` or `src/server.ts`.** Tools may use those lower folders.

- **What it prevents:** a change in one tool that breaks the sign-in or the company check for every tool.
- **Decided:** 2026-12-27
- **Why (Abiha's words):** "A change in one tool then can't break the sign-in or the company check. With option B a small change in a
  tool could break the parts that keep companies apart."

## What the script checks for each rule

| Rule | Checks in `scripts/check-architecture.sh` |
| --- | --- |
| 1 | 1: the database driver. 2: transactions and setting the company. 3: the database connections, which only `src/tenant/router.ts` may choose |
| 2 | 4: names. 5: Durable Objects are opened only in `src/state/index.ts`. 6: KV is used only for settings and embeddings |
| 3 | 7 and 8: one reader for each secret. 9: the sign-in database is used only by `src/auth` and `src/tenant` |
| 4 | 11: the folders |
| The bootcamp's own rule | 10: no tool takes a company or user ID as input. The company comes from the verified token |

The script reads text, so it has limits. The top of the script lists what it cannot catch. The isolation tests
in `test/tenancy/` cover what a text search can't see.
