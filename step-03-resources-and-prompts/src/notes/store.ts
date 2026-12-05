import { env } from "cloudflare:workers";
import { notesListChanged } from "./changes";
import { Note, NoteSummary } from "./schema";

// The only file that talks to Workers KV. The tools call these functions and never touch env.NOTES.
//
// Why KV and not a Map in memory: Cloudflare runs many copies of this Worker and may start or
// drop one at any time, so memory is not shared between requests (book lesson 17.4).
// KV is shared by every copy. It is eventually consistent: a change can take up to about
// 60 seconds to reach other locations, which is fine for notes.
//
// We read the binding from `cloudflare:workers` because createMcpHandler's server factory
// receives no env argument.

const PREFIX = "note:";

// One KV list call returns at most 1,000 keys. That is plenty for a notes demo;
// real queries over business data move to Postgres in step 5.
const MAX_KEYS_SCANNED = 1000;

function keyFor(id: string): string {
  return `${PREFIX}${id}`;
}

export async function saveNote(note: Note): Promise<void> {
  // The summary goes in the key's metadata (max 1,024 bytes; the field limits keep it under),
  // so list_notes can read every summary with one list call instead of one get per note.
  const summary: NoteSummary = {
    id: note.id,
    account: note.account,
    category: note.category,
    title: note.title,
    createdAt: note.createdAt,
  };
  await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata: summary });
  notesListChanged();
}

export async function findNote(id: string): Promise<Note | null> {
  const stored = await env.NOTES.get(keyFor(id), "json");
  if (stored === null) return null;
  // Check what came back instead of trusting it: a malformed value counts as missing.
  const parsed = Note.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

export async function removeNote(id: string): Promise<void> {
  await env.NOTES.delete(keyFor(id));
  notesListChanged();
}

export type NoteListing = {
  summaries: NoteSummary[];
  // False when there were more notes than one KV list call returns.
  complete: boolean;
};

export async function listSummaries(): Promise<NoteListing> {
  const page = await env.NOTES.list({ prefix: PREFIX, limit: MAX_KEYS_SCANNED });
  const summaries: NoteSummary[] = [];
  for (const key of page.keys) {
    const parsed = NoteSummary.safeParse(key.metadata);
    if (parsed.success) summaries.push(parsed.data);
  }
  return { summaries, complete: page.list_complete };
}
