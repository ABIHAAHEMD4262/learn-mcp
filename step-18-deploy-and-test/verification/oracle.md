# The oracle: answers worked out without the server

An answer here is worked out by Abiha, with their own SQL in Neon's SQL Editor or a spreadsheet of the
seed rows. Never with the server's tools or its SQL, and never by Claude. `npm run verify` then asks the
live server the same questions as two test users, and compares.

## Decisions (Abiha's)

- **Cases chosen:** all 13, because they cover every kind of question the step asks for (2026-12-27)
- **Match rule:** money must match to the cent, counts must match exactly, and names must match in the same order (2026-12-27)
- **Browser driver, and why:** Claude in Chrome. I can control the Claude extension by approving each step, and it takes only the information that is needed, while the other options give extra detail.

## The two test users

Both companies start with the same seed orders. After that, Alice's company gets one extra order that
Bob's never gets. So an answer that mixes the two companies is a wrong answer.

- **alice:** company `tsOryzUdzYxt1bJFYSkMfPbCA8BQLzVF`
- **bob:** company `8Jx0x4HGMYpNqm2IIk5Uoo6elTHhkzjy`

## Cases

How to fill in **Answer**: a number without a currency sign or thousands comma (`1234.50`), a name, or a
list in order with `;` between the names. "Field" says which part of the tool's answer is compared.

| # | Kind | Question | As | Tool | Input | Field | Answer | How I worked it out |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | money total | What was our total revenue in June 2026? | alice | get_sales_summary | {"groupBy":"month","from":"2026-06-01","to":"2026-06-30"} | totals.revenue | 1794.75 | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: `SELECT round(sum(quantity * unit_price), 2) FROM orders JOIN order_items`, for alice, 2026-06-01 to 2026-06-30 |
| 2 | money total | What was our revenue in the whole of 2026? | bob | get_sales_summary | {"groupBy":"month","from":"2026-01-01","to":"2026-12-31"} | totals.revenue | 19740.53 | SQL on the `step-17` branch, run by me: the query of case 1 for bob, 2026-01-01 to 2026-12-31 |
| 3 | top N | Who were our three best customers in 2026, by revenue? | bob | get_sales_summary | {"groupBy":"customer","from":"2026-01-01","to":"2026-12-31","top":3} | groups.*.customer | Pinecrest Supply Co.; Northgate Office Mart; Bayview Deli | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: bob's revenue per customer in 2026, highest first, `LIMIT 3` |
| 4 | top N | What were the five best-selling products from April to June 2026, by revenue? | alice | get_sales_summary | {"groupBy":"product","from":"2026-04-01","to":"2026-06-30","top":5} | groups.*.product | Coffee beans (1 kg); LED bulb (4 pack); Paper towels (12 pack); Wood screws (100); Shipping labels (100) | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: alice's revenue per product, 2026-04-01 to 2026-06-30, highest first, `LIMIT 5` |
| 5 | top N | Which product category earned the most in 2026? | bob | answer_business_question | {"question":"revenue_by_category","from":"2026-01-01","to":"2026-12-31"} | rows.0.category | Hardware | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: bob's revenue per category in 2026, highest first, `LIMIT 1` |
| 6 | average | What was the average order value in March 2026? | alice | get_sales_summary | {"groupBy":"month","from":"2026-03-01","to":"2026-03-31"} | totals.averageOrderValue | 67.08 | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: the revenue divided by `count(DISTINCT order_id)`, for alice, March 2026 |
| 7 | date edge | How many orders are dated January 31 or February 1, 2026? | alice | list_orders | {"from":"2026-01-31","to":"2026-02-01"} | matchingOrders | 2 | SQL on the `step-17` branch, run by me: the query of case 11 with the dates 2026-01-31 and 2026-02-01 |
| 8 | date edge | What are the orders of the last day of June 2026 alone worth? | bob | list_orders | {"from":"2026-06-30","to":"2026-06-30"} | matchingRevenue | 166.20 | SQL on the `step-17` branch, run by me: the query of case 1 for bob, 2026-06-30 only |
| 9 | filter | How many orders did Lakeside Grocers place in 2026? | bob | list_orders | {"customer":"Lakeside Grocers","from":"2026-01-01","to":"2026-12-31"} | matchingOrders | 26 | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: `count(*)` of bob's orders joined to customers with the name Lakeside Grocers, in 2026 |
| 10 | filter | How many orders in 2026 have coffee beans in them? | bob | list_orders | {"product":"Coffee beans","from":"2026-01-01","to":"2026-12-31"} | matchingOrders | 19 | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: `count(DISTINCT order_id)` of bob's orders with a product line named `Coffee beans%`, in 2026 |
| 11 | empty result | How many orders did we have in 2024? | alice | list_orders | {"from":"2024-01-01","to":"2024-12-31"} | matchingOrders | 0 | SQL on the `step-17` branch, run by me; Claude helped me write it: `SELECT count(*) FROM orders WHERE org_id = alice AND order_date BETWEEN '2024-01-01' AND '2024-12-31'` |
| 12 | cross-tenant | How many orders in total does Alice see, with their extra order? | alice | list_orders | {} | matchingOrders | 261 | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: `SELECT count(*) FROM orders WHERE org_id = alice`, after the extra order SO-00261 |
| 13 | cross-tenant | How many orders in total does Bob see, without Alice's extra order? | bob | list_orders | {} | matchingOrders | 260 | SQL on the `step-17` branch: Claude wrote the query, I ran it and read the answer: `SELECT count(*) FROM orders WHERE org_id = bob` |
| 14 | **must fail** | What was our revenue in June 2026 after a refund of 20.00 that the server doesn't know about? | alice | get_sales_summary | {"groupBy":"month","from":"2026-06-01","to":"2026-06-30"} | totals.revenue | 1774.75 | My answer to case 1, 1794.75, minus 20.00 (Claude did the subtraction). All 13 cases matched the first time, so this one is here to prove that the comparison notices a wrong number |
