import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request carries the protocol version and client capabilities in _meta.
// There is no initialize handshake and no session.
const PROTOCOL_VERSION = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

type GreetResult = {
  id: number;
  result?: { structuredContent?: { name: string; greeting: string }; isError?: boolean };
  error?: unknown;
};

// The handler may answer as plain JSON or as one Server-Sent Event; accept both.
async function readJsonRpc(response: Response): Promise<GreetResult> {
  const body = await response.text();
  if (body.startsWith("{")) return JSON.parse(body) as GreetResult;
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No JSON-RPC message in response: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length)) as GreetResult;
}

function greetRequest(id: number, name: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real HTTP client always sends Host; an in-process Request doesn't, and the
      // handler's DNS-rebinding check refuses requests without one (HTTP 403).
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name }, _meta: ENVELOPE },
    }),
  });
}

describe("stateless /mcp server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Ana-${i + 1}`);

    // Fire all requests at once, so they overlap inside the same Worker isolate.
    const responses = await Promise.all(
      names.map((name, i) => exports.default.fetch(greetRequest(i + 1, name))),
    );

    for (const [i, response] of responses.entries()) {
      // Show the body if the status is wrong, so a failure explains itself.
      if (response.status !== 200) {
        expect.fail(`HTTP ${response.status}: ${await response.text()}`);
      }
      const message = await readJsonRpc(response);
      const name = names[i];

      // The reply must match its own request: same id, same name, nobody else's.
      expect(message.id).toBe(i + 1);
      expect(message.error).toBeUndefined();
      expect(message.result?.isError).toBeFalsy();
      expect(message.result?.structuredContent?.name).toBe(name);
      expect(message.result?.structuredContent?.greeting).toBe(
        `Hello, ${name}! Welcome to Stockroom's MCP server.`,
      );
    }
  });
});
