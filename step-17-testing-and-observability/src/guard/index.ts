import type { CallToolResult, InputRequiredResult, McpServer, ScopeChallengeHandler, ServerContext } from "@modelcontextprotocol/server";
import type { TenantContext } from "../tenant";
import { toolError } from "../tools/result";
import { refuseReadOverLimit } from "../tools/write-limit";
import { type AuditResult, audit, errorType, ids, logProblem, reasonOf } from "./log";
import { span } from "./trace";
import { DATA_IN_DESCRIPTION, asData, problemInInput } from "./text";

// Step 16, prompts 5 and 6: what every tool needs, in one place, so that a new tool can't forget it.
// createServer calls guardTools before it registers any tool. From then on, each tool:
//
// 1. refuses hidden characters in its input;
// 2. has a limit: reading here, and changing in the tool itself (src/tools/write-limit.ts);
// 3. marks the text in its result as data that people typed, unless it is listed below;
// 4. leaves one line in the audit log, also when it is refused.

// Tools whose results hold no text that people typed.
const OUR_WORDS_ONLY = new Set([
  "describe_schema", "get_company_settings", "update_company_settings", "generate_sales_report",
  "approve_report", "invite_member", "remove_member",
]);

// These run an AI model on every call, which costs money, so their limit is lower.
const AI_SEARCHES = new Set(["search_sales_policy", "find_products"]);

type Result = CallToolResult | InputRequiredResult;
type Handler = (args: Record<string, unknown>, ctx: ServerContext) => Promise<Result>;
type Config = { description?: string; scopeChallenge?: ScopeChallengeHandler; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } };

const isQuestion = (result: Result): result is InputRequiredResult => "resultType" in result && result.resultType === "input_required";

function howItEnded(result: Result): AuditResult {
  if (isQuestion(result) || (result.structuredContent as { needsConfirmation?: boolean } | undefined)?.needsConfirmation === true) return "asked";
  if (!result.isError) return "ok";
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  if (text.startsWith("Forbidden:")) return "forbidden";
  if (/^(Write|Read) limit reached/.test(text)) return "too_many";
  return "failed";
}

export function guardTools(server: McpServer, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as unknown as (name: string, config: Config, handler: Handler) => ReturnType<McpServer["registerTool"]>;

  const guarded = (name: string, config: Config, handler: Handler) => {
    // Without an input schema the SDK calls a handler in another way, and the checks below would miss it.
    if (!config.inputSchema) throw new Error(`${name} needs an inputSchema, even an empty one.`);
    const fromPeople = !OUR_WORDS_ONLY.has(name);

    const run: Handler = async (args, ctx) => {
      const problem = problemInInput(args);
      if (problem) return toolError(problem);
      if (config.annotations?.readOnlyHint) {
        const refusal = await refuseReadOverLimit(tenant, AI_SEARCHES.has(name) ? "search" : "read");
        if (refusal) return refusal;
      }
      return handler(args, ctx);
    };

    return register(
      name,
      {
        ...config,
        description: `${config.description ?? ""}${fromPeople ? DATA_IN_DESCRIPTION : ""}`,
        scopeChallenge: async (context) => {
          const challenge = await config.scopeChallenge?.(context);
          if (challenge) audit(tenant, name, "no_scope", { app: context.authInfo?.clientId });
          return challenge;
        },
      },
      async (args, ctx) => {
        const app = ctx.http?.authInfo?.clientId;
        const began = Date.now();
        // In Workers the clock only moves while the code waits for something, such as the database. So this
        // is the time spent waiting, which is nearly all of it.
        const durationMs = () => Date.now() - began;
        try {
          const result = await span(`tool: ${name}`, { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }, () => run(args, ctx));
          const ended = howItEnded(result);
          // Without a reason of its own, the tool said no to what it was asked, such as an unknown name.
          audit(tenant, name, ended, { app, durationMs: durationMs(), ...(ended === "failed" && { errorType: reasonOf(result) ?? "refused_input" }) });
          return fromPeople && !isQuestion(result) ? asData(result) : result;
        } catch (error) {
          audit(tenant, name, "failed", { app, durationMs: durationMs(), errorType: errorType(error) });
          // The SDK would put the error's own message in the answer, and that could hold anything.
          logProblem(`tool ${name}`, error, ids(tenant));
          return toolError("Something went wrong on the server. If this was a change, check whether it was made before trying again.");
        }
      },
    );
  };
  server.registerTool = guarded as unknown as McpServer["registerTool"];
}
