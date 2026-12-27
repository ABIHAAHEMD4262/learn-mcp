Live MCP URL: https://learn-mcp-step-17.abiha-mcp-3.workers.dev/mcp

# Step 17: Testing, evals and observability

| Page | What it answers |
| --- | --- |
| [TESTING.md](TESTING.md) | What is tested, and where |
| [evals/tool-review.md](evals/tool-review.md) | Which tools were confusing, and what I decided |
| [OBSERVABILITY.md](OBSERVABILITY.md) | What the logs and traces say, and where to look when something is wrong |
| [ARCHITECTURE.md](ARCHITECTURE.md) | The four rules I decided, and why |
| VERIFICATION.md | TODO: the four levels of proof |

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

TODO (my own words): what I learned, what was hard and how I got past it, what I will learn next on my own.
