# Review of the whole tool set (step 17, prompt 4)

At the time of this review: 28 tools, about 34,000 characters of names, descriptions and schemas that the
model reads in every chat.
Each proposal is a suggestion. Abiha decides each one.

## What the eval showed (2026-12-27, first run: 28 of 30)

| # | Question | Expected | What Claude did first | What it means |
| --- | --- | --- | --- | --- |
| 16 | Prepare the formal sales report for the third quarter of 2026. | generate_sales_report | get_company_settings | It checked the fiscal year first, because "third quarter" depends on it. A careful step. |
| 27 | Start a draft order for Copper Kettle Cafe... | add_to_draft | view_draft, find_products, list_orders | The description says to use exact names, so it looked them up first. A careful step. |

The script looks only at Claude's first turn, so it cannot see whether the right tool comes next. Both stay
marked as misses, and both are checked by hand in the apps (`manual.md`).

Claude also called `get_company_settings` beside the right tool in many questions, only to learn the currency.
That is a second call for a word the first answer could have held.

## Tools that can be confused

| Tools | Why | Proposal | Decision (Abiha's) |
| --- | --- | --- | --- |
| start_sales_report, generate_sales_report | Both start the same report. The first one's own description says to prefer the second. | **Remove** start_sales_report | Yes (2026-12-27) |
| get_sales_summary, answer_business_question | Revenue by month, top products and best customers are in both, so one question has two right tools. | **Narrow** answer_business_question: take those three out | Yes (2026-12-27) |
| describe_schema, compare_designs | Both descriptions say "why the database is designed this way". | **Reword** describe_schema: structure only, and send the "why" to compare_designs | Yes (2026-12-27) |
| list_orders, get_sales_summary, answer_business_question and get_company_settings | Sales answers do not say their currency, so Claude asks for the settings too. | **Change** the answers: include the currency | Yes (2026-12-27) |
| create_order, open_order_form, add_to_draft, submit_draft | Four ways towards one order, but for different moments: all is known, something is missing, over several messages, the draft is ready. Each description names the others. The eval chose right in 26 and 15. | Keep | No change proposed |
| list_orders, list_recent_events | Both show new orders. One searches, the other gives news. "What's new" used both, which does no harm. | Keep | No change proposed |
| list_company_members, list_my_companies | The names are close, but one is about people and the other about companies. | Keep | No change proposed |
| get_company_settings, update_company_playbook | Settings and playbook are two places for company rules. The eval chose right in 29 and 30. | Keep | No change proposed |
