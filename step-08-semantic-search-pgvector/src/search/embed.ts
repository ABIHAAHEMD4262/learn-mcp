import { TEST_MODEL, testEmbed } from "./test-embedder.ts";

// Turns text into embeddings: lists of 1,024 numbers that capture its meaning (field guide F4).
//
// The real model is bge-m3 on Workers AI, reached through the Worker's AI binding
// (cloudflare.config.ts). The tests and CI set EMBEDDINGS=test and get the test embedder instead,
// so they need no network and no Cloudflare login.
//
// Why the question and the passages must use the SAME model: each model has its own "map" of
// meaning. Slot 17 in a bge-m3 vector and slot 17 in another model's vector measure unrelated
// things, so a distance between them is a meaningless number that still looks like an answer.
// Every stored vector therefore records the model that made it (embedding_model), and a search
// compares a question only with rows from the model it used for the question.

export const BGE_M3 = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

// Workers AI takes up to 100 texts per call; 50 keeps each call small.
const BATCH = 50;

export type Embeddings = { model: string; vectors: number[][] };

// What the search code needs from the Worker's environment.
export type EmbedEnv = { AI: Ai; EMBEDDINGS?: string };

// Fails loudly unless there is exactly one vector per text and each has 1,024 finite numbers.
// A wrong-sized vector would be refused by vector(1024) anyway, but only after the work was done,
// with a database error the model can't explain; a NaN would quietly break every distance.
export function checkVectors(vectors: unknown, count: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${count} texts.`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS) {
      throw new Error(`${model} returned a vector of ${Array.isArray(v) ? v.length : "no"} numbers for text ${i + 1}; expected ${DIMENSIONS}.`);
    }
    if (!v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`${model} returned a vector with a value that isn't a number for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

export async function embed(env: EmbedEnv, texts: string[]): Promise<Embeddings> {
  if (texts.length === 0) return { model: env.EMBEDDINGS === "test" ? TEST_MODEL : BGE_M3, vectors: [] };
  if (env.EMBEDDINGS === "test") {
    return { model: TEST_MODEL, vectors: checkVectors(texts.map(testEmbed), texts.length, TEST_MODEL) };
  }
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const result = (await env.AI.run(BGE_M3, { text: batch })) as { data?: unknown };
    vectors.push(...checkVectors(result.data, batch.length, BGE_M3));
  }
  return { model: BGE_M3, vectors };
}

// pgvector's text form of a vector, '[0.1,0.2,...]', sent as a query parameter and cast with
// $n::vector. It is built from numbers that checkVectors has already checked.
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// The lowest similarity (1 - cosine distance) that still counts as an answer, per model. Below it,
// the search abstains instead of passing a weak match to the model as if it were the policy.
// Each model spreads its similarities differently, so each needs its own number:
//   - test-lexicon-v1: texts that share a couple of words score about 0.3 to 0.7, unrelated ones 0
//     to about 0.15.
//   - bge-m3: set from the retrieval eval (npm run eval:retrieval -- --model=bge-m3). The lowest
//     expected passage scored 0.632 and the highest off-topic question 0.518, so 0.58 sits in the
//     middle of that gap. At 0.5 the off-topic warehouse-hours question got a returns passage.
export const MIN_SIMILARITY: Record<string, number> = { [TEST_MODEL]: 0.3, [BGE_M3]: 0.58 };
