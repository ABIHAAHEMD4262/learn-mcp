import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitIntoPassages } from "../src/search/split.ts";
import { BGE_M3, MIN_SIMILARITY, checkVectors } from "../src/search/embed.ts";
import { TEST_MODEL, testEmbed } from "../src/search/test-embedder.ts";

// Measures retrieval with the question set in evals/retrieval.json (step 08, prompt 7).
//
//   npm run eval:retrieval                      the test embedder: no network, no token, what CI runs
//   npm run eval:retrieval -- --model=bge-m3    the real model, through Workers AI (WORKERS_AI_API_TOKEN
//                                               and CLOUDFLARE_ACCOUNT_ID in .dev.vars; a few neurons)
//   ... --threshold=0.55                        try another minimum similarity
//   ... --check                                 fail (exit 1) if either number is below evals/baseline.json
//
// It runs the same search as search_sales_policy, in memory: each company's policies/ files are
// split with the same splitter, embedded with the chosen model, and every question takes the three
// nearest passages at or above the threshold. No database is involved, so CI needs no secret.
//
// Two numbers:
//   found in the top three   answerable questions whose expected passage is among the (up to three)
//                            passages returned
//   correct abstentions      off-topic questions where nothing reached the threshold
// A higher threshold abstains more (good for off-topic questions, bad for real ones); the sweep at
// the end shows both numbers for a range of thresholds, to pick one.

type Expect = { document: string; line: number } | "abstain";
type Question = { company: string; question: string; expect: Expect };
type QuestionSet = { questions: Question[]; productCodes: { questions: { question: string; expect: string }[] } };
type Passage = { company: string; document: string; line: number; content: string; vector: number[] };

const ROOT = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const modelFlag = args.find((a) => a.startsWith("--model="))?.slice("--model=".length) ?? "test";
if (modelFlag !== "test" && modelFlag !== "bge-m3") {
  console.error("Use --model=test (the default) or --model=bge-m3.");
  process.exit(1);
}
const model = modelFlag === "test" ? TEST_MODEL : BGE_M3;
const thresholdFlag = args.find((a) => a.startsWith("--threshold="));
const threshold = thresholdFlag ? Number(thresholdFlag.slice("--threshold=".length)) : MIN_SIMILARITY[model]!;
if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) {
  console.error("--threshold must be a number from -1 to 1.");
  process.exit(1);
}

// --- Embedding -------------------------------------------------------------------------------

async function embedTexts(texts: string[]): Promise<number[][]> {
  if (model === TEST_MODEL) return checkVectors(texts.map(testEmbed), texts.length, model);
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) {
    throw new Error("--model=bge-m3 needs WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .dev.vars.");
  }
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += 50) {
    const batch = texts.slice(i, i + 50);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${BGE_M3}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await response.json().catch(() => null)) as
      | { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] }
      | null;
    if (!response.ok || !body?.success) {
      throw new Error(`Workers AI refused the request (${body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`}).`);
    }
    vectors.push(...checkVectors(body.result?.data, batch.length, model));
  }
  return vectors;
}

// Both vectors have length 1 (bge-m3's and the test embedder's both do), so the dot product is the
// cosine similarity, the same number as 1 - (a <=> b) in pgvector. Normalizing anyway keeps it
// right for a model that doesn't.
function similarity(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / Math.sqrt(na * nb);
}

// --- Data ------------------------------------------------------------------------------------

const set = JSON.parse(readFileSync(join(ROOT, "evals", "retrieval.json"), "utf8")) as QuestionSet;
const companies = [...new Set(set.questions.map((q) => q.company))];

const passages: Omit<Passage, "vector">[] = [];
for (const company of companies) {
  const dir = join(ROOT, "policies", company);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const { passages: split } = splitIntoPassages(readFileSync(join(dir, file), "utf8"));
    for (const p of split) passages.push({ company, document: file.slice(0, -3), line: p.line, content: p.content });
  }
}
// Every expected passage must exist, or the question set is out of date with the policies.
for (const q of set.questions) {
  if (q.expect === "abstain") continue;
  const { document, line } = q.expect;
  if (!passages.some((p) => p.company === q.company && p.document === document && p.line === line)) {
    console.error(`The question set expects ${q.company}/${document} line ${line}, which isn't in policies/. Update evals/retrieval.json.`);
    process.exit(1);
  }
}

// The sample products and their descriptions, read from the migration that wrote them, so there
// is one copy of them.
const PRODUCT_ROW = /^\s*\('((?:[^']|'')+)',\s*'((?:[^']|'')+)'\)/;
const products = readFileSync(join(ROOT, "db", "migrations", "0010_policy_search.sql"), "utf8")
  .split(/\r?\n/)
  .map((l) => PRODUCT_ROW.exec(l))
  .filter((m): m is RegExpExecArray => m !== null)
  .map((m) => ({ name: m[1]!.replaceAll("''", "'"), description: m[2]!.replaceAll("''", "'") }));

// --- Run -------------------------------------------------------------------------------------

let vectors: number[][];
try {
  vectors = await embedTexts([
    ...passages.map((p) => p.content),
    ...set.questions.map((q) => q.question),
    ...products.map((p) => p.description),
    ...set.productCodes.questions.map((q) => q.question),
  ]);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
let n = 0;
const indexed: Passage[] = passages.map((p) => ({ ...p, vector: vectors[n++]! }));
const questionVectors = set.questions.map(() => vectors[n++]!);
const productVectors = products.map(() => vectors[n++]!);
const codeVectors = set.productCodes.questions.map(() => vectors[n++]!);

// For each question: its company's passages, closest first, with their similarity.
const ranked = set.questions.map((q, i) =>
  indexed
    .filter((p) => p.company === q.company)
    .map((p) => ({ p, s: similarity(questionVectors[i]!, p.vector) }))
    .sort((a, b) => b.s - a.s),
);

function score(minimum: number) {
  let found = 0, answerable = 0, abstained = 0, offTopic = 0;
  const rows = set.questions.map((q, i) => {
    const returned = ranked[i]!.slice(0, 3).filter((r) => r.s >= minimum);
    let ok: boolean;
    if (q.expect === "abstain") {
      offTopic++;
      ok = returned.length === 0;
      if (ok) abstained++;
    } else {
      answerable++;
      const { document, line } = q.expect;
      ok = returned.some((r) => r.p.document === document && r.p.line === line);
      if (ok) found++;
    }
    return { q, returned, ok };
  });
  return { foundInTop3: found / answerable, correctAbstentions: abstained / offTopic, found, answerable, abstained, offTopic, rows };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const result = score(threshold);
console.log(`Model: ${model}. Threshold: ${threshold}. ${set.questions.length} questions.\n`);
for (const { q, returned, ok } of result.rows) {
  const want = q.expect === "abstain" ? "abstain" : `${q.expect.document} ${q.expect.line}`;
  const got = returned.length === 0 ? "abstained" : returned.map((r) => `${r.p.document} ${r.p.line} (${r.s.toFixed(3)})`).join(", ");
  console.log(`${ok ? "ok  " : "MISS"} [${q.company}] ${q.question}\n      expected ${want}; got ${got}`);
}
console.log(`\nFound in the top three: ${result.found}/${result.answerable} (${pct(result.foundInTop3)})`);
console.log(`Correct abstentions:    ${result.abstained}/${result.offTopic} (${pct(result.correctAbstentions)})`);

// The threshold sweep: the same two numbers for a range of thresholds, to tune MIN_SIMILARITY.
console.log("\nThreshold sweep (found in top three / correct abstentions):");
for (let t = 0.2; t <= 0.81; t += 0.05) {
  const s = score(t);
  console.log(`  ${t.toFixed(2)}  ${pct(s.foundInTop3).padStart(4)}  ${pct(s.correctAbstentions).padStart(4)}`);
}
// The best off-topic and the worst on-topic similarity show where the gap between them is.
const expectedScores = set.questions.flatMap((q, i) =>
  q.expect === "abstain" ? [] : [ranked[i]!.find((r) => r.p.document === (q.expect as { document: string }).document && r.p.line === (q.expect as { line: number }).line)!.s],
);
const offTopicTop = set.questions.flatMap((q, i) => (q.expect === "abstain" ? [ranked[i]![0]?.s ?? -1] : []));
console.log(`Lowest similarity of an expected passage: ${Math.min(...expectedScores).toFixed(3)}`);
console.log(`Highest similarity for an off-topic question: ${Math.max(...offTopicTop).toFixed(3)}`);

// --- Product codes: search by words beside search by meaning --------------------------------

// Search by words, as Postgres would do it with ILIKE on the name: the share of the question's
// words (letters and digits) that appear in the product's name.
const words = (t: string) => t.toLowerCase().match(/[a-z0-9]+/g) ?? [];
function wordScore(question: string, name: string): number {
  const nameWords = new Set(words(name));
  const q = words(question);
  return q.length === 0 ? 0 : q.filter((w) => nameWords.has(w)).length / nameWords.size;
}
console.log("\nProduct codes (top result by meaning on descriptions | by words on names):");
let meaningHits = 0, wordHits = 0;
set.productCodes.questions.forEach((q, i) => {
  const byMeaning = products.map((p, j) => ({ p, s: similarity(codeVectors[i]!, productVectors[j]!) })).sort((a, b) => b.s - a.s)[0]!;
  const byWords = products.map((p) => ({ p, s: wordScore(q.question, p.name) })).sort((a, b) => b.s - a.s)[0]!;
  const meaningOk = byMeaning.p.name === q.expect && byMeaning.s >= threshold;
  const wordOk = byWords.p.name === q.expect;
  if (meaningOk) meaningHits++;
  if (wordOk) wordHits++;
  console.log(`  ${q.question}\n    meaning: ${byMeaning.p.name} (${byMeaning.s.toFixed(3)})${meaningOk ? "" : "  MISS"} | words: ${byWords.p.name}${wordOk ? "" : "  MISS"}`);
});
const total = set.productCodes.questions.length;
console.log(`  By meaning: ${meaningHits}/${total}. By words: ${wordHits}/${total}.`);
console.log(
  wordHits > meaningHits
    ? "  Search by words finds more: hybrid search would help here."
    : "  Search by meaning already finds them all, or words do no better: no hybrid search needed.",
);

// --- CI check --------------------------------------------------------------------------------

if (args.includes("--check")) {
  const baseline = (JSON.parse(readFileSync(join(ROOT, "evals", "baseline.json"), "utf8")) as Record<string, { foundInTop3: number; correctAbstentions: number }>)[model];
  if (!baseline) {
    console.error(`\nevals/baseline.json has no numbers for ${model}.`);
    process.exit(1);
  }
  const drops = [
    result.foundInTop3 < baseline.foundInTop3 && `found in the top three fell to ${pct(result.foundInTop3)} (baseline ${pct(baseline.foundInTop3)})`,
    result.correctAbstentions < baseline.correctAbstentions && `correct abstentions fell to ${pct(result.correctAbstentions)} (baseline ${pct(baseline.correctAbstentions)})`,
  ].filter(Boolean);
  if (drops.length > 0) {
    console.error(`\nRetrieval got worse: ${drops.join("; ")}.`);
    process.exit(1);
  }
  console.log(`\nNo drop against evals/baseline.json for ${model}.`);
}
