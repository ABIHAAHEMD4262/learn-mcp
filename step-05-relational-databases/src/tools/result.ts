// Builds a successful tool result in one consistent shape for every tool:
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

// For when Neon itself fails (a network or service problem, not the caller's fault).
// Workers Logs get only the error's name and message, never the whole error object, which could
// carry request details. The model gets a short message that says what happened to its request
// and what to do, without internal details such as table names or SQL.
export function databaseUnavailable(error: unknown, whatHappened: string) {
  const reason = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  console.error(`database error: ${reason.replace(/postgres(ql)?:\/\/\S+/gi, "[connection string removed]")}`);
  return toolError(
    `The sales database could not be reached, so ${whatHappened}. This is usually temporary: wait a moment and try again.`,
  );
}
