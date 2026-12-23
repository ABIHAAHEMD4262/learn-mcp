-- 0003: second normal form (2NF) (step 05, prompt 5).
--
-- The rule: in a table with a composite key, every other column depends on the WHOLE key.
-- What breaks it in staging.sales_1nf: the key is (org_id, order_number, line_no), but
-- order_date, customer_name, customer_email and customer_city depend only on the order
-- (org_id, order_number), not on the line. So a 3-line order repeats its date and customer 3 times.
--
-- The fix: move the order-level columns to a table keyed by the order, and keep only the
-- line-level columns (product, price, quantity) on the lines.
--
-- If two lines of one order disagreed about the date or customer, SELECT DISTINCT below would
-- produce two rows for that order, the primary key would refuse the second, and the migration
-- would roll back. So this step also proves every order has exactly one date and one customer.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_number   text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_number)
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_number, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_number text          NOT NULL,
  line_no      integer       NOT NULL CHECK (line_no > 0),
  product_name text          NOT NULL,
  category     text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_number, line_no),
  FOREIGN KEY (org_id, order_number) REFERENCES staging.orders_2nf (org_id, order_number)
);

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_number, line_no, product_name, category, unit_price, quantity
FROM staging.sales_1nf;
