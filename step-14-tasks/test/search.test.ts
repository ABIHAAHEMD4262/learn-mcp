import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toVectorLiteral } from "../src/search/embed";
import { TEST_MODEL, testEmbed } from "../src/search/test-embedder";
import { ABSTAIN_MESSAGE } from "../src/tools/search-sales-policy";
import { type Reply, addMember, asTenant, call, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Step 08, prompt 5: search_sales_policy and find_products, against step-14-dev.
//
// Two small fake companies, X and Y, get the SAME policy names and rule numbers but different
// limits (X: 10% off for a new customer, Y: 15%), each rule carrying its company's marker, and one
// product each. Everything is embedded with the test embedder (EMBEDDINGS=test in
// vitest.config.ts) and removed again at the end. Then:
// 1. each company's search finds its own rule, cites it, and never returns the other's;
// 2. a question no rule covers abstains;
// 3. a passage embedded by a different model is never compared (its distance would mean nothing);
// 4. find_products finds a company's own product by meaning, and nothing for an unrelated need.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORG_X = `zz_search_x_${SUFFIX}`;
const ORG_Y = `zz_search_y_${SUFFIX}`;
const MARK_X = `ZZX${SUFFIX}`;
const MARK_Y = `ZZY${SUFFIX}`;
const OTHER_MODEL_MARK = `ZZM${SUFFIX}`;

// The policies, as rule number and text. The company's marker is added to every rule.
const RULES = (limit: string): [document: string, title: string, line: number, content: string][] => [
  ["discounts", "Discounts", 1, `A new customer may get at most ${limit} off their first order.`],
  ["discounts", "Discounts", 2, "A repeat customer may get up to 5% off any order."],
  ["returns", "Returns", 1, "An opened item can be returned within 14 days for store credit only."],
  ["credit-terms", "Credit terms", 1, "A payment more than 15 days late puts the account on hold."],
];

// One company's documents, passages and product, written by the owner as that company.
function fixtures(orgId: string, mark: string, limit: string): [string, unknown[]][] {
  const rules = RULES(limit);
  const documents = [...new Map(rules.map(([d, t]) => [d, t])).entries()];
  const description = `Spray cleaner for wiping counters, tables and other hard surfaces. ${mark}`;
  return [
    ...documents.map(([document, title]): [string, unknown[]] => [
      "INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)",
      [orgId, document, title],
    ]),
    ...rules.map(([document, , line, text]): [string, unknown[]] => {
      const content = `${text} ${mark}`;
      return [
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, $2, $3, $4, $5::vector, $6)`,
        [orgId, document, line, content, toVectorLiteral(testEmbed(content)), TEST_MODEL],
      ];
    }),
    [
      `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, $2 || ' cleaning') RETURNING category_id)
       INSERT INTO products (org_id, name, category_id, list_price, description, description_embedding, description_model)
       SELECT $1, $2 || ' spray', category_id, 4.50, $3, $4::vector, $5 FROM c`,
      [orgId, mark, description, toVectorLiteral(testEmbed(description)), TEST_MODEL],
    ],
  ];
}

let tokenX: string;
let tokenY: string;

beforeAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need MIGRATION_DATABASE_URL (owner) for step-14-dev in .dev.vars.");
  }
  await asTenant(env.MIGRATION_DATABASE_URL, ORG_X, [
    ...fixtures(ORG_X, MARK_X, "10%"),
    // A rule that matches the discount question word for word, but embedded by another model.
    // The search must never compare it: it isn't on the same "map" as the question.
    [
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, 'discounts', 9, $2, $3::vector, 'some-other-model')`,
      [ORG_X, `A new customer may get at most 50% off. ${OTHER_MODEL_MARK}`, toVectorLiteral(testEmbed("How much discount can a new customer get?"))],
    ],
  ]);
  await asTenant(env.MIGRATION_DATABASE_URL, ORG_Y, fixtures(ORG_Y, MARK_Y, "15%"));

  await ensureCompany(ORG_X, `${MARK_X} Company`);
  await ensureCompany(ORG_Y, `${MARK_Y} Company`);
  const xena = await createUser("Xena Search");
  const yuri = await createUser("Yuri Search");
  await addMember(xena.userId, ORG_X, "member");
  await addMember(yuri.userId, ORG_Y, "member");
  [tokenX, tokenY] = await Promise.all([
    tokenFor({ userId: xena.userId, orgId: ORG_X }),
    tokenFor({ userId: yuri.userId, orgId: ORG_Y }),
  ]);
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const orgId of [ORG_X, ORG_Y]) {
    // Passages go with their documents (ON DELETE CASCADE); products before categories.
    await asTenant(
      env.MIGRATION_DATABASE_URL,
      orgId,
      ["policy_documents", "products", "categories"].map((table) => [`DELETE FROM ${table} WHERE org_id = $1`, [orgId]]),
    );
  }
});

type Passage = { document: string; title: string; line: number; content: string; similarity: number };

function result(reply: Reply, label: string) {
  expect(reply.error, `${label}: ${JSON.stringify(reply.error)}`).toBeUndefined();
  expect(reply.result?.isError, `${label}: ${JSON.stringify(reply.result?.content)}`).toBeFalsy();
  return reply.result!.structuredContent as Record<string, unknown>;
}

describe("search_sales_policy", () => {
  const search = (token: string, question: string) => call(token, "search_sales_policy", { question });

  it("finds the company's own rule and cites it by document and line", async () => {
    const found = result(await search(tokenX, "How much discount can a new customer get?"), "X");
    expect(found.abstained).toBe(false);
    const passages = found.passages as Passage[];
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages[0]).toMatchObject({ document: "discounts", title: "Discounts", line: 1 });
    expect(passages[0]!.content).toContain("at most 10% off");
    // Closest first, and every one at or above the minimum.
    for (const p of passages) expect(p.similarity).toBeGreaterThanOrEqual(found.minimumSimilarity as number);
    expect(passages.map((p) => p.similarity)).toEqual([...passages.map((p) => p.similarity)].sort((a, b) => b - a));
  });

  it("one company's search never returns another company's passage", async () => {
    const questions = [
      "How much discount can a new customer get?",
      "Can a customer return an opened item?",
      "What happens when a payment is late?",
      "repeat customer discount",
    ];
    for (const question of questions) {
      const asX = JSON.stringify(await search(tokenX, question));
      expect(asX, `as X: ${question}`).not.toContain(MARK_Y);
      expect(asX, `as X: ${question}`).not.toContain("15% off");
      const asY = JSON.stringify(await search(tokenY, question));
      expect(asY, `as Y: ${question}`).not.toContain(MARK_X);
      expect(asY, `as Y: ${question}`).not.toContain("10% off");
      expect(asY, `as Y: ${question}`).not.toContain(OTHER_MODEL_MARK);
    }
    // And Y really does find its own rule, so the checks above aren't passing on empty answers.
    const y = result(await search(tokenY, "How much discount can a new customer get?"), "Y");
    expect((y.passages as Passage[])[0]!.content).toContain(`at most 15% off their first order. ${MARK_Y}`);
  });

  it("abstains when no rule is close enough", async () => {
    const reply = await search(tokenX, "What is the weather on Mars today?");
    const found = result(reply, "abstain");
    expect(found).toMatchObject({ abstained: true, message: ABSTAIN_MESSAGE, passages: [] });
    expect(reply.result?.content?.[0]?.text).toBe(ABSTAIN_MESSAGE);
  });

  it("never compares a passage embedded by a different model", async () => {
    const text = JSON.stringify(await search(tokenX, "How much discount can a new customer get?"));
    expect(text).not.toContain(OTHER_MODEL_MARK);
    expect(text).not.toContain("50% off");
  });

  it("refuses a question that is too short or too long", async () => {
    for (const question of ["", "hi", "x".repeat(501)]) {
      const reply = await search(tokenX, question);
      expect(reply.error ?? reply.result?.isError, `question of ${question.length} characters`).toBeTruthy();
    }
  });
});

describe("find_products", () => {
  it("finds the company's own product by what it is for, and only its own", async () => {
    const x = result(await call(tokenX, "find_products", { need: "spray for wiping tables" }), "X");
    const products = x.products as { name: string; description: string; similarity: number }[];
    expect(products.map((p) => p.name)).toEqual([`${MARK_X} spray`]);
    const asY = JSON.stringify(await call(tokenY, "find_products", { need: "spray for wiping tables" }));
    expect(asY).toContain(`${MARK_Y} spray`);
    expect(asY).not.toContain(MARK_X);
  });

  it("returns nothing for a need no description is close to", async () => {
    const x = result(await call(tokenX, "find_products", { need: "a laptop charger" }), "X");
    expect(x.products).toEqual([]);
  });
});

describe("the search tools", () => {
  it("are read-only and tell the model to cite what it uses", async () => {
    const tools = (await rpc(tokenX, "tools/list")).result?.tools ?? [];
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = tools.find((t) => t.name === name) as (typeof tools)[number] & { description?: string };
      expect(tool, name).toBeDefined();
      expect(tool.annotations?.readOnlyHint, name).toBe(true);
      expect(tool.annotations?.destructiveHint, name).toBe(false);
    }
    const policy = tools.find((t) => t.name === "search_sales_policy") as { description?: string } | undefined;
    expect(policy?.description).toMatch(/cite/i);
    expect(policy?.description).toMatch(/abstained/);
  });
});
