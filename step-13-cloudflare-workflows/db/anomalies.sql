-- The three anomalies of the flat spreadsheet (step 05, prompt 4).
-- Read-only: the insert and delete examples run inside a transaction that ends in ROLLBACK, so
-- nothing is kept. You can paste this file into the Neon console's SQL Editor on step-13-dev.

-- 1. UPDATE ANOMALY: one fact stored on many rows goes out of sync.
-- Lakeside Grocers' city is repeated on every one of its order lines. When the customer moved,
-- only the new rows got "Oakland", so the sheet now gives two answers to "where is Lakeside?".
SELECT customer_name, customer_city, count(*) AS lines, min(order_date) AS first, max(order_date) AS last
FROM staging.flat_sales
WHERE customer_name = 'Lakeside Grocers'
GROUP BY customer_name, customer_city
ORDER BY first;

-- The same problem for a category: one category, typed two ways, splits every total by category.
SELECT category, count(*) AS lines
FROM staging.flat_sales
WHERE lower(category) LIKE 'clean%'
GROUP BY category;

-- 2. INSERT ANOMALY: you can't record a fact until something unrelated exists.
-- Stockroom adds a new product, "Mop bucket", that nobody has bought yet. The sheet only has
-- order lines, so the product can only go in as a fake line with no order, customer or quantity,
-- and that fake line now counts as a sale.
BEGIN;
INSERT INTO staging.flat_sales (line_id, org_id, product_name, category, unit_price)
VALUES (100000, 'demo', 'Mop bucket', 'Cleaning', '14.00');
SELECT count(*) AS order_lines, count(order_number) AS lines_with_an_order
FROM staging.flat_sales;
ROLLBACK;

-- 3. DELETE ANOMALY: removing one fact removes another one with it.
-- Bayview Deli asks us to delete its order history. Its email and city lived only on those
-- order lines, so deleting the orders also deletes the customer: we no longer know who they are.
BEGIN;
DELETE FROM staging.flat_sales WHERE customer_name = 'Bayview Deli';
SELECT count(*) AS rows_that_still_know_bayview_email
FROM staging.flat_sales
WHERE customer_email = 'owner@bayviewdeli.example';
ROLLBACK;
