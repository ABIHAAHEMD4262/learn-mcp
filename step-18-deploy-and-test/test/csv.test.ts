import { describe, expect, it } from "vitest";
import { CsvProblem, MAX_CSV_BYTES, MAX_IMPORT_ROWS, readCsv } from "../src/imports/csv";

// Step 12, prompt 4: reading the CSV. No database and no queue.

const HEADER = "customer,order_date,product,quantity,unit_price";
const problem = (csv: string): string => {
  try {
    readCsv(csv);
  } catch (error) {
    expect(error).toBeInstanceOf(CsvProblem);
    return (error as Error).message;
  }
  return expect.fail("The CSV was accepted.");
};

describe("readCsv", () => {
  it("reads rows, numbered as a spreadsheet shows them", () => {
    expect(readCsv(`${HEADER}\nAcme,2025-01-02,Tea,3,4.50\nBeta,2025-01-03,Rice,1,\n`)).toEqual([
      { row: 2, cells: { customer: "Acme", order_date: "2025-01-02", product: "Tea", quantity: "3", unit_price: "4.50" } },
      { row: 3, cells: { customer: "Beta", order_date: "2025-01-03", product: "Rice", quantity: "1", unit_price: "" } },
    ]);
  });

  it("takes the columns in any order and case, without unit_price, from Windows and Excel files", () => {
    expect(readCsv("\uFEFFQuantity,Product,Customer,Order_Date\r\n2,Tea,Acme,2025-01-02\r\n")).toEqual([
      { row: 2, cells: { customer: "Acme", order_date: "2025-01-02", product: "Tea", quantity: "2", unit_price: "" } },
    ]);
  });

  it("understands quotes, with commas, quote marks and line breaks inside", () => {
    const [row] = readCsv(`${HEADER}\n"Acme, Inc.",2025-01-02,"6"" pan\nblack",1,`);
    expect(row?.cells).toMatchObject({ customer: "Acme, Inc.", product: '6" pan black' });
  });

  it("skips blank lines but still counts them, and marks a row with the wrong number of values", () => {
    const rows = readCsv(`${HEADER}\n\nAcme,2025-01-02,Tea\n,,,,\nBeta,2025-01-03,Rice,1,2`);
    expect(rows.map((r) => [r.row, r.cells === null])).toEqual([[3, true], [5, false]]);
  });

  it("does not judge the rows: a bad date is the consumer's job", () => {
    expect(readCsv(`${HEADER}\nAcme,yesterday,Tea,lots,free`)).toHaveLength(1);
  });

  it("refuses a wrong header, and says what is wrong with it", () => {
    expect(problem("Acme,2025-01-02,Tea,3,4.50")).toContain("missing: customer");
    expect(problem("customer,order_date,product\nAcme,2025-01-02,Tea")).toContain("missing: quantity");
    // A company column is refused, not ignored: the company comes only from the sign-in.
    expect(problem(`${HEADER},company\nAcme,2025-01-02,Tea,3,4.50,Other`)).toContain('not known: "company"');
    expect(problem(`${HEADER},product\nAcme,2025-01-02,Tea,3,4.50,Tea`)).toContain("more than once: product");
  });

  it("refuses a file with no orders, an open quote, too many rows or too many bytes", () => {
    expect(problem(HEADER)).toContain("no orders");
    expect(problem(`${HEADER}\n"Acme,2025-01-02,Tea,3,`)).toContain("double quote");
    const line = "A,2025-01-02,T,1,\n";
    expect(readCsv(`${HEADER}\n${line.repeat(MAX_IMPORT_ROWS)}`)).toHaveLength(MAX_IMPORT_ROWS);
    expect(problem(`${HEADER}\n${line.repeat(MAX_IMPORT_ROWS + 1)}`)).toContain("at most 1000");
    // Bytes, not characters: each of these letters takes 3 bytes.
    expect(problem(`${HEADER}\n${"ക".repeat(MAX_CSV_BYTES / 3 + 1)}`)).toContain("too big");
  });

  it("cuts a huge value short, so it can't make a queue message too big", () => {
    const [row] = readCsv(`${HEADER}\n${"x".repeat(50_000)},2025-01-02,Tea,1,`);
    expect(row?.cells?.customer).toHaveLength(201);
  });
});
