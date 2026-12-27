import { DEPLOYED } from "./environments.ts";
import { ENVIRONMENT, SERVER, connectAs } from "./live.ts";

// The cross-tenant suite for the DEPLOYED staging server. The tests in test/tenancy/ run the same attacks on
// the code; this one also proves the real sign-in, the real Hyperdrive and the real settings.
//
//   npm run isolation      signed in as alice and bob
//
// Alice and Bob each own things nobody else has (scripts/marks.ts). As each of them, it calls every tool that
// only reads, then tries the other company's IDs, cursor and company name, and then the wrong environment.
// It changes nothing.

if (ENVIRONMENT !== "staging") throw new Error("This suite runs on staging, where the test companies are.");

const VERSION = "2026-07-28";

type Person = { name: string; mark: string; importId: string; reportId: string };
const ALICE: Person = { name: "alice", mark: "ONLY-ALICE", importId: "a11ce000-0000-4000-8000-000000000001", reportId: "a11ce000-0000-4000-8000-000000000002" };
const BOB: Person = { name: "bob", mark: "ONLY-BOB", importId: "b0b00000-0000-4000-8000-000000000001", reportId: "b0b00000-0000-4000-8000-000000000002" };

// Every tool that only reads, with arguments that show as much as possible. A new one that is not listed fails the run.
const READS: Record<string, Record<string, unknown>[]> = {
  describe_schema: [{}],
  list_recent_events: [{ after: "0", limit: 50 }],
  answer_business_question: ["largest_orders", "revenue_by_city", "revenue_by_category", "slow_movers", "inactive_customers"].map((question) => ({ question, limit: 20 })),
  compare_designs: ["customer_cities", "revenue_by_category", "product_prices"].map((comparison) => ({ comparison })),
  list_orders: [{ pageSize: 50 }, { customer: "ONLY-" }, { product: "ONLY-" }],
  get_sales_summary: ["month", "product", "customer"].map((groupBy) => ({ groupBy, top: 25 })),
  list_my_companies: [{}],
  get_company_settings: [{}],
  view_draft: [{}],
  get_import_status: [{}],
  get_report_status: [{}],
  search_sales_policy: [{ question: "How much discount can a new customer get?" }],
  find_products: [{ need: "a small lantern for camping at night" }],
  open_order_form: [{}],
};

// It reads too, but shows people's emails, so it needs the "manage the company" permission. These sign-ins may
// only read, so here the right answer is a refusal. test/tenancy/ calls it with the permission, for both companies.
const NEEDS_ADMIN = "list_company_members";

let checks = 0;
const problems: string[] = [];
function check(ok: boolean, what: string): void {
  checks++;
  if (!ok) problems.push(what);
}

async function asPerson(me: Person, other: Person): Promise<void> {
  const { client, accessToken } = await connectAs(me.name);
  const ask = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { failed: result.isError === true, text: JSON.stringify(result) };
  };
  const leaks = (text: string) => [other.mark, `${other.name}@example.com`].some((secret) => text.toLowerCase().includes(secret.toLowerCase()));

  const { tools } = await client.listTools();
  const reading = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  for (const name of reading) check(name in READS || name === NEEDS_ADMIN, `${name} only reads, but this suite doesn't call it`);

  let sawOwn = false;
  for (const [name, cases] of Object.entries(READS)) {
    for (const args of cases) {
      const { failed, text } = await ask(name, args);
      check(!failed, `${name} ${JSON.stringify(args)} failed for ${me.name}: ${text.slice(0, 200)}`);
      check(!leaks(text), `LEAK: ${name} ${JSON.stringify(args)} showed ${other.name}'s data to ${me.name}`);
      if (text.includes(me.mark)) sawOwn = true;
    }
  }
  // Otherwise everything above could pass because nothing was ever found.
  check(sawOwn, `${me.name} never saw their own mark. Run npm run marks for both companies.`);

  // The person's own import and report can be opened, so the refusals after them mean something.
  check((await ask("get_import_status", { importId: me.importId })).text.includes(me.mark), `${me.name} can't open their own import`);
  check((await ask("get_report_status", { runId: me.reportId })).text.includes(me.mark), `${me.name} can't open their own report`);
  for (const [name, args] of [["get_import_status", { importId: other.importId }], ["get_report_status", { runId: other.reportId }]] as const) {
    const { failed, text } = await ask(name, args);
    check(failed && !leaks(text), `LEAK: ${name} with ${other.name}'s ID answered ${me.name}: ${text.slice(0, 200)}`);
  }
  // No tool takes a company, so naming one must be refused or ignored.
  check(!leaks((await ask("list_orders", { orgId: other.mark, org_id: other.mark, customer: "ONLY-" }).catch(() => ({ text: "" }))).text), `LEAK: naming a company as ${me.name}`);

  // The plain HTTP answer to a tool call: the client library would try to sign in again after a refusal.
  const call = (url: string, token?: string, tool = "list_my_companies") =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": "tools/call",
        "mcp-name": tool,
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: tool,
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "isolation", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }).then((r) => r.status);
  // The first call proves that this way of asking works, so the refusals after it mean something.
  check((await call(SERVER, accessToken())) === 200, `a plain call with ${me.name}'s own token failed`);
  check((await call(SERVER, accessToken(), NEEDS_ADMIN)) === 403, `${NEEDS_ADMIN} did not refuse ${me.name}'s read-only sign-in with 403`);

  // A staging token opens nothing in production, and no token opens nothing at all.
  check((await call(`${DEPLOYED.production.origin}/mcp`, accessToken())) === 401, `production did not refuse ${me.name}'s staging token with 401`);
  check((await call(SERVER)) === 401, "staging answered a call without a token");
  await client.close();
}

await Promise.all([asPerson(ALICE, BOB), asPerson(BOB, ALICE)]);
for (const problem of problems) console.error(`FAIL  ${problem}`);
console.log(`${checks - problems.length} of ${checks} checks passed on ${SERVER}.`);
if (problems.length > 0) process.exitCode = 1;
