// Tells MCP clients that the list of note resources has changed.
//
// The handler's notifier is created in index.ts, at the same moment as the handler, and handed
// to this module with setNotesNotifier. The store calls notesListChanged after every successful
// write, so the four notes tools don't need to know about notifications at all.
//
// The notification reaches only clients that hold an open `subscriptions/listen` stream on this
// same Worker isolate: the Agents SDK uses an in-memory event bus, and Cloudflare runs many
// isolates. That is fine for this step, because clients re-list resources anyway and KV itself
// can take up to about 60 seconds to show a change everywhere. A shared bus comes later.
//
// From step 04 notes are per user, but this notification still goes to every open stream. It
// carries no data, only "the list changed": a client that re-lists gets its own notes and nothing
// else, because resources/list reads only the caller's own keys. Per-user streams come later.

type ResourcesNotifier = { resourcesChanged(): void };

let notifier: ResourcesNotifier | undefined;

export function setNotesNotifier(next: ResourcesNotifier): void {
  notifier = next;
}

export function notesListChanged(): void {
  try {
    // Safe to call when no stream is open: it does nothing.
    notifier?.resourcesChanged();
  } catch (error) {
    // A failed notification must never fail the write that has already succeeded.
    console.error("could not send resources list_changed:", error);
  }
}
