import { env } from "cloudflare:workers";
import { Client } from "pg";

// The business database: Neon Postgres, reached through Cloudflare Hyperdrive (step 06).
// (D1 stays, but only for sign-in data.)
//
// Why Hyperdrive: a Worker is short-lived, so opening a fresh Postgres connection on every tool
// call is slow (several round trips for TCP, TLS and login) and, under load, runs Neon out of
// connections. Hyperdrive keeps a pool of warm connections near Neon. The Worker still creates a
// new pg Client per request, but that Client talks to Hyperdrive, which is fast, and Hyperdrive
// hands the query to a connection it already has open.
//
// env.HYPERDRIVE.connectionString is made by Hyperdrive for this request; it holds no password
// of ours. The real connection string, for mcp_connector (db/migrations/0007), lives only inside
// the Hyperdrive config at Cloudflare. Locally, `cf dev` and the tests point the same binding at
// step-06-dev instead (see cloudflare.config.ts).
//
// Two time limits: mcp_connector's statement_timeout (5 s, set in 0007) stops a slow query inside
// Postgres, and the timeouts below stop the Worker waiting on a connection or query that hangs.
const CONNECT_TIMEOUT_MS = 5000;
const QUERY_TIMEOUT_MS = 8000;

// Opens one connection for one piece of work, and always closes it. Nothing is kept between
// requests (book lesson 17.4): the pool lives in Hyperdrive, not in the Worker's memory.
async function withClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  // A dropped connection emits "error" on the Client. Without a listener that is an unhandled
  // error that crashes the request; with one, it is logged (never with any row data) and the
  // query in flight fails normally.
  client.on("error", (error) => console.error("database connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

// Runs one fixed, parameterized query for one company. Every query that reads company data goes
// through here, never through pg directly.
//
// Row-level security (db/migrations/0006) shows a row only when its org_id equals the setting
// app.org_id. This sets that setting and runs the query in ONE read-only transaction.
// set_config(..., true) lasts only until the transaction ends, so a pooled connection can never
// carry one company's setting into another request. With no setting, the policies match no rows.
//
// orgId always comes from the verified caller (the token), never from tool input. The queries
// keep their own `WHERE org_id = $1` too, as a second guard.
export async function forCompany<Row>(orgId: string, text: string, params: unknown[]): Promise<Row[]> {
  return withClient(async (client) => {
    await client.query("BEGIN READ ONLY");
    try {
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      const result = await client.query(text, params);
      await client.query("COMMIT");
      return result.rows as Row[];
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

// For queries that read no company data, only Postgres's own catalog (describe_schema).
export async function catalog<Row>(text: string, params: unknown[]): Promise<Row[]> {
  return withClient(async (client) => (await client.query(text, params)).rows as Row[]);
}

// What a write transaction's work is given: run one parameterized query, get its rows.
export type Query = <Row>(text: string, params: unknown[]) => Promise<Row[]>;

// Runs several queries for one company in ONE read-write transaction (step 06, create_order):
// either every statement commits, or none does. The company is set first, exactly as in
// forCompany, so row-level security's WITH CHECK refuses any row written for another company.
// If `work` throws, everything it wrote is rolled back and the error is passed on.
export async function forCompanyWrite<T>(orgId: string, work: (query: Query) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("BEGIN READ WRITE");
    try {
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      const query: Query = async <Row>(text: string, params: unknown[]) => (await client.query(text, params)).rows as Row[];
      const result = await work(query);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}
