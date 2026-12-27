import { span } from "../guard/trace";
import { Client } from "pg";
import { type ServiceContext, type TenantContext, checkService } from "../tenant";
import { logProblem } from "../guard/log";
import { connectionStringFor } from "../tenant/router";

// The business database: Neon Postgres, reached through Cloudflare Hyperdrive (step 06).
// (D1 stays, but only for sign-in data.)
//
// Why Hyperdrive: a Worker is short-lived, so opening a fresh Postgres connection on every tool
// call is slow (several round trips for TCP, TLS and login) and, under load, runs Neon out of
// connections. Hyperdrive keeps a pool of warm connections near Neon. The Worker still creates a
// new pg Client per request, but that Client talks to Hyperdrive, which is fast, and Hyperdrive
// hands the query to a connection it already has open.
//
// Each Hyperdrive connection string is made by Hyperdrive for this request; it holds no password
// of ours. The real connection string, for mcp_connector (db/migrations/0007), lives only inside
// the Hyperdrive config at Cloudflare. Locally, `cf dev` and the tests point the same binding at
// step-17-dev instead (see cloudflare.config.ts).
//
// Two time limits: mcp_connector's statement_timeout (5 s, set in 0007) stops a slow query inside
// Postgres, and the timeouts below stop the Worker waiting on a connection or query that hangs.
const CONNECT_TIMEOUT_MS = 5000;
const QUERY_TIMEOUT_MS = 8000;

// Opens one connection for one piece of work, and always closes it. Nothing is kept between
// requests (book lesson 17.4): the pool lives in Hyperdrive, not in the Worker's memory.
async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = await connect(connectionString);
  try {
    return await work(client);
  } finally {
    // From here on we are the ones hanging up, and on Cloudflare the closing socket reports that as an
    // error. The work is done by now, so logging it would be a false alarm on every single call.
    client.removeAllListeners("error").on("error", () => {});
    await client.end().catch(() => {});
  }
}

// One more try when the connection can't be made. Nothing has run yet, so trying again is always safe. A
// connection that breaks later is never retried here: a write may already have gone through.
async function connect(connectionString: string, triesLeft = 2): Promise<Client> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  // A dropped connection emits "error" on the Client. Without a listener that is an unhandled
  // error that crashes the request; with one, it is logged (never with any row data) and the
  // query in flight fails normally.
  client.on("error", (error) => logProblem("database connection error", error));
  try {
    await span("database: connect", {}, () => client.connect());
    return client;
  } catch (error) {
    client.end().catch(() => {});
    if (triesLeft <= 1) throw error;
    return connect(connectionString, triesLeft - 1);
  }
}

// What forTenant hands a tool: run one fixed, parameterized query, get its rows.
export type Query = <Row>(text: string, params: unknown[]) => Promise<Row[]>;

// The tenant context comes from src/tenant/ (resolved once per request from the verified token).
// forTenant reads only the company from it here; from prompt 4 the tenant router also reads the tier.

// The ONE way a tool reaches company data (book lessons 19.8 and 19.9).
//
// It opens a transaction, sets app.tenant_id to the caller's company with
//   SELECT set_config('app.tenant_id', $1, true)
// (the company is a parameter, never pasted into SQL), runs the tool's queries through `query`,
// and commits. Row-level security (db/migrations/0008) then shows and accepts only rows whose
// org_id is that company. The `true` makes the setting last only until this transaction ends,
// so a pooled connection can never carry one company's setting into another request. If `work`
// throws, everything is rolled back and the error is passed on.
//
// mode "read" (the default) opens a READ ONLY transaction: even a bug can't write. Only a tool
// that writes asks for "write" (create_order).
//
// The queries keep their own `WHERE org_id = $1` too, as a second guard that the tests check.
export async function forTenant<T>(
  ctx: Pick<TenantContext, "orgId" | "tier"> | ServiceContext,
  work: (query: Query) => Promise<T>,
  mode: "read" | "write" = "read",
): Promise<T> {
  // The tenant router picks the database: the shared one for shared-tier companies, the company's
  // own for an enterprise company. Everything below is the same for both.
  return span("database: transaction", { orgId: ctx.orgId, mode }, async () => withClient(await connectionStringFor(ctx), async (client) => {
    await client.query(mode === "write" ? "BEGIN READ WRITE" : "BEGIN READ ONLY");
    try {
      // One round trip, two settings for this transaction only:
      // - app.tenant_id, the caller's company, for row-level security;
      // - hnsw.iterative_scan, for search by meaning (db/migrations/0011): an HNSW index returns
      //   its nearest rows from EVERY company, and the company filter runs after it. Without this,
      //   a company could get fewer passages than it has; with it, the index keeps searching, in
      //   distance order, until the company has enough. Queries that use no vector index ignore it.
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('hnsw.iterative_scan', 'strict_order', true)",
        [ctx.orgId],
      );
      const query: Query = async <Row>(text: string, params: unknown[]) => {
        // Work with no person behind it may write only the tables its service needs (step 16).
        if ("service" in ctx) checkService(ctx.service, text);
        // The span has the kind of statement only: never its text with values, and never the values.
        return span("database: query", { statement: text.trim().split(/\s/, 1)[0] }, async () => (await client.query(text, params)).rows as Row[]);
      };
      const result = await work(query);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }));
}

// For queries that read no company data, only Postgres's own catalog (describe_schema). It still
// goes to the company's own database, so an enterprise company sees the schema of the database
// its data is really in.
export async function catalog<Row>(ctx: TenantContext, text: string, params: unknown[]): Promise<Row[]> {
  return withClient(await connectionStringFor(ctx), async (client) => (await client.query(text, params)).rows as Row[]);
}
