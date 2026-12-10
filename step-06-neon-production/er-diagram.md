# Step 05 ER diagram (3NF sales schema)

The five business tables created by `db/migrations/0004_third_normal_form.sql`. Every row belongs to one company (`org_id`), and `org_id` is part of every primary and foreign key, so no row can point at another company's row.

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "is sold in"

    categories {
        text   org_id      PK
        bigint category_id PK
        text   name        "unique per company"
    }
    customers {
        text   org_id      PK
        bigint customer_id PK
        text   name
        text   email       "unique per company"
        text   city
    }
    products {
        text    org_id      PK, FK
        bigint  product_id  PK
        text    name        "unique per company"
        bigint  category_id FK
        numeric list_price
    }
    orders {
        text   org_id       PK, FK
        bigint order_id     PK
        text   order_number "unique per company"
        bigint customer_id  FK
        date   order_date
    }
    order_items {
        text    org_id     PK, FK
        bigint  order_id   PK, FK
        int     line_no    PK
        bigint  product_id FK
        int     quantity
        numeric unit_price "price at time of sale (kept on purpose)"
    }
```

How to read it:

- `||--o{` means one row on the left has zero or more rows on the right (a category can have no products yet).
- `||--|{` means one or more: every order has at least one line.
- PK is part of the primary key; FK points at another table.
- `order_items.unit_price` repeats the product's price on purpose: it is the price at the time of sale, so old orders keep their totals when `list_price` changes.
