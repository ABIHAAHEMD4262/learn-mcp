import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory: called once per request, so each request gets its own server
// and nothing from one request can leak into another. The notes live in Workers KV, not here.
//
// The same notes are reachable three ways, one per MCP primitive:
// - tools (the model decides when to call them),
// - resources at note://{id} (the app or the user decides what to attach),
// - the summarize_notes prompt (the user picks it, usually from a slash menu).
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);
  registerNoteResources(server);
  registerSummarizeNotes(server);
  return server;
}
