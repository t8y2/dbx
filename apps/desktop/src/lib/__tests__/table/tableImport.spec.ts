import { describe, expect, it } from "vitest";
import {
  autoMapImportColumns,
  buildTableImportParseOptions,
  defaultTableImportEmptyStringAsNull,
  formatTableImportElapsed,
  formatTableImportPreviewCell,
  importDataTypeForDatabase,
  nextTableImportWizardStep,
  previousTableImportWizardStep,
  previewValueForGenerator,
  requiredImportTargetColumns,
  resolveTableImportElapsed,
  suggestDataTypeForGenerator,
  suggestImportTargetDataTypes,
  TABLE_IMPORT_GENERATOR_OPTIONS,
  tableImportProgressPercent,
  validateImportMappings,
} from "@/lib/table/tableImport";

describe("tableImport", () => {
  it("keeps empty fields as empty strings for every source format by default", () => {
    // 导出端默认用 `\N` 表示 NULL，空字段代表空字符串；导入端默认必须与之一致，
    // 否则 DBX 导出的 CSV 再导回时会把 '' 变成 NULL。
    expect(defaultTableImportEmptyStringAsNull("excel")).toBe(false);
    expect(defaultTableImportEmptyStringAsNull("csv")).toBe(false);
    expect(defaultTableImportEmptyStringAsNull("tsv")).toBe(false);
    expect(defaultTableImportEmptyStringAsNull("delimited")).toBe(false);
    expect(defaultTableImportEmptyStringAsNull("json")).toBe(false);
  });

  it("only disables the shared NULL literal when empty fields are treated as NULL", () => {
    const baseSettings = {
      delimiter: ",",
      textEncoding: "auto" as const,
      titleRow: 1,
      dataStartRow: 2,
      lastDataRow: 0,
      trimValues: false,
      jsonShape: "auto" as const,
    };

    const sharedLiteral = buildTableImportParseOptions({ ...baseSettings, format: "csv", emptyStringAsNull: false });
    expect(sharedLiteral.nullLiteral).toBeUndefined();
    expect(sharedLiteral.emptyStringAsNull).toBe(false);

    const legacyEmptyField = buildTableImportParseOptions({ ...baseSettings, format: "csv", emptyStringAsNull: true });
    expect(legacyEmptyField.nullLiteral).toBe("");
    expect(legacyEmptyField.emptyStringAsNull).toBe(true);
  });

  it("passes the decimal separator only for delimited sources", () => {
    const settings = {
      delimiter: ";",
      decimalSeparator: ",",
      textEncoding: "auto" as const,
      titleRow: 1,
      dataStartRow: 2,
      lastDataRow: 0,
      trimValues: false,
      emptyStringAsNull: false,
      jsonShape: "auto" as const,
    };
    expect(buildTableImportParseOptions({ ...settings, format: "delimited" }).decimalSeparator).toBe(",");
    expect(buildTableImportParseOptions({ ...settings, format: "csv" }).decimalSeparator).toBe(",");
    expect(buildTableImportParseOptions({ ...settings, format: "tsv" }).decimalSeparator).toBe(",");
    expect(buildTableImportParseOptions({ ...settings, format: "json" }).decimalSeparator).toBeNull();
  });

  it("formats import elapsed time for progress and terminal summaries", () => {
    expect(formatTableImportElapsed(0)).toBe("0 ms");
    expect(formatTableImportElapsed(999)).toBe("999 ms");
    expect(formatTableImportElapsed(1_250)).toBe("1.3 s");
    expect(formatTableImportElapsed(61_000)).toBe("1m 1s");
    expect(formatTableImportElapsed(59_940)).toBe("59.9 s");
    expect(formatTableImportElapsed(59_960)).toBe("1m 0s");
    expect(formatTableImportElapsed(119_400)).toBe("1m 59s");
    expect(formatTableImportElapsed(119_600)).toBe("2m 0s");
  });

  it("shows SQL current timestamp markers without exposing internal JSON", () => {
    expect(formatTableImportPreviewCell({ $dbxSqlImportExpression: "currentTimestamp" })).toBe("CURRENT_TIMESTAMP");
    expect(formatTableImportPreviewCell({ $dbxSqlImportExpression: "other" })).toBe('{"$dbxSqlImportExpression":"other"}');
    expect(formatTableImportPreviewCell({ value: 1 })).toBe('{"value":1}');
  });

  it("shows SQL hex literal markers as literals", () => {
    expect(formatTableImportPreviewCell({ $dbxSqlImportHexLiteral: "ACED0005" }, null, 0, true)).toBe("X'ACED0005'");
    expect(formatTableImportPreviewCell({ $dbxSqlImportHexLiteral: "" }, null, 0, true)).toBe("X''");
    expect(formatTableImportPreviewCell({ $dbxSqlImportHexLiteral: "ACED…" }, null, 0, true)).toBe("X'ACED…'");
    expect(formatTableImportPreviewCell({ $dbxSqlImportHexLiteral: 1 }, null, 0, true)).toBe('{"$dbxSqlImportHexLiteral":1}');
    expect(formatTableImportPreviewCell("0x41", null, 0, true)).toBe("0x41");
  });

  it("suggests a binary column when any sampled value is a hex literal", () => {
    // 转储常把空 BLOB 写成 ''，不能因为先读到文本就建成 TEXT 列。
    const rows = [
      ["", "0x41"],
      [{ $dbxSqlImportHexLiteral: "ACED" }, "plain"],
      [null, "text"],
    ];
    expect(suggestImportTargetDataTypes(["bytes", "note"], rows, "mysql", true)).toEqual({ bytes: "LONGBLOB", note: "TEXT" });
    expect(suggestImportTargetDataTypes(["bytes"], rows, "goldendb", true)).toEqual({ bytes: "LONGBLOB" });
    expect(suggestImportTargetDataTypes(["bytes"], rows, "starrocks", true)).toEqual({ bytes: "VARBINARY" });
  });

  it("preserves SQL hexadecimal marker-shaped data in JSON imports", () => {
    const value = { $dbxSqlImportHexLiteral: "4142" };
    expect(formatTableImportPreviewCell(value)).toBe(JSON.stringify(value));
    expect(suggestImportTargetDataTypes(["payload"], [[value]], "mysql")).toEqual({ payload: "JSON" });
  });

  it("uses the backend elapsed time as the terminal source of truth", () => {
    expect(resolveTableImportElapsed(1_500, 1_000, false)).toBe(1_500);
    expect(resolveTableImportElapsed(1_500, 2_000, false)).toBe(2_000);
    expect(resolveTableImportElapsed(2_500, 2_000, true)).toBe(2_000);
    expect(resolveTableImportElapsed(2_500, undefined, true)).toBe(2_500);
  });

  it("uses byte progress for unknown totals and reserves 100 for done", () => {
    expect(tableImportProgressPercent({ status: "running", rowsImported: 500, totalRows: 0, totalRowsExact: false, bytesRead: 50, totalBytes: 100 })).toBe(50);
    expect(tableImportProgressPercent({ status: "running", rowsImported: 1000, totalRows: 0, totalRowsExact: false, bytesRead: 100, totalBytes: 100 })).toBe(99);
    expect(tableImportProgressPercent({ status: "done", rowsImported: 1000, totalRows: 1000, totalRowsExact: true })).toBe(100);
    expect(tableImportProgressPercent({ status: "running", phase: "detectingEncoding", rowsImported: 0, totalRows: 1000, totalRowsExact: true, bytesRead: 100, totalBytes: 100 })).toBe(10);
    expect(tableImportProgressPercent({ status: "running", phase: "reading", rowsImported: 0, totalRows: 0, totalRowsExact: false, bytesRead: 0, totalBytes: 100 })).toBe(0);
    expect(tableImportProgressPercent({ status: "running", phase: "writing", rowsImported: 500, totalRows: 1000, totalRowsExact: true, bytesRead: 50, totalBytes: 100 })).toBe(55);
    expect(tableImportProgressPercent({ status: "running", phase: "finalizing", rowsImported: 1000, totalRows: 1000, totalRowsExact: true, bytesRead: 100, totalBytes: 100 })).toBe(99);
  });

  it("auto maps exact and normalized column names", () => {
    expect(autoMapImportColumns(["id", "user name", "ignored"], ["id", "user_name"])).toEqual({
      id: "id",
      "user name": "user_name",
      ignored: "",
    });
  });

  it("maps headerless columns by position even when generated names match a different target", () => {
    expect(autoMapImportColumns(["column_1", "column_2"], ["column_2", "column_1"], "position")).toEqual({ column_1: "column_2", column_2: "column_1" });
  });

  it("falls back to position mapping in auto mode when no column names match", () => {
    expect(autoMapImportColumns(["col_a", "col_b", "col_c"], ["id", "name"])).toEqual({
      col_a: "id",
      col_b: "name",
      col_c: "",
    });
  });

  it("keeps name-only matches when explicitly using name mode", () => {
    expect(autoMapImportColumns(["col_a", "col_b"], ["id", "name"], "name")).toEqual({
      col_a: "",
      col_b: "",
    });
  });

  it("skips excess source columns and leaves excess target columns unmapped", () => {
    expect(autoMapImportColumns(["column_1", "column_2", "column_3"], ["id", "name"], "position")).toEqual({ column_1: "id", column_2: "name", column_3: "" });
    expect(autoMapImportColumns(["column_1"], ["id", "name"], "position")).toEqual({ column_1: "id" });
    expect(autoMapImportColumns(["column_1"], [], "position")).toEqual({ column_1: "" });
  });

  it("rejects empty mappings and duplicate target columns", () => {
    expect(validateImportMappings([])).toEqual({
      valid: false,
      errors: ["No columns mapped for import"],
      duplicateTargets: [],
    });

    const result = validateImportMappings([
      { sourceColumn: "a", targetColumn: "name" },
      { sourceColumn: "b", targetColumn: "NAME" },
    ]);

    expect(result.valid).toBe(false);
    expect(result.duplicateTargets).toEqual(["NAME"]);
    expect(result.errors[0]).toContain("Target column mapped more than once");
  });

  it("rejects empty create-table data types", () => {
    const result = validateImportMappings([{ sourceColumn: "code", targetColumn: "code", targetDataType: "" }]);

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(["Target data type cannot be empty: code"]);
  });

  it("detects unmapped required target columns", () => {
    expect(
      requiredImportTargetColumns(
        [
          { name: "id", is_nullable: false, column_default: null, extra: "auto_increment" },
          { name: "name", is_nullable: false, column_default: null },
          { name: "created_at", is_nullable: false, column_default: "CURRENT_TIMESTAMP" },
        ],
        ["id"],
      ),
    ).toEqual(["name"]);
  });

  it("moves through wizard steps with bounds", () => {
    expect(nextTableImportWizardStep("source")).toBe("options");
    expect(nextTableImportWizardStep("execution")).toBe("execution");
    expect(previousTableImportWizardStep("review")).toBe("mapping");
    expect(previousTableImportWizardStep("source")).toBe("source");
  });

  it("keeps the selected Excel worksheet in execution parse options", () => {
    const baseSettings = {
      delimiter: ",",
      textEncoding: "auto" as const,
      titleRow: 1,
      dataStartRow: 2,
      lastDataRow: 0,
      trimValues: false,
      emptyStringAsNull: true,
      jsonShape: "auto" as const,
    };

    expect(buildTableImportParseOptions({ ...baseSettings, format: "excel", sheetName: "Second" }).sheetName).toBe("Second");
    expect(buildTableImportParseOptions({ ...baseSettings, format: "csv", sheetName: "Second" }).sheetName).toBeNull();
  });

  it("passes the text encoding for SQL script sources like delimited text", () => {
    const settings = {
      delimiter: ",",
      textEncoding: "gbk" as const,
      titleRow: 1,
      dataStartRow: 2,
      lastDataRow: 0,
      trimValues: false,
      emptyStringAsNull: true,
      jsonShape: "auto" as const,
      databaseType: "mysql" as const,
    };

    expect(buildTableImportParseOptions({ ...settings, format: "sql" }).encoding).toBe("gbk");
    expect(buildTableImportParseOptions({ ...settings, format: "sql" }).sqlDialect).toBe("mysql");
    expect(buildTableImportParseOptions({ ...settings, format: "delimited" }).encoding).toBe("gbk");
    expect(buildTableImportParseOptions({ ...settings, format: "delimited" }).sqlDialect).toBeNull();
    expect(buildTableImportParseOptions({ ...settings, format: "excel" }).encoding).toBeNull();
  });

  it("suggests create-table data types from preview rows", () => {
    expect(
      suggestImportTargetDataTypes(
        ["id", "code", "amount", "created_at"],
        [
          ["1001", "00123", "12.5", "2026-07-07 08:15:00"],
          ["1002", "00456", "13.75", "2026-07-07 09:15:00"],
        ],
        "mysql",
      ),
    ).toEqual({
      id: "BIGINT",
      code: "TEXT",
      amount: "DOUBLE",
      created_at: "DATETIME",
    });
  });

  it("keeps Excel numeric text distinct from actual numbers in SQL Server table plans", () => {
    const columns = ["account", "code", "scale", "amount", "created_at"];
    const rows = [
      ["9223372036854775808", "0012", "1.20", 12.5, "2026-07-07 08:15:00"],
      [12, null, "2e4", 5, null],
    ];
    expect(suggestImportTargetDataTypes(columns, rows, "sqlserver", false, true)).toEqual({
      account: "NVARCHAR(MAX)",
      code: "NVARCHAR(MAX)",
      scale: "NVARCHAR(MAX)",
      amount: "FLOAT",
      created_at: "DATETIME2",
    });
    expect(suggestImportTargetDataTypes(["id"], [[42]], "sqlserver", false, true)).toEqual({ id: "BIGINT" });
    expect(suggestImportTargetDataTypes(["id"], [["42"]], "sqlserver")).toEqual({ id: "BIGINT" });
    expect(suggestImportTargetDataTypes(["id"], [["42"]], "mysql", false, true)).toEqual({ id: "BIGINT" });
  });

  it("uses SQL Server FLOAT for inferred decimal columns", () => {
    expect(suggestImportTargetDataTypes(["id", "active", "amount", "created_at", "notes"], [[1001, true, "12.5", "2026-07-07 08:15:00", "invoice"]], "sqlserver")).toEqual({
      id: "BIGINT",
      active: "BIT",
      amount: "FLOAT",
      created_at: "DATETIME2",
      notes: "NVARCHAR(MAX)",
    });
    expect(importDataTypeForDatabase("decimal", "mysql")).toBe("DOUBLE");
    expect(importDataTypeForDatabase("decimal", "postgres")).toBe("DOUBLE PRECISION");
    expect(importDataTypeForDatabase("decimal", "sqlite")).toBe("REAL");
    expect(importDataTypeForDatabase("decimal", "oracle")).toBe("BINARY_DOUBLE");
  });

  it("suggests native Oscar data types including CLOB for text and JSON columns", () => {
    expect(suggestImportTargetDataTypes(["id", "active", "amount", "created_on", "created_at", "notes", "payload"], [[1001, true, "12.5", "2026-07-07", "2026-07-07 08:15:00", "invoice", { nested: true }]], "oscar")).toEqual({
      id: "BIGINT",
      active: "BOOLEAN",
      amount: "DOUBLE",
      created_on: "DATE",
      created_at: "TIMESTAMP",
      notes: "CLOB",
      payload: "CLOB",
    });
    expect(importDataTypeForDatabase("text", "oscar")).toBe("CLOB");
    expect(importDataTypeForDatabase("json", "oscar")).toBe("CLOB");
    expect(suggestDataTypeForGenerator("fixed:abc", "oscar")).toBe("CLOB");
  });

  it("supports auto-generator keys and previews", () => {
    expect(TABLE_IMPORT_GENERATOR_OPTIONS.map((opt) => opt.value)).toEqual(["uuid", "uuid_simple", "current_timestamp", "current_date", "sequence", "fixed"]);

    expect(previewValueForGenerator("uuid")).toBe("<UUID>");
    expect(previewValueForGenerator("uuid_simple")).toBe("<UUID32>");
    expect(previewValueForGenerator("current_timestamp")).toBe("<NOW>");
    expect(previewValueForGenerator("current_date")).toBe("<TODAY>");
    expect(previewValueForGenerator("sequence", 1)).toBe("<SEQ:1>");
    expect(previewValueForGenerator("sequence", 42)).toBe("<SEQ:42>");

    expect(formatTableImportPreviewCell("original", "uuid", 0)).toBe("<UUID>");
    expect(formatTableImportPreviewCell(null, "sequence", 2)).toBe("<SEQ:3>");
  });

  it("previews the fixed value verbatim, including case, hyphens and colons (issue #14503)", () => {
    expect(previewValueForGenerator("fixed:Hello-World")).toBe("Hello-World");
    expect(previewValueForGenerator("fixed:a:b:c")).toBe("a:b:c");
    expect(previewValueForGenerator("fixed:")).toBe("");
    expect(formatTableImportPreviewCell("original", "fixed:42", 0)).toBe("42");
  });

  it("suggests data types for generators by database type", () => {
    expect(suggestDataTypeForGenerator("uuid", "postgres")).toBe("UUID");
    expect(suggestDataTypeForGenerator("uuid", "sqlserver")).toBe("UNIQUEIDENTIFIER");
    expect(suggestDataTypeForGenerator("uuid", "mysql")).toBe("VARCHAR(36)");
    expect(suggestDataTypeForGenerator("uuid_simple", "mysql")).toBe("VARCHAR(32)");
    expect(suggestDataTypeForGenerator("current_timestamp", "mysql")).toBe("DATETIME");
    expect(suggestDataTypeForGenerator("current_timestamp", "postgres")).toBe("TIMESTAMP");
    expect(suggestDataTypeForGenerator("current_date", "postgres")).toBe("DATE");
    expect(suggestDataTypeForGenerator("sequence", "mysql")).toBe("BIGINT");
    expect(suggestDataTypeForGenerator("sequence", "sqlite")).toBe("INTEGER");
  });

  it("suggests integer for integer fixed values and text otherwise", () => {
    expect(suggestDataTypeForGenerator("fixed:42", "mysql")).toBe("BIGINT");
    expect(suggestDataTypeForGenerator("fixed:-7", "sqlite")).toBe("INTEGER");
    expect(suggestDataTypeForGenerator("fixed:abc", "mysql")).toBe("TEXT");
    expect(suggestDataTypeForGenerator("fixed:", "mysql")).toBe("TEXT");
    expect(suggestDataTypeForGenerator("fixed:12.5", "mysql")).toBe("TEXT");
  });
});
