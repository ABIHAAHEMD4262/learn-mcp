import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead, canWrite } from "../auth/scopes";
import { askFirst, confirmationToken, orQuestion } from "../confirm";
import { OrderProblem } from "../sales/create-order";
import { type SavedOrder, describeOrder, saveOrder, today } from "../sales/save-order";
import { getUserState } from "../state";
import { type Draft, MAX_DRAFT_LINES } from "../state/user-state";
import type { TenantContext } from "../tenant";
import { TenantRoutingError } from "../tenant/router";
import { MAX_QUANTITY } from "../sales/limits";
import { CreateOrderOutput } from "./create-order";
import { databaseUnavailable, stateUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";

// Step 11: an order built over several messages. The draft lives in the signed-in user's own
// Durable Object (src/state/); nothing reaches Neon until submit_draft saves it as a real order.
// No input names a person or company: the draft is always the caller's own.

const AddToDraftInput = z.object({
  customer: z
    .string()
    .trim()
    .min(1, { error: "Give the customer's exact name or email, or leave it out." })
    .max(200, { error: "Too long for a customer name or email." })
    .optional()
    .describe("The customer's exact name or email. Leave it out to keep the one already in the draft."),
  orderDate: z
    .iso.date({ error: "Use a date in YYYY-MM-DD form, for example 2026-12-10." })
    .optional()
    .describe("The order's date, YYYY-MM-DD. Can't be in the future. If it is never given, the order gets the date it is submitted."),
  items: z
    .array(
      z.object({
        product: z
          .string()
          .trim()
          .min(1, { error: "Each line needs a product name." })
          .max(200, { error: "Too long for a product name." })
          .describe("The product's exact name. Not case-sensitive."),
        quantity: z
          .number({ error: `Quantity must be a whole number from 0 to ${MAX_QUANTITY}.` })
          .int({ error: `Quantity must be a whole number from 0 to ${MAX_QUANTITY}.` })
          .min(0, { error: "Quantity can't be negative. Use 0 to remove the product." })
          .max(MAX_QUANTITY, { error: `Quantity can be at most ${MAX_QUANTITY}.` })
          .describe("The total wanted for this product. It replaces any quantity already in the draft. 0 removes the product."),
      }),
    )
    .max(MAX_DRAFT_LINES, { error: `An order can have at most ${MAX_DRAFT_LINES} lines.` })
    .optional()
    .describe("The products to add or change. Products already in the draft and not listed here stay as they are."),
});

const DraftOutput = z.object({
  draft: z
    .object({
      customer: z.string().nullable(),
      orderDate: z.string().nullable().describe("null: the order will get the date it is submitted."),
      lines: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
      updatedAt: z.string(),
      submitStarted: z.boolean().describe("true: a submit started and didn't finish. Call submit_draft again, or clear_draft to drop it."),
    })
    .nullable()
    .describe("null when there is no draft."),
});

const SubmitDraftOutput = CreateOrderOutput.extend({
  alreadySaved: z.boolean().describe("true: an earlier submit had already saved this draft as this order, so no second order was created."),
});

// The draft's internal ID is left out: the model has no use for it.
const forModel = ({ customer, orderDate, lines, updatedAt, submitStarted }: Draft) => ({ customer, orderDate, lines, updatedAt, submitStarted });

function describeDraft(draft: Draft): string {
  const lines = draft.lines.length === 0 ? "No products yet." : draft.lines.map((l) => `- ${l.quantity} × ${l.product}`).join("\n");
  return `Customer: ${draft.customer ?? "not chosen yet"}. Date: ${draft.orderDate ?? "the day it is submitted"}.\n${lines}`;
}

const SUBMIT_STARTED =
  "A submit of this draft started but didn't finish, so the draft can't be changed: the order may already be saved. " +
  "Call submit_draft again to finish it (it never creates a second order), or clear_draft to drop the draft.";

export function registerDraftOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Build an order over several messages: start the signed-in user's draft order, or change it. Set the customer, the date, or product quantities; whatever you leave out stays as it is. " +
        "A quantity is the total wanted, not an amount to add, and 0 removes the product. Each user has one draft. It is still there in a new chat, and is cleared after 24 hours without a change. " +
        "Nothing is ordered until submit_draft. Names are checked against the company's customers and products only then, so use exact names. " +
        "If the user has already given and confirmed the whole order, use create_order instead.",
      scopeChallenge: canWrite,
      inputSchema: AddToDraftInput,
      outputSchema: DraftOutput,
      // It replaces values in the user's own unfinished draft, never a business record, so it isn't
      // marked destructive. Repeating a call gives the same draft, so it is idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ customer, orderDate, items = [] }) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      if (customer === undefined && orderDate === undefined && items.length === 0) {
        return toolError("Nothing to add. Give a customer, a date or at least one product.");
      }
      if (orderDate && orderDate > today()) {
        return toolError(`The order date ${orderDate} is in the future. Use today (${today()}) or an earlier date.`);
      }
      const names = items.map((i) => i.product.toLowerCase());
      if (new Set(names).size !== names.length) return toolError("Each product may appear only once in a call. Give one total quantity for each.");

      try {
        const result = await getUserState(tenant).addToDraft({ customer, orderDate, items });
        if (!result.ok) {
          return toolError(
            result.problem === "submit_started"
              ? SUBMIT_STARTED
              : `An order can have at most ${MAX_DRAFT_LINES} products, and this would make the draft longer. Nothing was changed. Submit this draft first, or remove products with quantity 0.`,
          );
        }
        return toolResult(`Draft saved. Nothing is ordered yet.\n${describeDraft(result.draft)}`, { draft: forModel(result.draft) });
      } catch (error) {
        return stateUnavailable(error, "the draft may not have been changed. Call view_draft to check");
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Show the signed-in user's draft order: its customer, date and products. Use it before submit_draft, so the user can check the whole order, " +
        "and when the user asks about an order they were building. For saved orders use list_orders.",
      scopeChallenge: canRead,
      inputSchema: z.object({}),
      outputSchema: DraftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const draft = await getUserState(tenant).viewDraft();
        if (!draft) return toolResult("There is no draft order (a draft is cleared after 24 hours without a change). add_to_draft starts one.", { draft: null });
        return toolResult(`Draft order, not submitted.\n${describeDraft(draft)}${draft.submitStarted ? `\n${SUBMIT_STARTED}` : ""}`, {
          draft: forModel(draft),
        });
      } catch (error) {
        return stateUnavailable(error, "the draft couldn't be read");
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the signed-in user's whole draft order. It can't be brought back. Only call this when the user has clearly asked to drop the draft. " +
        "To remove one product, use add_to_draft with quantity 0. It never touches saved orders. The user is asked to confirm first.",
      scopeChallenge: canWrite,
      inputSchema: z.object({ confirmationToken }),
      outputSchema: orQuestion(z.object({ cleared: z.boolean().describe("false when there was no draft to clear.") })),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmationToken }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      try {
        // Asked about this very draft: if it changes before the yes arrives, that yes no longer counts.
        const draft = await getUserState(tenant).viewDraft();
        if (!draft) return toolResult("There was no draft order to clear.", { cleared: false });
        const question = await askFirst(ctx, tenant, confirmationToken, {
          tool: "clear_draft",
          args: { draftId: draft.draftId, updatedAt: draft.updatedAt },
          message: `This throws away your draft order (customer: ${draft.customer ?? "not chosen yet"}, products: ${draft.lines.length}). It can't be brought back.`,
          word: "CLEAR",
        });
        if (question) return question;
        const { cleared, submitStarted } = await getUserState(tenant).clearDraft();
        const warning = submitStarted ? " A submit of it had started, so the order may already be saved: check list_orders before entering it again." : "";
        return toolResult(cleared ? `The draft order was cleared.${warning}` : "There was no draft order to clear.", { cleared });
      } catch (error) {
        return stateUnavailable(error, "the draft may not have been cleared. Call view_draft to check");
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Save the signed-in user's draft as a real sales order, at the products' current list prices, then clear the draft. " +
        "Only call this after the user has seen the whole draft (view_draft) and clearly asked to submit it. " +
        "If it fails, the draft is kept. Calling it again after a failure is safe: one draft never becomes two orders.",
      scopeChallenge: canWrite,
      inputSchema: z.object({}),
      outputSchema: SubmitDraftOutput,
      // It adds an order and never changes existing ones. Idempotent: one draft gives one order,
      // however often it is submitted.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      const state = getUserState(tenant);

      // 1. Freeze the draft, so a line added while the order is being saved can't be lost.
      let draft: Draft;
      try {
        const begun = await state.beginSubmit();
        if (!begun.ok) {
          return toolError(
            begun.problem === "no_draft"
              ? "There is no draft order to submit. If you have just submitted it, the order is saved: list_orders shows it. To start a new one, use add_to_draft."
              : `The draft isn't ready: it needs ${begun.missing.join(" and ")}. Ask the user, then use add_to_draft.`,
          );
        }
        draft = begun.draft;
      } catch (error) {
        return stateUnavailable(error, "the order was not saved");
      }

      // 2. Save the order in Neon, with the draft's ID on it (db/migrations/0013).
      let saved: SavedOrder;
      try {
        saved = await saveOrder(
          tenant,
          { customer: draft.customer ?? "", orderDate: draft.orderDate ?? undefined, items: draft.lines },
          draft.draftId,
        );
      } catch (error) {
        // Certainly not saved, so the draft is opened again for the user to fix.
        if (error instanceof OrderProblem || error instanceof TenantRoutingError) {
          await state.reopenDraft(draft.draftId).catch(() => {});
          if (error instanceof OrderProblem) return toolError(`${error.message} The draft is kept: fix it with add_to_draft, then submit again.`);
          return databaseUnavailable(error, "the order was not saved and the draft is kept");
        }
        // Otherwise we can't know: the connection may have broken just after the order was saved.
        // The draft stays frozen, and submitting again finds that order if there is one.
        return databaseUnavailable(error, "we can't tell whether the order was saved. The draft is kept, and calling submit_draft again never creates a second order");
      }

      // 3. Only now clear it. If this fails the order is still saved, and submitting again returns
      //    this same order, so it is reported as a success.
      let note = "The draft was cleared.";
      try {
        await state.finishSubmit(draft.draftId);
      } catch (error) {
        stateUnavailable(error, "the draft was not cleared after its order was saved"); // for the log
        note = "The draft couldn't be cleared: call clear_draft before starting another order.";
      }
      const lead = saved.alreadySaved ? "This draft had already been saved, so no second order was created. It is" : "Created";
      return toolResult(`${lead} ${describeOrder(saved.order)}\n${note}`, { ...saved.order, alreadySaved: saved.alreadySaved });
    },
  );
}
