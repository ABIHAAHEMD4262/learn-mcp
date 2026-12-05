import { z } from "zod";

// One place for every notes schema, so the four tools, the store and the tests agree.
// Each schema gives the TypeScript type, the runtime check and the JSON Schema the model sees.
//
// The `error` messages are written for the model. When a call breaks a rule, the MCP SDK returns
// them as a tool error ("Input validation error: ... title: <message>") instead of throwing,
// so each message says what was wrong and how to fix the call.

export const NOTE_CATEGORIES = ["call", "meeting", "email", "follow_up", "other"] as const;

// Turns zod's "expected string, received undefined" into a plain "missing" message.
function requiredText(fix: string) {
  return z.string({
    error: (issue) =>
      issue.input === undefined ? `Missing. ${fix}` : `Must be text, not ${typeof issue.input}. ${fix}`,
  });
}

export const NoteCategory = z
  .enum(NOTE_CATEGORIES, {
    error: `Not a known category. Use one of: ${NOTE_CATEGORIES.join(", ")}. Use "other" if none fits.`,
  })
  .describe(
    'What kind of contact the note records: "call", "meeting", "email", "follow_up" (something to do later) or "other".',
  );

// A plain text label, not an ID: it names the customer the way the sales rep says it.
export const NoteAccount = requiredText("Give the customer account name, for example \"Karachi Foods\".")
  .trim()
  .min(1, { error: 'Empty. Give the customer account name, for example "Karachi Foods".' })
  .max(100, { error: "Too long. Shorten the account name to 100 characters or fewer." })
  .describe('The customer account the note is about, as a plain name, for example "Karachi Foods".');

export const NoteTitle = requiredText("Give the note a short headline.")
  .trim()
  .min(1, { error: "Empty. Give the note a short headline." })
  .max(120, { error: "Too long. Shorten the title to 120 characters or fewer and put the detail in body." })
  .describe('A short headline for the note, for example "Wants a price list on Friday".');

export const NoteBody = requiredText("Give the full text of the note.")
  .trim()
  .min(1, { error: "Empty. Give the full text of the note." })
  .max(4000, { error: "Too long. Keep the body to 4,000 characters or fewer, or split it into two notes." })
  .describe("The full text of the note, in the sales rep's words.");

export const NoteId = z
  .uuid({
    error: "Not a valid note id. Ids are UUIDs returned by create_note or list_notes. Use list_notes to find the right one.",
  })
  .describe("The note's ID, a UUID returned by create_note or list_notes.");

export const Note = z.object({
  id: NoteId,
  account: NoteAccount,
  category: NoteCategory,
  title: NoteTitle,
  body: NoteBody,
  createdAt: z.iso.datetime().describe("When the note was created, as an ISO 8601 timestamp in UTC."),
});
export type Note = z.infer<typeof Note>;

// What list_notes returns for each note: everything but the body, to keep the list small.
export const NoteSummary = Note.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummary>;
