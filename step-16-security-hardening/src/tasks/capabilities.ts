import { CLIENT_CAPABILITIES_META_KEY, type ClientCapabilities, type ServerContext } from "@modelcontextprotocol/server";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

// Clients say what they support on every request, never once for a whole session. A client that
// didn't say it on THIS request must not be given a task.
function capabilitiesOf(ctx: ServerContext): ClientCapabilities | undefined {
  // The SDK checked the envelope's contents already, but its type for it is empty.
  const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
  return envelope?.[CLIENT_CAPABILITIES_META_KEY];
}

export const supportsTasks = (ctx: ServerContext) => capabilitiesOf(ctx)?.extensions?.[TASKS_EXTENSION] !== undefined;

// Whether the client can show the user a form. An empty "elicitation" means forms, and so does one that
// names them; one that names only "url" doesn't.
export function supportsForms(ctx: ServerContext): boolean {
  const elicitation = capabilitiesOf(ctx)?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}
