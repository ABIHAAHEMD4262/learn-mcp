import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const DEFAULT_TIMEZONE = "UTC";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('An IANA timezone name, for example "Asia/Karachi" or "America/New_York". Leave it out to get UTC.'),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA timezone the time is shown in."),
  local: z.string().describe("The current date and time in that timezone, written for people."),
  iso: z.string().describe("The same moment as an ISO 8601 timestamp in UTC."),
});

// Returns a formatter, or null if the runtime doesn't know the timezone name.
function formatterFor(timezone: string): Intl.DateTimeFormat | null {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "long",
    });
  } catch {
    return null;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, in UTC or in a given IANA timezone. Use this when the user asks what time or date it is, here or somewhere else.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false, // the answer changes every second
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;
      const formatter = formatterFor(zone);

      // A clear, recoverable error: the model can fix the name and call again.
      if (!formatter) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${zone}". Use an IANA timezone name such as "Asia/Karachi", "Europe/London" or "UTC", or leave timezone out to get UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const local = formatter.format(now);
      return {
        content: [{ type: "text", text: `It is ${local} (${zone}).` }],
        structuredContent: { timezone: zone, local, iso: now.toISOString() },
      };
    },
  );
}
