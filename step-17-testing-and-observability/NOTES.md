Live MCP URL: https://learn-mcp-step-17.abiha-mcp-3.workers.dev/mcp

# Step 17: Testing, evals and observability

| Page | What it answers |
| --- | --- |
| [TESTING.md](TESTING.md) | What is tested, and where |
| [evals/tool-review.md](evals/tool-review.md) | Which tools were confusing, and what I decided |
| [OBSERVABILITY.md](OBSERVABILITY.md) | What the logs and traces say, and where to look when something is wrong |
| [ARCHITECTURE.md](ARCHITECTURE.md) | The four rules I decided, and why |
| [VERIFICATION.md](VERIFICATION.md) | The four levels of proof, what failed, and what this does not prove |
| [evals/manual.md](evals/manual.md) | The questions asked by hand in Claude and ChatGPT |

## Pictures

- `claude.png`, `chatgpt.png`: the step working in both apps. More: `claude-02`, `claude-04`, `claude-05`, `chatgpt-02`, `chatgpt-03`.
- `claude-ci-passing.jpg`: 641 tests pass on GitHub. `claude-eval-results.jpg`: the eval results.
- `claude-trace.jpg`: the trace of a `list_orders` call from Claude.
- `verification/browser/`: the browser check, as Alice and as Bob.

## The architecture check really fails

To prove that the check works, a tool was broken on purpose, in a copy of this step. This line was added to
`src/tools/list-my-companies.ts`:

```ts
import { Client } from "pg";
```

The check stopped with exit code 1 and said:

```text
FAIL  1. Only the database module imports a database driver
      src/tools/list-my-companies.ts:1:import { Client } from "pg";

The architecture check failed. Fix the code, or ask the owner to change the rule in its own commit.
```

After the line was removed, it said "Every rule holds."

## Reflection

- **What I learned:** In this step I learned how a query is written in the SQL Editor, and Claude helped me with this.
- **What was hard:** The hardest part was that the GitHub tests were failing constantly, and it was because of my mistake when I made the new repository secrets. I solved the problem when Claude found that the names I had stored did not match the names it had asked me to enter. When I corrected them, all the GitHub tests passed.
- **What I will learn next:** Next I will learn how an application is deployed and tested before production.
