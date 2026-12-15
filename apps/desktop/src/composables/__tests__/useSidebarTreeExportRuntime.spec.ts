import { shallowRef, reactive, nextTick, effectScope } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ColumnInfo, TreeNode } from "@/types/database";

const toastMock = vi.hoisted(() => vi.fn());
const copyToClipboardMock = vi.hoisted(() => vi.fn());
const addExportTaskMock = vi.hoisted(() => vi.fn());
const updateTableExportTaskMock = vi.hoisted(() => vi.fn());
const apiMock = vi.hoisted(() => ({
  buildTableSelectSql: vi.fn(async () => 'SELECT * FROM "main"."users" LIMIT 10000'),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  executeQuery: vi.fn(),
  exportQueryResultCsv: vi.fn(),
  exportQueryResultJson: vi.fn(),
  exportQueryResultXlsx: vi.fn(),
  getColumns: vi.fn(),
  getTableDdl: vi.fn(),
  startTableExport: vi.fn(),
  exportMongodbQuery: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => apiMock);
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: copyToClipboardMock }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: toastMock }) }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addTask: addExportTaskMock, updateTableExportTask: updateTableExportTaskMock }) }));
vi.mock("@/i18n", () => ({ default: { install() {} } }));
vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === "editor.duckdbDraining") return "上一个 DuckDB 查询仍在停止中，请稍后重试。";
      if (key === "grid.exportFailed") return `导出失败：${params?.message}`;
      return key;
    },
  }),
}));

import { useSidebarTreeExportRuntime } from "@/composables/useSidebarTreeExportRuntime";
import { DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS } from "@/lib/dataGrid/dataGridCopyExtractor";
import { isLoadingStructurePreview, showStructurePreviewDialog, structurePreviewDdlPreferences, structurePreviewDdlStorageType, structurePreviewDefaultFileName, structurePreviewError, structurePreviewSql, structurePreviewTitle } from "@/components/sidebar/sidebarTreeDialogState";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function column(name: string, isPrimaryKey = false): ColumnInfo {
  return {
    name,
    data_type: "text",
    is_nullable: !isPrimaryKey,
    column_default: null,
    is_primary_key: isPrimaryKey,
    extra: null,
    comment: null,
  };
}

function exportSettings() {
  return {
    editorSettings: {
      exportBatchSize: 128,
      exportRowLimit: 500,
      exportRowLimitEnabled: true,
      generateSqlIncludeDatabaseName: false,
      dataGridExtractorOptions: DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
    },
  };
}

function structureRuntimeFixture(databaseType: "mysql" | "oracle" | "oceanbase-oracle" = "mysql") {
  const scope = effectScope();
  const firstNode = { id: "first-table", type: "table", label: "A", connectionId: "conn-1", database: "db", schema: "app" } as TreeNode;
  const secondNode = { ...firstNode, id: "second-table", label: "B" } as TreeNode;
  const activeNode = shallowRef(firstNode);
  const settingsStore = reactive({ editorSettings: { includeDdlStorage: false, compactDdlSql: true, separateDdlIndexes: false } });
  const connectionStore = { ensureConnected: vi.fn(), getConfig: () => ({ db_type: databaseType }), treeNodes: [firstNode, secondNode], selectedTreeNodeIds: [] as string[] };
  const runtime = scope.run(() => useSidebarTreeExportRuntime({ activeNode, connectionStore: connectionStore as never, settingsStore: settingsStore as never, acceptedSelectionIds: () => null }))!;
  return { scope, activeNode, secondNode, settingsStore, runtime, connectionStore };
}

describe("useSidebarTreeExportRuntime", () => {
  it("keeps the structure preview's switches out of the editor defaults (#16698)", async () => {
    const scope = effectScope();
    const ddl = 'CREATE TABLE "T" ("ID" NUMBER) PCTFREE 20';
    apiMock.getTableDdl.mockResolvedValue(ddl);
    const node = { id: "ora-table", type: "table", label: "T", connectionId: "ora", database: "DB", schema: "APP" } as TreeNode;
    const settingsStore = reactive({ editorSettings: { includeDdlStorage: false, compactDdlSql: true, separateDdlIndexes: false } });
    const connectionStore = { ensureConnected: vi.fn(), getConfig: () => ({ db_type: "oracle" }), treeNodes: [node], selectedTreeNodeIds: [] };
    const runtime = scope.run(() => useSidebarTreeExportRuntime({ activeNode: shallowRef(node), connectionStore: connectionStore as never, settingsStore: settingsStore as never, acceptedSelectionIds: () => null }))!;
    try {
      await runtime.exportStructure();
      expect(structurePreviewSql.value).not.toContain("PCTFREE");
      // Flipping the editor default must not rewrite the preview the user is looking at.
      settingsStore.editorSettings.includeDdlStorage = true;
      await nextTick();
      expect(structurePreviewSql.value).not.toContain("PCTFREE");
      // The preview's own switch still does.
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage: true };
      await nextTick();
      expect(structurePreviewSql.value).toContain("PCTFREE 20");
    } finally {
      scope.stop();
    }
  });

  it("toggles OceanBase structure exports from the original DDL without querying again", async () => {
    const scope = effectScope();
    const ddl = 'CREATE TABLE "T" ("ID" NUMBER) REPLICA_NUM=1 PCTFREE=0 PARTITION BY HASH("ID") PARTITIONS 2';
    apiMock.getTableDdl.mockResolvedValue(ddl);
    const node = { id: "ob-table", type: "table", label: "T", connectionId: "ob", database: "SYS", schema: "APP" } as TreeNode;
    const settingsStore = reactive({ editorSettings: { includeDdlStorage: false, compactDdlSql: true, separateDdlIndexes: false } });
    const connectionStore = { ensureConnected: vi.fn(), getConfig: () => ({ db_type: "oceanbase-oracle" }), treeNodes: [node], selectedTreeNodeIds: [] };
    const runtime = scope.run(() => useSidebarTreeExportRuntime({ activeNode: shallowRef(node), connectionStore: connectionStore as never, settingsStore: settingsStore as never, acceptedSelectionIds: () => null }))!;
    try {
      await runtime.exportStructure();
      expect(structurePreviewSql.value).not.toContain("REPLICA_NUM");
      expect(structurePreviewSql.value).toContain('PARTITION BY HASH("ID") PARTITIONS 2');
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage: true };
      await nextTick();
      expect(structurePreviewSql.value).toBe(ddl + ";\n");
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage: false };
      await nextTick();
      expect(structurePreviewSql.value).not.toContain("PCTFREE");
      expect(apiMock.getTableDdl).toHaveBeenCalledOnce();
    } finally {
      scope.stop();
    }
  });

  it("copies multiple selected structures as one Markdown document", async () => {
    const { scope, activeNode, secondNode, runtime, connectionStore } = structureRuntimeFixture();
    connectionStore.selectedTreeNodeIds = [activeNode.value.id, secondNode.id];
    apiMock.getColumns.mockResolvedValueOnce([column("id", true)]).mockResolvedValueOnce([column("name")]);
    try {
      await runtime.copyStructureAs("markdown");
    } finally {
      scope.stop();
    }
    expect(copyToClipboardMock).toHaveBeenCalledWith(
      "### app.A\n\n| contextMenu.structureDocColumn | contextMenu.structureDocType | contextMenu.structureDocPrimaryKey | contextMenu.structureDocNullable | contextMenu.structureDocDefault | contextMenu.structureDocComment |\n| --- | --- | --- | --- | --- | --- |\n| id | text | contextMenu.structureDocYes | contextMenu.structureDocNo |  |  |\n\n### app.B\n\n| contextMenu.structureDocColumn | contextMenu.structureDocType | contextMenu.structureDocPrimaryKey | contextMenu.structureDocNullable | contextMenu.structureDocDefault | contextMenu.structureDocComment |\n| --- | --- | --- | --- | --- | --- |\n| name | text | contextMenu.structureDocNo | contextMenu.structureDocYes |  |  |\n",
    );
    expect(toastMock).toHaveBeenCalledWith("contextMenu.structureDocCopied", 2000);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.getTableDdl.mockReset();
    addExportTaskMock.mockImplementation((tableName: string, format: string, filePath: string) => ({
      exportId: "export-1",
      tableName,
      format,
      filePath,
      status: "Running",
      rowsExported: 0,
      totalRows: null,
    }));
    apiMock.startTableExport.mockResolvedValue({});
    showStructurePreviewDialog.value = false;
    structurePreviewSql.value = "";
    structurePreviewTitle.value = "";
  });

  it.each(["oracle", "oceanbase-oracle"])("reloads the captured %s export target when independent indexes change", async (databaseType) => {
    const { scope, activeNode, secondNode, runtime } = structureRuntimeFixture(databaseType);
    apiMock.getTableDdl.mockResolvedValueOnce("CREATE TABLE A(id INT)").mockResolvedValueOnce("CREATE TABLE A(id INT);\nCREATE INDEX ix ON A(id)");
    try {
      await runtime.exportStructure();
      activeNode.value = secondNode;
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, separateDdlIndexes: true };
      await vi.waitFor(() => expect(apiMock.getTableDdl).toHaveBeenCalledTimes(2));
      expect(apiMock.getTableDdl.mock.calls[1]).toEqual(["conn-1", "db", "app", "A", undefined, undefined, true, undefined, true, "app"]);
      await vi.waitFor(() => expect(isLoadingStructurePreview.value).toBe(false));
      expect(structurePreviewSql.value).toContain("CREATE INDEX ix");
      expect(structurePreviewDefaultFileName.value).toBe("A.sql");
    } finally {
      scope.stop();
    }
  });

  it("retains the Oracle option context after an index read fails so disabling it can recover", async () => {
    const { scope, settingsStore, runtime } = structureRuntimeFixture("oracle");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    settingsStore.editorSettings.separateDdlIndexes = true;
    apiMock.getTableDdl.mockRejectedValueOnce(new Error("index metadata unavailable")).mockResolvedValueOnce("CREATE TABLE A(id INT)");
    try {
      await runtime.exportStructure();
      expect(structurePreviewError.value).toBe("index metadata unavailable");
      expect(structurePreviewDdlStorageType.value).toBe("oracle");
      expect(structurePreviewSql.value).toBe("");
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, separateDdlIndexes: false };
      await vi.waitFor(() => expect(structurePreviewSql.value).toContain("CREATE TABLE A"));
      expect(structurePreviewError.value).toBe("");
    } finally {
      errorLog.mockRestore();
      scope.stop();
    }
  });

  it("retains the same object's preview when independent-index regeneration fails", async () => {
    const { scope, runtime } = structureRuntimeFixture("oceanbase-oracle");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    apiMock.getTableDdl.mockResolvedValueOnce("CREATE TABLE A(id INT)").mockRejectedValueOnce(new Error("index metadata unavailable"));
    try {
      await runtime.exportStructure();
      const original = structurePreviewSql.value;
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, separateDdlIndexes: true };
      await vi.waitFor(() => expect(structurePreviewError.value).toBe("index metadata unavailable"));
      expect(structurePreviewSql.value).toBe(original);
    } finally {
      errorLog.mockRestore();
      scope.stop();
    }
  });

  it("does not retain another object's preview when loading the new object fails", async () => {
    const { scope, activeNode, secondNode, runtime } = structureRuntimeFixture();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    apiMock.getTableDdl.mockResolvedValueOnce("CREATE TABLE A(id INT)").mockRejectedValueOnce(new Error("B unavailable"));
    try {
      await runtime.exportStructure();
      activeNode.value = secondNode;
      await runtime.exportStructure();
      expect(structurePreviewError.value).toBe("B unavailable");
      expect(structurePreviewSql.value).toBe("");
    } finally {
      errorLog.mockRestore();
      scope.stop();
    }
  });

  it("preserves the successfully read objects when a later structure export fails", async () => {
    const { scope, activeNode, secondNode, connectionStore, runtime } = structureRuntimeFixture();
    connectionStore.selectedTreeNodeIds = [activeNode.value.id, secondNode.id];
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    apiMock.getTableDdl.mockResolvedValueOnce("CREATE TABLE A(id INT)").mockRejectedValueOnce(new Error("B unavailable"));
    try {
      await runtime.exportStructure();
      expect(apiMock.getTableDdl).toHaveBeenCalledTimes(2);
      expect(structurePreviewSql.value).toContain("CREATE TABLE A");
      expect(structurePreviewError.value).toBe("B unavailable");
    } finally {
      errorLog.mockRestore();
      scope.stop();
    }
  });

  it("does not let a pending old export replace the independent-index preview", async () => {
    const { scope, settingsStore, runtime } = structureRuntimeFixture("oracle");
    const old = deferred<string>();
    apiMock.getTableDdl.mockReturnValueOnce(old.promise).mockResolvedValueOnce("CREATE INDEX current_index ON A(id)");
    const first = runtime.exportStructure();
    await vi.waitFor(() => expect(apiMock.getTableDdl).toHaveBeenCalledOnce());
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, separateDdlIndexes: true };
    try {
      await vi.waitFor(() => expect(structurePreviewSql.value).toContain("current_index"));
      old.resolve("STALE");
      await first;
      expect(structurePreviewSql.value).toContain("current_index");
      expect(structurePreviewSql.value).not.toContain("STALE");
    } finally {
      scope.stop();
    }
  });

  it.each(["older-first", "newer-first"])("isolates overlapping structure requests completed %s", async (order) => {
    const { scope, activeNode, secondNode, runtime } = structureRuntimeFixture();
    const firstDdl = deferred<string>();
    const secondDdl = deferred<string>();
    apiMock.getTableDdl.mockReturnValueOnce(firstDdl.promise).mockReturnValueOnce(secondDdl.promise);
    const firstRequest = runtime.exportStructure();
    await vi.waitFor(() => expect(apiMock.getTableDdl).toHaveBeenCalledTimes(1));
    activeNode.value = secondNode;
    const secondRequest = runtime.exportStructure();
    await vi.waitFor(() => expect(apiMock.getTableDdl).toHaveBeenCalledTimes(2));
    try {
      if (order === "older-first") {
        firstDdl.resolve("CREATE TABLE A(id INT)");
        await firstRequest;
        expect(isLoadingStructurePreview.value).toBe(true);
        expect(structurePreviewSql.value).toBe("");
        secondDdl.resolve("CREATE TABLE B(id INT)");
        await secondRequest;
      } else {
        secondDdl.resolve("CREATE TABLE B(id INT)");
        await secondRequest;
        firstDdl.resolve("CREATE TABLE A(id INT)");
        await firstRequest;
      }
      expect(structurePreviewSql.value).toBe("CREATE TABLE B(id INT);\n");
      expect(structurePreviewDefaultFileName.value).toBe("B.sql");
      expect(isLoadingStructurePreview.value).toBe(false);
      await runtime.copyStructurePreview();
      expect(copyToClipboardMock).toHaveBeenLastCalledWith("CREATE TABLE B(id INT);\n");
    } finally {
      firstDdl.resolve("CREATE TABLE A(id INT)");
      secondDdl.resolve("CREATE TABLE B(id INT)");
      await Promise.all([firstRequest, secondRequest]);
      scope.stop();
    }
  });

  it.each(["close", "dispose"])("ignores pending structure responses after %s", async (action) => {
    const { scope, runtime } = structureRuntimeFixture();
    const pendingDdl = deferred<string>();
    apiMock.getTableDdl.mockReturnValueOnce(pendingDdl.promise);
    const pendingRequest = runtime.exportStructure();
    await vi.waitFor(() => expect(apiMock.getTableDdl).toHaveBeenCalledOnce());
    if (action === "close") showStructurePreviewDialog.value = false;
    else scope.stop();
    pendingDdl.resolve("CREATE TABLE A(id INT)");
    try {
      await pendingRequest;
      expect(structurePreviewSql.value).toBe("");
      expect(isLoadingStructurePreview.value).toBe(false);
    } finally {
      scope.stop();
    }
  });

  it("ignores an older failure after another structure request succeeds", async () => {
    const { scope, activeNode, secondNode, runtime } = structureRuntimeFixture();
    const firstDdl = deferred<string>();
    apiMock.getTableDdl.mockReturnValueOnce(firstDdl.promise).mockResolvedValueOnce("CREATE TABLE B(id INT)");
    const firstRequest = runtime.exportStructure();
    await vi.waitFor(() => expect(apiMock.getTableDdl).toHaveBeenCalledOnce());
    activeNode.value = secondNode;
    await runtime.exportStructure();
    firstDdl.reject(new Error("old request failed"));
    try {
      await firstRequest;
      expect(structurePreviewSql.value).toBe("CREATE TABLE B(id INT);\n");
      expect(structurePreviewError.value).toBe("");
      expect(isLoadingStructurePreview.value).toBe(false);
    } finally {
      scope.stop();
    }
  });

  it("uses the latest storage preference when a structure request completes", async () => {
    const { scope, settingsStore, runtime } = structureRuntimeFixture("oceanbase-oracle");
    const pendingDdl = deferred<string>();
    const ddl = "CREATE TABLE A(id INT) PCTFREE=0";
    apiMock.getTableDdl.mockReturnValueOnce(pendingDdl.promise);
    const pendingRequest = runtime.exportStructure();
    await vi.waitFor(() => expect(apiMock.getTableDdl).toHaveBeenCalledOnce());
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage: true };
    pendingDdl.resolve(ddl);
    try {
      await pendingRequest;
      expect(structurePreviewSql.value).toBe(ddl + ";\n");
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage: false };
      await nextTick();
      expect(structurePreviewSql.value).not.toContain("PCTFREE");
      expect(apiMock.getTableDdl).toHaveBeenCalledOnce();
    } finally {
      scope.stop();
    }
  });

  it("translates direct executeQuery errors for sidebar JSON export", async () => {
    apiMock.executeQuery.mockRejectedValueOnce(new Error("The previous DuckDB query is still stopping. Please try again shortly."));
    const activeNode = shallowRef({ id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "main", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "duckdb" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("json");

    expect(apiMock.executeQuery).toHaveBeenCalledOnce();
    expect(toastMock).toHaveBeenCalledWith("导出失败：上一个 DuckDB 查询仍在停止中，请稍后重试。", 5000);
  });

  it("isolates and advances Cassandra JSON export cursors", async () => {
    apiMock.buildTableSelectSql.mockResolvedValue('SELECT * FROM "events";');
    apiMock.executeQuery.mockResolvedValueOnce({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-1", has_more: true }).mockResolvedValueOnce({ columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, has_more: false });
    const activeNode = shallowRef({ id: "table-1", type: "table", label: "events", connectionId: "cassandra-1", database: "app", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "cassandra", query_timeout_secs: 30 })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("json");

    const firstOptions = apiMock.executeQuery.mock.calls[0]?.[5];
    const secondOptions = apiMock.executeQuery.mock.calls[1]?.[5];
    expect(firstOptions).toMatchObject({ maxRows: 2_147_483_647, fetchSize: 10_000, pageSize: 10_000, resultSessionId: undefined, timeoutSecs: 30 });
    expect(secondOptions).toMatchObject({ maxRows: 2_147_483_647, fetchSize: 10_000, pageSize: 10_000, resultSessionId: "cursor-1", clientSessionId: firstOptions.clientSessionId, timeoutSecs: 30 });
    expect(firstOptions.clientSessionId).toMatch(/^table-export:/);
    expect(apiMock.exportQueryResultJson).toHaveBeenCalledWith("events.json", ["id"], [[1], [2]]);
    expect(apiMock.closeClientConnectionSession).toHaveBeenCalledWith("cassandra-1", "app", firstOptions.clientSessionId, undefined);
  });

  it("closes a failed Cassandra cursor before disposing its client session", async () => {
    apiMock.buildTableSelectSql.mockResolvedValue('SELECT * FROM "events";');
    apiMock.executeQuery.mockResolvedValueOnce({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, session_id: "cursor-1", has_more: true }).mockRejectedValueOnce(new Error("cursor lost"));
    const closing = deferred<void>();
    apiMock.closeQuerySession.mockReturnValueOnce(closing.promise);
    const runtime = useSidebarTreeExportRuntime({
      activeNode: shallowRef({ id: "table-1", type: "table", label: "events", connectionId: "cassandra-1", database: "app", children: [] } as TreeNode),
      connectionStore: { ensureConnected: vi.fn(), getConfig: () => ({ db_type: "cassandra" }), connectionIdentifierQuote: () => '"', treeNodes: [], selectedTreeNodeIds: [] } as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });
    const exported = runtime.exportData("json");
    await vi.waitFor(() => expect(apiMock.closeQuerySession).toHaveBeenCalled());
    expect(apiMock.closeClientConnectionSession).not.toHaveBeenCalled();
    closing.reject(new Error("close failed"));
    await exported;
    expect(apiMock.closeClientConnectionSession).toHaveBeenCalledTimes(1);
    expect(apiMock.exportQueryResultJson).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith("导出失败：cursor lost", 5000);
  });

  it("preserves SQL Server legacy JSON export without enabling a new cursor path", async () => {
    apiMock.executeQuery.mockResolvedValueOnce({ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 });
    const runtime = useSidebarTreeExportRuntime({
      activeNode: shallowRef({ id: "table-1", type: "table", label: "events", connectionId: "sqlserver-1", database: "app", children: [] } as TreeNode),
      connectionStore: { ensureConnected: vi.fn(), getConfig: () => ({ db_type: "sqlserver", driver_profile: "sqlserver-legacy" }), connectionIdentifierQuote: () => '"', treeNodes: [], selectedTreeNodeIds: [] } as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });
    await runtime.exportData("json");
    expect(apiMock.executeQuery.mock.calls[0]).toHaveLength(3);
    expect(apiMock.closeClientConnectionSession).not.toHaveBeenCalled();
    expect(apiMock.exportQueryResultJson).toHaveBeenCalledWith("events.json", ["id"], [[1]]);
  });

  it("exports a mongo collection through the save-file path without a setup dialog", async () => {
    apiMock.exportMongodbQuery.mockImplementation(async (_request, onProgress) => {
      onProgress({ exportId: "export-1", status: "done", documentsRead: 3, bytesWritten: 12, elapsedMs: 4 });
      return { exportId: "export-1", documentsExported: 3, filePath: "orders.ndjson", elapsedMs: 4 };
    });
    const activeNode = shallowRef({ id: "col-1", type: "mongo-collection", label: "orders", connectionId: "conn-1", database: "shop", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "mongodb" })),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportMongoCollection("ndjson");

    expect(connectionStore.ensureConnected).toHaveBeenCalledWith("conn-1");
    expect(apiMock.exportMongodbQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-1",
        database: "shop",
        collection: "orders",
        format: "ndjson",
        filePath: "orders.ndjson",
      }),
      expect.any(Function),
    );
    expect(toastMock).toHaveBeenCalledWith("grid.exported");
  });

  it.each([true, false])("exports from the context target on the web (target is selected: %s)", async (targetIsSelected) => {
    apiMock.exportMongodbQuery.mockResolvedValue(undefined);
    const active = { id: "orders", type: "mongo-collection", label: "orders", connectionId: "conn-1", database: "shop" } as TreeNode;
    const invoices = { ...active, id: "invoices", label: "invoices" };
    const stock = { ...active, id: "stock", label: "stock" };
    const runtime = useSidebarTreeExportRuntime({
      activeNode: shallowRef(active),
      connectionStore: { ensureConnected: vi.fn(), treeNodes: [active, invoices, stock], selectedTreeNodeIds: targetIsSelected ? [active.id, invoices.id] : [invoices.id, stock.id] } as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportMongoCollection("ndjson");

    expect(apiMock.exportMongodbQuery.mock.calls.map(([request]) => [request.collection, request.filePath])).toEqual(
      targetIsSelected
        ? [
            ["orders", "orders.ndjson"],
            ["invoices", "invoices.ndjson"],
          ]
        : [["orders", "orders.ndjson"]],
    );
  });

  it.each(["bson", "bsonGzip"] as const)("exports an official-compatible %s collection dump", async (mode) => {
    apiMock.exportMongodbQuery.mockImplementation(async (_request, onProgress) => {
      onProgress({ exportId: "export-1", status: "done", documentsRead: 2, bytesWritten: 64, elapsedMs: 4 });
      return { exportId: "export-1", documentsExported: 2, filePath: "orders.bson.gz", elapsedMs: 4 };
    });
    const activeNode = shallowRef({ id: "col-1", type: "mongo-collection", label: "orders", connectionId: "conn-1", database: "shop", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "mongodb" })),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportMongoCollection(mode);

    expect(apiMock.exportMongodbQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        database: "shop",
        collection: "orders",
        format: "bson",
        gzip: mode === "bsonGzip",
        filePath: mode === "bsonGzip" ? "orders.bson.gz" : "orders.bson",
      }),
      expect.any(Function),
    );
  });

  it("loads and joins every selected DDL in tree order", async () => {
    apiMock.getTableDdl.mockResolvedValueOnce("CREATE TABLE one (id INT)").mockResolvedValueOnce("CREATE VIEW two AS SELECT 1;");
    const first = { id: "table-1", type: "table", label: "one", connectionId: "conn-1", database: "db", schema: "main" } as TreeNode;
    const second = { id: "view-1", type: "view", label: "two", connectionId: "conn-1", database: "db", schema: "main" } as TreeNode;
    const group = { id: "tables", type: "group-tables", label: "Tables", children: [first, second] } as TreeNode;
    const activeNode = shallowRef(first);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      treeNodes: [group],
      selectedTreeNodeIds: [second.id, first.id],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportStructure();

    expect(connectionStore.ensureConnected).toHaveBeenNthCalledWith(1, first.connectionId);
    expect(connectionStore.ensureConnected).toHaveBeenNthCalledWith(2, second.connectionId);
    expect(apiMock.getTableDdl).toHaveBeenNthCalledWith(1, first.connectionId, first.database, first.schema, first.label, undefined, undefined, true);
    expect(apiMock.getTableDdl).toHaveBeenNthCalledWith(2, second.connectionId, second.database, second.schema, second.label, "VIEW", undefined, true);
    expect(structurePreviewSql.value).toBe("CREATE TABLE one (id INT);\n\nCREATE VIEW two AS SELECT 1;\n");
    expect(structurePreviewTitle.value).toBe("contextMenu.exportStructurePreviewTitleMultiple");
    expect(showStructurePreviewDialog.value).toBe(true);
  });

  it("keeps the original table and export options when selection changes during XLSX preparation", async () => {
    const metadata = deferred<ColumnInfo[]>();
    apiMock.getColumns.mockReturnValueOnce(metadata.promise);
    const originalNode = { id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db-a", schema: "public", catalog: "catalog-a", children: [] } as TreeNode;
    const activeNode = shallowRef(originalNode);
    const settingsStore = exportSettings();
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn((connectionId: string) => (connectionId === "conn-1" ? '"' : "`")),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: settingsStore as never,
      acceptedSelectionIds: () => null,
    });

    const exportPromise = runtime.exportDataXlsx();
    await vi.waitFor(() => expect(apiMock.getColumns).toHaveBeenCalledWith("conn-1", "db-a", "public", "users", "catalog-a"));
    activeNode.value = { id: "table-2", type: "table", label: "orders", connectionId: "conn-2", database: "db-b", schema: "sales", children: [] } as TreeNode;
    settingsStore.editorSettings.exportBatchSize = 16;
    settingsStore.editorSettings.exportRowLimit = 10;
    settingsStore.editorSettings.dataGridExtractorOptions = { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-all" } };
    metadata.resolve([column("name")]);

    await exportPromise;

    expect(apiMock.startTableExport).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-1",
        database: "db-a",
        schema: "public",
        identifierQuote: '"',
        tableName: "users",
        filePath: "users.xlsx",
        columns: ["name"],
        batchSize: 128,
        rowLimit: 500,
        primaryKeyMode: "include",
      }),
      expect.any(Function),
    );
  });

  it("keeps explicit column order and primary keys for keyset XLSX export", async () => {
    apiMock.getColumns.mockResolvedValueOnce([column("display_name"), column("id", true), column("created_at")]);
    const activeNode = shallowRef({ id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "public", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportDataXlsx();

    expect(apiMock.startTableExport).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: ["display_name", "id", "created_at"],
        primaryKeys: ["id"],
      }),
      expect.any(Function),
    );
  });

  it("exports every selected table when multiple tables are selected", async () => {
    const first = { id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "public", children: [] } as TreeNode;
    const second = { id: "table-2", type: "table", label: "orders", connectionId: "conn-1", database: "db", schema: "public", children: [] } as TreeNode;
    const group = { id: "tables", type: "group-tables", label: "Tables", children: [first, second] } as TreeNode;
    const activeNode = shallowRef(first);
    const settingsStore = exportSettings();
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [group],
      selectedTreeNodeIds: [second.id, first.id],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: settingsStore as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("csv");

    expect(apiMock.startTableExport).toHaveBeenCalledTimes(2);
    expect(apiMock.startTableExport).toHaveBeenNthCalledWith(1, expect.objectContaining({ tableName: "users", filePath: "users.csv" }), expect.any(Function));
    expect(apiMock.startTableExport).toHaveBeenNthCalledWith(2, expect.objectContaining({ tableName: "orders", filePath: "orders.csv" }), expect.any(Function));
  });

  it("exports same-name tables from different schemas to distinct files", async () => {
    const publicUsers = { id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "public", children: [] } as TreeNode;
    const salesUsers = { id: "table-2", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "sales", children: [] } as TreeNode;
    const group = { id: "tables", type: "group-tables", label: "Tables", children: [publicUsers, salesUsers] } as TreeNode;
    const activeNode = shallowRef(publicUsers);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [group],
      selectedTreeNodeIds: [salesUsers.id, publicUsers.id],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("csv");

    expect(apiMock.startTableExport).toHaveBeenCalledTimes(2);
    expect(apiMock.startTableExport).toHaveBeenNthCalledWith(1, expect.objectContaining({ tableName: "users", filePath: "public.users.csv" }), expect.any(Function));
    expect(apiMock.startTableExport).toHaveBeenNthCalledWith(2, expect.objectContaining({ tableName: "users", filePath: "sales.users.csv" }), expect.any(Function));
  });

  it("keeps unique table names unqualified when schemas differ without collisions", async () => {
    const publicUsers = { id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "public", children: [] } as TreeNode;
    const salesOrders = { id: "table-2", type: "table", label: "orders", connectionId: "conn-1", database: "db", schema: "sales", children: [] } as TreeNode;
    const group = { id: "tables", type: "group-tables", label: "Tables", children: [publicUsers, salesOrders] } as TreeNode;
    const activeNode = shallowRef(publicUsers);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [group],
      selectedTreeNodeIds: [salesOrders.id, publicUsers.id],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("csv");

    expect(apiMock.startTableExport).toHaveBeenCalledTimes(2);
    expect(apiMock.startTableExport).toHaveBeenNthCalledWith(1, expect.objectContaining({ filePath: "users.csv" }), expect.any(Function));
    expect(apiMock.startTableExport).toHaveBeenNthCalledWith(2, expect.objectContaining({ filePath: "orders.csv" }), expect.any(Function));
  });

  it("exports only tables in the active execution context when the selection spans connections", async () => {
    const localUsers = { id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "public", children: [] } as TreeNode;
    const foreignOrders = { id: "table-2", type: "table", label: "orders", connectionId: "conn-2", database: "db", schema: "public", children: [] } as TreeNode;
    const foreignDatabase = { id: "db-b", type: "database", label: "db", connectionId: "conn-2", children: [foreignOrders] } as TreeNode;
    const localGroup = { id: "tables", type: "group-tables", label: "Tables", children: [localUsers] } as TreeNode;
    const localDatabase = { id: "db-a", type: "database", label: "db", connectionId: "conn-1", children: [localGroup] } as TreeNode;
    const activeNode = shallowRef(localUsers);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [localDatabase, foreignDatabase],
      selectedTreeNodeIds: [foreignOrders.id, localUsers.id],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("csv");

    expect(apiMock.startTableExport).toHaveBeenCalledTimes(1);
    expect(apiMock.startTableExport).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "conn-1", tableName: "users", filePath: "users.csv" }), expect.any(Function));
  });

  it("keeps single-table export behavior when only one table is selected", async () => {
    const activeNode = shallowRef({ id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "public", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("csv");

    expect(apiMock.startTableExport).toHaveBeenCalledOnce();
    expect(apiMock.startTableExport).toHaveBeenCalledWith(expect.objectContaining({ tableName: "users", filePath: "users.csv" }), expect.any(Function));
  });

  it("follows the include-database-name setting for SQL INSERT exports", async () => {
    const activeNode = shallowRef({ id: "table-1", type: "table", label: "events", connectionId: "conn-1", database: "warehouse", schema: "warehouse", children: [] } as TreeNode);
    const settingsStore = exportSettings();
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "mysql" })),
      connectionIdentifierQuote: vi.fn(() => "`"),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: settingsStore as never,
      acceptedSelectionIds: () => null,
    });

    // 设置关闭（默认）：INSERT 目标省略库名，恢复脚本不受目标库影响 (#10771)。
    await runtime.exportData("sql");
    expect(apiMock.startTableExport).toHaveBeenLastCalledWith(expect.objectContaining({ format: "sql", omitDatabaseQualifier: true }), expect.any(Function));

    // 设置开启：保留限定名。
    settingsStore.editorSettings.generateSqlIncludeDatabaseName = true;
    await runtime.exportData("sql");
    expect(apiMock.startTableExport).toHaveBeenLastCalledWith(expect.objectContaining({ format: "sql", omitDatabaseQualifier: false }), expect.any(Function));
  });

  it("rejects compatibility SQL export before creating output or connecting", async () => {
    const activeNode = shallowRef({ id: "table-1", type: "table", label: "events", connectionId: "conn-1", database: "warehouse", schema: "warehouse", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: () => ({ db_type: "mysql", url_params: "dataCharset=GBK" }),
      connectionIdentifierQuote: () => "`",
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({ activeNode, connectionStore: connectionStore as never, settingsStore: exportSettings() as never, acceptedSelectionIds: () => null });
    await runtime.exportData("sql");
    expect(connectionStore.ensureConnected).not.toHaveBeenCalled();
    expect(apiMock.startTableExport).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith("connection.mysqlDataCharsetExportHint", 5000);
  });

  it.each([
    ["source", undefined],
    ["standard", "standard"],
  ] as const)("serializes the %s SQL INSERT dialect for a table export", async (expectedDialect, requestedDialect) => {
    const activeNode = shallowRef({ id: "table-1", type: "table", label: "users", connectionId: "conn-1", database: "db", schema: "dbo", children: [] } as TreeNode);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "sqlserver" })),
      connectionIdentifierQuote: vi.fn(() => "["),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      activeNode,
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportData("sql", requestedDialect);

    expect(apiMock.startTableExport).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "sql",
        insertDialect: expectedDialect,
        identifierQuote: "[",
      }),
      expect.any(Function),
    );
  });

  it.each([false, true])("exports VictoriaMetrics XLSX from one query with the configured row cap enabled=%s", async (capped) => {
    const node = { id: "metric", type: "table", label: "metric", connectionId: "metrics", database: "default" } as TreeNode;
    const settingsStore = exportSettings();
    settingsStore.editorSettings.exportRowLimitEnabled = capped;
    settingsStore.editorSettings.exportRowLimit = 100;
    const rows = Array.from({ length: 120 }, (_, index) => [index + 1]);
    apiMock.getColumns.mockResolvedValueOnce([column("value")]);
    apiMock.executeQuery.mockResolvedValueOnce({ columns: ["value"], rows, affected_rows: 0, execution_time_ms: 0 });
    const runtime = useSidebarTreeExportRuntime({
      activeNode: shallowRef(node),
      connectionStore: { ensureConnected: vi.fn(), getConfig: () => ({ db_type: "victoriametrics" }), connectionIdentifierQuote: () => '"', treeNodes: [node], selectedTreeNodeIds: [] } as never,
      settingsStore: settingsStore as never,
      acceptedSelectionIds: () => null,
    });

    await runtime.exportDataXlsx();

    expect(apiMock.executeQuery).toHaveBeenCalledExactlyOnceWith("metrics", "default", '{__name__="metric"}[1h]');
    expect(apiMock.exportQueryResultXlsx.mock.calls[0]?.[5]).toEqual(capped ? rows.slice(0, 100) : rows);
    expect(apiMock.exportQueryResultXlsx).toHaveBeenCalledOnce();
    expect(apiMock.startTableExport).not.toHaveBeenCalled();
  });

  it("exports selectedTables as XLSX without resetting sidebar structure preview state on dispose", async () => {
    apiMock.getColumns.mockResolvedValueOnce([column("id", true), column("name")]).mockResolvedValueOnce([column("order_id", true)]);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const scope = effectScope();
    showStructurePreviewDialog.value = true;
    isLoadingStructurePreview.value = true;
    try {
      const runtime = scope.run(() =>
        useSidebarTreeExportRuntime({
          connectionStore: connectionStore as never,
          settingsStore: exportSettings() as never,
          selectedTables: () => [
            { id: "table:public:users", label: "users", connectionId: "conn-1", database: "app", schema: "public" },
            { id: "table:public:orders", label: "orders", connectionId: "conn-1", database: "app", schema: "public" },
          ],
        }),
      )!;

      await runtime.exportDataXlsx();

      expect(apiMock.startTableExport).toHaveBeenCalledTimes(2);
      expect(apiMock.startTableExport).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          connectionId: "conn-1",
          database: "app",
          schema: "public",
          tableName: "users",
          filePath: "users.xlsx",
          format: "xlsx",
          columns: ["id", "name"],
          primaryKeys: ["id"],
        }),
        expect.any(Function),
      );
      expect(apiMock.startTableExport).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          connectionId: "conn-1",
          database: "app",
          schema: "public",
          tableName: "orders",
          filePath: "orders.xlsx",
          format: "xlsx",
          columns: ["order_id"],
          primaryKeys: ["order_id"],
        }),
        expect.any(Function),
      );

      scope.stop();
      expect(isLoadingStructurePreview.value).toBe(true);
    } finally {
      scope.stop();
      showStructurePreviewDialog.value = false;
      isLoadingStructurePreview.value = false;
    }
  });

  it("sanitizes special characters and deduplicates case-insensitive batch export filenames", async () => {
    apiMock.getColumns.mockResolvedValue([column("id", true)]);
    const connectionStore = {
      ensureConnected: vi.fn(),
      getConfig: vi.fn(() => ({ db_type: "postgres" })),
      connectionIdentifierQuote: vi.fn(() => '"'),
      treeNodes: [],
      selectedTreeNodeIds: [],
    };
    const runtime = useSidebarTreeExportRuntime({
      connectionStore: connectionStore as never,
      settingsStore: exportSettings() as never,
      selectedTables: () => [
        { id: "t1", label: "Users", connectionId: "conn-1", database: "app", schema: "public" },
        { id: "t2", label: "users", connectionId: "conn-1", database: "app", schema: "public" },
        { id: "t3", label: "a/b", connectionId: "conn-1", database: "app", schema: "public" },
        { id: "t4", label: "a:b", connectionId: "conn-1", database: "app", schema: "public" },
        { id: "t5", label: "...", connectionId: "conn-1", database: "app", schema: "public" },
      ],
    });

    await runtime.exportDataXlsx();

    expect(apiMock.startTableExport.mock.calls.map(([request]) => request.filePath)).toEqual(["Users.xlsx", "users-2.xlsx", "a_b.xlsx", "a_b-2.xlsx", "table.xlsx"]);
  });
});
