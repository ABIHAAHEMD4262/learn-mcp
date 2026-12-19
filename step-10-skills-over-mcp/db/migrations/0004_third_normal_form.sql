-- 0004: third normal form (3NF), the tables the server's tools read (step 05, prompt 5).
--
-- The rule: no column depends on another non-key column; each fact is stored once, in the table
-- it describes.
-- What breaks it in the 2NF tables:
-- - staging.orders_2nf: customer_name and customer_city depend on the customer (customer_email),
--   not on the order. That is exactly how Lakeside Grocers ended up with two cities.
-- - staging.order_lines_2nf: category depends on the product, not on the order line. That is how
--   "Cleaning" got typed two ways.
--
-- The fix: customers, categories and products get their own tables, and orders and order lines
-- point at them by key. Each company's rows are its own: org_id is part of every primary key and
-- every foreign key (book lesson 19.7), so no row can ever point at another company's row.
--
-- Cleaning decisions (a person decides these, not SQL):
-- - A customer is identified by email. Their name and city come from their most recent order,
--   so Lakeside Grocers is in Oakland, where they moved in July.
-- - "cleaning supplies" is the same category as "Cleaning".
-- - A product's list_price is the price on its most recent sale.
--
-- The copy we keep on purpose: order_items.unit_price repeats the product's price, which 3NF
-- would normally forbid. But it is the price at the time of sale, a different fact from today's
-- list price: when Steel shelf bracket went from 4.50 to 4.95, old orders must still total 4.50.

-- IDs come from identity columns (unique across the whole table); org_id is still part of every
-- key, so a lookup by ID alone can never reach another company's row.

CREATE TABLE categories (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (name <> ''),
  email       text   NOT NULL CHECK (email LIKE '%_@_%'),
  city        text   NOT NULL CHECK (city <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  product_id  bigint        GENERATED ALWAYS AS IDENTITY,
  name        text          NOT NULL CHECK (name <> ''),
  category_id bigint        NOT NULL,
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id       text   NOT NULL CHECK (org_id <> ''),
  order_id     bigint GENERATED ALWAYS AS IDENTITY,
  order_number text   NOT NULL CHECK (order_number <> ''),
  customer_id  bigint NOT NULL,
  order_date   date   NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_number),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL,
  order_id   bigint        NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product_id bigint        NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),  -- the copy on purpose, see above
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Indexes for the joins and date ranges the tools run. (Primary keys and UNIQUE constraints
-- already have their own indexes.)
CREATE INDEX orders_by_customer      ON orders (org_id, customer_id);
CREATE INDEX orders_by_date          ON orders (org_id, order_date);
CREATE INDEX order_items_by_product  ON order_items (org_id, product_id);
CREATE INDEX products_by_category    ON products (org_id, category_id);

-- Move the data, one table at a time, each looked up by its natural key.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id,
       CASE WHEN lower(category) = 'cleaning supplies' THEN 'Cleaning' ELSE category END
FROM staging.order_lines_2nf;

INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, lower(customer_email))
       org_id, customer_name, lower(customer_email), customer_city
FROM staging.orders_2nf
ORDER BY org_id, lower(customer_email), order_date DESC, order_number DESC;

INSERT INTO products (org_id, name, category_id, list_price)
SELECT DISTINCT ON (l.org_id, l.product_name)
       l.org_id, l.product_name, c.category_id, l.unit_price
FROM staging.order_lines_2nf l
JOIN staging.orders_2nf o USING (org_id, order_number)
JOIN categories c
  ON c.org_id = l.org_id
 AND c.name = CASE WHEN lower(l.category) = 'cleaning supplies' THEN 'Cleaning' ELSE l.category END
ORDER BY l.org_id, l.product_name, o.order_date DESC, o.order_number DESC;

INSERT INTO orders (org_id, order_number, customer_id, order_date)
SELECT o.org_id, o.order_number, cu.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers cu ON cu.org_id = o.org_id AND cu.email = lower(o.customer_email)
ORDER BY o.org_id, o.order_date, o.order_number;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN orders   o ON o.org_id = l.org_id AND o.order_number = l.order_number
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;
