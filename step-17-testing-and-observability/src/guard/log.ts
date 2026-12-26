import type { TenantEnvelope } from "../tenant";

// Step 16, prompt 6: what may be written to the logs.

// One error in a few words. Never log an error object itself: it can carry a whole request, with its
// headers and values. Even a message can hold a connection string, a token or an email, so those go.
export function safeError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return `${error.name}: ${error.message}`
    .replace(/postgres(ql)?:\/\/\S+/gi, "[connection string removed]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[token removed]")
    .replace(/\bBearer\s+\S+/gi, "[token removed]")
    .replace(/[^\s@"'(<]+@[^\s@"')>]+\.[a-z]{2,}/gi, "[email removed]")
    .slice(0, 300);
}

// ok: it did its work. asked: it did nothing yet and asked for a confirmation. forbidden: the person's
// role doesn't allow it. no_scope: the app may not do it. too_many: a limit was reached.
// failed: anything else that stopped it, such as a name that doesn't exist.
export type AuditResult = "ok" | "asked" | "forbidden" | "no_scope" | "too_many" | "failed";

// The audit log: one line for every tool call, whether it worked or was refused, and for work the server
// does by itself. It goes to Workers Logs, where nobody can change it through this server.
//
// It says who, what, when and how it ended. It never holds the arguments or the answer, because those
// hold names, emails and business data. A user is an ID, not a name or email.
export function audit(who: Pick<TenantEnvelope, "orgId" | "userId" | "requestId">, action: string, result: AuditResult, app?: string): void {
  console.log(
    JSON.stringify({ audit: true, at: new Date().toISOString(), orgId: who.orgId, userId: who.userId, action, result, requestId: who.requestId, ...(app && { app }) }),
  );
}
