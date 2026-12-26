import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_RULES } from "../src/search/split";
import { TEST_MODEL } from "../src/search/test-embedder";
import { type Reply, addMember, asTenant, call, callAndConfirm, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Step 08, prompt 6: add_policy_document, against step-16-dev.
//
// Two small fake companies, P and Q. P has an admin and a member; Q has an admin. Both admins add
// a document with the SAME name. Then: each company's search finds only its own rules, replacing
// a document removes the rules left out, a member is refused, bad text changes nothing, and Q's
// document is never touched by P. Everything is removed at the end.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORG_P = `zz_policy_p_${SUFFIX}`;
const ORG_Q = `zz_policy_q_${SUFFIX}`;
const MARK_P = `ZZP${SUFFIX}`;
const MARK_Q = `ZZQ${SUFFIX}`;

const DISCOUNTS = (limit: string, mark: string) =>
  `# Discounts\n\n1. A new customer may get at most ${limit} off their first order. ${mark}\n2. A repeat customer may get up to 5% off,\n   as long as they ordered in the last 90 days. ${mark}\n`;

let adminP: string;
let memberP: string;
let adminQ: string;

beforeAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need MIGRATION_DATABASE_URL (owner) for step-16-dev in .dev.vars.");
  }
  await ensureCompany(ORG_P, `${MARK_P} Company`);
  await ensureCompany(ORG_Q, `${MARK_Q} Company`);
  const [pat, pia, quinn] = await Promise.all([createUser("Pat Policy Admin"), createUser("Pia Policy Member"), createUser("Quinn Policy Admin")]);
  await addMember(pat.userId, ORG_P, "admin");
  await addMember(pia.userId, ORG_P, "member");
  await addMember(quinn.userId, ORG_Q, "admin");
  [adminP, memberP, adminQ] = await Promise.all([
    tokenFor({ userId: pat.userId, orgId: ORG_P }),
    tokenFor({ userId: pia.userId, orgId: ORG_P }),
    tokenFor({ userId: quinn.userId, orgId: ORG_Q }),
  ]);
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const orgId of [ORG_P, ORG_Q]) {
    // Passages go with their documents (ON DELETE CASCADE).
    await asTenant(env.MIGRATION_DATABASE_URL, orgId, [["DELETE FROM policy_documents WHERE org_id = $1", [orgId]]]);
  }
});

// What the owner sees in the database for one company: its documents and passages.
async function stored(orgId: string) {
  const [documents, passages] = await asTenant(
    env.MIGRATION_DATABASE_URL,
    orgId,
    [
      ["SELECT document_id, title FROM policy_documents WHERE org_id = $1 ORDER BY document_id", [orgId]],
      ["SELECT document_id, line, content, embedding_model FROM policy_passages WHERE org_id = $1 ORDER BY document_id, line", [orgId]],
    ],
    { write: false },
  );
  return { documents, passages: passages ?? [] };
}

function ok(reply: Reply, label: string) {
  expect(reply.error, `${label}: ${JSON.stringify(reply.error)}`).toBeUndefined();
  expect(reply.result?.isError, `${label}: ${JSON.stringify(reply.result?.content)}`).toBeFalsy();
  return reply.result!.structuredContent as Record<string, unknown>;
}

function refused(reply: Reply, label: string): string {
  expect(reply.result?.isError ?? Boolean(reply.error), `${label} should be refused`).toBe(true);
  return reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
}

const add = (token: string, name: string, text: string) => callAndConfirm(token, "add_policy_document", { name, text });

describe("add_policy_document", () => {
  it("an admin adds a document, one passage per rule, and search cites it", async () => {
    expect(ok(await add(adminP, "discounts", DISCOUNTS("10%", MARK_P)), "P adds")).toEqual({
      name: "discounts",
      title: "Discounts",
      rules: 2,
      replaced: false,
    });
    const { documents, passages } = await stored(ORG_P);
    expect(documents).toEqual([{ document_id: "discounts", title: "Discounts" }]);
    expect(passages.map((p) => [p.line, p.embedding_model])).toEqual([[1, TEST_MODEL], [2, TEST_MODEL]]);
    // The wrapped rule 2 is one passage.
    expect(passages[1]!.content).toBe(`A repeat customer may get up to 5% off, as long as they ordered in the last 90 days. ${MARK_P}`);

    const found = ok(await call(adminP, "search_sales_policy", { question: "How much discount can a new customer get?" }), "P searches");
    expect((found.passages as { title: string; line: number }[])[0]).toMatchObject({ title: "Discounts", line: 1 });
  });

  it("two companies can use the same name, and each finds only its own rules", async () => {
    ok(await add(adminQ, "discounts", DISCOUNTS("15%", MARK_Q)), "Q adds");
    const asP = JSON.stringify(await call(adminP, "search_sales_policy", { question: "How much discount can a new customer get?" }));
    expect(asP).toContain(MARK_P);
    expect(asP).not.toContain(MARK_Q);
    const asQ = JSON.stringify(await call(adminQ, "search_sales_policy", { question: "How much discount can a new customer get?" }));
    expect(asQ).toContain(MARK_Q);
    expect(asQ).not.toContain(MARK_P);
  });

  it("replacing a document removes the rules left out, and never touches the other company's", async () => {
    const before = await stored(ORG_Q);
    const reply = ok(await add(adminP, "discounts", `# Discounts\n\n1. No discounts this month. ${MARK_P}\n`), "P replaces");
    expect(reply).toMatchObject({ rules: 1, replaced: true });
    const { passages } = await stored(ORG_P);
    expect(passages.map((p) => [p.line, p.content])).toEqual([[1, `No discounts this month. ${MARK_P}`]]);
    expect(await stored(ORG_Q)).toEqual(before);
  });

  it("sending the same text twice leaves the same document", async () => {
    const text = DISCOUNTS("10%", MARK_P);
    ok(await add(adminP, "discounts", text), "first");
    const once = await stored(ORG_P);
    expect(ok(await add(adminP, "discounts", text), "second")).toMatchObject({ replaced: true, rules: 2 });
    expect(await stored(ORG_P)).toEqual(once);
  });

  it("a member is refused, and nothing changes", async () => {
    const before = await stored(ORG_P);
    expect(refused(await add(memberP, "returns", "1. Anything goes."), "member")).toMatch(/only company admins/);
    expect(await stored(ORG_P)).toEqual(before);
  });

  it("bad text or a bad name is refused, and nothing changes", async () => {
    const before = await stored(ORG_P);
    const tooMany = Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    const cases: [string, string, RegExp][] = [
      ["discounts", "Just a paragraph with no numbered rules.", /no numbered rules/],
      ["discounts", "1. One.\n1. One again.", /appears twice/],
      ["discounts", tooMany, /limit is 40/],
      ["Discounts!", "1. One.", /short name/],
      ["../secrets", "1. One.", /short name/],
    ];
    for (const [name, text, message] of cases) {
      expect(refused(await add(adminP, name, text), `${name}: ${text.slice(0, 30)}`)).toMatch(message);
    }
    expect(await stored(ORG_P)).toEqual(before);
  });

  it("is marked as a write that can destroy (it replaces) and is safe to repeat", async () => {
    const tools = (await rpc(adminP, "tools/list")).result?.tools ?? [];
    expect(tools.find((t) => t.name === "add_policy_document")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
  });
});
