# Observability: what the server tells us

Step 17, prompt 5. The code is in `src/guard/log.ts` (logs) and `src/guard/trace.ts` (spans). Logs and traces
are switched on in `cloudflare.config.ts`, and every request is kept, because this server is small.

## 1. Logs

Every line is one JSON object. Only `src/guard/log.ts` may write to the console, and a test checks it.

**A tool call, or work the server did by itself** (`audit: true`):

| Field | What it holds |
| --- | --- |
| `at` | when |
| `action` | the tool's name, or `queue/import-rows`, `report/publish` and so on |
| `userId`, `orgId` | who, and for which company. IDs only |
| `app` | the ID of the connected app, when there is one |
| `result` | `ok`, `asked` (asked for a confirmation), `forbidden` (role), `no_scope` (app), `too_many` (limit), `failed` |
| `durationMs` | how long it took. The clock of a Worker moves only while it waits, for example for the database, so this is waiting time |
| `errorType` | only when it failed: `refused_input`, `connection`, `timeout`, `postgres_23505`, or the error's class |
| `requestId` | the same ID from the tool call through the queue and the Workflow, even days later |
| `attempt` | which try of a queue message |

**Something that went wrong inside** (`problem: true`): `where`, `errorType`, a short cleaned `message`, and the
IDs when they are known.

**Never logged:** arguments, answers, SQL values, names, emails, tokens, keys and connection strings.
`safeError` also removes them from error messages, and `test/guard.test.ts` tries to make them leak.

## 2. Traces

One trace shows one request as a tree. Cloudflare adds spans for KV, D1, Durable Objects, queues and fetches.
Ours say what the work was for:

| Span | Where |
| --- | --- |
| `tool: <name>` | the whole tool call |
| `database: transaction`, `database: connect`, `database: query` | Neon through Hyperdrive. Only the kind of statement (`SELECT`), never its values |
| `queue send: ...`, `queue message: ...` | sending to a queue, and the later work on the message |
| `workflow start: ...`, `workflow step: ...` | starting a report, and each step that touches the database |

A queue message or a Workflow step runs later, in a trace of its own. The `requestId` connects them.

## 3. How to look

In the dashboard: **Workers & Pages**, `learn-mcp-step-17`, **Observability**. A new line can take up to a minute.

Claude can also look from the command line:

- Live, while something happens: `npx cf observability tail --worker learn-mcp-step-17`
- Stored lines and numbers: `npx cf o11y telemetry query`, with filters on the fields above

| Question | Filter |
| --- | --- |
| Which calls failed? | `audit` is true, `result` is `failed` |
| Is the database the problem? | `errorType` is `connection` or `timeout` |
| Which tool is slow? | `audit` is true, the 95th percentile of `durationMs`, grouped by `action` |
| What happened to this import or report? | `requestId` is the ID on its first line |
| Is somebody trying things they may not do? | `result` is `forbidden` or `no_scope`, grouped by `userId` |

## 4. When something is wrong

1. **Many `connection` or `timeout` errors:** look at Neon first. The server tries to connect twice, then tells the user to wait.
2. **`queue/...` lines with a rising `attempt`:** a message keeps failing. After its last try it goes to the dead-letter queue, and `import/give-up` is logged.
3. **`report/fail`:** a step ran out of tries. The `problem` line just before it says why.
4. **One slow tool:** open one of its traces, and see which span takes the time.

## 5. A real example

On 2026-12-27 the eval run asked the live server for the sales summary, signed in as Alice. The log line said
`get_sales_summary`, `ok`, 2621 ms. Its trace showed where the work was:

```text
POST /mcp
├─ d1_all, d1_first                 is this user still a member, and with which role?
└─ tool: get_sales_summary
   ├─ durable_object_subrequest     the call limit of this user
   └─ database: transaction
      ├─ database: connect
      └─ database: query (3 times)
```

The same look found a mistake of ours: every good call also wrote a `problem` line, "This socket has been closed".
It was the server closing its own connection after the work was done. Such false alarms hide the real ones, so
`src/db/database.ts` no longer reports a connection that we close ourselves, and `test/guard.test.ts` checks it.

The numbers per tool, for the last hour (Git Bash):

```bash
npx cf o11y telemetry query --query-id tools --view calculations --ignore-series \
  --timeframe-from $(node -p 'Date.now() - 3600000') --timeframe-to $(node -p 'Date.now()') \
  --parameters-filters '[{"key":"$metadata.service","operation":"eq","type":"string","value":"learn-mcp-step-17"},{"key":"audit","operation":"eq","type":"boolean","value":true}]' \
  --parameters-calculations '[{"operator":"count","alias":"calls"},{"operator":"p95","key":"durationMs","keyType":"number","alias":"p95"}]' \
  --parameters-group-bys '[{"type":"string","value":"action"},{"type":"string","value":"result"}]'
```

For the log lines themselves, use `--view events` and leave out the last two options. To see one whole request, take
`$metadata.traceId` from a line and use it as the only filter.
