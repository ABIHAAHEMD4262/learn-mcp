import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BGE_M3, DIMENSIONS, checkVectors, embed, toVectorLiteral } from "../src/search/embed";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULES, splitIntoPassages } from "../src/search/split";
import { TEST_MODEL, testEmbed } from "../src/search/test-embedder";

// Step 08, prompt 4: the pieces that turn a policy into searchable passages. No database and no
// network: the splitter, the test embedder, the vector checks, and embed() with EMBEDDINGS=test.

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot; // both vectors already have length 1
}

describe("splitIntoPassages", () => {
  it("makes one passage per numbered rule, keeping the rule's number and the title", () => {
    const doc = splitIntoPassages(
      "# Discounts\n\nIntro text that is not a rule.\n\n1. A new customer may get at most 10% off.\n2) Repeat customers may get 5% off,\n   if they ordered in the last 90 days.\n",
    );
    expect(doc.title).toBe("Discounts");
    expect(doc.passages).toEqual([
      { line: 1, content: "A new customer may get at most 10% off." },
      { line: 2, content: "Repeat customers may get 5% off, if they ordered in the last 90 days." },
    ]);
  });

  it("handles Windows line endings", () => {
    expect(splitIntoPassages("# T\r\n1. One.\r\n2. Two.\r\n").passages.map((p) => p.line)).toEqual([1, 2]);
  });

  it("refuses a document with no rules, a repeated number, too many rules or too many characters", () => {
    expect(() => splitIntoPassages("# Only a title\nSome text.")).toThrow();
    expect(() => splitIntoPassages("1. One.\n1. One again.")).toThrow();
    const tooMany = Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    expect(() => splitIntoPassages(tooMany)).toThrow();
    expect(() => splitIntoPassages(`1. ${"x".repeat(MAX_DOCUMENT_CHARACTERS)}`)).toThrow();
  });
});

describe("test embedder", () => {
  it("gives 1,024 finite numbers of length 1, the same every time", () => {
    const a = testEmbed("Can I get money back on an opened box?");
    expect(a).toHaveLength(DIMENSIONS);
    expect(a.every(Number.isFinite)).toBe(true);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    expect(testEmbed("Can I get money back on an opened box?")).toEqual(a);
    expect(testEmbed("")).toHaveLength(DIMENSIONS);
  });

  it("puts a question closer to the rule that answers it than to an unrelated rule", () => {
    const question = testEmbed("How much money off can a first-time buyer get?");
    const discount = testEmbed("A new customer may get at most 10% off their first order.");
    const returns = testEmbed("An opened item can be returned within 14 days for store credit only.");
    expect(cosine(question, discount)).toBeGreaterThan(cosine(question, returns));
  });
});

describe("checkVectors", () => {
  const good = Array.from({ length: DIMENSIONS }, () => 0.01);

  it("accepts one 1,024-number vector per text", () => {
    expect(checkVectors([good, good], 2, BGE_M3)).toHaveLength(2);
  });

  it("refuses the wrong count, the wrong size, or a value that isn't a number", () => {
    expect(() => checkVectors([good], 2, BGE_M3)).toThrow(/1 vectors for 2 texts/);
    expect(() => checkVectors(undefined, 1, BGE_M3)).toThrow();
    expect(() => checkVectors([good.slice(0, 768)], 1, BGE_M3)).toThrow(/768 numbers/);
    expect(() => checkVectors([[...good.slice(1), Number.NaN]], 1, BGE_M3)).toThrow(/isn't a number/);
  });
});

describe("embed", () => {
  it("uses the test embedder when EMBEDDINGS=test, and never calls the AI binding", async () => {
    expect(env.EMBEDDINGS).toBe("test");
    const ai = { run: () => { throw new Error("the AI binding must not be called in tests"); } } as unknown as Ai;
    const result = await embed({ AI: ai, EMBEDDINGS: env.EMBEDDINGS }, ["returns", "discounts"]);
    expect(result.model).toBe(TEST_MODEL);
    expect(result.vectors).toEqual([testEmbed("returns"), testEmbed("discounts")]);
  });

  it("uses bge-m3 otherwise, in batches, and checks what comes back", async () => {
    const calls: number[] = [];
    const ai = {
      run: async (model: string, input: { text: string[] }) => {
        expect(model).toBe(BGE_M3);
        calls.push(input.text.length);
        return { data: input.text.map(() => Array.from({ length: DIMENSIONS }, () => 0.5)) };
      },
    } as unknown as Ai;
    const texts = Array.from({ length: 120 }, (_, i) => `text ${i}`);
    const result = await embed({ AI: ai }, texts);
    expect(result.model).toBe(BGE_M3);
    expect(result.vectors).toHaveLength(120);
    expect(calls).toEqual([50, 50, 20]);

    const short = { run: async () => ({ data: [[0.1, 0.2]] }) } as unknown as Ai;
    await expect(embed({ AI: short }, ["one"])).rejects.toThrow(/expected 1024/);
  });

  it("writes vectors in pgvector's text form", () => {
    expect(toVectorLiteral([0.5, -1, 0])).toBe("[0.5,-1,0]");
  });
});

describe("policies/", () => {
  // The files `npm run embed` loads, read at build time by Vite (the tests can't read files).
  const files = import.meta.glob<string>("../policies/*/*.md", { query: "?raw", import: "default", eager: true });

  it("has the same three documents for both sample companies, and every one splits", () => {
    const names = Object.keys(files).map((f) => f.replace("../policies/", "")).sort();
    expect(names).toEqual([
      "enterprise/credit-terms.md", "enterprise/discounts.md", "enterprise/returns.md",
      "shared/credit-terms.md", "shared/discounts.md", "shared/returns.md",
    ]);
    for (const [name, text] of Object.entries(files)) {
      const doc = splitIntoPassages(text);
      expect(doc.title, name).toBeTruthy();
      expect(doc.passages.length, name).toBeGreaterThanOrEqual(4);
      expect(name.split("/").pop()!.slice(0, -3)).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    }
  });

  it("gives the two companies different new-customer limits, so a leak between them would show", () => {
    expect(files["../policies/shared/discounts.md"]).toContain("at most 10% off");
    expect(files["../policies/enterprise/discounts.md"]).toContain("at most 15% off");
  });
});
