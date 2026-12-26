Live MCP URL: not deployed yet (added in prompt 6)

# Step 15: MCP Events

## The two events

| Event | When | What it carries |
| --- | --- | --- |
| `order.created` | An order is saved with `create_order` or `submit_draft` | Order number, customer name, total, currency |
| `sales.threshold_reached` | A new order or an import takes a month to the company's sales target | Month, total, target, currency |

The target is the monthly sales target in the company playbook from step 10. An admin changes it with `update_company_playbook`. The rows of an import send no `order.created`, because one file could cause hundreds of events.

## The way of an event

1. The order and its event are saved in **one transaction**. The event goes into the table `event_outbox`. If the order is rolled back, there is no event.
2. Just before the commit, a message goes on the queue with a delay of 6 seconds. It says only "this company may have new events".
3. The queue's consumer reads the new events and makes one message for each subscriber.
4. Each message is one signed call to one app. A slow app delays nobody else, and `create_order` never waits for it.

**Why is the message sent before the commit?** If the server stopped between the commit and the message, nobody would be told about the order. With the message first, that gap is gone. If the order is rolled back, the message finds nothing new.

**What if the queue is down?** The order is still saved. Its event waits in the outbox. It goes out with the company's next event, or when an app renews its subscription.

**What if a message comes twice?** Each event has an ID, and one subscription gets one event once. If our call reached the app but its answer got lost, we call again with the same message ID, so the app can ignore the copy.

## Where the subscriptions live

I had two choices, and I chose **one Durable Object per company**.

| | In each person's `UserState` | One object per company |
| --- | --- | --- |
| Finding the subscribers of an event | Read the list of members, then ask every member's object | One call |
| Whose data is in it | Only that person's | Every member's subscriptions |
| If there are many events | The work is spread over many objects | All the work goes through one object |

An event belongs to the whole company, so finding all its subscribers happens for every event. That is why I chose the company object. The price is that it holds everyone's subscriptions, so each method checks whose subscription it is. A company can have 100 subscriptions and a person 10, so one object is enough.

**The target needs no stored state.** The server works out from the orders whether a month was below the target before and is at the target now. A unique rule in the database allows one event for each month and target, even when two orders come at the same moment.

## Tenant isolation

- The company and the person come from the sign-in token. The events take no arguments, so nobody can ask for another company.
- The outbox has row-level security. The object is named from the company ID.
- Every queue message carries the company and the person.
- **Just before each call** the server checks that the person is still a member. If not, their subscriptions are deleted, and the app gets only a note that it is over.

## Calling an address that someone else chose

- Only `https`, only a name (no IP address), and no local or internal names.
- The server looks up the name before **every** call. All its addresses must be public.
- It never follows a redirect, and it waits at most 5 seconds.
- Before the first event, the address must send back a random text. So nobody can subscribe someone else's website.
- Every call is signed with the app's secret. The secret is never logged.
- The app learns only the kind of a failure, never the other side's answer.

**One gap is left.** The server looks up the name, and then Cloudflare looks it up again for the call. If the name changes between the two, the check could be passed. A Worker can't tell `fetch` which IP address to use, so I can't close this gap here.

## From an event to a chart and a report

An event only says what happened. The skill `sales-event-follow-up` tells the model what to do next.

**Example**

1. I say: "Tell me when we reach this month's sales target, and make the report then."
2. A colleague saves an order. The month goes from 9,600 to 10,150, and the target is 10,000.
3. The event arrives: `{"month": "2026-12", "total": 10150, "threshold": 10000, "currency": "USD"}`.
4. The model tells me the news and calls `get_sales_summary` for December. I see the **sales chart**.
5. The model calls `generate_sales_report` for December. It is the **task** from step 14, and the progress card shows how far it is.
6. An admin approves the report.

**An event is not a request.** Anyone who can save an order can cause an event, and a customer's name is text that somebody typed. So the model may show a chart by itself, because that only reads. It starts a report only if I asked for it before, or if I say yes now. It never approves anything because of an event.

The test `test/event-flow.test.ts` plays this example from the order to the finished report.

## The ways to deliver

- **Poll** (`events/poll`): built. The app asks, and it remembers its own position.
- **Webhook** (`events/subscribe`): built. ChatGPT uses this way.
- **`list_recent_events`**: a normal tool with the same events, for apps that don't know Events. Claude uses this way today.
- **Push** (`events/stream`): not built. It keeps a connection open all the time, and this server answers each request and then forgets it.
