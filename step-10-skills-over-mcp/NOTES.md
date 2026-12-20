Live MCP URL: https://learn-mcp-step-10.abiha-dev.workers.dev/mcp


# Step 10: Skills over MCP

## What I built

Until step 9 my server gave the model tools and widgets. In this step it also gives **skills**: a `SKILL.md` file that tells the model how to do a job, step by step, using those tools. A tool is what the model can do. A skill is how to do the job well.

I used the standard extension that comes with the MCP SDK (`@modelcontextprotocol/server/ext/skills`). It answers `skills/list` and `skills/get`, serves the files with `resources/read`, and makes a digest (a fingerprint) of each file. What I still decide is which skills each caller can see, and that the results are cached as private.

**Two skills:**
- **monthly-sales-review** (`skills/monthly-sales-review/SKILL.md`): the same for every company. It tells the model which tools to call and in which order, which widgets the user sees, and how to write a short review. It holds no company's data.
- **company-playbook**: each company gets its own. The server builds it from that company's settings in Neon: the monthly sales target, what its product terms mean, and the sign-off steps.

**One new tool:** `update_company_playbook` changes the playbook. Only an admin can use it, and the text has tight length limits. The settings are in a new table, `company_playbook` (migration 0012), with row-level security.

## Tenant isolation

- The company comes only from the sign-in token, never from the input. Every company's playbook has the same URI (`skill://company-playbook/SKILL.md`), so there is no other company's address to guess.
- The playbook is read from Neon through `forTenant`, so row-level security also blocks other companies' rows.
- Skill lists and contents are returned with `cacheScope: "private"`, so a shared cache can't give one company's playbook to another.
- An admin writes the playbook but the model reads it, so the text goes in as quoted data under its own heading, not as instructions. Line breaks and hidden characters are refused.
- When the settings change, the digest changes too, so the client can see that the skill is new.

`test/tenancy/skills.test.ts` checks all of this with two companies through `skills/list`, `skills/get` and `resources/read`, and checks that a member can't use the admin tool. 17 of 17 pass. The full suite passed too, 299 of 299. After that I changed two tool descriptions and the test time limit, and ran only the tests for those parts again.

I tested the live server with one company. The two-company check is in the automatic tests.

## Tools vs. skills

No tool description had a long procedure in it, so I moved nothing into the skill. Two rules went the other way: "don't add up numbers yourself" and "amounts are in the company's currency" are now in the descriptions of `get_sales_summary` and `list_orders` too. They must hold on every call, and an app that doesn't load the skill still reads the descriptions. ChatGPT showed me why this matters.

## Resources this step owns

- Worker `learn-mcp-step-10`
- D1 `learn-mcp-step-10-auth`
- KV `learn-mcp-step-10-config`
- Neon branches `step-10` (deployed) and `step-10-dev` (local and tests), in a second Neon project, `learn-mcp-2`
- Hyperdrive `learn-mcp-step-10-db` and `learn-mcp-step-10-enterprise-db`, with caching off

## How to run, test and deploy

Inside the `step-10-skills-over-mcp` folder. Secrets stay in `.dev.vars`, which is never committed.

1. `npm install`
2. `npm run db:migrate`, then `npm run db:migrate -- --target=step-10` for the deployed branch
3. `npm run typecheck` and `npm test`
4. `npx vitest run test/tenancy/skills.test.ts --reporter=verbose --silent` runs only the skill tests
5. `npm run deploy:first` the first time (it makes a new `BETTER_AUTH_SECRET`), then `npm run deploy`
6. `npm run db:seed -- <company-id> --target=step-10` adds the sample sales to my company
7. `npm run embed -- <company-id> --policies=shared --target=step-10` adds its policies

## How each client showed it

I asked both the same thing: "Prepare the monthly sales review for November 2026, using my company playbook."

- **Claude** (`claude.png`, `claude2.png`, `claude3.png`): it worked. The chat shows "Loaded skill monthly-sales-review (learn-mcp-step-10)". It showed the charts and the orders table, then wrote the review: 1,696.65 from 22 orders, against 1,646.02 in October. It used my playbook: below the 2,000 target, "case" means 12 units, and my two sign-off steps at the end.
- **ChatGPT** (`chatgpt.png`, `chatgpt2.png`): the tools and the chart worked and the numbers were the same. But it couldn't read the playbook. It said the target, product terms and sign-off steps were "Not available". It didn't make up a target, which is good.

**Support status:** on 19 December 2026 the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) showed "Partial" skills support for ChatGPT and nothing for Claude, but in my test Claude on the web loaded the skill and used the playbook.

## Problems

1. My Neon project reached its limit of 10 branches. I didn't want to delete the branches of steps that are still being graded, so I made a second Neon project, `learn-mcp-2`, with its own databases and branches.
2. Neon refused my password for the `mcp_connector` role as insecure. A long random password fixed it.
3. All the tests failed at first because the `compatibilityDate` was one day newer than my installed tools support. I set it to 2026-12-17.
4. The skill tests were all skipped with "Hook timed out in 10000ms". Setting up the test companies in Neon took longer than 10 seconds, so I raised the limit to 60 seconds in `vitest.config.ts`.
5. Some tests failed with "Connection terminated unexpectedly" from Neon, like in steps 8 and 9. Running them again fixed it.

## Project defence

Video: TODO (add the link)

## Reflection

- **What I learned:** In this step I learned about skills and how we use them in MCP. We use a skill when there is a repeated workflow or steps. We make a skill so we don't do one thing multiple times, and this gives us consistency in our project.
- **What was hard and how I got past it:** This step was easy. The one hard thing was that I went over the branch limit on my free Neon account, so I created a new project.
- **What I will learn next on my own:** The next step is 11, so I will learn about Durable Objects and how they work.
