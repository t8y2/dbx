// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { editorTableImportFailureMessage, runQueryTabTableImport, type SqlImportTableOriginContext } from "@/lib/import/verifyEditorTableImportTarget";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";
import type { ConnectionConfig, TableInfo, TreeNode } from "@/types/database";
import type { QueryEditorProps } from "../queryEditorTypes";

vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
  readTextFromClipboard: vi.fn().mockResolvedValue(""),
}));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function connectionConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "conn-pg",
    name: "Postgres Demo",
    db_type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "shop",
    username: "postgres",
    transport_layers: [],
    ...overrides,
  } as unknown as ConnectionConfig;
}

function demoTreeNodes(connectionId: string): TreeNode[] {
  return [
    {
      id: connectionId,
      label: "Postgres Demo",
      type: "connection",
      connectionId,
      children: [
        {
          id: `${connectionId}:shop`,
          label: "shop",
          type: "database",
          connectionId,
          database: "shop",
          children: [
            { id: `${connectionId}:shop:public:orders`, label: "orders", type: "table", connectionId, database: "shop", schema: "public" },
            { id: `${connectionId}:shop:reporting:orders`, label: "orders", type: "table", connectionId, database: "shop", schema: "reporting" },
            { id: `${connectionId}:shop:public:v_orders`, label: "v_orders", type: "view", connectionId, database: "shop", schema: "public" },
          ],
        },
      ],
    },
  ];
}

async function mountEditor(options: {
  sql: string;
  connection?: ConnectionConfig;
  extraConnections?: ConnectionConfig[];
  treeNodes?: TreeNode[];
  props?: Partial<QueryEditorProps>;
  listTables?: (connectionId: string, database: string, schema: string, filter?: string, catalog?: string) => Promise<TableInfo[]>;
}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.editorSettings.sidebarMenuLayout = "full";
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();
  const readOnlyUnlockStore = useReadOnlyUnlockStore();
  const connection = options.connection ?? connectionConfig();
  connectionStore.connections = [connection, ...(options.extraConnections ?? [])];
  connectionStore.treeNodes = options.treeNodes ?? demoTreeNodes(connection.id);
  const ensureConnected = vi.fn(async () => undefined);
  const listTables = vi.fn(options.listTables ?? (async () => []));

  const tabId = options.props?.tabId ?? "context-menu-import-data";
  const initialDatabase = options.props?.database ?? "shop";
  const initialSchema = options.props?.schema ?? "public";
  queryStore.tabs = [
    {
      id: tabId,
      title: "Query 1",
      connectionId: connection.id,
      database: initialDatabase,
      schema: initialSchema,
      sql: options.sql,
      isExecuting: false,
      mode: "query",
    },
  ];
  queryStore.activeTabId = tabId;

  const props = reactive<QueryEditorProps>({
    modelValue: options.sql,
    tabId,
    connectionId: connection.id,
    database: initialDatabase,
    schema: initialSchema,
    databaseType: connection.db_type,
    dialect: "postgres",
    autoFocus: false,
    ...options.props,
  });
  const editor = shallowRef<InstanceType<typeof QueryEditor>>();
  const emitted: Array<{ target: SqlObjectNavigationTarget; origin?: SqlImportTableOriginContext }> = [];
  const notices: string[] = [];
  let importRequestSeq = 0;
  let pendingImport: Promise<unknown> = Promise.resolve();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        ref: editor,
        onImportTableData: (target: SqlObjectNavigationTarget, origin?: SqlImportTableOriginContext) => {
          emitted.push({ target, origin });
          const requestId = ++importRequestSeq;
          pendingImport = runQueryTabTableImport({
            table: target,
            tabId: origin?.tabId ?? props.tabId,
            origin,
            findTab: (candidateTabId) => queryStore.tabs.find((candidate) => candidate.id === candidateTabId),
            getConnection: (connectionId) => connectionStore.getConfig(connectionId),
            ensureConnected,
            listTables,
            isCurrentRequest: () => requestId === importRequestSeq,
            onVerified: (verifiedTarget) => {
              connectionStore.tableImportSource = verifiedTarget;
            },
            onRejected: (failure) => {
              notices.push(editorTableImportFailureMessage(failure, (key, params) => `${key}${params?.name ? `:${String(params.name)}` : ""}`, target.name));
            },
          });
        },
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const posAtCoords = vi.spyOn(EditorView.prototype, "posAtCoords");

  const openMenuAt = async (position: number | null) => {
    posAtCoords.mockReturnValue(position);
    host.querySelector("[data-query-editor-root]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 24, clientY: 24 }));
    await nextTick();
  };

  const flushImport = async () => {
    await pendingImport;
    await nextTick();
  };

  return { host, props, emitted, notices, connectionStore, queryStore, readOnlyUnlockStore, ensureConnected, listTables, openMenuAt, flushImport };
}

function findImportButton() {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((candidate) => candidate.textContent?.includes("contextMenu.importData"));
}

describe("QueryEditor context-menu Import Data (#16610)", () => {
  it("offers Import Data on a resolved table and emits its full target and captured origin context", async () => {
    const sql = "SELECT id FROM orders JOIN reporting.orders r ON r.id = orders.id";
    const { emitted, connectionStore, openMenuAt, flushImport } = await mountEditor({
      sql,
      listTables: async (_connId, _db, schema) => [{ name: "orders", table_type: "BASE TABLE", schema }],
    });

    await openMenuAt(sql.indexOf("orders") + 2);
    const importButton = findImportButton();
    expect(importButton).toBeDefined();
    expect(importButton!.disabled).toBe(false);
    importButton!.click();
    await flushImport();

    expect(emitted[0]).toEqual({
      target: { name: "orders", database: "shop", schema: "public", type: "table" },
      origin: { tabId: "context-menu-import-data", connectionId: "conn-pg", database: "shop", schema: "public", catalog: undefined },
    });
    expect(connectionStore.tableImportSource).toEqual({ connectionId: "conn-pg", database: "shop", schema: "public", tableName: "orders" });

    await openMenuAt(sql.indexOf("reporting.orders") + "reporting.".length + 2);
    const crossSchemaButton = findImportButton();
    expect(crossSchemaButton).toBeDefined();
    crossSchemaButton!.click();
    await flushImport();

    expect(emitted[1]?.target).toEqual({ name: "orders", database: "shop", schema: "reporting", type: "table" });
    expect(connectionStore.tableImportSource).toEqual({ connectionId: "conn-pg", database: "shop", schema: "reporting", tableName: "orders" });
  });

  it("verifies a cache-miss view via live metadata, notifies, and refuses to open the import wizard", async () => {
    const sql = "SELECT * FROM v_orders";
    const { connectionStore, notices, listTables, openMenuAt, flushImport } = await mountEditor({
      sql,
      treeNodes: [],
      listTables: async () => [{ name: "v_orders", table_type: "VIEW", schema: "public" }],
    });

    await openMenuAt(sql.indexOf("v_orders") + 2);
    const importButton = findImportButton();
    expect(importButton).toBeDefined();
    importButton!.click();
    await flushImport();

    expect(listTables).toHaveBeenCalledWith("conn-pg", "shop", "public", "v_orders", undefined);
    expect(connectionStore.tableImportSource).toBeNull();
    expect(notices).toEqual(["tableImport.editorTargetNotWritableTable:v_orders"]);
  });

  it("verifies a cache-miss real table via live metadata and opens the import wizard with exact coordinates", async () => {
    const sql = "SELECT * FROM orders";
    const { connectionStore, notices, listTables, openMenuAt, flushImport } = await mountEditor({
      sql,
      treeNodes: [],
      listTables: async () => [{ name: "orders", table_type: "BASE TABLE", schema: "public" }],
    });

    await openMenuAt(sql.indexOf("orders") + 2);
    const importButton = findImportButton();
    expect(importButton).toBeDefined();
    importButton!.click();
    await flushImport();

    expect(listTables).toHaveBeenCalledWith("conn-pg", "shop", "public", "orders", undefined);
    expect(notices).toEqual([]);
    expect(connectionStore.tableImportSource).toEqual({
      connectionId: "conn-pg",
      database: "shop",
      schema: "public",
      tableName: "orders",
    });
  });

  it("aborts with a notice and never falls back to activeTab when the source tab is closed or changes connection/database", async () => {
    const prodConnection = connectionConfig({ id: "conn-prod", name: "Production", database: "prod_db" });
    const sql = "SELECT * FROM orders";
    let resolveTables!: (rows: TableInfo[]) => void;
    const { connectionStore, queryStore, notices, listTables, openMenuAt, flushImport } = await mountEditor({
      sql,
      extraConnections: [prodConnection],
      treeNodes: [],
      listTables: () =>
        new Promise<TableInfo[]>((resolve) => {
          resolveTables = resolve;
        }),
    });

    // Case 1: source tab closes before the action runs while another tab on a different connection becomes active.
    await openMenuAt(sql.indexOf("orders") + 2);
    const closedTabButton = findImportButton();
    expect(closedTabButton).toBeDefined();
    queryStore.tabs = [
      {
        id: "tab-prod",
        title: "Prod Query",
        connectionId: prodConnection.id,
        database: "prod_db",
        schema: "public",
        sql: "SELECT * FROM orders",
        isExecuting: false,
        mode: "query",
      },
    ];
    queryStore.activeTabId = "tab-prod";
    closedTabButton!.click();
    await flushImport();

    expect(listTables).not.toHaveBeenCalled();
    expect(connectionStore.tableImportSource).toBeNull();
    expect(notices).toEqual(["tableImport.editorTargetContextChanged"]);

    // Case 2: source tab switches connection/database while live metadata verification is in flight.
    queryStore.tabs = [
      {
        id: "context-menu-import-data",
        title: "Query 1",
        connectionId: "conn-pg",
        database: "shop",
        schema: "public",
        sql,
        isExecuting: false,
        mode: "query",
      },
    ];
    queryStore.activeTabId = "context-menu-import-data";
    await openMenuAt(sql.indexOf("orders") + 2);
    const inFlightButton = findImportButton();
    expect(inFlightButton).toBeDefined();
    inFlightButton!.click();
    await vi.waitFor(() => expect(listTables).toHaveBeenCalledTimes(1));

    queryStore.tabs[0]!.connectionId = prodConnection.id;
    queryStore.tabs[0]!.database = "prod_db";
    resolveTables([{ name: "orders", table_type: "BASE TABLE", schema: "public" }]);
    await flushImport();

    expect(connectionStore.tableImportSource).toBeNull();
    expect(notices).toEqual(["tableImport.editorTargetContextChanged", "tableImport.editorTargetContextChanged"]);
  });

  it("keeps Import Data for INSERT INTO table(cols), hides it for routine calls, cached views, keywords, and whitespace, and rejects unresolved column identifiers on verification", async () => {
    const sql = "INSERT INTO orders(id) SELECT orders(1), id FROM v_orders   ";
    const { connectionStore, notices, openMenuAt, flushImport } = await mountEditor({
      sql,
      listTables: async (_connId, _db, _schema, filter) => (filter === "orders" ? [{ name: "orders", table_type: "BASE TABLE", schema: "public" }] : []),
    });

    await openMenuAt(sql.indexOf("orders(id)") + 2);
    const insertTargetButton = findImportButton();
    expect(insertTargetButton).toBeDefined();
    insertTargetButton!.click();
    await flushImport();
    expect(connectionStore.tableImportSource).toEqual({ connectionId: "conn-pg", database: "shop", schema: "public", tableName: "orders" });
    connectionStore.tableImportSource = null;

    await openMenuAt(sql.indexOf(", id") + 3);
    const columnButton = findImportButton();
    expect(columnButton).toBeDefined();
    columnButton!.click();
    await flushImport();
    expect(connectionStore.tableImportSource).toBeNull();
    expect(notices).toEqual(["tableImport.editorTargetNotFound:id"]);

    for (const [label, position] of [
      ["routine call with same name as table", sql.indexOf("orders(1)") + 2],
      ["cached view target", sql.indexOf("v_orders") + 2],
      ["SQL keyword", sql.indexOf("SELECT") + 2],
      ["plain whitespace", sql.length - 1],
    ] as const) {
      await openMenuAt(position);
      expect(findImportButton(), label).toBeUndefined();
    }
  });

  it("hides Import Data on read-only connections until write access is temporarily unlocked", async () => {
    const sql = "SELECT * FROM orders";
    const connection = connectionConfig({ id: "conn-ro", read_only: true });
    const { connectionStore, readOnlyUnlockStore, openMenuAt, flushImport } = await mountEditor({
      sql,
      connection,
      listTables: async () => [{ name: "orders", table_type: "BASE TABLE", schema: "public" }],
    });

    await openMenuAt(sql.indexOf("orders") + 2);
    expect(findImportButton()).toBeUndefined();

    readOnlyUnlockStore.rememberWindow(connection.id, 60_000);
    await openMenuAt(sql.indexOf("orders") + 2);
    const unlockedButton = findImportButton();
    expect(unlockedButton).toBeDefined();
    unlockedButton!.click();
    await flushImport();

    expect(connectionStore.tableImportSource).toEqual({ connectionId: "conn-ro", database: "shop", schema: "public", tableName: "orders" });
  });

  it("hides Import Data for database engines that do not advertise table import capability", async () => {
    const sql = "SELECT * FROM orders";
    const connection = connectionConfig({ id: "conn-neo4j", db_type: "neo4j" });
    const { openMenuAt } = await mountEditor({ sql, connection });

    await openMenuAt(sql.indexOf("orders") + 2);
    expect(findImportButton()).toBeUndefined();
  });
});
