import { exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type TestUser, MCP_URL, createUser, tokenFor } from "./helpers";

// Step 17, prompt 3: the server, used through the official MCP client instead of messages we wrote
// ourselves (test/helpers.ts). The client does what a real app does: it agrees on a protocol version,
// checks each answer against the tool's output schema, and shows the form of a confirmation.
//
// Every test runs twice: with today's protocol, and with the older one that starts with "initialize".
// Two people of two companies. Only the draft tools are used, so no Neon is needed.

const ERAS = [
  { era: "2026-07-28", mode: { pin: "2026-07-28" } },
  { era: "the older protocol", mode: "legacy" },
] as const;
type Mode = (typeof ERAS)[number]["mode"];

let alice: TestUser;
let bob: TestUser;
const open: Client[] = [];

beforeAll(async () => {
  alice = await createUser("Alice Client");
  bob = await createUser("Bob Client");
});
afterEach(async () => {
  for (const client of open.splice(0)) await client.close();
});

// `typed`: what the person types into a confirmation form. Left out: an app that can't show forms.
async function connect(user: TestUser, mode: Mode, typed?: string) {
  const token = await tokenFor(user);
  const client = new Client(
    { name: "vitest-official-client", version: "1.0.0" },
    { versionNegotiation: { mode }, capabilities: typed === undefined ? {} : { elicitation: { form: {} } } },
  );
  const questions: string[] = [];
  if (typed !== undefined) {
    client.setRequestHandler("elicitation/create", async (request) => {
      questions.push(request.params.message);
      return { action: "accept", content: { typed } };
    });
  }
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      // Straight to the Worker under test, with no network.
      fetch: (input, init) => {
        const request = new Request(input, init);
        request.headers.set("Host", "localhost");
        return exports.default.fetch(request);
      },
    }),
  );
  open.push(client);
  return { client, questions };
}

describe.each(ERAS)("the official client, $era", ({ mode }) => {
  it("connects and agrees on the version", async () => {
    const { client } = await connect(alice, mode);
    expect(client.getServerVersion()?.name).toBe("learn-mcp-step-17");
    if (mode === "legacy") expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/);
    else expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
  });

  it("lists the tools, and every widget a tool points to can be opened", async () => {
    const { client } = await connect(alice, mode);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(27);
    const uris = new Set(tools.flatMap((t) => (t._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri ?? []));
    expect(uris.size).toBe(4);
    for (const uri of uris) {
      const { contents } = await client.readResource({ uri });
      expect(contents[0]?.mimeType, uri).toBe("text/html;profile=mcp-app");
    }
  });

  it("one person's draft never reaches the other", async () => {
    const [a, b] = [await connect(alice, mode), await connect(bob, mode)];
    await a.client.listTools(); // so the client checks each answer against its output schema
    const added = await a.client.callTool({ name: "add_to_draft", arguments: { customer: "Alice Secret Customer" } });
    expect(added.isError, JSON.stringify(added)).toBeFalsy();
    expect(JSON.stringify(await a.client.callTool({ name: "view_draft", arguments: {} }))).toContain("Alice Secret Customer");
    expect(JSON.stringify(await b.client.callTool({ name: "view_draft", arguments: {} }))).not.toContain("Alice Secret Customer");
  });
});

describe("a confirmation, answered through the official client", () => {
  const MODERN = ERAS[0].mode;

  it("today's protocol shows the form, and only the right word clears the draft", async () => {
    const wrong = await connect(alice, MODERN, "nope");
    await wrong.client.callTool({ name: "add_to_draft", arguments: { customer: "Form Customer" } });
    const refused = await wrong.client.callTool({ name: "clear_draft", arguments: {} });
    expect(wrong.questions).toHaveLength(1);
    expect(wrong.questions[0]).toContain("Form Customer");
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(await wrong.client.callTool({ name: "view_draft", arguments: {} }))).toContain("Form Customer");

    const right = await connect(alice, MODERN, "CLEAR");
    expect((await right.client.callTool({ name: "clear_draft", arguments: {} })).structuredContent).toEqual({ cleared: true });
    expect(right.questions).toHaveLength(1);
  });

  it("the older protocol gets the question as text, and nothing happens before the second call", async () => {
    const { client, questions } = await connect(alice, "legacy", "CLEAR");
    await client.callTool({ name: "add_to_draft", arguments: { customer: "Text Customer" } });
    const asked = await client.callTool({ name: "clear_draft", arguments: {} });
    const { needsConfirmation, confirmationToken } = asked.structuredContent as { needsConfirmation?: boolean; confirmationToken?: string };
    expect(needsConfirmation).toBe(true);
    expect(questions).toEqual([]);
    expect(JSON.stringify(await client.callTool({ name: "view_draft", arguments: {} }))).toContain("Text Customer");
    expect((await client.callTool({ name: "clear_draft", arguments: { confirmationToken } })).structuredContent).toEqual({ cleared: true });
  });
});
