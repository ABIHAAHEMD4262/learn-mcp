import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Reply, addMember, asTenant, call, createUser, ensureCompany, mintToken, rpc } from "./helpers";

// Step 12, prompt 6: get_import_status, through /mcp, against step-16-dev. The owner writes the
// imports straight into the tables, in every state one can be in.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = `zz_status_a_${SUFFIX}`;
const B = `zz_status_b_${SUFFIX}`;
const asOwner = (org: string, statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, org, statements);

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
  }
  for (const org of [A, B]) await ensureCompany(org, `Status test ${org}`);
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const org of [A, B]) await asOwner(org, ["import_rows", "imports"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [org]]));
});

async function person(...orgs: string[]) {
  const { userId } = await createUser("Sam Status");
  for (const org of orgs) await addMember(userId, org, "admin");
  return { userId, token: (org: string) => mintToken({ sub: userId, org_id: org }) };
}

type Seed = { status?: string; reason?: string; total?: number; saved?: number; failed?: string[]; age?: string };
async function seed(org: string, userId: string, { status = "running", reason, total = 10, saved = 0, failed = [], age = "0 seconds" }: Seed): Promise<string> {
  const id = crypto.randomUUID();
  await asOwner(org, [
    [
      `INSERT INTO imports (org_id, import_id, created_by, total_rows, status, status_reason, created_at, ended_at)
       VALUES ($1, $2, $3, $4, $5::text, $6, now() - $7::interval, CASE WHEN $5::text = 'running' THEN NULL ELSE now() END)`,
      [org, id, userId, total, status, reason ?? null, age],
    ],
    ["INSERT INTO import_rows (org_id, import_id, row_no, outcome) SELECT $1, $2, n + 1, 'saved' FROM generate_series(1, $3::int) AS n", [org, id, saved]],
    [
      `INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason)
       SELECT $1, $2, $3::int + n + 1, 'failed', reason FROM unnest($4::text[]) WITH ORDINALITY AS f(reason, n)`,
      [org, id, saved, failed],
    ],
  ]);
  return id;
}

function ok(reply: Reply) {
  expect(reply.result?.isError, JSON.stringify(reply.result?.content ?? reply.error)).toBeFalsy();
  return { import: reply.result?.structuredContent?.import, text: reply.result?.content?.[0]?.text ?? "" };
}

describe("get_import_status", () => {
  it("follows an import: running, then finished with the failed rows and why", async () => {
    const sam = await person(A);
    const token = await sam.token(A);
    const running = await seed(A, sam.userId, { saved: 4, failed: ["Bad date."] });
    const first = ok(await call(token, "get_import_status", { importId: running }));
    expect(first.import).toMatchObject({ importId: running, status: "running", totalRows: 10, rowsSaved: 4, rowsFailed: 1, rowsLeft: 5, stalled: false });
    expect(first.text).toContain("still running");

    const finished = await seed(A, sam.userId, { status: "finished", saved: 7, failed: ["Bad date.", "No product.", "Bad date."] });
    const last = ok(await call(token, "get_import_status", { importId: finished }));
    expect(last.import).toMatchObject({
      status: "finished", rowsSaved: 7, rowsFailed: 3, rowsLeft: 0, otherReasons: 0,
      failures: [{ reason: "Bad date.", count: 2, rows: [9, 11] }, { reason: "No product.", count: 1, rows: [10] }],
    });
    expect(last.text).toContain("7 of 10 saved, 3 failed");
    expect(last.text).toContain("- Row 10: No product.");
  });

  it("stays small when there are hundreds of failures", async () => {
    const sam = await person(A);
    // 500 rows with one reason, and 400 rows that each have their own long one.
    const failed = [...Array.from({ length: 500 }, () => "Same."), ...Array.from({ length: 400 }, (_, i) => `${"x".repeat(200)} ${i}`)];
    await seed(A, sam.userId, { status: "finished", total: 900, failed });
    const reply = await call(await sam.token(A), "get_import_status");
    const status = ok(reply).import as { failures: { count: number; rows: number[] }[]; otherReasons: number };
    expect(status.failures).toHaveLength(10);
    expect(status.failures[0]).toEqual({ reason: "Same.", count: 500, rows: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11] });
    expect(status.otherReasons).toBe(391);
    expect(JSON.stringify(reply.result).length).toBeLessThan(12_000);
  });

  it("says why an import was refused or never started, and when one has stalled", async () => {
    const sam = await person(A);
    const token = await sam.token(A);
    const refused = await seed(A, sam.userId, { status: "refused", reason: "No longer an admin.", saved: 3 });
    expect(ok(await call(token, "get_import_status", { importId: refused })).text).toMatch(/stopped: 3 of 10 saved.*7 left.*No longer an admin/);
    const failed = await seed(A, sam.userId, { status: "failed", reason: "The queue was down." });
    expect(ok(await call(token, "get_import_status", { importId: failed })).text).toMatch(/never started.*queue was down/);
    const old = await seed(A, sam.userId, { saved: 3, age: "3 days" });
    const stalled = ok(await call(token, "get_import_status", { importId: old }));
    expect(stalled.import).toMatchObject({ status: "running", stalled: true });
    expect(stalled.text).toContain("will not be saved");
  });

  it("without an ID shows the latest import, or says there are none", async () => {
    const sam = await person(A);
    const token = await sam.token(A);
    expect(ok(await call(token, "get_import_status")).import).toBeNull();
    await seed(A, sam.userId, { age: "1 hour" });
    const latest = await seed(A, sam.userId, { age: "1 minute" });
    await seed(A, sam.userId, { age: "2 hours" });
    expect(ok(await call(token, "get_import_status")).import).toMatchObject({ importId: latest });
  });

  it("shows only your own imports, in this company: others look like a made-up ID", async () => {
    const sam = await person(A, B);
    const colleague = await person(A);
    const theirs = await seed(A, colleague.userId, { failed: ["SECRET"] });
    const inB = await seed(B, sam.userId, { failed: ["SECRET"] });
    const token = await sam.token(A);
    const made = await call(token, "get_import_status", { importId: crypto.randomUUID() });
    expect(made.result?.isError).toBe(true);
    for (const importId of [theirs, inB]) {
      const reply = await call(token, "get_import_status", { importId });
      expect(reply.result).toEqual(made.result);
    }
    expect(ok(await call(token, "get_import_status")).import).toBeNull();
    // In company B, with a token for B, Sam sees that one.
    expect(ok(await call(await sam.token(B), "get_import_status")).import).toMatchObject({ importId: inB });
  });

  it("refuses something that isn't an import ID, and is annotated as read-only", async () => {
    const token = await (await person(A)).token(A);
    const reply = await call(token, "get_import_status", { importId: "1 OR 1=1" });
    expect(reply.result?.isError ?? Boolean(reply.error)).toBe(true);
    const tools = (await rpc(token, "tools/list")).result?.tools ?? [];
    expect(tools.find((t) => t.name === "get_import_status")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
  });
});
