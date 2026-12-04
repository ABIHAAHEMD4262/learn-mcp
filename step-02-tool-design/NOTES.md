Live MCP URL: https://learn-mcp-step-02.abiha-dev.workers.dev/mcp
# Step 02: Designing Good Tools
## What I built
First I created a Workers KV namespace, bound as NOTES. Then I replaced the Step 01 tools with four notes tools: list_notes, get_note, create_note and delete_note.
Each tool has a strict input schema, returns structured output plus a short readable summary, and has a description that tells the model when to call it. The read tools are marked read-only, and delete_note is marked destructive.
## How to run, test and deploy
- Run locally: npm run dev.
- Automated tests: npm test.
- Deploy: npm run deploy, after npx wrangler login.
- I created the KV namespace myself with npx wrangler kv namespace create NOTES.
## Choices I made
- Notes are saved in Workers KV, bound as NOTES. Memory would not work, because every running copy of the Worker has its own memory, and it is wiped when that copy is recycled.

## How I tested
- I tested the tools locally in the MCP Inspector, and the automated tests passed.
- I tested the deployed server in Claude with 5 prompts. (Model Opus 5.5)
- I tested the deployed server in ChatGPT with same 5 prompts.
## Problems and things I noticed
- Claude added dates to my note, like "(Fri 4 Dec 2026)", which I didn't say. It told me afterwards.
- npm audit showed 4 high-severity vulnerabilities in the packages. I did not force-fix them, so that I don't break the versions.

## Reflection
- **What I learned:** In this step I learned that tool descriptions matter most in MCP, because the AI decides when to call a tool by reading its description. So we should write a correct description that says what the tool does and when it should be called.
- **What was hard and how I got past it:** The only things is hard is to define task and check output of claude code.
- **what you will learn next on your own:** How sign-in and companies work in Step 4.