-- 0002: first normal form (1NF) (step 05, prompt 5).
--
-- The rule: every cell holds one value, and there are no repeating groups.
-- What breaks it in staging.flat_sales: five rows hold lists in product_name, unit_price and
-- quantity ("Paper towels (12 pack), Dish soap (1 L)" with "18.00, 3.25" and "2, 4"). You can't
-- total, filter or join on a list. Every column is also text, so "4.50" isn't yet a number.
--
-- The fix: split each list into one row per product, give every row a line number within its
-- order, and type the columns. The key is now (org_id, order_number, line_no): one order line.
-- In every crammed row both products share one category, so category is copied to each part.
--
-- unnest() pads a shorter list with NULL, so a row whose lists don't line up fails a NOT NULL
-- below, and the whole migration rolls back instead of loading a half-split row.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_number   text          NOT NULL,
  line_no        integer       NOT NULL CHECK (line_no > 0),
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_number, line_no)
);

INSERT INTO staging.sales_1nf
SELECT f.org_id,
       f.order_number,
       row_number() OVER (PARTITION BY f.org_id, f.order_number ORDER BY f.line_id, item.pos),
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       item.product_name,
       f.category,
       item.unit_price::numeric(10,2),
       item.quantity::integer
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ', '),
  string_to_array(f.unit_price, ', '),
  string_to_array(f.quantity, ', ')
) WITH ORDINALITY AS item (product_name, unit_price, quantity, pos);
