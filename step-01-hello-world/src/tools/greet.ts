import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One Zod schema gives the TypeScript type, the runtime check and the JSON Schema the model sees.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The name of the person to greet, exactly as the user gave it, for example "Abiha".'),
});

const GreetOutput = z.object({
  name: z.string().describe("The name that was greeted."),
  greeting: z.string().describe("The full greeting text."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name with a short welcome from Stockroom. Use this when the user asks to be greeted or wants to say hello to someone by name.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { name, greeting },
      };
    },
  );
}
