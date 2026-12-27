import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/database";
import { FORM_CAP, FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL, type FormCustomer, type FormProduct } from "../sales/order-form";
import { WIDGETS } from "../widgets";
import { databaseUnavailable, toolResult } from "./result";

// Step 09, prompt 5: open_order_form opens the OrderForm widget.
//
// create_order needs exact customer and product names. This read-only tool hands the widget the
// company's customers and products to pick from, and the widget's "Create order" button then calls
// create_order itself, through the host (app.callServerTool). So this tool never writes: the order
// is only created when the user presses the button, and create_order checks the company again.
//
// The model may pass what it already knows (a customer, some products and quantities) to fill the
// form in. Anything that doesn't match an existing name exactly is left out and reported, so the
// user picks it in the form instead of the model guessing.

const MAX_PREFILL_LINES = 20;

const OpenOrderFormInput = z.object({
  customer: z
    .string()
    .trim()
    .min(1, { error: "Leave customer out, or give at least one character." })
    .max(200, { error: "Too long for a customer name or email." })
    .optional()
    .describe("Optional: the customer to fill in, by exact name or email (not case-sensitive). Leave it out to let the user pick."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(200).describe("The product's exact name (not case-sensitive)."),
        quantity: z
          .number({ error: "Quantity must be a whole number from 1 to 10000." })
          .int({ error: "Quantity must be a whole number from 1 to 10000." })
          .min(1, { error: "Quantity must be at least 1." })
          .max(10_000, { error: "Quantity can be at most 10000." }),
      }),
    )
    .max(MAX_PREFILL_LINES, { error: `Fill in at most ${MAX_PREFILL_LINES} lines; the user can add more in the form.` })
    .optional()
    .describe("Optional: order lines to fill in. Leave it out to let the user add them."),
});

const OpenOrderFormOutput = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })).describe("The company's customers, by name."),
  products: z
    .array(z.object({ name: z.string(), category: z.string(), listPrice: z.number() }))
    .describe("The company's products, by name, with today's list price."),
  truncated: z.boolean().describe(`True when the company has more than ${FORM_CAP} customers or products and only the first ${FORM_CAP} are offered.`),
  prefill: z.object({
    customerEmail: z.string().nullable().describe("The email of the customer filled in, or null."),
    items: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
    notFound: z.array(z.string()).describe("Names the model passed that match no customer or product, so they were not filled in."),
  }),
});

export function registerOpenOrderForm(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Show the user an order form to fill in and submit themselves, with their company's customers and products to choose from. " +
        "Choose this when the user wants to create, enter, place or record a new order and hasn't given every detail, or asks for a form: 'I need to enter an order', 'new order for Lakeside', 'let me put in an order'. " +
        "Fill in any customer and lines the user already named; they check them and press Create order, which records the order. " +
        "This tool never creates an order itself. Not for looking at existing orders (use list_orders) or sales totals (use get_sales_summary). " +
        "If the user has already given the exact customer, products and quantities and confirmed them, or the chat can't show forms, use create_order instead.",
      // registerAppTool passes this on to registerTool, but its type does not list it, hence the spread.
      ...{ scopeChallenge: canRead },
      inputSchema: OpenOrderFormInput,
      outputSchema: OpenOrderFormOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
    },
    async ({ customer, items }) => {
      let customers: FormCustomer[];
      let products: FormProduct[];
      try {
        // The company comes from the verified tenant, never from the arguments. Both lists in one
        // transaction, so they come from the same moment.
        [customers, products] = await forTenant(tenant, async (query) => [
          await query<FormCustomer>(FORM_CUSTOMERS_SQL, [tenant.orgId]),
          await query<FormProduct>(FORM_PRODUCTS_SQL, [tenant.orgId]),
        ] as const);
      } catch (error) {
        return databaseUnavailable(error, "the order form could not be opened");
      }

      const truncated = customers.length > FORM_CAP || products.length > FORM_CAP;
      customers = customers.slice(0, FORM_CAP);
      products = products.slice(0, FORM_CAP);

      // Fill in only exact matches (ignoring case), the same rule create_order uses.
      const notFound: string[] = [];
      let customerEmail: string | null = null;
      if (customer) {
        const wanted = customer.toLowerCase();
        const matches = customers.filter((c) => c.name.toLowerCase() === wanted || c.email.toLowerCase() === wanted);
        // Two customers with the same name: leave it to the user to pick the right one.
        if (matches.length === 1) customerEmail = matches[0]!.email;
        else notFound.push(customer);
      }
      const prefillItems: { product: string; quantity: number }[] = [];
      for (const item of items ?? []) {
        const match = products.find((p) => p.name.toLowerCase() === item.product.toLowerCase());
        if (match && !prefillItems.some((i) => i.product === match.name)) prefillItems.push({ product: match.name, quantity: item.quantity });
        else if (!match) notFound.push(item.product);
      }

      const summary =
        `Opened an order form with ${customers.length} customer(s) and ${products.length} product(s) to choose from` +
        (truncated ? ` (only the first ${FORM_CAP} of each)` : "") +
        "." +
        (customerEmail || prefillItems.length ? ` Filled in ${customerEmail ? "the customer" : ""}${customerEmail && prefillItems.length ? " and " : ""}${prefillItems.length ? `${prefillItems.length} line(s)` : ""}.` : "") +
        (notFound.length ? ` Not found, so left for the user to pick: ${notFound.join(", ")}.` : "") +
        " Nothing has been created: the order is saved only when the user presses Create order in the form.";

      return toolResult(summary, {
        customers,
        products,
        truncated,
        prefill: { customerEmail, items: prefillItems, notFound },
      });
    },
  );
}
