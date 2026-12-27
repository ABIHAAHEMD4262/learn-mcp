import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { SERVER, connectAs } from "./live.ts";

// Step 17, prompt 4, and a gate before each release since step 18: does Claude pick the right tool for what people really ask?
//
//   npm run evals                 both parts, signed in as alice (npm run login alice)
//   npm run evals -- --only=5,9   only these questions in part 1, and no part 2
//
// It needs ANTHROPIC_API_KEY, and a full run costs about 0.30 dollars. One run stays under BUDGET: the script
// stops before a call that could go over it. This is our own count from the token prices below; the bill is
// on the Console's usage page. So ask before you start a run.
//
// The gate: a full run fails when fewer questions pass than for the last release (evals/release-baseline.json).
//
// Part 1, choice only: Claude gets our live tool list and one question, and we look at the call it wants
// to make. NOTHING is run, so questions that would change something are safe here.
// Part 2, for real: five reading questions through the MCP connector, where Anthropic's servers call our
// live server. Only tools marked read-only are switched on. The connector returns no widgets, so widgets
// are checked by hand (CLIENT-TESTS.md).

const MODEL = "claude-opus-5-6";
// Dollars for a million tokens (December 2026): input, output, cache write, cache read.
const PRICE = { input: 4, output: 20, write: 5, read: 0.2 };
const REAL_RUN = [2, 6, 10, 23, 24];
// Dollars for one run.
const BUDGET = 0.5;
// The most one call is expected to cost. It is set aside before the call and corrected after it.
const MOST = { choose: 0.08, real: 0.2 };

type Case = {
  id: number;
  who: "manager" | "staff";
  prompt: string;
  tools: string[];
  args: Record<string, string | number>;
  noArgs?: string[];
  widget: string | null;
  write?: boolean;
};
type Row = { test: Case; called: string; ok: boolean; why: string };

const EVALS = join(import.meta.dirname, "..", "evals");
const { today, cases } = JSON.parse(readFileSync(join(EVALS, "tool-choice.json"), "utf8")) as { today: string; cases: Case[] };
const only = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length).split(",").map(Number);
const chosen = only ? cases.filter((c) => only.includes(c.id)) : cases;
if (chosen.length === 0) throw new Error("No question has that number.");
if (!process.env.ANTHROPIC_API_KEY) {
  console.error("There is no ANTHROPIC_API_KEY in .dev.vars. Without one, test by hand: CLIENT-TESTS.md.");
  process.exit(1);
}

// One retry only: each try may cost money.
const anthropic = new Anthropic({ maxRetries: 1 });
const { client, accessToken } = await connectAs("alice");
const { tools } = await client.listTools();
const readOnly = new Set(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name));
for (const name of new Set(cases.flatMap((c) => c.tools))) {
  if (!tools.some((t) => t.name === name)) throw new Error(`The eval set names ${name}, which the server doesn't have.`);
}

const SYSTEM = `You help people at a small company with its sales, using the company's Stockroom tools. Today is ${today}.\n\n${client.getInstructions() ?? ""}`;
mkdirSync(join(EVALS, "results"), { recursive: true });
let dollars = 0;
let setAside = 0;

type Usage = { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null };

// Makes one paid call, if the budget allows it, and writes down what it cost.
async function paid<T extends { usage: Usage }>(most: number, call: () => Promise<T>): Promise<T> {
  if (dollars + setAside + most > BUDGET) {
    throw new Error(`Stopped: $${dollars.toFixed(2)} is spent, and the next call could go over the budget of $${BUDGET}.`);
  }
  setAside += most;
  try {
    const answer = await call();
    const u = answer.usage;
    dollars += (u.input_tokens * PRICE.input + u.output_tokens * PRICE.output + (u.cache_creation_input_tokens ?? 0) * PRICE.write + (u.cache_read_input_tokens ?? 0) * PRICE.read) / 1e6;
    return answer;
  } finally {
    setAside -= most;
  }
}

// --- Part 1 ----------------------------------------------------------------------------------

function wrongArgs(test: Case, input: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [name, want] of Object.entries(test.args)) {
    const got = input[name];
    const same = typeof want === "number" ? got === want : typeof got === "string" && got.toLowerCase().includes(want.toLowerCase());
    if (!same) problems.push(`${name} should be ${want}, was ${JSON.stringify(got) ?? "left out"}`);
  }
  for (const name of test.noArgs ?? []) if (input[name] !== undefined) problems.push(`${name} should be left out`);
  return problems;
}

async function choose(test: Case): Promise<Row> {
  const answer = await paid(MOST.choose, () => anthropic.messages.create({
    model: MODEL,
    max_tokens: 1500,
    // Written down, so that two runs can be compared. No fallback model either: we measure this one.
    output_config: { effort: "medium" },
    tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Tool.InputSchema })),
    // The tools and this text are the same every time, so all questions after the first read them from the cache.
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: test.prompt }],
  }));
  const calls = answer.content.filter((block) => block.type === "tool_use");
  const called = calls.map((c) => c.name).join(" + ") || "none";
  if (answer.stop_reason !== "tool_use") return { test, called, ok: false, why: `it called no tool (${answer.stop_reason})` };
  // Claude may read something else in the same go, such as the currency. Another CHANGE is always wrong.
  const extraChange = calls.find((c) => !test.tools.includes(c.name) && !readOnly.has(c.name));
  if (extraChange) return { test, called, ok: false, why: `it also wanted to change something: ${extraChange.name}` };
  const right = calls.filter((c) => test.tools.includes(c.name));
  if (right.length === 0) return { test, called, ok: false, why: `expected ${test.tools.join(" or ")}` };
  const problems = right.map((c) => wrongArgs(test, c.input as Record<string, unknown>));
  const ok = problems.some((p) => p.length === 0);
  return { test, called, ok, why: ok ? "" : problems[0]!.join("; ") };
}

// The first question alone, so it fills the cache; then four at a time.
const rows: Row[] = [];
// If something stops the run, such as the budget, what was measured (and paid for) is still written down.
let stopped = "";
try {
  rows.push(await choose(chosen[0]!));
  const waiting = chosen.slice(1);
  const lanes = Array.from({ length: 4 }, async () => {
    for (let test = waiting.shift(); test; test = waiting.shift()) rows.push(await choose(test));
  });
  for (const lane of await Promise.allSettled(lanes)) if (lane.status === "rejected") throw lane.reason;
} catch (error) {
  stopped = error instanceof Error ? error.message : "unknown error";
}
rows.sort((a, b) => a.test.id - b.test.id);

// --- Part 2 ----------------------------------------------------------------------------------

async function runForReal(test: Case): Promise<Row> {
  const answer = await paid(MOST.real, () => anthropic.beta.messages.create({
    model: MODEL,
    max_tokens: 2000,
    output_config: { effort: "medium" },
    betas: ["mcp-client-2025-11-20"],
    mcp_servers: [{ type: "url", url: SERVER, name: "stockroom", authorization_token: accessToken() }],
    tools: [
      {
        type: "mcp_toolset",
        mcp_server_name: "stockroom",
        default_config: { enabled: false },
        configs: Object.fromEntries([...readOnly].map((name) => [name, { enabled: true }])),
      },
    ],
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: test.prompt }],
  }));
  const calls = answer.content.filter((block) => block.type === "mcp_tool_use");
  const failed = answer.content.filter((block) => block.type === "mcp_tool_result").some((block) => block.is_error);
  const ok = !failed && answer.stop_reason === "end_turn" && calls.some((c) => test.tools.includes(c.name));
  return { test, called: calls.map((c) => c.name).join(" + ") || "none", ok, why: ok ? "" : failed ? "a tool answered with an error" : `ended with ${answer.stop_reason}` };
}

const real: Row[] = [];
if (!only && !stopped) {
  try {
    for (const id of REAL_RUN) real.push(await runForReal(cases.find((c) => c.id === id)!));
  } catch (error) {
    stopped = error instanceof Error ? error.message : "unknown error";
  }
}
await client.close();

// --- Results ---------------------------------------------------------------------------------

const score = (list: Row[]) => `${list.filter((r) => r.ok).length} of ${list.length}`;
const table = (list: Row[]) =>
  ["| # | Question | Expected tool | Called | Result |", "| --- | --- | --- | --- | --- |", ...list.map((r) => `| ${r.test.id} | ${r.test.prompt} | ${r.test.tools.join(" or ")} | ${r.called} | ${r.ok ? "pass" : `**miss**: ${r.why}`} |`)].join("\n");

const at = new Date().toISOString().slice(0, 16);
const report = `# Eval run, ${at} UTC

Model \`${MODEL}\`, effort medium, ${tools.length} tools from ${SERVER}. This run cost about $${dollars.toFixed(2)}.
${stopped && `\n**The run stopped early:** ${stopped}\n`}
## Part 1: which tool Claude chooses (nothing is run): ${score(rows)}

${table(rows)}
${real.length ? `\n## Part 2: reading questions, really run through the MCP connector: ${score(real)}\n\n${table(real)}\n` : ""}`;
const file = join(EVALS, "results", `${at.replace(/[:T]/g, "-")}.md`);
writeFileSync(file, report);
console.log(`${report}\nSaved in ${file}`);
if (stopped) process.exitCode = 1;

// The gate. A run of only some questions says nothing about a release.
if (!only) {
  const last = JSON.parse(readFileSync(join(EVALS, "release-baseline.json"), "utf8")) as { choice: number; real: number };
  const now = { choice: rows.filter((r) => r.ok).length, real: real.filter((r) => r.ok).length };
  const worse = now.choice < last.choice || now.real < last.real;
  console.log(`${worse ? "STOP: worse than" : "OK: as good as"} the last release (now ${now.choice} and ${now.real}, then ${last.choice} and ${last.real}).`);
  if (worse) process.exitCode = 1;
}
