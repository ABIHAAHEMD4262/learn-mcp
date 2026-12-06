import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/identity";
import { Note, NoteAccount, NoteBody, NoteCategory, NoteTitle } from "../notes/schema";
import { storeUnavailable, toolResult } from "../notes/result";
import { saveNote } from "../notes/store";

const CreateNoteInput = z.object({
  account: NoteAccount,
  category: NoteCategory.default("other"),
  title: NoteTitle,
  body: NoteBody,
});

export function registerCreateNote(server: McpServer, caller: Caller): void {
  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Save a new note about a customer account, such as a call, meeting, email or follow-up. Use this when the user wants to record or remember something about a customer. Each call creates a new note and returns it with its id; it never changes an existing note.",
      inputSchema: CreateNoteInput,
      outputSchema: Note,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false, // calling it twice saves two notes
        openWorldHint: false,
      },
    },
    async ({ account, category, title, body }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        account,
        category,
        title,
        body,
        createdAt: new Date().toISOString(),
      };
      try {
        await saveNote(caller, note);
      } catch (error) {
        // A failed write may still have landed, so checking first avoids saving the note twice.
        return storeUnavailable(
          error,
          "the note may not have been saved. Call list_notes for this account to check before trying again",
        );
      }

      return toolResult(`Saved note "${note.title}" for ${note.account} (${note.category}), id ${note.id}.`, note);
    },
  );
}
