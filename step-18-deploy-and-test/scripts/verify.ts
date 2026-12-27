import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SERVER, connectAs } from "./live.ts";

// Level 4 of the verification, on staging before each release: are the live server's answers right?
//
//   npm run verify      signed in as alice and bob (npm run login alice, npm run login bob)
//
// It reads the cases from verification/oracle.md, asks the server each question over MCP, and compares
// one field of the structured result with the answer a person worked out. It changes nothing, and it
// doesn't work out any answer itself: a case without an answer stops the run.

const FOLDER = join(import.meta.dirname, "..", "verification");
// How far apart two numbers may be and still match. The match rule in oracle.md decides this.
const TOLERANCE = 0.005;

type Case = { id: string; kind: string; question: string; as: string; tool: string; input: Record<string, unknown>; field: string; answer: string };

function readCases(): Case[] {
  const rows = readFileSync(join(FOLDER, "oracle.md"), "utf8").split(/\r?\n/).filter((line) => /^\|\s*\d+\s*\|/.test(line));
  return rows.map((line) => {
    const [id = "", kind = "", question = "", as = "", tool = "", input = "", field = "", answer = ""] = line.split("|").slice(1).map((cell) => cell.trim());
    if (!answer) throw new Error(`Case ${id} has no answer yet. Work it out first, then run this again.`);
    return { id, kind, question, as, tool, input: JSON.parse(input) as Record<string, unknown>, field, answer };
  });
}

// "rows.0.product" is one value; "rows.*.product" is that value from every row, in order.
function pick(value: unknown, path: string[]): unknown {
  const [step, ...rest] = path;
  if (step === undefined) return value;
  if (step === "*") return Array.isArray(value) ? value.map((item) => pick(item, rest)) : undefined;
  return pick((value as Record<string, unknown> | null | undefined)?.[step], rest);
}

function matches(actual: unknown, answer: string): boolean {
  if (typeof actual === "number") return answer !== "" && Math.abs(actual - Number(answer)) < TOLERANCE;
  if (Array.isArray(actual)) {
    const want = answer.split(";").map((part) => part.trim());
    return want.length === actual.length && want.every((part, i) => matches(actual[i], part));
  }
  return actual === answer;
}

const cases = readCases();
if (cases.length < 10) throw new Error("The oracle needs at least ten cases.");

const people = new Map<string, Awaited<ReturnType<typeof connectAs>>["client"]>();
for (const name of new Set(cases.map((c) => c.as))) people.set(name, (await connectAs(name)).client);

const lines: string[] = [];
let wrong = 0;
for (const test of cases) {
  const result = await people.get(test.as)!.callTool({ name: test.tool, arguments: test.input });
  const actual = result.isError ? "the tool answered with an error" : pick(result.structuredContent, test.field.split("."));
  const ok = !result.isError && matches(actual, test.answer);
  if (!ok) wrong++;
  lines.push(`| ${test.id} | ${test.kind} | ${test.question} | ${test.as} | ${test.answer} | ${Array.isArray(actual) ? actual.join("; ") : String(actual)} | ${ok ? "match" : "**mismatch**"} |`);
}
for (const client of people.values()) await client.close();

const at = new Date().toISOString().slice(0, 16);
const report = `# Oracle comparison, ${at} UTC

Server: ${SERVER}. ${cases.length - wrong} of ${cases.length} match. Numbers match when they are less than ${TOLERANCE} apart, names and lists when they are exactly the same.

| # | Kind | Question | As | Oracle | Server | Result |
| --- | --- | --- | --- | --- | --- | --- |
${lines.join("\n")}
`;
mkdirSync(join(FOLDER, "results"), { recursive: true });
writeFileSync(join(FOLDER, "results", `${at.replace(/[:T]/g, "-")}.md`), report);
console.log(report);
if (wrong) process.exitCode = 1;
