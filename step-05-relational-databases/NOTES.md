# Step 05 notes

**Live server:** https://learn-mcp-step-05.abiha-dev.workers.dev/mcp

In this step my Stockroom MCP server stopped using the KV notes from earlier steps and started answering sales questions from a real database, Neon Postgres.

## From spreadsheet to 3NF

- **Flat sheet (0001):** one row per item sold, with the customer's name, email and city and the product's details repeated on every row. When Lakeside Grocers moved city, only the new rows changed, so the data said they lived in two places.
- **1NF (0002):** one value per cell. A few cells held lists like "Paper towels, Dish soap", so I split them into separate rows. The key is now order number + line number.
- **2NF (0003):** every column must depend on the whole key. Order date and customer belong to the order, not the line, so they moved to their own orders table.
- **3NF (0004):** no column may depend on another non-key column. City belongs to the customer and category belongs to the product, so customers, products and categories got their own tables. This also fixed "Cleaning" being typed two ways.

Result: 5 tables (categories, customers, products, orders, order_items), and each fact lives in one place. One copy is kept on purpose: `order_items.unit_price` is the price at the time of sale, so old orders still add up after a price change.

## ER diagram

Every table carries `org_id` in its keys, so one company's rows can never point at another company's. Claude drew this from migration 0004 and I checked it against the tables.

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "is sold in"

    categories {
        text   org_id      PK
        bigint category_id PK
        text   name
    }
    customers {
        text   org_id      PK
        bigint customer_id PK
        text   name
        text   email
        text   city
    }
    products {
        text    org_id      PK, FK
        bigint  product_id  PK
        text    name
        bigint  category_id FK
        numeric list_price
    }
    orders {
        text   org_id       PK, FK
        bigint order_id     PK
        text   order_number
        bigint customer_id  FK
        date   order_date
    }
    order_items {
        text    org_id     PK, FK
        bigint  order_id   PK, FK
        int     line_no    PK
        bigint  product_id FK
        int     quantity
        numeric unit_price
    }
```

## Reflection

- **What I learned:** how a relational database is designed, how my MCP server reads from it, and what an ER diagram shows.
- **What was hard:** Claude couldn't see my sales data at first. After a few tries I found the causes: a `#` in my Neon password cut the connection string short (I wrote it as `%23`), and my deployed server was pointing at the wrong branch (I fixed it with `wrangler secret put`).
- **What I'll learn next:** Hyperdrive and row-level security.
