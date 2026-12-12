import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executeMulti = vi.fn();
const executeQuery = vi.fn();
const analyzeEditableQueryEditability = vi.fn();
const getColumns = vi.fn();
const listIndexes = vi.fn();
const listObjects = vi.fn();
const getConnectionConfig = vi.fn();
const lookupLocalCompletionTables = vi.fn();
const buildSortedQuerySql = vi.fn();
const buildDataGridCountSql = vi.fn();
const prepareQueryPaginationExecutionPlan = vi.fn(async (options) => ({
  sqlToExecute: options.sql,
  pageSql: undefined,
  pageLimit: undefined,
  pageOffset: undefined,
  countSql: undefined,
  useAgentResultSession: false,
}));
const editorSettings = {
  pageSize: 100,
  autoCalculateTotalRows: false,
};

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability,
  buildDataGridCountSql,
  buildSortedQuerySql,
  closeClientConnectionSession: vi.fn().mockResolvedValue(undefined),
  closeQuerySession: vi.fn().mockResolvedValue(undefined),
  executeMulti,
  executeQuery,
  getColumns,
  listIndexes,
  listObjects,
  prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: getConnectionConfig,
    lookupLocalCompletionTables,
    recordConnectionLostError: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings,
  }),
}));

function column(name: string, comment: string | null, isPrimaryKey = false, characterMaximumLength: number | null = 64) {
  return {
    name,
    data_type: "varchar",
    is_nullable: true,
    column_default: null,
    is_primary_key: isPrimaryKey,
    extra: null,
    comment,
    character_maximum_length: characterMaximumLength,
    numeric_precision: null,
    numeric_scale: null,
  };
}

const ordersColumns = [column("id", "订单ID", true), column("user_id", "下单用户"), column("amount", "订单金额")];
const usersColumns = [column("id", "用户ID", true), column("name", "用户名")];

/** SELECT a.id, a.user_id, b.id, b.name FROM orders a JOIN users b ON a.user_id = b.id */
const joinAnalysis = {
  editable: true,
  analysis: {
    schema: undefined,
    tableName: "orders",
    tableAlias: "a",
    selectStar: false,
    columns: [
      { sourceName: "id", sourceKey: "a", resultName: "id", expression: "a.id" },
      { sourceName: "user_id", sourceKey: "a", resultName: "user_id", expression: "a.user_id" },
      { sourceName: "id", sourceKey: "b", resultName: "id_1", expression: "b.id" },
      { sourceName: "name", sourceKey: "b", resultName: "name", expression: "b.name" },
    ],
    sources: [
      { key: "a", tableName: "orders", alias: "a" },
      { key: "b", tableName: "users", alias: "b" },
    ],
    multiSource: true,
    allowInsertDelete: false,
  },
};

describe("queryStore multi-source result column comments", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { clearTableMetadataCache } = await import("@/lib/metadata/tableMetadataCache");
    clearTableMetadataCache();
    setActivePinia(createPinia());
    getConnectionConfig.mockReturnValue({ id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app", query_timeout_secs: 30 });
    getColumns.mockImplementation(async (_connectionId: string, _database: string, _schema: string, table: string) => (table === "orders" ? ordersColumns : usersColumns));
    listIndexes.mockResolvedValue([]);
    listObjects.mockResolvedValue([]);
    lookupLocalCompletionTables.mockReturnValue([]);
    analyzeEditableQueryEditability.mockResolvedValue(joinAnalysis);
    buildSortedQuerySql.mockResolvedValue({ ok: true, sql: `${"SELECT *"} ORDER BY 1` });
    buildDataGridCountSql.mockResolvedValue("SELECT COUNT(*) FROM `orders`");
    executeQuery.mockResolvedValue({
      columns: ["row_count"],
      rows: [[0]],
      affected_rows: 0,
      execution_time_ms: 1,
    });
    executeMulti.mockResolvedValue([
      {
        columns: ["id", "user_id", "id_1", "name"],
        rows: [[1, 100, 7, "Alice"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);
  });

  afterEach(() => {
    expect(listObjects).not.toHaveBeenCalled();
  });

  it("stores per-ordinal comments and source identity for every JOIN source column", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT a.id, a.user_id, b.id, b.name FROM orders a JOIN users b ON a.user_id = b.id");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());

    // Both sources return their primary key, so each has its own write target.
    expect(tab.queryEditabilityReason).toBeUndefined();
    expect(tab.queryAnalysis).toMatchObject({ multiSource: true, allowInsert: false, allowDelete: false });
    expect(tab.queryWriteTargets?.map((target) => target.tableMeta.tableName)).toEqual(["orders", "users"]);
    expect(tab.queryWriteTargets?.map((target) => target.tableMeta.primaryKeys)).toEqual([["id"], ["id"]]);
    expect(tab.queryWriteTargets?.map((target) => target.sourceColumns)).toEqual([
      ["id", "user_id", undefined, undefined],
      [undefined, undefined, "id", "name"],
    ]);

    // Comments are indexed by result ordinal, so the second `id` (users.id)
    // keeps its own comment instead of first-source-wins on the name.
    expect(tab.resultColumnComments).toEqual(["订单ID", "下单用户", "用户ID", "用户名"]);
    // Declared lengths come from source ColumnInfo, not bare ResultSet types.
    expect(tab.resultColumnTypeLabels).toEqual(["varchar(64)", "varchar(64)", "varchar(64)", "varchar(64)"]);

    // The display mapping carries both source identity and physical table
    // identity per ordinal, so display-only features can share table settings.
    expect(tab.queryDisplaySourceColumns).toEqual([
      { sourceKey: "a", sourceColumn: "id", database: "app", schema: "app", tableName: "orders" },
      { sourceKey: "a", sourceColumn: "user_id", database: "app", schema: "app", tableName: "orders" },
      { sourceKey: "b", sourceColumn: "id", database: "app", schema: "app", tableName: "users" },
      { sourceKey: "b", sourceColumn: "name", database: "app", schema: "app", tableName: "users" },
    ]);
  });

  it("waits for JOIN column comments without waiting for indexes", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const columnsReady = Promise.withResolvers<void>();
    const indexesReady = Promise.withResolvers<[]>();
    getColumns.mockImplementation(async (_connectionId: string, _database: string, _schema: string, table: string) => {
      await columnsReady.promise;
      return table === "orders" ? ordersColumns : usersColumns;
    });
    listIndexes.mockReturnValue(indexesReady.promise);

    await store.executeTabSql(tabId, "SELECT a.id, a.user_id, b.id, b.name FROM orders a JOIN users b ON a.user_id = b.id");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    const waiting = vi.fn();
    const displayReady = store.waitForQueryDisplayMetadata(tab.result!).then(waiting);
    try {
      await Promise.resolve();
      expect(waiting).not.toHaveBeenCalled();
      columnsReady.resolve();
      await displayReady;
      expect(tab.resultColumnComments).toEqual(["订单ID", "下单用户", "用户ID", "用户名"]);
      expect(tab.queryAnalysis).toBeUndefined();
    } finally {
      columnsReady.resolve();
      indexesReady.resolve([]);
    }
    await vi.waitFor(() => expect(tab.queryAnalysis?.multiSource).toBe(true));
  });

  it("uses the Dameng query session schema for self-join comments after SET SCHEMA", async () => {
    getConnectionConfig.mockReturnValue({ id: "dameng-1", name: "Dameng", db_type: "dameng", database: "SYSDBA", query_timeout_secs: 30 });
    const { analyzeEditableQueryEditability: analyze } = await import("@/lib/sql/sqlAnalysis");
    analyzeEditableQueryEditability.mockImplementation(async (sql: string) => analyze(sql));
    const sql = "SELECT t.REC_CREATOR, t.ITEM_CODE, t1.ITEM_CNAME FROM TDEMO1 t, TDEMO1 t1 WHERE t.CODESET_CODE = t1.CODESET_CODE";
    const cols = [column("REC_CREATOR", "创建人"), column("ITEM_CODE", "代码明细编号"), column("ITEM_CNAME", "代码明细名称"), column("CODESET_CODE", "代码集编号", true)];
    const result = () => ({ columns: ["REC_CREATOR", "ITEM_CODE", "ITEM_CNAME"], rows: [["user", "001", "项目"]], affected_rows: 0, execution_time_ms: 1 });
    const statementStatus = { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
    getColumns.mockImplementation(async (_connection, _database, schema, table) => (schema === "MixedSchema" && table === "TDEMO1" ? cols : []));
    executeMulti.mockImplementation(async (_id, _database, statement: string) => {
      if (statement.includes("MISSING_SCHEMA")) throw new Error("Schema not found");
      if (/SET SCHEMA/i.test(statement)) return [{ ...statementStatus }];
      return [result()];
    });

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("dameng-1", "SYSDBA", "Query");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    await store.executeTabSql(tabId, '/* switch schema */ SET SCHEMA "MixedSchema"');
    await store.executeTabSql(tabId, "SET SCHEMA MISSING_SCHEMA");
    await store.executeTabSql(tabId, sql);
    await store.waitForQueryDisplayMetadata(tab.result!);

    expect(tab.schema).toBeUndefined();
    expect(tab.resultColumnComments).toEqual(["创建人", "代码明细编号", "代码明细名称"]);
    expect(getColumns).toHaveBeenCalledWith("dameng-1", "SYSDBA", "MixedSchema", "TDEMO1", undefined);
    expect(getColumns).not.toHaveBeenCalledWith("dameng-1", "SYSDBA", "MISSING_SCHEMA", "TDEMO1", undefined);

    await store.executeTabSql(tabId, sql, { openInNewResultTab: true });
    expect(tab.activeResultRunId).toBeTruthy();
    tab.resultCountSql = "select count(*) from TDEMO1";
    executeQuery.mockResolvedValueOnce({ columns: ["COUNT"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 });
    await store.countTabResultRows(tabId);
    expect(executeQuery.mock.calls.at(-1)?.[3]).toBe("MixedSchema");

    const otherTabId = store.createTab("dameng-1", "SYSDBA", "Another query", "query", undefined, undefined, undefined, { forceNew: true });
    await store.executeTabSql(otherTabId, sql);
    const otherTab = store.tabs.find((item) => item.id === otherTabId)!;
    await store.waitForQueryDisplayMetadata(otherTab.result!);
    expect(otherTab.resultColumnComments).toEqual([undefined, undefined, undefined]);
  });

  it("loads display comments for a joined bare-star result without enabling edits", async () => {
    getConnectionConfig.mockReturnValue({ id: "oracle-1", name: "Oracle", db_type: "oracle", database: "XE", query_timeout_secs: 30 });
    analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "complex-source" });
    const oracleOrdersColumns = ordersColumns.map((item) => ({ ...item, name: item.name.toUpperCase() }));
    const oracleUsersColumns = usersColumns.map((item) => ({ ...item, name: item.name.toUpperCase() }));
    getColumns.mockImplementation(async (_connectionId: string, _database: string, _schema: string, table: string) => (table === "ORDERS_10K" ? oracleOrdersColumns : oracleUsersColumns));
    executeMulti.mockResolvedValue([
      {
        columns: ["ID", "ORDER_NO", "ID", "NAME"],
        rows: [[1, "O1", 7, "Alice"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "XE", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM ORDERS_10K a JOIN USERS b ON a.ID = b.ID");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual(["订单ID", "下单用户", "订单金额", "用户ID"]);
    expect(tab.queryAnalysis).toBeUndefined();
    expect(tab.queryEditabilityReason).toBe("complex-source");
  });

  it("resolves a uniquely qualified unqualified alias back to its physical column", async () => {
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: undefined,
        tableName: "orders",
        tableAlias: "a",
        selectStar: false,
        columns: [
          { sourceName: "id", sourceKey: "a", resultName: "id", expression: "a.id" },
          { sourceName: "name", sourceKey: undefined, resultName: "username", expression: "name" },
        ],
        sources: [
          { key: "a", tableName: "orders", alias: "a" },
          { key: "b", tableName: "users", alias: "b" },
        ],
        multiSource: true,
        allowInsertDelete: false,
      },
    });
    executeMulti.mockResolvedValue([
      {
        columns: ["id", "username"],
        rows: [[1, "Alice"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    // `name` exists only in users across the joined sources, so the unqualified
    // alias resolves back to users.name despite the binder never seeing a key.
    await store.executeTabSql(tabId, "SELECT a.id, name AS username FROM orders a JOIN users b ON a.user_id = b.id");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual(["订单ID", "用户名"]);
    expect(tab.queryDisplaySourceColumns).toEqual([
      { sourceKey: "a", sourceColumn: "id", database: "app", schema: "app", tableName: "orders" },
      { sourceKey: "b", sourceColumn: "name", database: "app", schema: "app", tableName: "users" },
    ]);
  });

  it("returns no comment for an ambiguous unqualified column shared by several sources", async () => {
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: undefined,
        tableName: "orders",
        tableAlias: "a",
        selectStar: false,
        columns: [{ sourceName: "id", sourceKey: undefined, resultName: "id", expression: "id" }],
        sources: [
          { key: "a", tableName: "orders", alias: "a" },
          { key: "b", tableName: "users", alias: "b" },
        ],
        multiSource: true,
        allowInsertDelete: false,
      },
    });
    executeMulti.mockResolvedValue([
      {
        columns: ["id"],
        rows: [[1]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    // Both orders and users expose `id`; the unqualified reference is
    // ambiguous, so the result column must not claim either table's comment.
    await store.executeTabSql(tabId, "SELECT id FROM orders a JOIN users b ON a.user_id = b.id");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual([undefined]);
    expect(tab.queryDisplaySourceColumns).toEqual([undefined]);
  });

  it("resolves quoted mixed-case identifiers exactly, per the database's rules", async () => {
    getConnectionConfig.mockReturnValue({ id: "pg-1", name: "PostgreSQL", db_type: "postgres", database: "app", query_timeout_secs: 30 });
    const quotedOrders = [column("id", "订单ID", true), column("ID", "大写ID"), column("user_id", "下单用户")];
    const quotedUsers = [column("id", "用户ID", true), column("Name", "大写Name")];
    getColumns.mockImplementation(async (_connectionId: string, _database: string, _schema: string, table: string) => (table === "orders" ? quotedOrders : quotedUsers));
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: undefined,
        tableName: "orders",
        tableAlias: "a",
        selectStar: false,
        columns: [
          { sourceName: "id", sourceNameQuoted: false, sourceKey: "a", resultName: "id", expression: "a.id" },
          { sourceName: "ID", sourceNameQuoted: true, sourceKey: "a", resultName: "ID", expression: 'a."ID"' },
          { sourceName: "Name", sourceNameQuoted: true, sourceKey: "b", resultName: "Name", expression: 'b."Name"' },
        ],
        sources: [
          { key: "a", tableName: "orders", alias: "a" },
          { key: "b", tableName: "users", alias: "b" },
        ],
        multiSource: true,
        allowInsertDelete: false,
      },
    });
    executeMulti.mockResolvedValue([
      {
        columns: ["id", "ID", "Name"],
        rows: [[1, 9, "Alice"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "Query");

    await store.executeTabSql(tabId, 'SELECT a.id, a."ID", b."Name" FROM orders a JOIN users b ON a.user_id = b.id');

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());

    // Quoted `"ID"` stays distinct from unquoted `id`; the global lower-casing
    // of the previous map would have collapsed them.
    expect(tab.resultColumnComments).toEqual(["订单ID", "大写ID", "大写Name"]);
    expect(tab.queryDisplaySourceColumns).toEqual([
      { sourceKey: "a", sourceColumn: "id", database: "app", schema: undefined, tableName: "orders" },
      { sourceKey: "a", sourceColumn: "ID", database: "app", schema: undefined, tableName: "orders" },
      { sourceKey: "b", sourceColumn: "Name", database: "app", schema: undefined, tableName: "users" },
    ]);
  });

  it("keeps duplicate result column names resolved in projection order", async () => {
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: undefined,
        tableName: "orders",
        tableAlias: "a",
        selectStar: false,
        columns: [
          { sourceName: "id", sourceKey: "a", resultName: "id", expression: "a.id" },
          { sourceName: "id", sourceKey: "b", resultName: "id", expression: "b.id" },
        ],
        sources: [
          { key: "a", tableName: "orders", alias: "a" },
          { key: "b", tableName: "users", alias: "b" },
        ],
        multiSource: true,
        allowInsertDelete: false,
      },
    });
    executeMulti.mockResolvedValue([
      {
        columns: ["id", "id_1"],
        rows: [[1, 7]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    // The driver renames the second `id` to `id_1`; ordinal mapping still
    // resolves column #1 to users.id instead of failing to match by name.
    await store.executeTabSql(tabId, "SELECT a.id, b.id FROM orders a JOIN users b ON a.user_id = b.id");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual(["订单ID", "用户ID"]);
    expect(tab.queryDisplaySourceColumns).toEqual([
      { sourceKey: "a", sourceColumn: "id", database: "app", schema: "app", tableName: "orders" },
      { sourceKey: "b", sourceColumn: "id", database: "app", schema: "app", tableName: "users" },
    ]);
  });

  it("stores physical source identities for single-source result columns", async () => {
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: undefined,
        tableName: "orders",
        selectStar: false,
        columns: [
          { sourceName: "id", sourceKey: "orders:0", resultName: "id", expression: "id" },
          { sourceName: "amount", sourceKey: "orders:0", resultName: "amount", expression: "amount" },
        ],
      },
    });
    getColumns.mockResolvedValue(ordersColumns);
    executeMulti.mockResolvedValue([
      {
        columns: ["id", "amount"],
        rows: [[1, 9.99]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT id, amount FROM orders");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.tableMeta?.tableName).toBe("orders"));
    expect(tab.resultColumnComments).toBeUndefined();
    expect(tab.queryDisplaySourceColumns).toEqual([
      { sourceKey: "orders:0", sourceColumn: "id", database: "app", schema: "app", tableName: "orders" },
      { sourceKey: "orders:0", sourceColumn: "amount", database: "app", schema: "app", tableName: "orders" },
    ]);
    expect(tab.querySourceColumns).toEqual(["id", "amount"]);
  });

  it("stores PostgreSQL keyless SELECT-star comments by result ordinal without changing editability", async () => {
    getConnectionConfig.mockReturnValue({ id: "pg-1", name: "PostgreSQL", db_type: "postgres", database: "app", query_timeout_secs: 30 });
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: "public",
        tableName: "people",
        selectStar: true,
        columns: [],
      },
    });
    getColumns.mockResolvedValue([column("name", "姓名"), column("email", "邮箱")]);
    executeMulti.mockResolvedValue([
      {
        columns: ["name", "email"],
        rows: [["Alice", "alice@example.com"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM public.people");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual(["姓名", "邮箱"]);
    expect(tab.tableMeta?.primaryKeys).toEqual([]);
    expect(tab.queryAnalysis).toBeDefined();
    expect(tab.queryEditabilityReason).toBeUndefined();
  });

  it("resolves unqualified PostgreSQL metadata through search_path when no schema is selected", async () => {
    getConnectionConfig.mockReturnValue({ id: "pg-1", name: "PostgreSQL", db_type: "postgres", database: "app", query_timeout_secs: 30 });
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: undefined,
        tableName: "people",
        selectStar: true,
        columns: [],
      },
    });
    getColumns.mockResolvedValue([column("name", "姓名"), column("email", "邮箱")]);
    executeMulti.mockResolvedValue([
      {
        columns: ["name", "email"],
        rows: [["Alice", "alice@example.com"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM people");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toEqual(["姓名", "邮箱"]));
    expect(getColumns).toHaveBeenCalledWith("pg-1", "app", "", "people", undefined);
    expect(listIndexes).toHaveBeenCalledWith("pg-1", "app", "", "people", undefined);
  });

  it("does not add explicit result comments to an adjacent keyed PostgreSQL query", async () => {
    getConnectionConfig.mockReturnValue({ id: "pg-1", name: "PostgreSQL", db_type: "postgres", database: "app", query_timeout_secs: 30 });
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: "public",
        tableName: "people",
        selectStar: true,
        columns: [],
      },
    });
    getColumns.mockResolvedValue([column("id", "编号", true), column("name", "姓名")]);
    executeMulti.mockResolvedValue([
      {
        columns: ["id", "name"],
        rows: [[1, "Alice"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM public.people");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.tableMeta?.primaryKeys).toEqual(["id"]));
    expect(tab.resultColumnComments).toBeUndefined();
    expect(tab.queryAnalysis).toBeDefined();
    expect(tab.queryEditabilityReason).toBeUndefined();
  });

  it("keeps keyless ordinal metadata empty when PostgreSQL columns have no comments", async () => {
    getConnectionConfig.mockReturnValue({ id: "pg-1", name: "PostgreSQL", db_type: "postgres", database: "app", query_timeout_secs: 30 });
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: "public",
        tableName: "people",
        selectStar: true,
        columns: [],
      },
    });
    getColumns.mockResolvedValue([column("name", null), column("email", null)]);
    executeMulti.mockResolvedValue([
      {
        columns: ["name", "email"],
        rows: [["Alice", "alice@example.com"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM public.people");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual([undefined, undefined]);
  });

  it("resolves an aggregate label back to its single base column for display comments", async () => {
    analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "aggregation" });
    executeMulti.mockResolvedValue([
      {
        columns: ["amount", "user_id"],
        rows: [["10.00", 100]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT MAX(amount) AS amount, user_id FROM orders GROUP BY user_id");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    // The aggregate has no direct column reference, but with one source its
    // label still identifies the physical column whose comment the user
    // expects to see above the result.
    expect(tab.resultColumnComments).toEqual(["订单金额", "下单用户"]);
    expect(tab.resultColumnTypeLabels).toEqual(["varchar(64)", "varchar(64)"]);
    // Display-only fallback: an aggregate must not gain a writable source
    // identity that the SQL binder did not prove.
    expect(tab.queryDisplaySourceColumns).toEqual([undefined, expect.objectContaining({ sourceColumn: "user_id" })]);
  });

  it("does not attribute an aggregate whose label does not name its input column", async () => {
    analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "aggregation" });
    executeMulti.mockResolvedValue([
      {
        columns: ["id", "user_id"],
        rows: [[2, 100]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT COUNT(*) AS id, user_id FROM orders GROUP BY user_id");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual([undefined, "下单用户"]);
  });

  it("keeps unsupported keyless row predicates read-only while surfacing comments", async () => {
    getConnectionConfig.mockReturnValue({ id: "trino-1", name: "Trino", db_type: "trino", database: "app", query_timeout_secs: 30 });
    analyzeEditableQueryEditability.mockResolvedValue({
      editable: true,
      analysis: {
        schema: "public",
        tableName: "people",
        selectStar: true,
        columns: [],
      },
    });
    getColumns.mockResolvedValue([column("name", "display name")]);
    executeMulti.mockResolvedValue([
      {
        columns: ["name"],
        rows: [["Alice"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("trino-1", "app", "Query");

    await store.executeTabSql(tabId, "SELECT * FROM public.people");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    await vi.waitFor(() => expect(tab.resultColumnComments).toBeDefined());
    expect(tab.resultColumnComments).toEqual(["display name"]);
    expect(tab.queryAnalysis).toBeUndefined();
    expect(tab.querySourceColumns).toBeUndefined();
    expect(tab.queryEditabilityReason).toBe("no-primary-key");
  });
});
