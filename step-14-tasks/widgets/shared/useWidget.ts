import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

// What every Stockroom widget needs from the host, through the standard MCP Apps API only
// (@modelcontextprotocol/ext-apps), so the same widget works in Claude and in ChatGPT:
//  - the connection to the host (useApp), made once when the widget loads;
//  - the host's theme, colours and fonts (useHostStyles), so it matches light and dark mode;
//  - the structuredContent of the tool result the host passes in (ontoolresult).
//
// The widget never sees a company ID or a token. Anything it fetches later goes through
// app.callServerTool, which the host sends to /mcp with the user's own token, so the server checks
// the company and role again, exactly as for a call the model makes.

export type WidgetState<T> = {
  app: App | null;
  // The latest tool result's structuredContent, or null until it arrives.
  data: T | null;
  // What the tool was called with. It arrives first, so a widget can use it while the result is awaited.
  input: Record<string, unknown> | null;
  // A message to show instead of the data: the tool failed, or the host couldn't connect.
  error: string | null;
};

export function useWidget<T>(name: string): WidgetState<T> {
  const [data, setData] = useState<T | null>(null);
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);

  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // The iframe grows and shrinks with its content.
    autoResize: true,
    // Set the handlers before connecting, so the first input and result are never missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput(params.arguments ?? null);
      created.ontoolresult = (result) => {
        if (result.isError) {
          // The tool's own error text says what went wrong and what to do next.
          const text = result.content?.find((part) => part.type === "text");
          setToolError(text && "text" in text ? text.text : "The tool returned an error.");
          return;
        }
        setToolError(null);
        // Our tools always return structuredContent checked against their outputSchema.
        setData((result.structuredContent as T | undefined) ?? null);
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  return { app, data, input, error: toolError ?? (error ? `Couldn't connect to the chat: ${error.message}` : null) };
}
