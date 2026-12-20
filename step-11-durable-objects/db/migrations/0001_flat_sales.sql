-- 0001: the flat sales spreadsheet, loaded as it arrived (step 05, prompt 4).
--
-- Stockroom's customer exported a year of sales as one sheet: one row per order line, with the
-- customer's name, email and city and the product's name, category and price repeated on every
-- row. We load it untouched into its own schema, `staging`, so the messy copy never mixes with
-- the clean tables that later migrations build from it.
--
-- Like a real export, every column is text except the date, and the sheet has problems on purpose:
-- - a customer who moved: Lakeside Grocers' rows say Sacramento before July and Oakland after,
--   because only new rows got the new city (the update anomaly);
-- - a category typed two ways: some Cleaning rows say "cleaning supplies";
-- - a few rows with several products in one cell, like "Paper towels, Dish soap" (breaks 1NF);
-- - a price rise: Steel shelf bracket goes from 4.50 to 4.95 on 1 September (a real change,
--   which is why order lines will keep the price at the time of sale).
--
-- The data is generated from fixed rules, not random(), so every branch gets exactly the same rows.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  line_id        integer PRIMARY KEY,  -- the spreadsheet's row number
  org_id         text    NOT NULL,     -- the company that owns the sheet ('demo' for the sample)
  order_number   text,
  order_date     date,
  customer_name  text,
  customer_email text,
  customer_city  text,
  product_name   text,                 -- sometimes several names: "A, B"
  category       text,
  unit_price     text,                 -- sometimes several prices: "4.50, 3.25"
  quantity       text                  -- sometimes several quantities: "2, 1"
);

WITH
customers (c, name, email, city) AS (
  VALUES
    (1,  'Harbor Hardware',       'orders@harborhardware.example',  'Portland'),
    (2,  'Greenleaf Market',      'buying@greenleaf.example',       'Seattle'),
    (3,  'Lakeside Grocers',      'hello@lakesidegrocers.example',  'Sacramento'),
    (4,  'Pinecrest Supply Co.',  'ap@pinecrest.example',           'Boise'),
    (5,  'Riverbend Pharmacy',    'store@riverbend.example',        'Spokane'),
    (6,  'Summit Outfitters',     'purchasing@summit.example',      'Denver'),
    (7,  'Bayview Deli',          'owner@bayviewdeli.example',      'San Diego'),
    (8,  'Northgate Office Mart', 'supplies@northgate.example',     'Salt Lake City'),
    (9,  'Copper Kettle Cafe',    'kitchen@copperkettle.example',   'Tucson'),
    (10, 'Westfield Home Goods',  'orders@westfieldhome.example',   'Reno')
),
products (p, name, category, price) AS (
  VALUES
    (1,  'Paper towels (12 pack)', 'Cleaning',    18.00),
    (2,  'Dish soap (1 L)',        'Cleaning',     3.25),
    (3,  'All-purpose cleaner',    'Cleaning',     4.75),
    (4,  'Steel shelf bracket',    'Hardware',     4.50),
    (5,  'Wood screws (100)',      'Hardware',     6.80),
    (6,  'LED bulb (4 pack)',      'Hardware',    11.40),
    (7,  'Printer paper (ream)',   'Office',       7.99),
    (8,  'Ballpoint pens (12)',    'Office',       5.20),
    (9,  'Shipping labels (100)',  'Office',       9.60),
    (10, 'Coffee beans (1 kg)',    'Pantry',      21.50),
    (11, 'Cane sugar (2 kg)',      'Pantry',       4.10),
    (12, 'Paper cups (50)',        'Pantry',       6.30)
),
-- 260 orders spread evenly across 2026, each for one customer, with 1 to 3 lines.
orders AS (
  SELECT n,
         'SO-' || lpad(n::text, 5, '0')                 AS order_number,
         date '2026-01-02' + ((n - 1) * 362 / 260)      AS order_date,
         ((n * 7) % 10) + 1                             AS c,
         1 + (n % 3)                                    AS line_count
  FROM generate_series(1, 260) AS n
),
lines AS (
  SELECT o.*, k,
         ((o.n * 5 + k * 3) % 12) + 1 AS p,
         1 + ((o.n + k * 11) % 9)     AS qty
  FROM orders o
  CROSS JOIN LATERAL generate_series(1, o.line_count) AS k
),
flat AS (
  SELECT l.order_number, l.order_date, l.k,
         cu.name  AS customer_name,
         cu.email AS customer_email,
         -- The customer who moved: only rows typed after the move got the new city.
         CASE WHEN cu.c = 3 AND l.order_date >= date '2026-07-01' THEN 'Oakland' ELSE cu.city END AS customer_city,
         pr.name AS product_name,
         -- The same category typed two ways.
         CASE WHEN pr.category = 'Cleaning' AND l.n % 4 = 0 THEN 'cleaning supplies' ELSE pr.category END AS category,
         -- The price rise on 1 September.
         to_char(CASE WHEN pr.p = 4 AND l.order_date >= date '2026-09-01' THEN 4.95 ELSE pr.price END, 'FM9990.00') AS unit_price,
         l.qty::text AS quantity
  FROM lines l
  JOIN customers cu ON cu.c = l.c
  JOIN products  pr ON pr.p = l.p
)
INSERT INTO staging.flat_sales
  (line_id, org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT row_number() OVER (ORDER BY order_number, k), 'demo', order_number, order_date,
       customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
FROM flat;

-- Five orders where whoever typed the sheet put two products in one row instead of two rows.
-- Each replaces that order's lines with a single row holding lists in three cells.
WITH crammed (order_number, product_name, category, unit_price, quantity) AS (
  VALUES
    ('SO-00030', 'Paper towels (12 pack), Dish soap (1 L)',   'Cleaning', '18.00, 3.25', '2, 4'),
    ('SO-00090', 'Wood screws (100), Steel shelf bracket',    'Hardware', '6.80, 4.50',  '3, 10'),
    ('SO-00150', 'Printer paper (ream), Ballpoint pens (12)', 'Office',   '7.99, 5.20',  '5, 2'),
    ('SO-00210', 'Coffee beans (1 kg), Paper cups (50)',      'Pantry',   '21.50, 6.30', '1, 3'),
    ('SO-00240', 'LED bulb (4 pack), Wood screws (100)',      'Hardware', '11.40, 6.80', '2, 1')
),
kept AS (
  -- Keep the first line of each crammed order and delete the rest.
  DELETE FROM staging.flat_sales f
  USING crammed c
  WHERE f.order_number = c.order_number
    AND f.line_id <> (SELECT min(line_id) FROM staging.flat_sales WHERE order_number = c.order_number)
  RETURNING f.line_id
)
UPDATE staging.flat_sales f
SET product_name = c.product_name, category = c.category, unit_price = c.unit_price, quantity = c.quantity
FROM crammed c
WHERE f.order_number = c.order_number;
