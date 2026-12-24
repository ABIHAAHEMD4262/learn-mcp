-- 0013: an order remembers the draft it came from (step 11, prompt 4).
--
-- submit_draft does two things in two places: it saves the order here, then clears the draft in the
-- user's Durable Object. If the connection breaks in between, the user submits again. With the
-- draft's ID on the order, that second submit finds the order that was already saved instead of
-- creating another one.
--
-- NULL for every order that didn't come from a draft: the existing ones, and those from
-- create_order. A unique index allows any number of NULLs, but only one order per draft ID. The
-- index, not the code, is what makes a double order impossible when two submits run at once.
--
-- mcp_connector needs nothing new: 0007 lets it read orders and add rows (INSERT on the whole table
-- covers new columns), and it still can't change or delete one. Row-level security (0008) already
-- covers the table.

ALTER TABLE public.orders
  ADD COLUMN draft_id text CHECK (draft_id <> '' AND length(draft_id) <= 64);

CREATE UNIQUE INDEX orders_draft_id_key ON public.orders (org_id, draft_id);
