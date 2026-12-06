import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createUser, tokenFor } from "./helpers";

// These tests call the real /mcp endpoint inside the Workers runtime, with a local KV
// namespace for the NOTES binding and a local D1 for auth (no Cloudflare account needed).
// From step 04 every request carries a valid access token for one signed-up test user.
// Every 2026-07-28 request carries the protocol version and client capabilities in _meta.
// There is no initialize handshake and no session.
const PROTOCOL_VERSION = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

type NoteFields = {
  id: string;
  account: string;
  category: string;
  title: string;
  body?: string;
  createdAt: string;
};

type ToolResult = {
  content?: { type: string; text: string }[];
  // Each tool returns a different shape; the tests check only the fields they use.
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type ToolInfo = {
  name: string;
  title?: string;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

type JsonRpcReply = { id: number; result?: ToolResult & { tools?: ToolInfo[] }; error?: unknown };

// The handler may answer as plain JSON or as one Server-Sent Event; accept both.
async function readJsonRpc(response: Response): Promise<JsonRpcReply> {
  const body = await response.text();
  if (body.startsWith("{")) return JSON.parse(body) as JsonRpcReply;
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No JSON-RPC message in response: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcReply;
}

let nextId = 1;

// One test user for this file, created on first use.
let bearer: string | undefined;
async function authorization(): Promise<string> {
  bearer ??= `Bearer ${await tokenFor(await createUser("Notes tests"))}`;
  return bearer;
}

// Sends one JSON-RPC request to /mcp. `toolName` is set only for tools/call.
async function rpc(method: string, params: Record<string, unknown>, toolName?: string): Promise<JsonRpcReply> {
  const id = nextId++;
  const headers: Record<string, string> = {
    // A real HTTP client always sends Host; an in-process Request doesn't, and the
    // handler's DNS-rebinding check refuses requests without one (HTTP 403).
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
    Authorization: await authorization(),
  };
  if (toolName) headers["Mcp-Name"] = toolName;
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: ENVELOPE } }),
  });
  const response = await exports.default.fetch(request);
  // Show the body if the status is wrong, so a failure explains itself.
  if (response.status !== 200) {
    expect.fail(`HTTP ${response.status}: ${await response.text()}`);
  }
  const reply = await readJsonRpc(response);
  expect(reply.id).toBe(id);
  return reply;
}

function callTool(name: string, args: Record<string, unknown>): Promise<JsonRpcReply> {
  return rpc("tools/call", { name, arguments: args }, name);
}

// Calls a tool that should succeed, checks the result's shape, and returns its structured content.
async function callOk(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = await callTool(name, args);
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply.result)).toBeFalsy();

  // Every success has: a short summary for people, then the same data as JSON text, then structuredContent.
  const structured = reply.result?.structuredContent;
  const [summary, json] = reply.result?.content ?? [];
  expect(structured).toBeDefined();
  expect(summary?.type).toBe("text");
  expect(summary?.text.length).toBeGreaterThan(0);
  expect(summary?.text.startsWith("{")).toBe(false); // a sentence, not a JSON dump
  expect(JSON.parse(json?.text ?? "null")).toEqual(structured);
  return structured ?? {};
}

// Each test uses its own account names, so tests don't see each other's notes.
function uniqueAccount(label: string): string {
  return `${label} ${crypto.randomUUID().slice(0, 8)}`;
}

describe("notes tools on Workers KV", () => {
  it("lists exactly the four notes tools and the admin tool, each with a title, an output schema and the right annotations", async () => {
    const reply = await rpc("tools/list", {});
    const tools = reply.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect([...byName.keys()].sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);

    // [readOnlyHint, destructiveHint] for each tool.
    const expected: Record<string, [boolean, boolean]> = {
      list_notes: [true, false],
      get_note: [true, false],
      create_note: [false, false],
      delete_note: [false, true],
      list_company_members: [true, false],
    };
    for (const [name, [readOnly, destructive]] of Object.entries(expected)) {
      const tool = byName.get(name);
      expect(tool?.title, name).toBeTruthy();
      expect(tool?.outputSchema, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(readOnly);
      expect(tool?.annotations?.destructiveHint, name).toBe(destructive);
      expect(tool?.annotations?.openWorldHint, name).toBe(false); // only talks to our own KV
    }
  });

  it("creates a note and reads it back with get_note", async () => {
    const account = uniqueAccount("Karachi Foods");
    const created = (await callOk("create_note", {
      account,
      category: "call",
      title: "Wants a price list on Friday",
      body: "Called Ali. He wants the new price list by Friday.",
    })) as NoteFields;

    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    const fetched = (await callOk("get_note", { id: created.id })) as NoteFields;
    expect(fetched).toEqual(created);
  });

  it("handles 20 concurrent creates, each stored under its own id", async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => uniqueAccount(`Account ${i + 1}`));

    // Fire all requests at once, so they overlap inside the same Worker isolate.
    const created = (await Promise.all(
      accounts.map((account) =>
        callOk("create_note", { account, title: `Note for ${account}`, body: "Concurrent test note." }),
      ),
    )) as NoteFields[];

    expect(new Set(created.map((note) => note.id)).size).toBe(20);
    for (const [i, note] of created.entries()) {
      expect(note.account).toBe(accounts[i]);
      expect(note.category).toBe("other"); // the default
      const fetched = (await callOk("get_note", { id: note.id })) as NoteFields;
      expect(fetched.account).toBe(accounts[i]);
    }
  });

  it("filters list_notes by account and category, and caps the count", async () => {
    const account = uniqueAccount("Lahore Traders");
    for (const category of ["call", "call", "call", "email"]) {
      await callOk("create_note", { account, category, title: `A ${category}`, body: "Filter test." });
    }

    // The account filter ignores upper and lower case.
    const calls = await callOk("list_notes", { account: account.toUpperCase(), category: "call", limit: 2 });
    expect(calls.totalMatching).toBe(3);
    expect(calls.returned).toBe(2);
    const notes = calls.notes as NoteFields[];
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      expect(note.account).toBe(account);
      expect(note.category).toBe("call");
      expect(note.body).toBeUndefined(); // the list leaves bodies out
    }

    const emails = await callOk("list_notes", { account, category: "email" });
    expect(emails.totalMatching).toBe(1);
  });

  it("deletes a note, after which get_note and delete_note return a recoverable error", async () => {
    const created = (await callOk("create_note", {
      account: uniqueAccount("Multan Retail"),
      category: "follow_up",
      title: "Send samples",
      body: "Send the new samples next week.",
    })) as NoteFields;

    const deleted = await callOk("delete_note", { id: created.id });
    expect(deleted).toMatchObject({ id: created.id, deleted: true });

    for (const tool of ["get_note", "delete_note"]) {
      const reply = await callTool(tool, { id: created.id });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.content?.[0]?.text).toContain("list_notes");
    }
  });

  it("answers invalid input with a recoverable tool error that says how to fix the call, and saves nothing", async () => {
    const account = uniqueAccount("Peshawar Supplies");
    // [tool, arguments, text the error must contain so the model knows what to change]
    const badInputs: [string, Record<string, unknown>, string][] = [
      ["create_note", { account, title: "x".repeat(121), body: "Body." }, "title: Too long. Shorten the title to 120"],
      ["create_note", { account, title: "Title", body: "x".repeat(4001) }, "body: Too long"],
      ["create_note", { account: "   ", title: "Title", body: "Body." }, "account: Empty"],
      ["create_note", { account, title: "Title" }, "body: Missing"],
      ["create_note", { account, category: "lunch", title: "Title", body: "Body." }, "call, meeting, email, follow_up, other"],
      ["get_note", { id: "not-a-uuid" }, "Use list_notes to find the right one"],
      ["delete_note", { id: "42" }, "Use list_notes to find the right one"],
      ["list_notes", { limit: 51 }, "limit: Too large. Use at most 50"],
      ["list_notes", { limit: 2.5 }, "limit: Must be a whole number"],
    ];

    for (const [tool, args, fix] of badInputs) {
      const reply = await callTool(tool, args);
      const label = `${tool} ${JSON.stringify(args).slice(0, 80)}`;
      // A tool error (isError: true) the model can read and act on, not a protocol error.
      expect(reply.error, label).toBeUndefined();
      expect(reply.result?.isError, label).toBe(true);
      expect(reply.result?.content?.[0]?.text, label).toContain(fix);
    }

    // None of the rejected create_note calls saved anything.
    const listed = await callOk("list_notes", { account });
    expect(listed.totalMatching).toBe(0);
  });
});

// ---- Resources and prompts (step 03) ----

type ResourceInfo = { uri: string; name: string; title?: string; description?: string; mimeType?: string };
type TemplateInfo = { uriTemplate: string; name: string; mimeType?: string };
type ResourceContents = { uri: string; mimeType?: string; text?: string };
type PromptInfo = { name: string; title?: string; arguments?: { name: string; description?: string; required?: boolean }[] };
type PromptMessage = { role: string; content: { type: string; text?: string } };
type RpcError = { code: number; message: string; data?: { uri?: string } };

// Returns the result of a request that should succeed, typed by the caller.
async function rpcOk<T>(method: string, params: Record<string, unknown>, name?: string): Promise<T> {
  const reply = await rpc(method, params, name);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result as unknown as T;
}

async function createTestNote(fields: { account: string; category: string; title: string; body: string }) {
  return (await callOk("create_note", fields)) as NoteFields;
}

function readResource(uri: string): Promise<JsonRpcReply> {
  return rpc("resources/read", { uri }, uri);
}

describe("notes as resources", () => {
  it("offers the note://{id} resource template", async () => {
    const { resourceTemplates } = await rpcOk<{ resourceTemplates: TemplateInfo[] }>("resources/templates/list", {});
    const template = resourceTemplates.find((t) => t.uriTemplate === "note://{id}");
    expect(template, JSON.stringify(resourceTemplates)).toBeDefined();
    expect(template?.mimeType).toBe("text/markdown");
  });

  it("lists a new note as a resource and returns its text from resources/read", async () => {
    const account = uniqueAccount("Quetta Wholesale");
    const note = await createTestNote({
      account,
      category: "meeting",
      title: "Quarterly review",
      body: "Met Sara. They want a 5% discount on bulk orders.",
    });

    const { resources } = await rpcOk<{ resources: ResourceInfo[] }>("resources/list", {});
    const listed = resources.find((r) => r.uri === `note://${note.id}`);
    expect(listed).toMatchObject({ name: "Quarterly review", mimeType: "text/markdown" });
    expect(listed?.description).toContain(account);
    expect(listed?.description).toContain("meeting");

    const { contents } = await rpcOk<{ contents: ResourceContents[] }>(
      "resources/read",
      { uri: `note://${note.id}` },
      `note://${note.id}`,
    );
    expect(contents).toHaveLength(1);
    expect(contents[0]?.uri).toBe(`note://${note.id}`);
    expect(contents[0]?.mimeType).toBe("text/markdown");
    expect(contents[0]?.text).toContain("# Quarterly review");
    expect(contents[0]?.text).toContain(account);
    expect(contents[0]?.text).toContain("They want a 5% discount on bulk orders.");
  });

  it("drops a deleted note from resources/list", async () => {
    const note = await createTestNote({
      account: uniqueAccount("Sialkot Sports"),
      category: "email",
      title: "Sent the catalogue",
      body: "Emailed the new catalogue.",
    });
    await callOk("delete_note", { id: note.id });

    const { resources } = await rpcOk<{ resources: ResourceInfo[] }>("resources/list", {});
    expect(resources.some((r) => r.uri === `note://${note.id}`)).toBe(false);
  });

  it("answers an unknown or malformed note URI with a clear -32602 error, not empty contents", async () => {
    const missing = `note://${crypto.randomUUID()}`;
    for (const [uri, says] of [
      [missing, "No note exists"],
      ["note://not-a-uuid", "not a valid note URI"],
    ] as const) {
      const reply = await readResource(uri);
      expect(reply.result, uri).toBeUndefined();
      const error = reply.error as RpcError;
      expect(error?.code, uri).toBe(-32602);
      expect(error?.message, uri).toContain(says);
      expect(error?.message, uri).toContain("list_notes"); // says how to recover
      expect(error?.data?.uri, uri).toBe(uri);
    }
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument described as a category filter", async () => {
    const { prompts } = await rpcOk<{ prompts: PromptInfo[] }>("prompts/list", {});
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.title).toBeTruthy();
    expect(prompt?.arguments).toHaveLength(1);
    const tag = prompt?.arguments?.[0];
    expect(tag?.name).toBe("tag");
    expect(tag?.required).toBeFalsy();
    expect(tag?.description).toContain("Optional category to filter notes by");
  });

  it("builds a message for the past 7 days that names its dates and points at the tools and resources", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const { messages } = await rpcOk<{ messages: PromptMessage[] }>(
      "prompts/get",
      { name: "summarize_notes", arguments: {} },
      "summarize_notes",
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    const text = messages[0]?.content.text ?? "";
    expect(text).toContain(`${weekAgo} to ${today}`);
    expect(text).toContain("every category");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://");
    expect(text).not.toContain('category "');
  });

  it("filters by category when tag is given", async () => {
    const { messages } = await rpcOk<{ messages: PromptMessage[] }>(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "follow_up" } },
      "summarize_notes",
    );
    const text = messages[0]?.content.text ?? "";
    expect(text).toContain('"follow_up" notes');
    expect(text).toContain('list_notes with category "follow_up"');
  });

  it("rejects an unknown tag with a -32602 error that lists the categories", async () => {
    const reply = await rpc(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "lunch" } },
      "summarize_notes",
    );
    const error = reply.error as RpcError;
    expect(error?.code).toBe(-32602);
    expect(error?.message).toContain("call, meeting, email, follow_up, other");
  });
});
