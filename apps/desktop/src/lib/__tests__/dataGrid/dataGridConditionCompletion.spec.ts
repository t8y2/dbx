import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { useDataGridConditionEditor } from "@/composables/useDataGridConditionEditor";
import { dataGridConditionColumnOptions, dataGridConditionIdentifierQuote, dataGridFilterColumns } from "@/lib/dataGrid/dataGridConditionCompletion";

function column(name: string, dataType: string) {
  return {
    name,
    data_type: dataType,
    is_nullable: true,
    column_default: null,
    is_primary_key: false,
    extra: null,
  };
}

describe("PostgreSQL WHERE function completion", () => {
  it.each([
    ["lo", 2, "LOWER()", "LOWER()", 6],
    ["id = ex", 7, "EXTRACT()", "id = EXTRACT()", 13],
    ["id IN (ro", 9, "ROUND()", "id IN (ROUND()", 13],
    ["id NOT IN (1, ro", 16, "ROUND()", "id NOT IN (1, ROUND()", 20],
    ["lower(name)", 5, "LOWER()", "LOWER(name)", 5],
    ["no", 2, "NOW()", "NOW()", 5],
  ] as const)("completes %s at %d", async (input, position, functionLabel, expectedValue, expectedCaret) => {
    const value = ref<string>(input);
    const selectionStart = ref<number>(position);
    const selectionEnd = ref<number>(position);
    const editor = useDataGridConditionEditor({ kind: "where", value, selectionStart, selectionEnd, historyScope: {}, databaseType: "postgres", columns: ["id", "rounding"] });
    editor.scheduleSuggestions(value.value);

    await vi.waitFor(() => expect(editor.suggestions.value.map((suggestion) => suggestion.value)).toContain(functionLabel));
    expect(editor.suggestions.value.some((suggestion) => suggestion.kind === "column")).toBe(false);
    expect(editor.highlightedIndex.value).toBe(-1);
    expect(editor.accept(editor.suggestions.value.findIndex((suggestion) => suggestion.value === functionLabel))).toBe(true);
    expect([value.value, selectionStart.value, selectionEnd.value]).toEqual([expectedValue, expectedCaret, expectedCaret]);
  });

  it.each([
    ["where", "mysql", "lo"],
    ["where", "mysql", "id IN (lo"],
    ["orderBy", "postgres", "lo"],
    ["where", "postgres", '"lo'],
    ["where", "postgres", "id = 'lo"],
    ["where", "postgres", "id IN ('lo"],
    ["where", "postgres", "array_a"],
  ] as const)("keeps %s on %s free of function matches for %s", async (kind, databaseType, input) => {
    const value = ref<string>(input);
    const editor = useDataGridConditionEditor({ kind, value, historyScope: {}, databaseType, identifierQuote: '"', columns: ["location"] });
    editor.scheduleSuggestions(value.value);

    await vi.waitFor(() => expect(editor.replacementRange.value).toBeDefined());
    expect(editor.suggestions.value.some((suggestion) => suggestion.value.endsWith("()"))).toBe(false);
  });
});

describe("dataGridConditionColumnOptions", () => {
  it("reuses PostgreSQL completion quoting while preserving display metadata", () => {
    expect(dataGridConditionColumnOptions([{ name: "OrderId", comment: "Mixed case" }, { name: "order", comment: null }, { name: "article", comment: "Safe identifier" }, { name: 'has"quote' }], "postgres")).toEqual([
      { name: "OrderId", comment: "Mixed case", insertText: '"OrderId"' },
      { name: "order", comment: null, insertText: '"order"' },
      { name: "article", comment: "Safe identifier", insertText: "article" },
      { name: 'has"quote', insertText: '"has""quote"' },
    ]);
  });

  it.each(["mysql", "sqlserver"] as const)("keeps existing %s condition insertions unchanged", (databaseType) => {
    expect(dataGridConditionColumnOptions(["OrderId", "order"], databaseType)).toEqual([
      { name: "OrderId", insertText: "OrderId" },
      { name: "order", insertText: "order" },
    ]);
  });

  it.each(["oracle", "oceanbase-oracle", "yashandb", "oscar", "xugu"] as const)("quotes case-sensitive Oracle-family columns for %s while keeping foldable names bare", (databaseType) => {
    expect(dataGridConditionColumnOptions(["Id", "NO", "OrderId", "V$SESSION"], databaseType)).toEqual([
      { name: "Id", insertText: '"Id"' },
      { name: "NO", insertText: "NO" },
      { name: "OrderId", insertText: '"OrderId"' },
      { name: "V$SESSION", insertText: "V$SESSION" },
    ]);
  });

  it("backtick-quotes ClickHouse non-ASCII and keyword columns while keeping plain ASCII bare", () => {
    expect(dataGridConditionColumnOptions(["姓名", "user_id", "final"], "clickhouse")).toEqual([
      { name: "姓名", insertText: "`姓名`" },
      { name: "user_id", insertText: "user_id" },
      { name: "final", insertText: "`final`" },
    ]);
  });

  it("uses the active dialect identifier quote while preserving runtime overrides", () => {
    expect(dataGridConditionIdentifierQuote("postgres")).toBe('"');
    expect(dataGridConditionIdentifierQuote("oracle")).toBe('"');
    expect(dataGridConditionIdentifierQuote("sqlite")).toBe('"');
    expect(dataGridConditionIdentifierQuote("mysql")).toBe("`");
    expect(dataGridConditionIdentifierQuote("kingbase", "`")).toBe("`");
  });
});

describe("dataGridFilterColumns", () => {
  it.each(["ms", "us", "ns"])("adds metadata-less IoTDB Tree Time for %s precision", (precision) => {
    const value = column("value", "DOUBLE");

    expect(
      dataGridFilterColumns({
        databaseType: "iotdb",
        context: "table-data",
        urlParams: "time_zone=Asia%2FShanghai",
        tableColumns: [value],
        resultColumns: ["Time", "value"],
        resultColumnTypes: [`TIMESTAMP(${precision})`, "DOUBLE"],
      }),
    ).toEqual([{ name: "Time" }, { name: "value", columnInfo: value }]);
  });

  it("lets URL params override the same connection-string dialect key", () => {
    const value = column("value", "DOUBLE");

    expect(
      dataGridFilterColumns({
        databaseType: "iotdb",
        context: "table-data",
        connectionString: "jdbc:iotdb://localhost:6667/root.db?sql_dialect=table",
        urlParams: "sql_dialect=tree",
        tableColumns: [value],
        resultColumns: ["Time", "value"],
        resultColumnTypes: ["TIMESTAMP(ms)", "DOUBLE"],
      }),
    ).toEqual([{ name: "Time" }, { name: "value", columnInfo: value }]);
  });

  it("keeps explicit Tree Time metadata exactly once", () => {
    const time = column("Time", "TIMESTAMP");
    const value = column("value", "DOUBLE");

    expect(
      dataGridFilterColumns({
        databaseType: "iotdb",
        context: "table-data",
        urlParams: "sql_dialect=tree",
        tableColumns: [time, value],
        resultColumns: ["Time", "value"],
        resultColumnTypes: ["TIMESTAMP(ms)", "DOUBLE"],
      }),
    ).toEqual([
      { name: "Time", columnInfo: time },
      { name: "value", columnInfo: value },
    ]);
  });

  it.each([{ urlParams: "sql_dialect=table" }, { urlParams: "DIALECT=TABLE" }, { connectionString: "jdbc:iotdb://localhost:6667/root.db?sql_dialect=table" }] as const)("does not synthesize Time for IoTDB Table dialect ($urlParams$connectionString)", (connection) => {
    const value = column("value", "DOUBLE");

    expect(
      dataGridFilterColumns({
        databaseType: "iotdb",
        context: "table-data",
        ...connection,
        tableColumns: [value],
        resultColumns: ["Time", "value"],
        resultColumnTypes: ["TIMESTAMP(ms)", "DOUBLE"],
      }),
    ).toEqual([{ name: "value", columnInfo: value }]);
  });

  it.each([
    { name: "query results", context: "results", databaseType: "iotdb", resultColumns: ["Time", "value"], resultColumnTypes: ["TIMESTAMP(ms)", "DOUBLE"] },
    { name: "non-IoTDB", context: "table-data", databaseType: "mysql", resultColumns: ["Time", "value"], resultColumnTypes: ["TIMESTAMP(ms)", "DOUBLE"] },
    { name: "non-leading Time", context: "table-data", databaseType: "iotdb", resultColumns: ["value", "Time"], resultColumnTypes: ["DOUBLE", "TIMESTAMP(ms)"] },
    { name: "non-canonical time", context: "table-data", databaseType: "iotdb", resultColumns: ["time", "value"], resultColumnTypes: ["TIMESTAMP(ms)", "DOUBLE"] },
    { name: "unqualified timestamp", context: "table-data", databaseType: "iotdb", resultColumns: ["Time", "value"], resultColumnTypes: ["TIMESTAMP", "DOUBLE"] },
  ] as const)("keeps physical candidates unchanged for $name", ({ context, databaseType, resultColumns, resultColumnTypes }) => {
    const value = column("value", "DOUBLE");

    expect(
      dataGridFilterColumns({
        databaseType,
        context,
        tableColumns: [value],
        resultColumns,
        resultColumnTypes,
      }),
    ).toEqual([{ name: "value", columnInfo: value }]);
  });

  it("does not duplicate a case-variant metadata Time column", () => {
    const time = column("time", "TIMESTAMP");
    const value = column("value", "DOUBLE");

    expect(
      dataGridFilterColumns({
        databaseType: "iotdb",
        context: "table-data",
        tableColumns: [time, value],
        resultColumns: ["Time", "value"],
        resultColumnTypes: ["TIMESTAMP(ns)", "DOUBLE"],
      }),
    ).toEqual([
      { name: "time", columnInfo: time },
      { name: "value", columnInfo: value },
    ]);
  });

  it("backfills empty table metadata data_type from resultColumnTypes for ClickHouse Float32 (#16744)", () => {
    const code = column("code", "");

    expect(
      dataGridFilterColumns({
        databaseType: "clickhouse",
        context: "table-data",
        tableColumns: [code],
        resultColumns: ["code"],
        resultColumnTypes: ["Float32"],
      }),
    ).toEqual([{ name: "code", columnInfo: { ...code, data_type: "Float32" } }]);
  });
});
