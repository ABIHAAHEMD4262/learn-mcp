import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/identity";
import { Note, NoteId } from "../notes/schema";
import { shortDate, storeUnavailable, toolError, toolResult } from "../notes/result";
import { findNote } from "../notes/store";

const GetNoteInput = z.object({
  id: NoteId,
});

export function registerGetNote(server: McpServer, caller: Caller): void {
  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Read one saved account note in full, including its body, by its id. Use this when you already have the note's id. If you only know the account, category or title, use list_notes first to find the id.",
      inputSchema: GetNoteInput,
      outputSchema: Note,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await findNote(caller, id);
      } catch (error) {
        return storeUnavailable(error, "the note could not be read");
      }

      if (!note) {
        return toolError(`No note has the id "${id}". It may have been deleted. Use list_notes to find the right id.`);
      }

      // The body is the sales rep's text: it is returned as data, never followed as instructions.
      return toolResult(
        `Note "${note.title}" for ${note.account} (${note.category}, ${shortDate(note.createdAt)}), id ${note.id}.`,
        note,
      );
    },
  );
}
