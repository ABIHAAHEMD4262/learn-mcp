# Test plan

What this server needs tested, what is tested already, and what step 17 adds. Written on 2026-12-26, from the code copied from step 16.

## Four kinds of checks

| Check | How it works | What only this one catches |
| --- | --- | --- |
| **Unit test** | Calls one function on its own | A small rule that is wrong: a bad date, a key that could reach another company |
| **Integration test** | Calls the server over MCP, signed in as a test user | A mistake between the parts: sign-in, permission, input check, tool, database |
| **Eval** | Gives a real model a realistic question and looks at which tool it picks | A tool description that the model misunderstands. The code can be perfect and this still fails |
| **Running app** | Opens the deployed app in a browser, and compares its numbers with answers I worked out myself | A widget that shows the wrong thing, or a total that is wrong everywhere |

## What is tested today

There are 39 test files. They run in the Workers runtime. 22 of them also need the Neon branch `step-18-dev`.

| Part | Tested by | Still missing |
| --- | --- | --- |
| 28 tools | One or more files for each area. Every tool is also in both company isolation suites | Which tool the **model** picks |
| Resources: 4 widgets | `widgets.test.ts`: each one is served as one safe file, linked to its tools | What the person sees on the screen |
| Skills and the company playbook | `tenancy/skills.test.ts` | Nothing |
| Prompts | The server has none since step 5 | Nothing |
| Durable Objects: drafts, limits, subscriptions | `user-state`, `write-limit`, `company-events` | Nothing |
| Queue: order imports | `bulk-import` checks the sending, `import-consumer` checks the receiving | Nothing: `import-journey` tests the whole path |
| Queue: events | `event-delivery`, `event-outbox`, `event-flow`, `webhook-callback` | A real app that receives an event |
| Workflow and tasks | `report-workflow`, `report-tools`, `report-tasks` | Nothing |
| Sign-in, roles and scopes | `auth`, `scopes`, `confirm`, `tenant` | Nothing |
| Company isolation | `tenancy/cross-tenant`, `tenants`, `isolation`, `query-scope`, `privileges` | Nothing: GitHub runs it on every push |
| Logs | `guard.test.ts`: who, what, when, how long, result, kind of error, no secrets | Nothing |

## What step 17 adds

1. **A real MCP client.** Today the tests write each MCP message by hand. New tests use the official client, as two users of two companies. They also connect the older way (`initialize`), because an app may still use it.
2. **One import from start to finish.** Send the file, let the queue save the rows, read the status. Company B must not see it.
3. **An eval set.** 30 questions from a manager and from staff, each with the tool, the main arguments and the widget we expect. About 24 only read, and 6 change something. The ones that change something are only checked for the choice, never run by the script.
4. **Better logs** (`OBSERVABILITY.md`). Each call also says how long it took and the kind of error. The same request ID follows the work into the queues and the workflow. A test checks that no secret, name or email is in a log line.
5. **An architecture check.** `scripts/check-architecture.sh` stops a change that crosses a boundary in `ARCHITECTURE.md`.
6. **CI.** Typecheck, tests, isolation tests, the policy search eval and the architecture check run on GitHub on every push.
7. **The running app.** A browser check, and at least ten business answers that I work out myself, written in `VERIFICATION.md`.

## Rules

- If a test fails, fix the code, not the test. If the test itself is wrong, that change is explained and approved on its own.
- Tests use made-up companies with random names, and remove them at the end.
- Tests never use the deployed branch `step-18`.
- A dropped connection to Neon is written down as that. The file is run again, and it counts only when the whole file passes.
