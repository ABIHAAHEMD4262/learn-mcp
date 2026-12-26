Live MCP URL: https://learn-mcp-step-16.abiha-mcp-3.workers.dev/mcp

# Step 16: Security hardening

The threat model, each fix, the test that proves it, and how to change each secret are in [SECURITY.md](SECURITY.md). This page is the short version.

## What is new in this step

| What | Where | In one sentence |
| --- | --- | --- |
| Scopes | `src/auth/scopes.ts` | An app gets only what the person ticks when they connect: read, write or admin. |
| A real "yes" | `src/confirm/` | Nine tools do nothing until the person confirms. |
| One guard for all tools | `src/guard/` | It checks the input, limits the calls, marks people's text as data, and writes the audit log. |
| Service identity | `src/tenant/service.ts` | Work with no person behind it has its own name, and may write only its own tables. |

## Scope and role: two different checks

- **The scope** is about the app. `requireScopes` from the SDK checks it before the tool runs.
- **The role** is about the person. The SDK knows nothing about it, so our server reads it from the database on every call.

Both must say yes. A member who ticks "admin" still can't remove anyone.

## How a confirmation works

1. The first call changes nothing. It returns a question and a sealed note.
2. The person types a word, for example the email of the person to remove.
3. The second call brings back the note and the answer. The server checks the seal, and then acts.

The seal is tied to the company, the user, the tool and the exact input. It works once, for 5 minutes. An app that can't show a form gets the note as a `confirmationToken` and sends it back in a second call. That way is weaker, because the model carries the token.

These tools ask first: `remove_member`, `invite_member`, `add_policy_document`, `update_company_playbook`, `update_company_settings`, `clear_draft`, `approve_report`, `bulk_import_orders`, and `generate_sales_report` for more than a year.

## Tenant isolation

- The company still comes only from the token. A confirmation from company A is refused in company B, even for the same person.
- The limits are counted for each person in each company.
- Background work checks the person again before every write, and stops if they were removed or demoted.

## Test in Claude and ChatGPT

To do after the deploy: what I asked, what I saw, and the screenshots.

## Resources of this step

- Worker `learn-mcp-step-16`
- D1 `learn-mcp-step-16-auth` (sign-in data only)
- KV `learn-mcp-step-16-config`
- Hyperdrive `learn-mcp-step-16-db` and `learn-mcp-step-16-enterprise-db`, with caching off
- Queues `learn-mcp-step-16-order-imports` and `learn-mcp-step-16-events`, each with its `-dlq`
- Workflow `learn-mcp-step-16-generate-sales-report`
- Neon branches `step-16` (deployed) and `step-16-dev` (local and tests)

## How to run, test and deploy

Inside the `step-16-security-hardening` folder. Secrets stay in `.dev.vars`, which is never committed.

1. `npm install`
2. `npx cf auth activate third-account`
3. `npm run typecheck` and `npm test`
4. `npm run deploy:first` the first time, then `npm run deploy`
5. `node --env-file=.dev.vars scripts/seed-company.ts <company-id> --target=step-16`

## Reflection

TODO: my own three lines.

- **What I learned:**
- **What was hard and how I got past it:**
- **What I will learn next on my own:**
