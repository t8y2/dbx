import { describe, expect, it } from "vitest";
import { DATA_GRID_EXTRACTOR_CONTRACT_VERSION, DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, type DataGridExtractRequest, type DataGridExtractResult } from "@/lib/dataGrid/dataGridCopyExtractor";
import { applySpreadsheetCalculatedColumns, validSpreadsheetCalculatedColumns } from "@/lib/dataGrid/spreadsheetCalculatedColumns";

const request: DataGridExtractRequest = {
  version: DATA_GRID_EXTRACTOR_CONTRACT_VERSION,
  extractor: "tsv",
  columns: ["a", "b", "c", "d", "e"].map((displayName, sourceIndex) => ({ displayName, sourceIndex })),
  selectedColumnIndexes: [0, 1, 2, 3, 4],
  rows: [
    ["one", null, "=D3", "", ""],
    ["two", "", "=D4", null, null],
  ],
  selectionKind: "rows",
  options: DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
};

// Match the Rust TSV writer with minimal quoting and an empty NULL sentinel:
// ordinary formula-looking text is protected, NULL is bare, and empty strings
// are serialized as two quotes (including non-target columns).
const guardedText = 'one\t\t\'=D3\t""\t""\ntwo\t""\t\'=D4\t\t';
const result: DataGridExtractResult = { text: guardedText, mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 2, columnCount: 5 };
const config = { firstRow: "3", rules: '2: =D{row}\n4: =OR(E{row}="bug",E{row}="dev")' };

describe("spreadsheet calculated columns", () => {
  it("generates only explicitly authored formulas for empty placeholders and leaves guarded values unchanged", () => {
    expect(validSpreadsheetCalculatedColumns(config)).toBe(true);
    expect(applySpreadsheetCalculatedColumns(request, result, config)).toBe('one\t=D3\t\'=D3\t=OR(E3="bug",E3="dev")\t""\ntwo\t=D4\t\'=D4\t=OR(E4="bug",E4="dev")\t');
    expect(result.text).toBe(guardedText);
  });

  it.each(["", "2: =SUM(D{row})", "0: =D{row}", "2: =XFE{row}", "2: =D{row}\n2: =E{row}", '2: =OR(E{row}="x",E{row}="y",)', '2: =OR(E{row}="x",E{row}="y\t")'])("rejects an unsupported or invalid rule: %s", (rules) => {
    expect(validSpreadsheetCalculatedColumns({ firstRow: "3", rules })).toBe(false);
  });

  it("supports conjunctions and normalized local references while retaining literal comparison text", () => {
    const rules = { firstRow: "3", rules: '2: =AND(e{row}="缺陷",E{row}="已完成")' };
    expect(applySpreadsheetCalculatedColumns(request, result, rules)).toContain('=AND(E3="缺陷",E3="已完成")');
  });

  it("rejects a quoted empty representation not confirmed by the source value", () => {
    expect(applySpreadsheetCalculatedColumns(request, { ...result, text: result.text.replace("one", '""') }, config)).toBeUndefined();
    expect(applySpreadsheetCalculatedColumns(request, { ...result, text: result.text.replace("one\t\t", 'one\t""\t') }, config)).toBeUndefined();
    expect(applySpreadsheetCalculatedColumns(request, { ...result, text: result.text.replace('two\t""', "two\t") }, config)).toBeUndefined();
  });

  it("does not reinterpret even a user-selected nonempty source value as a formula", () => {
    expect(applySpreadsheetCalculatedColumns(request, result, { firstRow: "3", rules: "3: =D{row}" })).toBeUndefined();
  });

  it("rejects ambiguous output, other formats, nonstandard options, or an out-of-range target", () => {
    expect(applySpreadsheetCalculatedColumns(request, { ...result, text: "one\t\t'=D3\t\nextra\tcell\n" }, config)).toBeUndefined();
    expect(applySpreadsheetCalculatedColumns(request, { ...result, text: result.text.replace("one", '"one"') }, config)).toBeUndefined();
    expect(applySpreadsheetCalculatedColumns({ ...request, extractor: "csv" }, result, config)).toBeUndefined();
    expect(applySpreadsheetCalculatedColumns({ ...request, options: { ...request.options, dsv: { ...request.options.dsv, includeRowHeader: true } } }, result, config)).toBeUndefined();
    expect(applySpreadsheetCalculatedColumns(request, result, { firstRow: "1048576", rules: "2: =D{row}" })).toBeUndefined();
    expect(applySpreadsheetCalculatedColumns(request, result, { firstRow: "3", rules: "6: =D{row}" })).toBeUndefined();
  });
});
