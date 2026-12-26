import { env } from "cloudflare:workers";
import {
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { getUserState } from "../state";
import { supportsForms } from "../tasks/capabilities";
import type { TenantContext } from "../tenant";
import { stateUnavailable, toolError, toolResult } from "../tools/result";

// Step 16, prompt 4: a real "yes" from the person before a tool does something that can't be undone.
//
// Every call is a separate request and the Worker remembers nothing in between. So the first call does
// nothing but ask, and hands out a sealed note (requestState). The second call brings back the note and
// the person's answer. The note is sealed with an HMAC key only this Worker has, so nobody can write or
// change one.
//
// - An app that can show forms: the person types a word in a form. The model never sees the form.
// - An app that can't: the first call returns a summary and the sealed note as `confirmationToken`, and
//   the second call must send it back. This is weaker: the model itself could send it back without
//   asking. It still stops one planted sentence from doing the harm in a single call.

// Long enough to read a form and answer it, short enough that an old one is useless.
const TTL_SECONDS = 5 * 60;

const FORM_KEY = "confirm";

// `id` lets each note be used once. `via` keeps the two ways apart: a note made for a form can't be
// used as a confirmationToken, which would skip the form.
type Note = { id: string; via: "form" | "token" };

// What the note is bound to. The codec binds ONLY what is listed here:
//   1. the company and 2. the user, from the verified token (never from the tool's input);
//   3. the tool's name;
//   4. the exact arguments, after validation.
// A fifth thing, the expiry, is added by the codec itself. JSON keeps the parts apart, so no value can
// run into the next one. Only an HMAC of this text goes into the note, not the text.
export function boundTo(tenant: TenantContext, tool: string, args: Record<string, unknown>): string {
  return JSON.stringify([tenant.orgId, tenant.userId, tool, args]);
}

const codecFor = (tenant: TenantContext, tool: string, args: Record<string, unknown>) =>
  createRequestStateCodec<Note>({
    key: env.CONFIRMATION_KEY,
    ttlSeconds: TTL_SECONDS,
    bind: () => boundTo(tenant, tool, args),
  });

// Added to the input of every tool that asks first.
export const confirmationToken = z
  .string()
  .max(2000)
  .optional()
  .describe("Leave this out. Only when this tool has returned a confirmationToken, and the user has then clearly said yes, call it again with the same values and that token.");

// The output of a tool that asks first: its usual output, or the question. The usual fields become
// optional, because the question has none of them.
export const orQuestion = <T extends z.ZodRawShape>(output: z.ZodObject<T>) =>
  output.partial().extend({
    needsConfirmation: z.literal(true).optional().describe("true: nothing has been done yet. Ask the user first."),
    confirmationToken: z.string().optional().describe("Send this back after the user has said yes. It works once, for 5 minutes."),
  });

type Question = {
  tool: string;
  // The tool's validated arguments WITHOUT confirmationToken.
  args: Record<string, unknown>;
  // Exactly what will happen, for a person.
  message: string;
  // What the person types: an email or a document's name when there is one, otherwise a word.
  word: string;
};

const NOT_DONE = "Nothing was changed.";

// Returns null when the person has said yes, or what the tool must answer instead. A tool calls it after
// its role check and right before it acts. Both calls are complete requests, so the token, the
// membership and the role are checked again on the second one.
export async function askFirst(
  ctx: ServerContext,
  tenant: TenantContext,
  token: string | undefined,
  { tool, args, message, word }: Question,
): Promise<CallToolResult | InputRequiredResult | null> {
  const codec = codecFor(tenant, tool, args);
  const via = supportsForms(ctx) ? "form" : "token";
  // An app with forms has to use the form: a token in the arguments could come from the model.
  const sealed = via === "form" ? ctx.mcpReq.requestState<string>() : token;
  const answered = ctx.mcpReq.inputResponses !== undefined || ctx.mcpReq.droppedInputResponseKeys !== undefined;

  if (sealed === undefined) {
    // An answer without its note: we can't know what was asked.
    if (via === "form" && answered) return toolError(`The confirmation arrived without its sealed state, so it was refused. ${NOT_DONE} Call ${tool} again to get a new question.`);
    const note = await codec.mint({ id: crypto.randomUUID(), via }, ctx);
    if (via === "form") {
      return inputRequired({
        requestState: note,
        inputRequests: {
          [FORM_KEY]: inputRequired.elicit({
            message: `${message} Type ${word} to confirm.`,
            requestedSchema: {
              type: "object",
              properties: { typed: { type: "string", title: `Type ${word}`, maxLength: 320 } },
              required: ["typed"],
            },
          }),
        },
      });
    }
    return toolResult(
      `NOT DONE YET. ${message} Show the user exactly this and ask for a clear yes. Only then call ${tool} again with the same values and this confirmationToken. It works once, for ${TTL_SECONDS / 60} minutes.`,
      { needsConfirmation: true as const, confirmationToken: note },
    );
  }

  let note: Note;
  try {
    note = await codec.verify(sealed, ctx);
    if (note.via !== via) throw new Error("via");
  } catch (error) {
    // The codec's message is one fixed word (malformed, mac, expired or bind), so it is safe to log.
    // The caller isn't told which one it was.
    console.warn(`confirmation refused (${tool}, request ${tenant.requestId}): ${error instanceof Error ? error.message : "unknown"}`);
    return toolError(`This confirmation is not valid: it is too old, was changed, or belongs to another request. ${NOT_DONE} Call ${tool} again without it to get a new question.`);
  }

  if (via === "form") {
    const answer = acceptedContent(ctx.mcpReq.inputResponses, FORM_KEY, z.object({ typed: z.string().max(320) }));
    if (!answer) return toolError(`The user did not confirm. ${NOT_DONE} Don't ask again unless the user wants it.`);
    if (answer.typed.trim().toLowerCase() !== word.toLowerCase()) {
      return toolError(`The user typed something other than ${word}, so this was not confirmed. ${NOT_DONE} Call ${tool} again if the user still wants it.`);
    }
  }

  // Last, so that a wrong answer doesn't use the note up. One yes does one thing, however often it is sent.
  try {
    if (!(await getUserState(tenant).useConfirmation(note.id, TTL_SECONDS * 1000))) {
      return toolError(`This confirmation was already used. Nothing was changed by this call. Check what the first one did before you call ${tool} again.`);
    }
  } catch (error) {
    return stateUnavailable(error, "nothing was changed by this call");
  }
  return null;
}
