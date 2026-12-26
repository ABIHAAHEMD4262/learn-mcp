import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canAdminister } from "../auth/scopes";
import { askFirst, confirmationToken, orQuestion } from "../confirm";
import { COLUMNS, CsvProblem, type CsvRow, MAX_CSV_BYTES, MAX_IMPORT_ROWS, readCsv } from "../imports/csv";
import { NotQueued, startImport } from "../imports/start";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";
import { safeError } from "../guard/log";

// Step 12, prompt 4: starts a bulk import and answers at once. The rows are saved in the background
// by the queue's consumer (src/imports/consume.ts), and get_import_status says how it is going.

const Input = z.object({
  csv: z
    .string()
    .min(1, { error: "Give the CSV text, starting with its header line." })
    // Characters, as a first guard. readCsv checks the bytes.
    .max(MAX_CSV_BYTES, { error: `The CSV is too big: the limit is ${MAX_CSV_BYTES} bytes. Split the file and import each part on its own, with the header in each.` })
    .describe(
      `The CSV text exactly as the user gave it, commas between values. First line: ${COLUMNS.join(",")}. Then one order per line, each with one product. ` +
        "customer is an existing customer's exact name or email, order_date is YYYY-MM-DD, and an empty unit_price means the product's current list price.",
    ),
  confirmationToken,
});

const Output = z.object({
  importId: z.string().describe("Pass this to get_import_status."),
  rowsQueued: z.number().int(),
  status: z.literal("running"),
});

export function registerBulkImportOrders(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        `Import many past orders into the signed-in user's company from CSV text (up to ${MAX_IMPORT_ROWS} orders). Only company admins can use it. ` +
        "It answers at once with an import ID, and the orders are saved in the background: a success here means the import has STARTED, not that the orders are saved. " +
        "Use get_import_status with that ID to see when it is finished. Rows with a problem are skipped and reported there with a reason; the good rows are still saved. " +
        "Pass the user's CSV unchanged: don't fix, reorder or drop rows. Call it once per file, after the user has asked for the import: every call imports the orders again. " +
        "For one order use create_order. The user is asked to confirm first.",
      scopeChallenge: canAdminister,
      inputSchema: Input,
      outputSchema: orQuestion(Output),
      // Not read-only: it adds orders. Not destructive: it never changes or removes any.
      // Not idempotent: importing the same file twice adds its orders twice.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv, confirmationToken }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden: only company admins can import orders in bulk, and you're a member of this company. Ask an admin of your company to do it, or add single orders with create_order.",
        );
      }

      let rows: CsvRow[];
      try {
        rows = readCsv(csv);
      } catch (error) {
        if (error instanceof CsvProblem) return toolError(`${error.message} Nothing was imported.`);
        throw error;
      }

      const question = await askFirst(ctx, tenant, confirmationToken, {
        tool: "bulk_import_orders",
        args: { csv },
        message: `This adds ${rows.length} order${rows.length === 1 ? "" : "s"} to your company's sales records. No tool can remove them again, and importing the same file twice adds them twice.`,
        word: "IMPORT",
      });
      if (question) return question;

      try {
        const { importId } = await startImport(tenant, rows);
        return toolResult(
          `Import started: ${rows.length} order${rows.length === 1 ? "" : "s"} will be saved in the background. Import ID: ${importId}. The orders are not saved yet: check with get_import_status in about 10 seconds.`,
          { importId, rowsQueued: rows.length, status: "running" as const },
        );
      } catch (error) {
        if (error instanceof CsvProblem) return toolError(`${error.message} Nothing was imported.`);
        if (error instanceof NotQueued) {
          console.error(`queue error: ${safeError(error)}`);
          return toolError("The import queue could not be reached, so nothing was imported. This is usually temporary: wait a moment and start the import again.");
        }
        // Either way no row reached the queue, or the ones that did belong to an import marked failed.
        return databaseUnavailable(error, "nothing was imported");
      }
    },
  );
}
