// Splits a policy document into passages: one passage per numbered rule (book lesson 19.13).
//
// One rule per passage keeps citations exact ("Discounts, line 3") and keeps each embedding about
// ONE thing. A whole document as one passage mixes every rule into one vector, and lesson 19.16
// shows found-in-the-top-three dropping when that happens.
//
// The same function is used by `npm run embed` (on your machine) and by add_policy_document (in
// the Worker), so both always split a document the same way. It imports nothing, so Node can run
// it straight from the scripts.
//
// A document looks like this:
//
//   # Discounts
//
//   1. A new customer may get at most 10% off their first order.
//   2. Repeat customers may get up to 5% off,
//      as long as they ordered in the last 90 days.   <- a continuation of rule 2
//
// The line number of a passage is the rule's own number, so the citation matches what a person
// sees in the document.

export const MAX_RULES = 40;
export const MAX_DOCUMENT_CHARACTERS = 20_000;
export const MAX_RULE_CHARACTERS = 2_000;

export type Passage = { line: number; content: string };
export type SplitDocument = { title: string | null; passages: Passage[] };

const RULE = /^\s*(\d{1,3})[.)]\s+(.*\S)\s*$/;
const HEADING = /^\s*#\s+(.*\S)\s*$/;

// Throws an Error with a message a person (or the model) can act on.
export function splitIntoPassages(text: string): SplitDocument {
  if (text.length > MAX_DOCUMENT_CHARACTERS) {
    throw new Error(`The document is ${text.length} characters long; the limit is ${MAX_DOCUMENT_CHARACTERS}.`);
  }
  let title: string | null = null;
  const passages: Passage[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const heading = HEADING.exec(raw);
    if (heading && title === null && passages.length === 0) {
      title = heading[1]!;
      continue;
    }
    const rule = RULE.exec(raw);
    if (rule) {
      const line = Number(rule[1]);
      if (line < 1) throw new Error(`Rule numbers start at 1, but the document has a rule ${line}.`);
      if (passages.some((p) => p.line === line)) throw new Error(`Rule ${line} appears twice.`);
      passages.push({ line, content: rule[2]! });
      continue;
    }
    // Any other non-empty line continues the rule above it (a rule that wraps onto two lines).
    const extra = raw.trim();
    if (extra && passages.length > 0) {
      const last = passages[passages.length - 1]!;
      last.content = `${last.content} ${extra}`;
    }
  }
  if (passages.length === 0) throw new Error('The document has no numbered rules. Write each rule on its own line, starting "1. ", "2. " and so on.');
  if (passages.length > MAX_RULES) throw new Error(`The document has ${passages.length} rules; the limit is ${MAX_RULES}.`);
  const long = passages.find((p) => p.content.length > MAX_RULE_CHARACTERS);
  if (long) throw new Error(`Rule ${long.line} is ${long.content.length} characters long; the limit is ${MAX_RULE_CHARACTERS}.`);
  return { title, passages };
}
