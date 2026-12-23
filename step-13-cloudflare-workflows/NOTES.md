Live MCP URL: https://learn-mcp-step-13.abiha-mcp-2.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows

## What I built

A yearly sales report has several steps, and then it waits for a person. That is too long for one tool call. In this step a **Workflow** does the work in the background and remembers every finished step.

- **`start_sales_report`** starts a run for one year and returns a run ID straight away. Any member of the company can use it.
- **`get_report_status`** shows the step the run is on and, once the report is built, its numbers.
- **`approve_report`** approves a report that is waiting. Only company admins can use it.
- **`generate_sales_report`** (`src/reports/workflow.ts`) is the Workflow. It builds the report, waits up to 7 days for the approval, and publishes the report.

The path of a report: tool → Workflow run → `reports` table in Neon → status tool → approval → published.

Until a report is published, only the person who started it and the admins can see it.

## The steps, and why each one can safely run again

If a step fails, Cloudflare tries only that step again, up to 4 more times. The steps before it are not repeated, because their results are saved.

| Step | What it does | Why running it twice is safe |
| --- | --- | --- |
| `prepare` | Finds the last order to include | It changes only the progress text, and no page has been read yet |
| `read orders page N` | Adds up 500 orders at a time | It changes no sales data, only the progress text. New orders are left out, because the last order is fixed |
| `add up totals` | Joins the pages into one report | It changes only the progress text, and the same pages give the same totals |
| `save report` | Saves the report in Neon | It only changes a report that is still running |
| `wait for approval` | Sleeps until an admin approves | It writes nothing |
| `publish report` | Shows the report to the company | It only publishes a report that is still waiting |

## What happens while a run waits

The run sleeps and uses no CPU time. Cloudflare keeps its saved steps, so it survives a new deploy. `approve_report` sends an event, and the event wakes the run. If nobody approves within 7 days, the report is marked as expired.

## Tenant isolation

- Every run carries the tenant envelope: company, user and request ID. It comes from the sign-in token, never from a tool input.
- Every step reads and writes through `forTenant`, so row-level security applies. A company with its own database gets its report from there.
- `get_report_status` and `approve_report` answer the same for another company's run ID as for a made-up one.
- **Rights are checked again right before publishing.** An approval can be days old. The run asks the database whether the approver is still an admin and the starter is still a member. If not, the report is refused and the reason is recorded. The tests demote the approver, remove the approver and remove the starter between approval and publish. The report is not published in any of them.

## Tests

There are 434 tests, and all of them pass in one full run (`npm test`). The connection to Neon sometimes drops on my computer, and then I run the failed file again on its own.

To see that a failed step is tried again:

```
npx vitest run test/report-workflow.test.ts -t "retries"
```

This test makes two steps fail twice on purpose, and the report still comes out right.

## Resources this step owns

In my second Cloudflare account, like steps 11 and 12:

- Worker `learn-mcp-step-13`, with the Durable Object class `UserState`
- Workflow `learn-mcp-step-13-generate-sales-report`
- Queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq`
- D1 `learn-mcp-step-13-auth`
- KV `learn-mcp-step-13-config`
- Hyperdrive `learn-mcp-step-13-db` and `learn-mcp-step-13-enterprise-db`, with caching off
- Neon branches `step-13` (deployed) and `step-13-dev` (local and tests), in the Neon project `learn-mcp-2`

## How to run, test and deploy

Inside the `step-13-cloudflare-workflows` folder. Secrets stay in `.dev.vars`, which is never committed.

1. `npm install`
2. `npx cf auth activate second-account`
3. `npm run db:migrate`, then `node --env-file=.dev.vars scripts/migrate.ts --target=step-13` for the deployed branch
4. `npm run typecheck` and `npm test`
5. `node --env-file=.dev.vars scripts/connector-password.ts --target=step-13`
6. `npm run deploy:first` the first time, then `npm run deploy`
7. `node --env-file=.dev.vars scripts/seed-company.ts <company-id> --target=step-13`

To watch the runs:

```
npx cf workflows instances list --workflow-name learn-mcp-step-13-generate-sales-report
npx cf workflows instances get <run-id> --workflow-name learn-mcp-step-13-generate-sales-report
```

The first command lists the runs. The second shows every step of one run, with its start, its end and each try.

## How each client showed it

Both clients built a report for 2026: 260 orders, $19,740.53 in revenue and $75.93 for an average order. The order count and the revenue match a query on the database.

| | Claude | ChatGPT |
| --- | --- | --- |
| Report ready, waiting for approval | [claude.png](claude.png) | [chatgpt.png](chatgpt.png) |
| Report approved and published | [claude-approved.png](claude-approved.png) | [chatgpt-approval.png](chatgpt-approval.png) |
| How it showed the numbers | A small table and a summary in words | A bar chart and tables |

ChatGPT also asked me to confirm before it approved the report, because an approval can't be undone.

## Reflection

- **What I learned:** In this step I learned about Workflows, where the work is written as a list of steps. It includes durable execution, retries, `step.sleep` (leave it to cool for an hour) and `step.waitForEvent` (don't deliver until the customer says yes).
- **What was hard and how I got past it:** The problem I faced was that the connection to Neon dropped while I was setting the password. I ran the same command again when the connection was back, and it worked.
- **What I will learn next on my own:** How to handle work that takes longer than a single request.
