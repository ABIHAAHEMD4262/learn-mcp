// ⚠️ A DELIBERATELY BADLY DESIGNED TOOL, kept only for comparison with src/tools/create-note.ts.
// It is NOT registered in src/server.ts, so the deployed server never offers it.
// See tool-design-comparison.md in the step folder for what is wrong with it and why it matters.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Note } from "../notes/schema";
import { saveNote } from "../notes/store";

export function registerBadCreateNote(server: McpServer): void {
  server.registerTool(
    // Vague name: "save" what? A note, a file, a setting? Nothing ties it to notes or accounts.
    "save",
    {
      // No title, no description, no annotations and no output schema.
      // Loose schema: cryptic names, no descriptions, no length limits, no enum, almost nothing required.
      inputSchema: z.object({
        text: z.string(),
        type: z.string().optional(),
        who: z.string().optional(),
      }),
    },
    async ({ text, type, who }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        account: who ?? "", // an empty account slips through
        // Any string is accepted, so "lunch" or "CALL" gets stored as a category.
        // The cast hides it from TypeScript; list_notes later drops such notes silently.
        category: (type ?? "other") as Note["category"],
        title: text.slice(0, 40),
        body: text, // could be megabytes: nothing caps it
        createdAt: new Date().toISOString(),
      };
      await saveNote(note); // a KV failure throws, and the model gets the raw error
      // No id, no summary, no structured content: the model can't refer to what it just made.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
