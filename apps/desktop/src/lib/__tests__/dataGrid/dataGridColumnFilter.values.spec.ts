import { describe, expect, it, vi } from "vitest";
import { ref, computed } from "vue";
import { useDataGridColumnFilters, type UseDataGridColumnFiltersOptions } from "@/composables/useDataGridColumnFilters";
import { buildDataGridColumnValuesFilterCondition } from "@/lib/dataGrid/dataGridSql";
vi.mock("@/lib/dataGrid/dataGridSql", () => ({ buildDataGridColumnValuesFilterCondition: vi.fn(async () => "condition") }));
vi.mock("@/composables/useDataGridDistinctValueLoader", () => ({
  DATA_GRID_DISTINCT_VALUE_DEFAULT_LIMIT: 1000,
  useDataGridDistinctValueLoader: () => ({ options: ref([]), reset: vi.fn(), schedule: vi.fn() }),
}));
import { initialFilterSuggestionValues, filterLiteralColumn, filterModeIsSupportedForDatabase, filterModeNeedsValue, filterModeUsesList, filterModeUsesRange, formatFilterRawValue, formatFilterRawValues, parseFilterValue, parseFilterValues } from "@/lib/dataGrid/dataGridColumnFilter";
import { dataGridDistinctValueKey, dataGridNullSuggestionFilterMode, toggleAllDataGridDistinctValueOptions } from "@/lib/dataGrid/dataGridDistinctValueSuggestions";
import type { DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";

describe("data grid filter candidate value serialization", () => {
  it("can explicitly treat numeric-looking scalar, range and list inputs as strings", () => {
    const rule = { columnName: "code" };
    expect(parseFilterValue("1", filterLiteralColumn(rule))).toBe(1);
    const catalog = { name: "code", is_nullable: false, data_type: "int" };
    for (const column of [undefined, catalog]) {
      const info = filterLiteralColumn({ ...rule, valueType: "string" }, column);
      expect(info?.data_type).toBe("text");
      expect(parseFilterValue("1", info)).toBe("1");
      expect(parseFilterValues("1,001,9007199254740993,null,'null'", info)).toEqual(["1", "001", "9007199254740993", null, "null"]);
      expect(filterLiteralColumn(rule, column)).toBe(column);
    }
    expect(catalog.data_type).toBe("int");
  });

  it("reopens a string IN draft with the same selected keys as the catalog candidates", () => {
    const rule = { columnName: "code", valueType: "string", mode: "in", rawValue: "1, 001, null, 'null'" } as const;
    const column = { name: "code", is_nullable: true, data_type: "int" };
    const selected = initialFilterSuggestionValues(rule, column, "mysql");
    expect(selected.get(dataGridDistinctValueKey(1, column))).toBe("1");
    expect(selected.get(dataGridDistinctValueKey("001", column))).toBe("001");
    expect(selected.get(dataGridDistinctValueKey(null, column))).toBeNull();
    expect(selected.get(dataGridDistinctValueKey("null", column))).toBe("null");
    const flag = { ...column, data_type: "boolean" };
    expect(initialFilterSuggestionValues({ ...rule, rawValue: "true" }, flag, "postgres").get(dataGridDistinctValueKey(true, flag))).toBe("true");
  });

  it("keeps simple single values readable and quotes surrounding whitespace", () => {
    expect(formatFilterRawValue("active")).toBe("active");
    const raw = formatFilterRawValue(" active ");
    expect(raw).toBe("' active '");
    expect(parseFilterValue(raw)).toBe(" active ");
    expect(parseFilterValue(formatFilterRawValue("'quoted'"))).toBe("'quoted'");
  });

  it("round-trips commas, newlines, quotes, and the literal string null in lists", () => {
    const values = ["north,east", "line 1\nline 2", "O'Brien", "null", " Alice ", "'quoted'", ""];
    expect(parseFilterValues(formatFilterRawValues(values))).toEqual(values);
  });

  it("keeps exact decimal filter literals as text for lossless SQL generation", () => {
    const value = "9007199254740993.123456789012";
    expect(parseFilterValue(value, { data_type: "NUMBER(38,12)" }, "oceanbase-oracle")).toBe(value);
    expect(parseFilterValues(`'${value}', '${value}1'`, { data_type: "NUMBER(38,12)" }, "oceanbase-oracle")).toEqual([value, `${value}1`]);
  });

  it("preserves exact numeric spelling for ClickHouse Float32 and BFloat16 columns (#16744)", () => {
    for (const dataType of ["Float32", "Nullable(Float32)", "LowCardinality(Nullable(Float32))", "BFloat16", "Nullable(BFloat16)"]) {
      expect(parseFilterValue("0.000001", { data_type: dataType }, "clickhouse"), dataType).toBe("0.000001");
      expect(parseFilterValues("0.000001, 0.2", { data_type: dataType }, "clickhouse"), dataType).toEqual(["0.000001", "0.2"]);
    }
  });

  it("keeps leading-zero text values when the column type is unknown", () => {
    // #13059: Number("0000000") is 0, so a text filter value lost its leading
    // zeros and was compared as an integer when the column type was missing.
    expect(parseFilterValue("0000000")).toBe("0000000");
    expect(parseFilterValue("00123")).toBe("00123");
    expect(parseFilterValue("-0007")).toBe("-0007");
    // Plain numeric literals keep their existing numeric coercion.
    expect(parseFilterValue("0")).toBe(0);
    expect(parseFilterValue("123")).toBe(123);
    expect(parseFilterValue("0.5")).toBe(0.5);
  });

  it("maps a selected NULL candidate to a null-aware single-value operator", () => {
    expect(dataGridNullSuggestionFilterMode("equals")).toBe("is-null");
    expect(dataGridNullSuggestionFilterMode("like")).toBe("is-null");
    expect(dataGridNullSuggestionFilterMode("not-equals")).toBe("is-not-null");
    expect(dataGridNullSuggestionFilterMode("not-like")).toBe("is-not-null");
  });

  it("keeps the negation when NULL is picked for a negated operator (#14365)", () => {
    // Picking NULL out of the value list under "does not start with" must ask for
    // NOT NULL rows; it used to fall through to `is-null` and invert the filter.
    expect(dataGridNullSuggestionFilterMode("not-begins-with")).toBe("is-not-null");
    expect(dataGridNullSuggestionFilterMode("not-ends-with")).toBe("is-not-null");
    // Positive operators keep asking for NULL rows.
    expect(dataGridNullSuggestionFilterMode("begins-with")).toBe("is-null");
    expect(dataGridNullSuggestionFilterMode("ends-with")).toBe("is-null");
  });

  it("decides the NULL mapping for every filter mode without falling through", () => {
    // Exhaustive over the union: a new mode fails the type check here until it is
    // listed, so it cannot silently inherit the positive `is-null` branch again.
    const negated = ["not-equals", "not-like", "not-ilike", "not-between", "not-begins-with", "not-ends-with"] as const;
    const positive = ["equals", "like", "ilike", "between", "begins-with", "ends-with", "is-null", "is-not-null", "is-blank", "is-not-blank", "less-than", "less-than-or-equal", "greater-than", "greater-than-or-equal", "in", "not-in"] as const;
    type MissingMode = Exclude<DataGridContextFilterMode, (typeof negated)[number] | (typeof positive)[number]>;
    const everyModeIsListed: [MissingMode] extends [never] ? true : never = true;
    expect(everyModeIsListed).toBe(true);

    for (const mode of negated) expect(dataGridNullSuggestionFilterMode(mode)).toBe("is-not-null");
    for (const mode of positive) expect(dataGridNullSuggestionFilterMode(mode)).toBe("is-null");
  });

  it("toggles all currently displayed candidates without removing hidden selections", () => {
    const options = [
      { key: "str:a", label: "a", value: "a", count: 2 },
      { key: "str:b", label: "b", value: "b", count: 1 },
    ];
    const hiddenSelection = new Map<string, string>([["str:manual", "manual"]]);

    const selected = toggleAllDataGridDistinctValueOptions(hiddenSelection, options);
    expect([...selected.entries()]).toEqual([
      ["str:manual", "manual"],
      ["str:a", "a"],
      ["str:b", "b"],
    ]);

    const cleared = toggleAllDataGridDistinctValueOptions(selected, options);
    expect([...cleared.entries()]).toEqual([["str:manual", "manual"]]);
  });

  it("offers the case-insensitive modes only to PostgreSQL-like databases", () => {
    for (const mode of ["ilike", "not-ilike"] as const) {
      expect(filterModeIsSupportedForDatabase(mode, "postgres")).toBe(true);
      expect(filterModeIsSupportedForDatabase(mode, "redshift")).toBe(true);
      expect(filterModeIsSupportedForDatabase(mode, "mysql")).toBe(false);
      expect(filterModeIsSupportedForDatabase(mode, undefined)).toBe(false);
      expect(filterModeNeedsValue(mode)).toBe(true);
      expect(filterModeUsesList(mode)).toBe(false);
      expect(filterModeUsesRange(mode)).toBe(false);
    }
  });

  it("treats the negated prefix/suffix modes as supported value filters (#14365)", () => {
    for (const mode of ["not-begins-with", "not-ends-with"] as const) {
      expect(filterModeIsSupportedForDatabase(mode, "postgres")).toBe(true);
      expect(filterModeIsSupportedForDatabase(mode, "mysql")).toBe(true);
      expect(filterModeNeedsValue(mode)).toBe(true);
      expect(filterModeUsesList(mode)).toBe(false);
      expect(filterModeUsesRange(mode)).toBe(false);
    }
  });
});

it.each(["local", "server"] as const)("applies a typed column header value literally in %s mode", async (mode) => {
  const state = {
    localColumnFilters: ref({}),
    serverColumnFilters: ref({}),
    localFilterSearch: ref(""),
    localFilterDraft: ref(null),
    localFilterOpenColumn: ref(null),
  };
  const runtime = useDataGridColumnFilters({
    state,
    canUseWhereSearch: computed(() => true),
    canUseServerColumnFilter: computed(() => true),
    resolvedDatabaseType: computed(() => "postgres"),
    getResult: () => ({ columns: ["code"], column_types: ["int"], rows: [[1]] }),
    getConnectionId: () => undefined,
    getTableMeta: () => undefined,
    getNewRows: () => [],
    getRowData: (row: unknown[]) => row,
    getIdentifierQuote: () => undefined,
    getCompatibilityMode: () => undefined,
    formatValue: String,
    whereFilterInput: ref(""),
    applyWhereFilter: vi.fn(),
    emitLocalFiltersChange: vi.fn(),
  } as unknown as UseDataGridColumnFiltersOptions);
  vi.mocked(buildDataGridColumnValuesFilterCondition).mockClear();
  runtime.openLocalFilter(0, mode);
  state.localFilterSearch.value = "001";
  runtime.typedFilterAsString.value = true;
  await runtime.applyLocalFilter();
  expect(buildDataGridColumnValuesFilterCondition).toHaveBeenCalledWith(expect.objectContaining({ values: ["001"], columnInfo: expect.objectContaining({ data_type: "text" }) }));
  runtime.openLocalFilter(0, mode);
  expect(runtime.typedFilterAsString.value).toBe(false);
});
