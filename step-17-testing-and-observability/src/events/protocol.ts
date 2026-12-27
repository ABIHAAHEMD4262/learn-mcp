import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant";
import { EVENTS, EventArguments, type EventName, describeEvents } from "./definitions";
import { readEventsAfter } from "./read";
import { subscribe, unsubscribe } from "./subscribe";
import { audit, logProblem } from "../guard/log";
import { checkReadLimit } from "../tools/write-limit";

// Step 15: the MCP Events extension. https://github.com/modelcontextprotocol/ext-events
// The SDK we use has no server side for it, so its methods are written here, like Tasks in step 14.
//
// Two ways to get events, and the app picks one:
// - Poll. An app that polls asks "what is new since this position?" and remembers the position itself. The
// server keeps nothing about it, so there is no subscription to store or to clean up.
// - Webhook. The app subscribes with an address, and this server calls it (subscribe.ts, deliver.ts).
//
// The third way, push (events/stream), is left out: it holds a connection open for as long as the app
// listens, and this server answers each request and forgets it.

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

// The extension's own error codes.
const NOT_FOUND = -32023;
const UNSUPPORTED = -32026;

// How long an app should wait between questions. Each one wakes the database, so not every second.
const NEXT_POLL_MS = 60_000;
const MAX_EVENTS = 50;

const DONE = { resultType: "complete" };

const PollParams = z.object({
  name: z.string().max(100),
  arguments: z.unknown().optional(),
  cursor: z.string().max(40).nullish(),
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
});

const Url = z.string().min(1).max(2000);

const SubscribeParams = z.object({
  name: z.string().max(100),
  arguments: z.unknown().optional(),
  delivery: z.object({ mode: z.string().max(50), url: Url, secret: z.string().max(200) }),
  cursor: z.string().max(40).nullish(),
  maxAgeMs: z.number().int().min(0).optional(),
  // null asks for a subscription that never ends. We never give one: it ends after a day unless renewed.
  ttlMs: z.number().int().min(0).nullish(),
});

const UnsubscribeParams = z.object({
  name: z.string().max(100),
  arguments: z.unknown().optional(),
  delivery: z.object({ url: Url }),
});

function knownEvent(name: string): EventName {
  if (!Object.hasOwn(EVENTS, name)) throw new ProtocolError(NOT_FOUND, "NotFound: there is no event with this name. events/list shows them.", { kind: "event" });
  return name as EventName;
}

function checkArguments(args: unknown): void {
  if (!EventArguments.safeParse(args ?? {}).success) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "This event takes no arguments. The company is always the one you signed in for.");
  }
}

// To an app a cursor is just a piece of text to give back. For us it is the company's event number.
function parseCursor(cursor: string | null | undefined): number | null {
  if (cursor === null || cursor === undefined) return null;
  if (!/^\d{1,15}$/.test(cursor)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "The cursor is not one this server gave out. Use null to start from now.");
  return Number(cursor);
}

// Our own refusals go to the app as they are. For anything else only the kind of problem goes to the
// logs, and the app gets no internal details.
function hidden(error: unknown, message: string): ProtocolError {
  if (error instanceof ProtocolError) return error;
  logProblem("events error", error);
  return new ProtocolError(ProtocolErrorCode.InternalError, message);
}

export function registerEvents(server: McpServer, tenant: TenantContext): void {
  // ChatGPT looks for a plain "events" capability; the specification names the extension. We say both.
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} }, ...{ events: {} } });

  server.server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).optional() }, () => ({
    ...DONE,
    events: describeEvents().map((event) => ({ ...event, delivery: ["poll", "webhook"] })),
  }));

  server.server.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    const name = knownEvent(params.name);
    checkArguments(params.arguments);
    const after = parseCursor(params.cursor);
    await checkReadLimit(tenant);
    try {
      const page = await readEventsAfter(tenant, name, after, { limit: Math.min(params.maxEvents ?? MAX_EVENTS, MAX_EVENTS), maxAgeMs: params.maxAgeMs });
      return {
        ...DONE,
        events: page.events.map(({ event }) => event),
        cursor: String(page.position),
        truncated: page.truncated,
        hasMore: page.hasMore,
        nextPollMs: NEXT_POLL_MS,
      };
    } catch (error) {
      throw hidden(error, "The events could not be read just now. Ask again in a moment with the same cursor.");
    }
  });

  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params, ctx) => {
    const name = knownEvent(params.name);
    checkArguments(params.arguments);
    const { mode, url, secret } = params.delivery;
    if (mode !== "webhook") throw new ProtocolError(UNSUPPORTED, "Unsupported: subscribe only for webhook delivery. To poll, call events/poll.", { feature: "deliveryMode", value: mode });
    const after = parseCursor(params.cursor);
    await checkReadLimit(tenant);
    try {
      const subscription = await subscribe(tenant, { name, url, secret, after, maxAgeMs: params.maxAgeMs, ttlMs: params.ttlMs });
      audit(tenant, "events/subscribe", "ok", { app: ctx.http?.authInfo?.clientId });
      return { ...DONE, ...subscription };
    } catch (error) {
      throw hidden(error, "The subscription could not be saved just now. Try again in a moment.");
    }
  });

  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async (params, ctx) => {
    const name = knownEvent(params.name);
    checkArguments(params.arguments);
    let found: boolean;
    try {
      found = await unsubscribe(tenant, name, params.delivery.url);
    } catch (error) {
      throw hidden(error, "The subscription could not be ended just now. Try again in a moment.");
    }
    if (!found) throw new ProtocolError(NOT_FOUND, "NotFound: you have no such subscription.", { kind: "subscription" });
    audit(tenant, "events/unsubscribe", "ok", { app: ctx.http?.authInfo?.clientId });
    return DONE;
  });
}
