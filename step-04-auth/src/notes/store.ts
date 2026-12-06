import { env } from "cloudflare:workers";
import type { Caller } from "../auth/identity";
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
//
// Every note belongs to one user in one company. Every key starts with both:
//   org:<orgId>:user:<userId>:note:<noteId>
// and every function takes the verified caller (from the token, never from tool input). So a
// read, a delete or a list can only ever reach keys under the caller's own prefix: another
// user's note id simply isn't found, and a list never sees another user's keys.
// Notes saved by steps 02 and 03 (keys starting "note:") are in the same namespace but are
// never matched by these prefixes, so they stay visible only to those steps.

// One KV list call returns at most 1,000 keys. That is plenty for a notes demo;
// real queries over business data move to Postgres in step 5.
const MAX_KEYS_SCANNED = 1000;

// The tenant helper: the one place a KV key prefix is built, from the verified company and user.
export function ownerPrefix(owner: Pick<Caller, "orgId" | "userId">): string {
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

function keyFor(owner: Caller, id: string): string {
  return `${ownerPrefix(owner)}${id}`;
}

export async function saveNote(owner: Caller, note: Note): Promise<void> {
  // The summary goes in the key's metadata (max 1,024 bytes; the field limits keep it under),
  // so list_notes can read every summary with one list call instead of one get per note.
  const summary: NoteSummary = {
    id: note.id,
    account: note.account,
    category: note.category,
    title: note.title,
    createdAt: note.createdAt,
  };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  notesListChanged();
}

export async function findNote(owner: Caller, id: string): Promise<Note | null> {
  const stored = await env.NOTES.get(keyFor(owner, id), "json");
  if (stored === null) return null;
  // Check what came back instead of trusting it: a malformed value counts as missing.
  const parsed = Note.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

export async function removeNote(owner: Caller, id: string): Promise<void> {
  await env.NOTES.delete(keyFor(owner, id));
  notesListChanged();
}

export type NoteListing = {
  summaries: NoteSummary[];
  // False when there were more notes than one KV list call returns.
  complete: boolean;
};

export async function listSummaries(owner: Caller): Promise<NoteListing> {
  const page = await env.NOTES.list({ prefix: ownerPrefix(owner), limit: MAX_KEYS_SCANNED });
  const summaries: NoteSummary[] = [];
  for (const key of page.keys) {
    const parsed = NoteSummary.safeParse(key.metadata);
    if (parsed.success) summaries.push(parsed.data);
  }
  return { summaries, complete: page.list_complete };
}
