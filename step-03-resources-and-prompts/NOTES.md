Live MCP URL: https://learn-mcp-step-03.abiha-dev.workers.dev/mcp

# Step 03: Resources and Prompts

## What I built
- Step 02's notes server, plus each note as a resource at `note://{id}`, plus one prompt, `summarize_notes`.
- The same KV notes are reachable three ways: tools, resources and the prompt.
- Step 03 shares Step 02's notes store, so a note created in one step also shows up in the other.
- The 4 tools are unchanged. Tests went from 6 to 14 (8 new ones for resources and the prompt).

## How to run, test and deploy
- [YOU WRITE: the commands you used (`npm run dev`, `npm test`, `npm run deploy`) and how you checked with the Inspector]

## The three primitives: who controls each
- **Tool:** the model decides when to call it. It can have side effects.
- **Resource:** the app or the user decides to attach it. It is read-only data at a URI.
- **Prompt:** the user picks it, from a slash or plus menu. The server writes its text. It only builds a message and does nothing itself.

## Resources
- `resources/list` shows every note, `resources/read` returns its Markdown, and the template is `note://{id}`.
- If a client asks for a note that doesn't exist, the server returns a clear error telling it to use `list_notes`.
- The change alert only reaches clients that are connected to the same running copy of the server, which is fine for now.

## The prompt
- Its `tag` argument is an optional category filter: `call`, `meeting`, `email`, `follow_up` or `other`.
- It covers the past 7 days and states the dates it used.
- It tells the model to use `list_notes` and then `get_note` or the `note://` resources.

## Tool, resource or prompt for each feature
- `create_note` and `delete_note` are tools because they write data.
- `list_notes` is a tool because the model chooses the filters.
- `get_note` is a tool that overlaps with the resource. I kept both. ✎ In my test, ChatGPT showed only the tools, with no resources or prompts.
- A note is a resource because it is fixed data with an address that someone attaches.
- `summarize_notes` is a prompt because the user starts this repeated task.
- Ideas for later: an `account://{name}/notes` resource, a `since` filter on `list_notes`, and turning the prompt into a skill in Step 10.

## How each client showed them (what I tested)
- **claude.ai:** the tools worked, and the prompt appeared in the + menu and ran. There was no option to attach the notes as resources: the connector only showed an on/off switch.
- **ChatGPT:** it used the tools (list and get) and showed no resources or prompts.
- **Claude Code:** I attached a note with `@learn-mcp-step-03:note://<id>`, which shows up as "Read MCP resource".

## Problems and things I noticed
- In Claude Code, `@` needs the note's URI, not the note's title.
- A full stop at the end of the `npx` command caused a 404. [YOU WRITE: which command it was]
- The 7-day summary depends on the newest notes the tool returns, so a busy week could miss some. [YOU WRITE: confirm this in your own words]
- `npm audit` showed the same 4 high-severity warnings as Step 02. I did not force-fix them.

## Reflection
- **What I learned:** In this step I learned the three MCP primitives and who controls each one: the model calls tools, the app or user attaches resources, and the user picks prompts.
- **What was hard and how I got past it:** I could not attach a note as a resource in Claude in the browser, because the + menu showed no option to select a note. After a few minutes I found I could attach it in Claude Code, by typing the note's address (`@learn-mcp-step-03:note://<id>`).
- **What I will learn next on my own:** In the next step I will learn how to build an auth feature and how it works in MCP.