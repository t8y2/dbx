import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { effectScope, shallowRef, type EffectScope } from "vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { CONNECTION_CLOSED_BY_USER_MESSAGE } from "@/stores/connection/connectionLifecycle";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
import * as api from "@/lib/backend/api";
import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { configureMetadataRuntimeCache, getConfiguredMetadataCacheMemoryMb } from "@/lib/metadata/metadataRuntimeCache";

const scopes: EffectScope[] = [];
const defaultBudget = getConfiguredMetadataCacheMemoryMb();
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  configureMetadataRuntimeCache(defaultBudget);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function mockStore() {
  return {
    acquireEditorCompletionCache: createEditorCompletionCachePool().acquire,
    getConfig: vi.fn(() => ({ username: "alice", db_type: "postgres" })),
    completionCacheRevision: vi.fn(() => 0),
    isConnectionClosedByUser: vi.fn(() => false),
    refreshCompletionSchemas: vi.fn(async () => ["public"]),
    listCompletionTables: vi.fn(async () => [{ name: "orders" }]),
    lookupLocalCompletionColumns: vi.fn(() => []),
    listCompletionColumns: vi.fn(async () => [{ table: "orders", name: "id" }]),
    listCompletionForeignKeys: vi.fn(async () => [{ name: "fk", column: "id", ref_table: "users", ref_column: "id" }]),
  };
}

function editor(store: object, options: Record<string, unknown> = {}) {
  const scope = effectScope();
  scopes.push(scope);
  const props = { connectionId: "c", databaseType: "postgres", database: "db", schema: "public", clientSessionId: String(scopes.length), ...options };
  const dispatch = vi.fn();
  const metadata = scope.run(() =>
    useQueryEditorCompletionMetadata({
      props,
      view: shallowRef({ dispatch }),
      connectionStore: store,
      sqlBehaviorDialect: () => "postgres",
      maxCompletionTables: 200,
    } as unknown as Parameters<typeof useQueryEditorCompletionMetadata>[0]),
  )!;
  return { metadata, props, dispatch, close: () => scope.stop() };
}

describe("editor metadata shared within a connection", () => {
  it("shares projections across 30 tabs, then drops them on last close", async () => {
    const store = mockStore();
    const tabs = Array.from({ length: 30 }, () => editor(store));
    const first = tabs[0].metadata;
    const table = { name: "orders" };
    await Promise.all(tabs.map((tab) => tab.metadata.prefetchCompletionTables()));
    expect(store.listCompletionTables).toHaveBeenCalledTimes(1);
    expect(store.listCompletionColumns).not.toHaveBeenCalled();
    await first.ensureColumnsForTable(table);
    await first.ensureForeignKeysForTables([table]);
    first.cachePrefixColumns(first.completionPrefixCacheKey(table, undefined, "te"), [{ name: "test", table: "orders" }]);
    first.cachedCompletionObjectsByScope.set("public", [{ name: "test", type: "function" }]);
    for (const { metadata } of tabs) {
      await metadata.ensureColumnsForTable(table);
      await metadata.ensureForeignKeysForTables([table]);
      expect(metadata.cachedTables).toBe(first.cachedTables);
      expect(metadata.cachedColumnsByTable).toBe(first.cachedColumnsByTable);
      expect(metadata.cachedForeignKeysByTable).toBe(first.cachedForeignKeysByTable);
      expect(metadata.cachedCompletionObjectsByScope).toBe(first.cachedCompletionObjectsByScope);
      expect(metadata.lookupCachedPrefixColumns(table, undefined, "TE")?.[0].name).toBe("test");
    }
    expect(store.listCompletionColumns).toHaveBeenCalledTimes(1);
    expect(store.listCompletionForeignKeys).toHaveBeenCalledTimes(1);
    const map = first.cachedColumnsByTable;
    tabs[0].close();
    expect(map.size).toBe(1);
    tabs.slice(1).forEach((tab) => tab.close());
    expect(map.size).toBe(0);
    expect(editor(store).metadata.cachedTables).toEqual([]);
  });

  it("isolates stores, identities, contexts, case-sensitive scopes and quoted identifiers", async () => {
    const store = mockStore();
    const a = editor(store).metadata;
    await a.ensureColumnsForTable({ name: "orders" });
    for (const options of [{ connectionId: "c2" }, { database: "DB" }, { schema: "Public" }, { catalog: "external" }, { databaseType: "mysql" }, { completionContextVersion: 1 }]) {
      expect(editor(store, options).metadata.cachedColumnsByTable.size).toBe(0);
    }
    expect(editor(mockStore()).metadata.cachedColumnsByTable.size).toBe(0);
    expect(a.getCachedColumnsForTable({ name: "orders", nameQuoted: true })).toBeUndefined();
    store.getConfig.mockReturnValue({ username: "bob", db_type: "postgres" });
    expect(editor(store).metadata.cachedColumnsByTable.size).toBe(0);
  });

  it.each(["starrocks", "doris"])("按解析后的目录和数据库隔离同名表，兼容新旧引用并跨编辑器复用（%s）", async (databaseType) => {
    const store = mockStore();
    store.getConfig.mockReturnValue({ username: "alice", db_type: databaseType });
    const options = { databaseType, database: "app_db", schema: undefined };
    const first = editor(store, options).metadata;
    const second = editor(store, options).metadata;
    const hive = { name: "users", catalog: "hive_catalog", database: "ods_db" };
    const iceberg = { ...hive, catalog: "iceberg_catalog" };
    const other = { ...hive, database: "dwd_db" };
    const legacyHive = { name: "users", database: "HIVE_CATALOG", schema: "ods_db" };
    const legacyIceberg = { name: "users", database: "iceberg_catalog", schema: "ods_db" };
    const hiveColumns = [{ table: "users", name: "hive_id" }];
    const icebergColumns = [{ table: "users", name: "iceberg_id" }];
    const otherColumns = [{ table: "users", name: "dwd_id" }];
    store.listCompletionColumns.mockResolvedValueOnce(hiveColumns).mockResolvedValueOnce(icebergColumns).mockResolvedValueOnce(otherColumns);

    expect(await first.ensureColumnsForTable(hive)).toEqual(hiveColumns);
    expect(await first.ensureColumnsForTable(iceberg)).toEqual(icebergColumns);
    expect(await second.ensureColumnsForTable(other)).toEqual(otherColumns);
    expect(await second.ensureColumnsForTable(legacyHive)).toEqual(hiveColumns);
    expect(await second.ensureColumnsForTable(legacyIceberg)).toEqual(icebergColumns);
    expect(first.completionCacheKey(legacyHive)).toBe(first.completionCacheKey(hive));
    expect(first.completionCacheKey(legacyIceberg)).toBe(first.completionCacheKey(iceberg));
    expect(store.listCompletionColumns).toHaveBeenCalledTimes(3);
    expect(store.listCompletionColumns).toHaveBeenNthCalledWith(1, "c", "ods_db", "users", undefined, expect.anything(), "hive_catalog");
    expect(store.listCompletionColumns).toHaveBeenNthCalledWith(2, "c", "ods_db", "users", undefined, expect.anything(), "iceberg_catalog");
    expect(store.listCompletionColumns).toHaveBeenNthCalledWith(3, "c", "dwd_db", "users", undefined, expect.anything(), "hive_catalog");

    first.cachePrefixColumns(first.completionPrefixCacheKey(hive, undefined, "id"), hiveColumns);
    expect(second.lookupCachedPrefixColumns(legacyHive, undefined, "ID")).toEqual(hiveColumns);
    expect(second.lookupCachedPrefixColumns(iceberg, undefined, "id")).toBeUndefined();
    expect(second.lookupCachedPrefixColumns(other, undefined, "id")).toBeUndefined();
  });

  it("外部目录下显式指定内部目录时不复用同库同表的外部列", async () => {
    const store = mockStore();
    const { metadata } = editor(store, { databaseType: "starrocks", database: "ods_db", catalog: "hive_catalog", schema: undefined });
    const external = { name: "users", database: "ods_db", catalog: "hive_catalog" };
    const internal = { ...external, catalog: "default_catalog" };
    const legacy = { name: "users", database: "default_catalog", schema: "ods_db" };
    store.listCompletionColumns.mockResolvedValueOnce([{ table: "users", name: "external_id" }]).mockResolvedValueOnce([{ table: "users", name: "internal_id" }]);
    expect((await metadata.ensureColumnsForTable(external))[0]?.name).toBe("external_id");
    expect((await metadata.ensureColumnsForTable(internal))[0]?.name).toBe("internal_id");
    expect((await metadata.ensureColumnsForTable(legacy))[0]?.name).toBe("internal_id");
    expect(store.listCompletionColumns).toHaveBeenCalledTimes(2);
    expect(store.listCompletionColumns).toHaveBeenNthCalledWith(2, "c", "ods_db", "users", undefined, expect.anything(), undefined);
  });

  it("keeps SQL Server database-qualified names separate when no schema was selected", () => {
    const a = editor(mockStore(), { databaseType: "sqlserver", schema: undefined }).metadata;
    const key = a.completionCacheKey({ database: "archive", name: "orders" });
    expect(key).not.toBe(a.completionCacheKey({ name: "orders" }));
    a.cachedColumnsByTable.set(key, [{ table: "orders", name: "archived_at" }]);
    expect(a.getCachedColumnsForTable({ name: "orders" })).toBeUndefined();
  });

  it.each(["oracle", "oceanbase-oracle", "saphana"])("isolates current-schema sessions for %s", async (databaseType) => {
    const store = mockStore();
    const a = editor(store, { databaseType, schema: undefined }).metadata;
    const b = editor(store, { databaseType, schema: undefined }).metadata;
    await a.ensureColumnsForTable({ name: "orders" });
    expect(b.cachedColumnsByTable.size).toBe(0);
    if (databaseType !== "saphana") expect(store.lookupLocalCompletionColumns).not.toHaveBeenCalled();
  });

  it("does not publish late table, column or key responses into another database", async () => {
    const store = mockStore();
    const a = editor(store);
    const b = editor(store);
    const tasks = [a.metadata.prefetchCompletionTables(), a.metadata.ensureColumnsForTable({ name: "orders" }), a.metadata.ensureForeignKeysForTables([{ name: "orders" }])];
    a.props.database = "other";
    a.metadata.refreshCompletionCache();
    await Promise.all(tasks);
    expect(a.metadata.cachedTables).toEqual([]);
    expect(a.metadata.cachedColumnsByTable.size).toBe(0);
    expect(a.metadata.cachedForeignKeysByTable.size).toBe(0);
    expect(b.metadata.cachedTables[0].name).toBe("orders");
  });

  it("skips SQL Server insert hints while the connection is closed by the user", () => {
    const store = mockStore();
    const { metadata } = editor(store, { databaseType: "sqlserver", schema: "dbo" });
    const columns = vi.spyOn(api, "getSqlServerColumnMetadata").mockResolvedValue([]);
    store.isConnectionClosedByUser.mockReturnValue(true);
    metadata.requestInsertValueHintTableColumns("orders");
    expect(columns).not.toHaveBeenCalled();
    store.isConnectionClosedByUser.mockReturnValue(false);
    metadata.requestInsertValueHintTableColumns("orders");
    expect(columns).toHaveBeenCalledOnce();
  });

  it("coalesces SQL Server hints, discards obsolete responses and keeps the surviving editor updated", async () => {
    const store = mockStore();
    const sql = { databaseType: "sqlserver", schema: "dbo" };
    const a = editor(store, sql);
    const b = editor(store, sql);
    const load = deferred<Array<{ name: string; is_identity?: boolean }>>();
    const apiCall = vi.spyOn(api, "getSqlServerColumnMetadata").mockReturnValueOnce(load.promise as ReturnType<typeof api.getSqlServerColumnMetadata>);
    a.metadata.requestInsertValueHintTableColumns("orders");
    b.metadata.requestInsertValueHintTableColumns("orders");
    expect(apiCall).toHaveBeenCalledTimes(1);
    a.close();
    load.resolve([{ name: "id", is_identity: true }, { name: "title" }]);
    await vi.waitFor(() => expect(b.dispatch).toHaveBeenCalledOnce());
    expect(a.dispatch).not.toHaveBeenCalled();
    expect(b.metadata.getInsertValueHintTableColumns("orders")).toEqual(["title"]);
    const old = deferred<Array<{ name: string }>>();
    apiCall.mockReturnValueOnce(old.promise as ReturnType<typeof api.getSqlServerColumnMetadata>).mockResolvedValueOnce([{ name: "fresh" }] as Awaited<ReturnType<typeof api.getSqlServerColumnMetadata>>);
    b.metadata.requestInsertValueHintTableColumns("other");
    store.completionCacheRevision.mockReturnValue(1);
    b.metadata.refreshCompletionCache();
    b.metadata.requestInsertValueHintTableColumns("other");
    await vi.waitFor(() => expect(b.metadata.getInsertValueHintTableColumns("other")).toEqual(["fresh"]));
    old.resolve([{ name: "old" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(b.metadata.getInsertValueHintTableColumns("other")).toEqual(["fresh"]);
    expect(b.metadata.getInsertValueHintTableColumns("orders")).toBeUndefined();
  });

  it("evicts column entries and loaded markers together, including across active scopes", async () => {
    const store = mockStore();
    const a = editor(store).metadata;
    const loaded = await Promise.all(Array.from({ length: 51 }, (_, i) => a.ensureColumnsForTable({ name: "t" + i })));
    expect(loaded.every((columns) => columns[0]?.name === "id")).toBe(true);
    expect(a.cachedColumnsByTable.size).toBe(50);
    expect(a.loadedColumnsByTable.has("public.t0")).toBe(false);
    expect(a.loadedColumnsByTable.size).toBe(50);
    configureMetadataRuntimeCache(16);
    const b = editor(store, { database: "b" }).metadata;
    const comment = "z".repeat(1200000);
    a.cachedTables = [{ name: "large", comment }];
    b.cachedTables = [{ name: "large2", comment }];
    expect(a.cachedTables).toEqual([]);
    expect(a.loadedColumnsByTable.size).toBe(0);
    expect(b.cachedTables[0].name).toBe("large2");
  });

  it("does not poison subsequent attempts after failures or empty metadata", async () => {
    const store = mockStore();
    const a = editor(store).metadata;
    store.listCompletionColumns.mockResolvedValueOnce([]);
    await a.ensureColumnsForTable({ name: "orders" });
    expect(a.cachedColumnsByTable.size).toBe(0);
    await a.ensureColumnsForTable({ name: "orders" });
    expect(a.cachedColumnsByTable.size).toBe(1);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    store.listCompletionForeignKeys.mockRejectedValueOnce(new Error("busy"));
    await a.ensureForeignKeysForTables([{ name: "orders" }]);
    await a.ensureForeignKeysForTables([{ name: "orders" }]);
    expect(store.listCompletionForeignKeys).toHaveBeenCalledTimes(2);
  });
});

function connection(databaseType: "mysql" | "oracle" | "sqlserver" = "mysql") {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  setActivePinia(createPinia());
  const store = useConnectionStore();
  store.addEphemeralConnection({ id: "c", db_type: databaseType, username: "alice", name: "db", host: "localhost", port: 3306, password: "" });
  return store;
}

describe("connection completion cache", () => {
  it("shares Oracle metadata across query sessions without reusing it after ALTER SESSION", async () => {
    const store = connection("oracle");
    store.connectedIds.add("c");
    const query = vi.spyOn(api, "executeQuery").mockImplementation(async (_id, _db, sql) => ({ rows: sql.includes("SYS_CONTEXT") ? [["APP"]] : [["ORDERS", "ID", "NUMBER", "N", 1]] }) as Awaited<ReturnType<typeof api.executeQuery>>);
    const tables = vi.spyOn(api, "listTables").mockResolvedValue([{ name: "ORDERS", table_type: "TABLE" }] as Awaited<ReturnType<typeof api.listTables>>);
    const first = editor(store, { databaseType: "oracle", schema: undefined });
    await first.metadata.prefetchCompletionTables();
    first.close();
    const second = editor(store, { databaseType: "oracle", schema: undefined });
    await second.metadata.prefetchCompletionTables();
    expect(second.metadata.getCachedColumnsForTable({ name: "orders" })?.[0]?.name).toBe("ID");
    expect(tables).toHaveBeenCalledExactlyOnceWith("c", "db", "APP");
    expect(query).toHaveBeenCalledTimes(2);
    const changed = editor(store, { databaseType: "oracle", schema: undefined, completionContextVersion: 1 });
    expect(changed.metadata.getCachedColumnsForTable({ name: "orders" })).toBeUndefined();
    expect(changed.metadata.getCachedColumnsForTable({ name: "orders", schema: "APP" })?.[0]?.name).toBe("ID");
    store.invalidateCompletionCache("c", "db");
    expect(store.oracleIntrospection.lookup("c", "db", "APP")).toBeUndefined();
  });

  it.each(["mysql", "oracle", "sqlserver"] as const)("keeps %s disconnected when a draft editor remounts after a user close", async (databaseType) => {
    const store = connection(databaseType);
    store.connectedIds.delete("c");
    store.userClosedConnectionIds.add("c");
    const connect = vi.fn(async () => {
      throw new Error("test connection attempt");
    });
    store.setBeforeConnectHandler(connect);
    const schemas = vi.spyOn(api, "listSchemas").mockResolvedValue([]);
    const { metadata } = editor(store, { databaseType, schema: "app" });
    await metadata.prefetchCompletionTables();
    expect(connect).not.toHaveBeenCalled();
    expect(schemas).not.toHaveBeenCalled();
    const table = { name: "orders", schema: "app", span: { start_line: 1, end_line: 1, start_column: 1, end_column: 7 } };
    await expect(metadata.findExactSemanticDiagnosticTable(table)).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    await expect(metadata.ensureColumnsForTable(table)).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    expect(connect).not.toHaveBeenCalled();
    await expect(store.ensureConnected("c")).rejects.toThrow("test connection attempt");
    expect(connect).toHaveBeenCalledOnce();
  });

  it("still allows metadata to wake an idle connection", async () => {
    const store = connection();
    store.connectedIds.delete("c");
    const connect = vi.fn(async () => {
      throw new Error("test connection attempt");
    });
    store.setBeforeConnectHandler(connect);
    vi.spyOn(api, "listSchemas").mockResolvedValue([]);
    await editor(store, { databaseType: "mysql", schema: undefined }).metadata.prefetchCompletionTables();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("retries stale listings outside the in-flight promise after table invalidation", async () => {
    const store = connection();
    const old = deferred<Array<{ name: string; table_type: string }>>();
    const list = vi
      .spyOn(api, "listTables")
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue([{ name: "fresh", table_type: "BASE TABLE" }]);
    const request = store.listCompletionTables("c", "db", "", 50);
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    store.invalidateCompletionTableCache("c", "db", "orders");
    old.resolve([{ name: "old", table_type: "BASE TABLE" }]);
    expect((await request).map((item) => item.name)).toEqual(["fresh"]);
    expect(list).toHaveBeenCalledTimes(2);
  });
  it("在连接补全索引已预热时，显式与旧版目录引用只读取各自的列", async () => {
    const store = connection();
    store.addEphemeralConnection({ id: "federated", db_type: "starrocks", username: "alice", name: "StarRocks", host: "localhost", port: 9030, password: "" });
    const { metadata } = editor(store, { connectionId: "federated", databaseType: "starrocks", database: "app_db", schema: undefined });
    const columns = vi.spyOn(api, "getColumns").mockImplementation(async (_id, database, _schema, _table, catalog) => [{ name: catalog + "_" + database, data_type: "int" }] as never);
    const load = (catalog: string) => store.listCompletionColumns("federated", "ods_db", "users", undefined, undefined, catalog);
    await Promise.all([load("hive_catalog"), load("iceberg_catalog")]);
    const hive = { name: "users", database: "ods_db", catalog: "hive_catalog" };
    const iceberg = { name: "users", database: "ods_db", catalog: "iceberg_catalog" };
    expect(metadata.getCachedColumnsForTable(hive)?.[0].name).toBe("hive_catalog_ods_db");
    expect(metadata.getCachedColumnsForTable(iceberg)?.[0].name).toBe("iceberg_catalog_ods_db");
    expect((await metadata.ensureColumnsForTable({ name: "users", database: "iceberg_catalog", schema: "ods_db" }))[0]?.name).toBe("iceberg_catalog_ods_db");
    expect(columns).toHaveBeenCalledTimes(2);
    store.invalidateCompletionTableCache("federated", "ods_db", "users", undefined, "hive_catalog");
    expect(metadata.invalidated).toBe(true);
    expect(store.lookupLocalCompletionColumns("federated", "ods_db", "users", undefined, "iceberg_catalog")[0]?.name).toBe("iceberg_catalog_ods_db");
  });

  it("shares raw requests and projected results, with targeted invalidation and catalog separation", async () => {
    const store = connection();
    const cols = vi.spyOn(api, "getColumns").mockImplementation(async () => [{ name: "id", data_type: "int" }] as never);
    const fks = vi.spyOn(api, "listForeignKeys").mockImplementation(async (_c, _db, _s, _t, catalog) => [{ name: catalog, column: "id", ref_table: "users", ref_column: "id" }] as never);
    const read = (table: string, catalog: string) => store.listCompletionColumns("c", "db", table, "s", undefined, catalog);
    const fk = (catalog: string) => store.listCompletionForeignKeys("c", "db", "orders", "s", catalog);
    const a = await Promise.all(Array.from({ length: 30 }, () => read("orders", "a")));
    expect(new Set(a).size).toBe(1);
    expect(cols).toHaveBeenCalledOnce();
    const other = await read("other", "a");
    const keys = await Promise.all([fk("a"), fk("a"), fk("b")]);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0][0].name).toBe("a");
    expect(keys[2][0].name).toBe("b");
    expect(fks).toHaveBeenCalledTimes(2);
    store.invalidateCompletionTableCache("c", "db", "orders", "s", "a");
    expect(await read("other", "a")).toBe(other);
    expect(await read("orders", "a")).not.toBe(a[0]);
    expect(await fk("b")).toBe(keys[2]);
    expect(await fk("a")).not.toBe(keys[0]);
    expect(cols).toHaveBeenCalledTimes(3);
    expect(fks).toHaveBeenCalledTimes(3);
  });
  it("retires all dependent editors on DDL, without clearing unrelated databases or the replacement cache", async () => {
    const store = connection();
    const a = editor(store, { databaseType: "mysql", schema: undefined });
    const b = editor(store, { databaseType: "mysql", schema: undefined });
    const other = editor(store, { databaseType: "mysql", database: "separate", schema: undefined });
    const table = { name: "orders", schema: "archive" };
    const target = a.metadata.completionMetadataTarget(table);
    expect(target?.database).toBe("archive");
    const old = a.metadata.cachedColumnsByTable;
    old.set("archive.orders", [{ name: "old", table: "orders" }]);
    expect(b.metadata.cachedColumnsByTable).toBe(old);
    store.invalidateCompletionTableCache("c", "archive", "orders");
    expect(a.metadata.invalidated).toBe(true);
    expect(b.metadata.invalidated).toBe(true);
    expect(other.metadata.invalidated).toBe(false);
    old.set("archive.orders", [{ name: "late", table: "orders" }]);
    expect(old.size).toBe(0);
    a.metadata.refreshCompletionCache();
    a.metadata.cachedColumnsByTable.set("archive.orders", [{ name: "new", table: "orders" }]);
    b.metadata.refreshCompletionCache();
    expect(b.metadata.cachedColumnsByTable.get("archive.orders")?.[0].name).toBe("new");
    expect(editor(store, { databaseType: "mysql", schema: undefined }).metadata.cachedColumnsByTable).toBe(b.metadata.cachedColumnsByTable);
    store.invalidateCompletionCache("c");
    expect(a.metadata.invalidated).toBe(true);
    expect(other.metadata.invalidated).toBe(true);
  });

  it("sees tree edits including hidden children on the next lookup", () => {
    const store = connection();
    const row = { id: "1", type: "table", database: "db", connectionId: "c", schema: "s", tableName: "old", label: "old" };
    store.treeNodes = [{ id: "root", type: "connection", label: "root", hiddenChildren: [row] }] as typeof store.treeNodes;
    const read = () => store.lookupLocalCompletionTables("c", "db", "", 5, "s").map((item) => item.name);
    expect(read()).toEqual(["old"]);
    store.treeNodes[0].hiddenChildren![0].tableName = "new";
    expect(read()).toEqual(["new"]);
  });
});
