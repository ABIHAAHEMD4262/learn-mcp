// The reviewed queries behind the sales tools. Each one is a fixed SQL query
// that a person wrote and reviewed. The model only picks a question by name and fills in a date
// range and a limit; it can never change the SQL.
//
// Parameters, always in this order:
//   $1 = the caller's company (org_id), from the verified token, never from tool input
//   $2 = first day (inclusive) or NULL,  $3 = last day (inclusive) or NULL
//   $4 = the row limit, only for questions where usesLimit is true
//
// Every query is one complete string with no pieces pasted in, so what you read here is exactly
// what runs. Every query has a LIMIT: ranked questions use the caller's limit ($4, at most 20),
// the others a fixed LIMIT 101, so the tool can return 100 rows and say when there were more
// (ROW_CAP below). The repeated join and date filter are written out in each query on purpose.
//
// Postgres's date type accepts '-infinity' and 'infinity', so an open end of the range is
// just COALESCE($2::date, '-infinity'). Money is summed as numeric (exact) and only turned into
// a JSON number (float8) at the end, after rounding to cents.

// The most rows a question without a caller's limit returns. Its SQL asks for one more, to tell.
export const ROW_CAP = 100;

export type Row = Record<string, string | number | null>;

export type Question = {
  title: string;
  // One line, for the tool description: what the question answers.
  about: string;
  usesLimit: boolean;
  sql: string;
};

// The first three belong to get_sales_summary only, and average_order_value also gives it its totals. The rest
// are the questions of answer_business_question. So each question has one tool (step 17, evals/tool-review.md).
export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    about: "revenue and number of orders for each month",
    usesLimit: false,
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      GROUP BY 1
      ORDER BY 1
      LIMIT 101`,
  },
  top_products: {
    title: "Top products by revenue",
    about: "the products that brought in the most money",
    usesLimit: true,
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int AS units,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      GROUP BY p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    about: "the customers who spent the most",
    usesLimit: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      GROUP BY cu.name, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    about: "revenue and units sold for each product category",
    usesLimit: false,
    sql: `
      SELECT c.name AS category,
             sum(i.quantity)::int AS units,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      GROUP BY c.name
      ORDER BY revenue DESC, category
      LIMIT 101`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    about: "revenue and customers for each city customers are in",
    usesLimit: false,
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      GROUP BY cu.city
      ORDER BY revenue DESC, city
      LIMIT 101`,
  },
  average_order_value: {
    title: "Average order value",
    about: "the number of orders, total revenue and the average order's value",
    usesLimit: false,
    sql: `
      SELECT count(DISTINCT o.order_id)::int AS orders,
             COALESCE(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue,
             COALESCE(round(sum(i.quantity * i.unit_price) / NULLIF(count(DISTINCT o.order_id), 0), 2), 0)::float8
               AS average_order_value
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      LIMIT 101`,
  },
  largest_orders: {
    title: "Largest orders",
    about: "the biggest single orders by total",
    usesLimit: true,
    sql: `
      SELECT o.order_number, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer,
             count(*)::int AS lines,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS total
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      GROUP BY o.order_id, o.order_number, o.order_date, cu.name
      ORDER BY total DESC, o.order_number
      LIMIT $4`,
  },
  slow_movers: {
    title: "Slowest-selling products",
    about: "the products that sold the fewest units, including any that didn't sell at all",
    usesLimit: true,
    sql: `
      SELECT p.name AS product,
             COALESCE(sum(s.quantity), 0)::int AS units,
             COALESCE(round(sum(s.quantity * s.unit_price), 2), 0)::float8 AS revenue
      FROM products p
      LEFT JOIN (
        SELECT i.org_id, i.product_id, i.quantity, i.unit_price
        FROM orders o
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      ) s ON s.org_id = p.org_id AND s.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.name
      ORDER BY units, product
      LIMIT $4`,
  },
  inactive_customers: {
    title: "Customers with no orders in the period",
    about: "customers who didn't order in the period, with their last order date ever",
    usesLimit: false,
    sql: `
      SELECT cu.name AS customer, cu.city,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order_date
      FROM customers cu
      LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city
      HAVING count(o.order_id) FILTER (
               WHERE o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
             ) = 0
      ORDER BY last_order_date NULLS FIRST, customer
      LIMIT 101`,
  },
  price_changes: {
    title: "Sales at a price other than today's list price",
    about: "products sold at a price different from their current list price (the price at the time of sale, kept on each order line)",
    usesLimit: false,
    sql: `
      SELECT p.name AS product,
             p.list_price::float8 AS list_price,
             i.unit_price::float8 AS sold_at,
             count(*)::int AS lines,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_sold,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_sold
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE o.org_id = $1
        AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
        AND i.unit_price <> p.list_price
      GROUP BY p.name, p.list_price, i.unit_price
      ORDER BY product, first_sold
      LIMIT 101`,
  },
} as const satisfies Record<string, Question>;

export const QUESTION_NAMES = [
  "revenue_by_category", "revenue_by_city", "average_order_value", "largest_orders", "slow_movers", "inactive_customers", "price_changes",
] as const satisfies (keyof typeof QUESTIONS)[];
export type QuestionName = (typeof QUESTION_NAMES)[number];
