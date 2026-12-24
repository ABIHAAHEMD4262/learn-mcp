Live MCP URL: https://learn-mcp-step-14.abiha-mcp-2.workers.dev/mcp

# Step 14: Long-Running Work with Tasks

## What I built

In step 13 a Workflow builds a sales report in the background. In this step the same Workflow is also an **MCP task**. The app gets a task ID at once, follows the task, and collects the report when it is ready.

- **`generate_sales_report`** makes a report for a start month and an end month, up to 60 months.
- **`tasks/get`** gives the state of the task, and the report when it is built.
- **`tasks/update`** takes the answer to a question.
- **`tasks/cancel`** stops the report and its Workflow run.
- **TaskStatus** is a small card in the chat. It shows the progress first and then the numbers.

The task ID, the Workflow run ID and the report ID are the same ID. The task is not stored in a second place. Its state is worked out from the report's row in Neon and the Workflow run.

## The states of a task

| Task state | What it means here |
| --- | --- |
| `working` | The report is being built |
| `input_required` | A report over 12 months waits for a yes from the person who started it |
| `completed` | The report is built and saved |
| `failed` | The run stopped because of an error |
| `cancelled` | Someone stopped it, the answer was no, or nobody answered in one day |

The task ends when the report is **built**. The approval by an admin comes later, with `approve_report` from step 13.

## What an app without Tasks gets

Not every app supports Tasks, so the server checks this on every request.

| | With Tasks and forms | Without them |
| --- | --- | --- |
| Start | A task ID | A run ID in words |
| Follow | `tasks/get` | `get_report_status` |
| A report over 12 months | The task shows a form | The tool says how big it is, and starts only after a yes in the chat |
| Cancel | `tasks/cancel` | Not possible. The report takes only a few seconds |

## Tenant isolation

- The company and the user come from the sign-in token, never from a tool input or a task ID.
- Only the person who started a report, or an admin of the same company, can see or cancel its task.
- For everyone else the answer is "Task not found". It is the same answer for another company's task ID and for a made-up one.
- Only the person who started the report can answer its question.
- **Rights are checked again after the wait.** If the person is removed while the task waits in `input_required`, the task is cancelled and the report is not built. A test does exactly this.

## Tests

There are 462 tests. In my last full run 461 passed. One test failed because the connection to Neon dropped (`Connection terminated unexpectedly`). I ran its file again, and all 45 tests in it passed.

The tests for this step are in `test/report-tasks.test.ts`. They check, among other things:

- A task ID from another company is refused by `tasks/get`, `tasks/update` and `tasks/cancel`.
- Cancelling a task terminates its Workflow run, and cancelling again changes nothing.
- A person removed during the wait does not get the report.
- No answer in one day cancels the task.

```
npx vitest run test/report-tasks.test.ts
```

## Client support

- The official [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) had no entry for Tasks in Claude or ChatGPT when I looked on 2026-12-23.
- **claude.ai** (2026-12-24): it used the way without Tasks. It got a run ID, waited and checked the report with a second tool. The question for a big report came as normal text, not as a form.
- **ChatGPT** (2026-12-24): it also got a run ID and used the way without Tasks.
- **Claude Code**, in the Claude desktop app (2026-12-24): the same. The question came as normal text. After my yes, it got a run ID, waited 10 seconds and checked the report.

So no app used a real task on the live server yet. The automatic tests act as an app with Tasks, and they check starting, following, answering and cancelling a task. The report card works in all three apps.

## How each client showed it

Claude and ChatGPT made a report for January to June 2026: 130 orders, 10,019.86 in revenue and 77.08 for an average order. The order count and the revenue match a query on the database.

| | Claude | ChatGPT |
| --- | --- | --- |
| The report card | [claude.png](claude.png) | [chatgpt.png](chatgpt.png) |
| The question before a 19-month report | [claude-question.png](claude-question.png) | Not tried |

In Claude Code I said yes to the 19-month report. It was built with 260 orders and 19,740.53 in revenue, which also matches the database: [claude-code.png](claude-code.png).

## Test plan

| | What to send | What should happen |
| --- | --- | --- |
| Start | `Use learn-mcp-step-14. Generate a sales report from January 2026 to June 2026.` | An answer at once, and the report card |
| Watch | Look at the card, or send `Check that report.` | The progress, and after a few seconds the numbers |
| Cancel | `Generate a sales report from June 2025 to December 2026.` Then say no | A question first. After the no, there is no report |
| Collect | `Check that report. What do the numbers say?` | The same numbers again |

## Resources this step owns

In my second Cloudflare account, like steps 11 to 13:

- Worker `learn-mcp-step-14`, with the Durable Object class `UserState`
- Workflow `learn-mcp-step-14-generate-sales-report`
- Queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`
- D1 `learn-mcp-step-14-auth`
- KV `learn-mcp-step-14-config`
- Hyperdrive `learn-mcp-step-14-db` and `learn-mcp-step-14-enterprise-db`, with caching off
- Neon branches `step-14` (deployed) and `step-14-dev` (local and tests), in the Neon project `learn-mcp-3`

## How to run, test and deploy

Inside the `step-14-tasks` folder. Secrets stay in `.dev.vars`, which is never committed.

1. `npm install`
2. `npx cf auth activate second-account`
3. `npm run db:migrate`, then `node --env-file=.dev.vars scripts/migrate.ts --target=step-14` for the deployed branch
4. `npm run typecheck` and `npm test`
5. `node --env-file=.dev.vars scripts/connector-password.ts --target=step-14`
6. `npm run deploy:first` the first time, then `npm run deploy`
7. `node --env-file=.dev.vars scripts/seed-company.ts <company-id> --target=step-14`

## Reflection

- **What I learned:** I learned about Tasks. Think of a tailor's shop: you give your cloth and get a ticket, you go home, and the tailor works. The task handle is the ticket number, and Claude gets it straight away. `tasks/get` asks "is ticket 25 ready?". `tasks/update` is your answer when the tailor asks a question. `tasks/cancel` says "stop, I don't want it".
- **What was hard and how I got past it:** The Cloudflare command failed because the database user could not sign in. The script was changed to turn sign-in on for that user, I ran the command again, and it worked.
- **What I will learn next on my own:** Events.
