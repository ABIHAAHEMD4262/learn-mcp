// The reads behind open_order_form (step 09): the company's customers and products, so the
// OrderForm widget can offer them as choices instead of making the user type exact names.
//
// $1 is always the caller's company, from the verified token, and row-level security adds the same
// filter again. Each query asks for one row more than FORM_CAP, so the tool can say when the list
// was cut short (and the user can still type an exact name to the model instead).

export const FORM_CAP = 200;

export type FormCustomer = { name: string; email: string; city: string };
export type FormProduct = { name: string; category: string; listPrice: number };

export const FORM_CUSTOMERS_SQL = `
  SELECT name, email, city
  FROM customers
  WHERE org_id = $1
  ORDER BY name, email
  LIMIT ${FORM_CAP + 1}`;

export const FORM_PRODUCTS_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS "listPrice"
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1
  ORDER BY p.name
  LIMIT ${FORM_CAP + 1}`;
