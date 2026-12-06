import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/identity";
import { type Note, NoteAccount, NoteId, NoteTitle } from "../notes/schema";
import { storeUnavailable, toolError, toolResult } from "../notes/result";
import { findNote, removeNote } from "../notes/store";

const DeleteNoteInput = z.object({
  id: NoteId,
});

const DeleteNoteOutput = z.object({
  id: NoteId,
  account: NoteAccount,
  title: NoteTitle,
  deleted: z.literal(true).describe("Always true: the note was deleted."),
});

export function registerDeleteNote(server: McpServer, caller: Caller): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one saved account note by its id. This cannot be undone. Use this only when the user asks to delete or remove a specific note. If you don't have the id, use list_notes first to find it.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true, // deleting the same note again changes nothing more
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      // Read first, so we can say what was deleted, or say clearly that nothing was.
      let note: Note | null;
      try {
        note = await findNote(caller, id);
      } catch (error) {
        return storeUnavailable(error, "nothing was deleted");
      }
      if (!note) {
        return toolError(`No note has the id "${id}", so nothing was deleted. Use list_notes to find the right id.`);
      }

      try {
        await removeNote(caller, id);
      } catch (error) {
        // Deleting is idempotent, so retrying the same call is safe.
        return storeUnavailable(error, "the note may not have been deleted. Retrying delete_note with the same id is safe");
      }
      return toolResult(`Deleted note "${note.title}" for ${note.account}, id ${note.id}.`, {
        id: note.id,
        account: note.account,
        title: note.title,
        deleted: true as const,
      });
    },
  );
}
