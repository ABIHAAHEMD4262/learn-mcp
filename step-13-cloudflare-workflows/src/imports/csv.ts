// Reads the CSV text given to bulk_import_orders: checks its header and its size, and splits it into
// rows. It does NOT check the rows themselves. A bad date in row 7 shouldn't stop the other 900, so
// each row is checked later by the queue's consumer, which records why it failed.

// The CSV travels inside the tool call, through the model's context, so it has to stay small.
export const MAX_CSV_BYTES = 100_000;
export const MAX_IMPORT_ROWS = 1000;

// The columns, by the names the header must use. unit_price may be left out.
const REQUIRED = ["customer", "order_date", "product", "quantity"] as const;
export const COLUMNS = [...REQUIRED, "unit_price"] as const;
type Column = (typeof COLUMNS)[number];

// The longest value any column accepts is 200 characters. Longer ones are cut one past that, so
// the consumer still sees "too long" but one huge cell can't make a queue message too big.
const CELL_CAP = 201;

// One data row. `row` is its number as a spreadsheet shows it (the header is row 1). The values are
// still plain text. A row with the wrong number of values has `cells: null`.
export type CsvRow = { row: number; cells: Record<Column, string> | null };

// A problem with the file as a whole. The tool shows the message, and nothing is imported.
export class CsvProblem extends Error {}

// Splits CSV text into records, following the usual rules: values may be in double quotes, a quoted
// value may contain commas and line breaks, and "" inside quotes means one quote mark.
function records(text: string): string[][] {
  const out: string[][] = [];
  let record: string[] = [];
  let value = "";
  let quoted = false;
  const endValue = () => {
    record.push(value);
    value = "";
  };
  const endRecord = () => {
    endValue();
    out.push(record);
    record = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') {
        value += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && value.trim() === "") {
      value = "";
      quoted = true;
    } else if (c === ",") endValue();
    else if (c === "\n") endRecord();
    else if (c !== "\r") value += c;
  }
  if (quoted) throw new CsvProblem('A double quote (") is opened but never closed, so the rows can\'t be told apart. Fix the quotes and try again.');
  if (value !== "" || record.length > 0) endRecord();
  return out;
}

// Control characters have no place in a name, date or number, and take six bytes each in a message.
const clean = (value: string) => value.replace(/\p{Cc}+/gu, " ").trim().slice(0, CELL_CAP);

export function readCsv(csv: string): CsvRow[] {
  const bytes = new TextEncoder().encode(csv).length;
  if (bytes > MAX_CSV_BYTES) {
    throw new CsvProblem(`The CSV is too big: ${bytes} bytes, and the limit is ${MAX_CSV_BYTES}. Split the file and import each part on its own, with the header in each.`);
  }
  // Excel often starts a CSV with an invisible byte order mark.
  const [header, ...rest] = records(csv.replace(/^\uFEFF/, ""));
  const names = (header ?? []).map((name) => clean(name).toLowerCase());

  const missing = REQUIRED.filter((name) => !names.includes(name));
  const unknown = names.filter((name) => !(COLUMNS as readonly string[]).includes(name));
  const repeated = names.filter((name, i) => names.indexOf(name) !== i);
  if (missing.length > 0 || unknown.length > 0 || repeated.length > 0) {
    const problems = [
      missing.length > 0 && `missing: ${missing.join(", ")}`,
      unknown.length > 0 && `not known: ${unknown.map((name) => `"${name.slice(0, 40)}"`).slice(0, 10).join(", ")}`,
      repeated.length > 0 && `more than once: ${[...new Set(repeated)].slice(0, 10).join(", ")}`,
    ].filter(Boolean);
    throw new CsvProblem(`The first line must be the header ${COLUMNS.join(",")} (unit_price may be left out, any order, separated by commas). Columns ${problems.join("; ")}.`);
  }

  const rows: CsvRow[] = [];
  rest.forEach((record, i) => {
    // A blank line isn't an order, but it still counts as a row, so the numbers match the spreadsheet.
    if (record.every((value) => value.trim() === "")) return;
    const cell = (name: Column) => clean(record[names.indexOf(name)] ?? "");
    rows.push({
      row: i + 2,
      cells:
        record.length === names.length
          ? { customer: cell("customer"), order_date: cell("order_date"), product: cell("product"), quantity: cell("quantity"), unit_price: cell("unit_price") }
          : null,
    });
  });
  if (rows.length === 0) throw new CsvProblem("The CSV has a header but no orders under it.");
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new CsvProblem(`The CSV has ${rows.length} orders, and one import can have at most ${MAX_IMPORT_ROWS}. Split the file and import each part on its own, with the header in each.`);
  }
  return rows;
}
