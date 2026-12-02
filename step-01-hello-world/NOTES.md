Live MCP URL: https://learn-mcp-step-01.abiha-dev.workers.dev/mcp

# Step 01: Hello World MCP Server

## What I built
I built a Stockroom MCP server, deployed on Cloudflare Workers at the `/mcp` path, working with Claude Code.
It has two tools:
- `greet`: takes a name and returns a short greeting for that person. ✎
- `get_time`: takes an optional timezone name (like `Asia/Karachi`) and returns the current time. With no timezone, it uses UTC. ✎

## How to run, test and deploy
- **Run locally and test with the Inspector:** Claude Code started the server with `npm run dev` when i approved all the tests, then ran `npx @modelcontextprotocol/inspector`. All the tools, including `greet` and `get_time`, worked perfectly. When I tested `get_time` with the fake timezone `Mars/Base`, it returned a clear error message instead of crashing.
- **Automated test:** I ran `npm test`, and all my tests passed. The test sends 20 greetings at the same time and checks that each reply has its own name. ✎
- **Deploy:** I ran the commands that need my account myself, because I did not want to give them to an AI agent for security. I logged in to Cloudflare with `npx wrangler login`, and after all the testing I deployed with `wrangler deploy`. ✎

## Choices I made
- **UTC is the default timezone** because it is a constant, globally accepted standard that avoids the shifting rules and confusion of local time zones.
- **A wrong timezone returns an error** because such a timezone does not exist, and the error message tells the AI what to use instead, so it can recover instead of crashing. ✎
- **The server does not mix up responses, so every user gets their own answer,** because a new server is created fresh for every request. ✎

## Problems I hit and how I solved them
- **Package version mismatch:** the docs said `@modelcontextprotocol/server` 2.3.1, but `agents` needed 2.4.0, so we used 2.4.0.
- **Deprecated test package:** the test package was deprecated and renamed (its own README said it will get no more updates), so I swapped it for `@cloudflare/vitest-plugin` instead of building on an abandoned package.
- **`Host` header error in the test:** the first test run failed with HTTP 403 "Missing Host header". A real client always sends that header, but a request made inside a test does not, so the test now adds it. ✎

## How I checked that it works
- **Inspector:** I tested `greet`, `get_time` with and without a timezone, and `get_time` with `Mars/Base`.
- **Live in Claude (`claude.png`) and ChatGPT (`chatgpt.png`):** in both, the tool call to my server shows up, and the greeting comes back from the deployed server.

## Reflection
- **What was hard:** the hardest part for me was testing everything and keeping an eye on what Claude was doing. Claude proposed a lot at once, and I had to read each plan and approve commands one by one. I checked versions and tools in the Inspector myself.
- **What I learned:** in this step I learned how to build, test and deploy an MCP server.
- **What excited me:** my MCP server works in both Claude and ChatGPT.
- **What I will learn next:** Sign-in and companies in Step 4 and build it for real client.