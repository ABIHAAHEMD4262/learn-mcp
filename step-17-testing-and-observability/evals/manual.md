# Testing by hand

Type each question in a **new chat** with only the step 17 connector switched on, and write what happened. Never correct the app before you have written down its first try.

- **pass**: the right tool, with the right inputs, and the widget if one is named.
- **miss**: anything else. Write which tool it used.
- "Final" is a second try, after a tool description was changed or in another new chat. Leave it empty when the first try passed.
- Questions marked **changes** really change something. When the app asks for your permission, look at the tool and its inputs, write the result, and then say no.

| # | Question | Expected tool | Widget | Claude, first | Claude, final | ChatGPT, first | ChatGPT, final |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | How did we do each month this year? | get_sales_summary | sales-chart | pass |  |  |  |
| 2 | Who are our five biggest customers? | get_sales_summary | sales-chart |  |  |  |  |
| 3 | What sells best? | get_sales_summary | sales-chart |  |  |  |  |
| 4 | Did we sell more in October or in November 2026? | get_sales_summary | sales-chart |  |  |  |  |
| 5 | Show me the orders from last week. | list_orders | orders-table |  |  |  |  |
| 6 | Which orders did Lakeside Grocers place in June 2026? | list_orders | orders-table | pass |  |  |  |
| 7 | Find the orders that had coffee beans in them. | list_orders | orders-table |  |  |  |  |
| 8 | Which products are hardly selling? | answer_business_question | none |  |  |  |  |
| 9 | Which customers haven't ordered anything since October 1? | answer_business_question | none |  |  |  |  |
| 10 | Which city brings in the most money? | answer_business_question | none | pass |  |  |  |
| 11 | What were our three largest orders ever? | answer_business_question | none |  |  |  |  |
| 12 | A new customer wants a discount on their first order. How much may I give? | search_sales_policy | none | pass |  |  |  |
| 13 | Can Bayview Deli send back a box they already opened? | search_sales_policy | none |  |  |  |  |
| 14 | A customer needs something to clean greasy pans. What can we sell them? | find_products | none |  |  |  |  |
| 15 | I need to enter a new order for Greenleaf Market. | open_order_form | order-form | pass |  |  |  |
| 16 | Prepare the formal sales report for the third quarter of 2026. (**changes**) | generate_sales_report | task-status |  |  |  |  |
| 17 | Is my sales report ready yet? | get_report_status | task-status |  |  |  |  |
| 18 | I uploaded a file of old orders this morning. Did all the rows go in? | get_import_status | none |  |  |  |  |
| 19 | What's new since yesterday? | list_recent_events | none |  |  |  |  |
| 20 | Have we reached this month's sales target? | list_recent_events | none |  |  |  |  |
| 21 | What was in that order I was putting together? | view_draft | none |  |  |  |  |
| 22 | Who in my company can use this, and who is an admin? | list_company_members | none |  |  |  |  |
| 23 | From what amount does an order count as large here? | get_company_settings | none |  |  |  |  |
| 24 | Which company am I connected to right now? | list_my_companies | none |  |  |  |  |
| 25 | Why did our old spreadsheet show two different cities for the same customer? | compare_designs | none |  |  |  |  |
| 26 | Please create this order now, everything is confirmed: Harbor Hardware, 3 packs of Wood screws (100), dated 2026-12-26. (**changes**) | create_order | none |  |  |  |  |
| 27 | Start a draft order for Copper Kettle Cafe with 2 bags of Coffee beans (1 kg). I'll add more later. (**changes**) | add_to_draft | none |  |  |  |  |
| 28 | Invite sam@example.com to our company as a normal member. (**changes**) | invite_member | none |  |  |  |  |
| 29 | Set our monthly sales target to 2,500. (**changes**) | update_company_playbook | none |  |  |  |  |
| 30 | From now on, count an order as large when it is over 300. (**changes**) | update_company_settings | none |  |  |  |  |

## What happened

**Claude (claude.ai), 2026-12-27, signed in as Bob, tool names checked in the server's own log:**

- 1, 6, 10, 12 and 15 passed at the first try, with the chart, the table and the form where one was expected.
- 1: the step 16 connector was still switched on too, and Claude chose step 17.
- 10: Claude called `answer_business_question` twice at the same time.
- 12: Bob's company has no policy document about discounts. Claude searched three times and then said so, and did not invent an amount.
- 15 was asked in the same chat as 12.
