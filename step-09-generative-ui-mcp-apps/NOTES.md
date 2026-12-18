Live MCP URL: https://learn-mcp-step-09.abiha-dev.workers.dev/mcp


# Step 09: Generative UI with MCP Apps

## What I built

In this step my server shows real UI inside the chat, not only text. A tool still returns its data as before, plus a link (`_meta.ui.resourceUri`) to a `ui://` page. Claude or ChatGPT loads that page in a sandboxed frame and passes the tool's result into it. A chat without widget support just shows the text, like before.

I used only the standard MCP Apps API (`@modelcontextprotocol/ext-apps`): `registerAppTool` and `registerAppResource` on the server, and the `App` class through `ext-apps/react` in the widgets. Nothing Claude-only or ChatGPT-only, so the same widgets work in both.

**The widget build:** each widget is a small React app in `widgets/<name>/`. `npm run build:widgets` (Vite with `vite-plugin-singlefile`) turns each one into ONE self-contained HTML file, because the chat frame blocks scripts from a CDN. The Worker imports that file as text and serves it with the type `text/html;profile=mcp-app`. `dev`, `test`, `build` and `deploy` build the widgets first.

**Three widgets:**
- **OrdersTable** (`list_orders`): the orders with totals, and a **Load more** button that gets the next page.
- **SalesChart** (`get_sales_summary`): revenue bars by month, product or customer, plus "Everything else". Buttons switch between month, product and customer.
- **OrderForm** (new read-only tool `open_order_form`): pick a customer, products, quantities and a date. The **Create order** button calls `create_order` from inside the widget.

**How the widget calls a tool back:** the widget calls `app.callServerTool({ name: "create_order", arguments })`. The host sends it to `/mcp` with my own token, so the server checks the company and validates everything again, the same as when the model calls the tool. After the order is saved, the widget uses `app.updateModelContext` to tell the model, so the chat can carry on from it.

**Letting the model choose:** each widget tool's description says when to use it and points to the other two (table for individual orders, chart for trends and rankings, form for a new order). `create_order` points to the form when details are missing, and `answer_business_question` now sends monthly, product and customer totals to the chart.

**Tests:** new tests check that every widget is listed as an MCP Apps resource, is one self-contained file, is linked to its tool, and that the descriptions point to each other. `open_order_form` is tested in its own company (only its own customers and products, it writes nothing, and the email it fills in works with `create_order`), and it is in the cross-tenant suite. The widget, order and architecture tests all pass (32 of 32). The full suite has random "Connection terminated unexpectedly" failures from Neon, a different few each run, which also happened with step 8.

## Resources this step owns

- Worker `learn-mcp-step-09`
- D1 `learn-mcp-step-09-auth`
- KV `learn-mcp-step-09-config`
- Neon branches `step-09` (deployed) and `step-09-dev` (local and tests)
- Hyperdrive `learn-mcp-step-09-db` and `learn-mcp-step-09-enterprise-db`, with caching off

## How to run, test and deploy

Inside the `step-09-generative-ui-mcp-apps` folder. Secrets stay in `.dev.vars`, which is never committed.

1. `npm install`
2. `npm run build:widgets` builds the widgets into `widgets/dist/`
3. `npm run typecheck` and `npm test`
4. `npm run deploy:first` the first time (it makes a new `BETTER_AUTH_SECRET`), then `npm run deploy`. The deploy uses the `cf` tool, so on a new computer run `npx cf auth login` first.
5. `npm run db:seed -- <company-id> --target=step-09` copies the sample sales into my company on the deployed branch.

## How each client showed it

- **Claude** (`claude.png`, `claude-table.png`, `claude-chart.png`, `claude-orders-saved.png`, Syed's company):
  1. "I need to enter a new order for Lakeside Grocers" opened the order form. I created order **SO-00261** for Lakeside Grocers (2 lines, 4 units, 35.75) with the Create order button.
  2. "list today's orders" showed SO-00261 in the table, so the form really saved it.
  3. "Show me the orders Lakeside Grocers placed this year" showed the table with 26 orders and Load more.
  4. "How have our sales gone each month? Chart it." showed the chart.
- **ChatGPT** (`chatgpt.png`, the same company): the same chart question showed the SalesChart widget with 261 orders and 19,776.28. That is the 260 sample orders plus SO-00261 from Claude, so both clients see the same company's data.

**Differences between the clients:**
- The bars are grey in Claude and blue in ChatGPT, because the widget takes its colours from each host's theme.
- ChatGPT also drew its own chart and table in its reply under my widget. Claude only wrote a summary under the widget.

## Problems

1. My laptop stopped working in the middle of this step. My PC clone was stuck in a half-finished merge, so I cloned my fork again into a new folder, pushed the step 9 work from the laptop when it turned on for a few minutes, and pulled it. `.dev.vars` and `node_modules` are not in Git, so I made them again on the PC.
2. The first deploy failed with "No authentication token found" because the deploy uses the `cf` tool, which has its own login. `npx cf auth login` fixed it.
3. The table was empty at first because I signed up as a new user, so I was in my own new company with no sales. Seeding my company with `npm run db:seed` fixed it.
4. I forgot the email and password I used in Claude. Instead of signing up again (that would make a new empty company), I used `invite_member` from Claude to invite a second login to my company and used that login in ChatGPT.

## Reflection

- **What I learned:** In this step i learned how a tool can show real UI in the chat with MCP Apps, and how a widget can call a tool back through the host, while the server still checks the company on every call.
- **What was hard and how I got past it:** Moving to a new computer in the middle of the step was hard. I learned what lives in Git and what doesn't (`.dev.vars`, `node_modules`, the `cf` login) and set each one up again.
- **What I will learn next on my own:** Skills over MCP, and how one server can give each company its own skills.
