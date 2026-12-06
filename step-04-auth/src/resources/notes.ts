import { type McpServer, ProtocolError, ProtocolErrorCode, ResourceTemplate } from "@modelcontextprotocol/server";
import type { Caller } from "../auth/identity";
import { type Note, NoteId } from "../notes/schema";
import { shortDate } from "../notes/result";
import { findNote, listSummaries } from "../notes/store";

// Each saved note is also a resource at note://{id}. A resource is read, not called:
// the host app, or the user through an attach menu, decides which notes to add to the
// conversation. The model decides when to call tools; here it is the app or the user who chooses.

const NOTE_URI_PREFIX = "note://";

export function noteUri(id: string): string {
  return `${NOTE_URI_PREFIX}${id}`;
}

// The note as Markdown: a heading, one line of facts, then the body in the rep's own words.
function noteAsMarkdown(note: Note): string {
  return [
    `# ${note.title}`,
    "",
    `Account: ${note.account} · Category: ${note.category} · Created: ${note.createdAt}`,
    "",
    note.body,
  ].join("\n");
}

// A clear error the client (and the model, if the client passes it on) can act on.
// The spec says a missing resource is JSON-RPC error -32602 (Invalid Params), never an empty
// contents array, and that `data` carries the URI that was asked for.
function noteNotFound(uri: string, why: string): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `${why} Use resources/list or the list_notes tool to find a note's URI, which looks like note://<id>.`,
    { uri },
  );
}

export function registerNoteResources(server: McpServer, caller: Caller): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: every note, newest first, from one KV list call (the summaries
      // live in each key's metadata, so no note bodies are read here).
      list: async () => {
        const { summaries } = await listSummaries(caller);
        summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return {
          resources: summaries.map((summary) => ({
            uri: noteUri(summary.id),
            name: summary.title,
            title: summary.title,
            description: `${summary.account} · ${summary.category} · ${shortDate(summary.createdAt)}`,
            mimeType: "text/markdown",
          })),
        };
      },
      // Autocomplete for {id}, for clients that offer a picker.
      complete: {
        id: async (value) => {
          const { summaries } = await listSummaries(caller);
          return summaries
            .map((summary) => summary.id)
            .filter((id) => id.startsWith(value))
            .slice(0, 100);
        },
      },
    }),
    {
      title: "Account note",
      description:
        "One saved customer-account note (a call, meeting, email or follow-up) as Markdown: its title, account, category, creation time and full text.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const parsed = NoteId.safeParse(rawId);
      if (!parsed.success) {
        throw noteNotFound(uri.href, `"${uri.href}" is not a valid note URI: the id must be a UUID.`);
      }

      // A KV failure is thrown as-is: the SDK reports it as an internal error (-32603),
      // which tells the client the problem is on the server, not in its request.
      const note = await findNote(caller, parsed.data);
      if (!note) {
        throw noteNotFound(uri.href, `No note exists at "${uri.href}". It may have been deleted.`);
      }

      return {
        contents: [{ uri: noteUri(note.id), mimeType: "text/markdown", text: noteAsMarkdown(note) }],
      };
    },
  );
}
