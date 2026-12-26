import { strict as assert } from "node:assert";
import { afterEach, test, vi } from "vitest";
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia";
import { isReactive, nextTick, toRaw } from "vue";
import { decodeQueryResultArchive } from "../../apps/desktop/src/lib/query/queryResultArchive.ts";
import { analyzeEditableQueryEditability } from "../../apps/desktop/src/lib/sql/sqlAnalysis.ts";
import { resultSqlForGrid, tabularResultItems } from "../../apps/desktop/src/lib/tabs/tabPresentation.ts";
import { dataGridColumnCommentFor } from "../../apps/desktop/src/lib/dataGrid/dataGridColumnLookup.ts";
import { parseMongoCommand } from "../../apps/desktop/src/lib/mongo/mongoShellCommand.ts";
import { useExportTracker } from "../../apps/desktop/src/composables/useExportTracker.ts";
import { queryResultExportFileUrl } from "../../apps/desktop/src/lib/backend/http.ts";
import { resolveHistorySqlRestoreTarget } from "../../apps/desktop/src/lib/history/historyRestoreTarget.ts";
import { useConnectionStore } from "../../apps/desktop/src/stores/connectionStore.ts";
import * as tabResultCache from "../../apps/desktop/src/lib/tabs/tabResultCache.ts";
import { appendQueryResultSegment, useQueryStore } from "../../apps/desktop/src/stores/queryStore.ts";
import { useSavedSqlStore } from "../../apps/desktop/src/stores/savedSqlStore.ts";
import { useSettingsStore } from "../../apps/desktop/src/stores/settingsStore.ts";
import type { ConnectionConfig } from "../../apps/desktop/src/types/database.ts";
import type { HistoryEntry } from "../../apps/desktop/src/lib/backend/tauri.ts";
import type { QueryResult } from "../../apps/desktop/src/types/database.ts";

afterEach(() => {
  const pinia = getActivePinia();
  if (pinia) disposePinia(pinia);
  setActivePinia(undefined);
});
function installMemoryStorage() {
  const values = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

function conn(id: string): ConnectionConfig {
  return {
    id,
    name: id,
    db_type: "postgres",
    host: "localhost",
    port: 5432,
    username: "postgres",
    password: "",
  };
}

function oracleConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "oracle",
    port: 1521,
  };
}

function sapHanaConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "saphana",
    port: 30015,
  };
}

function vastbaseConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "vastbase",
  };
}

function clearableQuerySchemaConn(id: string, dbType: "oracle" | "dameng" | "gaussdb" | "oceanbase-oracle"): ConnectionConfig {
  return {
    ...conn(id),
    db_type: dbType,
  };
}

function sqlServerConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "sqlserver",
    port: 1433,
    username: "sa",
  };
}

function elasticsearchConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "elasticsearch",
    port: 9200,
  };
}

function sparkConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "spark",
    port: 10000,
  };
}

function hiveConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "hive",
    port: 10000,
  };
}

function kingbaseConn(id: string): ConnectionConfig {
  return {
    ...conn(id),
    db_type: "kingbase",
    port: 54321,
  };
}

function withConnectionHealthMock(handler: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (String(input) === "/api/connection/check-health") {
      return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (String(input) === "/api/mongo/parse-shell-command") {
      const source = JSON.parse(String(init?.body ?? "{}")).source as string;
      const parsed = parseMongoCommand(source)?.command;
      if (!parsed) return new Response("invalid MongoDB command", { status: 400 });
      let command: Record<string, unknown> = parsed as unknown as Record<string, unknown>;
      if (parsed.kind === "countDocuments") {
        const { mode, ...rest } = parsed;
        command = { ...rest, kind: "countDocuments", accurate: mode === "accurate" };
      } else if (parsed.kind === "dropIndex") {
        command = { kind: "dropIndexes", collection: parsed.collection, indexes: parsed.index, single: true };
      } else if (parsed.kind === "dropIndexes") {
        command = { ...parsed, single: false };
      }
      return new Response(JSON.stringify(command), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return handler(input, init);
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("setErrorResult stops loading and shows the error result", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db", "users", "data");

  store.setExecuting(tabId, true);
  store.setErrorResult(tabId, new Error("metadata failed"));

  const tab = store.tabs.find((item) => item.id === tabId);
  assert.equal(tab?.isExecuting, false);
  assert.equal(tab?.isCancelling, false);
  assert.equal(tab?.executionId, undefined);
  assert.deepEqual(tab?.result?.columns, ["Error"]);
  assert.deepEqual(tab?.result?.rows, [["metadata failed"]]);
});

test("renames query tab titles", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");

  assert.equal(await store.renameTab(tabId, " Revenue checks "), true);

  const tab = store.tabs.find((item) => item.id === tabId);
  assert.equal(tab?.title, "Revenue checks");
  assert.equal(tab?.customTitle, true);
});

test("closing an active data tab restores the previously focused query tab", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const firstQueryId = store.createTab("conn-1", "db", "query_1", "query");
  store.createTab("conn-1", "db", "query_2", "query");

  store.activeTabId = firstQueryId;
  const dataTabId = store.createTab("conn-1", "db", "public.users", "data", "public");

  assert.equal(store.activeTabId, dataTabId);

  store.closeTab(dataTabId);

  assert.equal(store.activeTabId, firstQueryId);
});

test("linkExternalSqlPath records the local path and detaches saved SQL", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db", "draft.sql");

  store.updateSql(tabId, "select 1;");
  store.linkSavedSql(tabId, "saved-1", "library.sql");
  store.linkExternalSqlPath(tabId, "/tmp/draft.sql", "draft.sql");
  const tab = store.tabs.find((item) => item.id === tabId);

  assert.equal(tab?.externalSqlPath, "/tmp/draft.sql");
  assert.equal(tab?.savedSqlId, undefined);
  assert.equal(tab?.title, "draft.sql");
  assert.equal(store.isTabDirty(tab!), false);

  store.updateSql(tabId, "");
  assert.equal(store.isTabDirty(tab!), true);
});

test("external SQL files use full paths as tab identity", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const demoId = store.openExternalSqlFile("conn-1", "db", "/work/demo/create.sql", "select 'demo';");
  const learnId = store.openExternalSqlFile("conn-1", "db", "/work/learn/create.sql", "select 'learn';");

  assert.notEqual(demoId, learnId);
  assert.equal(store.tabs.find((tab) => tab.id === demoId)?.title, "demo/create.sql");
  assert.equal(store.tabs.find((tab) => tab.id === learnId)?.title, "learn/create.sql");
  assert.equal(store.tabs.find((tab) => tab.id === demoId)?.sql, "select 'demo';");
  assert.equal(store.tabs.find((tab) => tab.id === learnId)?.sql, "select 'learn';");
});

test("external SQL files restore same-named databases in different catalogs", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const hiveId = store.openExternalSqlFile("conn-1", "sales", "/work/hive.sql", "select 1;", undefined, "hive");
  const icebergId = store.openExternalSqlFile("conn-1", "sales", "/work/iceberg.sql", "select 2;", undefined, "iceberg");

  assert.equal(store.tabs.find((tab) => tab.id === hiveId)?.catalog, "hive");
  assert.equal(store.tabs.find((tab) => tab.id === icebergId)?.catalog, "iceberg");
});

test("reopening an external SQL path preserves unsaved editor content", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.openExternalSqlFile("conn-1", "db", "C:\\work\\draft.sql", "select 1;");
  store.updateSql(tabId, "select 2;");

  const reopenedId = store.openExternalSqlFile("conn-2", "other", "C:/work/draft.sql", "select 3;", undefined, "iceberg");

  assert.equal(reopenedId, tabId);
  assert.equal(store.tabs.length, 1);
  assert.equal(store.tabs[0].sql, "select 2;");
  assert.equal(store.tabs[0].connectionId, "conn-1");
  assert.equal(store.tabs[0].catalog, undefined);
});

test("external SQL titles collapse after a duplicate filename tab closes", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const firstId = store.openExternalSqlFile("conn-1", "db", "/work/demo/create.sql", "select 1;");
  const secondId = store.openExternalSqlFile("conn-1", "db", "/work/learn/create.sql", "select 2;");

  store.closeTab(secondId, { force: true });

  assert.equal(store.tabs.find((tab) => tab.id === firstId)?.title, "create.sql");
});

test("external SQL file paths persist with open query tabs", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    let store = useQueryStore();
    const tabId = store.createTab("conn-1", "db", "draft.sql");
    store.updateSql(tabId, "select 1;");
    store.linkExternalSqlPath(tabId, "/tmp/draft.sql", "draft.sql");
    await store.flushPendingPersist();

    setActivePinia(createPinia());
    store = useQueryStore();
    await store.initOpenTabs();
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(tab?.externalSqlPath, "/tmp/draft.sql");
    assert.equal(tab?.savedSqlId, undefined);
    assert.equal(tab?.sql, "select 1;");
    assert.equal(store.isTabDirty(tab!), false);

    store.updateSql(tabId, "select 2;");
    assert.equal(store.isTabDirty(tab!), true);
  } finally {
    restoreStorage();
  }
});

test("legacy Oracle query tabs restore with the auto-commit default", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    let connectionStore = useConnectionStore();
    connectionStore.connections = [oracleConn("oracle-1")];
    let store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query");
    await store.flushPendingPersist();

    const storageKey = "dbx-app-state:open_tabs";
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    delete saved.tabs[0].autoCommit;
    localStorage.setItem(storageKey, JSON.stringify(saved));

    setActivePinia(createPinia());
    connectionStore = useConnectionStore();
    connectionStore.connections = [oracleConn("oracle-1")];
    store = useQueryStore();
    await store.initOpenTabs();

    assert.equal(store.tabs.find((tab) => tab.id === tabId)?.autoCommit, true);
  } finally {
    restoreStorage();
  }
});

test("transaction mode changes persist without another tab mutation", async () => {
  const restoreStorage = installMemoryStorage();
  vi.useFakeTimers();
  try {
    setActivePinia(createPinia());
    let store = useQueryStore();
    const tabId = store.createTab("conn-1", "db", "Query");
    await store.flushPendingPersist();

    store.setAutoCommit(tabId, false);
    await nextTick();
    await vi.advanceTimersByTimeAsync(300);

    setActivePinia(createPinia());
    store = useQueryStore();
    await store.initOpenTabs();

    assert.equal(store.tabs.find((tab) => tab.id === tabId)?.autoCommit, false);
  } finally {
    vi.useRealTimers();
    restoreStorage();
  }
});

test("clean saved SQL tabs persist without duplicating SQL text", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    let store = useQueryStore();
    store.openSavedSql({
      id: "saved-1",
      connectionId: "conn-1",
      name: "large.sql",
      database: "db",
      sql: "SELECT * FROM large_table;".repeat(100),
      sqlLoaded: true,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    });
    await store.flushPendingPersist();

    const rawTabs = localStorage.getItem("dbx-app-state:open_tabs") ?? "";
    assert.equal(rawTabs.includes("large_table"), false);

    setActivePinia(createPinia());
    store = useQueryStore();
    await store.initOpenTabs();
    const tab = store.tabs.find((item) => item.savedSqlId === "saved-1");

    assert.equal(tab?.sql, "");
    assert.equal(store.isTabDirty(tab!), false);
  } finally {
    restoreStorage();
  }
});

test("clean saved SQL tabs hydrate after their tabs finish restoring", async () => {
  const restoreStorage = installMemoryStorage();
  const fullFile = {
    id: "saved-startup-race",
    connectionId: "conn-1",
    name: "startup.sql",
    database: "db",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  };
  try {
    setActivePinia(createPinia());
    let store = useQueryStore();
    store.openSavedSql(fullFile);
    await store.flushPendingPersist();

    disposePinia(getActivePinia()!);
    setActivePinia(createPinia());
    store = useQueryStore();
    const savedSqlStore = useSavedSqlStore();
    savedSqlStore.files = [fullFile];

    await store.hydrateSavedSqlTabs();
    await store.initOpenTabs();
    await store.hydrateSavedSqlTabs();

    const restored = store.tabs.find((tab) => tab.savedSqlId === fullFile.id);
    assert.equal(restored?.sql, fullFile.sql);
    assert.equal(restored?.originalSql, fullFile.sql);
  } finally {
    restoreStorage();
  }
});

test("saved SQL opens with its saved execution target by default", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    connectionStore.connections = [conn("saved-connection"), conn("current-connection")];
    const store = useQueryStore();
    store.createTab("current-connection", "current_database", "current.sql", "query", "current_schema", undefined, "current_catalog");

    const tabId = store.openSavedSql({
      id: "saved-target",
      connectionId: "saved-connection",
      name: "saved.sql",
      database: "saved_database",
      schema: "saved_schema",
      catalog: "saved_catalog",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z",
    });
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(tab?.connectionId, "saved-connection");
    assert.equal(tab?.database, "saved_database");
    assert.equal(tab?.schema, "saved_schema");
    assert.equal(tab?.catalog, "saved_catalog");
  } finally {
    await nextTick();
    restoreStorage();
  }
});

test("saved SQL can follow the current tab execution target", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    connectionStore.connections = [conn("saved-connection"), conn("current-connection")];
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ savedSqlOpenTargetMode: "current" });
    const store = useQueryStore();
    store.createTab("current-connection", "current_database", "current.sql", "query", "current_schema", undefined, "current_catalog");

    const tabId = store.openSavedSql({
      id: "current-target",
      connectionId: "saved-connection",
      name: "saved.sql",
      database: "saved_database",
      schema: "saved_schema",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z",
    });
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(tab?.connectionId, "current-connection");
    assert.equal(tab?.database, "current_database");
    assert.equal(tab?.schema, "current_schema");
    assert.equal(tab?.catalog, "current_catalog");
  } finally {
    await nextTick();
    restoreStorage();
  }
});

test("saved SQL supports a one-off current-tab target override", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    connectionStore.connections = [conn("saved-connection"), conn("current-connection")];
    const store = useQueryStore();
    store.createTab("current-connection", "tenant_42", "tenant.sql", "query", "tenant", undefined, "analytics");

    const tabId = store.openSavedSql(
      {
        id: "current-target-override",
        connectionId: "saved-connection",
        name: "saved.sql",
        database: "saved_database",
        sql: "SELECT 1;",
        sqlLoaded: true,
        createdAt: "2026-07-30T00:00:00.000Z",
        updatedAt: "2026-07-30T00:00:00.000Z",
      },
      { targetMode: "current" },
    );
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(
      {
        connectionId: tab?.connectionId,
        database: tab?.database,
        schema: tab?.schema,
        catalog: tab?.catalog,
      },
      {
        connectionId: "current-connection",
        database: "tenant_42",
        schema: "tenant",
        catalog: "analytics",
      },
    );
  } finally {
    await nextTick();
    restoreStorage();
  }
});

test("hydrating saved SQL content preserves its restored runtime target", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    connectionStore.connections = [conn("saved-connection"), conn("current-connection")];
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ savedSqlOpenTargetMode: "current" });
    const store = useQueryStore();
    const savedSqlStore = useSavedSqlStore();
    const file = {
      id: "hydrate-current-target",
      connectionId: "saved-connection",
      name: "saved.sql",
      database: "saved_database",
      schema: "saved_schema",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z",
    };
    savedSqlStore.files = [file];
    store.createTab("current-connection", "runtime_database", "current.sql", "query", "runtime_schema");
    const tabId = store.openSavedSql(file);
    const tab = store.tabs.find((item) => item.id === tabId)!;
    // Clean restored tabs omit both fields until their saved file is hydrated.
    tab.sql = "";
    tab.originalSql = undefined;

    await store.hydrateSavedSqlTabs();

    assert.equal(tab.connectionId, "current-connection");
    assert.equal(tab.database, "runtime_database");
    assert.equal(tab.schema, "runtime_schema");
    assert.equal(tab.sql, "SELECT 1;");
  } finally {
    await nextTick();
    restoreStorage();
  }
});

test("changing a saved SQL tab target updates its saved default", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    connectionStore.connections = [conn("saved-connection"), conn("runtime-connection")];
    const savedSqlStore = useSavedSqlStore();
    const file = {
      id: "keep-saved-target",
      connectionId: "saved-connection",
      name: "saved.sql",
      database: "saved_database",
      schema: "saved_schema",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T00:00:00.000Z",
    };
    savedSqlStore.files = [file];
    const store = useQueryStore();
    const tabId = store.openSavedSql(file);

    store.updateConnection(tabId, "runtime-connection", "runtime_database");
    store.updateSchema(tabId, "runtime_schema");

    await waitFor(() => savedSqlStore.getFile(file.id)?.schema === "runtime_schema");

    assert.equal(savedSqlStore.getFile(file.id)?.connectionId, "runtime-connection");
    assert.equal(savedSqlStore.getFile(file.id)?.database, "runtime_database");
    assert.equal(savedSqlStore.getFile(file.id)?.schema, "runtime_schema");
  } finally {
    await nextTick();
    restoreStorage();
  }
});

test("dirty saved SQL tabs keep unsaved edits in open tab persistence", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    let store = useQueryStore();
    const tabId = store.openSavedSql({
      id: "saved-1",
      connectionId: "conn-1",
      name: "draft.sql",
      database: "db",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    });
    store.updateSql(tabId, "SELECT 2;");
    await store.flushPendingPersist();

    const rawTabs = localStorage.getItem("dbx-app-state:open_tabs") ?? "";
    assert.equal(rawTabs.includes("SELECT 2;"), true);

    setActivePinia(createPinia());
    store = useQueryStore();
    await store.initOpenTabs();
    const tab = store.tabs.find((item) => item.savedSqlId === "saved-1");

    assert.equal(tab?.sql, "SELECT 2;");
    assert.equal(store.isTabDirty(tab!), true);
  } finally {
    restoreStorage();
  }
});

test("marked-clean object source tabs close without unsaved confirmation", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db", "Source - refresh_orders");
  store.updateSql(tabId, "CREATE PROCEDURE refresh_orders() SELECT 1;");
  store.setObjectSource(tabId, {
    schema: "public",
    name: "refresh_orders",
    objectType: "PROCEDURE",
  });

  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  assert.equal(store.isTabDirty(tab), true);

  store.markTabClean(tab);
  assert.equal(store.isTabDirty(tab), false);

  store.closeTab(tabId);

  assert.equal(store.showCloseConfirm, false);
  assert.equal(
    store.tabs.some((item) => item.id === tabId),
    false,
  );
});

test("reopening a dirty object source tab preserves its unsaved SQL", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const options = {
    connectionId: "conn-1",
    database: "db",
    title: "Source - refresh_orders",
    schema: "public",
    sql: "CREATE PROCEDURE refresh_orders() SELECT 1;",
    objectSource: {
      schema: "public",
      name: "refresh_orders",
      objectType: "PROCEDURE" as const,
    },
  };
  const tabId = store.openObjectSourceTab(options);
  store.updateSql(tabId, "CREATE PROCEDURE refresh_orders() SELECT 2;");

  const reopenedId = store.openObjectSourceTab({ ...options, sql: "CREATE PROCEDURE refresh_orders() SELECT 3;" });
  const tab = store.tabs.find((item) => item.id === tabId);

  assert.equal(reopenedId, tabId);
  assert.equal(store.activeTabId, tabId);
  assert.equal(tab?.sql, "CREATE PROCEDURE refresh_orders() SELECT 2;");
  assert.equal(store.isTabDirty(tab!), true);
});

test("clean object source tabs refresh while object type and signature identities stay distinct", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const options = {
    connectionId: "conn-1",
    database: "db",
    title: "Source - order_api",
    schema: "public",
    sql: "CREATE PACKAGE order_api AS END;",
    objectSource: {
      schema: "public",
      name: "order_api",
      objectType: "PACKAGE" as const,
    },
  };
  const specId = store.openObjectSourceTab(options);
  const refreshedSpecId = store.openObjectSourceTab({ ...options, sql: "CREATE PACKAGE order_api AS PROCEDURE refresh; END;" });
  const bodyId = store.openObjectSourceTab({
    ...options,
    sql: "CREATE PACKAGE BODY order_api AS END;",
    objectSource: { ...options.objectSource, objectType: "PACKAGE_BODY" },
  });
  const integerOverloadId = store.openObjectSourceTab({
    ...options,
    title: "Source - calculate",
    sql: "CREATE FUNCTION calculate(integer) RETURNS integer;",
    objectSource: { ...options.objectSource, name: "calculate", objectType: "FUNCTION", signature: "integer" },
  });
  const textOverloadId = store.openObjectSourceTab({
    ...options,
    title: "Source - calculate",
    sql: "CREATE FUNCTION calculate(text) RETURNS text;",
    objectSource: { ...options.objectSource, name: "calculate", objectType: "FUNCTION", signature: "text" },
  });

  assert.equal(refreshedSpecId, specId);
  assert.equal(store.tabs.find((tab) => tab.id === specId)?.sql, "CREATE PACKAGE order_api AS PROCEDURE refresh; END;");
  assert.equal(store.isTabDirty(store.tabs.find((tab) => tab.id === specId)!), false);
  assert.notEqual(bodyId, specId);
  assert.notEqual(integerOverloadId, textOverloadId);
});

test("close all tabs pauses on unsaved query tabs", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const queryId = store.createTab("conn-1", "db", "draft query");
  store.updateSql(queryId, "select 1;");
  const dataId = store.createTab("conn-1", "db", "users", "data");

  store.closeAllTabs();

  assert.equal(store.showCloseConfirm, true);
  assert.equal(store.pendingCloseTabId, queryId);
  assert.equal(store.closeConfirmContext, "batch");
  assert.equal(store.activeTabId, queryId);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [queryId, dataId],
  );

  store.forceClosePendingTab();

  assert.equal(store.showCloseConfirm, false);
  assert.deepEqual(store.tabs, []);
  assert.equal(store.activeTabId, null);
});

test("connection-scoped close pauses before dropping unsaved query tabs", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const queryId = store.createTab("conn-1", "db", "draft query");
  store.updateSql(queryId, "select 1;");
  const dataId = store.createTab("conn-1", "db", "users", "data");
  const outsideId = store.createTab("conn-2", "db", "outside");
  store.activeTabId = dataId;

  store.closeConnectionTabs("conn-1");

  assert.equal(store.showCloseConfirm, true);
  assert.equal(store.pendingCloseTabId, queryId);
  assert.equal(store.closeConfirmContext, "batch");
  assert.deepEqual(store.closeConfirmDirtyTabIds, [queryId]);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [queryId, dataId, outsideId],
  );

  store.cancelClosePendingTab();

  assert.equal(store.showCloseConfirm, false);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [queryId, dataId, outsideId],
  );
});

test("database-scoped close completes the pending batch after all dirty tabs are saved", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const firstId = store.createTab("conn-1", "db", "first query");
  store.updateSql(firstId, "select 1;");
  const secondId = store.createTab("conn-1", "db", "second query");
  store.updateSql(secondId, "select 2;");
  const otherDatabaseId = store.createTab("conn-1", "analytics", "outside");

  store.closeDatabaseTabs("conn-1", "db");

  assert.equal(store.showCloseConfirm, true);
  assert.deepEqual(store.closeConfirmDirtyTabIds, [firstId, secondId]);
  store.markTabClean(store.tabs.find((tab) => tab.id === firstId));
  store.markTabClean(store.tabs.find((tab) => tab.id === secondId));

  assert.equal(store.completePendingCloseAfterSaveAll(), "tabs");
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [otherDatabaseId],
  );
});

test("connection-scoped close resumes after a saved tab and restores its prompt after save failure", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const firstId = store.createTab("conn-1", "db", "first query");
  store.updateSql(firstId, "select 1;");
  const secondId = store.createTab("conn-1", "db", "second query");
  store.updateSql(secondId, "select 2;");
  const outsideId = store.createTab("conn-2", "db", "outside");

  store.closeConnectionTabs("conn-1");

  assert.equal(store.saveAndClosePendingTab(), firstId);
  store.markTabClean(store.tabs.find((tab) => tab.id === firstId));
  store.closeTab(firstId, { force: true });
  assert.equal(store.showCloseConfirm, true);
  assert.equal(store.pendingCloseTabId, secondId);

  assert.equal(store.saveAndClosePendingTab(), secondId);
  assert.equal(store.resumeCloseConfirm(), true);
  assert.equal(store.pendingCloseTabId, secondId);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [secondId, outsideId],
  );

  assert.equal(store.saveAndClosePendingTab(), secondId);
  store.markTabClean(store.tabs.find((tab) => tab.id === secondId));
  store.closeTab(secondId, { force: true });
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [outsideId],
  );
  assert.equal(store.activeTabId, outsideId);
});

test("connection-scoped close honors disabled unsaved SQL confirmation", () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    useSettingsStore().updateEditorSettings({ confirmUnsavedSqlClose: false });
    const store = useQueryStore();
    const queryId = store.createTab("conn-1", "db", "draft query");
    store.updateSql(queryId, "select 1;");
    const outsideId = store.createTab("conn-2", "db", "outside");

    store.closeConnectionTabs("conn-1");

    assert.equal(store.showCloseConfirm, false);
    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      [outsideId],
    );
  } finally {
    restoreStorage();
  }
});

test("concurrent connection-scoped closes coalesce every pending scope", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const firstConnectionId = store.createTab("conn-1", "db", "first draft");
  store.updateSql(firstConnectionId, "select 1;");
  const secondConnectionId = store.createTab("conn-2", "db", "second draft");
  store.updateSql(secondConnectionId, "select 2;");
  const keepId = store.createTab("conn-3", "db", "keep");

  store.closeConnectionTabs("conn-1");
  store.closeConnectionTabs("conn-2");

  assert.deepEqual(store.closeConfirmDirtyTabIds, [firstConnectionId, secondConnectionId]);
  store.forceCloseAllPendingTabs();
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [keepId],
  );
  assert.equal(store.activeTabId, keepId);
});

test("scoped close coalesces with pending completion state", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const firstConnectionId = store.createTab("conn-1", "db", "first draft");
  store.updateSql(firstConnectionId, "select 1;");
  const keepId = store.createTab("conn-3", "db", "keep");
  const secondConnectionId = store.createTab("conn-2", "db", "second draft");
  store.updateSql(secondConnectionId, "select 2;");
  let completions = 0;

  store.closeRightTabs(keepId, () => {
    completions += 1;
  });
  store.closeConnectionTabs("conn-1");

  assert.equal(store.showCloseConfirm, true);
  assert.deepEqual(store.closeConfirmDirtyTabIds, [secondConnectionId, firstConnectionId]);
  store.forceCloseAllPendingTabs();

  assert.equal(completions, 1);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [keepId],
  );
  assert.equal(store.activeTabId, keepId);
});

test("disabled unsaved SQL close confirmation closes dirty tabs directly", () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ confirmUnsavedSqlClose: false });
    const store = useQueryStore();
    const queryId = store.createTab("conn-1", "db", "draft query");
    store.updateSql(queryId, "select 1;");

    store.closeTab(queryId);

    assert.equal(store.showCloseConfirm, false);
    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      [],
    );
  } finally {
    restoreStorage();
  }
});

test("disabled unsaved SQL close confirmation skips batch close prompt", () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ confirmUnsavedSqlClose: false });
    const store = useQueryStore();
    const queryId = store.createTab("conn-1", "db", "draft query");
    store.updateSql(queryId, "select 1;");
    const dataId = store.createTab("conn-1", "db", "users", "data");

    store.closeAllTabs();

    assert.equal(store.showCloseConfirm, false);
    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      [],
    );
    assert.equal(store.activeTabId, null);
    assert.equal(
      store.tabs.some((tab) => tab.id === queryId || tab.id === dataId),
      false,
    );
  } finally {
    restoreStorage();
  }
});

test("close other tabs pauses on unsaved query tabs before keeping target tab", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const queryId = store.createTab("conn-1", "db", "draft query");
  store.updateSql(queryId, "select 1;");
  const dataId = store.createTab("conn-1", "db", "users", "data");

  store.closeOtherTabs(dataId);

  assert.equal(store.showCloseConfirm, true);
  assert.equal(store.pendingCloseTabId, queryId);
  assert.equal(store.closeConfirmContext, "batch");
  assert.equal(store.activeTabId, queryId);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [queryId, dataId],
  );

  store.cancelClosePendingTab();

  assert.equal(store.showCloseConfirm, false);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [queryId, dataId],
  );

  store.closeOtherTabs(dataId);
  store.forceClosePendingTab();

  assert.equal(store.showCloseConfirm, false);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [dataId],
  );
  assert.equal(store.activeTabId, dataId);
});

test("close regular tabs keeps fixed tabs open", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const fixedId = store.createTab("conn-1", "db", "fixed query");
  const regularA = store.createTab("conn-1", "db", "regular a");
  const regularB = store.createTab("conn-1", "db", "regular b");
  store.togglePinnedTab(fixedId);
  store.activeTabId = regularB;

  store.closeRegularTabs();

  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [fixedId],
  );
  assert.equal(store.activeTabId, fixedId);
  assert.equal(
    store.tabs.some((tab) => tab.id === regularA),
    false,
  );
  assert.equal(
    store.tabs.some((tab) => tab.id === regularB),
    false,
  );
});

test("close fixed tabs keeps regular tabs open", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const fixedA = store.createTab("conn-1", "db", "fixed a");
  const fixedB = store.createTab("conn-1", "db", "fixed b");
  const regularId = store.createTab("conn-1", "db", "regular");
  store.togglePinnedTab(fixedA);
  store.togglePinnedTab(fixedB);
  store.activeTabId = fixedB;

  store.closeFixedTabs();

  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [regularId],
  );
  assert.equal(store.activeTabId, regularId);
});

test("close other regular tabs does not close fixed tabs", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const fixedId = store.createTab("conn-1", "db", "fixed");
  const keepId = store.createTab("conn-1", "db", "keep");
  const closeId = store.createTab("conn-1", "db", "close");
  store.togglePinnedTab(fixedId);

  store.closeOtherRegularTabs(keepId);

  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [fixedId, keepId],
  );
  assert.equal(store.activeTabId, keepId);
  assert.equal(
    store.tabs.some((tab) => tab.id === closeId),
    false,
  );
});

test("close other fixed tabs does not close regular tabs", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const keepFixedId = store.createTab("conn-1", "db", "keep fixed");
  const closeFixedId = store.createTab("conn-1", "db", "close fixed");
  const regularId = store.createTab("conn-1", "db", "regular");
  store.togglePinnedTab(keepFixedId);
  store.togglePinnedTab(closeFixedId);

  store.closeOtherFixedTabs(keepFixedId);

  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [keepFixedId, regularId],
  );
  assert.equal(store.activeTabId, keepFixedId);
  assert.equal(
    store.tabs.some((tab) => tab.id === closeFixedId),
    false,
  );
});

test("close right tabs only closes tabs to the right in the same group", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const fixedId = store.createTab("conn-1", "db", "fixed");
  const targetId = store.createTab("conn-1", "db", "target");
  const rightA = store.createTab("conn-1", "db", "right a");
  const rightB = store.createTab("conn-1", "db", "right b");
  store.togglePinnedTab(fixedId);
  store.activeTabId = rightB;

  store.closeRightTabs(targetId);

  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [fixedId, targetId],
  );
  assert.equal(store.activeTabId, targetId);
  assert.equal(
    store.tabs.some((tab) => tab.id === rightA || tab.id === rightB),
    false,
  );

  let completions = 0;
  store.closeRightTabs(targetId, () => {
    completions += 1;
  });

  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [fixedId, targetId],
  );
  assert.equal(store.activeTabId, targetId);
  assert.equal(completions, 1);
});

test("close right fixed tabs keeps regular tabs and a retained active tab", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const targetId = store.createTab("conn-1", "db", "fixed target");
  const rightFixedId = store.createTab("conn-1", "db", "fixed right");
  const regularId = store.createTab("conn-1", "db", "regular");
  store.togglePinnedTab(targetId);
  store.togglePinnedTab(rightFixedId);
  store.activeTabId = regularId;

  store.closeRightTabs(targetId);

  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [targetId, regularId],
  );
  assert.equal(store.activeTabId, regularId);
});

test("close right tabs pauses before closing an unsaved query", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const targetId = store.createTab("conn-1", "db", "target");
  const dirtyId = store.createTab("conn-1", "db", "dirty");
  store.updateSql(dirtyId, "select 1;");

  store.closeRightTabs(targetId);

  assert.equal(store.showCloseConfirm, true);
  assert.equal(store.pendingCloseTabId, dirtyId);
  assert.equal(store.closeConfirmContext, "batch");
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [targetId, dirtyId],
  );

  store.forceClosePendingTab();

  assert.equal(store.showCloseConfirm, false);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [targetId],
  );
  assert.equal(store.activeTabId, targetId);
});

test("close right tabs only runs completion after the pending batch succeeds", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const targetId = store.createTab("conn-1", "db", "target");
  const dirtyId = store.createTab("conn-1", "db", "dirty");
  store.updateSql(dirtyId, "select 1;");
  let completions = 0;

  store.closeRightTabs(targetId, () => {
    completions += 1;
  });
  assert.equal(completions, 0);

  store.cancelClosePendingTab();
  assert.equal(completions, 0);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [targetId, dirtyId],
  );

  store.closeRightTabs(targetId, () => {
    completions += 1;
  });
  store.forceClosePendingTab();

  assert.equal(completions, 1);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [targetId],
  );
});

test("close other tabs pauses on restored unsaved query tabs", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    localStorage.setItem(
      "dbx-open-tabs",
      JSON.stringify([
        {
          id: "a",
          title: "a.sql",
          connectionId: "conn-1",
          database: "db",
          sql: "select 1;",
          mode: "query",
        },
        {
          id: "b",
          title: "b.sql",
          connectionId: "conn-1",
          database: "db",
          sql: "",
          mode: "query",
        },
      ]),
    );
    localStorage.setItem("dbx-active-tab", "b");
    setActivePinia(createPinia());
    const store = useQueryStore();
    await store.initOpenTabs();

    store.closeOtherTabs("b");

    assert.equal(store.showCloseConfirm, true);
    assert.equal(store.pendingCloseTabId, "a");
    assert.equal(store.closeConfirmContext, "batch");
    assert.equal(store.activeTabId, "a");
    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      ["a", "b"],
    );
  } finally {
    restoreStorage();
  }
});

test("close other tabs pauses on dirty saved SQL file tabs", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const savedId = store.createTab("conn-1", "db", "a.sql");
  const keepId = store.createTab("conn-1", "db", "b.sql");
  const savedTab = store.tabs.find((item) => item.id === savedId);
  assert.ok(savedTab);
  savedTab.savedSqlId = "saved-a";
  savedTab.sql = "select 1;";
  savedTab.originalSql = "select 0;";

  store.closeOtherTabs(keepId);

  assert.equal(store.showCloseConfirm, true);
  assert.equal(store.pendingCloseTabId, savedId);
  assert.equal(store.closeConfirmContext, "batch");
  assert.equal(store.activeTabId, savedId);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [savedId, keepId],
  );
});

test("discard all pending close changes closes the full pending batch", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const firstId = store.createTab("conn-1", "db", "a.sql");
  store.updateSql(firstId, "select 1;");
  const secondId = store.createTab("conn-1", "db", "b.sql");
  store.updateSql(secondId, "select 2;");
  const keepId = store.createTab("conn-1", "db", "c.sql");

  store.closeOtherTabs(keepId);

  assert.equal(store.showCloseConfirm, true);
  assert.deepEqual(store.closeConfirmDirtyTabIds, [firstId, secondId]);

  store.forceCloseAllPendingTabs();

  assert.equal(store.showCloseConfirm, false);
  assert.deepEqual(
    store.tabs.map((tab) => tab.id),
    [keepId],
  );
  assert.equal(store.activeTabId, keepId);
});

test("app close confirmation discards dirty SQL without closing the tab", () => {
  setActivePinia(createPinia());
  useSettingsStore().editorSettings.appCloseUnsavedTabsMode = "prompt";
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db", "a.sql");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.savedSqlId = "saved-a";
  tab.sql = "select 2;";
  tab.originalSql = "select 1;";

  assert.equal(store.requestAppCloseConfirmation(), true);
  assert.equal(store.showCloseConfirm, true);
  assert.equal(store.pendingCloseTabId, tabId);
  assert.equal(store.closeConfirmContext, "app");
  assert.equal(store.activeTabId, tabId);

  store.forceClosePendingTab();

  assert.equal(store.showCloseConfirm, false);
  assert.equal(store.hasDirtyTabs, false);
  assert.deepEqual(
    store.tabs.map((item) => item.id),
    [tabId],
  );
  assert.equal(tab.sql, "select 1;");
});

test("disabled unsaved SQL close confirmation skips app close prompt", () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ confirmUnsavedSqlClose: false });
    const store = useQueryStore();
    const tabId = store.createTab("conn-1", "db", "a.sql");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);
    tab.savedSqlId = "saved-a";
    tab.sql = "select 2;";
    tab.originalSql = "select 1;";

    assert.equal(store.requestAppCloseConfirmation(), false);
    assert.equal(store.showCloseConfirm, false);
    assert.equal(store.hasDirtyTabs, true);
    assert.deepEqual(
      store.tabs.map((item) => item.id),
      [tabId],
    );
  } finally {
    restoreStorage();
  }
});

test("discard all app close changes keeps tabs open and clean", () => {
  setActivePinia(createPinia());
  useSettingsStore().editorSettings.appCloseUnsavedTabsMode = "prompt";
  const store = useQueryStore();
  const firstId = store.createTab("conn-1", "db", "a.sql");
  const first = store.tabs.find((item) => item.id === firstId);
  assert.ok(first);
  first.sql = "select 2;";
  first.originalSql = "select 1;";
  const secondId = store.createTab("conn-1", "db", "b.sql");
  const second = store.tabs.find((item) => item.id === secondId);
  assert.ok(second);
  second.sql = "select 4;";
  second.originalSql = "select 3;";

  assert.equal(store.requestAppCloseConfirmation(), true);
  assert.deepEqual(store.closeConfirmDirtyTabIds, [firstId, secondId]);
  assert.equal(store.activeTabId, firstId);

  store.forceCloseAllPendingTabs();

  assert.equal(store.showCloseConfirm, false);
  assert.equal(store.hasDirtyTabs, false);
  assert.deepEqual(
    store.tabs.map((item) => item.id),
    [firstId, secondId],
  );
  assert.equal(first.sql, "select 1;");
  assert.equal(second.sql, "select 3;");
});

test("editing query sql preserves the displayed result editability state", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.sql = "select id, name from users";
  tab.lastExecutedSql = tab.sql;
  tab.resultBaseSql = tab.sql;
  tab.resultSortedSql = "select id, name from users order by name";
  tab.result = {
    columns: ["id", "name"],
    rows: [[1, "Ada"]],
    affected_rows: 0,
    execution_time_ms: 1,
  };
  tab.tableMeta = {
    tableName: "users",
    columns: [
      {
        name: "id",
        data_type: "integer",
        is_nullable: false,
        column_default: null,
        is_primary_key: true,
        extra: null,
      },
    ],
    primaryKeys: ["id"],
  };
  tab.queryAnalysis = {
    tableName: "users",
    selectStar: false,
    columns: [
      { sourceName: "id", resultName: "id", expression: "id" },
      { sourceName: "name", resultName: "name", expression: "name" },
    ],
  };
  tab.querySourceColumns = ["id", "name"];

  store.updateSql(tabId, "select id, name from users where active = true");

  assert.equal(tab.sql, "select id, name from users where active = true");
  assert.equal(tab.resultBaseSql, "select id, name from users");
  assert.equal(tab.resultSortedSql, "select id, name from users order by name");
  assert.deepEqual(tab.querySourceColumns, ["id", "name"]);
  assert.equal(tab.queryAnalysis?.tableName, "users");
  assert.equal(tab.tableMeta?.tableName, "users");
});

test("sortTabResultLocally sorts current rows and restores original order", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultBaseSql = "select id, name from users";
  tab.resultSortedSql = "select id, name from users order by name";
  tab.result = {
    columns: ["id", "name"],
    rows: [
      [2, "Grace"],
      [1, "Ada"],
      [3, "Linus"],
    ],
    mongo_documents: [
      { id: 2, name: "Grace", nested: { level: 2 } },
      { id: 1, name: "Ada", nested: { level: 1 } },
      { id: 3, name: "Linus", nested: { level: 3 } },
    ],
    mongo_copy_documents: [{ copyId: 2 }, { copyId: 1 }, { copyId: 3 }],
    affected_rows: 0,
    execution_time_ms: 1,
  };

  store.sortTabResultLocally(tabId, "name", 1, "asc");

  assert.deepEqual(tab.result?.rows, [
    [1, "Ada"],
    [2, "Grace"],
    [3, "Linus"],
  ]);
  assert.deepEqual(
    tab.result?.mongo_documents?.map((document) => (document as { id: number }).id),
    [1, 2, 3],
  );
  assert.deepEqual(
    tab.result?.mongo_copy_documents?.map((document) => (document as { copyId: number }).copyId),
    [1, 2, 3],
  );
  assert.deepEqual(tab.result.local_sort?.order, [1, 0, 2]);
  assert.equal(tab.resultLocalSortOriginalMongoCopyDocuments, undefined);
  assert.equal(tab.resultSortColumn, "name");
  assert.equal(tab.resultSortColumnIndex, 1);
  assert.equal(tab.resultSortDirection, "asc");
  assert.equal(tab.resultSortMode, "local");
  assert.equal(tab.resultSortedSql, undefined);

  // Cache/archive decoding rebuilds row objects, so sorting must rely on the
  // persisted permutation rather than row reference identity.
  tab.result!.rows = tab.result!.rows.map((resultRow) => [...resultRow]);
  tab.result!.local_sort = structuredClone(toRaw(tab.result!.local_sort));
  store.sortTabResultLocally(tabId, "name", 1, "desc");

  assert.deepEqual(tab.result?.rows, [
    [3, "Linus"],
    [2, "Grace"],
    [1, "Ada"],
  ]);
  assert.deepEqual(
    tab.result?.mongo_documents?.map((document) => (document as { id: number }).id),
    [3, 2, 1],
  );
  assert.deepEqual(
    tab.result?.mongo_copy_documents?.map((document) => (document as { copyId: number }).copyId),
    [3, 2, 1],
  );

  store.sortTabResultLocally(tabId, "name", 1, null);

  assert.deepEqual(tab.result?.rows, [
    [2, "Grace"],
    [1, "Ada"],
    [3, "Linus"],
  ]);
  assert.deepEqual(
    tab.result?.mongo_documents?.map((document) => (document as { id: number }).id),
    [2, 1, 3],
  );
  assert.deepEqual(
    tab.result?.mongo_copy_documents?.map((document) => (document as { copyId: number }).copyId),
    [2, 1, 3],
  );
  assert.equal(tab.resultSortColumn, undefined);
  assert.equal(tab.resultSortMode, undefined);
  assert.equal(tab.resultLocalSortOriginalMongoCopyDocuments, undefined);
});

test("sortTabResultLocally uses result column types for numeric strings", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.result = {
    columns: ["QUANTITY_IN_STOCK"],
    column_types: ["NUMBER"],
    rows: [["-27700"], ["-78800"], ["297500"]],
    affected_rows: 0,
    execution_time_ms: 1,
  };

  store.sortTabResultLocally(tabId, "QUANTITY_IN_STOCK", 0, "asc");

  assert.deepEqual(tab.result.rows, [["-78800"], ["-27700"], ["297500"]]);
});

test("selecting a result run restores its displayed result without changing SQL draft", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.sql = "select draft";
  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 1",
    },
    {
      id: "run-2",
      title: "Run 2",
      sequence: 2,
      sql: "select 2",
      createdAt: 2,
      result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 2",
    },
  ];
  tab.activeResultRunId = "run-2";

  await store.setActiveResultRun(tabId, "run-1");

  assert.equal(tab.sql, "select draft");
  assert.equal(tab.activeResultRunId, "run-1");
  assert.deepEqual(tab.result?.columns, ["one"]);
  assert.deepEqual(tab.result?.rows, [[1]]);
  assert.equal(tab.resultBaseSql, "select 1");
});

test("removing the active result run selects an adjacent run", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.sql = "select draft";
  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 1",
    },
    {
      id: "run-2",
      title: "Run 2",
      sequence: 2,
      sql: "select 2",
      createdAt: 2,
      result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 2",
    },
    {
      id: "run-3",
      title: "Run 3",
      sequence: 3,
      sql: "select 3",
      createdAt: 3,
      result: { columns: ["three"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 3",
    },
  ];
  await store.setActiveResultRun(tabId, "run-2");

  assert.equal(await store.removeResultRun(tabId, "run-2"), true);

  assert.deepEqual(
    tab.resultRuns?.map((run) => run.id),
    ["run-1", "run-3"],
  );
  assert.equal(tab.activeResultRunId, "run-3");
  assert.deepEqual(tab.result?.columns, ["three"]);
  assert.deepEqual(tab.result?.rows, [[3]]);
  assert.equal(tab.sql, "select draft");

  assert.equal(await store.removeResultRun(tabId, "run-3"), true);

  assert.deepEqual(
    tab.resultRuns?.map((run) => run.id),
    ["run-1"],
  );
  assert.equal(tab.activeResultRunId, "run-1");
  assert.deepEqual(tab.result?.columns, ["one"]);
});

test("pins result runs independently and can unpin all runs", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultRuns = [
    { id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1 },
    { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, pinned: true },
  ];

  assert.equal(store.toggleResultRunPinned(tabId, "run-1"), true);
  assert.equal(tab.resultRuns?.[0]?.pinned, true);
  assert.equal(store.unpinAllResultRuns(tabId), 2);
  assert.deepEqual(
    tab.resultRuns?.map((run) => run.pinned),
    [undefined, undefined],
  );
});

test("renames result runs and persists the trimmed title", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const tabId = store.createTab("conn-1", "db");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);
    tab.resultRuns = [{ id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1 }];

    assert.equal(store.renameResultRun(tabId, "run-1", "  Revenue report  "), true);
    assert.equal(tab.resultRuns[0]?.title, "Revenue report");
    assert.equal(store.renameResultRun(tabId, "run-1", "   "), false);
    assert.equal(tab.resultRuns[0]?.title, "Revenue report");

    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem("dbx-app-state:open_tabs") ?? "null");
      return saved?.tabs?.[0]?.resultRuns?.[0]?.title === "Revenue report";
    });
  } finally {
    restoreStorage();
  }
});

test("changing the pin state preserves an evicted result cache", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      resultCacheKey: "tab:tab-1:run:run-1",
      resultCacheState: "disk",
      resultEvicted: true,
    },
  ];

  assert.equal(store.toggleResultRunPinned(tabId, "run-1"), true);
  assert.equal(tab.resultRuns?.[0]?.pinned, true);
  assert.equal(tab.resultRuns?.[0]?.resultCacheKey, "tab:tab-1:run:run-1");
  assert.equal(tab.resultRuns?.[0]?.resultCacheState, "disk");
  assert.equal(tab.resultRuns?.[0]?.resultEvicted, true);
  assert.equal(store.toggleResultRunPinned(tabId, "run-1"), false);
  assert.equal(tab.resultRuns?.[0]?.pinned, undefined);
  assert.equal(tab.resultRuns?.[0]?.resultCacheKey, "tab:tab-1:run:run-1");
  assert.equal(tab.resultRuns?.[0]?.resultCacheState, "disk");
  assert.equal(tab.resultRuns?.[0]?.resultEvicted, true);
});

test("result run pin and close state persist across a restart", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    let store = useQueryStore();
    const tabId = store.createTab("conn-1", "db");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);
    tab.resultRuns = [
      { id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } },
      { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 } },
    ];
    await store.setActiveResultRun(tabId, "run-1");
    await store.flushPendingPersist();

    assert.equal(store.toggleResultRunPinned(tabId, "run-1"), true);
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem("dbx-app-state:open_tabs") ?? "null");
      return saved?.tabs?.[0]?.resultRuns?.[0]?.pinned === true;
    });
    assert.equal(await store.closeOtherResultRuns(tabId, "run-1"), true);
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem("dbx-app-state:open_tabs") ?? "null");
      return saved?.tabs?.[0]?.resultRuns?.length === 1;
    });

    setActivePinia(createPinia());
    store = useQueryStore();
    await store.initOpenTabs();
    const restored = store.tabs.find((item) => item.id === tabId);
    assert.deepEqual(
      restored?.resultRuns?.map((run) => run.id),
      ["run-1"],
    );
    assert.equal(restored?.resultRuns?.[0]?.pinned, true);
  } finally {
    restoreStorage();
  }
});

test("closing other result runs preserves the selected run", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultRuns = [
    { id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } },
    { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, pinned: true, result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 } },
    { id: "run-3", title: "Run 3", sequence: 3, sql: "select 3", createdAt: 3, result: { columns: ["three"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 } },
  ];
  await store.setActiveResultRun(tabId, "run-1");

  assert.equal(await store.closeOtherResultRuns(tabId, "run-2"), true);
  assert.deepEqual(
    tab.resultRuns?.map((run) => run.id),
    ["run-2"],
  );
  assert.equal(tab.activeResultRunId, "run-2");
  assert.deepEqual(tab.result?.rows, [[2]]);
});

test("bulk result-run close leaves all runs untouched when the selected run is unavailable", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.resultRuns = [
    { id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } },
    { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, resultCacheKey: `missing-result-run-${Date.now()}`, resultCacheState: "disk", resultEvicted: true },
    { id: "run-3", title: "Run 3", sequence: 3, sql: "select 3", createdAt: 3, result: { columns: ["three"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 } },
  ];
  await store.setActiveResultRun(tabId, "run-1");

  assert.equal(await store.closeOtherResultRuns(tabId, "run-2"), false);
  assert.equal(await store.closeResultRunsToLeft(tabId, "run-2"), false);
  assert.equal(await store.closeResultRunsToRight(tabId, "run-2"), false);
  assert.deepEqual(
    tab.resultRuns?.map((run) => run.id),
    ["run-1", "run-2", "run-3"],
  );
  assert.equal(tab.activeResultRunId, "run-1");
  assert.deepEqual(tab.result?.rows, [[1]]);
});

test("bulk result-run close does not rewrite a deleted session-backed snapshot", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let releaseSessionClose: (() => void) | undefined;
  const sessionCloseGate = new Promise<void>((resolve) => {
    releaseSessionClose = resolve;
  });
  let sessionCloseRequests = 0;
  let cacheWrites = 0;
  const deletedCacheKeys: string[] = [];

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/close-session") {
      sessionCloseRequests += 1;
      await sessionCloseGate;
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/tab-runtime-cache" && init?.method === "POST") {
      cacheWrites += 1;
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("/api/tab-runtime-cache?")) {
      if (init?.method === "DELETE") {
        deletedCacheKeys.push(new URL(url, "http://localhost").searchParams.get("key") ?? "");
        return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);
    const removedRun = {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      resultSessionId: "session-1",
      resultCacheKey: "tab:tab-1:run:run-1",
    };
    tab.resultRuns = [removedRun, { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 } }];
    tab.activeResultRunId = removedRun.id;
    tab.result = removedRun.result;
    tab.resultSessionId = removedRun.resultSessionId;
    tab.resultCacheKey = removedRun.resultCacheKey;

    assert.equal(await store.closeOtherResultRuns(tabId, "run-2"), true);
    await waitFor(() => sessionCloseRequests === 1);
    assert.deepEqual(deletedCacheKeys, ["tab:tab-1:run:run-1"]);

    releaseSessionClose?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(cacheWrites, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("closes only result runs to the requested side", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultRuns = [
    { id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } },
    { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 } },
    { id: "run-3", title: "Run 3", sequence: 3, sql: "select 3", createdAt: 3, result: { columns: ["three"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 } },
    { id: "run-4", title: "Run 4", sequence: 4, sql: "select 4", createdAt: 4, result: { columns: ["four"], rows: [[4]], affected_rows: 0, execution_time_ms: 1 } },
  ];
  await store.setActiveResultRun(tabId, "run-1");

  assert.equal(await store.closeResultRunsToLeft(tabId, "run-3"), true);
  assert.deepEqual(
    tab.resultRuns?.map((run) => run.id),
    ["run-3", "run-4"],
  );
  assert.equal(await store.closeResultRunsToRight(tabId, "run-3"), true);
  assert.deepEqual(
    tab.resultRuns?.map((run) => run.id),
    ["run-3"],
  );
});

test("closing an ordinary query result preserves the query tab", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.sql = "select draft";
  tab.result = { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
  tab.lastExecutedSql = "select 1";

  assert.equal(await store.closeQueryResult(tabId), true);

  assert.equal(tab.sql, "select draft");
  assert.equal(tab.connectionId, "conn-1");
  assert.equal(tab.database, "db");
  assert.equal(tab.result, undefined);
  assert.equal(tab.results, undefined);
  assert.equal(tab.activeResultRunId, undefined);
});

test("closing a tab releases result payloads retained by deactivated grids", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.result = {
    columns: ["payload"],
    column_types: ["TEXT"],
    rows: [["x".repeat(10_000)]],
    spatial_values: [[4326]],
    mongo_documents: [{ payload: "x".repeat(10_000) }],
    mongo_copy_documents: [{ $binary: "x".repeat(10_000) }],
    large_value_cells: [{ row_index: 0, column_index: 0, original_bytes: 10_000 }],
    elasticsearch_raw_body: "x".repeat(10_000),
    messages: [{ severity: "NOTICE", message: "x".repeat(10_000) }],
    affected_rows: 0,
    execution_time_ms: 1,
  };
  const retainedResult = tab.result;
  const retainedRunResult: QueryResult = {
    columns: ["older"],
    rows: [["y".repeat(10_000)]],
    affected_rows: 0,
    execution_time_ms: 1,
  };
  tab.resultRuns = [{ id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, result: retainedRunResult }];
  tab.activeResultRunId = "run-1";

  store.closeTab(tabId, { force: true });

  assert.equal(
    store.tabs.some((item) => item.id === tabId),
    false,
  );
  assert.deepEqual(retainedResult.columns, []);
  assert.deepEqual(retainedResult.rows, []);
  assert.equal(retainedResult.mongo_documents, undefined);
  assert.equal(retainedResult.elasticsearch_raw_body, undefined);
  assert.deepEqual(retainedRunResult.rows, []);
  assert.equal(tab.resultRuns, undefined);
});

test("removing the active result run clears output when remaining caches are unavailable", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
    },
    {
      id: "run-2",
      title: "Run 2",
      sequence: 2,
      sql: "select 2",
      createdAt: 2,
      resultCacheKey: `missing-result-run-${Date.now()}`,
      resultCacheState: "disk",
      resultEvicted: true,
    },
  ];
  await store.setActiveResultRun(tabId, "run-1");

  assert.equal(await store.removeResultRun(tabId, "run-1"), true);
  assert.equal(tab.activeResultRunId, undefined);
  assert.equal(tab.result, undefined);
  assert.equal(tab.results, undefined);
  assert.deepEqual(
    tab.resultRuns?.map((run) => run.id),
    ["run-2"],
  );
});

test("removed result runs are excluded from result archives", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db", "Revenue checks", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.sql = "select draft";
  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 1",
    },
    {
      id: "run-2",
      title: "Run 2",
      sequence: 2,
      sql: "select 2",
      createdAt: 2,
      result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 2",
    },
  ];
  await store.setActiveResultRun(tabId, "run-2");

  assert.equal(await store.removeResultRun(tabId, "run-1"), true);
  const archive = await store.exportResultArchive(tabId);
  assert.ok(archive);
  const decoded = await decodeQueryResultArchive(archive);

  assert.deepEqual(
    decoded?.snapshot.resultRuns?.map((run) => run.id),
    ["run-2"],
  );
  assert.deepEqual(decoded?.snapshot.resultRuns?.[0]?.result?.columns, ["two"]);
  assert.deepEqual(decoded?.snapshot.resultRuns?.[0]?.result?.rows, [[2]]);
});

test("removing the last result run clears output and makes result archive unavailable", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 1",
    },
  ];
  await store.setActiveResultRun(tabId, "run-1");

  assert.equal(await store.removeResultRun(tabId, "run-1"), true);

  assert.deepEqual(tab.resultRuns, []);
  assert.equal(tab.activeResultRunId, undefined);
  assert.equal(tab.result, undefined);
  assert.equal(tab.results, undefined);
  assert.equal(await store.exportResultArchive(tabId), undefined);
});

test("result archives import into a new query tab with switchable runs", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db", "Revenue checks", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.sql = "select draft";
  tab.lastExecutedSql = "select 2";
  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1",
      createdAt: 1,
      result: { columns: ["one"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 1",
    },
    {
      id: "run-2",
      title: "Run 2",
      sequence: 2,
      sql: "select 2",
      createdAt: 2,
      result: { columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
      resultBaseSql: "select 2",
    },
  ];
  tab.activeResultRunId = "run-2";
  await store.setActiveResultRun(tabId, "run-2");

  const archive = await store.exportResultArchive(tabId);
  assert.ok(archive);

  const importedTabId = await store.importResultArchive(archive);
  assert.ok(importedTabId);
  assert.notEqual(importedTabId, tabId);

  const imported = store.tabs.find((item) => item.id === importedTabId);
  assert.equal(imported?.title, "Revenue checks");
  assert.equal(imported?.customTitle, true);
  assert.equal(imported?.connectionId, "conn-1");
  assert.equal(imported?.database, "db");
  assert.equal(imported?.schema, "public");
  assert.equal(imported?.sql, "select draft");
  assert.equal(imported?.activeResultRunId, "run-2");
  assert.deepEqual(imported?.result?.columns, ["two"]);
  assert.deepEqual(imported?.result?.rows, [[2]]);

  await store.setActiveResultRun(importedTabId, "run-1");
  assert.deepEqual(imported?.result?.columns, ["one"]);
  assert.deepEqual(imported?.result?.rows, [[1]]);
});

test("completed query executions append result runs and select the latest run", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeCount = 0;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeCount++;
      return new Response(JSON.stringify([{ columns: [`run_${executeCount}`], rows: [[executeCount]], affected_rows: 0, execution_time_ms: 1 }]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "select 1");
    await store.executeTabSql(tabId, "select 2");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.resultRuns?.length, 2);
    assert.deepEqual(
      tab?.resultRuns?.map((run) => run.title),
      ["Run 1", "Run 2"],
    );
    assert.equal(tab?.resultRuns?.[0]?.sql, "select 1");
    assert.equal(tab?.resultRuns?.[1]?.sql, "select 2");
    assert.equal(tab?.activeResultRunId, tab?.resultRuns?.[1]?.id);
    assert.deepEqual(tab?.result?.columns, ["run_2"]);

    await store.setActiveResultRun(tabId, tab!.resultRuns![0]!.id);
    assert.deepEqual(tab?.result?.columns, ["run_1"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("auto-saved result stays visible until the next run is ready", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeCount = 0;
  let resolveSecondExecution: ((response: Response) => void) | undefined;
  let secondExecutionStarted: (() => void) | undefined;
  const secondExecutionStartedPromise = new Promise<void>((resolve) => {
    secondExecutionStarted = resolve;
  });

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeCount++;
      if (executeCount === 2) {
        secondExecutionStarted?.();
        return await new Promise<Response>((resolve) => {
          resolveSecondExecution = resolve;
        });
      }
      return new Response(JSON.stringify([{ columns: ["run_1"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "select 1");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab?.resultRuns?.[0]);
    const firstRunId = tab.resultRuns[0].id;
    const execution = store.executeTabSql(tabId, "select 2");
    await secondExecutionStartedPromise;

    assert.equal(tab.activeResultRunId, firstRunId);
    assert.equal(tab.resultRuns?.length, 1);
    assert.deepEqual(tab.result?.columns, ["run_1"]);
    assert.deepEqual(tab.resultRuns?.[0]?.result?.rows, [[1]]);

    resolveSecondExecution?.(
      new Response(JSON.stringify([{ columns: ["run_2"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await execution;

    assert.equal(tab.resultRuns?.length, 2);
    assert.deepEqual(tab.resultRuns?.[0]?.result?.columns, ["run_1"]);
    assert.deepEqual(tab.result?.columns, ["run_2"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("canceling an auto-saved execution restores the displayed run", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeCount = 0;
  let rejectSecondExecution: ((error: Error) => void) | undefined;
  let secondExecutionStarted: (() => void) | undefined;
  const secondExecutionStartedPromise = new Promise<void>((resolve) => {
    secondExecutionStarted = resolve;
  });

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeCount++;
      if (executeCount === 2) {
        secondExecutionStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          rejectSecondExecution = reject;
        });
      }
      return new Response(JSON.stringify([{ columns: ["run_1"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/cancel") {
      rejectSecondExecution?.(new Error("Query canceled"));
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "select 1");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab?.resultRuns?.[0]);
    const firstRunId = tab.resultRuns[0].id;
    const execution = store.executeTabSql(tabId, "select 2");
    await secondExecutionStartedPromise;
    assert.equal(await store.cancelTabExecution(tabId), true);
    await execution;

    assert.equal(tab.activeResultRunId, firstRunId);
    assert.equal(tab.resultRuns?.length, 1);
    assert.deepEqual(tab.result?.columns, ["run_1"]);
    assert.deepEqual(tab.resultRuns?.[0]?.result?.rows, [[1]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("a failed auto-saved execution keeps the prior run and adds an error run", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeCount = 0;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeCount++;
      if (executeCount === 2) return new Response("backend exploded", { status: 500 });
      return new Response(JSON.stringify([{ columns: ["run_1"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "select 1");
    await store.executeTabSql(tabId, "select broken");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.resultRuns?.length, 2);
    assert.deepEqual(tab?.resultRuns?.[0]?.result?.columns, ["run_1"]);
    assert.deepEqual(tab?.result?.columns, ["Error"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("an unavailable reusable result run does not overwrite the pinned active result", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["fresh"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.startsWith("/api/tab-runtime-cache?")) {
      return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/tab-runtime-cache" && init?.method === "POST") {
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);
    tab.resultRuns = [
      { id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, pinned: true, result: { columns: ["pinned"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } },
      { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, resultCacheKey: "missing-result-run", resultCacheState: "disk", resultEvicted: true },
    ];
    await store.setActiveResultRun(tabId, "run-1");

    await store.executeTabSql(tabId, "select 3");

    assert.equal(tab.resultRuns?.length, 3);
    assert.deepEqual(tab.resultRuns?.[0]?.result?.rows, [[1]]);
    assert.notEqual(tab.activeResultRunId, "run-1");
    assert.deepEqual(tab.result?.columns, ["fresh"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("a failed execution keeps the pinned result and captures its error separately", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response("backend exploded", { status: 500 });
    }
    if (url.startsWith("/api/tab-runtime-cache?")) {
      return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/tab-runtime-cache" && init?.method === "POST") {
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);
    tab.resultRuns = [
      { id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, pinned: true, result: { columns: ["pinned"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 } },
      { id: "run-2", title: "Run 2", sequence: 2, sql: "select 2", createdAt: 2, resultCacheKey: "missing-result-run", resultCacheState: "disk", resultEvicted: true },
    ];
    await store.setActiveResultRun(tabId, "run-1");

    await store.executeTabSql(tabId, "select broken");

    assert.equal(tab.resultRuns?.length, 3);
    assert.deepEqual(tab.resultRuns?.[0]?.result?.rows, [[1]]);
    assert.notEqual(tab.activeResultRunId, "run-1");
    assert.deepEqual(tab.result?.columns, ["Error"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("kept result runs evict inactive payloads without losing switch or archive data", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const runtimeCache = new Map<string, string>();
  let executeCount = 0;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeCount++;
      return new Response(JSON.stringify([{ columns: [`run_${executeCount}`], rows: [[executeCount]], affected_rows: 0, execution_time_ms: 1 }]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/tab-runtime-cache" && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as { key: string; payloadBase64: string };
      runtimeCache.set(body.key, body.payloadBase64);
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("/api/tab-runtime-cache?")) {
      const key = new URL(url, "http://localhost").searchParams.get("key") ?? "";
      if (init?.method === "DELETE") {
        runtimeCache.delete(key);
        return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ payloadBase64: runtimeCache.get(key) }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "select 1");
    await store.executeTabSql(tabId, "select 2");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab?.resultRuns?.[0]);
    assert.ok(tab.resultRuns[1]);
    await waitFor(() => tab.resultRuns?.[0]?.result === undefined && tab.resultRuns?.[0]?.resultCacheState === "disk", 3_000);
    assert.deepEqual(tab.result?.columns, ["run_2"]);
    assert.deepEqual(tab.resultRuns[1]?.result?.columns, ["run_2"]);

    await store.setActiveResultRun(tabId, tab.resultRuns[0].id);
    assert.deepEqual(tab.result?.columns, ["run_1"]);
    assert.deepEqual(tab.result?.rows, [[1]]);
    assert.deepEqual(tab.resultRuns[0]?.result?.columns, ["run_1"]);

    const archive = await store.exportResultArchive(tabId);
    assert.ok(archive);
    const decoded = await decodeQueryResultArchive(archive);
    assert.deepEqual(
      decoded?.snapshot.resultRuns?.map((run) => run.result?.rows),
      [[[1]], [[2]]],
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("removing the active result run restores a disk-backed adjacent run", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const runtimeCache = new Map<string, string>();
  let executeCount = 0;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeCount++;
      return new Response(JSON.stringify([{ columns: [`run_${executeCount}`], rows: [[executeCount]], affected_rows: 0, execution_time_ms: 1 }]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/tab-runtime-cache" && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as { key: string; payloadBase64: string };
      runtimeCache.set(body.key, body.payloadBase64);
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("/api/tab-runtime-cache?")) {
      const key = new URL(url, "http://localhost").searchParams.get("key") ?? "";
      if (init?.method === "DELETE") {
        runtimeCache.delete(key);
        return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ payloadBase64: runtimeCache.get(key) }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "select 1");
    await store.executeTabSql(tabId, "select 2");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab?.resultRuns?.[0]);
    assert.ok(tab.resultRuns[1]);
    await waitFor(() => tab.resultRuns?.[0]?.result === undefined && tab.resultRuns?.[0]?.resultCacheState === "disk", 3_000);

    assert.equal(await store.removeResultRun(tabId, tab.resultRuns[1].id), true);

    assert.equal(tab.activeResultRunId, tab.resultRuns[0]?.id);
    assert.deepEqual(tab.result?.columns, ["run_1"]);
    assert.deepEqual(tab.result?.rows, [[1]]);
    assert.deepEqual(tab.resultRuns[0]?.result?.columns, ["run_1"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("failed query executions append switchable error result runs", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response("backend exploded", { status: 500 });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "select broken");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.resultRuns?.length, 1);
    assert.equal(tab?.activeResultRunId, tab?.resultRuns?.[0]?.id);
    assert.deepEqual(tab?.resultRuns?.[0]?.result?.columns, ["Error"]);
    assert.deepEqual(tab?.result?.columns, ["Error"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("query execution errors mentioning connection keep the connection active", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  connectionStore.activeConnectionId = "conn-1";
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response('relation "connection" does not exist', { status: 500 });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "db", "Query");
    await store.executeTabSql(tabId, "select connection from missing_table");

    assert.equal(connectionStore.connectedIds.has("conn-1"), true);
    assert.equal(connectionStore.activeConnectionId, "conn-1");
    assert.equal(connectionStore.connectionErrors["conn-1"], undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("statement result switching is scoped to the active result run", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.resultRuns = [
    {
      id: "run-1",
      title: "Run 1",
      sequence: 1,
      sql: "select 1; select 10",
      createdAt: 1,
      results: [
        { columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["b"], rows: [[10]], affected_rows: 0, execution_time_ms: 1 },
      ],
      activeResultIndex: 0,
    },
    {
      id: "run-2",
      title: "Run 2",
      sequence: 2,
      sql: "select 2; select 20",
      createdAt: 2,
      results: [
        { columns: ["c"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["d"], rows: [[20]], affected_rows: 0, execution_time_ms: 1 },
      ],
      activeResultIndex: 0,
    },
  ];
  tab.activeResultRunId = "run-1";
  await store.setActiveResultRun(tabId, "run-1");

  store.setActiveResultIndex(tabId, 1);
  assert.deepEqual(tab.result?.columns, ["b"]);
  assert.equal(tab.resultRuns[0]?.activeResultIndex, 1);

  await store.setActiveResultRun(tabId, "run-2");
  assert.deepEqual(tab.result?.columns, ["c"]);
  assert.equal(tab.activeResultIndex, 0);
});

test("switching statement results clears the previous result count state", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  tab.results = [
    { columns: ["value"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
    { columns: ["Message"], rows: [["warning"]], affected_rows: 0, execution_time_ms: 1, server_message: true },
  ];
  tab.activeResultIndex = 0;
  tab.result = tab.results[0];
  tab.resultTotalRowCount = 200;
  tab.resultTotalRowCountLoading = true;

  store.setActiveResultIndex(tabId, 1);

  assert.equal(tab.result, tab.results[1]);
  assert.equal(tab.resultTotalRowCount, undefined);
  assert.equal(tab.resultTotalRowCountLoading, false);
});

test("normalizes unquoted Oracle query identifiers before loading editable metadata", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: Array<{ schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(oracleConn("oracle-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["ID", "NAME"],
            rows: [[1, "Ada"]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, "select id, name from users");
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: undefined,
            schemaQuoted: false,
            tableName: "users",
            tableNameQuoted: false,
            tableAlias: undefined,
            selectStar: false,
            columns: [
              { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
              { sourceName: "name", sourceNameQuoted: false, resultName: "name", expression: "name" },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      columnRequests.push({ schema: params.get("schema"), table: params.get("table") });
      return new Response(
        JSON.stringify([
          {
            name: "ID",
            data_type: "NUMBER",
            is_nullable: false,
            column_default: null,
            is_primary_key: true,
            extra: null,
            comment: "identifier",
          },
          {
            name: "NAME",
            data_type: "VARCHAR2",
            is_nullable: true,
            column_default: null,
            is_primary_key: false,
            extra: null,
            comment: "display name",
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("oracle-1", "ORCL", "Query 1", "query", "app");
    store.setAutoCommit(tabId, true);
    await store.executeTabSql(tabId, "select id, name from users");

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length > 0 && tab?.tableMeta?.tableName === "USERS");
    assert.deepEqual(columnRequests, [{ schema: "APP", table: "USERS" }]);
    assert.equal(tab?.tableMeta?.schema, "APP");
    assert.equal(tab?.tableMeta?.tableName, "USERS");
    assert.deepEqual(tab?.querySourceColumns, ["ID", "NAME"]);
    assert.equal(tab?.queryEditabilityReason, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("normalizes only unquoted SAP HANA query identifiers before loading editable metadata", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: Array<{ schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(sapHanaConn("saphana-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const quoted = body.sql.includes('"mixedCase"');
      return new Response(
        JSON.stringify([
          {
            columns: quoted ? ["id"] : ["ID", "NAME"],
            rows: quoted ? [[1]] : [[1, "Ada"]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const quoted = body.sql.includes('"mixedCase"');
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: quoted ? "mixedSchema" : "saphanadb",
            schemaQuoted: quoted,
            tableName: quoted ? "mixedCase" : "zmmt0003",
            tableNameQuoted: quoted,
            tableAlias: undefined,
            selectStar: false,
            columns: quoted
              ? [{ sourceName: "id", sourceNameQuoted: true, resultName: "id", expression: '"id"' }]
              : [
                  { sourceName: "id", sourceNameQuoted: false, resultName: "ID", expression: "id" },
                  { sourceName: "name", sourceNameQuoted: false, resultName: "NAME", expression: "name" },
                ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      const schema = params.get("schema");
      const table = params.get("table");
      columnRequests.push({ schema, table });
      const columns =
        schema === "SAPHANADB" && table === "ZMMT0003"
          ? [
              { name: "ID", data_type: "INTEGER", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: "identifier" },
              { name: "NAME", data_type: "NVARCHAR", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: "display name" },
            ]
          : schema === "mixedSchema" && table === "mixedCase"
            ? [{ name: "id", data_type: "INTEGER", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null }]
            : [];
      return new Response(JSON.stringify(columns), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const unquotedTabId = store.createTab("saphana-1", "SYSTEMDB", "Unquoted", "query", "saphanadb");
    await store.executeTabSql(unquotedTabId, "select id, name from zmmt0003");

    const unquotedTab = store.tabs.find((item) => item.id === unquotedTabId);
    await waitFor(() => columnRequests.length > 0 && unquotedTab?.tableMeta?.tableName === "ZMMT0003");
    assert.deepEqual(columnRequests[0], { schema: "SAPHANADB", table: "ZMMT0003" });
    assert.equal(unquotedTab?.tableMeta?.schema, "SAPHANADB");
    assert.deepEqual(unquotedTab?.querySourceColumns, ["ID", "NAME"]);
    assert.equal(unquotedTab?.queryEditabilityReason, undefined);

    const quotedTabId = store.createTab("saphana-1", "SYSTEMDB", "Quoted", "query", "ignored");
    await store.executeTabSql(quotedTabId, 'select "id" from "mixedSchema"."mixedCase"');

    const quotedTab = store.tabs.find((item) => item.id === quotedTabId);
    await waitFor(() => columnRequests.length > 1 && quotedTab?.tableMeta?.tableName === "mixedCase");
    assert.deepEqual(columnRequests[1], { schema: "mixedSchema", table: "mixedCase" });
    assert.equal(quotedTab?.tableMeta?.schema, "mixedSchema");
    assert.deepEqual(quotedTab?.querySourceColumns, ["id"]);
    assert.equal(quotedTab?.queryEditabilityReason, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("uses the visible Vastbase relation schema for unqualified query writes", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: Array<{ database: string | null; schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(vastbaseConn("vastbase-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["MONO", "ID"],
            rows: [["mono", 461936049002042]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: undefined,
            schemaQuoted: false,
            tableName: "TBLCUSPOSTMATERIALLOG",
            tableNameQuoted: true,
            tableAlias: undefined,
            selectStar: true,
            columns: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      columnRequests.push({ database: params.get("database"), schema: params.get("schema"), table: params.get("table") });
      return new Response(
        JSON.stringify([
          { name: "MONO", data_type: "varchar", resolved_schema: "tenant_b", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "ID", data_type: "bigint", resolved_schema: "tenant_b", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("vastbase-1", "smes_dev", "Unqualified", "query");
    await store.executeTabSql(tabId, 'select * from "TBLCUSPOSTMATERIALLOG"');

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length > 0 && tab?.tableMeta?.tableName === "TBLCUSPOSTMATERIALLOG");
    assert.deepEqual(columnRequests, [{ database: "smes_dev", schema: "", table: "TBLCUSPOSTMATERIALLOG" }]);
    assert.equal(tab?.tableMeta?.schema, "tenant_b");
    assert.deepEqual(
      tab?.tableMeta?.columns.map((column) => column.name),
      ["MONO", "ID"],
    );
    assert.equal(tab?.queryEditabilityReason, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("uses the visible Kingbase relation schema for an unqualified aliased query target", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: Array<{ database: string | null; schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(kingbaseConn("kingbase-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["feearea", "month", "status"],
            rows: [["1010", 202507, "3"]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const explicitSchema = body.sql.includes("actual_schema") ? "actual_schema" : undefined;
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: explicitSchema,
            schemaQuoted: false,
            tableName: "m_workflow",
            tableNameQuoted: false,
            tableAlias: "mw",
            selectStar: true,
            sources: [{ key: "mw:0", schema: explicitSchema, tableName: "m_workflow", tableNameQuoted: false, schemaQuoted: false, alias: "mw" }],
            columns: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      columnRequests.push({ database: params.get("database"), schema: params.get("schema"), table: params.get("table") });
      const resolvedSchema = params.get("schema") || "workflow_schema";
      return new Response(
        JSON.stringify([
          { name: "feearea", data_type: "varchar", resolved_schema: resolvedSchema, is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "month", data_type: "integer", resolved_schema: resolvedSchema, is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "status", data_type: "varchar", resolved_schema: resolvedSchema, is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("kingbase-1", "lx_dev_db", "Unqualified", "query");
    await store.executeTabSql(tabId, "select * from m_workflow AS mw where feearea = '1010' and month = 202507");

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length > 0 && tab?.tableMeta?.tableName === "m_workflow");
    assert.deepEqual(columnRequests, [{ database: "lx_dev_db", schema: "", table: "m_workflow" }]);
    assert.equal(tab?.tableMeta?.database, "lx_dev_db");
    assert.equal(tab?.tableMeta?.schema, "workflow_schema");
    assert.deepEqual(tab?.tableMeta?.primaryKeys, []);
    assert.equal(tab?.queryAnalysis?.tableAlias, "mw");
    assert.equal(tab?.queryEditabilityReason, undefined);

    const explicitTabId = store.createTab("kingbase-1", "lx_dev_db", "Explicit", "query");
    await store.executeTabSql(explicitTabId, "select * from actual_schema.m_workflow AS mw where feearea = '1010'");

    const explicitTab = store.tabs.find((item) => item.id === explicitTabId);
    await waitFor(() => columnRequests.length > 1 && explicitTab?.tableMeta?.tableName === "m_workflow");
    assert.deepEqual(columnRequests[1], { database: "lx_dev_db", schema: "actual_schema", table: "m_workflow" });
    assert.equal(explicitTab?.tableMeta?.schema, "actual_schema");
    assert.equal(explicitTab?.queryAnalysis?.tableAlias, "mw");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("keeps PostgreSQL quoted primary keys distinct from case-only result columns", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executedSql = "";

  connectionStore.addEphemeralConnection(conn("postgres-case-keys"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url.startsWith("/api/schema/columns?")) {
      return new Response(
        JSON.stringify([
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "ID", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
          { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedSql = body.sql;
      return new Response(
        JSON.stringify([
          {
            columns: ["id", "name", "__DBX_PK_0"],
            rows: [[1, "lower id row", 101]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.match(body.sql, /"ID" AS "__DBX_PK_0"/);
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: "public",
            schemaQuoted: false,
            tableName: "case_keys",
            tableNameQuoted: false,
            selectStar: false,
            columns: [
              { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
              { sourceName: "name", sourceNameQuoted: false, resultName: "name", expression: "name" },
              { sourceName: "ID", sourceNameQuoted: true, resultName: "__DBX_PK_0", expression: '"ID"' },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("postgres-case-keys", "appdb", "Query 1", "query", "public");
    await store.executeTabSql(tabId, "select id, name from case_keys");

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => tab?.tableMeta?.tableName === "case_keys");
    assert.match(executedSql, /"ID" AS "__DBX_PK_0"/);
    assert.deepEqual(tab?.querySourceColumns, ["id", "name", "ID"]);
    assert.equal(tab?.queryAnalysis?.allowInsert, false);
    assert.equal(tab?.queryEditabilityReason, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("allows deleting joined query rows from the single primary-key-qualified source", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: string[] = [];
  const sql = `SELECT bs.* FROM lims_simple s
INNER JOIN lims_batchs_simple bs ON bs.simple_id = s.id
INNER JOIN lims_batchs b ON b.id = bs.batchs_id
WHERE b.sno = 'BJ-LIMELSA-20260825-1517'`;

  connectionStore.addEphemeralConnection({ ...conn("mysql-join-delete"), db_type: "mysql", port: 3306 });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["id", "sno", "batchs_id", "simple_id", "comments"],
            rows: [[2658055, 4, 57485, 492045, null]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, sql);
      return new Response(JSON.stringify(analyzeEditableQueryEditability(body.sql)), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("/api/schema/columns?")) {
      const table = new URL(url, "http://localhost").searchParams.get("table") ?? "";
      columnRequests.push(table);
      const columnsByTable: Record<string, Array<Record<string, unknown>>> = {
        lims_simple: [
          { name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
          { name: "sample_name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        ],
        lims_batchs_simple: [
          { name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
          { name: "sno", data_type: "integer", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "batchs_id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "simple_id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "comments", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        ],
        lims_batchs: [
          { name: "id", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
          { name: "sno", data_type: "text", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
        ],
      };
      return new Response(JSON.stringify(columnsByTable[table] ?? []), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mysql-join-delete", "lims", "Query 1", "query");
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length === 3 && tab?.tableMeta?.tableName === "lims_batchs_simple");
    assert.deepEqual(columnRequests, ["lims_simple", "lims_batchs_simple", "lims_batchs"]);
    assert.equal(tab?.queryEditabilityReason, undefined);
    assert.equal(tab?.queryAnalysis?.multiSource, true);
    assert.equal(tab?.queryAnalysis?.allowInsert, undefined);
    assert.equal(tab?.queryAnalysis?.allowDelete, true);
    assert.equal(tab?.queryAnalysis?.allowInsertDelete, false);
    assert.equal(tab?.tableMeta?.tableName, "lims_batchs_simple");
    assert.deepEqual(tab?.tableMeta?.primaryKeys, ["id"]);
    assert.deepEqual(tab?.querySourceColumns, ["id", "sno", "batchs_id", "simple_id", "comments"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("keeps joined query rows read-only when the only candidate source has no primary keys", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: string[] = [];
  const sql = `SELECT e.* FROM audit_events e
INNER JOIN audit_sources s ON s.id = e.source_id
WHERE s.code = 'SRC-1'`;

  connectionStore.addEphemeralConnection(conn("pg-join-keyless"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["event_no", "payload", "source_id"],
            rows: [["EVT-9", "reload", 4]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, sql);
      return new Response(JSON.stringify(analyzeEditableQueryEditability(body.sql)), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("/api/schema/columns?")) {
      const table = new URL(url, "http://localhost").searchParams.get("table") ?? "";
      columnRequests.push(table);
      const columnsByTable: Record<string, Array<Record<string, unknown>>> = {
        audit_events: [
          { name: "event_no", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "payload", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "source_id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
        ],
        audit_sources: [
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "code", data_type: "varchar", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
        ],
      };
      return new Response(JSON.stringify(columnsByTable[table] ?? []), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("pg-join-keyless", "appdb", "Query 1", "query");
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length === 2 && tab?.queryEditabilityReason === "no-primary-key");
    assert.deepEqual(columnRequests, ["audit_events", "audit_sources"]);
    assert.equal(tab?.queryAnalysis, undefined);
    assert.equal(tab?.tableMeta, undefined);
    assert.equal(tab?.querySourceColumns, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("binds DISTINCT qualified-star edits to the single safe joined source", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: Array<{ schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(conn("pg-join-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["id", "name"],
            rows: [[1, "Ada"]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, "select distinct u.* from users u join orders o on o.user_id = u.id");
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: undefined,
            schemaQuoted: false,
            tableName: "users",
            tableNameQuoted: false,
            tableAlias: "u",
            selectStar: false,
            distinct: true,
            multiSource: true,
            allowInsertDelete: false,
            sources: [
              { key: "u:0", tableName: "users", tableNameQuoted: false, schemaQuoted: false, alias: "u" },
              { key: "o:1", tableName: "orders", tableNameQuoted: false, schemaQuoted: false, alias: "o" },
            ],
            columns: [{ star: true, sourceQualifier: "u", sourceKey: "u:0", resultName: "*", expression: "u.*" }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      const table = params.get("table");
      columnRequests.push({ schema: params.get("schema"), table });
      const columns =
        table === "users"
          ? [
              { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
              { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
            ]
          : [
              { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
              { name: "user_id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: false, extra: null, comment: null },
              { name: "total", data_type: "numeric", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
            ];
      return new Response(JSON.stringify(columns), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "select distinct u.* from users u join orders o on o.user_id = u.id";
    const tabId = store.createTab("pg-join-1", "appdb", "Query 1", "query");
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length === 2 && tab?.tableMeta?.tableName === "users");
    assert.deepEqual(columnRequests, [
      { schema: "", table: "users" },
      { schema: "", table: "orders" },
    ]);
    assert.equal(tab?.queryEditabilityReason, undefined);
    assert.equal(tab?.queryAnalysis?.multiSource, true);
    assert.equal(tab?.queryAnalysis?.distinct, true);
    assert.equal(tab?.queryAnalysis?.allowInsert, true);
    assert.equal(tab?.queryAnalysis?.allowDelete, true);
    assert.equal(tab?.queryAnalysis?.allowInsertDelete, false);
    assert.equal(tab?.tableMeta?.tableName, "users");
    assert.deepEqual(tab?.querySourceColumns, ["id", "name"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("enables DISTINCT inserts only for an insertable base-table target", async () => {
  for (const scenario of [
    { id: "table", databaseType: "postgres", tableType: "TABLE" },
    { id: "view", databaseType: "postgres", tableType: "VIEW" },
    // influxdb stays non-insertable; generic JDBC became insertable (#14715),
    // so it no longer represents an unsupported DISTINCT-insert target here.
    { id: "unsupported", databaseType: "influxdb", tableType: "TABLE" },
    { id: "computed", databaseType: "postgres", tableType: "TABLE" },
  ] as const) {
    const restoreStorage = installMemoryStorage();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const store = useQueryStore();
    const originalFetch = globalThis.fetch;
    connectionStore.addEphemeralConnection({ ...conn(`distinct-${scenario.id}`), db_type: scenario.databaseType });
    connectionStore.treeNodes.push({
      id: `${scenario.id}-users`,
      label: "users",
      type: scenario.tableType === "VIEW" ? "view" : "table",
      connectionId: `distinct-${scenario.id}`,
      database: "appdb",
      schema: "public",
      tableName: "users",
    });

    globalThis.fetch = withConnectionHealthMock(async (input, init) => {
      const url = String(input);
      if (url === "/api/query/execute-multi") {
        return new Response(JSON.stringify([{ columns: scenario.id === "computed" ? ["id", "label"] : ["id", "name"], rows: [[1, "Ada"]], affected_rows: 0, execution_time_ms: 1 }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/query/analyze-editability") {
        return new Response(
          JSON.stringify({
            editable: true,
            analysis: {
              schema: undefined,
              schemaQuoted: false,
              tableName: "users",
              tableNameQuoted: false,
              selectStar: false,
              distinct: true,
              allowInsert: false,
              allowInsertDelete: false,
              columns:
                scenario.id === "computed"
                  ? [
                      { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
                      { resultName: "label", expression: "upper(name) as label" },
                    ]
                  : [
                      { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
                      { sourceName: "name", sourceNameQuoted: false, resultName: "name", expression: "name" },
                    ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/schema/columns?")) {
        return new Response(
          JSON.stringify([
            { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
            { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/query/prepare-pagination-plan") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("unexpected request", { status: 500 });
    });

    try {
      const tabId = store.createTab(`distinct-${scenario.id}`, "appdb", "Query 1", "query", "public");
      const tab = store.tabs.find((item) => item.id === tabId)!;
      await store.executeTabSql(tabId, scenario.id === "computed" ? "select distinct id, upper(name) as label from users" : "select distinct id, name from users");
      await waitFor(() => tab.tableMeta?.columns.length === 2);
      assert.equal(tab.queryAnalysis?.allowInsert, scenario.id === "table", scenario.id);
      assert.equal(tab.queryAnalysis?.allowInsertDelete, false, scenario.id);
    } finally {
      globalThis.fetch = originalFetch;
      restoreStorage();
    }
  }
});

test("expands single-table alias star projections for editable query metadata", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: Array<{ schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(conn("pg-star-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["create_date", "id", "container_main_id"],
            rows: [["2026-07-09 13:59:35", "20750975119640248", null]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, "select t.create_date, t.* from tt_kd_material_container_sap t where t.order_no = 'KD2607071336' order by t.create_date desc");
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: undefined,
            schemaQuoted: false,
            tableName: "tt_kd_material_container_sap",
            tableNameQuoted: false,
            tableAlias: "t",
            selectStar: false,
            columns: [
              { sourceName: "create_date", sourceNameQuoted: false, sourceQualifier: "t", sourceKey: "t:0", resultName: "create_date", expression: "t.create_date" },
              { star: true, sourceQualifier: "t", sourceKey: "t:0", resultName: "*", expression: "t.*" },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      columnRequests.push({ schema: params.get("schema"), table: params.get("table") });
      return new Response(
        JSON.stringify([
          { name: "create_date", data_type: "timestamp", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
          { name: "id", data_type: "varchar", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
          { name: "container_main_id", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "select t.create_date, t.* from tt_kd_material_container_sap t where t.order_no = 'KD2607071336' order by t.create_date desc";
    const tabId = store.createTab("pg-star-1", "appdb", "Query 1", "query");
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length === 1 && tab?.tableMeta?.tableName === "tt_kd_material_container_sap");
    assert.deepEqual(columnRequests, [{ schema: "", table: "tt_kd_material_container_sap" }]);
    assert.equal(tab?.queryEditabilityReason, undefined);
    assert.equal(tab?.queryAnalysis?.selectStar, false);
    assert.equal(tab?.tableMeta?.tableName, "tt_kd_material_container_sap");
    assert.deepEqual(tab?.querySourceColumns, ["create_date", "id", "container_main_id"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("keeps per-table write targets when multiple source tables are writable candidates", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const columnRequests: Array<{ schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(conn("pg-join-ambiguous"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["user_id", "name", "order_id", "total"],
            rows: [[1, "Ada", 10, 42]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, "select u.id as user_id, u.name, o.id as order_id, o.total from users u join orders o on o.user_id = u.id");
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: undefined,
            schemaQuoted: false,
            tableName: "users",
            tableNameQuoted: false,
            tableAlias: "u",
            selectStar: false,
            multiSource: true,
            allowInsertDelete: false,
            sources: [
              { key: "u:0", tableName: "users", tableNameQuoted: false, schemaQuoted: false, alias: "u" },
              { key: "o:1", tableName: "orders", tableNameQuoted: false, schemaQuoted: false, alias: "o" },
            ],
            columns: [
              { sourceName: "id", sourceNameQuoted: false, sourceQualifier: "u", sourceKey: "u:0", resultName: "user_id", expression: "u.id" },
              { sourceName: "name", sourceNameQuoted: false, sourceQualifier: "u", sourceKey: "u:0", resultName: "name", expression: "u.name" },
              { sourceName: "id", sourceNameQuoted: false, sourceQualifier: "o", sourceKey: "o:1", resultName: "order_id", expression: "o.id" },
              { sourceName: "total", sourceNameQuoted: false, sourceQualifier: "o", sourceKey: "o:1", resultName: "total", expression: "o.total" },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      const table = params.get("table");
      columnRequests.push({ schema: params.get("schema"), table });
      const columns =
        table === "users"
          ? [
              { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
              { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
            ]
          : [
              { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
              { name: "total", data_type: "numeric", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
            ];
      return new Response(JSON.stringify(columns), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "select u.id as user_id, u.name, o.id as order_id, o.total from users u join orders o on o.user_id = u.id";
    const tabId = store.createTab("pg-join-ambiguous", "appdb", "Query 1", "query");
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length === 2 && tab?.queryWriteTargets?.length === 2);
    assert.equal(tab?.queryEditabilityReason, undefined);
    assert.equal(tab?.queryAnalysis?.allowDelete, false);
    assert.equal(tab?.queryAnalysis?.allowInsert, false);
    assert.deepEqual(
      tab?.queryWriteTargets?.map((target) => target.tableMeta.tableName),
      ["users", "orders"],
    );
    assert.deepEqual(tab?.querySourceColumns, ["id", "name", "id", "total"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("keeps Hive keyless metadata and matches Chinese comments only to server leaf labels", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const sql = "select e.* from events e";

  connectionStore.addEphemeralConnection(hiveConn("hive-leaf-comments"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["id", "name"],
            rows: [[1, "张三"]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, sql);
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: undefined,
            schemaQuoted: false,
            tableName: "events",
            tableNameQuoted: false,
            tableAlias: "e",
            selectStar: false,
            columns: [{ star: true, sourceQualifier: "e", resultName: "*", expression: "e.*" }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      return new Response(
        JSON.stringify([
          { name: "id", data_type: "bigint", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: "事件编号" },
          { name: "name", data_type: "string", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: "显示名称" },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("hive-leaf-comments", "analytics", "Query 1", "query");
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => tab?.tableMeta?.tableName === "events");
    assert.deepEqual(tab?.result?.columns, ["id", "name"]);
    assert.deepEqual(tab?.querySourceColumns, ["id", "name"]);
    assert.deepEqual(tab?.tableMeta?.primaryKeys, []);
    assert.equal(tab?.queryEditabilityReason, undefined);

    const commentByColumn = new Map<string, string>();
    for (const column of tab?.tableMeta?.columns ?? []) {
      if (column.comment) {
        commentByColumn.set(column.name, column.comment);
        commentByColumn.set(column.name.toLowerCase(), column.comment);
      }
    }
    assert.deepEqual(
      ["id", "id_1"].map((column) => dataGridColumnCommentFor(commentByColumn, column)),
      ["事件编号", undefined],
    );
    assert.equal(dataGridColumnCommentFor(commentByColumn, "events.id"), undefined);
    assert.equal(dataGridColumnCommentFor(commentByColumn, "total + 1"), undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("resolves unqualified SQL Server metadata through the default schema and keeps sorted query results editable", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const baseSql = "select id, name from users";
  const analyzedSql: string[] = [];
  const columnRequests: Array<{ schema: string | null; table: string | null }> = [];

  connectionStore.addEphemeralConnection(sqlServerConn("sqlserver-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["ID", "NAME"],
            rows: [[1, "Ada"]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      analyzedSql.push(body.sql);
      if (body.sql !== baseSql) {
        return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            schema: undefined,
            schemaQuoted: false,
            tableName: "users",
            tableNameQuoted: false,
            tableAlias: undefined,
            selectStar: false,
            columns: [
              { sourceName: "id", sourceNameQuoted: false, resultName: "ID", expression: "id" },
              { sourceName: "name", sourceNameQuoted: false, resultName: "NAME", expression: "name" },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      columnRequests.push({ schema: params.get("schema"), table: params.get("table") });
      return new Response(
        JSON.stringify([
          {
            name: "ID",
            data_type: "int",
            is_nullable: false,
            column_default: null,
            is_primary_key: true,
            extra: null,
            comment: "编号",
          },
          {
            name: "NAME",
            data_type: "nvarchar(100)",
            is_nullable: true,
            column_default: null,
            is_primary_key: false,
            extra: null,
            comment: "姓名",
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("sqlserver-1", "app", "Query 1", "query");
    await store.executeTabSql(tabId, baseSql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length > 0 && tab?.tableMeta?.tableName === "users");
    assert.deepEqual(analyzedSql, [baseSql]);
    assert.deepEqual(columnRequests, [{ schema: "", table: "users" }]);
    assert.equal(tab?.tableMeta?.schema, undefined);
    assert.equal(tab?.tableMeta?.columns[0]?.comment, "编号");
    assert.equal(tab?.tableMeta?.columns[1]?.comment, "姓名");

    const sortedSql = "SELECT * FROM (select id, name from users) t([ID], [NAME]) ORDER BY [NAME] ASC;";
    await store.executeTabSql(tabId, sortedSql, {
      resultBaseSql: baseSql,
      resultSortedSql: sortedSql,
      preserveResultDuringExecution: true,
    });

    await waitFor(() => analyzedSql.length === 2);
    assert.deepEqual(analyzedSql, [baseSql, baseSql]);
    assert.equal(tab?.queryEditabilityReason, undefined);
    assert.equal(tab?.queryAnalysis?.tableName, "users");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("uses the qualified SQL Server database as the editable result target", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const sql = "select * from BarDB.dbo.TUser AS ts where UserId = 10279";
  const columnRequests: Array<{ database: string | null; schema: string | null; table: string | null; catalog: string | null }> = [];

  connectionStore.addEphemeralConnection(sqlServerConn("sqlserver-cross-database"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["ID", "UserId"],
            rows: [[1, 10279]],
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(
        JSON.stringify({
          editable: true,
          analysis: {
            catalog: "BarDB",
            catalogQuoted: false,
            schema: "dbo",
            schemaQuoted: false,
            tableName: "TUser",
            tableNameQuoted: false,
            tableAlias: "ts",
            selectStar: true,
            columns: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("/api/schema/columns?")) {
      const params = new URL(url, "http://localhost").searchParams;
      columnRequests.push({
        database: params.get("database"),
        schema: params.get("schema"),
        table: params.get("table"),
        catalog: params.get("catalog"),
      });
      return new Response(
        JSON.stringify([
          { name: "ID", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "UserId", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: false, extra: null },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("sqlserver-cross-database", "FooDB", "Query 1", "query");
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => columnRequests.length > 0 && tab?.tableMeta?.tableName === "TUser");
    assert.deepEqual(columnRequests, [{ database: "BarDB", schema: "dbo", table: "TUser", catalog: "BarDB" }]);
    assert.equal(tab?.tableMeta?.database, "BarDB");
    assert.equal(tab?.tableMeta?.catalog, "BarDB");
    assert.equal(tab?.tableMeta?.schema, "dbo");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("evicting cached tab results releases multi-result payloads and sessions", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeCount = 0;
  const closedSessions: string[] = [];

  connectionStore.addEphemeralConnection(conn("conn-1"));

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      executeCount++;
      const results: QueryResult[] = [
        {
          columns: ["id"],
          rows: [[executeCount]],
          affected_rows: 0,
          execution_time_ms: 1,
          session_id: `session-${executeCount}`,
        },
        {
          columns: ["detail"],
          rows: [[`payload-${executeCount}`]],
          affected_rows: 0,
          execution_time_ms: 1,
        },
      ];
      return new Response(JSON.stringify(results), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/close-session") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      closedSessions.push(body.sessionId);
      return new Response(JSON.stringify(true), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          sqlToExecute: body.options.sql,
          useAgentResultSession: false,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabIds: string[] = [];
    for (let i = 0; i < 7; i++) {
      const tabId = store.createTab("conn-1", "db", `Query ${i + 1}`);
      tabIds.push(tabId);
      await store.executeTabSql(tabId, `select ${i + 1}; select ${i + 1} as detail`);
    }

    await waitFor(() => store.tabs.find((tab) => tab.id === tabIds[0])?.resultEvicted === true, 3_000);
    const evicted = store.tabs.find((tab) => tab.id === tabIds[0]);
    assert.equal(executeCount, 7);
    assert.equal(evicted?.result, undefined);
    assert.equal(evicted?.results, undefined);
    assert.equal(evicted?.activeResultIndex, undefined);
    assert.equal(evicted?.resultSessionId, undefined);
    assert.equal(evicted?.resultEvicted, true);
    assert.deepEqual(closedSessions, ["session-1"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("result cache eviction keeps recently accessed inactive tabs", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeCount = 0;

  connectionStore.addEphemeralConnection(conn("conn-1"));

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      executeCount++;
      const results: QueryResult[] = [
        {
          columns: ["id"],
          rows: [[executeCount]],
          affected_rows: 0,
          execution_time_ms: 1,
          session_id: `session-${executeCount}`,
        },
      ];
      return new Response(JSON.stringify(results), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/close-session") {
      return new Response(JSON.stringify(true), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "select 1", useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const tabId = store.createTab("conn-1", "db", `Query ${i + 1}`);
      tabIds.push(tabId);
      await store.executeTabSql(tabId, `select ${i + 1}`);
    }

    store.activeTabId = tabIds[0];
    await new Promise((resolve) => setTimeout(resolve, 1));

    const tabId = store.createTab("conn-1", "db", "Query 7");
    tabIds.push(tabId);
    await store.executeTabSql(tabId, "select 7");

    await waitFor(() => store.tabs.find((tab) => tab.id === tabIds[1])?.resultEvicted === true, 3_000);
    const recentlyViewed = store.tabs.find((tab) => tab.id === tabIds[0]);
    const leastRecentlyUsed = store.tabs.find((tab) => tab.id === tabIds[1]);
    assert.ok(recentlyViewed?.result);
    assert.equal(recentlyViewed?.resultEvicted, undefined);
    assert.equal(leastRecentlyUsed?.result, undefined);
    assert.equal(leastRecentlyUsed?.resultEvicted, true);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("closing tabs clears removed result payloads before dropping tab references", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  try {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const keepId = store.createTab("conn-1", "db", "keep");
    const closeId = store.createTab("conn-1", "db", "close");
    const closingTab = store.tabs.find((item) => item.id === closeId);

    assert.ok(closingTab);
    closingTab.result = {
      columns: ["payload"],
      rows: [[new Array(10_000).fill("x").join("")]],
      affected_rows: 0,
      execution_time_ms: 1,
      session_id: "session-close",
    };
    closingTab.results = [closingTab.result];
    closingTab.activeResultIndex = 0;
    closingTab.resultSessionId = "session-close";

    store.closeOtherTabs(keepId);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(closingTab.result, undefined);
    assert.equal(closingTab.results, undefined);
    assert.equal(closingTab.activeResultIndex, undefined);
    assert.equal(closingTab.resultSessionId, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("closing database tabs removes browser tabs for that database only", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const dataId = store.createTab("conn-1", "db", "users", "data", "public");
    const objectsId = store.openObjectBrowser("conn-1", "db", "public");
    const structureId = store.openTableStructure("conn-1", "db", "public", "users");
    const mongoId = store.createTab("conn-1", "db", "orders", "mongo");
    const queryId = store.createTab("conn-1", "db", "draft query", "query");
    const otherDbId = store.createTab("conn-1", "analytics", "users", "data", "public");
    const otherConnectionId = store.createTab("conn-2", "db", "users", "data", "public");
    const structureTab = store.tabs.find((item) => item.id === structureId);

    assert.ok(structureTab);
    structureTab.result = {
      columns: ["payload"],
      rows: [["structure"]],
      affected_rows: 0,
      execution_time_ms: 1,
      session_id: "session-structure",
    };
    structureTab.resultSessionId = "session-structure";
    store.activeTabId = structureId;

    store.closeDatabaseTabs("conn-1", "db");
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      [otherDbId, otherConnectionId],
    );
    assert.equal(store.activeTabId, otherConnectionId);
    assert.equal(
      store.tabs.some((tab) => [dataId, objectsId, structureId, mongoId, queryId].includes(tab.id)),
      false,
    );
    assert.equal(structureTab.result, undefined);
    assert.equal(structureTab.resultSessionId, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("closing connection tabs removes every tab for that connection only", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const queryId = store.createTab("conn-1", "db", "draft query", "query");
    const dataId = store.createTab("conn-1", "db", "users", "data", "public");
    const objectsId = store.openObjectBrowser("conn-1", "db", "public");
    const otherConnectionId = store.createTab("conn-2", "db", "users", "data", "public");
    const queryTab = store.tabs.find((item) => item.id === queryId);

    assert.ok(queryTab);
    queryTab.result = {
      columns: ["payload"],
      rows: [["query"]],
      affected_rows: 0,
      execution_time_ms: 1,
      session_id: "session-query",
    };
    queryTab.resultSessionId = "session-query";
    store.activeTabId = queryId;

    store.closeConnectionTabs("conn-1");
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      [otherConnectionId],
    );
    assert.equal(store.activeTabId, otherConnectionId);
    assert.equal(
      store.tabs.some((tab) => [queryId, dataId, objectsId].includes(tab.id)),
      false,
    );
    assert.equal(queryTab.result, undefined);
    assert.equal(queryTab.resultSessionId, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("releasing connection tabs keeps SQL tabs and closes object tabs", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const queryId = store.createTab("conn-1", "db", "draft query", "query");
    const dataId = store.createTab("conn-1", "db", "users", "data", "public");
    const objectsId = store.openObjectBrowser("conn-1", "db", "public");
    const structureId = store.openTableStructure("conn-1", "db", "public", "users");
    const otherConnectionId = store.createTab("conn-2", "db", "users", "data", "public");
    const queryTab = store.tabs.find((item) => item.id === queryId);
    const dataTab = store.tabs.find((item) => item.id === dataId);

    assert.ok(queryTab);
    assert.ok(dataTab);
    queryTab.result = {
      columns: ["payload"],
      rows: [["query"]],
      affected_rows: 0,
      execution_time_ms: 1,
      session_id: "session-query",
    };
    queryTab.resultSessionId = "session-query";
    const retainedQueryResult = queryTab.result;
    const retainedRunResult: QueryResult = {
      columns: ["previous"],
      rows: [["previous payload"]],
      affected_rows: 0,
      execution_time_ms: 1,
    };
    queryTab.resultRuns = [{ id: "run-1", title: "Run 1", sequence: 1, sql: "select 1", createdAt: 1, result: retainedRunResult }];
    queryTab.activeResultRunId = "run-1";
    dataTab.result = {
      columns: ["payload"],
      rows: [["data"]],
      affected_rows: 0,
      execution_time_ms: 1,
      session_id: "session-data",
    };
    dataTab.resultSessionId = "session-data";
    store.activeTabId = dataId;

    store.releaseConnectionTabs("conn-1");
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      [queryId, otherConnectionId],
    );
    assert.equal(store.activeTabId, otherConnectionId);
    assert.equal(
      store.tabs.some((tab) => [dataId, objectsId, structureId].includes(tab.id)),
      false,
    );
    assert.equal(queryTab.result, undefined);
    assert.equal(queryTab.resultSessionId, undefined);
    assert.equal(queryTab.resultRuns, undefined);
    assert.equal(queryTab.activeResultRunId, undefined);
    assert.deepEqual(retainedQueryResult.rows, []);
    assert.deepEqual(retainedRunResult.rows, []);
    assert.equal(dataTab.result, undefined);
    assert.equal(dataTab.resultSessionId, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("releasing database tabs keeps SQL tabs and closes table tabs for that database only", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const queryId = store.createTab("conn-1", "db", "draft query", "query");
    const dataId = store.createTab("conn-1", "db", "users", "data", "public");
    const otherDbId = store.createTab("conn-1", "analytics", "orders", "data", "public");
    const otherConnectionId = store.createTab("conn-2", "db", "users", "data", "public");
    const queryTab = store.tabs.find((item) => item.id === queryId);

    assert.ok(queryTab);
    queryTab.result = {
      columns: ["payload"],
      rows: [["query"]],
      affected_rows: 0,
      execution_time_ms: 1,
      session_id: "session-query",
    };
    queryTab.resultSessionId = "session-query";

    store.releaseDatabaseTabs("conn-1", "db");
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(
      store.tabs.map((tab) => tab.id),
      [queryId, otherDbId, otherConnectionId],
    );
    assert.equal(
      store.tabs.some((tab) => tab.id === dataId),
      false,
    );
    assert.equal(queryTab.result, undefined);
    assert.equal(queryTab.resultSessionId, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("disconnecting a connection closes every tab for that connection", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const queryStore = useQueryStore();
    connectionStore.addEphemeralConnection(conn("conn-1"));
    connectionStore.addEphemeralConnection(conn("conn-2"));
    const queryId = queryStore.createTab("conn-1", "db", "draft query", "query");
    const dataId = queryStore.createTab("conn-1", "db", "users", "data", "public");
    const objectId = queryStore.openObjectBrowser("conn-1", "db", "public");
    const structureId = queryStore.openTableStructure("conn-1", "db", "public", "users");
    const otherConnectionId = queryStore.createTab("conn-2", "db", "users", "data", "public");

    queryStore.activeTabId = dataId;
    await connectionStore.disconnect("conn-1");
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(
      queryStore.tabs.map((tab) => tab.id),
      [otherConnectionId],
    );
    assert.equal(queryStore.activeTabId, otherConnectionId);
    assert.equal(
      queryStore.tabs.some((tab) => [queryId, dataId, objectId, structureId].includes(tab.id)),
      false,
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("disconnecting a connection flushes released tabs before an immediate restore", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  vi.useFakeTimers();
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const queryStore = useQueryStore();
    useSettingsStore().updateEditorSettings({ disconnectTabHandlingMode: "keep-tabs-clear-results" });
    connectionStore.addEphemeralConnection(conn("conn-a"));
    connectionStore.addEphemeralConnection(conn("conn-b"));

    const queryId = queryStore.createTab("conn-a", "app", "query", "query");
    const dataId = queryStore.createTab("conn-a", "app", "users", "data", "public");
    const objectId = queryStore.openObjectBrowser("conn-a", "app", "public");
    const structureId = queryStore.openTableStructure("conn-a", "app", "public", "users");
    const outsideId = queryStore.createTab("conn-b", "app", "orders", "data", "public");
    queryStore.activeTabId = dataId;
    await queryStore.flushPendingPersist();

    await connectionStore.disconnect("conn-a");
    await nextTick();

    assert.deepEqual(
      queryStore.tabs.map((tab) => tab.id),
      [queryId, outsideId],
    );
    assert.equal(queryStore.activeTabId, outsideId);
    const persisted = JSON.parse(localStorage.getItem("dbx-app-state:open_tabs") ?? "null");
    assert.deepEqual(
      persisted.tabs.map((tab: { id: string }) => tab.id),
      [queryId, outsideId],
    );
    assert.equal(persisted.activeTabId, outsideId);

    disposePinia(getActivePinia()!);
    setActivePinia(createPinia());
    const restored = useQueryStore();
    await restored.initOpenTabs({ validConnectionIds: ["conn-a", "conn-b"] });

    assert.deepEqual(
      restored.tabs.map((tab) => tab.id),
      [queryId, outsideId],
    );
    assert.equal(restored.activeTabId, outsideId);
  } finally {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("closing a database flushes only that database's released tabs before restore", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  vi.useFakeTimers();
  globalThis.fetch = withConnectionHealthMock(async () => {
    return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const queryStore = useQueryStore();
    useSettingsStore().updateEditorSettings({ disconnectTabHandlingMode: "keep-tabs-clear-results" });
    connectionStore.addEphemeralConnection(conn("conn-a"));
    connectionStore.addEphemeralConnection(conn("conn-b"));

    const queryId = queryStore.createTab("conn-a", "app", "query", "query");
    const dataId = queryStore.createTab("conn-a", "app", "users", "data", "public");
    const objectId = queryStore.openObjectBrowser("conn-a", "app", "public");
    const structureId = queryStore.openTableStructure("conn-a", "app", "public", "users");
    const otherDatabaseId = queryStore.createTab("conn-a", "analytics", "orders", "data", "public");
    const outsideId = queryStore.createTab("conn-b", "app", "orders", "data", "public");
    queryStore.activeTabId = dataId;
    await queryStore.flushPendingPersist();

    await connectionStore.closeDatabaseConnection("conn-a", "app");
    await nextTick();

    assert.deepEqual(
      queryStore.tabs.map((tab) => tab.id),
      [queryId, otherDatabaseId, outsideId],
    );
    assert.equal(queryStore.activeTabId, otherDatabaseId);
    const persisted = JSON.parse(localStorage.getItem("dbx-app-state:open_tabs") ?? "null");
    assert.deepEqual(
      persisted.tabs.map((tab: { id: string }) => tab.id),
      [queryId, otherDatabaseId, outsideId],
    );
    assert.equal(persisted.activeTabId, otherDatabaseId);

    disposePinia(getActivePinia()!);
    setActivePinia(createPinia());
    const restored = useQueryStore();
    await restored.initOpenTabs({ validConnectionIds: ["conn-a", "conn-b"] });

    assert.deepEqual(
      restored.tabs.map((tab) => tab.id),
      [queryId, otherDatabaseId, outsideId],
    );
    assert.equal(restored.activeTabId, otherDatabaseId);
    assert.equal(
      restored.tabs.some((tab) => [dataId, objectId, structureId].includes(tab.id)),
      false,
    );
  } finally {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("keeps the previous result payload visible while a new query is running", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.result = {
    columns: ["old"],
    rows: [[new Array(10_000).fill("old").join("")]],
    affected_rows: 0,
    execution_time_ms: 1,
    local_column_filters: { "0": ["str:old"] },
  };

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "select 1", useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["new"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const execution = store.executeTabSql(tabId, "select 1");
    assert.equal(tab.result?.columns[0], "old");
    assert.equal(tab.results, undefined);
    await execution;
    assert.deepEqual(tab.result?.columns, ["new"]);
    assert.equal(tab.result?.local_column_filters, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("grid refreshes can preserve the previous result while loading", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  const previousResult: QueryResult = {
    columns: ["id", "name"],
    rows: [[1, "Ada"]],
    affected_rows: 0,
    execution_time_ms: 1,
  };
  tab.result = previousResult;

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "select 1 order by name", useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["id", "name"], rows: [[2, "Grace"]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const execution = store.executeTabSql(tabId, "select 1 order by name", {
      preserveResultDuringExecution: true,
    });
    assert.deepEqual(tab.result?.columns, previousResult.columns);
    assert.deepEqual(tab.result?.rows, previousResult.rows);
    assert.equal(tab.isExecuting, true);
    await execution;
    assert.deepEqual(tab.result?.rows, [[2, "Grace"]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("data tab execution preserves pagination offset metadata", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeBody: any;
  let preparedPagination = false;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      preparedPagination = true;
      return new Response("unexpected pagination plan request", { status: 500 });
    }
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[101]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, 'SELECT * FROM "users" LIMIT 100 OFFSET 100;', {
      pagination: { limit: 100, offset: 100 },
    });

    assert.equal(preparedPagination, false);
    assert.equal(executeBody.sql, 'SELECT * FROM "users" LIMIT 100 OFFSET 100;');
    assert.equal(executeBody.maxRows, 100);
    assert.equal(executeBody.fetchSize, 100);
    assert.equal(executeBody.schema, undefined);
    assert.equal(tab.resultPageLimit, 100);
    assert.equal(tab.resultPageOffset, 100);
    assert.equal(tab.resultExecutedPageLimit, 100);
    assert.equal(tab.resultExecutedPageOffset, 100);
    assert.deepEqual(tab.result?.rows, [[101]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("append pagination preserves existing rows and respects the memory cap", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-append"));
  const tabId = store.createTab("conn-append", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  const firstRow = [1] as (string | number | boolean | null)[];
  tab.result = {
    columns: ["id"],
    rows: [firstRow],
    mongo_documents: [{ id: 1 }],
    mongo_copy_documents: [{ id: { $numberLong: "1" } }],
    affected_rows: 0,
    execution_time_ms: 3,
  };
  tab.resultPageLimit = 1000;
  tab.resultPageOffset = 0;

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    if (String(input) === "/api/query/execute-multi") {
      return Response.json([
        {
          columns: ["id"],
          rows: [[2], [3]],
          mongo_documents: [{ id: 2 }, { id: 3 }],
          mongo_copy_documents: [{ id: { $numberLong: "2" } }, { id: { $numberLong: "3" } }],
          affected_rows: 0,
          execution_time_ms: 4,
          has_more: true,
        },
      ]);
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, 'SELECT * FROM "users" LIMIT 2 OFFSET 1;', {
      pagination: { limit: 2, offset: 1 },
      appendResult: { maxRows: 2 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.deepEqual(tab.result?.rows, [[1], [2]]);
    assert.deepEqual(tab.result?.mongo_documents, [{ id: 1 }, { id: 2 }]);
    assert.deepEqual(tab.result?.mongo_copy_documents, [{ id: { $numberLong: "1" } }, { id: { $numberLong: "2" } }]);
    assert.equal(toRaw(tab.result?.rows[0]), firstRow);
    assert.equal(tab.result?.execution_time_ms, 7);
    assert.equal(tab.result?.has_more, false);
    assert.equal(tab.resultPageOffset, 0, "later refreshes must restart from the logical result origin");
    assert.equal(tab.resultPageLimit, 1000, "a short appended segment must preserve the base display page size");
    assert.equal(tab.resultExecutedPageOffset, 1, "the SQL shown for the grid describes the appended segment");
    assert.equal(tab.resultExecutedPageLimit, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("append pagination drops incomplete Mongo copy metadata instead of misaligning rows", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-append-old-cache"));
  const tabId = store.createTab("conn-append-old-cache", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.result = {
    columns: ["id"],
    rows: [[1]],
    mongo_documents: [{ id: 1 }],
    affected_rows: 0,
    execution_time_ms: 3,
  };

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    if (String(input) === "/api/query/execute-multi") {
      return Response.json([
        {
          columns: ["id"],
          rows: [[2]],
          mongo_documents: [{ id: 2 }],
          mongo_copy_documents: [{ id: { $numberLong: "2" } }],
          affected_rows: 0,
          execution_time_ms: 4,
        },
      ]);
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, 'SELECT * FROM "users" LIMIT 1 OFFSET 1;', {
      pagination: { limit: 1, offset: 1 },
      appendResult: { maxRows: 2 },
      preserveResultDuringExecution: true,
    });

    assert.deepEqual(tab.result?.rows, [[1], [2]]);
    assert.deepEqual(tab.result?.mongo_documents, [{ id: 1 }, { id: 2 }]);
    assert.equal(tab.result?.mongo_copy_documents, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("failed append pagination preserves the visible result", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-append-error"));
  const tabId = store.createTab("conn-append-error", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  const originalResult: QueryResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 3 };
  tab.result = originalResult;

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    if (String(input) === "/api/query/execute-multi") return new Response("segment failed", { status: 500 });
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, 'SELECT * FROM "users" LIMIT 2 OFFSET 1;', {
      pagination: { limit: 2, offset: 1 },
      appendResult: { maxRows: 10 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.equal(toRaw(tab.result), originalResult);
    assert.deepEqual(tab.result?.rows, [[1]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("stale append offsets do not duplicate already loaded rows", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-append-stale"));
  const tabId = store.createTab("conn-append-stale", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  const originalResult: QueryResult = { columns: ["id"], rows: [[1], [2]], affected_rows: 0, execution_time_ms: 3 };
  tab.result = originalResult;

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    if (String(input) === "/api/query/execute-multi") return Response.json([{ columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]);
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, 'SELECT * FROM "users" LIMIT 1 OFFSET 1;', {
      pagination: { limit: 1, offset: 1 },
      appendResult: { maxRows: 10 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.equal(toRaw(tab.result), originalResult);
    assert.deepEqual(tab.result?.rows, [[1], [2]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("data tab default pagination uses the dedicated table-open page size", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeBody: any;
  let preparedPagination = false;

  settingsStore.updateEditorSettings({ pageSize: 1000, tableOpenPageSize: 500 });
  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      preparedPagination = true;
      return new Response("unexpected pagination plan request", { status: 500 });
    }
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, 'SELECT * FROM "users" LIMIT 500;');

    assert.equal(preparedPagination, false);
    assert.equal(executeBody.maxRows, 500);
    assert.equal(executeBody.fetchSize, 500);
    assert.equal(tab.resultPageLimit, 500);
    assert.equal(tab.resultPageOffset, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("reloading an evicted data tab preserves its saved pagination", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeBody: any;

  settingsStore.updateEditorSettings({ pageSize: 1000 });
  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.sql = 'SELECT * FROM "public"."users" LIMIT 50 OFFSET 50;';
  tab.lastExecutedSql = tab.sql;
  tab.resultPageLimit = 50;
  tab.resultPageOffset = 50;
  tab.resultEvicted = true;

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[51]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.reloadEvictedTab(tabId);

    assert.equal(executeBody.maxRows, 50);
    assert.equal(executeBody.fetchSize, 50);
    assert.equal(tab.resultPageLimit, 50);
    assert.equal(tab.resultPageOffset, 50);
    assert.equal(tab.resultEvicted, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("activating an empty data tab waits for explicit execution", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeBody: any;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.sql = 'SELECT * FROM "public"."users" LIMIT 50 OFFSET 50;';
  tab.lastExecutedSql = tab.sql;
  tab.resultPageLimit = 50;
  tab.resultPageOffset = 50;

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[51]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.reloadEvictedTab(tabId);

    assert.equal(executeBody, undefined);
    assert.equal(tab.result, undefined);
    assert.equal(tab.resultPageLimit, 50);
    assert.equal(tab.resultPageOffset, 50);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("batch XLSX captures each statement and paginates from zero without changing the active result", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  useConnectionStore().addEphemeralConnection(conn("conn-1"));
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const first = { columns: ["id"], rows: [[3]], affected_rows: 0, execution_time_ms: 1, sourceStatement: "SELECT id FROM a", has_more: false };
  const second = { ...first, sourceStatement: "SELECT id FROM b", page_has_more: true };
  const id = store.showExecutedQueryResults("conn-1", "db", "SELECT id FROM a; SELECT id FROM b", [first, second]);
  const tab = store.tabs.find((item) => item.id === id)!;
  tab.resultSortedSql = "SELECT id FROM a ORDER BY id";
  tab.resultPageOffset = 2;
  tab.resultTotalRowCount = 3;
  const active = tab.result;
  const requests: [string, number][] = [];
  const sessions = new Set<string>();
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (String(input) === "/api/query/prepare-pagination-plan") {
      const { sql, pagination } = body.options;
      requests.push([sql, pagination.offset]);
      return Response.json({ sqlToExecute: sql + " OFFSET " + pagination.offset, pageLimit: 2, pageOffset: pagination.offset, useAgentResultSession: false });
    }
    if (String(input) === "/api/query/execute-multi") {
      sessions.add(body.clientSessionId);
      return Response.json([{ ...first, rows: body.sql.endsWith("OFFSET 0") ? [[1], [2]] : [[3]] }]);
    }
    if (String(input) === "/api/query/close-client-session") return Response.json(true);
    return new Response("unexpected request", { status: 500 });
  });
  try {
    const readA = store.captureTabResultForExport(id, tab.results![0]);
    const readB = store.captureTabResultForExport(id, tab.results![1]);
    assert.ok(readA && readB);
    assert.equal(requests.length, 0);
    assert.deepEqual((await readB())?.rows, [[1], [2], [3]]);
    assert.deepEqual((await readA())?.rows, [[1], [2], [3]]);
    assert.deepEqual(requests, [
      [second.sourceStatement, 0],
      [second.sourceStatement, 2],
      [tab.resultSortedSql, 0],
      [tab.resultSortedSql, 2],
    ]);
    assert.equal(sessions.size, 2);
    assert.equal(tab.result, active);
    assert.equal(tab.resultPageOffset, 2);
    assert.deepEqual(tab.result?.rows, [[3]]);
    useSettingsStore().editorSettings.exportRowLimitEnabled = true;
    useSettingsStore().editorSettings.exportRowLimit = 2;
    await assert.rejects(store.captureTabResultForExport(id, tab.results![1])!());
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("batch XLSX refuses to replay a script, write, procedure, or missing source", () => {
  setActivePinia(createPinia());
  useConnectionStore().addEphemeralConnection(conn("conn-1"));
  const store = useQueryStore();
  const results = ["SELECT 1; SELECT 2", "DELETE FROM t RETURNING id", "CALL p()", undefined].map((sourceStatement) => ({ sourceStatement, columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, truncated: true }));
  const id = store.showExecutedQueryResults("conn-1", "db", "SELECT 1", results);
  const tab = store.tabs.find((item) => item.id === id)!;
  for (const result of tab.results!) assert.equal(store.captureTabResultForExport(id, result), undefined);
});

test("query result export fetches every paginated page", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const preparedOffsets: number[] = [];
  const executedSqls: string[] = [];
  const timeoutSecs: unknown[] = [];

  connectionStore.addEphemeralConnection({ ...conn("conn-1"), query_timeout_secs: 600 });
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = "select id from users";
  tab.resultPageLimit = 100;
  tab.resultPageOffset = 0;
  tab.result = {
    columns: ["id"],
    rows: [[1]],
    affected_rows: 0,
    execution_time_ms: 1,
    truncated: false,
    has_more: true,
  };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const offset = Number(body.options.pagination.offset);
      const limit = Number(body.options.pagination.limit);
      preparedOffsets.push(offset);
      return new Response(
        JSON.stringify({
          sqlToExecute: `select id from users /* offset:${offset} */`,
          pageSql: `select id from users /* offset:${offset} */`,
          pageLimit: limit,
          pageOffset: offset,
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedSqls.push(body.sql);
      timeoutSecs.push(body.timeoutSecs);
      const rows = String(body.sql).includes("offset:0") ? Array.from({ length: 10_000 }, (_, index) => [index + 1]) : [[10_001], [10_002]];
      return new Response(JSON.stringify([{ columns: ["id"], rows, affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const exported = await store.fetchTabResultForExport(tabId);

    assert.deepEqual(preparedOffsets, [0, 10_000]);
    assert.deepEqual(executedSqls, ["select id from users /* offset:0 */", "select id from users /* offset:10000 */"]);
    assert.deepEqual(timeoutSecs, [600, 600]);
    assert.equal(exported?.rows.length, 10_002);
    assert.deepEqual(exported?.rows.at(-1), [10_002]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("query result export treats the known query total as a progress estimate", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const preparedOffsets: number[] = [];
  const executedSqls: string[] = [];
  const progress: Array<{ rowsExported: number; totalRows: number | null }> = [];

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = "select id from users";
  tab.resultBaseSql = tab.lastExecutedSql;
  tab.resultPageLimit = 100;
  tab.resultPageOffset = 0;
  tab.resultTotalRowCount = 5;
  tab.result = {
    columns: ["id"],
    rows: [[1], [2], [3], [4], [5]],
    affected_rows: 0,
    execution_time_ms: 1,
    truncated: false,
    has_more: true,
  };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const offset = Number(body.options.pagination.offset);
      const limit = Number(body.options.pagination.limit);
      preparedOffsets.push(offset);
      return new Response(
        JSON.stringify({
          sqlToExecute: `select id from users /* offset:${offset} */`,
          pageSql: `select id from users /* offset:${offset} */`,
          pageLimit: limit,
          pageOffset: offset,
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedSqls.push(body.sql);
      const rows = String(body.sql).includes("offset:0") ? Array.from({ length: 10_000 }, (_, index) => [index + 1]) : [[10_001], [10_002]];
      return new Response(JSON.stringify([{ columns: ["id"], rows, affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const exported = await store.fetchTabResultForExport(tabId, (info) => progress.push(info));

    assert.deepEqual(preparedOffsets, [0, 10_000]);
    assert.deepEqual(executedSqls, ["select id from users /* offset:0 */", "select id from users /* offset:10000 */"]);
    assert.equal(exported?.rows.length, 10_002);
    assert.deepEqual(exported?.rows.at(-1), [10_002]);
    assert.deepEqual(progress, [
      { rowsExported: 10_000, totalRows: 5 },
      { rowsExported: 10_002, totalRows: 5 },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("MongoDB query result export pages find commands through the document API", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];
  const progress: Array<{ rowsExported: number; totalRows: number | null }> = [];
  const command = 'db.permissions.find({"role":"admin"},{"name":1,"active":1}).collation({locale:"en",strength:1}).sort({"createdTime":-1}).skip(3).limit(205)';
  const documents = Array.from({ length: 205 }, (_, index) => (index === 100 ? { _id: index + 4, active: true } : { _id: index + 4, name: `user-${index + 4}` }));
  const copyDocuments = documents.map((document) => ({ ...document, _id: { $numberInt: String(document._id) } }));

  settingsStore.updateEditorSettings({ exportBatchSize: 100, exportRowLimitEnabled: false });
  connectionStore.addEphemeralConnection({ ...conn("mongo-export-find-1"), db_type: "mongodb", port: 27017 });
  const tabId = store.createTab("mongo-export-find-1", "dbx_test");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = command;
  tab.resultTotalRowCount = 205;
  tab.result = {
    columns: ["_id", "name"],
    rows: [[4, "user-4"]],
    mongo_documents: [documents[0]],
    mongo_copy_documents: [copyDocuments[0]],
    affected_rows: 205,
    execution_time_ms: 1,
    sourceStatement: command,
    truncated: true,
    has_more: true,
  };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      findBodies.push(body);
      const start = body.skip - 3;
      return Response.json({
        documents: documents.slice(start, start + body.limit),
        extended_documents: copyDocuments.slice(start, start + body.limit),
        total: 500,
        total_is_exact: true,
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const exported = await store.fetchTabResultForExport(tabId, (info) => progress.push(info));

    assert.deepEqual(
      findBodies.map(({ skip, limit }) => ({ skip, limit })),
      [
        { skip: 3, limit: 100 },
        { skip: 103, limit: 100 },
        { skip: 203, limit: 5 },
      ],
    );
    assert.ok(findBodies.every((body) => body.collection === "permissions" && body.filter === '{"role":"admin"}' && body.projection === '{"name":1,"active":1}' && body.sort === '{"createdTime":-1}' && JSON.stringify(JSON.parse(body.collation)) === JSON.stringify({ locale: "en", strength: 1 })));
    assert.equal(new Set(findBodies.map((body) => body.executionId)).size, 1);
    assert.ok(findBodies[0]?.executionId);
    assert.deepEqual(exported?.columns, ["_id", "name", "active"]);
    assert.equal(exported?.rows.length, 205);
    assert.deepEqual(exported?.rows[0], [4, "user-4", null]);
    assert.deepEqual(exported?.rows[100], [104, null, true]);
    assert.deepEqual(exported?.rows.at(-1), [208, "user-208", null]);
    assert.deepEqual(exported?.mongo_documents, documents);
    assert.deepEqual(exported?.mongo_copy_documents, copyDocuments);
    assert.equal(exported?.truncated, false);
    assert.equal(exported?.has_more, false);
    assert.deepEqual(progress, [
      { rowsExported: 100, totalRows: 205 },
      { rowsExported: 200, totalRows: 205 },
      { rowsExported: 205, totalRows: 205 },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("MongoDB query result export keeps limit(0) unbounded and stops on a short page", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];
  const progress: Array<{ rowsExported: number; totalRows: number | null }> = [];
  const command = "db.permissions.find({}).limit(0)";
  const documents = Array.from({ length: 104 }, (_, index) => ({ _id: index + 1 }));

  settingsStore.updateEditorSettings({ exportBatchSize: 100, exportRowLimitEnabled: false });
  connectionStore.addEphemeralConnection({ ...conn("mongo-export-unbounded-1"), db_type: "mongodb", port: 27017 });
  const tabId = store.createTab("mongo-export-unbounded-1", "dbx_test");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = command;
  tab.result = { columns: ["_id"], rows: [[1]], affected_rows: 4, execution_time_ms: 1, sourceStatement: command, truncated: true, has_more: true };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      findBodies.push(body);
      return Response.json({ documents: documents.slice(body.skip, body.skip + body.limit), total: documents.length, total_is_exact: true });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const exported = await store.fetchTabResultForExport(tabId, (info) => progress.push(info));

    assert.deepEqual(
      findBodies.map(({ skip, limit }) => ({ skip, limit })),
      [
        { skip: 0, limit: 100 },
        { skip: 100, limit: 100 },
      ],
    );
    assert.equal(exported?.rows.length, 104);
    assert.deepEqual(exported?.rows.at(-1), [104]);
    assert.deepEqual(progress, [
      { rowsExported: 100, totalRows: 104 },
      { rowsExported: 104, totalRows: 104 },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("MongoDB query result export combines negative limits with the export row limit", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];
  const progress: Array<{ rowsExported: number; totalRows: number | null }> = [];
  const command = "db.permissions.find({}).limit(-150)";
  const documents = Array.from({ length: 200 }, (_, index) => ({ _id: index + 1 }));

  settingsStore.updateEditorSettings({ exportBatchSize: 100, exportRowLimit: 120, exportRowLimitEnabled: true });
  connectionStore.addEphemeralConnection({ ...conn("mongo-export-negative-1"), db_type: "mongodb", port: 27017 });
  const tabId = store.createTab("mongo-export-negative-1", "dbx_test");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = command;
  tab.result = { columns: ["_id"], rows: [[1]], affected_rows: 150, execution_time_ms: 1, sourceStatement: command, truncated: true, has_more: true };

  globalThis.fetch = async (input, init) => {
    if (String(input) === "/api/connection/check-health") {
      return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (String(input) === "/api/mongo/parse-shell-command") {
      return Response.json({ kind: "find", collection: "permissions", filter: "{}", skip: 0, limit: -150 });
    }
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      findBodies.push(body);
      return Response.json({ documents: documents.slice(body.skip, body.skip + body.limit), total: documents.length, total_is_exact: true });
    }
    return new Response("unexpected request", { status: 500 });
  };

  try {
    const exported = await store.fetchTabResultForExport(tabId, (info) => progress.push(info));

    assert.deepEqual(
      findBodies.map(({ skip, limit }) => ({ skip, limit })),
      [
        { skip: 0, limit: 100 },
        { skip: 100, limit: 20 },
      ],
    );
    assert.equal(exported?.rows.length, 120);
    assert.deepEqual(exported?.rows.at(-1), [120]);
    assert.deepEqual(progress, [
      { rowsExported: 100, totalRows: 120 },
      { rowsExported: 120, totalRows: 120 },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("MongoDB query result export preserves columns when a find command returns no documents", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];

  settingsStore.updateEditorSettings({ exportBatchSize: 100, exportRowLimitEnabled: false });
  connectionStore.addEphemeralConnection({ ...conn("mongo-export-safe-1"), db_type: "mongodb", port: 27017 });
  const findCommand = "db.permissions.find({})";
  const tabId = store.createTab("mongo-export-safe-1", "dbx_test");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = findCommand;
  tab.result = { columns: ["_id", "name"], column_types: ["objectId", "string"], rows: [["old", "old"]], affected_rows: 1, execution_time_ms: 1, sourceStatement: findCommand, truncated: true, has_more: true };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      findBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ documents: [], total: 0, total_is_exact: true });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const empty = await store.fetchTabResultForExport(tabId);
    assert.equal(findBodies.length, 1);
    assert.deepEqual(empty?.columns, ["_id", "name"]);
    assert.deepEqual(empty?.column_types, ["objectId", "string"]);
    assert.deepEqual(empty?.rows, []);
    assert.deepEqual(empty?.mongo_documents, []);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("MongoDB query result export rejects non-find and parse failures without replay", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const replayRequests: string[] = [];
  const unsupportedError = "Streaming export is unsupported for this query. Simplify it or use a supported driver.";

  connectionStore.addEphemeralConnection({ ...conn("mongo-export-unsupported-1"), db_type: "mongodb", port: 27017 });
  const tabId = store.createTab("mongo-export-unsupported-1", "dbx_test");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    replayRequests.push(String(input));
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const aggregateCommand = "db.permissions.aggregate([])";
    tab.lastExecutedSql = aggregateCommand;
    tab.result = { columns: ["count"], rows: [[7]], affected_rows: 1, execution_time_ms: 1, sourceStatement: aggregateCommand, truncated: true, has_more: true };

    await assert.rejects(store.fetchTabResultForExport(tabId), { message: unsupportedError });
    const backendRequest = await store.buildQueryResultExportRequest(tabId, { exportId: "mongo-export", filePath: "/tmp/mongo.csv", format: "csv" });
    assert.equal(backendRequest, undefined);

    const invalidCommand = "db.permissions.find(";
    tab.lastExecutedSql = invalidCommand;
    tab.result = { columns: ["_id"], rows: [["partial"]], affected_rows: 1, execution_time_ms: 1, sourceStatement: invalidCommand, truncated: true, has_more: true };

    await assert.rejects(store.fetchTabResultForExport(tabId), { message: unsupportedError });
    assert.deepEqual(replayRequests, []);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("MongoDB query result export rejects pagination-plan failures without replay", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const replayRequests: string[] = [];
  const unsupportedError = "Streaming export is unsupported for this query. Simplify it or use a supported driver.";
  const command = "db.permissions.find({}) trailing";

  connectionStore.addEphemeralConnection({ ...conn("mongo-export-plan-failure-1"), db_type: "mongodb", port: 27017 });
  const tabId = store.createTab("mongo-export-plan-failure-1", "dbx_test");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = command;
  tab.result = { columns: ["_id"], rows: [["partial"]], affected_rows: 1, execution_time_ms: 1, sourceStatement: command, truncated: true, has_more: true };

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "/api/connection/check-health") return Response.json(null);
    if (url === "/api/mongo/parse-shell-command") return Response.json({ kind: "find", collection: "permissions", filter: "{}", skip: 0, limit: 100 });
    replayRequests.push(url);
    return new Response("unexpected request", { status: 500 });
  };

  try {
    await assert.rejects(store.fetchTabResultForExport(tabId), { message: unsupportedError });
    assert.deepEqual(replayRequests, []);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("jdbc query pagination sends the Agent-safe unlimited row boundary when the global limit is disabled", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let prepareBody: any;
  let executeBody: any;

  settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: false });

  connectionStore.addEphemeralConnection({
    ...conn("jdbc-1"),
    db_type: "jdbc",
    connection_string: "jdbc:Cache://127.0.0.1:1972/USER",
    jdbc_driver_class: "com.intersys.jdbc.CacheDriver",
  });
  const tabId = store.createTab("jdbc-1", "", "Query", "query", "SQLUser");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      prepareBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          sqlToExecute: "SELECT * FROM CT_Loc",
          pageLimit: 100,
          pageOffset: 0,
          useAgentResultSession: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify([
          {
            columns: ["id"],
            rows: Array.from({ length: 100 }, (_, index) => [index + 1]),
            affected_rows: 0,
            execution_time_ms: 1,
            session_id: "session-1",
            has_more: true,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "SELECT * FROM CT_Loc");

    assert.equal(prepareBody.options.useAgentCursor, true);
    assert.equal(executeBody.pageSize, 100);
    assert.equal(executeBody.fetchSize, 100);
    assert.equal(executeBody.maxRows, 2147483647);
    assert.equal(executeBody.clientSessionId, tabId);
    assert.equal(tab.resultSessionId, "session-1");
    assert.equal(tab.result?.has_more, true);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

for (const pageSize of [1_000, 25_000, 100_000]) {
  test(`oracle agent pagination keeps ${pageSize} rows within the bounded cursor limit`, async () => {
    const restoreStorage = installMemoryStorage();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const store = useQueryStore();
    const originalFetch = globalThis.fetch;
    let executeBody: any;

    settingsStore.updateEditorSettings({ pageSize });
    connectionStore.addEphemeralConnection(oracleConn("oracle-1"));
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    store.setAutoCommit(tabId, true);

    globalThis.fetch = withConnectionHealthMock(async (input, init) => {
      const url = String(input);
      if (url === "/api/query/prepare-pagination-plan") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            sqlToExecute: "SELECT * FROM LARGE_TABLE",
            pageLimit: body.options?.pagination?.limit ?? pageSize,
            pageOffset: 0,
            useAgentResultSession: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/query/execute-multi") {
        executeBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify([
            {
              columns: ["ID"],
              rows: [],
              affected_rows: 0,
              execution_time_ms: 1,
              truncated: false,
              has_more: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/query/analyze-editability") {
        return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected request", { status: 500 });
    });

    try {
      await store.executeTabSql(tabId, "SELECT * FROM LARGE_TABLE");

      assert.equal(executeBody.pageSize, pageSize);
      assert.equal(executeBody.fetchSize, pageSize);
      assert.equal(executeBody.maxRows, 100000);
    } finally {
      globalThis.fetch = originalFetch;
      restoreStorage();
    }
  });
}

test("oracle agent pagination respects a lower user queryResultMaxRows when pageSize is larger and honors explicit override or unlimited mode (#16273)", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let prepareBody: any;
  let executeBody: any;

  connectionStore.addEphemeralConnection(oracleConn("oracle-1"));
  const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
  store.setAutoCommit(tabId, true);

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      prepareBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          sqlToExecute: "SELECT * FROM LARGE_TABLE",
          pageLimit: prepareBody.options.pagination.limit,
          pageOffset: 0,
          useAgentResultSession: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify([
          {
            columns: ["ID"],
            rows: [],
            affected_rows: 0,
            execution_time_ms: 1,
            truncated: false,
            has_more: false,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    // User sets lower row cap (500) with larger pageSize (1000): regular query must stay capped at 500.
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 500, pageSize: 1_000 });
    await store.executeTabSql(tabId, "SELECT * FROM LARGE_TABLE");
    assert.equal(prepareBody.options.pagination.limit, 500);
    assert.equal(executeBody.pageSize, 500);
    assert.equal(executeBody.fetchSize, 500);
    assert.equal(executeBody.maxRows, 500);

    // Explicit per-query override raises cap for this query only without changing persisted settings.
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000, pageSize: 100 });
    await store.executeTabSql(tabId, "SELECT * FROM LARGE_TABLE", {
      pagination: { limit: 200_000, offset: 0 },
      queryResultMaxRowsOverride: 200_000,
    });
    assert.equal(executeBody.pageSize, 200_000);
    assert.equal(executeBody.fetchSize, 200_000);
    assert.equal(executeBody.maxRows, 200_000);
    assert.equal(settingsStore.editorSettings.queryResultMaxRows, 100_000);

    // Unlimited mode (queryResultMaxRowsEnabled: false) honors 200,000 rows directly.
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: false, queryResultMaxRows: 100_000, pageSize: 200_000 });
    await store.executeTabSql(tabId, "SELECT * FROM LARGE_TABLE");
    assert.equal(executeBody.pageSize, 200_000);
    assert.equal(executeBody.fetchSize, 200_000);
    assert.equal(executeBody.maxRows, 2_147_483_647);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo aggregate execution uses editor page size when pagination plan has no limit", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let aggregateBody: any;

  settingsStore.updateEditorSettings({ pageSize: 1000 });
  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/mongo/aggregate-documents") {
      aggregateBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          documents: Array.from({ length: 811 }, (_, index) => ({ line: index + 1 })),
          total: 811,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, 'db.getCollection("accounting_reconciliations").aggregate([{ "$match": {} }])');
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(aggregateBody.maxRows, 1000);
    assert.equal(aggregateBody.collection, "accounting_reconciliations");
    assert.equal(tab?.result?.rows.length, 811);
    assert.equal(tab?.result?.truncated, false);
    assert.equal(tab?.result?.sourceLabel, "accounting.accounting_reconciliations");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo find execution uses editor page size and supports server pagination", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];

  settingsStore.updateEditorSettings({ pageSize: 100 });
  connectionStore.addEphemeralConnection({
    ...conn("mongo-page-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      findBodies.push(body);
      const available = Math.max(0, 824 - body.skip);
      const rowCount = Math.min(body.limit, available);
      return new Response(
        JSON.stringify({
          documents: Array.from({ length: rowCount }, (_, index) => ({ _id: body.skip + index + 1 })),
          total: 824,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-page-1", "dbx_test", "Query", "query", "");
    const sql = 'db.issue_4566.find({name:"xxx"}).collation({locale:"en",strength:1})';
    await store.executeTabSql(tabId, sql);
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(findBodies[0]?.collection, "issue_4566");
    assert.equal(findBodies[0]?.skip, 0);
    assert.equal(findBodies[0]?.limit, 100);
    assert.deepEqual(JSON.parse(findBodies[0]?.collation), { locale: "en", strength: 1 });
    assert.equal(tab?.result?.rows.length, 100);
    assert.equal(tab?.resultPageLimit, 100);
    assert.equal(tab?.resultPageOffset, 0);
    assert.equal(tab?.resultTotalRowCount, 824);

    await store.executeTabSql(tabId, sql, {
      pagination: { offset: 100, limit: 100 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.equal(findBodies[1]?.collection, "issue_4566");
    assert.equal(findBodies[1]?.skip, 100);
    assert.equal(findBodies[1]?.limit, 100);
    assert.deepEqual(JSON.parse(findBodies[1]?.collation), { locale: "en", strength: 1 });
    assert.equal(tab?.result?.rows[0]?.[0], 101);
    assert.equal(tab?.resultPageOffset, 100);
    assert.equal(tab?.resultTotalRowCount, 824);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo find pagination does not use an estimated total as a hard limit", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];

  settingsStore.updateEditorSettings({ pageSize: 100 });
  connectionStore.addEphemeralConnection({
    ...conn("mongo-estimated-total-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      findBodies.push(body);
      const rowCount = body.skip === 0 ? body.limit : 20;
      return Response.json({
        documents: Array.from({ length: rowCount }, (_, index) => ({ _id: body.skip + index + 1 })),
        total: 50,
        total_is_exact: false,
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "db.issue_4566.find({})";
    const tabId = store.createTab("mongo-estimated-total-1", "dbx_test", "Query", "query", "");
    await store.executeTabSql(tabId, sql);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);

    assert.equal(tab.result?.total_is_exact, false);
    assert.equal(tab.result?.affected_rows, 100, "loaded rows raise the displayed lower bound above a stale estimate");
    assert.equal(tab.result?.truncated, true);
    assert.equal(tab.result?.has_more, true);
    assert.equal(tab.resultTotalRowCount, undefined, "an estimate must not become the pagination upper bound");

    await store.executeTabSql(tabId, sql, {
      pagination: { offset: 100, limit: 100 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.equal(findBodies[1]?.skip, 100);
    assert.equal(tab.result?.rows.length, 20);
    assert.equal(tab.result?.affected_rows, 120);
    assert.equal(tab.result?.truncated, false);
    assert.equal(tab.result?.has_more, false);
    assert.equal(tab.resultPageOffset, 100);
    assert.equal(tab.resultTotalRowCount, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo find execution appends server pages for infinite scroll", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];

  settingsStore.updateEditorSettings({ pageSize: 100 });
  connectionStore.addEphemeralConnection({
    ...conn("mongo-append-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      findBodies.push(body);
      const available = Math.max(0, 824 - body.skip);
      const rowCount = Math.min(body.limit, available);
      const documents = Array.from({ length: rowCount }, (_, index) => ({ _id: body.skip + index + 1 }));
      return Response.json({ documents, extended_documents: documents, total: 824 });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "db.issue_4566.find({})";
    const tabId = store.createTab("mongo-append-1", "dbx_test", "Query", "query", "");
    await store.executeTabSql(tabId, sql);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);

    await store.executeTabSql(tabId, sql, {
      pagination: { offset: 100, limit: 100 },
      appendResult: { maxRows: 5000 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.equal(findBodies[1]?.skip, 100);
    assert.equal(findBodies[1]?.limit, 100);
    assert.equal(tab.result?.rows.length, 200);
    assert.equal(tab.result?.rows[0]?.[0], 1);
    assert.equal(tab.result?.rows[199]?.[0], 200);
    assert.equal(tab.result?.mongo_documents?.length, 200);
    assert.equal(tab.result?.mongo_copy_documents?.length, 200);
    assert.equal(tab.result?.appended_from_row_count, 100);
    assert.equal(tab.resultPageOffset, 0);
    assert.equal(tab.resultPageLimit, 100);
    assert.equal(tab.resultTotalRowCount, 824);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo find pagination preserves explicit skip and limit semantics", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const findBodies: any[] = [];

  settingsStore.updateEditorSettings({ pageSize: 100 });
  connectionStore.addEphemeralConnection({
    ...conn("mongo-bounded-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      findBodies.push(body);
      const rowCount = Math.min(body.limit, Math.max(0, 824 - body.skip));
      return Response.json({
        documents: Array.from({ length: rowCount }, (_, index) => ({ _id: body.skip + index + 1 })),
        total: 824,
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "db.issue_4566.find({}).skip(20).limit(150)";
    const tabId = store.createTab("mongo-bounded-1", "dbx_test", "Query", "query", "");
    await store.executeTabSql(tabId, sql);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);

    assert.equal(findBodies[0]?.skip, 20);
    assert.equal(findBodies[0]?.limit, 100);
    assert.equal(tab.result?.rows.length, 100);
    assert.equal(tab.resultTotalRowCount, 150);

    await store.executeTabSql(tabId, sql, {
      pagination: { offset: 100, limit: 100 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.equal(findBodies[1]?.skip, 120);
    assert.equal(findBodies[1]?.limit, 50);
    assert.equal(tab.result?.rows.length, 50);
    assert.equal(tab.result?.rows[0]?.[0], 121);
    assert.equal(tab.result?.rows[49]?.[0], 170);
    assert.equal(tab.result?.truncated, false);
    assert.equal(tab.resultPageOffset, 100);
    assert.equal(tab.resultTotalRowCount, 150);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo multi-find results use database and collection source labels", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const collections: string[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      collections.push(body.collection);
      return new Response(JSON.stringify({ documents: [{ _id: `${body.collection}-1` }], total: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "cmdb", "Query", "query", "");
    const groupedSql = "db.model_field_group.find({})\n\ndb.model_field_info.find({})";
    await store.executeTabSql(tabId, groupedSql);
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(collections, ["model_field_group", "model_field_info"]);
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceLabel),
      ["cmdb.model_field_group", "cmdb.model_field_info"],
    );

    assert.ok(tab);
    store.setActiveResultIndex(tabId, 1);
    const sortedSql = "db.model_field_info.find({}).sort({ name: 1 })";
    await store.executeTabSql(tabId, sortedSql, {
      resultBaseSql: "db.model_field_info.find({})",
      resultSortedSql: sortedSql,
      preserveResultDuringExecution: true,
      replaceActiveResultInGroup: true,
    });

    assert.deepEqual(collections, ["model_field_group", "model_field_info", "model_field_info"]);
    assert.equal(tab.results?.length, 2);
    assert.equal(tab.activeResultIndex, 1);
    assert.equal(tab.resultBaseSql, groupedSql);
    assert.deepEqual(
      tab.results?.map((result) => result.sourceLabel),
      ["cmdb.model_field_group", "cmdb.model_field_info"],
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo projected find results do not enable copy as UPDATE", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-projection-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/document-store/find-documents") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.projection, '{"_id":1,"profile.name":1}');
      return new Response(
        JSON.stringify({
          documents: [{ _id: "user-1", profile: { name: "Ada" } }],
          extended_documents: [{ _id: "user-1", profile: { name: "Ada" } }],
          total: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-projection-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, 'db.users.find({}, { _id: 1, "profile.name": 1 })');

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.mongoEditTarget, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("replacing one paginated SQL result preserves the grouped refresh SQL", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          sqlToExecute: body.options.sql,
          pageSql: body.options.sql,
          pageLimit: 100,
          pageOffset: 100,
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[202]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("conn-1", "app", "Query", "query");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);
    const groupedSql = "select * from users; select * from orders";
    const activeSql = "select * from orders";
    tab.resultBaseSql = groupedSql;
    tab.results = [
      { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, sourceStatement: "select * from users" },
      { columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, sourceStatement: activeSql },
    ];
    tab.activeResultIndex = 1;
    tab.result = tab.results[1];

    await store.executeTabSql(tabId, activeSql, {
      resultBaseSql: activeSql,
      pagination: { limit: 100, offset: 100 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
      replaceActiveResultInGroup: true,
    });

    assert.equal(tab.results?.length, 2);
    assert.equal(tab.activeResultIndex, 1);
    assert.deepEqual(tab.result?.rows, [[202]]);
    assert.equal(tab.resultBaseSql, groupedSql);
    assert.equal(tab.result?.sourceStatement, activeSql);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo count execution uses the dedicated count endpoint", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let countBody: any;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/mongo/count-documents") {
      countBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify(21606536), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "dbx_issue_2959", "Query", "query", "");
    await store.executeTabSql(tabId, "db.large_count.count()");
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(countBody, {
      connectionId: "mongo-1",
      database: "dbx_issue_2959",
      collection: "large_count",
      filter: "{}",
      mode: "legacy",
      executionId: countBody.executionId,
    });
    assert.equal(typeof countBody.executionId, "string");
    assert.deepEqual(tab?.result?.columns, ["count"]);
    assert.deepEqual(tab?.result?.rows, [[21606536]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo createIndex execution uses the dedicated create-index endpoint", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let createIndexBody: any;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/mongo/create-index") {
      createIndexBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ name: "users_email_unique" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, 'db.users.createIndex({email: 1}, {unique: true, name: "users_email_unique"})');
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(createIndexBody, {
      connectionId: "mongo-1",
      database: "accounting",
      collection: "users",
      keysJson: '{"email": 1}',
      optionsJson: '{"unique": true, "name": "users_email_unique"}',
    });
    assert.deepEqual(tab?.result?.columns, ["name"]);
    assert.deepEqual(tab?.result?.rows, [["users_email_unique"]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo createUser execution follows a preceding use command", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let createUserBody: any;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/mongo/create-user") {
      createUserBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({ affected_rows: 1 });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(
      tabId,
      `use admin

db.createUser({
  user: "test-db",
  pwd: "test-password",
  roles: [{ role: "readWrite", db: "db1" }]
})`,
    );
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(createUserBody, {
      connectionId: "mongo-1",
      database: "admin",
      userJson: '{"user":"test-db","pwd":"test-password","roles":[{"role":"readWrite","db":"db1"}]}',
    });
    assert.equal(tab?.database, "admin");
    assert.equal(tab?.results?.length, 2);
    assert.deepEqual(tab?.results?.[0]?.rows, [["switched to db admin"]]);
    assert.deepEqual(tab?.results?.[1]?.columns, []);
    assert.deepEqual(tab?.results?.[1]?.rows, []);
    assert.equal(tab?.results?.[1]?.affected_rows, 1);
    assert.equal(tab?.results?.[1]?.sourceLabel, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo runCommand execution follows use and preserves document results", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let runCommandBody: any;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/mongo/run-command") {
      runCommandBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        documents: [{ ok: 1, mode: "primary" }],
        extended_documents: [{ ok: { $numberInt: "1" }, mode: "primary" }],
        total: 1,
        total_is_exact: true,
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, 'use admin\n\ndb.runCommand({ hello: 1, comment: "DBX #3050" })');
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(runCommandBody, {
      connectionId: "mongo-1",
      database: "admin",
      commandJson: '{"hello":1,"comment":"DBX #3050"}',
      executionId: runCommandBody.executionId,
    });
    assert.equal(typeof runCommandBody.executionId, "string");
    assert.equal(tab?.database, "admin");
    assert.equal(tab?.results?.length, 2);
    assert.deepEqual(tab?.results?.[1]?.columns, ["ok", "mode"]);
    assert.deepEqual(tab?.results?.[1]?.rows, [[1, "primary"]]);
    assert.deepEqual(tab?.results?.[1]?.mongo_copy_documents, [{ ok: { $numberInt: "1" }, mode: "primary" }]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo show dbs executes one bounded read-only admin command", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const runCommandBodies: any[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/mongo/run-command") {
      runCommandBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({
        documents: [
          {
            databases: [
              { name: "admin", sizeOnDisk: 40960, empty: false },
              { name: "app", sizeOnDisk: 8192, empty: true },
            ],
            totalSize: 49152,
            ok: 1,
          },
        ],
        total: 1,
        total_is_exact: true,
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, "show dbs");
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(runCommandBodies.length, 1);
    assert.deepEqual(runCommandBodies[0], {
      connectionId: "mongo-1",
      database: "admin",
      commandJson: '{"listDatabases":1}',
      executionId: runCommandBodies[0].executionId,
    });
    assert.equal(typeof runCommandBodies[0].executionId, "string");
    assert.deepEqual(tab?.result?.columns, ["name", "sizeOnDisk", "empty"]);
    assert.deepEqual(tab?.result?.rows, [
      ["admin", 40960, false],
      ["app", 8192, true],
    ]);
    assert.equal(tab?.result?.affected_rows, 2);
    assert.equal(tab?.mongoEditTarget, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo dropIndex execution uses the dedicated drop-indexes endpoint", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let dropIndexesBody: any;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/mongo/drop-indexes") {
      dropIndexesBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ dropped_names: ["users_email_unique"], affected_rows: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, 'db.users.dropIndex("users_email_unique")');
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(dropIndexesBody, {
      connectionId: "mongo-1",
      database: "accounting",
      collection: "users",
      indexesJson: '"users_email_unique"',
      single: true,
    });
    assert.deepEqual(tab?.result?.columns, ["name"]);
    assert.deepEqual(tab?.result?.rows, [["users_email_unique"]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo dropIndexes execution exposes partial failures and refreshes loaded index metadata", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let dropIndexesBody: any;
  let indexRefreshRequested = false;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });
  connectionStore.treeNodes.push({
    id: "mongo-1",
    label: "Mongo",
    type: "connection",
    connectionId: "mongo-1",
    isExpanded: true,
    children: [
      {
        id: "mongo-1:accounting",
        label: "accounting",
        type: "mongo-db",
        connectionId: "mongo-1",
        database: "accounting",
        isExpanded: true,
        children: [
          {
            id: "mongo-1:accounting:users",
            label: "users",
            type: "mongo-collection",
            connectionId: "mongo-1",
            database: "accounting",
            isExpanded: true,
            children: [
              {
                id: "mongo-1:accounting:users:__indexes",
                label: "tree.indexes",
                type: "group-indexes",
                connectionId: "mongo-1",
                database: "accounting",
                tableName: "users",
                isExpanded: false,
                children: [],
              },
            ],
          },
        ],
      },
    ],
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/mongo/drop-indexes") {
      dropIndexesBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ dropped_names: ["a_1"], affected_rows: 1, failures: [{ name: "b_1", message: "index not found" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.startsWith("/api/schema/indexes?")) {
      indexRefreshRequested = true;
      return Response.json([{ name: "_id_", columns: ["_id"], is_unique: true, is_primary: true }]);
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, "db.users.dropIndexes()");
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(dropIndexesBody, {
      connectionId: "mongo-1",
      database: "accounting",
      collection: "users",
      single: false,
    });
    assert.deepEqual(tab?.result?.columns, ["name", "status", "message"]);
    assert.deepEqual(tab?.result?.rows, [
      ["a_1", "dropped", null],
      ["b_1", "failed", "index not found"],
    ]);
    assert.equal(indexRefreshRequested, true);
    const indexGroup = connectionStore.treeNodes[0]?.children?.[0]?.children?.[0]?.children?.[0];
    assert.equal(indexGroup?.isExpanded, false);
    assert.deepEqual(
      indexGroup?.children?.map((node) => node.label),
      ["_id_ (_id)"],
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo multi-command execution runs writes sequentially and keeps grouped results", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const insertBodies: any[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/mongo/insert-documents") {
      insertBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ affected_rows: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(
      tabId,
      `
        db.users.insertOne({ name: "Ada" });
        db.users.insertOne({ name: "Grace" });
      `,
    );
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(insertBodies.length, 2);
    assert.deepEqual(
      insertBodies.map((body) => ({ database: body.database, collection: body.collection, docsJson: body.docsJson })),
      [
        { database: "accounting", collection: "users", docsJson: '{ "name": "Ada" }' },
        { database: "accounting", collection: "users", docsJson: '{ "name": "Grace" }' },
      ],
    );
    assert.equal(tab?.results?.length, 2);
    assert.equal(tab?.activeResultIndex, 0);
    assert.equal(tab?.result?.affected_rows, 1);
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceStatement),
      ['db.users.insertOne({ name: "Ada" })', 'db.users.insertOne({ name: "Grace" })'],
    );
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceLabel),
      ["accounting.users", "accounting.users"],
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("redis multi-command execution records source statements for each result", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const commandBodies: any[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("redis-1"),
    db_type: "redis",
    port: 6379,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/redis/execute-command") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      commandBodies.push(body);
      if (body.command === "BAD") return new Response("bad command", { status: 500 });
      return new Response(JSON.stringify({ command: body.command, safety: "allowed", value: body.command === "GET user:1" ? "Ada" : "OK" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("redis-1", "0", "Redis", "query", "");
    await store.executeTabSql(tabId, "GET user:1\nBAD\nPING");
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(
      commandBodies.map((body) => body.command),
      ["GET user:1", "BAD", "PING"],
    );
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceStatement),
      ["GET user:1", "BAD", "PING"],
    );
    assert.deepEqual(tab?.results?.[1]?.columns, ["Error"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("redis execution skips comment lines and keeps results aligned with their source ranges", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const sentCommands: string[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("redis-1"),
    db_type: "redis",
    port: 6379,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/redis/execute-command") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      sentCommands.push(body.command);
      return new Response(JSON.stringify({ command: body.command, safety: "allowed", value: "OK" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "# warm the cache\nGET user:1\n-- then check\n  PING  ";
    const tabId = store.createTab("redis-1", "0", "Redis", "query", sql);
    await store.executeTabSql(tabId, sql, { sourceOffset: 0 });
    const tab = store.tabs.find((item) => item.id === tabId);

    // A note is never sent to the server as a command.
    assert.deepEqual(sentCommands, ["GET user:1", "PING"]);
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceStatement),
      ["GET user:1", "PING"],
    );
    // Each result points at its own line, not the line of the comment above it.
    assert.deepEqual(
      tab?.results?.map((result) => [result.sourceFrom, result.sourceTo]),
      [
        [sql.indexOf("GET"), sql.indexOf("GET") + "GET user:1".length],
        [sql.indexOf("PING"), sql.indexOf("PING") + "PING".length],
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo multi-command execution records source statements for error results", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let insertCount = 0;

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/mongo/insert-documents") {
      insertCount += 1;
      if (insertCount === 2) return new Response("duplicate key", { status: 500 });
      return new Response(JSON.stringify({ affected_rows: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, 'db.users.insertOne({ name: "Ada" });\ndb.users.insertOne({ name: "Ada" });');
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(
      tab?.results?.map((result) => result.sourceStatement),
      ['db.users.insertOne({ name: "Ada" })', 'db.users.insertOne({ name: "Ada" })'],
    );
    assert.deepEqual(tab?.results?.[1]?.columns, ["Error"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo multi-command execution reconnects before running commands", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });
  connectionStore.connectedIds.delete("mongo-1");

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/connection/connect") {
      requests.push(url);
      return new Response(JSON.stringify("connected"), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/mongo/insert-documents") {
      requests.push(url);
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.database, "accounting");
      return new Response(JSON.stringify({ affected_rows: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, 'db.users.insertOne({ name: "Ada" })');

    assert.deepEqual(requests, ["/api/connection/connect", "/api/mongo/insert-documents"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo multi-command execution applies use database before later commands", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const insertBodies: any[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/mongo/insert-documents") {
      insertBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ affected_rows: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(
      tabId,
      `
        use archive
        db.users.insertOne({ name: "Ada" })
      `,
    );
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.equal(insertBodies.length, 1);
    assert.equal(insertBodies[0]?.database, "archive");
    assert.equal(tab?.database, "archive");
    assert.equal(tab?.results?.length, 2);
    assert.deepEqual(tab?.results?.[0]?.rows, [["switched to db archive"]]);
    assert.equal(tab?.results?.[0]?.sourceLabel, undefined);
    assert.equal(tab?.results?.[1]?.sourceLabel, "archive.users");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("mongo use-only execution updates the tab without reconnecting", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("mongo-1"),
    db_type: "mongodb",
    port: 27017,
  });
  connectionStore.connectedIds.delete("mongo-1");

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    requests.push(String(input));
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const tabId = store.createTab("mongo-1", "accounting", "Query", "query", "");
    await store.executeTabSql(tabId, "use archive");
    const tab = store.tabs.find((item) => item.id === tabId);

    assert.deepEqual(requests, []);
    assert.equal(tab?.database, "archive");
    assert.deepEqual(tab?.result?.rows, [["switched to db archive"]]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("table data export fetches every filtered page", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const buildRequests: unknown[] = [];
  const executedSqls: string[] = [];

  connectionStore.addEphemeralConnection({ ...conn("conn-1"), db_type: "saphana" });
  const tabId = store.createTab("conn-1", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.whereInput = "status = 'active'";
  tab.orderByInput = '"id" DESC';
  tab.result = {
    columns: ["id", "status"],
    rows: [[1, "active"]],
    affected_rows: 0,
    execution_time_ms: 1,
    truncated: false,
    has_more: true,
  };
  tab.tableMeta = {
    schema: "public",
    tableName: "users",
    columns: [
      {
        name: "id",
        data_type: "integer",
        is_nullable: false,
        column_default: null,
        is_primary_key: true,
        extra: null,
      },
      {
        name: "status",
        data_type: "varchar",
        is_nullable: true,
        column_default: null,
        is_primary_key: false,
        extra: null,
      },
    ],
    primaryKeys: ["id"],
  };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/build-table-select-sql") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      buildRequests.push(body.options);
      const { limit, offset } = body.options;
      return new Response(JSON.stringify(`SELECT * FROM "public"."users" WHERE (status = 'active') ORDER BY "id" DESC LIMIT ${limit} OFFSET ${offset ?? 0};`), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/execute-multi") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedSqls.push(body.sql);
      const rows = String(body.sql).includes("OFFSET 0")
        ? Array.from({ length: 10_000 }, (_, index) => [index + 1, "active"])
        : [
            [10_001, "active"],
            [10_002, "active"],
          ];
      return new Response(JSON.stringify([{ columns: ["id", "status"], rows, affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const exported = await store.fetchTabResultForExport(tabId);

    assert.deepEqual(
      buildRequests.map((request) => ({
        databaseType: (request as any).databaseType,
        schema: (request as any).schema,
        tableName: (request as any).tableName,
        whereInput: (request as any).whereInput,
        orderBy: (request as any).orderBy,
        limit: (request as any).limit,
        offset: (request as any).offset,
      })),
      [
        {
          databaseType: "saphana",
          schema: "public",
          tableName: "users",
          whereInput: "status = 'active'",
          orderBy: '"id" DESC',
          limit: 10_000,
          offset: 0,
        },
        {
          databaseType: "saphana",
          schema: "public",
          tableName: "users",
          whereInput: "status = 'active'",
          orderBy: '"id" DESC',
          limit: 10_000,
          offset: 10_000,
        },
      ],
    );
    assert.deepEqual(executedSqls, ['SELECT * FROM "public"."users" WHERE (status = \'active\') ORDER BY "id" DESC LIMIT 10000 OFFSET 0;', 'SELECT * FROM "public"."users" WHERE (status = \'active\') ORDER BY "id" DESC LIMIT 10000 OFFSET 10000;']);
    assert.equal(exported?.rows.length, 10_002);
    assert.deepEqual(exported?.rows.at(-1), [10_002, "active"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("agent-session query export raises maxRows to the configured export limit", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({ exportRowLimit: 50_000, exportRowLimitEnabled: true });
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const executeBodies: any[] = [];

  connectionStore.addEphemeralConnection({
    ...conn("jdbc-1"),
    db_type: "jdbc",
    connection_string: "jdbc:sqlserver://127.0.0.1:1433;databaseName=db",
    jdbc_driver_class: "com.microsoft.sqlserver.jdbc.SQLServerDriver",
  });
  const tabId = store.createTab("jdbc-1", "db", "Query", "query", "dbo");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = "SELECT * FROM big_table";
  tab.result = {
    columns: ["id"],
    rows: [[1]],
    affected_rows: 0,
    execution_time_ms: 1,
    truncated: false,
    has_more: true,
  };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "SELECT * FROM big_table", pageLimit: 10_000, pageOffset: 0, useAgentResultSession: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/execute-multi") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executeBodies.push(body);
      const page = executeBodies.length;
      return new Response(
        JSON.stringify([
          {
            columns: ["id"],
            rows: Array.from({ length: 10_000 }, (_, index) => [(page - 1) * 10_000 + index + 1]),
            affected_rows: 0,
            execution_time_ms: 1,
            session_id: "session-1",
            has_more: page < 2,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/close-session") {
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/close-client-session") {
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const exported = await store.fetchTabResultForExport(tabId);

    // Every agent-session execute call must carry the configured export limit
    // as maxRows so the agent's cumulative cap doesn't truncate at 10000.
    assert.ok(executeBodies.length >= 2);
    for (const body of executeBodies) {
      assert.equal(body.maxRows, 50_000);
    }
    assert.equal(exported?.rows.length, 20_000);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("query export stops at the configured row limit when enabled", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({ exportRowLimit: 15_000, exportRowLimitEnabled: true });
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const planLimits: number[] = [];
  const executeMaxRows: number[] = [];

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "analytics", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = "SELECT * FROM events";
  tab.result = {
    columns: ["id"],
    rows: [[1]],
    affected_rows: 0,
    execution_time_ms: 1,
    truncated: false,
    has_more: true,
  };

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const pagination = body.options.pagination;
      planLimits.push(pagination.limit);
      return new Response(
        JSON.stringify({
          sqlToExecute: `SELECT * FROM events LIMIT ${pagination.limit} OFFSET ${pagination.offset}`,
          pageLimit: pagination.limit,
          pageOffset: pagination.offset,
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executeMaxRows.push(body.maxRows);
      const start = executeMaxRows.length === 1 ? 1 : 10_001;
      return new Response(
        JSON.stringify([
          {
            columns: ["id"],
            rows: Array.from({ length: body.maxRows }, (_, index) => [start + index]),
            affected_rows: 0,
            execution_time_ms: 1,
            has_more: true,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/close-client-session") {
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const exported = await store.fetchTabResultForExport(tabId);

    assert.deepEqual(planLimits, [10_000, 5_000]);
    assert.deepEqual(executeMaxRows, [10_000, 5_000]);
    assert.equal(exported?.rows.length, 15_000);
    assert.deepEqual(exported?.rows.at(-1), [15_000]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("buildQueryResultExportRequest uses sorted SQL and independent row-limit settings", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    exportBatchSize: 2500,
    exportRowLimit: 200000,
    exportRowLimitEnabled: false,
    queryExportKeysetOptimizationEnabled: false,
  });
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "analytics", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.sql = "SELECT * FROM events";
  tab.lastExecutedSql = "SELECT * FROM events";
  tab.resultBaseSql = "SELECT * FROM events";
  tab.resultSortedSql = "SELECT * FROM (SELECT * FROM events) t ORDER BY created_at DESC";
  tab.resultTotalRowCount = 123456;
  tab.result = {
    columns: ["id", "created_at"],
    rows: [[1, "2026-06-24"]],
    affected_rows: 0,
    execution_time_ms: 1,
  };

  globalThis.fetch = withConnectionHealthMock(async () => new Response("unexpected request", { status: 500 }));

  try {
    const request = await store.buildQueryResultExportRequest(tabId, {
      exportId: "export-1",
      filePath: "C:\\tmp\\events.csv",
      format: "csv",
    });

    assert.equal(request?.exportId, "export-1");
    assert.equal(request?.connectionId, "conn-1");
    assert.equal(request?.database, "analytics");
    assert.equal(request?.schema, "public");
    assert.equal(request?.sql, "SELECT * FROM (SELECT * FROM events) t ORDER BY created_at DESC");
    assert.equal(request?.queryBaseSql, "SELECT * FROM events");
    assert.equal(request?.databaseType, "postgres");
    assert.equal(request?.useAgentCursor, false);
    assert.equal(request?.filePath, "C:\\tmp\\events.csv");
    assert.equal(request?.format, "csv");
    assert.equal(request?.includeSqlSheet, false);
    assert.equal(request?.pageSize, 2500);
    assert.equal(request?.rowLimit, null);
    assert.equal(request?.totalRows, 123456);
    assert.equal(request?.keysetOptimizationEnabled, false);
    assert.equal(request?.clientSessionId, `${tabId}:export:export-1`);
    assert.match(request?.executionId ?? "", /^[0-9a-f-]{36}$/i);

    const concurrentRequest = await store.buildQueryResultExportRequest(tabId, {
      exportId: "export-2",
      filePath: "C:\\tmp\\events-2.csv",
      format: "csv",
    });
    assert.equal(concurrentRequest?.clientSessionId, `${tabId}:export:export-2`);
    assert.notEqual(concurrentRequest?.clientSessionId, request?.clientSessionId);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("same-tab direct web exports poll and cancel isolated jobs, with manual generation-scoped downloads", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const startedRequests: Array<Record<string, any>> = [];
  const cancelRequests: Array<Record<string, any>> = [];
  const generations = ["4b50be42-26c8-4d5c-ab1e-e59edec66caa", "e7030659-a9e1-448c-9325-1a75a9b8c997"];
  const pollCounts = new Map<string, number>();
  const completeStatus = new Map<string, (status: "Done" | "Cancelled") => void>();
  const downloads: string[] = [];
  const statusPrefix = "/api/export/query-result/status/";

  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const tracker = useExportTracker();
  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "analytics", "Query", "query", "public");

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const path = String(input);
    if (path === "/api/export/query-result") {
      const request = JSON.parse(String(init?.body ?? "{}"));
      const generation = generations[startedRequests.length];
      startedRequests.push(request);
      return Response.json({ exportId: request.request.exportId, generation });
    }
    if (path === "/api/export/query-result/cancel") {
      cancelRequests.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ cancelled: true });
    }
    if (path.startsWith(statusPrefix)) {
      const url = new URL(path, "http://dbx.test");
      const exportId = decodeURIComponent(url.pathname.slice(statusPrefix.length));
      const index = startedRequests.findIndex((entry) => entry.request.exportId === exportId);
      const generation = generations[index];
      assert.ok(generation);
      assert.equal(url.searchParams.get("generation"), generation);
      assert.equal(init?.cache, "no-store");
      const attempt = (pollCounts.get(exportId) ?? 0) + 1;
      pollCounts.set(exportId, attempt);
      if (index === 1 && attempt === 1) return new Response("temporary gateway timeout", { status: 504 });
      const progress = { exportId, generation, tableName: "", rowsExported: 1, totalRows: 1 };
      if (attempt === (index === 1 ? 2 : 1)) return Response.json({ ...progress, status: "Running" });
      return new Promise<Response>((resolve) => {
        completeStatus.set(exportId, (status) => resolve(Response.json({ ...progress, status })));
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.exportQuerySqlDirect(tabId, "SELECT 1", "csv", "/tmp/first.csv");
    await store.exportQuerySqlDirect(tabId, "SELECT 2", "csv", "/tmp/second.csv");
    await waitFor(() => startedRequests.length === 2);

    const first = startedRequests[0].request;
    const second = startedRequests[1].request;
    assert.equal(first.clientSessionId, `${tabId}:export:${first.exportId}`);
    assert.equal(second.clientSessionId, `${tabId}:export:${second.exportId}`);
    assert.notEqual(first.clientSessionId, second.clientSessionId);
    assert.notEqual(first.executionId, second.executionId);
    await waitFor(() => completeStatus.has(first.exportId) && completeStatus.has(second.exportId), 5000);
    assert.equal(startedRequests.length, 2);
    assert.equal(pollCounts.get(second.exportId), 3);

    const task = (exportId: string) => tracker.tasks.value.find((item) => item.exportId === exportId);
    assert.equal(task(first.exportId)?.rowsExported, 1);
    assert.equal(task(second.exportId)?.rowsExported, 1);
    await tracker.cancelTask(first.exportId);
    assert.deepEqual(cancelRequests, [{ exportId: first.exportId, generation: generations[0] }]);

    completeStatus.get(first.exportId)?.("Cancelled");
    await waitFor(() => task(first.exportId)?.status === "Cancelled");
    assert.equal(task(first.exportId)?.webQueryResultDownloadGeneration, undefined);
    assert.equal(task(second.exportId)?.status, "Running");

    const anchor = { href: "", click: () => downloads.push(anchor.href) };
    Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => anchor } });
    completeStatus.get(second.exportId)?.("Done");
    await waitFor(() => task(second.exportId)?.status === "Done");
    assert.deepEqual(downloads, []);
    const generation = task(second.exportId)?.webQueryResultDownloadGeneration;
    assert.ok(generation);
    assert.equal(generation, generations[1]);
    assert.equal(queryResultExportFileUrl(second.exportId, generation), `/api/export/query-result/download/${second.exportId}?generation=${generation}`);
    assert.deepEqual(cancelRequests, [{ exportId: first.exportId, generation: generations[0] }]);
  } finally {
    completeStatus.forEach((complete) => complete("Cancelled"));
    startedRequests.forEach(({ request }) => tracker.removeTask(request.exportId));
    globalThis.fetch = originalFetch;
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else Reflect.deleteProperty(globalThis, "document");
    restoreStorage();
  }
});

test("buildQueryResultExportRequest uses exportRowLimit when enabled", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({ exportBatchSize: 2500, exportRowLimit: 200000, exportRowLimitEnabled: true });
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "analytics", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = "SELECT * FROM events";
  tab.result = {
    columns: ["id"],
    rows: [[1]],
    affected_rows: 0,
    execution_time_ms: 1,
  };

  globalThis.fetch = withConnectionHealthMock(async () => new Response("unexpected request", { status: 500 }));

  try {
    const request = await store.buildQueryResultExportRequest(tabId, {
      exportId: "export-2",
      filePath: "C:\\tmp\\events.xlsx",
      format: "xlsx",
      includeSqlSheet: true,
    });

    assert.equal(request?.pageSize, 2500);
    assert.equal(request?.rowLimit, 200000);
    assert.equal(request?.includeSqlSheet, true);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test.each([true, false])("buildQueryResultExportRequest includes PostgreSQL temporary-table setup (truncated: %s)", async (truncated) => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "analytics", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  const batchSql = ["CREATE TEMPORARY TABLE t1 AS SELECT id FROM events", "CREATE INDEX t1_id ON t1(id)", "SELECT * FROM t1", "DROP TABLE t1"].join(";\n");
  tab.lastExecutedSql = batchSql;
  tab.resultBaseSql = batchSql;
  tab.result = {
    columns: ["id"],
    rows: [[1]],
    affected_rows: 0,
    execution_time_ms: 1,
    statement_index: 2,
    sourceStatement: "SELECT * FROM t1",
    truncated,
    has_more: false,
  };

  globalThis.fetch = withConnectionHealthMock(async () => new Response("unexpected request", { status: 500 }));

  try {
    const request = await store.buildQueryResultExportRequest(tabId, {
      exportId: "export-temp",
      filePath: "C:\\tmp\\temp.csv",
      format: "csv",
    });

    assert.equal(request?.sql, "SELECT * FROM t1");
    assert.deepEqual(request?.setupSql, ["CREATE TEMPORARY TABLE t1 AS SELECT id FROM events", "CREATE INDEX t1_id ON t1(id)"]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("buildQueryResultExportRequest includes MySQL batch setup so user variables reach the export session (#13111)", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection({ ...conn("conn-mysql"), db_type: "mysql", port: 3306 });
  const tabId = store.createTab("conn-mysql", "lishi", "Query");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  const batchSql = ["SET @ID = '123'", "SELECT * FROM NewTable nt WHERE ID = @ID"].join(";\n");
  tab.lastExecutedSql = batchSql;
  tab.resultBaseSql = batchSql;
  tab.result = {
    columns: ["ID"],
    rows: [["123"]],
    affected_rows: 0,
    execution_time_ms: 1,
    statement_index: 1,
    sourceStatement: "SELECT * FROM NewTable nt WHERE ID = @ID",
    truncated: true,
    has_more: false,
  };

  globalThis.fetch = withConnectionHealthMock(async () => new Response("unexpected request", { status: 500 }));

  try {
    const request = await store.buildQueryResultExportRequest(tabId, {
      exportId: "export-mysql-vars",
      filePath: "C:\\tmp\\new-table.xlsx",
      format: "xlsx",
    });

    assert.equal(request?.sql, "SELECT * FROM NewTable nt WHERE ID = @ID");
    assert.deepEqual(request?.setupSql, ["SET @ID = '123'"]);

    // A SQL page can be incomplete even when the driver did not truncate the response.
    const start = "SET @date_start = '2026-11-01 00:00:00'";
    const end = "set @date_end = '2026-12-01 00:00:00'";
    const sql = "SELECT id FROM events WHERE occurred_at >= @date_start AND occurred_at < @date_end";
    tab.resultBaseSql = `/* Report */\n${start};\n${end};\n${sql};`;
    tab.sql = "SET @date_start = '2027-01-01';";
    tab.result = { ...tab.result, sourceStatement: sql, statement_index: 2, truncated: false };
    tab.resultSortedSql = `${sql} ORDER BY id DESC`;
    const sorted = await store.buildQueryResultExportRequest(tabId, { exportId: "paged", filePath: "paged.xlsx", format: "xlsx" });
    assert.equal(sorted?.sql, tab.resultSortedSql);
    assert.deepEqual(sorted?.setupSql, [start, end]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("buildQueryResultExportRequest caps progress total when export row limit is enabled", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({ exportBatchSize: 2500, exportRowLimit: 100000, exportRowLimitEnabled: true });
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "analytics", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.lastExecutedSql = "SELECT * FROM events";
  tab.resultTotalRowCount = 120000;
  tab.result = {
    columns: ["id"],
    rows: [[1]],
    affected_rows: 0,
    execution_time_ms: 1,
  };

  globalThis.fetch = withConnectionHealthMock(async () => new Response("unexpected request", { status: 500 }));

  try {
    const request = await store.buildQueryResultExportRequest(tabId, {
      exportId: "export-3",
      filePath: "C:\\tmp\\events.csv",
      format: "csv",
    });

    assert.equal(request?.rowLimit, 100000);
    assert.equal(request?.totalRows, 100000);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("query execution finishes without waiting for metadata analysis", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  let resolveMetadata: ((value: Response) => void) | undefined;
  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "select id from users", useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Promise<Response>((resolve) => {
        resolveMetadata = resolve;
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select id from users");

    assert.equal(tab.isExecuting, false);
    assert.equal(tab.executionId, undefined);
    assert.deepEqual(tab.result?.columns, ["id"]);

    resolveMetadata?.(
      new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("query execution is scoped to the tab client session", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query");
  let executeBody: any;

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "select 1", useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select 1");

    assert.equal(executeBody.clientSessionId, tabId);
    assert.equal(executeBody.timeoutSecs, 60);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("Spark query execution applies the selected database as schema context", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(sparkConn("spark-1"));
  const tabId = store.createTab("spark-1", "ai_test", "Query");
  let executeBody: any;

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "select * from user_orders_v2", useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["order_id"], rows: [["ORD001"]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select * from user_orders_v2");

    assert.equal(executeBody.database, "ai_test");
    assert.equal(executeBody.schema, "ai_test");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("$label query execution sends the selected schema context", async () => {
  for (const { connection, connectionId } of [
    { label: "PostgreSQL", connection: conn("postgres-1"), connectionId: "postgres-1" },
    { label: "GaussDB", connection: clearableQuerySchemaConn("gaussdb-1", "gaussdb"), connectionId: "gaussdb-1" },
    { label: "Kingbase", connection: kingbaseConn("kingbase-1"), connectionId: "kingbase-1" },
  ]) {
    const restoreStorage = installMemoryStorage();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const store = useQueryStore();
    const originalFetch = globalThis.fetch;

    connectionStore.addEphemeralConnection(connection);
    const tabId = store.createTab(connectionId, "qinzhou", "Query", "query", "sdy_smartsite");
    let executeBody: any;

    globalThis.fetch = withConnectionHealthMock(async (input, init) => {
      const url = String(input);
      if (url === "/api/query/prepare-pagination-plan") {
        return new Response(JSON.stringify({ sqlToExecute: "select * from busi_sea_trip_records", useAgentResultSession: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/query/execute-multi") {
        executeBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/query/analyze-editability") {
        return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected request", { status: 500 });
    });

    try {
      await store.executeTabSql(tabId, "select * from busi_sea_trip_records");

      assert.equal(executeBody.database, "qinzhou");
      assert.equal(executeBody.schema, "sdy_smartsite");
    } finally {
      globalThis.fetch = originalFetch;
      restoreStorage();
    }
  }
});

test("Kingbase history restore inherits schema when the history entry keeps its database", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(kingbaseConn("kingbase-1"));
  const currentTabId = store.createTab("kingbase-1", "qinzhou", "Current", "query", "sdy_smartsite");
  const currentTab = store.tabs.find((tab) => tab.id === currentTabId);
  assert.ok(currentTab);
  const entry: HistoryEntry = {
    id: "history-1",
    connection_id: "kingbase-1",
    connection_name: "Kingbase",
    database: "qinzhou",
    sql: "select * from busi_sea_trip_records",
    executed_at: "2026-07-29T08:00:00Z",
    execution_time_ms: 12,
    success: true,
  };
  const target = resolveHistorySqlRestoreTarget({
    entry,
    activeTab: currentTab,
    firstConnectionId: connectionStore.connections[0]?.id,
    getConfig: (connectionId) => connectionStore.getConfig(connectionId),
  });
  assert.ok(target);
  assert.deepEqual(target, { connectionId: "kingbase-1", database: "qinzhou", schema: "sdy_smartsite" });
  const restoredTabId = store.createTab(target.connectionId, target.database, "SQL", "query", target.schema);
  store.updateSql(restoredTabId, entry.sql);
  let executeBody: any;

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: entry.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(restoredTabId, entry.sql);

    assert.equal(executeBody.database, "qinzhou");
    assert.equal(executeBody.schema, "sdy_smartsite");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("SQLite history restore repairs a stale file path without changing attached aliases", () => {
  const sqlite = {
    ...conn("sqlite-1"),
    db_type: "sqlite" as const,
    host: "/tmp/real.sqlite",
    port: 0,
    database: "/tmp/legacy.sqlite",
  };
  const getConfig = (connectionId: string) => (connectionId === sqlite.id ? sqlite : undefined);
  const staleEntry: HistoryEntry = {
    id: "history-sqlite-stale",
    connection_id: sqlite.id,
    connection_name: sqlite.name,
    database: "/tmp/stale.sqlite",
    sql: "select count(*) from agent_probe",
    executed_at: "2026-07-29T08:00:00Z",
    execution_time_ms: 1,
    success: true,
  };
  const attachedEntry = { ...staleEntry, id: "history-sqlite-attached", database: "analytics" };

  assert.equal(resolveHistorySqlRestoreTarget({ entry: staleEntry, getConfig })?.database, "main");
  assert.equal(resolveHistorySqlRestoreTarget({ entry: attachedEntry, getConfig })?.database, "analytics");
});

test("data tab execution uses a tab-scoped client session", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "users", "data", "public");
  let executeBody: any;

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select * from users");

    assert.equal(executeBody.clientSessionId, tabId);
    assert.equal(executeBody.timeoutSecs, 60);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("table-data pagination is not clamped by the query result row cap", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeBody: any;

  settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000 });
  connectionStore.addEphemeralConnection(conn("table-data-deep-page"));
  const tabId = store.createTab("table-data-deep-page", "db", "users", "data", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) !== "/api/query/execute-multi") return new Response("unexpected request", { status: 500 });
    executeBody = JSON.parse(String(init?.body ?? "{}"));
    return Response.json([
      {
        columns: ["id"],
        rows: Array.from({ length: 100 }, (_, index) => [199_901 + index]),
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ]);
  });

  try {
    await store.executeTabSql(tabId, 'SELECT * FROM "users" LIMIT 100 OFFSET 199900', {
      pagination: { limit: 100, offset: 199_900 },
    });

    assert.match(executeBody.sql, /OFFSET 199900/);
    assert.equal(executeBody.maxRows, 100);
    assert.equal(executeBody.fetchSize, 100);
    assert.equal(tab.resultPageLimit, 100);
    assert.equal(tab.resultPageOffset, 199_900);
    assert.equal(tab.result?.truncated, undefined);
    assert.equal(tab.resultTotalRowCount, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("closing a data tab releases its tab-scoped client session", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "users", "data", "public");
  let executeBody: any;
  const closedSessions: any[] = [];

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute-multi") {
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/close-client-session") {
      closedSessions.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify(true), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select * from users");
    assert.equal(executeBody.clientSessionId, tabId);

    store.closeTab(tabId, { force: true });

    // closeClientConnectionSession is fire-and-forget; wait for the request to land.
    await waitFor(() => closedSessions.some((body) => body.clientSessionId === tabId));
    assert.ok(
      closedSessions.some((body) => body.clientSessionId === tabId && body.connectionId === "conn-1"),
      `expected close-client-session for tab session, got ${JSON.stringify(closedSessions)}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("closing a MySQL dashboard releases its tab-scoped client session", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection({ ...conn("mysql-1"), db_type: "mysql", port: 3306, database: "app" });
  const tabId = store.openMysqlDashboard("mysql-1");
  const closedSessions: any[] = [];

  globalThis.fetch = async (input, init) => {
    if (String(input) === "/api/query/close-client-session") {
      closedSessions.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify(true), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  };

  try {
    store.closeTab(tabId, { force: true });

    await waitFor(() => closedSessions.some((body) => body.clientSessionId === tabId));
    assert.ok(
      closedSessions.some((body) => body.connectionId === "mysql-1" && body.database === "" && body.clientSessionId === tabId),
      `expected close-client-session for MySQL dashboard, got ${JSON.stringify(closedSessions)}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

for (const dbType of ["oracle", "dameng", "gaussdb", "oceanbase-oracle"] as const) {
  test(`clearing a ${dbType} query schema releases its tab-scoped client session`, async () => {
    const restoreStorage = installMemoryStorage();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const store = useQueryStore();
    const originalFetch = globalThis.fetch;
    const connectionId = `${dbType}-1`;

    connectionStore.addEphemeralConnection(clearableQuerySchemaConn(connectionId, dbType));
    const tabId = store.createTab(connectionId, "SERVICE", "Query", "query", "REPORTING");
    const closedSessions: any[] = [];

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === "/api/query/close-client-session") {
        closedSessions.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify(true), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected request", { status: 500 });
    };

    try {
      store.updateSchema(tabId, undefined);

      await waitFor(() => closedSessions.some((body) => body.clientSessionId === tabId));
      assert.equal(store.tabs.find((tab) => tab.id === tabId)?.schema, undefined);
      assert.ok(
        closedSessions.some((body) => body.connectionId === connectionId && body.database === "SERVICE" && body.clientSessionId === tabId),
        `expected close-client-session for cleared query schema, got ${JSON.stringify(closedSessions)}`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      restoreStorage();
    }
  });
}

test("query execution waits for a cleared schema client session to close", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(oracleConn("oracle-1"));
  const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "REPORTING");
  store.setAutoCommit(tabId, true);
  let resolveClientSessionClose: ((response: Response) => void) | undefined;
  let executeRequests = 0;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "/api/query/close-client-session") {
      if (!resolveClientSessionClose) {
        return new Promise<Response>((resolve) => {
          resolveClientSessionClose = resolve;
        });
      }
      return new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(
        JSON.stringify({
          sqlToExecute: "select 1",
          pageLimit: 100,
          pageOffset: 0,
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      executeRequests += 1;
      return new Response(JSON.stringify([{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  };

  try {
    store.updateSchema(tabId, undefined);
    const execution = store.executeTabSql(tabId, "select 1", { skipEnsureConnected: true });

    await waitFor(() => !!resolveClientSessionClose);
    await Promise.resolve();
    assert.equal(executeRequests, 0);

    resolveClientSessionClose!(new Response(JSON.stringify(true), { status: 200, headers: { "Content-Type": "application/json" } }));
    await execution;
    assert.equal(executeRequests, 1);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("failed schema session reset blocks query and Oracle explain execution", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeRequests = 0;
  let explainRequests = 0;

  connectionStore.addEphemeralConnection(oracleConn("oracle-1"));
  const queryTabId = store.createTab("oracle-1", "ORCL", "Query", "query", "REPORTING");
  store.setAutoCommit(queryTabId, true);
  const explainTabId = store.createTab("oracle-1", "ORCL", "Explain", "query", "REPORTING");
  store.setAutoCommit(explainTabId, true);

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "/api/query/close-client-session") return new Response("reset failed", { status: 500 });
    if (url === "/api/query/execute-multi") {
      executeRequests += 1;
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/get-explain-info") {
      explainRequests += 1;
      return new Response("unexpected explain request", { status: 500 });
    }
    return new Response("unexpected request", { status: 500 });
  };

  try {
    store.updateSchema(queryTabId, undefined);
    const queryExecution = store.executeTabSql(queryTabId, "select 1", { skipEnsureConnected: true });
    await queryExecution;
    const queryTab = store.tabs.find((tab) => tab.id === queryTabId)!;
    assert.equal(executeRequests, 0);
    assert.equal(queryTab.result?.execution_error, true);
    assert.equal(queryTab.result?.error?.detail, "reset failed");
    assert.match(String(queryTab.result?.rows[0]?.[0]), /reset failed/i);

    store.updateSchema(explainTabId, undefined);
    const explainResult = await store.explainTabSql(explainTabId, "select 1", "oracle");
    const explainTab = store.tabs.find((tab) => tab.id === explainTabId)!;
    assert.equal(explainResult.ok, false);
    assert.equal(explainRequests, 0);
    assert.equal(explainTab.isExplaining, false);
    assert.match(explainTab.explainError ?? "", /reset failed/i);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("clearing a non-clearable query schema does not reset its client session", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let closeRequests = 0;

  connectionStore.addEphemeralConnection(conn("pg-1"));
  const tabId = store.createTab("pg-1", "app", "Query", "query", "public");

  globalThis.fetch = async (input) => {
    if (String(input) === "/api/query/close-client-session") closeRequests += 1;
    return new Response(JSON.stringify(true), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    store.updateSchema(tabId, undefined);
    await Promise.resolve();

    assert.equal(store.tabs.find((tab) => tab.id === tabId)?.schema, undefined);
    assert.equal(closeRequests, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("query execution keeps automatically counting total rows in the background", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  settingsStore.updateEditorSettings({ autoCalculateTotalRows: true });

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  let resolveCount: ((value: Response) => void) | undefined;
  let countBody: any;
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(
        JSON.stringify({
          sqlToExecute: "select id from users limit 100",
          pageSql: "select id from users limit 100",
          pageLimit: 100,
          pageOffset: 0,
          countSql: "select count(*) from users",
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["id"],
            rows: Array.from({ length: 100 }, (_, index) => [index + 1]),
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute") {
      countBody = JSON.parse(String(init?.body ?? "{}"));
      return new Promise<Response>((resolve) => {
        resolveCount = resolve;
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select id from users");

    assert.equal(tab.executionId, undefined);
    assert.equal(tab.resultTotalRowCount, undefined);
    assert.equal(tab.resultTotalRowCountLoading, true);
    assert.equal(countBody.sql, "select count(*) from users");
    assert.equal(countBody.schema, "public");
    assert.equal(countBody.clientSessionId, `${tabId}:count`);

    resolveCount?.(
      new Response(
        JSON.stringify({
          columns: ["count"],
          rows: [[250]],
          affected_rows: 0,
          execution_time_ms: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await waitFor(() => tab.resultTotalRowCount === 250);
    assert.equal(tab.resultTotalRowCountLoading, false);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("SQL Server temporary-table counts reuse the query tab session", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  settingsStore.updateEditorSettings({ autoCalculateTotalRows: true });
  connectionStore.addEphemeralConnection(sqlServerConn("sqlserver-1"));
  const tabId = store.createTab("sqlserver-1", "db", "Query", "query", "dbo");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  let countBody: any;
  const closedClientSessions: string[] = [];
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return Response.json({
        sqlToExecute: "SELECT * FROM #orders",
        pageLimit: 100,
        pageOffset: 0,
        countSql: "SELECT COUNT(*) FROM (SELECT * FROM #orders) AS dbx_count",
        useAgentResultSession: false,
      });
    }
    if (url === "/api/query/execute-multi") {
      return Response.json([
        {
          columns: ["id"],
          rows: Array.from({ length: 100 }, (_, index) => [index + 1]),
          affected_rows: 0,
          execution_time_ms: 1,
        },
      ]);
    }
    if (url === "/api/query/execute") {
      countBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({ columns: ["count"], rows: [[250]], affected_rows: 0, execution_time_ms: 1 });
    }
    if (url === "/api/query/close-client-session") {
      closedClientSessions.push(JSON.parse(String(init?.body ?? "{}")).clientSessionId);
      return Response.json(true);
    }
    if (url === "/api/query/analyze-editability") {
      return Response.json({ editable: false, reason: "complex-source" });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "SELECT * FROM #orders");
    await waitFor(() => tab.resultTotalRowCount === 250);

    assert.equal(countBody.clientSessionId, tabId);
    assert.equal(closedClientSessions.includes(tabId), false, "the query tab session must remain open");

    tab.resultCountSql = "SELECT COUNT(*) FROM (SELECT * FROM #orders) AS dbx_count";
    assert.equal(await store.countTabResultRows(tabId), 250);
    assert.equal(countBody.clientSessionId, tabId);
    assert.equal(closedClientSessions.includes(tabId), false, "manual count must also preserve the query tab session");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("SQL Server keeps the requested page size when the final fetch is narrowed", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let executeBody: any;
  let prepareBody: any;
  let countRequests = 0;
  let prepareRequests = 0;
  let executeRequests = 0;
  let failExecution = false;
  let paginationPlan = {
    pageLimit: 1,
    pageOffset: 9999,
  };

  settingsStore.updateEditorSettings({
    autoCalculateTotalRows: true,
    queryResultMaxRowsEnabled: false,
    pageSize: 1000,
  });
  connectionStore.addEphemeralConnection(sqlServerConn("sqlserver-final-page"));
  const tabId = store.createTab("sqlserver-final-page", "db", "Query", "query", "dbo");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      prepareRequests += 1;
      prepareBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        sqlToExecute: "SELECT TOP 10000 1 AS [id]",
        pageSql: "SELECT TOP 1 1 AS [id] OFFSET 9999 ROWS",
        ...paginationPlan,
        exactQueryRowBound: 10_000,
        useAgentResultSession: false,
      });
    }
    if (url === "/api/query/execute-multi") {
      executeRequests += 1;
      executeBody = JSON.parse(String(init?.body ?? "{}"));
      if (failExecution) return new Response("final page failed", { status: 500 });
      return Response.json([
        {
          columns: ["id"],
          rows: [[10_000]],
          affected_rows: 0,
          execution_time_ms: 1,
        },
      ]);
    }
    if (url === "/api/query/execute") {
      countRequests += 1;
      return new Response("unexpected count", { status: 500 });
    }
    if (url === "/api/query/analyze-editability") {
      return Response.json({ editable: false, reason: "complex-source" });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "SELECT TOP 10000 1 AS [id]", {
      pagination: { limit: 1000, offset: 9000 },
    });

    assert.equal(executeBody.maxRows, 1, "the narrowed execution limit must remain effective");
    assert.equal(executeBody.fetchSize, 1, "the narrowed fetch size must remain effective");
    assert.equal(tab.resultPageLimit, 1000, "the requested rows-per-page value must remain visible");
    assert.equal(tab.resultPageOffset, 9999);
    assert.equal(Math.floor(tab.resultPageOffset / tab.resultPageLimit) + 1, 10);

    paginationPlan = { pageLimit: 1000, pageOffset: 9000 };
    await store.executeTabSql(tabId, "SELECT TOP 10000 1 AS [id]", {
      pagination: { limit: 1000, offset: 9000 },
    });
    assert.equal(executeBody.maxRows, 1000);
    assert.equal(executeBody.fetchSize, 1000);
    assert.equal(tab.resultPageLimit, 1000);
    assert.equal(Math.floor(tab.resultPageOffset! / tab.resultPageLimit) + 1, 10);

    paginationPlan = { pageLimit: 500, pageOffset: 0 };
    await store.executeTabSql(tabId, "SELECT TOP 10000 1 AS [id]", {
      pagination: { limit: 500, offset: 0 },
    });
    assert.equal(executeBody.maxRows, 500);
    assert.equal(tab.resultPageLimit, 500, "an explicit page-size change must still update the display state");
    assert.equal(Math.floor(tab.resultPageOffset! / tab.resultPageLimit) + 1, 1);

    paginationPlan = { pageLimit: 1, pageOffset: 9999 };
    failExecution = true;
    await store.executeTabSql(tabId, "SELECT TOP 10000 1 AS [id]", {
      pagination: { limit: 1000, offset: 9000 },
    });
    assert.equal(executeBody.maxRows, 1);
    assert.equal(tab.resultPageLimit, 1000, "a failed narrowed fetch must not collapse the display state");
    assert.equal(tab.resultPageOffset, 9999);

    failExecution = false;
    settingsStore.updateEditorSettings({
      queryResultMaxRowsEnabled: true,
      queryResultMaxRows: 9001,
    });
    paginationPlan = { pageLimit: 1000, pageOffset: 9000 };
    await store.executeTabSql(tabId, "SELECT TOP 10000 1 AS [id]", {
      pagination: { limit: 1000, offset: 9000 },
    });
    assert.deepEqual(prepareBody.options.pagination, { limit: 1000, offset: 9000 }, "discrete server-side SQL pagination must not be narrowed by queryResultMaxRows (#16521)");
    assert.equal(executeBody.maxRows, 1000);
    assert.equal(executeBody.fetchSize, 1000);
    assert.equal(tab.resultPageLimit, 1000);
    assert.equal(tab.resultPageOffset, 9000);
    assert.equal(Math.floor(tab.resultPageOffset / tab.resultPageLimit) + 1, 10);

    paginationPlan = { pageLimit: 1, pageOffset: 9000 };
    await store.executeTabSql(tabId, "SELECT TOP 10000 1 AS [id]", {
      pagination: { limit: 1000, offset: 9000 },
      appendResult: { maxRows: 9001 },
    });
    assert.deepEqual(prepareBody.options.pagination, { limit: 1, offset: 9000 }, "the enabled row cap must still narrow cumulative append fetches");
    assert.equal(executeBody.maxRows, 1);
    assert.equal(executeBody.fetchSize, 1);
    assert.equal(tab.resultPageLimit, 1000, "the max-row cap must not replace the requested display size");
    assert.equal(tab.resultPageOffset, 9000);
    assert.equal(Math.floor(tab.resultPageOffset / tab.resultPageLimit) + 1, 10);

    assert.equal(prepareRequests, 6);
    assert.equal(executeRequests, 6);
    assert.equal(countRequests, 0, "the state fix must not add a COUNT request");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

for (const scenario of [
  { label: "TOP equal to one page", bound: 100, pageLimit: 100, pageOffset: 0, rowCount: 100, expectedTotal: 100 },
  { label: "TOP below one page", bound: 50, pageLimit: 100, pageOffset: 0, rowCount: 50, expectedTotal: 50 },
  { label: "TOP above the first page", bound: 250, pageLimit: 100, pageOffset: 0, rowCount: 100, expectedTotal: 230, countedTotal: 230 },
  { label: "TOP above an intermediate page", bound: 250, pageLimit: 100, pageOffset: 100, rowCount: 100, expectedTotal: 230, countedTotal: 230 },
  { label: "TOP reached on the final page", bound: 250, pageLimit: 100, pageOffset: 200, rowCount: 50, expectedTotal: 250 },
  { label: "TOP above the actual matching rows", bound: 500, pageLimit: 100, pageOffset: 200, rowCount: 37, expectedTotal: 237 },
  { label: "TOP above the enabled result cap", bound: 200_000, pageLimit: 100, pageOffset: 0, rowCount: 100, expectedTotal: 230, countedTotal: 230, queryResultMaxRows: 180 },
  { label: "TOP above the first page with automatic counting disabled", bound: 250, pageLimit: 100, pageOffset: 0, rowCount: 100, expectedTotal: undefined, autoCalculateTotalRows: false },
  { label: "TOP overrides an unrelated exact backend total", bound: 100, pageLimit: 100, pageOffset: 0, rowCount: 100, expectedTotal: 100, affectedRows: 500 },
]) {
  test(`SQL Server ${scenario.label} resolves totals from observed rows or the count policy`, async () => {
    const restoreStorage = installMemoryStorage();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const store = useQueryStore();
    const originalFetch = globalThis.fetch;
    let countRequests = 0;

    settingsStore.updateEditorSettings({
      autoCalculateTotalRows: scenario.autoCalculateTotalRows ?? true,
      queryResultMaxRowsEnabled: true,
      queryResultMaxRows: scenario.queryResultMaxRows ?? 100_000,
    });
    connectionStore.addEphemeralConnection(sqlServerConn("sqlserver-1"));
    const tabId = store.createTab("sqlserver-1", "db", "Query", "query", "dbo");
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);

    globalThis.fetch = withConnectionHealthMock(async (input) => {
      const url = String(input);
      if (url === "/api/query/prepare-pagination-plan") {
        return Response.json({
          sqlToExecute: `SELECT TOP ${scenario.bound} 1 AS [id]`,
          pageSql: `SELECT TOP ${scenario.bound} 1 AS [id]`,
          pageLimit: scenario.pageLimit,
          pageOffset: scenario.pageOffset,
          countSql: "SELECT COUNT(*) FROM (SELECT 1 AS [id]) [dbx_count]",
          exactQueryRowBound: scenario.bound,
          useAgentResultSession: false,
        });
      }
      if (url === "/api/query/execute-multi") {
        return Response.json([
          {
            columns: ["id"],
            rows: Array.from({ length: scenario.rowCount }, (_, index) => [scenario.pageOffset + index + 1]),
            affected_rows: scenario.affectedRows ?? 0,
            execution_time_ms: 1,
          },
        ]);
      }
      if (url === "/api/query/execute") {
        countRequests += 1;
        if (scenario.countedTotal === undefined) return new Response("unexpected count", { status: 500 });
        return Response.json({ columns: ["total"], rows: [[scenario.countedTotal]], affected_rows: 0, execution_time_ms: 1 });
      }
      if (url === "/api/query/analyze-editability") {
        return Response.json({ editable: false, reason: "complex-source" });
      }
      return new Response("unexpected request", { status: 500 });
    });

    try {
      await store.executeTabSql(tabId, `SELECT TOP ${scenario.bound} 1 AS [id]`, {
        pagination: { limit: scenario.pageLimit, offset: scenario.pageOffset },
      });

      await waitFor(() => tab.resultTotalRowCount === scenario.expectedTotal && tab.resultTotalRowCountLoading === false);
      assert.equal(tab.resultTotalRowCount, scenario.expectedTotal);
      assert.equal(tab.resultTotalRowCountLoading, false);
      assert.equal(countRequests, scenario.countedTotal === undefined ? 0 : 1);
    } finally {
      globalThis.fetch = originalFetch;
      restoreStorage();
    }
  });
}

test("inexact backend totals do not become query pagination bounds", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  settingsStore.updateEditorSettings({ autoCalculateTotalRows: false });
  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(
        JSON.stringify({
          sqlToExecute: "select id from users limit 100",
          pageSql: "select id from users limit 100",
          pageLimit: 100,
          pageOffset: 0,
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["id"],
            rows: Array.from({ length: 100 }, (_, index) => [index + 1]),
            affected_rows: 10_000_000,
            execution_time_ms: 1,
            total_is_exact: false,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select id from users");

    assert.equal(tab.result?.total_is_exact, false);
    assert.equal(tab.result?.affected_rows, 10_000_000);
    assert.equal(tab.resultTotalRowCount, undefined);
    assert.equal(tab.resultTotalRowCountLoading, false);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

for (const resultState of [
  { label: "truncated", result: { truncated: true, has_more: false } },
  { label: "ambiguous exhaustion", result: {} },
]) {
  test(`oracle agent ${resultState.label} short page preserves an exact COUNT beyond the result cap`, async () => {
    const restoreStorage = installMemoryStorage();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const store = useQueryStore();
    const originalFetch = globalThis.fetch;
    let countRequests = 0;

    settingsStore.updateEditorSettings({ pageSize: 100_000, autoCalculateTotalRows: true });
    connectionStore.addEphemeralConnection(oracleConn("oracle-1"));
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    store.setAutoCommit(tabId, true);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);

    globalThis.fetch = withConnectionHealthMock(async (input) => {
      const url = String(input);
      if (url === "/api/query/prepare-pagination-plan") {
        return new Response(
          JSON.stringify({
            sqlToExecute: "SELECT ID FROM LARGE_TABLE",
            pageLimit: 100_000,
            pageOffset: 0,
            countSql: "SELECT COUNT(*) FROM LARGE_TABLE",
            useAgentResultSession: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/query/execute-multi") {
        return new Response(
          JSON.stringify([
            {
              columns: ["ID"],
              rows: Array.from({ length: 10_000 }, (_, index) => [index + 1]),
              affected_rows: 0,
              execution_time_ms: 1,
              ...resultState.result,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/query/execute") {
        countRequests += 1;
        return new Response(JSON.stringify({ columns: ["COUNT(*)"], rows: [[175_390]], affected_rows: 0, execution_time_ms: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/query/analyze-editability") {
        return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected request", { status: 500 });
    });

    try {
      await store.executeTabSql(tabId, "SELECT ID FROM LARGE_TABLE");
      await waitFor(() => tab.resultTotalRowCount === 175_390);

      assert.equal(countRequests, 1);
      assert.equal(tab.result?.rows.length, 10_000);
      assert.equal(tab.resultTotalRowCount, 175_390);
    } finally {
      globalThis.fetch = originalFetch;
      restoreStorage();
    }
  });
}

for (const paginationMode of [
  { label: "agent", useAgentResultSession: true, result: { truncated: false, has_more: false } },
  { label: "SQL", useAgentResultSession: false, result: {} },
]) {
  test(`${paginationMode.label} natural short page still infers the exact total`, async () => {
    const restoreStorage = installMemoryStorage();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    const store = useQueryStore();
    const originalFetch = globalThis.fetch;
    let countRequests = 0;

    settingsStore.updateEditorSettings({ autoCalculateTotalRows: true });
    connectionStore.addEphemeralConnection(paginationMode.useAgentResultSession ? oracleConn("conn-1") : conn("conn-1"));
    const tabId = store.createTab("conn-1", "db", "Query", "query", "public");
    // Oracle defaults to manual TX; these cases exercise auto-commit pagination.
    store.setAutoCommit(tabId, true);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab);

    let executeMultiCalls = 0;
    const sessionPageBodies: Array<string | undefined> = [];
    const agentSessionPages = paginationMode.useAgentResultSession
      ? [
          { rows: Array.from({ length: 100 }, (_, index) => [index + 1]), has_more: true, session_id: "sess-1" },
          { rows: Array.from({ length: 100 }, (_, index) => [index + 101]), has_more: true, session_id: "sess-1" },
          { rows: Array.from({ length: 37 }, (_, index) => [index + 201]), has_more: false, session_id: "sess-1" },
        ]
      : [];
    globalThis.fetch = withConnectionHealthMock(async (input, init) => {
      const url = String(input);
      if (url === "/api/query/prepare-pagination-plan") {
        return new Response(
          JSON.stringify({
            sqlToExecute: "select id from users",
            pageLimit: 100,
            pageOffset: 200,
            countSql: "select count(*) from users",
            useAgentResultSession: paginationMode.useAgentResultSession,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/query/execute-multi") {
        const pageIndex = executeMultiCalls;
        let resultSessionId: string | undefined;
        try {
          const rawBody = input instanceof Request ? await input.clone().text() : init?.body;
          resultSessionId = typeof rawBody === "string" ? JSON.parse(rawBody)?.resultSessionId : undefined;
        } catch {
          resultSessionId = undefined;
        }
        sessionPageBodies.push(resultSessionId);
        executeMultiCalls += 1;
        const page = paginationMode.useAgentResultSession ? agentSessionPages[pageIndex] : undefined;
        return new Response(
          JSON.stringify([
            {
              columns: ["id"],
              rows: page ? page.rows : Array.from({ length: 37 }, (_, index) => [index + 201]),
              affected_rows: 0,
              execution_time_ms: 1,
              ...paginationMode.result,
              ...(page ? { has_more: page.has_more, session_id: page.session_id } : {}),
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/query/execute") {
        countRequests += 1;
        return new Response("unexpected count", { status: 500 });
      }
      if (url === "/api/query/analyze-editability") {
        return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected request", { status: 500 });
    });

    try {
      await store.executeTabSql(tabId, "select id from users", { pagination: { limit: 100, offset: 200 } });

      assert.equal(tab.resultTotalRowCount, 237);
      assert.equal(tab.resultTotalRowCountLoading, false);
      assert.equal(countRequests, 0);
      assert.equal(tab.result?.rows.length, 37);
      assert.equal(tab.result?.rows[0]?.[0], 201);
      assert.equal(tab.result?.rows[36]?.[0], 237);
      if (paginationMode.useAgentResultSession) {
        // The offset jump consumed the cursor session page by page (#8993).
        assert.equal(executeMultiCalls, 3);
        assert.equal(sessionPageBodies[0], undefined);
        assert.equal(sessionPageBodies[1], "sess-1");
        assert.equal(sessionPageBodies[2], "sess-1");
      } else {
        assert.equal(executeMultiCalls, 1);
      }
    } finally {
      globalThis.fetch = originalFetch;
      restoreStorage();
    }
  });
}

test("paginated query execution keeps the previous total while refreshing it in the background", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  settingsStore.updateEditorSettings({ autoCalculateTotalRows: true });

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query", "query", "public");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.resultTotalRowCount = 250;

  let resolveCount: ((value: Response) => void) | undefined;
  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(
        JSON.stringify({
          sqlToExecute: "select id from users limit 100 offset 100",
          pageSql: "select id from users limit 100 offset 100",
          pageLimit: 100,
          pageOffset: 100,
          countSql: "select count(*) from users",
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          {
            columns: ["id"],
            rows: Array.from({ length: 100 }, (_, index) => [index + 101]),
            affected_rows: 0,
            execution_time_ms: 1,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute") {
      return new Promise<Response>((resolve) => {
        resolveCount = resolve;
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select id from users", {
      pagination: { limit: 100, offset: 100 },
      preserveResultDuringExecution: true,
      preserveTotalRowCountDuringExecution: true,
    });

    assert.equal(tab.resultTotalRowCount, 250);
    assert.equal(tab.resultTotalRowCountLoading, true);

    resolveCount?.(
      new Response(
        JSON.stringify({
          columns: ["count"],
          rows: [[275]],
          affected_rows: 0,
          execution_time_ms: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await waitFor(() => tab.resultTotalRowCount === 275);
    assert.equal(tab.resultTotalRowCountLoading, false);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("multi statement execution shows the first result set by default", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query");

  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(JSON.stringify({ sqlToExecute: "set @id = 1; select @id", useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 },
          { columns: ["@id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "set @id = 1; select @id");

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.activeResultIndex, 1);
    assert.deepEqual(tab?.result?.columns, ["@id"]);
    assert.deepEqual(tab?.result?.rows, [[1]]);
    assert.equal(isReactive(tab?.result?.rows), false);
    assert.equal(isReactive(tab?.result?.rows[0]), false);
    assert.equal(
      tab?.results?.every((result) => !isReactive(result.rows)),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("multi statement results analyze editability from each active source statement", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const analyzedSql: string[] = [];

  connectionStore.addEphemeralConnection(conn("multi-result-editability"));
  const tabId = store.createTab("multi-result-editability", "db", "Query");

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          { columns: ["id", "name"], rows: [[1, "Ada"]], affected_rows: 0, execution_time_ms: 1 },
          { columns: ["id", "total"], rows: [[10, 42]], affected_rows: 0, execution_time_ms: 1 },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      analyzedSql.push(body.sql);
      return new Response(JSON.stringify(analyzeEditableQueryEditability(body.sql)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.startsWith("/api/schema/columns?")) {
      const table = new URL(url, "http://localhost").searchParams.get("table");
      const columns =
        table === "users"
          ? [
              { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
              { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
            ]
          : [
              { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
              { name: "total", data_type: "numeric", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
            ];
      return new Response(JSON.stringify(columns), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select * from users; select * from orders");

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => tab?.tableMeta?.tableName === "users" && !!tab.queryAnalysis);
    assert.deepEqual(analyzedSql, ["select * from users"]);
    assert.equal(tab?.queryEditabilityReason, undefined);
    assert.equal(tab?.queryAnalysis?.tableName, "users");

    store.setActiveResultIndex(tabId, 1);
    await waitFor(() => tab?.tableMeta?.tableName === "orders" && !!tab.queryAnalysis);
    assert.deepEqual(analyzedSql, ["select * from users", "select * from orders"]);
    assert.equal(tab?.queryEditabilityReason, undefined);
    assert.equal(tab?.queryAnalysis?.tableName, "orders");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("multi statement result switching keeps unsupported statements read-only", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const analyzedSql: string[] = [];

  connectionStore.addEphemeralConnection(conn("multi-result-readonly"));
  const tabId = store.createTab("multi-result-readonly", "db", "Query");

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ sqlToExecute: body.options.sql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(
        JSON.stringify([
          { columns: ["id", "name"], rows: [[1, "Ada"]], affected_rows: 0, execution_time_ms: 1 },
          { columns: ["id", "total"], rows: [[10, 42]], affected_rows: 0, execution_time_ms: 1 },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/analyze-editability") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      analyzedSql.push(body.sql);
      return new Response(JSON.stringify(analyzeEditableQueryEditability(body.sql)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.startsWith("/api/schema/columns?")) {
      return new Response(
        JSON.stringify([
          { name: "id", data_type: "integer", is_nullable: false, column_default: null, is_primary_key: true, extra: null, comment: null },
          { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const sql = "select * from users; select id, count(*) as total from orders group by id";
    await store.executeTabSql(tabId, sql);

    const tab = store.tabs.find((item) => item.id === tabId);
    await waitFor(() => tab?.tableMeta?.tableName === "users" && !!tab.queryAnalysis);
    assert.equal(tab?.queryEditabilityReason, undefined);

    store.setActiveResultIndex(tabId, 1);
    await waitFor(() => tab?.queryEditabilityReason === "aggregation");
    assert.deepEqual(analyzedSql, ["select * from users", "select id, count(*) as total from orders group by id"]);
    assert.equal(tab?.queryAnalysis, undefined);
    assert.equal(tab?.tableMeta, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("query results keep readable table source labels with active database context", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let currentSql = "";

  connectionStore.addEphemeralConnection({ ...conn("conn-1"), database: "aaa" });
  const tabId = store.createTab("conn-1", "db", "Query");
  const defaultDatabaseTabId = store.createTab("conn-1", "", "Default database query");

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      currentSql = body.options.sql;
      return new Response(JSON.stringify({ sqlToExecute: currentSql, useAgentResultSession: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/execute-multi") {
      // Multi-statement pagination plans each statement separately, so the
      // prepare mock's shared currentSql may hold the last planned statement
      // here. Match on the batch this request actually executes instead.
      const requestSql: string = JSON.parse(String(init?.body ?? "{}")).sql ?? currentSql;
      const results =
        requestSql === "select * from users; select * from orders"
          ? [
              { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
              { columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
            ]
          : requestSql === "SELECT *\nFROM apis AS ap\nLIMIT 10;\n\nSELECT *\nFROM menus AS mn\nLIMIT 10;"
            ? [
                { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
                { columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
              ]
            : requestSql === "select * from public.users"
              ? [{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]
              : requestSql === "select u.id from users u join orders o on o.user_id = u.id"
                ? [{ columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]
                : [
                    { columns: [], rows: [], affected_rows: 1, execution_time_ms: 1 },
                    { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
                  ];
      return new Response(JSON.stringify(results), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "select * from users; select * from orders");
    let tab = store.tabs.find((item) => item.id === tabId);
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceLabel),
      ["db.users", "db.orders"],
    );
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceStatement),
      ["select * from users", "select * from orders"],
    );
    assert.equal(resultSqlForGrid(tab!), "select * from users");
    store.setActiveResultIndex(tabId, 1);
    tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(resultSqlForGrid(tab!), "select * from orders");

    await store.executeTabSql(tabId, "select * from users; select * from orders", {
      resultBaseSql: "select * from users; select * from orders",
      preserveResultDuringExecution: true,
      preserveActiveResultIndex: true,
    });
    tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.activeResultIndex, 1);
    assert.equal(resultSqlForGrid(tab!), "select * from orders");

    await store.executeTabSql(defaultDatabaseTabId, "SELECT *\nFROM apis AS ap\nLIMIT 10;\n\nSELECT *\nFROM menus AS mn\nLIMIT 10;");
    tab = store.tabs.find((item) => item.id === defaultDatabaseTabId);
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceLabel),
      ["aaa.apis", "aaa.menus"],
    );

    await store.executeTabSql(tabId, "select * from public.users");
    tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.result?.sourceLabel, "public.users");

    await store.executeTabSql(tabId, "select u.id from users u join orders o on o.user_id = u.id");
    tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.result?.sourceLabel, "db.users");
    assert.equal(tab?.result?.sourceStatement, "select u.id from users u join orders o on o.user_id = u.id");

    await store.executeTabSql(tabId, "update users set active = true; select * from users");
    tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.results?.[0]?.sourceLabel, "db.users");
    assert.equal(tab?.results?.[0]?.sourceStatement, "update users set active = true");
    assert.equal(tab?.results?.[1]?.sourceLabel, "db.users");
    assert.equal(tab?.results?.[1]?.sourceStatement, "select * from users");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("manual selection execution ignores comments outside the selected SQL (#17237)", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let currentSql = "";

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  // The line above the selected statement is a commented-out SQL statement.
  tab.sql = "-- SELECT * FROM commented_out_table\nSELECT * FROM orders;";

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      currentSql = body.options.sql;
      return new Response(JSON.stringify({ sqlToExecute: currentSql, useAgentResultSession: false }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const selectedSql = "SELECT * FROM orders";
    // Cursor/target execution still takes the comment above the statement in the draft.
    await store.executeTabSql(tabId, selectedSql, { sourceOffset: tab.sql.indexOf(selectedSql) });
    assert.equal(currentSql, selectedSql);
    assert.equal(tab.result?.sourceLabel, "SELECT * FROM commented_out_table");

    // An explicit editor selection must not inherit that line: the result is named from the selected SQL.
    await store.executeTabSql(tabId, selectedSql, { sourceOffset: tab.sql.indexOf(selectedSql), manualSelection: true });
    assert.equal(currentSql, selectedSql);
    assert.equal(tab.result?.sourceLabel, "db.orders");
    assert.equal(tab.result?.sourceLabelKind, "source");

    // A comment inside the selection still names the result.
    const selectedWithComment = "-- Order totals\nSELECT * FROM orders";
    tab.sql = `-- SELECT * FROM commented_out_table\n${selectedWithComment};`;
    await store.executeTabSql(tabId, selectedWithComment, { sourceOffset: tab.sql.indexOf(selectedWithComment), manualSelection: true });
    assert.equal(tab.result?.sourceLabel, "Order totals");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("cursor execution uses only the immediately preceding comment from the full query draft", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  let currentSql = "";

  connectionStore.addEphemeralConnection(conn("conn-1"));
  const tabId = store.createTab("conn-1", "db", "Query");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);
  tab.sql = "-- Users report\nSELECT 1;\n\n-- Orders report\nSELECT 2;";

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      currentSql = body.options.sql;
      return new Response(JSON.stringify({ sqlToExecute: currentSql, useAgentResultSession: false }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["two"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 }]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "complex-source" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    const selectedSql = "SELECT 2";
    await store.executeTabSql(tabId, selectedSql, { sourceOffset: tab.sql.indexOf(selectedSql) });
    assert.equal(currentSql, selectedSql);
    assert.equal(tab.result?.sourceLabel, "Orders report");

    tab.sql = "-- Users report\nSELECT 1;\n\n-- Orders report\n\nSELECT 2;";
    await store.executeTabSql(tabId, selectedSql, { sourceOffset: tab.sql.indexOf(selectedSql) });
    assert.equal(tab.result?.sourceLabel, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("external MCP execute-and-show results get comment and source labels like a normal run (#17306)", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();

  try {
    connectionStore.addEphemeralConnection(conn("conn-1"));
    const sql = `-- [1.1] 检查表 A\nSELECT 1 AS a FROM dual;\n\n-- [1.2] 检查表 B\nSELECT 2 AS b FROM dual;`;
    const tabId = store.showExecutedQueryResults("conn-1", "db", sql, [
      { columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["b"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
    ]);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab?.results);
    assert.deepEqual(
      tab.results.map((result) => result.sourceLabel),
      ["[1.1] 检查表 A", "[1.2] 检查表 B"],
    );
    assert.deepEqual(
      tab.results.map((result) => result.sourceLabelKind),
      ["comment", "comment"],
    );
    assert.deepEqual(
      tab.results.map((result) => result.sourceStatement),
      ["SELECT 1 AS a FROM dual", "SELECT 2 AS b FROM dual"],
    );
    assert.deepEqual(
      tabularResultItems(tab.results, { namingMode: "source", preferComments: true }).map((item) => item.label),
      ["[1.1] 检查表 A", "[1.2] 检查表 B"],
    );

    // Without a comment, the table source name is used instead of falling back to 结果 N.
    const noCommentTabId = store.showExecutedQueryResults("conn-1", "db", "SELECT a FROM first_table; SELECT b FROM second_table;", [
      { columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
      { columns: ["b"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
    ]);
    const noCommentTab = store.tabs.find((item) => item.id === noCommentTabId);
    assert.deepEqual(
      noCommentTab?.results?.map((result) => result.sourceLabel),
      ["db.first_table", "db.second_table"],
    );
    assert.deepEqual(
      noCommentTab?.results?.map((result) => result.sourceLabelKind),
      ["source", "source"],
    );
  } finally {
    restoreStorage();
  }
});

test("external MCP execute-and-show SQL Server GO batches pair results with executed batches (#17306)", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();

  try {
    connectionStore.addEphemeralConnection(sqlServerConn("mssql-1"));
    const firstPrefix = "-- [1.1] 检查表 A\n";
    const firstBatch = "SELECT 1 AS a;\nSELECT 2 AS b;";
    const secondPrefix = "\nGO\n-- [1.2] 检查表 B\n";
    const secondBatch = "SELECT 3 AS c;";
    const sql = firstPrefix + firstBatch + secondPrefix + secondBatch;
    const secondStart = firstPrefix.length + firstBatch.length + secondPrefix.length;
    // The bridge executes two GO batches: the first holds two SELECTs and
    // returns its first result set; the second holds one SELECT.
    const tabId = store.showExecutedQueryResults(
      "mssql-1",
      "db",
      sql,
      [
        { columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["c"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 },
      ],
      [
        { sql: firstBatch, source_is_single_statement: false, source_range: { from: firstPrefix.length, to: firstPrefix.length + firstBatch.length } },
        { sql: secondBatch, source_is_single_statement: true, source_range: { from: secondStart, to: sql.length } },
      ],
    );
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.ok(tab?.results);
    // The second result must belong to batch 2 (not to SELECT 2 of batch 1).
    assert.equal(tab.results[1]?.sourceStatement, "SELECT 3 AS c");
    assert.equal(tab.results[1]?.sourceLabel, "[1.2] 检查表 B");
    assert.equal(tab.results[1]?.sourceLabelKind, "comment");
    // A multi-statement batch that returns one result cannot be attributed to
    // one of its statements: leave its source metadata unset (no mislabelling).
    assert.equal(tab.results[0]?.sourceStatement, undefined);
    assert.equal(tab.results[0]?.sourceLabel, undefined);
    assert.deepEqual(
      tabularResultItems(tab.results, { namingMode: "source", preferComments: true }).map((item) => item.label),
      [undefined, "[1.2] 检查表 B"],
    );

    // Plain non-batch SQL keeps the same statement/source annotation as before.
    const plainTabId = store.showExecutedQueryResults(
      "mssql-1",
      "db",
      "SELECT a FROM first_table; SELECT b FROM second_table;",
      [
        { columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["b"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
      ],
      [{ sql: "SELECT a FROM first_table;", source_is_single_statement: true }, { sql: "SELECT b FROM second_table;", source_is_single_statement: true }],
    );
    const plainTab = store.tabs.find((item) => item.id === plainTabId);
    assert.deepEqual(
      plainTab?.results?.map((result) => result.sourceLabel),
      ["db.first_table", "db.second_table"],
    );
    assert.deepEqual(
      plainTab?.results?.map((result) => result.sourceStatement),
      ["SELECT a FROM first_table", "SELECT b FROM second_table"],
    );
  } finally {
    restoreStorage();
  }
});

test("external MCP labels repeated SQL by its UTF-16 range even when a comment contains the SQL", () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();

  try {
    connectionStore.addEphemeralConnection(sqlServerConn("mssql-repeated"));
    const statement = "SELECT 1 AS a;";
    const firstPrefix = `-- 🧪 ${statement} in a comment\n`;
    const secondPrefix = "\nGO\n-- 再验证\n";
    const sql = firstPrefix + statement + secondPrefix + statement;
    const from = firstPrefix.length;
    const secondFrom = from + statement.length + secondPrefix.length;
    const result = { columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
    const tabId = store.showExecutedQueryResults(
      "mssql-repeated",
      "db",
      sql,
      [{ ...result }, { ...result }],
      [
        { sql: statement, source_is_single_statement: true, source_range: { from, to: from + statement.length } },
        { sql: statement, source_is_single_statement: true, source_range: { from: secondFrom, to: sql.length } },
      ],
    );
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.deepEqual(
      tab?.results?.map((entry) => [entry.sourceLabel, entry.sourceFrom, entry.sourceTo]),
      [
        [`🧪 ${statement} in a comment`, from, from + statement.length - 1],
        ["再验证", secondFrom, sql.length - 1],
      ],
    );
  } finally {
    restoreStorage();
  }
});

test("external MCP execute-and-show keeps GO batch SQL whole for SQL Server single batch with comments (#17306)", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();

  try {
    connectionStore.addEphemeralConnection(sqlServerConn("mssql-2"));
    const sql = `-- [2.1] 单批多语句\nSELECT 1 AS a;\nSELECT 2 AS b;`;
    const tabId = store.showExecutedQueryResults("mssql-2", "db", sql, [{ columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }], [{ sql: "SELECT 1 AS a;\nSELECT 2 AS b;", source_is_single_statement: false }]);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.result?.sourceStatement, undefined);
    assert.equal(tab?.result?.sourceLabel, undefined);

    // A legacy event with no execution unit must not assign the first SELECT
    // as the source of an ambiguous result.
    const legacyTabId = store.showExecutedQueryResults("mssql-2", "db", sql, [{ columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }]);
    const legacyTab = store.tabs.find((item) => item.id === legacyTabId);
    assert.equal(legacyTab?.result?.sourceStatement, undefined);
    assert.equal(legacyTab?.result?.sourceLabel, undefined);
  } finally {
    restoreStorage();
  }
});

test("external MCP SQL Server batch without semicolons leaves ambiguous sources unset", () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();

  try {
    connectionStore.addEphemeralConnection(sqlServerConn("mssql-no-delimiters"));
    const firstPrefix = "-- two statements\n";
    const firstBatch = "SELECT 1 AS a\nSELECT 2 AS b";
    const secondPrefix = "\nGO\n-- one statement\n";
    const secondBatch = "SELECT 3 AS c";
    const sql = firstPrefix + firstBatch + secondPrefix + secondBatch;
    const secondStart = firstPrefix.length + firstBatch.length + secondPrefix.length;
    const firstResult = { columns: ["a"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
    const tabId = store.showExecutedQueryResults(
      "mssql-no-delimiters",
      "db",
      sql,
      [firstResult, { columns: ["c"], rows: [[3]], affected_rows: 0, execution_time_ms: 1 }],
      [
        { sql: firstBatch, source_is_single_statement: false, source_range: { from: firstPrefix.length, to: firstPrefix.length + firstBatch.length } },
        { sql: secondBatch, source_is_single_statement: true, source_range: { from: secondStart, to: sql.length } },
      ],
    );
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.deepEqual(
      tab?.results?.map((result) => [result.sourceStatement, result.sourceLabel, result.sourceFrom, result.sourceTo]),
      [
        [undefined, undefined, undefined, undefined],
        [secondBatch, "one statement", secondStart, sql.length],
      ],
    );

    const legacyId = store.showExecutedQueryResults("mssql-no-delimiters", "db", firstPrefix + firstBatch, [{ ...firstResult }]);
    const legacy = store.tabs.find((item) => item.id === legacyId);
    assert.equal(legacy?.result?.sourceStatement, undefined);
    assert.equal(legacy?.result?.sourceLabel, undefined);
  } finally {
    restoreStorage();
  }
});

test("Elasticsearch execute all runs each REST request separately", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const executedRequests: string[] = [];

  connectionStore.addEphemeralConnection(elasticsearchConn("es-1"));
  const tabId = store.createTab("es-1", "", "Elasticsearch query");
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/execute") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedRequests.push(body.sql);
      return new Response(
        JSON.stringify({
          columns: ["status", "response"],
          rows: [[200, body.sql.startsWith("HEAD") ? "null" : '{"ok":true}']],
          affected_rows: 0,
          execution_time_ms: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  const sql = `/* 查看节点 JVM 信息 */
GET /_nodes/stats/jvm?pretty

# 判断索引是否存在
HEAD /dbx-orders

// 查询文档
POST /dbx-orders/_search
{"size":1}`;

  try {
    await store.executeTabSql(tabId, sql);
    assert.deepEqual(executedRequests, ["GET /_nodes/stats/jvm?pretty", "HEAD /dbx-orders", 'POST /dbx-orders/_search\n{"size":1}']);

    const tab = store.tabs.find((item) => item.id === tabId);
    assert.deepEqual(
      tab?.results?.map((result) => result.sourceStatement),
      executedRequests,
    );
    assert.equal(tab?.activeResultIndex, 0);
    assert.equal(tab?.result?.rows[0]?.[0], 200);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("Elasticsearch REST result clears previous SQL pagination and sort state", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;

  settingsStore.updateEditorSettings({ autoCalculateTotalRows: false });
  connectionStore.addEphemeralConnection(elasticsearchConn("es-rest-state"));
  const tabId = store.createTab("es-rest-state", "", "Elasticsearch query");
  const tab = store.tabs.find((item) => item.id === tabId);
  assert.ok(tab);

  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    const url = String(input);
    if (url === "/api/query/prepare-pagination-plan") {
      return new Response(
        JSON.stringify({
          sqlToExecute: "SELECT * FROM logs LIMIT 100 OFFSET 0",
          pageSql: "SELECT * FROM logs LIMIT 100 OFFSET 0",
          pageLimit: 100,
          pageOffset: 0,
          countSql: "SELECT COUNT(*) FROM logs",
          useAgentResultSession: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/query/execute-multi") {
      return new Response(JSON.stringify([{ columns: ["id"], rows: [[1]], affected_rows: 1, execution_time_ms: 1 }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/analyze-editability") {
      return new Response(JSON.stringify({ editable: false, reason: "unsupported" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/query/close-session") {
      return new Response("true", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/query/execute") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.sql, 'POST /logs/_search\n{"size":1}');
      return new Response(
        JSON.stringify({
          columns: ["id", "profile"],
          column_types: ["number", "json"],
          rows: [[1, '{"team":"core"}']],
          affected_rows: 1,
          execution_time_ms: 1,
          elasticsearch_raw_body: '{"hits":{"hits":[]}}',
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "SELECT * FROM logs");
    assert.equal(tab.resultPageLimit, 100);
    assert.equal(tab.resultPageOffset, 0);
    assert.equal(tab.resultCountSql, "SELECT COUNT(*) FROM logs");

    tab.resultSortColumn = "id";
    tab.resultSortColumnIndex = 0;
    tab.resultSortDirection = "desc";
    tab.resultSortMode = "local";
    tab.resultSortedSql = "SELECT * FROM logs ORDER BY id DESC";
    tab.resultLocalSortOriginalRows = [[1]];
    tab.orderByInput = "id DESC";
    tab.resultTotalRowCount = 500;
    tab.resultTotalRowCountLoading = true;
    tab.resultSessionId = "old-session";

    await store.executeTabSql(tabId, 'POST /logs/_search\n{"size":1}');

    assert.deepEqual(tab.result?.rows, [[1, '{"team":"core"}']]);
    assert.equal(tab.resultPageSql, undefined);
    assert.equal(tab.resultPageLimit, undefined);
    assert.equal(tab.resultPageOffset, undefined);
    assert.equal(tab.resultCountSql, undefined);
    assert.equal(tab.resultTotalRowCount, undefined);
    assert.equal(tab.resultTotalRowCountLoading, false);
    assert.equal(tab.resultSortColumn, undefined);
    assert.equal(tab.resultSortColumnIndex, undefined);
    assert.equal(tab.resultSortDirection, undefined);
    assert.equal(tab.resultSortMode, undefined);
    assert.equal(tab.resultSortedSql, undefined);
    assert.equal(tab.resultLocalSortOriginalRows, undefined);
    assert.equal(tab.orderByInput, undefined);
    assert.equal(tab.resultSessionId, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("Elasticsearch execute all stops after an HTTP error by default", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const settingsStore = useSettingsStore();
  const originalFetch = globalThis.fetch;
  const executedRequests: string[] = [];

  settingsStore.updateEditorSettings({ continueOnErrorOnBatch: false });
  connectionStore.addEphemeralConnection(elasticsearchConn("es-stop-on-error"));
  const tabId = store.createTab("es-stop-on-error", "", "Elasticsearch query");
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/query/execute") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedRequests.push(body.sql);
      const status = body.sql.includes("missing") ? 404 : 200;
      return new Response(JSON.stringify({ columns: ["status", "response"], rows: [[status, status === 404 ? '{"error":"missing"}' : '{"ok":true}']], affected_rows: 0, execution_time_ms: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "GET /missing/_mapping\n\nGET /_cluster/health");
    assert.deepEqual(executedRequests, ["GET /missing/_mapping"]);
    assert.equal(store.tabs.find((item) => item.id === tabId)?.result?.rows[0]?.[0], 404);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("Elasticsearch execute all continues after an HTTP error when enabled", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const settingsStore = useSettingsStore();
  const originalFetch = globalThis.fetch;
  const executedRequests: string[] = [];

  settingsStore.updateEditorSettings({ continueOnErrorOnBatch: true });
  connectionStore.addEphemeralConnection(elasticsearchConn("es-continue-on-error"));
  const tabId = store.createTab("es-continue-on-error", "", "Elasticsearch query");
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/query/execute") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedRequests.push(body.sql);
      const status = body.sql.includes("missing") ? 404 : 200;
      return new Response(JSON.stringify({ columns: ["status", "response"], rows: [[status, status === 404 ? '{"error":"missing"}' : '{"ok":true}']], affected_rows: 0, execution_time_ms: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "GET /missing/_mapping\n\nGET /_cluster/health");
    assert.deepEqual(executedRequests, ["GET /missing/_mapping", "GET /_cluster/health"]);
    const tab = store.tabs.find((item) => item.id === tabId);
    assert.equal(tab?.results?.length, 2);
    assert.equal(tab?.activeResultIndex, 0);
    assert.equal(tab?.result?.rows[0]?.[0], 404);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("Elasticsearch executes a single REST request after a block comment", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const executedRequests: string[] = [];

  connectionStore.addEphemeralConnection(elasticsearchConn("es-single"));
  const tabId = store.createTab("es-single", "", "Elasticsearch query");
  globalThis.fetch = withConnectionHealthMock(async (input, init) => {
    if (String(input) === "/api/query/execute") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      executedRequests.push(body.sql);
      return new Response(
        JSON.stringify({
          columns: ["status", "response"],
          rows: [[200, '{"nodes":{}}']],
          affected_rows: 0,
          execution_time_ms: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("unexpected request", { status: 500 });
  });

  try {
    await store.executeTabSql(tabId, "/* 查看节点 JVM 信息 */\nGET /_nodes/stats/jvm?pretty");
    assert.deepEqual(executedRequests, ["GET /_nodes/stats/jvm?pretty"]);
    assert.equal(store.tabs.find((item) => item.id === tabId)?.result?.sourceStatement, "GET /_nodes/stats/jvm?pretty");
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("tab reuse is scoped by mode and schema instead of title alone", () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useQueryStore();

    const dataTabId = store.createTab("conn-1", "db", "users", "data", "public");
    const sourceTabId = store.createTab("conn-1", "db", "users", "query", "public");
    const otherSchemaTabId = store.createTab("conn-1", "db", "users", "data", "audit");
    const reusedDataTabId = store.createTab("conn-1", "db", "users", "data", "public");

    assert.notEqual(sourceTabId, dataTabId);
    assert.notEqual(otherSchemaTabId, dataTabId);
    assert.equal(reusedDataTabId, dataTabId);
    assert.equal(store.tabs.length, 3);
  } finally {
    restoreStorage();
  }
});

test("new table structure tabs can open multiple drafts while existing tables still reuse tabs", () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useQueryStore();

    const firstDraftId = store.openTableStructure("conn-1", "db", "public", "");
    const secondDraftId = store.openTableStructure("conn-1", "db", "public", "");
    const firstEditId = store.openTableStructure("conn-1", "db", "public", "users");
    const secondEditId = store.openTableStructure("conn-1", "db", "public", "users");

    assert.notEqual(secondDraftId, firstDraftId);
    assert.equal(secondEditId, firstEditId);
    assert.equal(store.tabs.length, 3);
  } finally {
    restoreStorage();
  }
});

test("reopening table structure tabs records the requested initial tab", () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useQueryStore();

    const structureId = store.openTableStructure("conn-1", "db", "public", "users", "indexes", { kind: "index", name: "idx_users_email" });
    const firstTab = store.tabs.find((item) => item.id === structureId);

    assert.equal(firstTab?.structureInitialTab, "indexes");
    assert.equal(firstTab?.structureInitialTabRequestId, 1);
    assert.deepEqual(firstTab?.structureInitialTarget, { kind: "index", name: "idx_users_email" });

    const reusedStructureId = store.openTableStructure("conn-1", "db", "public", "users", "columns", { kind: "column", name: "email" });
    const reusedTab = store.tabs.find((item) => item.id === reusedStructureId);

    assert.equal(reusedStructureId, structureId);
    assert.equal(reusedTab?.structureInitialTab, "columns");
    assert.equal(reusedTab?.structureInitialTabRequestId, 2);
    assert.deepEqual(reusedTab?.structureInitialTarget, { kind: "column", name: "email" });
    assert.equal(store.activeTabId, structureId);

    store.openTableStructure("conn-1", "db", "public", "users", "foreignKeys");
    assert.equal(reusedTab?.structureInitialTab, "foreignKeys");
    assert.equal(reusedTab?.structureInitialTabRequestId, 3);
    assert.equal(reusedTab?.structureInitialTarget, undefined);
  } finally {
    restoreStorage();
  }
});

test("table structure refresh versions are scoped by table target", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  assert.equal(store.tableStructureRefreshVersion("conn-1", "db", "public", "users"), 0);

  store.invalidateTableStructure("conn-1", "db", "public", "users");
  store.invalidateTableStructure("conn-1", "db", "public", "users");
  store.invalidateTableStructure("conn-1", "db", undefined, "users");

  assert.equal(store.tableStructureRefreshVersion("conn-1", "db", "public", "users"), 2);
  assert.equal(store.tableStructureRefreshVersion("conn-1", "db", undefined, "users"), 1);
  assert.equal(store.tableStructureRefreshVersion("conn-1", "db", "public", "orders"), 0);
});

test("table structure invalidation refreshes matching query completion contexts", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const matchingTabId = store.createTab("conn-1", "db", "Query A", "query", "public");
  const sameDatabaseTabId = store.createTab("conn-1", "db", "Query B", "query", "audit");
  const otherDatabaseTabId = store.createTab("conn-1", "analytics", "Query C", "query", "public");

  store.invalidateTableStructure("conn-1", "db", "public", "users");

  assert.equal(store.tabs.find((tab) => tab.id === matchingTabId)?.completionContextVersion, 1);
  assert.equal(store.tabs.find((tab) => tab.id === sameDatabaseTabId)?.completionContextVersion, 1);
  assert.equal(store.tabs.find((tab) => tab.id === otherDatabaseTabId)?.completionContextVersion, undefined);
});

test("duplicating a table structure tab clones its unsaved draft", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const tabId = store.openTableStructure("conn-1", "db", "public", "users");
  const tab = store.tabs.find((item) => item.id === tabId)!;
  tab.structureDraft = {
    activeTab: "columns",
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: [
      {
        id: "new:1",
        name: "draft_name",
        dataType: "varchar(255)",
        isNullable: true,
        defaultValue: "",
        comment: "",
        isPrimaryKey: false,
        extra: {},
        markedForDrop: false,
      },
    ],
    indexes: [],
    foreignKeys: [],
    triggers: [],
    initialized: true,
  };

  store.duplicateTab(tabId);

  const copy = store.tabs.find((item) => item.id !== tabId && item.mode === "structure")!;
  assert.deepEqual(copy.structureDraft, tab.structureDraft);
  copy.structureDraft!.columns[0]!.name = "copy_only";
  assert.equal(tab.structureDraft.columns[0]!.name, "draft_name");
});

test("duplicateTab does not inherit savedSqlId or externalSqlPath", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const tabId = store.createTab("conn-1", "db", "A", "query");
  const tab = store.tabs.find((t) => t.id === tabId)!;
  tab.savedSqlId = "saved-sql-1";
  tab.externalSqlPath = "/path/to/sql";
  tab.sql = "SELECT 1;";

  store.duplicateTab(tabId);

  const copy = store.tabs.find((item) => item.id !== tabId)!;
  assert.equal(copy.savedSqlId, undefined);
  assert.equal(copy.externalSqlPath, undefined);
  assert.equal(copy.originalSql, "");
  assert.equal(store.isTabDirty(copy), true);
});

test("reorderTab keeps pinned tabs before unpinned tabs after reorder", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const tabA = store.createTab("conn-1", "db", "A", "query");
  const tabB = store.createTab("conn-1", "db", "B", "query");
  const tabC = store.createTab("conn-1", "db", "C", "query");
  const tabD = store.createTab("conn-1", "db", "D", "query");

  store.tabs[0].pinned = false;
  store.tabs[1].pinned = true;
  store.tabs[2].pinned = false;
  store.tabs[3].pinned = true;

  // Force store to apply pinned ordering
  store.togglePinnedTab(tabB);
  store.togglePinnedTab(tabB);
  // Now tabs: D(b), B(b), A, C

  // Try dragging unpinned tab A before pinned tab B
  store.reorderTab(tabA, tabB, "before");
  const idsAfter = store.tabs.map((t) => t.id);
  const pinnedIndices = store.tabs.map((t, i) => ({ pinned: t.pinned, i })).filter((t) => t.pinned);
  const unpinnedIndices = store.tabs.map((t, i) => ({ pinned: t.pinned, i })).filter((t) => !t.pinned);

  // All pinned tabs should come before any unpinned tab
  assert.equal(Math.max(...pinnedIndices.map((t) => t.i)) < Math.min(...unpinnedIndices.map((t) => t.i)), true);
});

test("reorderTab preserves relative order within pinned group", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const tabA = store.createTab("conn-1", "db", "A", "query");
  const tabB = store.createTab("conn-1", "db", "B", "query");
  const tabC = store.createTab("conn-1", "db", "C", "query");
  const tabD = store.createTab("conn-1", "db", "D", "query");
  const tabE = store.createTab("conn-1", "db", "E", "query");

  // Pin A, B, C; leave D, E unpinned
  store.togglePinnedTab(tabA);
  // toggle so orderPinnedFirst runs: [A, B, C, D, E]
  store.togglePinnedTab(tabB);
  // [A, B, C, D, E]
  assert.equal(store.tabs.filter((t) => t.pinned).length, 2);

  store.togglePinnedTab(tabC);
  // pinned = [A, B, C], unpinned = [D, E]
  assert.equal(store.tabs.filter((t) => t.pinned).length, 3);

  // Now: A, B, C (pinned), D, E (unpinned)
  // Drag C before A (within pinned group)
  store.reorderTab(tabC, tabA, "before");
  // After orderPinnedFirst: C, A, B, D, E
  const ids = store.tabs.map((t) => t.id);
  assert.equal(ids[0], tabC, "C should be first pinned tab");
  assert.equal(ids[1], tabA, "A should be second pinned tab");
  assert.equal(ids[2], tabB, "B should be third pinned tab");
  assert.equal(ids[3], tabD, "D should be first unpinned");
  assert.equal(ids[4], tabE, "E should be second unpinned");
});

test("reorderTab preserves relative order within unpinned group", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const tabA = store.createTab("conn-1", "db", "A", "query");
  const tabB = store.createTab("conn-1", "db", "B", "query");
  const tabC = store.createTab("conn-1", "db", "C", "query");
  const tabD = store.createTab("conn-1", "db", "D", "query");

  store.tabs[0].pinned = true;
  store.tabs[1].pinned = false;
  store.tabs[2].pinned = false;
  store.tabs[3].pinned = false;

  store.togglePinnedTab(tabA);
  store.togglePinnedTab(tabA);

  // Now tabs: A(pinned), B, C, D(unpinned)
  // Drag D before B
  store.reorderTab(tabD, tabB, "before");
  // After orderPinnedFirst: A, D, B, C
  const ids = store.tabs.map((t) => t.id);
  assert.equal(ids[0], tabA, "A should stay pinned");
  assert.equal(ids[1], tabD, "D should be first unpinned");
  assert.equal(ids[2], tabB, "B should be second unpinned");
  assert.equal(ids[3], tabC, "C should be last unpinned");
});

test("reorderTab with after position places tab correctly", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const tabA = store.createTab("conn-1", "db", "A", "query");
  const tabB = store.createTab("conn-1", "db", "B", "query");
  const tabC = store.createTab("conn-1", "db", "C", "query");

  // Drag A after C
  assert.equal(store.reorderTab(tabA, tabC, "after"), true);
  assert.deepEqual(
    store.tabs.map((t) => t.id),
    [tabB, tabC, tabA],
  );
});

test("reorderTab reports adjacent no-op drops without replacing tab order", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();

  const tabA = store.createTab("conn-1", "db", "A", "query");
  const tabB = store.createTab("conn-1", "db", "B", "query");
  const tabC = store.createTab("conn-1", "db", "C", "query");
  const originalTabs = [...store.tabs];

  assert.equal(store.reorderTab(tabA, tabB, "before"), false);
  assert.deepEqual(store.tabs, originalTabs);
  assert.equal(store.reorderTab(tabB, tabA, "after"), false);
  assert.deepEqual(store.tabs, originalTabs);
  assert.equal(store.reorderTab(tabC, "missing", "before"), false);
  assert.deepEqual(store.tabs, originalTabs);
});

function cachePage(value: number): QueryResult {
  return { columns: ["n"], rows: [[value]], affected_rows: 0, execution_time_ms: 1 };
}

test("trim protects all visible groups, pending edits and running tabs, then releases the active run alias", async () => {
  const restore = installMemoryStorage();
  setActivePinia(createPinia());
  const store = useQueryStore();
  const write = vi.spyOn(tabResultCache, "writeTabResultSnapshot").mockResolvedValue(true);
  try {
    const ids = Array.from({ length: 6 }, (_, i) => store.createTab("conn-1", "db", "Query " + i));
    store.groups = [
      { id: "main", tabIds: ids.slice(0, 5), activeTabId: ids[0] },
      { id: "right", tabIds: [ids[5]], activeTabId: ids[5] },
    ];
    const items = ids.map((id) => store.tabs.find((t) => t.id === id)!);
    items.forEach((tab, i) => {
      store.updateTabPageResult(tab.id, "query", cachePage(i));
      tab.resultEstimatedBytes = 200 * 1024 * 1024;
    });
    items[1].pendingDataChangeCount = 1;
    items[2].hasPendingDataEditorDraft = true;
    items[3].isExecuting = true;
    const background = items[4];
    background.activeResultRunId = "run";
    background.resultRuns = [{ id: "run", title: "run", sequence: 1, createdAt: 1, sql: "select 4", result: background.result }];
    await waitFor(() => !!background.resultEvicted);
    assert.equal(write.mock.calls.length, 1);
    assert.equal(background.resultRuns[0].result, undefined);
    const saved = write.mock.calls[0][1]!;
    assert.deepEqual(saved.resultRuns![0].result?.rows, [[4]]);
    for (const i of [0, 1, 2, 3, 5]) assert.deepEqual(items[i].result?.rows, [[i]]);
    vi.spyOn(tabResultCache, "readTabResultSnapshot").mockResolvedValueOnce(saved);
    await store.reloadEvictedTab(background.id);
    assert.deepEqual(background.result?.rows, [[4]]);
    assert.deepEqual(background.resultRuns[0].result?.rows, [[4]]);
  } finally {
    vi.restoreAllMocks();
    restore();
  }
});

test("a slow cache write or read cannot discard a newer query page", async () => {
  const restore = installMemoryStorage();
  setActivePinia(createPinia());
  const store = useQueryStore();
  let complete!: (saved: boolean) => void;
  const write = vi.spyOn(tabResultCache, "writeTabResultSnapshot").mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  try {
    const id = store.createTab("conn-1", "db", "Old");
    store.createTab("conn-1", "db", "Foreground");
    const tab = store.tabs.find((t) => t.id === id)!;
    store.updateTabPageResult(id, "query", cachePage(1));
    tab.resultEstimatedBytes = 200 * 1024 * 1024;
    await waitFor(() => write.mock.calls.length === 1);
    store.updateTabPageResult(id, "query", cachePage(2));
    complete(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(tab.result?.rows, [[2]]);
    assert.ok(!tab.resultEvicted);
    store.updateTabPageResult(id, "query", undefined);
    tab.resultEvicted = true;
    tab.resultCacheKey = "slow-read";
    vi.spyOn(tabResultCache, "readTabResultSnapshot").mockResolvedValueOnce({ result: cachePage(1), cachedAt: 1 });
    const reload = store.reloadEvictedTab(id);
    store.updateTabPageResult(id, "query", cachePage(3));
    await reload;
    assert.deepEqual(tab.result?.rows, [[3]]);
    assert.ok(!tab.resultEvicted);
  } finally {
    vi.restoreAllMocks();
    restore();
  }
});

test("result titles and pins persist without rewriting loaded rows", async () => {
  const restoreStorage = installMemoryStorage();
  const write = vi.spyOn(tabResultCache, "writeTabResultSnapshot").mockResolvedValue(true);
  try {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const id = store.createTab("conn-1", "db");
    const tab = store.tabs.find((item) => item.id === id)!;
    tab.resultRuns = [{ id: "r", title: "Old", sequence: 1, sql: "select 1", createdAt: 1, resultCacheKey: "saved", result: cachePage(1) }];
    assert.equal(store.renameResultRun(id, "r", "New"), true);
    assert.equal(store.toggleResultRunPinned(id, "r"), true);
    assert.equal(store.unpinAllResultRuns(id), 1);
    await nextTick();
    await store.flushPendingPersist();
    const saved = JSON.parse(localStorage.getItem("dbx-app-state:open_tabs")!).tabs[0].resultRuns[0];
    assert.equal(saved.title, "New");
    assert.equal(saved.customTitle, true);
    assert.equal(saved.pinned, undefined);
    assert.equal(saved.resultCacheKey, "saved");
    assert.equal(write.mock.calls.length, 0);
  } finally {
    write.mockRestore();
    restoreStorage();
  }
});

for (const wholeTab of [true, false]) {
  test(`restoring and archiving an evicted ${wholeTab ? "tab" : "run"} keeps the latest title and pin`, async () => {
    setActivePinia(createPinia());
    const store = useQueryStore();
    const id = store.createTab("conn-1", "db");
    const tab = store.tabs.find((item) => item.id === id)!;
    const run = { id: "r", title: "Old", sequence: 1, sql: "select 1", createdAt: 1, resultCacheKey: "saved", pinned: true };
    tab.resultRuns = [{ ...run, resultEvicted: true }];
    tab.activeResultRunId = "r";
    if (wholeTab) {
      tab.resultEvicted = true;
      tab.resultCacheKey = "saved";
    }
    const result = cachePage(1);
    const read = vi.spyOn(tabResultCache, "readTabResultSnapshot").mockResolvedValue({ result, resultRuns: [{ ...run, result }], activeResultRunId: "r", cachedAt: 1 });
    try {
      store.renameResultRun(id, "r", "New");
      store.toggleResultRunPinned(id, "r");
      const archive = await store.exportResultArchive(id);
      assert.ok(archive);
      const decoded = await decodeQueryResultArchive(archive);
      if (wholeTab) await store.reloadEvictedTab(id);
      else assert.equal(await store.setActiveResultRun(id, "r"), true);
      for (const restored of [tab.resultRuns?.[0], decoded?.snapshot.resultRuns?.[0]]) {
        assert.equal(restored?.title, "New");
        assert.equal(restored?.customTitle, true);
        assert.equal(restored?.pinned, undefined);
        assert.deepEqual(restored?.result?.rows, result.rows);
      }
    } finally {
      read.mockRestore();
    }
  });
}

test("indexed local sorting preserves row metadata, edits, ties and original order after an archive round trip", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const id = store.createTab("conn-1", "db");
  const tab = store.tabs.find((item) => item.id === id)!;
  const result: QueryResult = {
    columns: ["id", "rank"],
    rows: [
      [2, null],
      [1, 1],
      [4, null],
      [3, 1],
    ],
    affected_rows: 4,
    execution_time_ms: 3,
    mongo_documents: [{ id: 2 }, { id: 1 }, { id: 4 }, { id: 3 }],
    mongo_copy_documents: [{ copy: 2 }, { copy: 1 }, { copy: 4 }, { copy: 3 }],
    spatial_values: [
      [2, null],
      [1, null],
      [4, null],
      [3, null],
    ],
    raw_blob_cells: [{ row_index: 1, column_index: 1, hex: "ab" }],
    raw_key_cells: [2, 1, 4, 3].map((value, row_index) => ({ row_index, column_index: 0, value })),
    large_value_cells: [{ row_index: 1, column_index: 1, original_bytes: 80 }],
    neo4j_node_cells: [{ row_index: 1, column_index: 0, properties: [] }],
    graph_data: { nodes: [], edges: [], cells: [{ row: 1, column: 0, kind: "vertex", nodeIds: [], edgeIds: [] }] },
  };
  tab.result = result;
  tab.results = [result];
  tab.activeResultIndex = 0;
  store.sortTabResultLocally(id, "id", 0, "desc");
  assert.deepEqual(
    tab.result?.spatial_values?.map((row) => row[0]),
    [4, 3, 2, 1],
  );
  assert.equal(tab.result?.neo4j_node_cells?.[0].row_index, 3);
  assert.equal(tab.result?.graph_data?.cells[0].row, 3);
  assert.equal(tab.result?.large_value_cells?.[0].row_index, 3);
  assert.equal(tab.result?.raw_blob_cells?.[0].row_index, 3);
  assert.equal(tab.result?.raw_key_cells?.find((c) => c.value === 1)?.row_index, 3);
  assert.equal(tab.resultLocalSortOriginalRows, undefined);
  assert.equal(tab.resultLocalSortOriginalMongoDocuments, undefined);
  assert.equal(tab.resultLocalSortOriginalMongoCopyDocuments, undefined);
  assert.equal(tab.results?.[0], tab.result);
  store.sortTabResultLocally(id, "rank", 1, "asc");
  assert.deepEqual(
    tab.result.rows.map((row) => row[0]),
    [1, 3, 2, 4],
  );
  const archive = await store.exportResultArchive(id);
  assert.ok(archive);
  const restoredId = await store.importResultArchive(archive);
  const restored = store.tabs.find((t) => t.id === restoredId)!;
  assert.equal(restored.resultSortMode, "local");
  restored.result!.rows[0] = [1, 9];
  restored.result!.large_value_cells = undefined;
  restored.result!.mongo_copy_documents![0] = { copy: 9 };
  store.sortTabResultLocally(restored.id, "rank", 1, null);
  assert.deepEqual(restored.result?.rows, [
    [2, null],
    [1, 9],
    [4, null],
    [3, 1],
  ]);
  assert.deepEqual(restored.result?.mongo_copy_documents, [{ copy: 2 }, { copy: 9 }, { copy: 4 }, { copy: 3 }]);
  assert.equal(restored.result?.large_value_cells, undefined);
  assert.equal(restored.result?.graph_data?.cells[0].row, 1);
  assert.equal(restored.result?.neo4j_node_cells?.[0].row_index, 1);
  assert.equal(restored.result?.local_sort, undefined);
});

test("legacy sorted snapshots restore hydrated row values by original key on the next sort", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const id = store.createTab("conn-1", "db");
  const tab = store.tabs.find((t) => t.id === id)!;
  const keys = (values: number[]) => values.map((value, row_index) => ({ row_index, column_index: 0, value }));
  tab.result = {
    columns: ["id", "value"],
    rows: [
      [1, "full"],
      [2, "other"],
    ],
    raw_key_cells: keys([1, 2]),
    affected_rows: 2,
    execution_time_ms: 1,
  };
  tab.resultLocalSortOriginalRows = [
    [2, "other"],
    [1, "preview"],
  ];
  tab.resultLocalSortOriginalRawKeyCells = keys([2, 1]);
  tab.resultLocalSortOriginalLargeValueCells = [{ row_index: 1, column_index: 1, original_bytes: 300 }];
  store.sortTabResultLocally(id, "id", 0, null);
  assert.deepEqual(tab.result.rows, [
    [2, "other"],
    [1, "full"],
  ]);
  assert.equal(tab.result.large_value_cells, undefined);
  assert.equal(tab.resultLocalSortOriginalRows, undefined);
});

test("switching result indexes keeps local sorting scoped to the selected result", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const id = store.createTab("conn-1", "db");
  const tab = store.tabs.find((t) => t.id === id)!;
  const first: QueryResult = { columns: ["id"], rows: [[2], [1]], affected_rows: 2, execution_time_ms: 0 };
  tab.results = [first, { ...first, rows: [[3], [4]] }];
  tab.result = first;
  tab.activeResultIndex = 0;
  store.sortTabResultLocally(id, "id", 0, "asc");
  store.setActiveResultIndex(id, 1);
  assert.equal(tab.resultSortMode, undefined);
  store.sortTabResultLocally(id, "id", 0, "desc");
  store.setActiveResultIndex(id, 0);
  assert.equal(tab.resultSortDirection, "asc");
  assert.deepEqual(tab.result?.rows, [[1], [2]]);
  store.sortTabResultLocally(id, "id", 0, null);
  assert.deepEqual(tab.result?.rows, [[2], [1]]);
  store.setActiveResultIndex(id, 1);
  assert.equal(tab.resultSortDirection, "desc");
  assert.deepEqual(tab.result?.rows, [[4], [3]]);
});

test("removing a result run preserves payloads still owned by another run", async () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const id = store.createTab("conn-1", "db");
  const tab = store.tabs.find((t) => t.id === id)!;
  const result: QueryResult = { columns: ["id"], rows: [[1]], affected_rows: 1, execution_time_ms: 0 };
  const other: QueryResult = { ...result, rows: [[2]] };
  tab.resultRuns = [
    { id: "a", title: "a", sequence: 1, createdAt: 1, sql: "select 1", result, results: [result, other] },
    { id: "b", title: "b", sequence: 2, createdAt: 2, sql: "select 1", result, results: [result] },
  ];
  await store.setActiveResultRun(id, "b", { evictInactive: false });
  assert.equal(await store.removeResultRun(id, "a"), true);
  assert.deepEqual(tab.result?.rows, [[1]]);
  assert.deepEqual(other.rows, []);
});

test("clearing a local sort after append restores the source order and keeps the capped segment", () => {
  setActivePinia(createPinia());
  const store = useQueryStore();
  const id = store.createTab("conn-1", "db");
  const tab = store.tabs.find((t) => t.id === id)!;
  tab.result = { columns: ["id"], rows: [[2], [1]], affected_rows: 2, execution_time_ms: 0 };
  store.sortTabResultLocally(id, "id", 0, "asc");
  tab.result = appendQueryResultSegment(tab.result, { columns: ["id"], rows: [[4], [3]], affected_rows: 2, execution_time_ms: 0 }, 3);
  assert.deepEqual(tab.result.rows, [[1], [2], [4]]);
  store.sortTabResultLocally(id, "id", 0, null);
  assert.deepEqual(tab.result.rows, [[2], [1], [4]]);
});

test.each(["oracle", "postgres"] as const)("DDL viewer retains local %s schema choices across raw and formatted modes without another fetch (#15020)", async (kind) => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  setActivePinia(createPinia());
  const store = useQueryStore();
  const settings = useSettingsStore();
  const connection = kind === "oracle" ? oracleConn("ddl-oracle") : conn("ddl-postgres");
  useConnectionStore().addEphemeralConnection(connection);
  settings.updateEditorSettings({ generateSqlIncludeDatabaseName: false, generateSqlQuoteIdentifiers: true, includeDdlSchema: true, ddlDisplayMode: "original" });
  const owner = kind === "oracle" ? "SCOTT" : "app";
  const raw = 'CREATE TABLE "EMP" ("ID" INT);\nCREATE INDEX "IDX" ON "EMP" ("ID");';
  let loads = 0;
  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    if (url.startsWith("/api/schema/ddl?")) {
      loads++;
      return Response.json(raw);
    }
    if (url.startsWith("/api/schema/cache")) return Response.json(null);
    return new Response("unexpected request", { status: 500 });
  });
  try {
    const id = store.createTab(connection.id, "db", "DDL", "query", owner, raw, undefined, { forceNew: true, sourceView: true });
    const tab = store.tabs.find((item) => item.id === id)!;
    tab.ddlViewer = {
      schema: owner,
      explicitOwner: owner,
      tableName: "EMP",
      formatDialect: kind,
      displayMode: "original",
      preferences: { includeDdlStorage: false, compactDdlSql: false, separateDdlIndexes: false, includeDdlSchema: true },
    };
    tab.ddlLoad = { startedAt: Date.now() };
    await store.loadDdlViewerTab(id, true);
    assert.equal(tab.ddlLoad, undefined);
    assert.equal(tab.ddlViewer.originalSource, raw);
    assert.equal(tab.ddlViewer.formattedSource, undefined);
    const qualified = tab.sql;
    assert.ok(qualified.includes(`CREATE TABLE "${owner}"."EMP"`));
    assert.ok(qualified.includes(kind === "oracle" ? 'CREATE INDEX "SCOTT"."IDX" ON "SCOTT"."EMP"' : 'CREATE INDEX "IDX" ON "app"."EMP"'));
    assert.equal((await store.setDdlViewerDisplayMode(id, "formatted")).ok, true);
    const formatted = tab.ddlViewer.formattedSource;
    assert.ok(formatted?.includes(`"${owner}"."EMP"`));
    tab.ddlViewer.preferences!.includeDdlSchema = false;
    await store.setDdlViewerDisplayMode(id, "formatted");
    assert.ok(!tab.sql.includes(`"${owner}".`));
    await store.setDdlViewerDisplayMode(id, "original");
    assert.equal(tab.sql, raw);
    tab.ddlViewer.preferences!.includeDdlSchema = true;
    await store.setDdlViewerDisplayMode(id, "original");
    assert.equal(tab.sql, qualified);
    assert.equal(tab.ddlViewer.formattedSource, formatted);
    assert.equal(loads, 1);
    assert.equal(settings.editorSettings.ddlDisplayMode, "original");
    assert.equal(settings.editorSettings.includeDdlSchema, true);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("DDL viewer tab strips optional Kingbase Oracle-mode quotes even with a physical postgres formatDialect (#17260)", async () => {
  const restoreStorage = installMemoryStorage();
  setActivePinia(createPinia());
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const store = useQueryStore();
  const originalFetch = globalThis.fetch;
  const ddlRequests: string[] = [];
  settingsStore.updateEditorSettings({ generateSqlQuoteIdentifiers: false, ddlDisplayMode: "formatted" });
  connectionStore.addEphemeralConnection({
    ...kingbaseConn("kingbase-oracle"),
    database_info: { compatibilityMode: "oracle" },
  });
  connectionStore.addEphemeralConnection({
    ...kingbaseConn("kingbase-pg"),
    database_info: { compatibilityMode: "pg" },
  });
  globalThis.fetch = withConnectionHealthMock(async (input) => {
    const url = String(input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("/api/schema/cache?")) return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
    if (url === "/api/schema/cache" || url === "/api/schema/cache-prefix") return json({});
    if (url.startsWith("/api/schema/ddl?")) {
      ddlRequests.push(url);
      return json('CREATE TABLE "T_USER" ("ID" integer);');
    }
    return new Response("unexpected request", { status: 500 });
  });
  const openDdlViewer = async (connectionId: string) => {
    const tabId = store.createTab(connectionId, "db", "view DDL", "query", "public", 'CREATE TABLE "T_USER" ("ID" integer);', undefined, { forceNew: true, sourceView: true });
    const tab = store.tabs.find((item) => item.id === tabId)!;
    tab.ddlViewer = {
      schema: "public",
      tableName: "T_USER",
      formatDialect: "postgres",
      displayMode: "formatted",
      preferences: { includeDdlStorage: true, compactDdlSql: false, separateDdlIndexes: false, includeDdlSchema: true },
    };
    tab.ddlLoad = { startedAt: Date.now() };
    await store.loadDdlViewerTab(tabId);
    return store.tabs.find((item) => item.id === tabId)!;
  };
  try {
    const oracleLoaded = await openDdlViewer("kingbase-oracle");
    assert.equal(oracleLoaded.ddlLoad, undefined);
    assert.equal(oracleLoaded.ddlViewer?.formattedSource?.includes("CREATE TABLE T_USER (ID integer);"), true, `oracle formatted source: ${oracleLoaded.ddlViewer?.formattedSource}`);
    assert.equal(oracleLoaded.sql.includes("CREATE TABLE T_USER (ID integer);"), true, `oracle displayed sql: ${oracleLoaded.sql}`);

    // The same viewer on a Kingbase PG-mode connection must keep the quotes.
    const pgLoaded = await openDdlViewer("kingbase-pg");
    assert.equal(pgLoaded.ddlLoad, undefined);
    assert.equal(pgLoaded.ddlViewer?.formattedSource?.includes('CREATE TABLE "T_USER" ("ID" integer);'), true, `pg formatted source: ${pgLoaded.ddlViewer?.formattedSource}`);
    assert.equal(ddlRequests.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("appending SQLite pages retains empty metadata and never upgrades an unknown page", () => {
  const old = { columns: ["id"], rows: [["0xab"]], affected_rows: 0, execution_time_ms: 0 };
  const text = { ...old, raw_blob_cells: [] };
  const blob = { ...old, raw_blob_cells: [{ row_index: 0, column_index: 0, hex: "ab" }] };
  assert.deepEqual(appendQueryResultSegment(text, text, 2).raw_blob_cells, []);
  assert.deepEqual(appendQueryResultSegment(text, blob, 2).raw_blob_cells, [{ row_index: 1, column_index: 0, hex: "ab" }]);
  assert.equal(appendQueryResultSegment(old, blob, 2).raw_blob_cells, undefined);
  assert.equal(appendQueryResultSegment(blob, old, 2).raw_blob_cells, undefined);
});
