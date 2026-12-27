import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { addMember, asTenant, call, callAndConfirm, createUser, ensureCompany, mintToken } from "./helpers";

// Step 17, prompt 3: one import from start to finish, against step-18-dev. The other import tests each
// look at one half: bulk-import.test.ts stops at the queue, and import-consumer.test.ts starts there.
// Here nothing is replaced: the tool puts the rows on the local queue, the queue calls this Worker by
// itself, and the status tool shows the result. Everything a person sees goes through /mcp.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = `zz_journey_a_${SUFFIX}`;
const B = `zz_journey_b_${SUFFIX}`;
const asOwner = (org: string, statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, org, statements);

let anna: string; // admin of A
let ben: string; // admin of B

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-18-dev in .dev.vars.");
  }
  const admin = async (org: string, name: string) => {
    await ensureCompany(org, name);
    const { userId } = await createUser(name);
    await addMember(userId, org, "admin");
    await asOwner(org, [[
      `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
            cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Corner Shop', 'corner@journey.example', 'Karachi'))
       INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Tea', category_id, 10 FROM c`,
      [org],
    ]]);
    return mintToken({ sub: userId, org_id: org });
  };
  anna = await admin(A, "Journey A");
  ben = await admin(B, "Journey B");
});
afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const org of [A, B]) {
    await asOwner(org, ["event_outbox", "import_rows", "order_items", "orders", "imports", "products", "customers", "categories"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [org]]));
  }
});

type Import = { status: string; totalRows: number; rowsSaved: number; rowsFailed: number; failures: { rows: number[]; reason: string }[] };

it("a CSV becomes orders, a bad row is reported, and the other company sees nothing", async () => {
  // Two good rows, and one (row 4 of the file) with a product that doesn't exist.
  const csv = ["customer,order_date,product,quantity,unit_price", "Corner Shop,2025-03-01,Tea,2,", "Corner Shop,2025-03-02,Tea,1,4.50", "Corner Shop,2025-03-03,Unicorn,1,"].join("\n");
  const log = vi.spyOn(console, "log");
  const started = await callAndConfirm(anna, "bulk_import_orders", { csv });
  expect(started.result?.structuredContent, JSON.stringify(started)).toMatchObject({ rowsQueued: 3, status: "running" });
  const importId = started.result!.structuredContent!.importId as string;

  // The queue waits up to 5 seconds for a full batch, so ask until it is done.
  const read = async (token: string) => (await call(token, "get_import_status", { importId })).result;
  let status: Import | undefined;
  for (let i = 0; i < 25 && status?.status !== "finished"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    status = (await read(anna))?.structuredContent?.import as Import | undefined;
  }
  expect(status).toMatchObject({ status: "finished", totalRows: 3, rowsSaved: 2, rowsFailed: 1, failures: [{ rows: [4] }] });

  // Prompt 5: one request ID leads from the tool call to the work the queue did later.
  const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('{"audit":true')).map((l) => JSON.parse(l) as Record<string, unknown>);
  const asked = lines.find((l) => l.action === "bulk_import_orders" && l.result === "ok");
  const saved = lines.find((l) => l.action === "queue/import-rows");
  expect(saved).toMatchObject({ orgId: A, result: "ok", attempt: 1, requestId: asked?.requestId });
  expect(JSON.stringify(lines)).not.toMatch(/Corner Shop|Unicorn|4\.5/);
  log.mockRestore();

  // The orders are really there: 2 x 10.00, and 1 x 4.50 at its old price.
  const range = { groupBy: "month", from: "2025-03-01", to: "2025-03-31" };
  expect(JSON.stringify((await call(anna, "get_sales_summary", range)).result?.structuredContent)).toContain("24.5");

  // Company B asks for the very same import, and for its own sales.
  expect((await read(ben))?.isError).toBe(true);
  const bens = JSON.stringify((await call(ben, "get_sales_summary", range)).result);
  expect(bens).not.toContain("24.5");
  expect((await call(ben, "list_orders", {})).result?.structuredContent).toMatchObject({ orders: [] });
}, 90_000);
