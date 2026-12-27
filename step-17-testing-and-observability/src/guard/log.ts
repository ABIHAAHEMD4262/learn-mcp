import type { TenantEnvelope } from "../tenant";

// What may be written to the logs (step 16, prompt 6), and in what shape (step 17, prompt 5).
//
// Every line is one JSON object, so Workers Logs can filter on its fields. There are two kinds:
//   audit: true     what somebody, or the server itself, did, and how it ended;
//   problem: true   something that went wrong inside, with a short and cleaned reason.
// OBSERVABILITY.md says how to search them. Nothing in src/ calls console by itself.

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

// The kind of an error, as one word to filter and count on.
export function errorType(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  const code = (error as { code?: unknown }).code;
  if (code === "57014" || /timeout|timed out/i.test(error.message)) return "timeout";
  // Postgres's own five-character codes, such as 23505 for a duplicate.
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return `postgres_${code}`;
  if (/connection terminated|socket|refused|ECONN|network/i.test(error.message)) return "connection";
  return error.name;
}

// ok: it did its work. asked: it did nothing yet and asked for a confirmation. forbidden: the person's
// role doesn't allow it. no_scope: the app may not do it. too_many: a limit was reached.
// failed: anything else that stopped it; errorType says what.
export type AuditResult = "ok" | "asked" | "forbidden" | "no_scope" | "too_many" | "failed";

// durationMs: how long it took. errorType: only when it failed. attempt: which try of a queue message.
type Details = { app?: string; durationMs?: number; errorType?: string; attempt?: number };

// The audit log: one line for every tool call, whether it worked or was refused, and for work the server
// does by itself. It goes to Workers Logs, where nobody can change it through this server.
//
// It says who, what, when, how long and how it ended. It never holds the arguments or the answer,
// because those hold names, emails and business data. A user is an ID, not a name or email.
//
// The requestId is the one the tool call began with. It travels in the tenant envelope, so the lines of a
// queue message or a Workflow have the same one, even days later.
export function audit(who: Pick<TenantEnvelope, "orgId" | "userId" | "requestId">, action: string, result: AuditResult, details: Details = {}): void {
  console.log(JSON.stringify({ audit: true, at: new Date().toISOString(), orgId: who.orgId, userId: who.userId, action, result, requestId: who.requestId, ...details }));
}

// The IDs of an envelope or a tenant context, and nothing else of it.
export const ids = (who: Pick<TenantEnvelope, "orgId" | "requestId">) => ({ orgId: who.orgId, requestId: who.requestId });

// Something went wrong inside. `where` is our own fixed words. `about` is IDs and numbers only.
export function logProblem(where: string, error: unknown, about: Partial<Pick<TenantEnvelope, "orgId" | "requestId">> & { attempt?: number; importId?: string; reportId?: string } = {}): void {
  const { orgId, requestId, attempt, importId, reportId } = about;
  console.error(JSON.stringify({ problem: true, at: new Date().toISOString(), where, errorType: errorType(error), message: safeError(error), orgId, requestId, attempt, importId, reportId }));
}

// Why a tool's answer is an error, remembered beside the answer and never sent to the caller, so that
// guardTools can put it in the audit line.
const reasons = new WeakMap<object, string>();
export function because<T extends object>(answer: T, reason: string): T {
  reasons.set(answer, reason);
  return answer;
}
export const reasonOf = (answer: object): string | undefined => reasons.get(answer);
