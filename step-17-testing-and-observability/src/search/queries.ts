// The fixed, reviewed SQL for search by meaning (book lessons 19.13 and 19.14). The tools run it
// through forTenant(), so row-level security already limits it to the caller's company; each
// query also says WHERE org_id = $1, the second guard every company query here has.
//
// $2 is the question's embedding in pgvector's text form, cast with ::vector. $3 is the model
// that made it: only rows embedded by the SAME model are compared, because distances between
// two models' vectors mean nothing (src/search/embed.ts).
//
// <=> is pgvector's cosine distance: 0 means the same direction, 2 the opposite. Similarity is
// 1 - distance, so 1 is a perfect match. ORDER BY the distance itself (not the similarity) is
// what lets the HNSW indexes from db/migrations/0011 be used, once a table is big enough for
// Postgres to prefer them (npm run db:explain shows the plan).

export const POLICY_SEARCH_SQL = `
  SELECT p.document_id,
         d.title,
         p.line,
         p.content,
         (1 - (p.embedding <=> $2::vector))::float8 AS similarity
  FROM policy_passages p
  JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1
    AND p.embedding_model = $3
  ORDER BY p.embedding <=> $2::vector
  LIMIT $4`;

export type PassageRow = { document_id: string; title: string; line: number; content: string; similarity: number };

export const PRODUCT_SEARCH_SQL = `
  SELECT p.name,
         c.name AS category,
         p.list_price::float8 AS list_price,
         p.description,
         (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1
    AND p.description_model = $3
  ORDER BY p.description_embedding <=> $2::vector
  LIMIT $4`;

export type ProductRow = { name: string; category: string; list_price: number; description: string; similarity: number };

// Rounds a similarity for people and the model: three decimals are plenty to compare matches.
export const round3 = (n: number) => Math.round(n * 1000) / 1000;

// add_policy_document (prompt 6): replace one document in ONE transaction. Deleting the document
// deletes its old passages too (ON DELETE CASCADE), so a rule removed from the text disappears.
export const DELETE_DOCUMENT_SQL = `
  DELETE FROM policy_documents
  WHERE org_id = $1 AND document_id = $2
  RETURNING document_id`;

// What add_policy_document would replace, so its question can say so.
export const COUNT_RULES_SQL = `
  SELECT d.title, count(p.line)::int AS rules
  FROM policy_documents d
  LEFT JOIN policy_passages p ON p.org_id = d.org_id AND p.document_id = d.document_id
  WHERE d.org_id = $1 AND d.document_id = $2
  GROUP BY d.title`;

export const INSERT_DOCUMENT_SQL = `
  INSERT INTO policy_documents (org_id, document_id, title)
  VALUES ($1, $2, $3)`;

// All passages in one statement: three parallel arrays, unnested into rows. Each embedding is
// pgvector's text form, cast to vector(1024), which refuses any other size.
export const INSERT_PASSAGES_SQL = `
  INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
  SELECT $1, $2, t.line, t.content, t.embedding::vector, $3
  FROM unnest($4::int[], $5::text[], $6::text[]) AS t(line, content, embedding)`;
