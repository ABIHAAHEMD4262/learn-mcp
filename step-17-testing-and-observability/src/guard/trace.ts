import { tracing } from "cloudflare:workers";
import { errorType } from "./log";

// Step 17, prompt 5: our own spans in Cloudflare's traces. Cloudflare already adds a span for each call to
// KV, D1, a queue, a Durable Object or another server. It can't see what a piece of our code is FOR, or
// what happens inside a database connection, so those are the spans we add.
//
// Attributes are IDs, counts and fixed words. Never SQL values, arguments, names or an error's own message.
export function span<T>(name: string, attributes: Record<string, string | number | undefined>, work: () => Promise<T>): Promise<T> {
  return tracing.enterSpan(name, async (current) => {
    current.setAttributes(attributes);
    try {
      return await work();
    } catch (error) {
      current.setAttribute("error.type", errorType(error));
      throw error;
    }
  });
}
