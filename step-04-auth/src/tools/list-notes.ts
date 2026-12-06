import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/identity";
import { NoteAccount, NoteCategory, NoteSummary } from "../notes/schema";
import { shortDate, storeUnavailable, toolResult } from "../notes/result";
import { listSummaries } from "../notes/store";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const ListNotesInput = z.object({
  account: NoteAccount.optional().describe(
    'Only return notes for this customer account. Matches the whole name, ignoring upper and lower case, for example "karachi foods". Leave it out to include every account.',
  ),
  category: NoteCategory.optional().describe(
    'Only return notes of this kind: "call", "meeting", "email", "follow_up" or "other". Leave it out to include every kind.',
  ),
  limit: z
    .number({ error: `Must be a whole number from 1 to ${MAX_LIMIT}, or left out for ${DEFAULT_LIMIT}.` })
    .int({ error: `Must be a whole number from 1 to ${MAX_LIMIT}.` })
    .min(1, { error: "Too small. Use at least 1." })
    .max(MAX_LIMIT, {
      error: `Too large. Use at most ${MAX_LIMIT}, and narrow the list with account or category instead.`,
    })
    .default(DEFAULT_LIMIT)
    .describe(`The most notes to return, newest first. Defaults to ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummary).describe("The matching notes, newest first, without their bodies."),
  returned: z.number().int().describe("How many notes are in this list."),
  totalMatching: z.number().int().describe("How many notes matched the filters before the limit was applied."),
});

export function registerListNotes(server: McpServer, caller: Caller): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved account notes, newest first, optionally filtered by customer account and by category. Returns each note's id, account, category, title and creation time, but not its body. Use this to find notes or to look up a note's id. To read one note in full, use get_note with its id.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ account, category, limit }) => {
      let listing: Awaited<ReturnType<typeof listSummaries>>;
      try {
        listing = await listSummaries(caller);
      } catch (error) {
        return storeUnavailable(error, "the notes could not be listed");
      }
      const { summaries, complete } = listing;

      const wantedAccount = account?.toLowerCase();
      const matching = summaries
        .filter((note) => wantedAccount === undefined || note.account.toLowerCase() === wantedAccount)
        .filter((note) => category === undefined || note.category === category)
        // ISO timestamps sort correctly as strings.
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const notes = matching.slice(0, limit);

      // A short summary for people: one line per note, with a hint when the list was cut.
      let summary =
        notes.length === 0
          ? "No notes match these filters."
          : `Showing ${notes.length} of ${matching.length} matching notes, newest first:\n` +
            notes
              .map((n) => `- "${n.title}" (${n.account}, ${n.category}, ${shortDate(n.createdAt)}), id ${n.id}`)
              .join("\n");
      if (matching.length > notes.length) {
        summary += "\nNarrow the list with account or category, or raise limit.";
      }
      if (!complete) {
        summary += "\nOnly the first 1,000 stored notes were searched.";
      }

      return toolResult(summary, { notes, returned: notes.length, totalMatching: matching.length });
    },
  );
}
