import { completable, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTE_CATEGORIES } from "../notes/schema";
import { shortDate } from "../notes/result";

// A prompt is a message template the user picks (often from a slash menu); the server only
// writes its content. It has no side effects: it reads and writes nothing, it just builds
// the message. The model then does the work with the notes tools and resources.

const SUMMARY_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// Prompt arguments always travel as strings. The enum keeps them to the five categories,
// and completable lets clients that support it suggest them as the user types.
const SummarizeNotesArgs = z.object({
  tag: completable(
    z
      .enum(NOTE_CATEGORIES, {
        error: `Not a known category. Use one of: ${NOTE_CATEGORIES.join(", ")}, or leave tag out for every category.`,
      })
      .optional()
      .describe(
        `Optional category to filter notes by: ${NOTE_CATEGORIES.join(", ")}. Leave it out to summarize every category.`,
      ),
    (value) => NOTE_CATEGORIES.filter((category) => category.startsWith(value ?? "")),
  ),
});

export function registerSummarizeNotes(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize the past week's notes",
      description: `Summarize the account notes saved in the past ${SUMMARY_DAYS} days, grouped by account, with open follow-ups listed at the end. Optionally limited to one category.`,
      argsSchema: SummarizeNotesArgs,
    },
    ({ tag }) => {
      // The window is worked out when the user runs the prompt, in UTC like the notes' createdAt.
      const to = new Date();
      const from = new Date(to.getTime() - SUMMARY_DAYS * DAY_MS);
      const range = `${shortDate(from.toISOString())} to ${shortDate(to.toISOString())} (UTC)`;
      const scope = tag ? `"${tag}" notes` : "notes of every category";
      const listCall = tag ? `list_notes with category "${tag}" and limit 50` : "list_notes with limit 50";

      const text = [
        `Summarize my ${scope} from the past ${SUMMARY_DAYS} days: ${range}.`,
        "",
        "Steps:",
        `1. Call ${listCall}. Keep only notes whose createdAt is on or after ${from.toISOString()}.`,
        "2. Read each kept note in full, either with get_note or by reading its resource at note://<id>.",
        "3. Write the summary, grouped by account. For each account, give the key points in a few short bullets, newest first.",
        '4. End with a list of open follow-ups (notes in the "follow_up" category, and any promised next steps in other notes).',
        "",
        `Start the summary with the dates it covers: ${range}.`,
        "If list_notes returned 50 notes, say that the summary may be missing older notes from the period.",
        "If no notes match, say so plainly instead of writing a summary.",
        "Use only what the notes say. Don't invent details.",
      ].join("\n");

      return {
        description: `Summary of ${scope}, ${range}`,
        messages: [{ role: "user", content: { type: "text", text } }],
      };
    },
  );
}
