# Bad tool vs good tool: `save` vs `create_note`

The model never reads our code. It picks a tool, and fills in its arguments, only from the tool's **name, title, description and input schema** (book lesson [17.2](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/)). So we wrote the same feature twice:

- **Bad:** `src/examples/bad-create-note.ts`, a tool called `save`. It is deliberately **not registered** in `src/server.ts`.
- **Good:** `src/tools/create-note.ts`, the real `create_note`.

## What the model sees

| | Bad: `save` | Good: `create_note` |
| --- | --- | --- |
| Name | `save`: save what? | `create_note`: a verb plus the thing |
| Title | none | "Save an account note" |
| Description | none | What it does, when to use it ("record or remember something about a customer"), and that it never changes an existing note |
| Parameters | `text`, `type`, `who`, with no descriptions | `account`, `category`, `title`, `body`, each described with an example |
| Required fields | only `text` | `account`, `title` and `body` (`category` defaults to `other`) |
| Limits | none | account 1 to 100, title 1 to 120, body 1 to 4,000 characters |
| Category | any string | enum: `call`, `meeting`, `email`, `follow_up`, `other` |
| Annotations | none, so the host must assume the worst | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| Result | `"ok"` | a one-line summary, the note as JSON, and `structuredContent` with its `id` |
| Errors | invalid data is stored; a KV failure throws a raw error | each broken rule says how to fix the call; a KV failure says whether to retry |

## Why the good version gets called correctly more often

1. **The model can tell when to use it.** With no description, `save` competes with every other "save" a client might have (files, drafts, settings). Claude or ChatGPT may skip it when it should call it, or call it for the wrong job. `create_note` says exactly what it is for.
2. **The model knows what to put in each argument.** `who` and `type` are guesses: is `who` the rep or the customer? Is `type` "phone" or "call"? The good schema names the fields plainly, describes each one and gives examples, so the model fills them in correctly the first time.
3. **Bad calls fail early, with a fix.** The loose schema accepts an empty account, a 1 MB body and `type: "lunch"`. Those notes are saved, and then `list_notes` silently drops them because they don't match the real note schema, so data quietly goes missing. The good schema refuses them, and the error tells the model what to change ("Use one of: call, meeting, email, follow_up, other").
4. **The model can carry on after the call.** `"ok"` has no id, so the model can't read, link or delete what it just made without another search. `create_note` returns the id and the whole note.
5. **The host can protect the user.** Without annotations, Claude and ChatGPT don't know whether `save` is harmless or destructive, so they treat it as the worst case. Clear hints let read-only tools run smoothly and make sure destructive ones ask first.

## Try it yourself

To watch the difference, temporarily register `registerBadCreateNote` in `src/server.ts`. Run `npm run dev`, connect the MCP Inspector, and compare the two tools' listings and results. Then remove it again: the server you deploy should only offer the four good tools.
