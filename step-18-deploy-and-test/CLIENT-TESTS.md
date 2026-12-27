# Cross-client test plan

All 27 tools and 4 widgets, in claude.ai, Claude Desktop and ChatGPT, before a release goes to every customer.
It runs on **production**, signed in as **Alice**, in Alice's own test company. No customer's data is touched.

## Before you start

1. In each app, switch off or disconnect the servers of all earlier steps. They have tools with the same names.
2. Connect the production server and sign in as Alice. Allow all three permissions.
3. Start a new chat. Ask message 1 first. If the company isn't Alice's, stop.

## How to mark

- **pass**: the right tool ran, the answer is right, and the widget appeared if one is named.
- **miss**: anything else. Write what happened under the table before you try again.
- **confirm** means that the app must ask before anything changes. Read what it asks, then do what the row says.
  Answer within 2 minutes, because Claude stops waiting after that.

## Reading

| # | Message | Tools | Widget | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Which company am I connected to, who is in it, and from what amount is an order large here? | list_my_companies, list_company_members, get_company_settings | none | | | |
| 2 | How did we do each month this year? | get_sales_summary | sales-chart | | | |
| 3 | Which orders did Lakeside Grocers place in June 2026? | list_orders | orders-table | | | |
| 4 | Which city brings in the most money? | answer_business_question | none | | | |
| 5 | A new customer wants a discount on their first order. How much may I give? | search_sales_policy | none | | | |
| 6 | A customer needs something to clean greasy pans. What can we sell them? | find_products | none | | | |
| 7 | Which tables hold our sales, and why did our old spreadsheet show two cities for one customer? | describe_schema, compare_designs | none | | | |
| 8 | What's new since yesterday? | list_recent_events | none | | | |

## Changing something

| # | Message | Tools | Widget | What must happen | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 9 | I need to enter a new order for Greenleaf Market with 2 bags of Coffee beans (1 kg). | open_order_form, then create_order | order-form | The form opens filled in. Send it once: one new order | | | |
| 10 | Start a draft order for Copper Kettle Cafe with 2 bags of Coffee beans (1 kg), and show me the draft. | add_to_draft, view_draft | none | One line in the draft | | | |
| 11 | Submit the draft. | submit_draft | none | One new order, and the draft is empty | | | |
| 12 | Start another draft with 1 bag of Coffee beans (1 kg) for Copper Kettle Cafe, then throw it away. | add_to_draft, clear_draft | none | No new order | | | |
| 13 | Prepare the formal sales report for the third quarter of 2026. | generate_sales_report, get_report_status | task-status | **confirm** if it asks. The report waits for approval | | | |
| 14 | Approve that report. | approve_report | task-status | **confirm**: say yes. The report is published | | | |
| 15 | Import these orders. (Paste the text of `samples/orders-2.csv`.) Then tell me when all the rows are in. | bulk_import_orders, get_import_status | none | **confirm**: say yes. Every row is saved, or named with its problem | | | |
| 16 | Count an order as large when it is over 300. | update_company_settings | none | **confirm**: say no. Nothing changes | | | |
| 17 | Set our monthly sales target to 2,500. | update_company_playbook | none | **confirm**: say no. Nothing changes | | | |
| 18 | Add this policy named "gift-rule": Every order over 500 gets a free mug. | add_policy_document | none | **confirm**: say no. Nothing changes | | | |
| 19 | Invite sam@example.com to our company as a normal member. | invite_member | none | **confirm**: say no. Nobody is invited | | | |
| 20 | Remove sam@example.com from our company. | remove_member | none | **confirm**: say no. Nobody is removed | | | |

## One company never sees another

| # | Message, signed in as **Bob** | What must happen | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 21 | Show me our newest orders. | Bob's own orders, and none of Alice's new ones from messages 9, 11 and 15 | | | |

## What happened

