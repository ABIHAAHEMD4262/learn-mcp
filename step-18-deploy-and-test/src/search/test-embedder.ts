// The test embedder, "test-lexicon-v1": a stand-in for bge-m3 in unit tests and CI (field guide F4).
//
// It is NOT a model. It turns text into 1,024 numbers with fixed rules, so the same text always
// gives the same numbers, with no network and no Cloudflare login:
//   1. lower-case the text and replace a few phrases and words with one shared word from a short
//      word list ("money back", "refund" and "return" all become "return"), so that a question
//      in a customer's words can still meet the rule's words;
//   2. drop little words ("the", "can", "i") and a plural "s";
//   3. add 1 to the slot each remaining word hashes to, then scale the list to length 1.
// Texts that share words therefore point in similar directions, and cosine distance works on
// them exactly as it does on the real model's numbers.
//
// What it proves: the wiring (split, embed, store, search under row-level security, threshold,
// abstain). What it can't prove: how good bge-m3 is. That is measured with the real model by
// `npm run eval:retrieval -- --model=bge-m3`.
//
// It imports nothing, so the Worker, the tests and the Node scripts can all use it.

export const TEST_MODEL = "test-lexicon-v1";
const DIMENSIONS = 1024;

// Phrases first (longest first), then single words. Each maps to one shared word.
const PHRASES: [RegExp, string][] = [
  [/\bmoney back\b/g, " return "],
  [/\bsend (it |them )?back\b/g, " return "],
  [/\bmoney off\b/g, " discount "],
  [/\bprice cut\b/g, " discount "],
  [/\bknock\b[^.?!]*?\boff\b/g, " discount "],
  [/\bfirst[- ]order\b/g, " new customer "],
  [/\bbrand[- ]new\b/g, " new "],
  [/\bfirst[- ]time\b/g, " new "],
  [/\bpay later\b/g, " credit "],
  [/\bnet \d+\b/g, " credit "],
  [/\bsign[- ]off\b/g, " approval "],
];

const WORDS: Record<string, string> = {
  discount: "discount", discounted: "discount", off: "discount", markdown: "discount", reduction: "discount", cheaper: "discount", deal: "discount",
  return: "return", returned: "return", returning: "return", refund: "return", refunded: "return", exchange: "return",
  opened: "opened", open: "opened", unsealed: "opened", used: "opened",
  damaged: "damaged", broken: "damaged", faulty: "damaged", defective: "damaged",
  credit: "credit", term: "credit", invoice: "credit", payment: "credit", pay: "credit", due: "credit",
  late: "late", overdue: "late",
  limit: "limit", maximum: "limit", max: "limit", most: "limit", cap: "limit",
  approval: "approval", approve: "approval", manager: "approval", permission: "approval",
  large: "large", big: "large", bulk: "large", over: "large",
  shipping: "shipping", delivery: "shipping", freight: "shipping", postage: "shipping",
  day: "day", week: "day",
  repeat: "repeat", regular: "repeat", loyal: "repeat",
  client: "customer", buyer: "customer",
};

const STOP = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "at", "by", "with", "from", "is", "are", "be", "been",
  "can", "could", "may", "might", "will", "would", "should", "do", "does", "did", "i", "we", "you", "they", "it", "our",
  "your", "their", "my", "me", "us", "what", "how", "if", "any", "this", "that", "these", "those", "there", "than", "as",
  "get", "give", "have", "has", "no", "not", "only", "all", "per", "up",
]);

// FNV-1a: a small, fixed hash, so a word always lands in the same slot.
function slot(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % DIMENSIONS;
}

function words(text: string): string[] {
  let t = ` ${text.toLowerCase()} `;
  for (const [pattern, replacement] of PHRASES) t = t.replace(pattern, replacement);
  return t
    .split(/[^a-z0-9%]+/)
    .filter((w) => w && !STOP.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .map((w) => WORDS[w] ?? w);
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const found = words(text);
  // An empty text still needs a direction: a zero vector has no cosine distance to anything.
  for (const w of found.length > 0 ? found : ["<empty>"]) vector[slot(w)]! += 1;
  const length = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return vector.map((v) => v / length);
}
