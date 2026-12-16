Live MCP URL: https://learn-mcp-step-08.abiha-dev.workers.dev/mcp


# Step 08: Semantic Search with pgvector

## What I built

In this step my server can search by meaning, not only by words. Every company has its own sales policies (discounts, returns, credit terms). Each rule is saved as one passage with an embedding: 1,024 numbers from bge-m3 on Workers AI that show what the rule means. A question is turned into numbers the same way, and the closest passages are the answer, with the document and line number so the answer can cite it.

**The database (`db/migrations/0010` and `0011`):** pgvector in both Neon databases. New tables `policy_documents` and `policy_passages`, and a description plus embedding for every product. The company id and the vector are on the same row, and both tables have forced row-level security like step 7, so one company can never see another company's passages. `0011` adds HNSW indexes for cosine distance.

**Three new tools:**
- `search_sales_policy`: finds the top 3 rules for a question. If nothing is close enough it abstains and says the policies don't cover it.
- `find_products`: finds products by what you need, for example "something to stick addresses on parcels" finds Shipping labels.
- `add_policy_document`: admin only. Adds or replaces a policy document; it is split into rules, embedded and saved in one transaction.

**Retrieval eval (`evals/retrieval.json`):** 12 policy questions (10 that have an answer and 2 that don't) and 3 product questions. `npm run eval:retrieval` runs it in memory, with no database and no secret, and GitHub Actions runs it on every push.

**Tests:** 261 tests pass (16 files). They prove one company's search never returns another company's passage, a passage from another model is never compared, and the index keeps searching until each company gets its own results.

**What I found:**
- With bge-m3 and a cut-off of **0.58**: found in the top three **10/10**, correct abstentions **2/2**.
- The cut-off started at 0.5, but then "What time does the warehouse open on Saturdays?" got a returns rule (0.518). The lowest right answer scored 0.632, so I put the cut-off in the middle, 0.58.
- Product search by meaning found 3/3, so I didn't need hybrid search.
- EXPLAIN: at 15 passages Postgres still uses a Seq Scan, because reading 15 rows is cheaper than the index. When I switch the scan off, it uses `policy_passages_embedding_hnsw`, so the index is ready for when there are tens of thousands of passages.
- Cost per 1,000 passages: about 8 MB (4 MB rows + 4 MB index) and about $0.0002 to embed them. A million questions cost about $0.24.

## Resources this step owns

- Worker `learn-mcp-step-08`
- D1 `learn-mcp-step-08-auth` (sign-in and the tenants table)
- KV `learn-mcp-step-08-config`
- Neon branches `step-08` (deployed) and `step-08-dev` (local and tests), each with `neondb` and `stockroom_enterprise`
- Hyperdrive `learn-mcp-step-08-db` and `learn-mcp-step-08-enterprise-db`, with caching off
- Workers AI binding for bge-m3

## How to run, test and deploy

I ran every command in PowerShell, inside the `step-08-semantic-search-pgvector` folder. Passwords, connection strings and the Workers AI token stay in `.dev.vars`, which is never committed.

**1. Install and test**
- `npm install`
- `npm run typecheck`
- `npm test` (uses `step-08-dev` and the test embedder, so no AI calls)

**2. Databases**
- `npm run db:migrate` for `step-08-dev`
- `npm run db:migrate -- --target=step-08` for the deployed branch
- `npm run db:explain` shows the EXPLAIN plans and the cost per 1,000 passages

**3. Embeddings**
- `npm run embed -- <company-id> --policies=shared` embeds a company's policies and products
- add `--target=step-08` for the deployed branch

**4. Eval**
- `npm run eval:retrieval -- --check` (test embedder, the same as CI)
- `npm run eval:retrieval -- --model=bge-m3 --check` (the real model)

**5. Deploy**
- `npm run deploy:first` the first time (it makes a new `BETTER_AUTH_SECRET`)
- `npm run deploy` after that

**6. The two companies**
- Stockroom 's company (in Claude): the shared policies, where a new customer gets at most 10%.
- ABIHA 's company (in ChatGPT): the other policy set, where a new customer gets at most 15%.
- Both seeded with `npm run db:seed -- <company-id> --target=step-08` and embedded with `npm run embed`.

## How each client showed it

- **Claude** (`claude.png`, Stockroom 's company):
  1. "I've got a brand-new customer asking for a deal. How much off can I offer?" It said up to 10% on the first order (Discounts, line 1).
  2. "What time does the warehouse open on Saturdays?" It said the policies don't cover warehouse hours. This is the abstention.
- **ChatGPT** (`chatgpt.png`, ABIHA 's company):
  1. The same question. It said up to 15% (Discounts, line 1), and above 15% needs the sales director (line 3).
  2. The warehouse question. It said it couldn't find it in the policies and to ask the warehouse manager.

The same question gives each company its own rule.

## Problems

I faced three problems:
1. When I connected ChatGPT it went straight to the consent screen of my first company and didn't show sign up, because my browser was still signed in from Claude. I signed up the second account in a different window.
2. ChatGPT first said there was no discount rule. The second company was empty, so it was right. After seeding and embedding that company it said 15%.
3. With the cut-off at 0.5 the warehouse question got a returns rule, so I changed it to 0.58 after the eval.



## Reflection

- **What I learned:** In this step i learned how search by meaning works with embeddings and pgvector, and how to check it with an eval instead of guessing.
- **What was hard and how I got past it:** Choosing the cut-off was hard. The eval showed me the scores of right and wrong answers, so i picked the middle.
- **What I will learn next on my own:** Generative UI with MCP Apps.
