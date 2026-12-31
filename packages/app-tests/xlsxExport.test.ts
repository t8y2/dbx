import { strict as assert } from "node:assert";
import { crc32 } from "node:zlib";
import { test, vi } from "vitest";
import { buildXlsxWorkbook, buildXlsxWorkbookMulti, buildXlsxWorkbookMultiWithMaxRows } from "../../apps/desktop/src/lib/export/xlsxExport.ts";
import { buildXlsxSqlWorksheet } from "../../apps/desktop/src/lib/export/xlsxSqlSheet.ts";

function readStoredZipEntry(workbook: Uint8Array, entryPath: string): string {
  const view = new DataView(workbook.buffer, workbook.byteOffset, workbook.byteLength);
  let offset = 0;
  while (offset + 30 <= workbook.length && view.getUint32(offset, true) === 0x04034b50) {
    const compressedSize = view.getUint32(offset + 18, true);
    const fileNameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const fileNameStart = offset + 30;
    const dataStart = fileNameStart + fileNameLength + extraLength;
    const fileName = new TextDecoder().decode(workbook.subarray(fileNameStart, fileNameStart + fileNameLength));
    if (fileName === entryPath) return new TextDecoder().decode(workbook.subarray(dataStart, dataStart + compressedSize));
    offset = dataStart + compressedSize;
  }
  throw new Error(`Missing ZIP entry: ${entryPath}`);
}

test("builds an xlsx workbook zip with worksheet data", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "Users",
    columns: ["id", "name", "active"],
    rows: [
      [1, "Ada & Bob", true],
      [2, null, false],
    ],
  });
  const text = new TextDecoder().decode(workbook);

  assert.equal(workbook[0], 0x50);
  assert.equal(workbook[1], 0x4b);
  assert.match(text, /\[Content_Types\]\.xml/);
  assert.match(text, /xl\/worksheets\/sheet1\.xml/);
  assert.match(text, /name="Users"/);
  assert.match(text, /<c r="A2"><v>1<\/v><\/c>/);
  assert.match(text, /Ada &amp; Bob/);
  assert.match(text, /<c r="C2" t="b"><v>1<\/v><\/c>/);
});

test("sanitizes invalid sheet names", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "bad/name:with*chars?and-a-very-long-tail",
    columns: ["value"],
    rows: [["ok"]],
  });
  const text = new TextDecoder().decode(workbook);

  assert.match(text, /name="bad name with chars and-a-very-"/);
});

test("writes MySQL 5.7 numeric strings as numeric cells", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "MySQL 5.7",
    columns: ["nullable_int", "float_value", "double_value", "decimal_value", "bigint_high_precision"],
    columnTypes: ["int(11)", "float", "double", "decimal(18,6)", "bigint(20)"],
    rows: [["42", "123.5", "987654.321", "2800.000000", "9007199254740992"]],
    numericColumnRightAlign: false,
  });
  const text = new TextDecoder().decode(workbook);

  assert.match(text, /<c r="A2" s="3"><v>42<\/v><\/c>/);
  assert.match(text, /<c r="B2" s="3"><v>123\.5<\/v><\/c>/);
  assert.match(text, /<c r="C2" s="3"><v>987654\.321<\/v><\/c>/);
  assert.match(text, /<c r="D2" s="3"><v>2800\.000000<\/v><\/c>/);
  assert.match(text, /<c r="E2" t="inlineStr" s="3"><is><t>9007199254740992<\/t><\/is><\/c>/);
});

test("can write bigint columns as text while retaining other cell types", () => {
  const sheet = {
    columns: ["id", "external_id", "amount", "missing"],
    columnTypes: ["BIGINT(20) UNSIGNED", "Nullable(LowCardinality(UInt64))", "integer", "int8"],
    rows: [[875637000000001, "875637000000002", 42, null]],
  };
  const entry = "xl/worksheets/sheet1.xml";
  const defaultXml = readStoredZipEntry(buildXlsxWorkbook(sheet), entry);
  assert.match(defaultXml, /<c r="A2"[^>]*><v>875637000000001<\/v><\/c>/);
  const textXml = readStoredZipEntry(buildXlsxWorkbook({ ...sheet, bigintAsText: true }), entry);
  assert.match(textXml, /<c r="A2" t="inlineStr"[^>]*><is><t>875637000000001<\/t><\/is><\/c>/);
  assert.match(textXml, /<c r="B2" t="inlineStr"[^>]*><is><t>875637000000002<\/t><\/is><\/c>/);
  assert.match(textXml, /<c r="C2"[^>]*><v>42<\/v><\/c>/);
  assert.match(textXml, /<c r="D2"[^>]*\/>/);
});

test("ignores fractional trailing zeros when checking Excel numeric precision", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "Numeric precision",
    columns: ["reported", "negative_boundary", "safe_boundary", "unsafe_integer", "precise_fraction", "fallback"],
    columnTypes: ["numeric", "numeric", "numeric", "numeric", "numeric", "numeric"],
    rows: [["-100000.0000000000", "-999999999999999.0000", "123456789012345.0000000000", "1234567890123456.0000", "100000.0000000001", "not-a-number"]],
  });
  const text = new TextDecoder().decode(workbook);

  assert.match(text, /<c r="A2" s="2"><v>-100000\.0000000000<\/v><\/c>/);
  assert.match(text, /<c r="B2" s="2"><v>-999999999999999\.0000<\/v><\/c>/);
  assert.match(text, /<c r="C2" s="2"><v>123456789012345\.0000000000<\/v><\/c>/);
  assert.match(text, /<c r="D2" t="inlineStr" s="2"><is><t>1234567890123456\.0000<\/t><\/is><\/c>/);
  assert.match(text, /<c r="E2" t="inlineStr" s="2"><is><t>100000\.0000000001<\/t><\/is><\/c>/);
  assert.match(text, /<c r="F2" t="inlineStr" s="2"><is><t>not-a-number<\/t><\/is><\/c>/);
});

test("builds a result workbook with a separate SQL worksheet", () => {
  const sqlWorksheet = buildXlsxSqlWorksheet([{ sql: "SELECT id, name FROM users WHERE active = true" }]);
  assert.ok(sqlWorksheet);
  const workbook = buildXlsxWorkbookMulti([{ sheetName: "Result", columns: ["id", "name"], rows: [[1, "Ada"]] }, sqlWorksheet]);
  const text = new TextDecoder().decode(workbook);

  assert.match(text, /name="Result"/);
  assert.match(text, /name="SQL"/);
  assert.match(text, /xl\/worksheets\/sheet2\.xml/);
  assert.match(text, /wrapText="1" vertical="top"/);
  assert.match(text, /SELECT id, name FROM users WHERE active = true/);
});

test("omits autoFilter on worksheet when autoFilter is false", () => {
  const sqlWorksheet = buildXlsxSqlWorksheet([{ sql: "SELECT id, name FROM users" }]);
  assert.ok(sqlWorksheet);
  const workbook = buildXlsxWorkbookMulti([
    { sheetName: "Result", columns: ["id", "name"], rows: [[1, "Ada"]], autoFilter: true },
    { ...sqlWorksheet, autoFilter: false },
  ]);
  const sheet1 = readStoredZipEntry(workbook, "xl/worksheets/sheet1.xml");
  const sheet2 = readStoredZipEntry(workbook, "xl/worksheets/sheet2.xml");

  assert.match(sheet1, /<autoFilter ref="A1:B2"\/>/);
  assert.doesNotMatch(sheet2, /<autoFilter/);
});

test("preserves whitespace and line breaks with xml:space in SQL cells", () => {
  const multilineSql = "SELECT id, name\n  FROM users\n WHERE active = true\n ORDER BY id ASC";
  const sqlWorksheet = buildXlsxSqlWorksheet([{ sql: multilineSql }]);
  assert.ok(sqlWorksheet);
  const workbook = buildXlsxWorkbookMulti([
    { sheetName: "Result", columns: ["id"], rows: [[1]] },
    { ...sqlWorksheet, autoFilter: false },
  ]);
  const sheet2 = readStoredZipEntry(workbook, "xl/worksheets/sheet2.xml");

  assert.match(sheet2, /<c r="A2" t="inlineStr" s="4"><is><t xml:space="preserve">SELECT id, name\n  FROM users\n WHERE active = true\n ORDER BY id ASC<\/t><\/is><\/c>/);
});

test("adjusts column width for SQL worksheet based on line lengths", () => {
  const sql = "SELECT id, name, email, department, created_at FROM users WHERE id IN (1, 2, 3)";
  const sqlWorksheet = buildXlsxSqlWorksheet([{ sql }]);
  assert.ok(sqlWorksheet);
  const workbook = buildXlsxWorkbookMulti([sqlWorksheet]);
  const sheet1 = readStoredZipEntry(workbook, "xl/worksheets/sheet1.xml");

  // Header "SQL" (length 3 + 2 = 5) clamped to at least 40; sql length 79 + 2 = 81.
  assert.match(sheet1, /<col min="1" max="1" width="81" customWidth="1"\/>/);
});

test("web in-memory XLSX export splits oversized worksheets", () => {
  const workbook = buildXlsxWorkbookMultiWithMaxRows(
    [
      {
        sheetName: "Result",
        columns: ["id", "name"],
        rows: [
          [1, "row_1"],
          [2, "row_2"],
          [3, "row_3"],
          [4, "row_4"],
          [5, "row_5"],
        ],
      },
    ],
    2,
  );

  const workbookXml = readStoredZipEntry(workbook, "xl/workbook.xml");
  assert.match(workbookXml, /name="Result"/);
  assert.match(workbookXml, /name="Result \(2\)"/);
  assert.match(workbookXml, /name="Result \(3\)"/);

  const sheet1 = readStoredZipEntry(workbook, "xl/worksheets/sheet1.xml");
  const sheet2 = readStoredZipEntry(workbook, "xl/worksheets/sheet2.xml");
  const sheet3 = readStoredZipEntry(workbook, "xl/worksheets/sheet3.xml");
  assert.match(sheet1, /row_1/);
  assert.match(sheet1, /row_2/);
  assert.doesNotMatch(sheet1, /row_3/);
  assert.match(sheet2, /row_3/);
  assert.match(sheet2, /row_4/);
  assert.doesNotMatch(sheet2, /row_5/);
  assert.match(sheet3, /row_5/);
  assert.equal(sheet1.match(/<row r="/g)?.length, 3);
  assert.equal(sheet2.match(/<row r="/g)?.length, 3);
  assert.equal(sheet3.match(/<row r="/g)?.length, 2);
});

test("encodes a wide worksheet incrementally without breaking row boundaries or ZIP checksums", () => {
  const rows = Array.from({ length: 2500 }, (_, i) => [i + 1, `${i + 1} ${"订单&😀".repeat(80)}`]);
  const encode = vi.spyOn(TextEncoder.prototype, "encode");
  let workbook: Uint8Array;
  try {
    workbook = buildXlsxWorkbookMulti([
      { columns: ["id", "name"], rows },
      { columns: ["total"], rows: [[rows.length]] },
    ]);
    const largest = encode.mock.calls.reduce((size, [value]) => Math.max(size, value?.length ?? 0), 0);
    assert.ok(largest <= 512 * 1024, `Encoded a block of ${largest} characters`);
  } finally {
    encode.mockRestore();
  }
  const xml = readStoredZipEntry(workbook, "xl/worksheets/sheet1.xml");
  assert.equal(xml.match(/<row r="/g)?.length, rows.length + 1);
  assert.match(xml, /2500 订单&amp;😀/);
  assert.match(readStoredZipEntry(workbook, "xl/worksheets/sheet2.xml"), /<v>2500<\/v>/);
  const view = new DataView(workbook.buffer, workbook.byteOffset, workbook.byteLength);
  let offset = 0;
  while (view.getUint32(offset, true) === 0x04034b50) {
    const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    const end = start + view.getUint32(offset + 18, true);
    assert.equal(view.getUint32(offset + 14, true), crc32(workbook.subarray(start, end)));
    offset = end;
  }
  assert.equal(view.getUint32(offset, true), 0x02014b50);
});

test.each([
  ["worksheet", [0xffffffff]],
  ["workbook", [0x80000000, 0x80000000]],
] as const)("rejects an oversized %s before allocating a classic ZIP", (_scope, lengths) => {
  const originalEncode = TextEncoder.prototype.encode;
  let seen = 0;
  const encode = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, value) {
    const bytes = originalEncode.call(this, value);
    if (value?.includes("virtual worksheet bytes")) {
      // Simulate multi-GiB encoded output while only allocating the small fixture bytes.
      Object.defineProperty(bytes, "length", { value: lengths[seen++] });
      if (seen === lengths.length) {
        Object.defineProperty(bytes, Symbol.iterator, {
          value: () => {
            throw new Error("An oversized ZIP chunk should be rejected before calculating its checksum");
          },
        });
      }
    }
    return bytes;
  });
  try {
    const sheet = { columns: ["payload"], rows: [["virtual worksheet bytes"]] };
    assert.throws(() => buildXlsxWorkbookMulti(lengths.map(() => sheet)), { name: "RangeError", message: /ZIP size limit/ });
  } finally {
    encode.mockRestore();
  }
});

test("rejects a classic ZIP entry count that requires ZIP64", () => {
  // There are five package metadata entries in addition to the worksheets.
  const sheets = Array.from({ length: 0xffff - 5 }, (_, index) => ({ sheetName: String(index), columns: [], rows: [] }));
  const encode = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(() => {
    throw new Error("The ZIP entry limit should be checked before encoding entries");
  });
  try {
    assert.throws(() => buildXlsxWorkbookMulti(sheets), { name: "RangeError", message: /ZIP entry limit/ });
  } finally {
    encode.mockRestore();
  }
});

test("web in-memory XLSX export handles a realistic large result", () => {
  const rowCount = 20_001;
  const rows = Array.from({ length: rowCount }, (_, index) => [index + 1, `user_${index + 1}`, `user_${index + 1}@example.com`, index % 2 === 0, `note-${String(index + 1).padStart(6, "0")}-${"x".repeat(48)}`]);
  const workbook = buildXlsxWorkbookMultiWithMaxRows([{ sheetName: "Users", columns: ["id", "name", "email", "active", "notes"], rows }], 10_000);

  const workbookXml = readStoredZipEntry(workbook, "xl/workbook.xml");
  assert.equal(workbookXml.match(/<sheet /g)?.length, 3);
  assert.match(workbookXml, /name="Users \(3\)"/);
  assert.match(readStoredZipEntry(workbook, "xl/worksheets/sheet1.xml"), /user_10000@example\.com/);
  assert.match(readStoredZipEntry(workbook, "xl/worksheets/sheet2.xml"), /user_20000@example\.com/);
  const finalSheet = readStoredZipEntry(workbook, "xl/worksheets/sheet3.xml");
  assert.match(finalSheet, /user_20001@example\.com/);
  assert.equal(finalSheet.match(/<row r="/g)?.length, 2);
  assert.ok(workbook.byteLength > 5_000_000);
});

test("maps multiple result statements and splits SQL at the Excel cell limit", () => {
  const bmpPrefix = "x".repeat(32_766);
  const longSql = `${bmpPrefix}😀tail`;
  const worksheet = buildXlsxSqlWorksheet([
    { resultName: "Result 1", sql: "SELECT 1" },
    { resultName: "Result 2", sql: longSql },
  ]);

  assert.ok(worksheet);
  assert.deepEqual(worksheet.columns, ["Result", "SQL"]);
  assert.equal(worksheet.rows.length, 3);
  assert.deepEqual(worksheet.rows[0], ["Result 1", "SELECT 1"]);
  const longSqlRows = worksheet.rows.slice(1);
  assert.ok(longSqlRows.every((row) => String(row[1]).length <= 32_767));
  assert.equal(longSqlRows[0][1], bmpPrefix);
  assert.equal(longSqlRows[1][1], "😀tail");
  assert.equal(longSqlRows.map((row) => row[1]).join(""), longSql);
});

test("numericColumnRightAlign: true applies right-align style to numeric columns", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "Aligned",
    columns: ["amount", "label"],
    columnTypes: ["decimal(10,2)", "varchar(50)"],
    rows: [[1.5, "row"]],
    numericColumnRightAlign: true,
  });
  const text = new TextDecoder().decode(workbook);
  // Numeric column A should have right-align style (s="2")
  assert.match(text, /<c r="A2" s="2"><v>1\.5<\/v><\/c>/);
  // Text column B should NOT have right-align style
  assert.doesNotMatch(text, /<c r="B2"[^>]* s="2"/);
});

test("numericColumnRightAlign: false applies left-align style to numeric columns", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "Disabled",
    columns: ["amount", "label"],
    columnTypes: ["decimal(10,2)", "varchar(50)"],
    rows: [[1.5, "row"]],
    numericColumnRightAlign: false,
  });
  const text = new TextDecoder().decode(workbook);
  // Numeric column should have left-align style (s="3"), not right-align (s="2")
  assert.match(text, /<c r="A2" s="3"><v>1\.5<\/v><\/c>/);
  assert.doesNotMatch(text, /<c r="A2"[^>]* s="2"/);
});

test("numericColumnRightAlign defaults to true when omitted", () => {
  // Backwards compatibility: existing callers that do not pass the flag must
  // keep producing right-aligned numeric cells.
  const workbook = buildXlsxWorkbook({
    sheetName: "Default",
    columns: ["amount", "label"],
    columnTypes: ["decimal(10,2)", "varchar(50)"],
    rows: [[1.5, "row"]],
  });
  const text = new TextDecoder().decode(workbook);
  assert.match(text, /<c r="A2" s="2"><v>1\.5<\/v><\/c>/);
  assert.doesNotMatch(text, /<c r="B2"[^>]* s="2"/);
});

test("numeric right-align style is applied consistently across cross-database numeric types", () => {
  // Ensures the front-end XLSX classifier covers the same cross-database
  // numeric types as the Rust classifier and the grid (ClickHouse wide
  // integers, Oracle/Dameng binary floats, SQL Server internal names, etc.).
  const columnTypes = ["Int16", "Int32", "Int64", "Int128", "UInt256", "Decimal128(18, 2)", "Float16", "BINARY_FLOAT", "BINARY_DOUBLE", "decimaln", "numericn", "intn", "floatn", "moneyn", "smallmoneyn", "varchar(50)"];
  const workbook = buildXlsxWorkbook({
    sheetName: "CrossDb",
    columns: columnTypes.map((t) => t.toLowerCase()),
    columnTypes,
    rows: [columnTypes.map(() => 1)],
    numericColumnRightAlign: true,
  });
  const text = new TextDecoder().decode(workbook);
  const letters = "ABCDEFGHIJKLMNOP";
  columnTypes.slice(0, -1).forEach((_, index) => {
    const ref = `${letters[index]}2`;
    assert.match(text, new RegExp(`<c r="${ref}" s="2"><v>1</v></c>`), `expected right-align style for ${columnTypes[index]}`);
  });
  // Text column (last) must not receive the numeric right-align style.
  assert.doesNotMatch(text, /<c r="P2"[^>]* s="2"/);
});

test("numeric right-align disabled applies left-align style across cross-database numeric types", () => {
  const columnTypes = ["Int16", "Int64", "Int128", "Decimal128(18, 2)", "BINARY_FLOAT", "decimaln", "varchar(50)"];
  const workbook = buildXlsxWorkbook({
    sheetName: "CrossDbDisabled",
    columns: columnTypes.map((t) => t.toLowerCase()),
    columnTypes,
    rows: [columnTypes.map(() => 1)],
    numericColumnRightAlign: false,
  });
  const text = new TextDecoder().decode(workbook);
  // All numeric columns must use left-align (s="3") to override Excel's
  // default right alignment for number cells.
  const letters = "ABCDEFG";
  columnTypes.slice(0, -1).forEach((_, index) => {
    const ref = `${letters[index]}2`;
    assert.match(text, new RegExp(`<c r="${ref}" s="3"><v>1</v></c>`), `expected left-align style for ${columnTypes[index]}`);
  });
  assert.doesNotMatch(text, /s="2"/);
});

test("header comment rows render names on row 1, comments on row 2, data from row 3", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "Comments",
    columns: ["id", "name"],
    columnComments: ["Identifier", null],
    rows: [
      [1, "Ada"],
      [2, "Bob"],
    ],
    headerCommentRows: true,
  });
  const sheet = readStoredZipEntry(workbook, "xl/worksheets/sheet1.xml");

  assert.match(sheet, /ySplit="2" topLeftCell="A3"/);
  assert.match(sheet, /<row r="1"><c r="A1"[^>]*><is><t[^>]*>id<\/t><\/is><\/c><c r="B1"[^>]*><is><t[^>]*>name<\/t><\/is><\/c><\/row>/);
  assert.match(sheet, /<row r="2"><c r="A2"[^>]*><is><t[^>]*>Identifier<\/t><\/is><\/c><c r="B2"[^>]*\/><\/row>/);
  assert.match(sheet, /<c r="A3"><v>1<\/v><\/c>/);
  assert.match(sheet, /<c r="A4"><v>2<\/v><\/c>/);
  assert.doesNotMatch(sheet, /<c r="A1"[^>]*><is><t[^>]*>Identifier<\/t>/);
});

test("header comment rows are skipped when every comment is empty", () => {
  const workbook = buildXlsxWorkbook({
    sheetName: "NoComments",
    columns: ["id"],
    columnComments: [null],
    rows: [[1]],
    headerCommentRows: true,
  });
  const sheet = readStoredZipEntry(workbook, "xl/worksheets/sheet1.xml");

  assert.match(sheet, /ySplit="1" topLeftCell="A2"/);
  assert.match(sheet, /<c r="A2"><v>1<\/v><\/c>/);
  assert.doesNotMatch(sheet, /<row r="2"><c r="A2"[^>]*><is><t[^>]*>/);
});

test("escapes the grid font for both header and data styles", () => {
  const sheet = { sheetName: "Grid", columns: ["id"], rows: [[1]] };
  for (const [font, expected] of [
    [undefined, "Calibri"],
    ["宋体 & Co", "宋体 &amp; Co"],
  ] as const) {
    const workbook = buildXlsxWorkbook(sheet, font);
    const styles = readStoredZipEntry(workbook, "xl/styles.xml");
    assert.equal(styles.split('<name val="' + expected + '"/>').length - 1, 2);
  }
});
