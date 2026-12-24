import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant";
import { EVENTS, EventArguments, type EventName, describeEvents } from "./definitions";
import { readEventsAfter } from "./read";

// Step 15: the MCP Events extension. https://github.com/modelcontextprotocol/ext-events
// The SDK we use has no server side for it, so its methods are written here, like Tasks in step 14.
//
// An app that polls asks "what is new since this position?" and remembers the position itself. The
// server keeps nothing about it, so there is no subscription to store or to clean up.

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

// The extension's own error codes.
const NOT_FOUND = -32023;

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

export function registerEvents(server: McpServer, tenant: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  server.server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).optional() }, () => ({
    ...DONE,
    events: describeEvents().map((event) => ({ ...event, delivery: ["poll"] })),
  }));

  server.server.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    const name = knownEvent(params.name);
    checkArguments(params.arguments);
    const after = parseCursor(params.cursor);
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
      // Only the kind of problem goes to the logs, and the caller gets no internal details.
      console.error(`events database error: ${error instanceof Error ? error.name : "unknown error"}`);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The events could not be read just now. Ask again in a moment with the same cursor.");
    }
  });
}
