import { computed, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridExport, type UseDataGridExportOptions } from "@/composables/useDataGridExport";
import { useExportTracker } from "@/composables/useExportTracker";
import { sqlExportColumnChoices } from "@/lib/export/sqlExportColumns";
import { showSqlInsertModeDialog } from "@/lib/export/sqlInsertMode";
import { formatSqlInsert } from "@/lib/export/exportFormats";
import { saveTextFile } from "@/lib/export/saveTextFile";
import * as api from "@/lib/backend/api";
import type { QueryResult } from "@/types/database";
import { DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS } from "@/lib/dataGrid/dataGridCopyExtractor";

const mocks = vi.hoisted(() => ({ native: true, toast: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.native }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn().mockResolvedValue("/exports/result.sql") }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeTextFile: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/backend/api", () => ({ startQueryResultExport: vi.fn(), startTableExport: vi.fn(), cancelQueryResultExport: vi.fn(), cancelTableExport: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/composables/useDataGridExtractor", () => ({ useDataGridExtractor: () => ({ copyWithExtractor: vi.fn(), previewWithExtractor: vi.fn(), canCopyWithExtractor: vi.fn() }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { defaultExportMode: "immediate", exportBatchSize: 1000, globalDateTimeExportFormat: "", numericColumnRightAlign: true } }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/i18n", () => ({ default: { install() {} } }));
vi.mock("@/lib/export/sqlInsertMode", () => ({ showSqlInsertModeDialog: vi.fn() }));
vi.mock("@/lib/export/exportFormats", () => ({ formatSqlInsert: vi.fn().mockResolvedValue("INSERT INTO users VALUES ('Ada');"), formatTsv: vi.fn() }));
vi.mock("@/lib/export/saveTextFile", async (importOriginal) => ({ ...(await importOriginal<object>()), saveTextFile: vi.fn() }));

function createOptions(overrides: Partial<UseDataGridExportOptions> = {}): UseDataGridExportOptions {
  const items = [
    { id: 7, sourceIndex: 0, data: [1, "Ada"], isNew: false, isDeleted: false, isDirtyCol: [], status: "" },
    { id: 8, sourceIndex: 1, data: [2, "Lin"], isNew: false, isDeleted: false, isDirtyCol: [], status: "" },
  ];
  return {
    columns: computed(() => ["id", "name"]),
    displayItems: computed(() => items),
    sql: computed(() => "SELECT id, name FROM users"),
    tableMeta: computed(() => ({
      tableName: "users",
      primaryKeys: [],
      columns: [
        { name: "id", data_type: "int" },
        { name: "name", data_type: "text" },
      ],
    })),
    databaseType: computed(() => "postgres"),
    includeDatabaseName: computed(() => false),
    hasUniqueQueryInsertTarget: computed(() => true),
    connectionId: computed(() => "conn"),
    database: computed(() => "dbx"),
    context: computed(() => "results"),
    sourceColumns: computed(() => ["id", "name"]),
    columnTypes: computed(() => ["int4", "text"]),
    whereInput: computed(() => undefined),
    orderBy: computed(() => undefined),
    exportBatchSize: computed(() => 1000),
    hasCellSelection: computed(() => false),
    selectedCells: computed(() => ({ columns: [], rows: [] })),
    selectedCellMatrix: computed(() => null),
    selectedRange: computed(() => null),
    contextCell: ref(null),
    contextSelectionIsSynthetic: ref(false),
    getRowItem: (id) => items.find((item) => item.id === id),
    selectedRowIds: ref(new Set<number>()),
    hasRowSelection: computed(() => false),
    queryResultExportRequest: vi.fn(async (request) => ({ ...request, connectionId: "conn", database: "dbx", databaseType: "postgres", sql: "SELECT id, name FROM users", queryBaseSql: "SELECT id, name FROM users", useAgentCursor: false, pageSize: 1000, keysetOptimizationEnabled: true })),
    ...overrides,
  };
}

describe("SQL export column selection across entrypoints", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.native = true;
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "single", selectedColumns: [sqlExportColumnChoices(["id", "name"])[1]!] });
    const done = { exportId: "export", tableName: "users", rowsExported: 2, totalRows: 2, status: "Done" as const };
    vi.mocked(api.startQueryResultExport).mockResolvedValue(done);
    vi.mocked(api.startTableExport).mockResolvedValue(done);
  });

  afterEach(() => {
    const tracker = useExportTracker();
    for (const task of tracker.tasks.value) tracker.removeTask(task.exportId);
  });

  it("passes full-result selection to backend without changing query, paging or metadata", async () => {
    const choices = sqlExportColumnChoices(["id", "name", "id"]);
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "single", selectedColumns: [choices[2]!] });
    const state = useDataGridExport(createOptions({ allColumns: computed(() => ["id", "name", "id"]), allColumnTypes: computed(() => ["int", "text", "bigint"]) }));
    await state.exportSql();
    expect(showSqlInsertModeDialog).toHaveBeenCalledWith({ showExecutionMode: true, allowSplit: false, columns: choices, defaultBatchSize: 1000 });
    expect(api.startQueryResultExport).toHaveBeenCalledWith(expect.objectContaining({ selectedColumns: [choices[2]!], exportColumnTypes: ["int", "text", "bigint"], insertMode: "single", keysetOptimizationEnabled: true, sql: "SELECT id, name FROM users" }), expect.any(Function), true);
  });

  it("uses the selected read batch for this SQL result export only", async () => {
    vi.mocked(showSqlInsertModeDialog).mockResolvedValueOnce({ insertMode: "batch", batchSize: 777 });
    await useDataGridExport(createOptions()).exportSql();
    expect(api.startQueryResultExport).toHaveBeenCalledWith(expect.objectContaining({ pageSize: 777, sql: "SELECT id, name FROM users" }), expect.any(Function), true);
  });

  it("does not offer a read batch when exporting VictoriaMetrics table data as SQL", async () => {
    vi.mocked(showSqlInsertModeDialog).mockResolvedValueOnce(null);
    await useDataGridExport(createOptions({ databaseType: computed(() => "victoriametrics"), context: computed(() => "table-data") })).exportSql();
    expect(showSqlInsertModeDialog).toHaveBeenCalledExactlyOnceWith({ showExecutionMode: true, allowSplit: true, columns: sqlExportColumnChoices(["id", "name"]) });
    expect(api.startTableExport).not.toHaveBeenCalled();
  });

  it("excludes only the exact PostgreSQL primary-key spelling", async () => {
    const names = ["ID", "id", "name"];
    const choices = sqlExportColumnChoices(names);
    const state = useDataGridExport(
      createOptions({
        allColumns: computed(() => names),
        tableMeta: computed(() => ({
          tableName: "users",
          primaryKeys: ["id"],
          columns: [
            { name: "ID", data_type: "int", extra: "identity" },
            { name: "id", data_type: "int", is_primary_key: true },
            { name: "name", data_type: "text" },
          ],
        })),
        extractorOptions: computed(() => ({
          dsv: { columnSeparator: ",", rowSeparator: "\\n", quote: '"', quoteMode: "minimal", nullText: "", includeHeader: true, includeRowHeader: false },
          sql: { skipComputedColumns: true, skipGeneratedColumns: true, insertMode: "merged", primaryKeyMode: "exclude-all", includeDatabaseName: false, quoteIdentifiers: true, temporalFormat: "native" },
          json: { camelCaseFieldNames: false },
        })),
      }),
    );

    await state.exportSql();

    expect(showSqlInsertModeDialog).toHaveBeenCalledWith({ showExecutionMode: true, allowSplit: false, columns: choices.filter((column) => column.name !== "id"), defaultBatchSize: 1000 });
  });

  it("preserves full table paging keys and split options in the backend request", async () => {
    const selectedColumns = [sqlExportColumnChoices(["id", "name"])[1]!];
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch", selectedColumns, splitMaxMb: 128, batchSize: 321 });
    await useDataGridExport(createOptions({ context: computed(() => "table-data") })).exportSql();
    expect(api.startTableExport).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id", "name"], columnTypes: ["int4", "text"], selectedColumns, splitMaxMb: 128, batchSize: 321 }), expect.any(Function), true);
    expect(api.startQueryResultExport).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps case-distinct generated metadata aligned in query exports (reverse=$reverse)", async (reverse) => {
    const names = ["ID", "id", "name"];
    const metadata = [
      { name: "ID", data_type: "int", extra: "identity" },
      { name: "id", data_type: "int", is_primary_key: true },
      { name: "name", data_type: "text" },
    ];
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch", selectedColumns: sqlExportColumnChoices(names) });
    await useDataGridExport(
      createOptions({
        allColumns: computed(() => names),
        allColumnTypes: computed(() => ["int", "int", "text"]),
        tableMeta: computed(() => ({ tableName: "users", primaryKeys: ["id"], columns: reverse ? [...metadata].reverse() : metadata })),
        extractorOptions: computed(() => ({ ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-generated" } })),
      }),
    ).exportSql();
    expect(api.startQueryResultExport).toHaveBeenCalledWith(expect.objectContaining({ exportColumnExtras: ["identity", null, null], primaryKeys: ["id"], primaryKeyMode: "exclude-generated", selectedColumns: sqlExportColumnChoices(names) }), expect.any(Function), true);
  });

  it.each(["page", "selected", "web"] as const)("does not re-exclude a projected case-distinct non-key in the %s fallback", async (scope) => {
    const names = ["ID", "id", "name"];
    const selectedColumns = sqlExportColumnChoices(names).filter((column) => column.name !== "id");
    const items = [{ id: 7, sourceIndex: 0, data: [91, 1, "Ada"], isNew: false, isDeleted: false, isDirtyCol: [], status: "" }];
    mocks.native = scope !== "web";
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch", selectedColumns });
    const state = useDataGridExport(
      createOptions({
        columns: computed(() => names),
        allColumns: computed(() => names),
        sourceColumns: computed(() => names),
        columnTypes: computed(() => ["int", "int", "text"]),
        displayItems: computed(() => items),
        getRowItem: () => items[0],
        tableMeta: computed(() => ({
          tableName: "users",
          primaryKeys: ["id"],
          columns: [
            { name: "ID", data_type: "int" },
            { name: "id", data_type: "int", is_primary_key: true },
            { name: "name", data_type: "text" },
          ],
        })),
        extractorOptions: computed(() => ({ ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-all" } })),
        fullExportResult: vi.fn(async () => ({ columns: names, column_types: ["int", "int", "text"], rows: [[91, 1, "Ada"]] }) as QueryResult),
      }),
    );
    if (scope === "page") await state.exportCurrentPageSql();
    else await state.exportSql(scope === "selected" ? [7] : undefined);
    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ columns: ["ID", "name"], rows: [[91, "Ada"]], excludeColumns: undefined }));
    expect(saveTextFile).toHaveBeenCalledOnce();
  });

  it.each([false, true])("keeps case-distinct metadata aligned in page exports (reverse=$reverse)", async (reverse) => {
    const names = ["ID", "id", "name"];
    const metadata = [
      { name: "ID", data_type: "int", extra: "identity" },
      { name: "id", data_type: "int", is_primary_key: true },
      { name: "name", data_type: "text" },
    ];
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch", selectedColumns: sqlExportColumnChoices(names) });
    await useDataGridExport(
      createOptions({
        columns: computed(() => names),
        sourceColumns: computed(() => names),
        columnTypes: computed(() => ["int", "int", "text"]),
        tableMeta: computed(() => ({ tableName: "users", primaryKeys: ["id"], columns: reverse ? [...metadata].reverse() : metadata })),
        extractorOptions: computed(() => ({ ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-generated" } })),
      }),
    ).exportCurrentPageSql();
    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ columns: names, columnExtras: ["identity", null, null], excludeColumns: undefined }));
  });

  it.each(["page", "selected"] as const)("projects %s rows and types together without requerying", async (scope) => {
    const state = useDataGridExport(createOptions());
    if (scope === "page") await state.exportCurrentPageSql();
    else await state.exportSql([8]);
    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ columns: ["name"], columnTypes: ["text"], rows: scope === "page" ? [["Ada"], ["Lin"]] : [["Lin"]], insertMode: "single" }));
    expect(api.startQueryResultExport).not.toHaveBeenCalled();
    expect(api.startTableExport).not.toHaveBeenCalled();
    expect(saveTextFile).toHaveBeenCalledOnce();
  });

  it("routes a table-data grid column subset through the backend SQL stream (issue #14732)", async () => {
    const selected = sqlExportColumnChoices(["name"]);
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "single", selectedColumns: selected });
    await useDataGridExport(
      createOptions({
        context: computed(() => "table-data"),
        tableMeta: computed(() => ({
          tableName: "users",
          primaryKeys: ["id"],
          columns: [
            { name: "id", data_type: "int" },
            { name: "name", data_type: "text" },
          ],
        })),
      }),
    ).exportSql({ columnIndexes: [1] });
    expect(api.startTableExport).toHaveBeenCalledWith(expect.objectContaining({ format: "sql", tableName: "users", columns: ["id", "name"], selectedColumns: selected }), expect.any(Function), true);
    expect(api.startQueryResultExport).not.toHaveBeenCalled();
    expect(formatSqlInsert).not.toHaveBeenCalled();
    expect(saveTextFile).not.toHaveBeenCalled();
  });

  it("keeps the query-result SQL export on the backend for a grid column subset (issue #14732)", async () => {
    const selected = sqlExportColumnChoices(["name"]);
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch", selectedColumns: selected });
    await useDataGridExport(createOptions()).exportSql({ columnIndexes: [1] });
    expect(api.startQueryResultExport).toHaveBeenCalledWith(expect.objectContaining({ format: "sql", selectedColumns: selected }), expect.any(Function), true);
    expect(api.startTableExport).not.toHaveBeenCalled();
    expect(formatSqlInsert).not.toHaveBeenCalled();
    expect(saveTextFile).not.toHaveBeenCalled();
  });

  it("preserves full Oracle type positions before backend SQL column projection", async () => {
    const selected = sqlExportColumnChoices(["D"]);
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "single", selectedColumns: selected });
    await useDataGridExport(
      createOptions({
        context: computed(() => "table-data"),
        databaseType: computed(() => "oracle"),
        columns: computed(() => ["ID", "D"]),
        sourceColumns: computed(() => ["ID", "D"]),
        columnTypes: computed(() => ["NUMBER", "DATE"]),
        tableMeta: computed(() => ({
          tableName: "EVENTS",
          primaryKeys: ["ID"],
          columns: [
            { name: "ID", data_type: "NUMBER" },
            { name: "D", data_type: "DATE" },
          ],
        })),
      }),
    ).exportSql({ columnIndexes: [1] });
    expect(api.startTableExport).toHaveBeenCalledWith(expect.objectContaining({ columns: ["ID", "D"], columnTypes: ["NUMBER", "DATE"], selectedColumns: selected }), expect.any(Function), true);
  });

  it("projects a table-data grid column subset onto the backend CSV export (issue #14732)", async () => {
    await useDataGridExport(
      createOptions({
        context: computed(() => "table-data"),
      }),
    ).exportCsv({ columnIndexes: [1] });
    expect(api.startTableExport).toHaveBeenCalledWith(expect.objectContaining({ format: "csv", columns: ["name"], columnTypes: ["text"] }), expect.any(Function), true);
    expect(saveTextFile).not.toHaveBeenCalled();
  });

  it.each([
    { includeDatabaseName: true, expectedSchema: "APP_OWNER" },
    { includeDatabaseName: false, expectedSchema: undefined },
  ])("uses the Oracle owner only when generated SQL includes database names ($includeDatabaseName)", async ({ includeDatabaseName, expectedSchema }) => {
    await useDataGridExport(
      createOptions({
        databaseType: computed(() => "oracle"),
        includeDatabaseName: computed(() => includeDatabaseName),
        tableMeta: computed(() => ({ tableName: "USERS", schema: "APP_OWNER", primaryKeys: [], columns: [] })),
      }),
    ).exportSql([7]);

    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ schema: expectedSchema, tableName: "USERS" }));
  });

  it("does not infer an INSERT target from first-source metadata for a multi-source result", async () => {
    await useDataGridExport(
      createOptions({
        databaseType: computed(() => "oracle"),
        includeDatabaseName: computed(() => true),
        hasUniqueQueryInsertTarget: computed(() => false),
        tableMeta: computed(() => ({ tableName: "USERS", schema: "APP_OWNER", primaryKeys: [], columns: [] })),
      }),
    ).exportSql([7]);

    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ schema: undefined, tableName: "query_result" }));
  });

  it("keeps second duplicate, spatial metadata and raw types aligned after internal-key removal", async () => {
    const names = ["__DBX_ROWID", "id", "id", "shape"];
    const choices = sqlExportColumnChoices(names);
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch", selectedColumns: [choices[2]!, choices[3]!] });
    const result = { columns: names, column_types: ["ROWID", "int", "bigint", "geometry"], rows: [["key", 1, 20, "POINT(1 2)"]], hidden_column_indexes: [0], spatial_columns: [{ column_index: 3, srid: 4326 }], spatial_values: [[null, null, null, 4326]] } as QueryResult;
    await useDataGridExport(createOptions({ databaseType: computed(() => "oracle"), allColumns: computed(() => names), hasCompleteLocalResult: computed(() => true), completeLocalResult: computed(() => result) })).exportSql();
    expect(showSqlInsertModeDialog).toHaveBeenCalledWith({ showExecutionMode: true, allowSplit: false, columns: choices.slice(1) });
    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ columns: ["id", "shape"], columnTypes: ["bigint", "geometry"], rows: [[20, "POINT(1 2)"]], spatialColumns: [{ column_index: 1, srid: 4326 }], spatialValues: [[null, 4326]] }));
    expect(api.startQueryResultExport).not.toHaveBeenCalled();
  });

  it("applies the selection to the Web full-result fallback", async () => {
    mocks.native = false;
    const fullExportResult = vi.fn(async () => ({ columns: ["id", "name"], column_types: ["int", "varchar"], rows: [[3, "Grace"]] }) as QueryResult);
    await useDataGridExport(createOptions({ fullExportResult })).exportSql();
    expect(fullExportResult).toHaveBeenCalledOnce();
    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ columns: ["name"], columnTypes: ["text"], rows: [["Grace"]] }));
  });

  it("does not remap reordered full-table results by visible positions", async () => {
    mocks.native = false;
    const fullExportResult = vi.fn(async () => ({ columns: ["name", "id"], column_types: ["varchar", "bigint"], rows: [["Grace", 3]] }) as QueryResult);
    await useDataGridExport(createOptions({ context: computed(() => "table-data"), tableMeta: computed(() => ({ tableName: "users", catalog: "external", primaryKeys: [], columns: [] })), fullExportResult })).exportSql();
    expect(formatSqlInsert).toHaveBeenCalledWith(expect.objectContaining({ columns: ["name"], columnTypes: ["varchar"], rows: [["Grace"]] }));
  });

  it("omits generated MySQL columns from the chooser but preserves identity and expression defaults", async () => {
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue(null);
    const names = ["id", "generated", "defaulted", "identity"];
    await useDataGridExport(
      createOptions({
        context: computed(() => "table-data"),
        databaseType: computed(() => "mysql"),
        columns: computed(() => names),
        sourceColumns: computed(() => names),
        tableMeta: computed(() => ({
          tableName: "users",
          primaryKeys: ["id"],
          columns: [
            { name: "id", data_type: "int", extra: "auto_increment" },
            { name: "generated", data_type: "text", extra: "VIRTUAL GENERATED" },
            { name: "defaulted", data_type: "timestamp", extra: "DEFAULT_GENERATED" },
            { name: "identity", data_type: "int", extra: "auto_increment" },
          ],
        })),
      }),
    ).exportSql();
    expect(showSqlInsertModeDialog).toHaveBeenCalledWith({ showExecutionMode: true, allowSplit: true, columns: sqlExportColumnChoices(names).filter((column) => column.name !== "generated"), defaultBatchSize: 1000 });
  });

  it("prefers SQL Server table metadata types so non-insertable columns get filtered", async () => {
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch" });
    const names = ["id", "row_version", "total"];
    const items = [{ id: 7, sourceIndex: 0, data: [7, "0x00000000000007D1", 42], isNew: false, isDeleted: false, isDirtyCol: [false, false, false], status: "" }];
    await useDataGridExport(
      createOptions({
        displayItems: computed(() => items),
        getRowItem: (id) => items.find((item) => item.id === id),
        context: computed(() => "table-data"),
        databaseType: computed(() => "sqlserver"),
        columns: computed(() => names),
        sourceColumns: computed(() => names),
        columnTypes: computed(() => ["int4", "varbinary", "int4"]),
        tableMeta: computed(() => ({
          tableName: "sync_state",
          primaryKeys: ["id"],
          columns: [
            { name: "id", data_type: "int" },
            { name: "row_version", data_type: "timestamp" },
            { name: "total", data_type: "int", extra: "computed" },
          ],
        })),
      }),
    ).exportCurrentPageSql();
    expect(formatSqlInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: ["id", "row_version", "total"],
        columnTypes: ["int", "timestamp", "int"],
        columnExtras: [null, null, "computed"],
        rows: [[7, "0x00000000000007D1", 42]],
      }),
    );
  });

  it("omits PostgreSQL tsvector fields using query metadata", async () => {
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue(null);
    await useDataGridExport(createOptions({ allColumns: computed(() => ["id", "search"]), allColumnTypes: computed(() => ["int", "pg_catalog.tsvector"]) })).exportSql();
    expect(showSqlInsertModeDialog).toHaveBeenCalledWith({ showExecutionMode: true, allowSplit: false, columns: sqlExportColumnChoices(["id"]), defaultBatchSize: 1000 });
  });

  it("does not export after cancellation or an invalid empty selection", async () => {
    const state = useDataGridExport(createOptions());
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue(null);
    await state.exportSql();
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch", selectedColumns: [] });
    await state.exportCurrentPageSql();
    expect(api.startQueryResultExport).not.toHaveBeenCalled();
    expect(formatSqlInsert).not.toHaveBeenCalled();
    expect(saveTextFile).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith("grid.exportFailed", 5000);
  });

  it("resolves subset type fallbacks by name instead of subset position", async () => {
    const choices = sqlExportColumnChoices(["name"]);
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "single", selectedColumns: [choices[0]!] });
    const state = useDataGridExport(
      createOptions({
        columns: computed(() => ["name"]),
        allColumns: computed(() => ["id", "name"]),
        allColumnTypes: computed(() => ["tsvector", "text"]),
        tableMeta: computed(() => ({ tableName: "users", primaryKeys: [], columns: [] })),
      }),
    );
    await state.exportSql({ columnIndexes: [0] });
    expect(showSqlInsertModeDialog).toHaveBeenCalledWith({ showExecutionMode: true, allowSplit: false, columns: choices, defaultBatchSize: 1000 });
  });

  it("keeps legacy omitted selection behavior", async () => {
    vi.mocked(showSqlInsertModeDialog).mockResolvedValue({ insertMode: "batch" });
    await useDataGridExport(createOptions()).exportCurrentPageSql();
    expect(formatSqlInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: ["id", "name"],
        rows: [
          [1, "Ada"],
          [2, "Lin"],
        ],
      }),
    );
  });
});
