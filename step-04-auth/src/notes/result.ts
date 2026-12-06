// Builds a successful tool result in one consistent shape for all four notes tools:
//  1. a short summary written for people, which the model can repeat to the user;
//  2. the same data as serialized JSON, because the MCP spec says a tool that returns
//     structured content SHOULD also return it as JSON text, for clients that ignore structuredContent;
//  3. structuredContent, the typed data checked against the tool's outputSchema.
export function toolResult<T extends Record<string, unknown>>(summary: string, data: T) {
  return {
    content: [
      { type: "text" as const, text: summary },
      { type: "text" as const, text: JSON.stringify(data, null, 2) },
    ],
    structuredContent: data,
  };
}

// A clear, recoverable error: says what went wrong and what the model can do next.
export function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

// For when Workers KV itself fails (a network or service problem, not the caller's fault).
// The full error goes to Workers Logs; the model gets a short message that says what
// happened to its request and what to do, without internal details.
export function storeUnavailable(error: unknown, whatHappened: string) {
  console.error("notes store error:", error);
  return toolError(
    `The notes store could not be reached, so ${whatHappened}. This is usually temporary: wait a moment and try again.`,
  );
}

// "2026-12-03T14:05:23.000Z" -> "2026-12-03", short enough for a one-line summary.
export function shortDate(iso: string): string {
  return iso.slice(0, 10);
}
