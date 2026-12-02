# Step 00: Readiness check notes

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v26.13.1 |
| npm | 11.20.0 |
| Git | 2.56.1 (works in my terminal) |
| Wrangler | 4.169.1 |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | |
| 2. The terminal | Yes | All four version commands worked. The variable came back empty in a new PowerShell window because it was a temporary variable, only saved in the window that set it. |
| 3. Reading TypeScript | Yes | `checkStock` checks the input first (`quantity` must be a whole number above 0), then asks a stock service with `fetch`, then compares stock on hand with the quantity. (1) 2.5 fails the rule before any request: `{ ok: false, message: "sku and a positive whole quantity are required" }`. (2) `fetch` goes over the internet and takes time; `await` waits for the answer. (3) 404 is outside 200 to 299, so `res.ok` is false: `{ ok: false, message: "Stock service answered 404" }`. |
| 4. HTTP, JSON and APIs | Yes | An HTTP reply has a status code (200 worked, 404 not found), headers (such as the content type) and a body (the data, here JSON). `curl.exe -i` on the repo returned status 200 with `content-type: application/json`; a missing repo would return 404. `Authorization: Bearer <key>` is a header that proves who you are. |
| 5. SQL basics | Yes | The query joins customers to orders, drops orders of 100 or less, then sums each customer's orders. Result: one row, `Karachi Foods \| 500` (order 12 of 50 is removed, so Lahore Traders has nothing left). A primary key identifies a row (`customers.id`); a foreign key points to another table's primary key (`orders.customer_id`). |
| 6. Keeping secrets safe | Yes | `.gitignore` has `.dev.vars`, so Git never uploads it. Locally the Worker reads `NEON_URL` from `.dev.vars`; in production it is set with `wrangler secret put NEON_URL`. If a real key is pushed, rotate it first (new key, cancel the old one), because deleting the commit isn't enough on a public fork. |
| 7. Working with Claude in a Claude project | Yes | Project set up: yes ("FDE MCP Hackathon"). Plan before acting: yes, I asked Claude to tell me the plan first. `/build-mcp-server` shows: yes. Folders and accounts: yes, the project instructions tell Claude never to commit or push. Commits I didn't make: none; the Changes tab shows Claude's edits, and I commit them myself after reviewing. |
