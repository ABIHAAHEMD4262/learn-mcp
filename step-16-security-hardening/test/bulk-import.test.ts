import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ImportMessage } from "../src/imports/message";
import { type Reply, addMember, asTenant, call, callAndConfirm, createUser, ensureCompany, mintToken, rpc } from "./helpers";

// Step 12, prompt 4: bulk_import_orders, through /mcp, against step-16-dev. The queue itself is
// replaced here, so each test can look at exactly what was sent, and nothing is processed.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = `zz_import_a_${SUFFIX}`;
const HEADER = "customer,order_date,product,quantity,unit_price";
const csvOf = (rows: number) => `${HEADER}\n${"Acme,2025-01-02,Tea,1,\n".repeat(rows)}`;

const asOwner = (statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, A, statements);
const imports = async () =>
  (await asOwner([["SELECT import_id::text AS id, created_by, total_rows, status, status_reason FROM imports WHERE org_id = $1", [A]]]))[0];

let admin: { userId: string; token: string };
let member: { userId: string; token: string };
let sent: ImportMessage[][];

async function person(role: "admin" | "member") {
  const { userId } = await createUser(`Ivy ${role}`);
  await addMember(userId, A, role);
  return { userId, token: await mintToken({ sub: userId, org_id: A }) };
}

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
  }
  await ensureCompany(A, `Import test ${A}`);
  admin = await person("admin");
  member = await person("member");
});

beforeEach(() => {
  sent = [];
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    // A copy, as the real queue would make: only plain JSON survives.
    sent.push([...messages].map((m) => JSON.parse(JSON.stringify(m.body)) as ImportMessage));
    return {} as QueueSendBatchResponse;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await asOwner([["DELETE FROM imports WHERE org_id = $1", [A]]]);
});

const textOf = (reply: Reply) => JSON.stringify(reply.result?.content ?? reply.error);

describe("bulk_import_orders", () => {
  it("records the import, queues its rows 50 to a message in the tenant envelope, and answers with the ID", async () => {
    const reply = await callAndConfirm(admin.token, "bulk_import_orders", { csv: csvOf(120) });
    expect(reply.result?.isError, textOf(reply)).toBeFalsy();
    const importId = reply.result?.structuredContent?.importId as string;
    expect(reply.result?.structuredContent).toEqual({ importId, rowsQueued: 120, status: "running" });
    expect(reply.result?.content?.[0]?.text).toContain("not saved yet");

    expect(await imports()).toEqual([{ id: importId, created_by: admin.userId, total_rows: 120, status: "running", status_reason: null }]);

    expect(sent).toHaveLength(1);
    const messages = sent[0]!;
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const message of messages) {
      expect(ImportMessage.parse(message)).toEqual(message);
      expect(message.importId).toBe(importId);
      // The company and the person, and no role: that is read again when the work runs.
      expect(message.tenant).toEqual({ orgId: A, userId: admin.userId, requestId: expect.any(String) });
    }
    expect(messages.flatMap((m) => m.rows.map((r) => r.row))).toEqual(Array.from({ length: 120 }, (_, i) => i + 2));
  });

  // 1,000 rows of close to 100 bytes each: as big as an import can be.
  const fullOf = (letter: string) => `${HEADER}\n${`${letter.repeat(40)},2025-01-02,${letter.repeat(40)},1,\n`.repeat(1000)}`;

  it("the biggest ordinary import fits the queue's limits: 128 KB a message, 256 KB a call", async () => {
    const reply = await callAndConfirm(admin.token, "bulk_import_orders", { csv: fullOf("x") });
    expect(reply.result?.isError, textOf(reply)).toBeFalsy();
    const sizes = sent[0]!.map((m) => new TextEncoder().encode(JSON.stringify(m)).length);
    expect(Math.max(...sizes)).toBeLessThan(128_000);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(256_000);
  });

  it("refuses a file that would grow past the queue's limit, before recording anything", async () => {
    // A backslash takes two bytes once a message is written as JSON.
    const reply = await callAndConfirm(admin.token, "bulk_import_orders", { csv: fullOf("\\") });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Split the file in two");
    expect(sent).toEqual([]);
    expect(await imports()).toEqual([]);
  });

  it("refuses a member who isn't an admin: nothing recorded, nothing queued", async () => {
    const reply = await callAndConfirm(member.token, "bulk_import_orders", { csv: csvOf(1) });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("only company admins");
    expect(sent).toEqual([]);
    expect(await imports()).toEqual([]);
  });

  it("refuses a bad file with a clear message: nothing recorded, nothing queued", async () => {
    for (const csv of ["customer,product\nAcme,Tea", `${HEADER},company\nAcme,2025-01-02,Tea,1,,Other`, HEADER]) {
      const reply = await callAndConfirm(admin.token, "bulk_import_orders", { csv });
      expect(reply.result?.isError, csv).toBe(true);
      expect(textOf(reply)).toContain("Nothing was imported");
    }
    expect(sent).toEqual([]);
    expect(await imports()).toEqual([]);
  });

  it("marks the import failed when the queue can't be reached, so nobody waits for it", async () => {
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockRejectedValue(new Error("queue down"));
    const reply = await callAndConfirm(admin.token, "bulk_import_orders", { csv: csvOf(1) });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("nothing was imported");
    expect(await imports()).toMatchObject([{ status: "failed", status_reason: expect.stringContaining("queue") }]);
  });

  it("is annotated as a write that adds, and isn't safe to repeat", async () => {
    const tools = (await rpc(admin.token, "tools/list")).result?.tools ?? [];
    expect(tools.find((t) => t.name === "bulk_import_orders")?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
    });
  });
});

afterAll(async () => {
  if (env.MIGRATION_DATABASE_URL) await asOwner([["DELETE FROM imports WHERE org_id = $1", [A]]]);
});
