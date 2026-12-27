# The oracle: answers worked out without the server

An answer here is worked out by Abiha, with their own SQL in Neon's SQL Editor or a spreadsheet of the
seed rows. Never with the server's tools or its SQL, and never by Claude. `npm run verify` then asks the
live server the same questions as two test users, and compares.

## Decisions (Abiha's)

- **Cases chosen:** all 13, because they cover every kind of question the step asks for (2026-12-27)
- **Match rule:** money must match to the cent, counts must match exactly, and names must match in the same order (2026-12-27)
- **Browser driver, and why:** TODO

## The two test users

Both companies start with the same seed orders. After that, Alice's company gets one extra order that
Bob's never gets. So an answer that mixes the two companies is a wrong answer.

- **alice:** company `hn5MDHd5U2rULonyLpw1V9UHDZIrFxTS`
- **bob:** company `lFCvqsv9tX73nI02g99bxJmLaj8YFSmw`

## Cases

How to fill in **Answer**: a number without a currency sign or thousands comma (`1234.50`), a name, or a
list in order with `;` between the names. "Field" says which part of the tool's answer is compared.

| # | Kind | Question | As | Tool | Input | Field | Answer | How I worked it out |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | money total | What was our total revenue in June 2026? | alice | get_sales_summary | {"groupBy":"month","from":"2026-06-01","to":"2026-06-30"} | totals.revenue |  |  |
| 2 | money total | What was our revenue in the whole of 2026? | bob | get_sales_summary | {"groupBy":"month","from":"2026-01-01","to":"2026-12-31"} | totals.revenue |  |  |
| 3 | top N | Who were our three best customers in 2026, by revenue? | bob | get_sales_summary | {"groupBy":"customer","from":"2026-01-01","to":"2026-12-31","top":3} | groups.*.customer |  |  |
| 4 | top N | What were the five best-selling products from April to June 2026, by revenue? | alice | get_sales_summary | {"groupBy":"product","from":"2026-04-01","to":"2026-06-30","top":5} | groups.*.product |  |  |
| 5 | top N | Which product category earned the most in 2026? | bob | answer_business_question | {"question":"revenue_by_category","from":"2026-01-01","to":"2026-12-31"} | rows.0.category |  |  |
| 6 | average | What was the average order value in March 2026? | alice | get_sales_summary | {"groupBy":"month","from":"2026-03-01","to":"2026-03-31"} | totals.averageOrderValue |  |  |
| 7 | date edge | How many orders are dated January 31 or February 1, 2026? | alice | list_orders | {"from":"2026-01-31","to":"2026-02-01"} | matchingOrders | 2 | SQL on the `step-17` branch, run by me: the query of case 11 with the dates 2026-01-31 and 2026-02-01 |
| 8 | date edge | What are the orders of the last day of June 2026 alone worth? | bob | list_orders | {"from":"2026-06-30","to":"2026-06-30"} | matchingRevenue |  |  |
| 9 | filter | How many orders did Lakeside Grocers place in 2026? | bob | list_orders | {"customer":"Lakeside Grocers","from":"2026-01-01","to":"2026-12-31"} | matchingOrders |  |  |
| 10 | filter | How many orders in 2026 have coffee beans in them? | bob | list_orders | {"product":"Coffee beans","from":"2026-01-01","to":"2026-12-31"} | matchingOrders |  |  |
| 11 | empty result | How many orders did we have in 2024? | alice | list_orders | {"from":"2024-01-01","to":"2024-12-31"} | matchingOrders | 0 | SQL on the `step-17` branch, run by me; Claude helped me write it: `SELECT count(*) FROM orders WHERE org_id = alice AND order_date BETWEEN '2024-01-01' AND '2024-12-31'` |
| 12 | cross-tenant | How many orders in total does Alice see, with their extra order? | alice | list_orders | {} | matchingOrders |  |  |
| 13 | cross-tenant | How many orders in total does Bob see, without Alice's extra order? | bob | list_orders | {} | matchingOrders | 260 | SQL on the `step-17` branch, run by me; Claude helped me write it: `SELECT count(*) FROM orders WHERE org_id = bob` |
