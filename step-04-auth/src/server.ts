import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { callerFromAuthInfo } from "./auth/identity";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

// The factory: called once per request, so each request gets its own server
// and nothing from one request can leak into another. The notes live in Workers KV, not here.
//
// The same notes are reachable three ways, one per MCP primitive:
// - tools (the model decides when to call them),
// - resources at note://{id} (the app or the user decides what to attach),
// - the summarize_notes prompt (the user picks it, usually from a slash menu).
//
// The verified caller (user, company, current role) arrives in the request context, put there by
// src/index.ts after the token and the D1 membership check. It never comes from tool arguments.
// Each tool and resource gets it at registration, so every KV key it builds is the caller's own.
export function createServer(context: McpRequestContext): McpServer {
  const caller = callerFromAuthInfo(context.authInfo);
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
  registerListNotes(server, caller);
  registerGetNote(server, caller);
  registerCreateNote(server, caller);
  registerDeleteNote(server, caller);
  registerListCompanyMembers(server, caller);
  registerNoteResources(server, caller);
  registerSummarizeNotes(server);
  return server;
}
