// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import type { DatabaseConnectionInfo, QueryResult, TreeNode } from "@/types/database";

const mocks = vi.hoisted(() => ({
  desktop: true,
  releaseSqlFilePreview: vi.fn(),
  previewWebSqlFile: vi.fn(),
  addSqlFileTask: vi.fn(),
  beginManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  cancelSqlFileExecution: vi.fn(),
  ensureConnected: vi.fn(),
  connectionRevision: 0,
  ensureVisibleDatabase: vi.fn(),
  loadDatabases: vi.fn(),
  buildCreateDatabaseSql: vi.fn(),
  executeQuery: vi.fn(),
  executeSqlFiles: vi.fn(),
  fetchSqlFileTargetOptions: vi.fn(),
  highlight: vi.fn(),
  listenSqlFileProgress: vi.fn(),
  listSchemas: vi.fn(),
  openFileDialog: vi.fn(),
  previewSqlFile: vi.fn(),
  readExternalSqlFileSnapshot: vi.fn(),
  refreshSqlFilePreview: vi.fn(),
  inspectSqlFileTables: vi.fn(),
  progressHandlers: new Map<string, (progress: Record<string, unknown>) => void>(),
  connections: [] as Array<{ id: string; name: string; db_type: string; driver_profile?: string; database: string; host?: string; database_info?: DatabaseConnectionInfo; read_only?: boolean; is_production?: boolean }>,
  treeNodes: [] as TreeNode[],
  editorSettings: {
    sidebarConnectionSortMode: "manual" as "manual" | "asc" | "desc",
    externalSqlEditorMaxMb: 64,
    confirmDangerousSqlExecution: true,
  },
  getConfig: vi.fn(),
  refreshDatabaseTreeNode: vi.fn(),
  refreshObjectListTreeNode: vi.fn(),
  requestConfirmation: vi.fn(),
  ensureReadOnlyWriteAccess: vi.fn(),
  toast: vi.fn(),
  unlisten: vi.fn(),
  updateSqlFileTask: vi.fn(),
  uuid: vi.fn(),
  tabs: [] as Array<{
    id: string;
    mode: string;
    connectionId: string;
    database: string;
    schema?: string;
    schemaQualifiesSql?: boolean;
    externalSqlPath?: string;
    title?: string;
    sql?: string;
    result?: QueryResult;
    results?: QueryResult[];
  }>,
  activeTabId: null as string | null,
  openExternalSqlFile: vi.fn(),
  createTab: vi.fn(),
  executeCurrentSql: vi.fn(),
  cancelTabExecution: vi.fn(),
  switchTab: vi.fn(),
}));

function passthrough(tag: string) {
  return defineComponent({
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => h(tag, attrs, slots.default?.());
    },
  });
}

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) }) }));
vi.mock("@/lib/common/utils", () => ({ uuid: mocks.uuid }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.desktop }));
vi.mock("@/lib/backend/http", () => ({
  previewSqlFile: mocks.previewWebSqlFile,
  loadSqlFileUploadMaxBytes: vi.fn(async () => 200 * 1024 * 1024),
}));
vi.mock("@/lib/sql/httpSqlFileProgress", () => ({
  listenSqlFileProgressById: (id: string, handler: (progress: Record<string, unknown>) => void) => {
    mocks.progressHandlers.set(id, handler);
    return mocks.listenSqlFileProgress(handler);
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.openFileDialog }));
vi.mock("@/composables/useSqlHighlighter", () => ({ useSqlHighlighter: () => ({ highlight: mocks.highlight }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/composables/useExportTracker", () => ({
  useExportTracker: () => ({ addSqlFileTask: mocks.addSqlFileTask, updateSqlFileTask: mocks.updateSqlFileTask }),
}));
vi.mock("@/composables/useDatabaseOptions", () => ({
  fetchSqlFileTargetOptions: mocks.fetchSqlFileTargetOptions,
  namespaceOptionsAreSchemas: (connection: { db_type?: string } | undefined) => ["oracle", "dameng", "oceanbase-oracle"].includes(connection?.db_type ?? ""),
}));
vi.mock("@/lib/connection/connectionLevelDatabaseBootstrap", () => ({
  requiresSqlFileTargetDatabaseSelection: () => false,
  supportsConnectionLevelDatabaseBootstrap: (connection: any) => connection?.db_type === "mysql",
}));
vi.mock("@/lib/database/readOnlyWriteAccess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/database/readOnlyWriteAccess")>();
  return {
    ...actual,
    ensureReadOnlyWriteAccess: mocks.ensureReadOnlyWriteAccess,
  };
});
vi.mock("@/lib/database/createDatabaseSql", () => ({ buildCreateDatabaseSql: mocks.buildCreateDatabaseSql }));
vi.mock("@/stores/productionSafetyStore", () => ({
  useProductionSafetyStore: () => ({ requestConfirmation: mocks.requestConfirmation }),
}));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    get connections() {
      return mocks.connections;
    },
    get treeNodes() {
      return mocks.treeNodes;
    },
    ensureConnected: mocks.ensureConnected,
    connectionStateRevision: () => mocks.connectionRevision,
    isCurrentConnectionStateRevision: (_id: string, revision: number) => revision === mocks.connectionRevision,
    ensureVisibleDatabase: mocks.ensureVisibleDatabase,
    loadDatabases: mocks.loadDatabases,
    connectionIdentifierQuote: () => undefined,
    getConfig: mocks.getConfig,
    refreshDatabaseTreeNode: mocks.refreshDatabaseTreeNode,
    refreshObjectListTreeNode: mocks.refreshObjectListTreeNode,
  }),
}));
vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    get tabs() {
      return mocks.tabs;
    },
    get activeTabId() {
      return mocks.activeTabId;
    },
    openExternalSqlFile: mocks.openExternalSqlFile,
    createTab: mocks.createTab,
    executeCurrentSql: mocks.executeCurrentSql,
    cancelTabExecution: mocks.cancelTabExecution,
    switchTab: mocks.switchTab,
  }),
}));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: mocks.editorSettings }) }));
vi.mock("@/lib/backend/api", () => ({
  beginManualTransaction: mocks.beginManualTransaction,
  commitManualTransaction: mocks.commitManualTransaction,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
  cancelSqlFileExecution: mocks.cancelSqlFileExecution,
  executeQuery: mocks.executeQuery,
  executeSqlFiles: mocks.executeSqlFiles,
  listenSqlFileProgress: mocks.listenSqlFileProgress,
  previewSqlFile: mocks.previewSqlFile,
  readExternalSqlFileSnapshot: mocks.readExternalSqlFileSnapshot,
  refreshSqlFilePreview: mocks.refreshSqlFilePreview,
  releaseSqlFilePreview: mocks.releaseSqlFilePreview,
  inspectSqlFileTables: mocks.inspectSqlFileTables,
  listSchemas: mocks.listSchemas,
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: passthrough("div"),
  DialogFooter: passthrough("div"),
  DialogHeader: passthrough("div"),
  DialogScrollContent: passthrough("div"),
  DialogTitle: passthrough("div"),
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: passthrough("div"),
  TooltipContent: passthrough("div"),
  TooltipTrigger: passthrough("div"),
}));
vi.mock("@/components/ui/button", () => ({ Button: passthrough("button") }));
vi.mock("@/components/ui/input", () => ({
  Input: defineComponent({
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup(props, { emit, attrs }) {
      return () => h("input", { ...attrs, value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) });
    },
  }),
}));
vi.mock("@/components/ui/label", () => ({ Label: passthrough("label") }));
vi.mock("@/components/ui/select", () => ({
  Select: defineComponent({
    inheritAttrs: false,
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup(props, { attrs, slots, emit }) {
      return () =>
        h(
          "div",
          {
            ...attrs,
            "data-select-value": props.modelValue ?? "",
            onClick: (e: MouseEvent) => {
              const target = (e.target as HTMLElement)?.closest?.("[data-select-item]") as HTMLElement | null;
              if (target?.dataset?.selectItem !== undefined) emit("update:modelValue", target.dataset.selectItem);
            },
          },
          slots.default?.(),
        );
    },
  }),
  SelectContent: passthrough("div"),
  SelectGroup: passthrough("div"),
  SelectLabel: passthrough("span"),
  SelectItem: defineComponent({
    props: ["value"],
    setup(props, { attrs, slots }) {
      return () => h("div", { ...attrs, "data-select-item": props.value }, slots.default?.());
    },
  }),
  SelectTrigger: passthrough("div"),
  SelectValue: passthrough("span"),
}));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", async () => {
  const { Select, SelectItem } = await import("@/components/ui/select");
  return {
    default: defineComponent({
      props: ["modelValue", "options", "placeholder"],
      emits: ["update:modelValue"],
      setup(props, { emit, attrs }) {
        return () => h(Select, { ...attrs, modelValue: props.modelValue, "onUpdate:modelValue": (value: unknown) => emit("update:modelValue", value == null ? "" : String(value)) }, () => (props.options ?? []).map((option: string) => h(SelectItem, { key: option, value: option }, () => option)));
      },
    }),
  };
});
vi.mock("@/components/icons/DatabaseIcon.vue", () => ({ default: passthrough("span") }));
vi.mock("@/components/icons/ConnectionPickerIcon.vue", () => ({ default: passthrough("span") }));
vi.mock("@/components/connection/ConnectionGroupBadge.vue", () => ({ default: passthrough("span") }));

import SqlFileExecutionDialog from "./SqlFileExecutionDialog.vue";

let root: HTMLDivElement | null = null;
let app: ReturnType<typeof createApp> | null = null;
let tabCounter = 0;

function findButton(label: string) {
  const button = Array.from(root!.querySelectorAll("button")).find((item) => item.textContent?.trim().endsWith(label));
  expect(button, `button ${label}`).toBeDefined();
  return button!;
}

async function flush() {
  await Promise.resolve();
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await nextTick();
}

function mountDialog(props: Record<string, unknown> = {}) {
  const onOpenChange = vi.fn();
  root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(SqlFileExecutionDialog, { open: true, "onUpdate:open": onOpenChange, ...props });
  app.mount(root);
  return { onOpenChange };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.desktop = true;
  tabCounter = 0;
  mocks.progressHandlers.clear();
  mocks.connections = [
    { id: "mysql-1", name: "MySQL Main", db_type: "mysql", driver_profile: "mysql", database: "app" },
    { id: "pg-1", name: "PG Analytics", db_type: "postgres", database: "warehouse" },
  ];
  mocks.tabs = [{ id: "active-tab", mode: "query", connectionId: "mysql-1", database: "app" }];
  mocks.activeTabId = "active-tab";
  mocks.editorSettings.confirmDangerousSqlExecution = true;
  mocks.getConfig.mockImplementation((id: string) => mocks.connections.find((c) => c.id === id));
  mocks.ensureConnected.mockResolvedValue(undefined);
  mocks.connectionRevision = 0;
  mocks.fetchSqlFileTargetOptions.mockImplementation(async (id: string) => (id === "pg-1" ? ["warehouse", "reporting"] : ["app", "analytics"]));
  mocks.listSchemas.mockResolvedValue(["bi", "public"]);
  mocks.highlight.mockImplementation((sql: string) => sql);
  mocks.addSqlFileTask.mockImplementation((id: string) => ({ exportId: id, sqlFileFailures: [], sqlFileFailuresOmitted: 0 }));
  mocks.uuid.mockReturnValue("batch-exec-1");
  mocks.requestConfirmation.mockResolvedValue(true);
  mocks.ensureReadOnlyWriteAccess.mockResolvedValue(true);
  mocks.cancelTabExecution.mockResolvedValue(true);
  mocks.listenSqlFileProgress.mockImplementation(async (handler: (progress: Record<string, unknown>) => void) => {
    mocks.progressHandlers.set("latest", handler);
    return mocks.unlisten;
  });

  mocks.openExternalSqlFile.mockImplementation((connectionId: string, database: string, path: string, sql: string, _version?: unknown, _catalog?: string, schema?: string) => {
    const id = `tab-${++tabCounter}`;
    mocks.tabs.push({ id, mode: "query", connectionId, database, schema, externalSqlPath: path, sql });
    mocks.activeTabId = id;
    return id;
  });
  mocks.createTab.mockImplementation((connectionId: string, database: string, title?: string, mode = "query", schema?: string, sql?: string) => {
    const id = `tab-${++tabCounter}`;
    mocks.tabs.push({ id, mode, connectionId, database, schema, title, sql });
    mocks.activeTabId = id;
    return id;
  });
  mocks.executeCurrentSql.mockImplementation(async (_sql: string, options?: { tabId?: string }) => {
    const tab = mocks.tabs.find((item) => item.id === options?.tabId);
    if (tab) {
      tab.result = { columns: ["id"], rows: [[1]], affected_rows: 1, execution_time_ms: 8 };
    }
    return true;
  });
});

afterEach(() => {
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
});

describe("SqlFileExecutionDialog GaussDB database creation", () => {
  const statement = 'CREATE DATABASE "Sales; Q1";';
  const sql = `CREATE DATABASE "Sales; Q1" DBCOMPATIBILITY = 'MYSQL';`;

  function modePicker() {
    return root!.querySelector("[data-gaussdb-create-mode]")!.closest<HTMLElement>("[data-select-value]")!;
  }

  async function openDatabaseForm(mode = "MYSQL") {
    mocks.connections = reactive([
      { id: "gauss-1", name: "GaussDB", db_type: "gaussdb", driver_profile: "gaussdb", database: "app", host: "local", is_production: true },
      { id: "gauss-2", name: "Other", db_type: "gaussdb", database: "app" },
    ]);
    mocks.buildCreateDatabaseSql.mockResolvedValue(statement);
    mocks.executeQuery.mockResolvedValue({ rows: [], columns: [] });
    mountDialog({ prefillConnectionId: "gauss-1" });
    await flush();
    root!.querySelector<HTMLButtonElement>("[data-sql-file-new-database]")!.click();
    await nextTick();
    const input = root!.querySelector<HTMLInputElement>("[data-sql-file-new-database-form] input")!;
    input.value = "Sales; Q1";
    input.dispatchEvent(new Event("input"));
    if (mode) modePicker().querySelector<HTMLElement>(`[data-select-item="${mode}"]`)!.click();
    await nextTick();
    expect(modePicker().dataset.selectValue).toBe(mode || "default");
    return findButton("sqlFile.newDatabaseCreate");
  }

  it("clears the compatibility selection on connection change and builds the default SQL for the new target", async () => {
    const create = await openDatabaseForm();
    root!.querySelector<HTMLElement>('[data-sql-file-connection] [data-select-item="gauss-2"]')!.click();
    await flush();
    expect(modePicker().dataset.selectValue).toBe("default");
    create.click();
    await flush();
    expect(mocks.requestConfirmation).not.toHaveBeenCalled();
    expect(mocks.executeQuery.mock.calls).toEqual([["gauss-2", "", statement]]);
  });

  it("keeps the selected mode across database info refreshes and executes only the confirmed SQL", async () => {
    const create = await openDatabaseForm();
    mocks.ensureConnected.mockImplementationOnce(async () => {
      mocks.connectionRevision++;
      mocks.connections[0] = { ...mocks.connections[0]!, database_info: { productName: "GaussDB" } };
    });
    mocks.requestConfirmation.mockResolvedValueOnce(false);
    create.click();
    await flush();
    expect(mocks.requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ sql, connectionName: "GaussDB", database: "" }));
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(mocks.ensureVisibleDatabase).not.toHaveBeenCalled();
    expect(modePicker().dataset.selectValue).toBe("MYSQL");

    mocks.requestConfirmation.mockImplementationOnce(async () => {
      mocks.connections[0] = { ...mocks.connections[0]!, database_info: { productVersion: "2" } };
      return true;
    });
    mocks.fetchSqlFileTargetOptions.mockResolvedValueOnce(["app", "Sales; Q1"]);
    create.click();
    await flush();
    expect(mocks.requestConfirmation).toHaveBeenCalledTimes(2);
    expect(mocks.requestConfirmation).toHaveBeenLastCalledWith(expect.objectContaining({ sql }));
    expect(mocks.executeQuery.mock.calls).toEqual([["gauss-1", "", sql]]);
    expect(mocks.ensureVisibleDatabase).toHaveBeenCalledWith("gauss-1", "Sales; Q1");
    expect(mocks.loadDatabases).toHaveBeenCalledWith("gauss-1", { force: true });
    expect(root!.querySelector('[data-select-value="Sales; Q1"]')).not.toBeNull();
    expect(mocks.executeSqlFiles).not.toHaveBeenCalled();
  });

  it("does not build SQL for a different server bound to the same ID during connection", async () => {
    const create = await openDatabaseForm();
    mocks.ensureConnected.mockImplementationOnce(async () => {
      mocks.connections[0]!.host = "other";
    });
    create.click();
    await flush();
    expect(create.disabled).toBe(false);
    expect(mocks.buildCreateDatabaseSql).not.toHaveBeenCalled();
    expect(mocks.requestConfirmation).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it("rejects SQL built before a connection became production", async () => {
    const create = await openDatabaseForm();
    mocks.connections[0]!.is_production = false;
    mocks.buildCreateDatabaseSql.mockImplementationOnce(async () => {
      mocks.connections[0]!.is_production = true;
      return statement;
    });
    create.click();
    await flush();
    expect(mocks.buildCreateDatabaseSql).toHaveBeenCalledOnce();
    expect(mocks.requestConfirmation).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it.each(["connection", "round trip", "server", "production", "session", "mode"])("rejects late approval after the %s changes", async (change) => {
    const create = await openDatabaseForm(change === "mode" || change === "round trip" ? "" : "MYSQL");
    let decide!: (confirmed: boolean) => void;
    mocks.requestConfirmation.mockReturnValueOnce(new Promise<boolean>((resolve) => (decide = resolve)));
    create.click();
    await vi.waitFor(() => expect(mocks.requestConfirmation).toHaveBeenCalledOnce());
    if (change === "connection" || change === "round trip") {
      root!.querySelector<HTMLElement>('[data-sql-file-connection] [data-select-item="gauss-2"]')!.click();
      await nextTick();
      if (change === "round trip") root!.querySelector<HTMLElement>('[data-sql-file-connection] [data-select-item="gauss-1"]')!.click();
    }
    if (change === "server") mocks.connections[0]!.host = "other";
    if (change === "production") mocks.connections[0]!.is_production = false;
    if (change === "session") mocks.connectionRevision++;
    if (change === "mode") modePicker().querySelector<HTMLElement>('[data-select-item="PG"]')!.click();
    decide(true);
    await flush();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(mocks.ensureVisibleDatabase).not.toHaveBeenCalled();
    expect(mocks.loadDatabases).not.toHaveBeenCalled();
    expect(create.disabled).toBe(false);
  });
});

describe("SqlFileExecutionDialog execute in new tabs and per-file target overrides (#14644)", () => {
  it("keeps executeInNewTabs OFF by default and runs queued tabs sequentially with per-file overrides when enabled", async () => {
    mocks.openFileDialog.mockResolvedValue(["/sql/orders.sql", "/sql/metrics.sql"]);
    mocks.previewSqlFile.mockImplementation(async (filePath: string) => ({
      filePath,
      fileName: filePath.split("/").pop()!,
      sizeBytes: 32,
      preview: filePath.endsWith("orders.sql") ? "SELECT * FROM orders;" : "SELECT * FROM metrics;",
      canExecuteWithoutSelectedDatabase: true,
    }));
    mocks.readExternalSqlFileSnapshot.mockImplementation(async (filePath: string) => ({
      content: filePath.endsWith("orders.sql") ? "SELECT * FROM orders;" : "SELECT * FROM metrics;",
      encoding: "utf8",
    }));

    const order: string[] = [];
    mocks.executeCurrentSql.mockImplementation(async (sql: string, options?: { tabId?: string; continueOnError?: boolean }) => {
      order.push(`start:${sql}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      const tab = mocks.tabs.find((item) => item.id === options?.tabId);
      if (tab) tab.result = { columns: ["total"], rows: [[42]], affected_rows: 1, execution_time_ms: 10 };
      order.push(`end:${sql}`);
      return true;
    });

    const { onOpenChange } = mountDialog({ prefillConnectionId: "mysql-1", prefillDatabase: "app" });
    await flush();

    const toggle = root!.querySelector<HTMLInputElement>("[data-sql-file-execute-in-new-tabs]")!;
    expect(toggle.checked).toBe(false);

    findButton("sqlFile.browse").click();
    await flush();

    // Override second file's connection to pg-1, database to reporting, schema to bi.
    const secondConnSelect = root!.querySelector<HTMLElement>('[data-sql-file-item-connection][data-file-path="/sql/metrics.sql"]')!;
    secondConnSelect.querySelector<HTMLElement>('[data-select-item="pg-1"]')!.click();
    await flush();

    const secondDbSelect = root!.querySelector<HTMLElement>('[data-sql-file-item-database][data-file-path="/sql/metrics.sql"]')!;
    secondDbSelect.querySelector<HTMLElement>('[data-select-item="reporting"]')!.click();
    await flush();

    const secondSchemaSelect = root!.querySelector<HTMLElement>('[data-sql-file-item-schema][data-file-path="/sql/metrics.sql"]')!;
    secondSchemaSelect.querySelector<HTMLElement>('[data-select-item="bi"]')!.click();
    await flush();

    // Enable "Execute in new tabs".
    toggle.click();
    await flush();
    expect(toggle.checked).toBe(true);

    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeCurrentSql).toHaveBeenCalledTimes(2));
    await flush();

    expect(mocks.executeSqlFiles).not.toHaveBeenCalled();
    expect(order).toEqual(["start:SELECT * FROM orders;", "end:SELECT * FROM orders;", "start:SELECT * FROM metrics;", "end:SELECT * FROM metrics;"]);
    expect(mocks.openExternalSqlFile).toHaveBeenNthCalledWith(1, "mysql-1", "app", "/sql/orders.sql", "SELECT * FROM orders;", undefined, undefined, undefined, undefined, "utf8");
    expect(mocks.openExternalSqlFile).toHaveBeenNthCalledWith(2, "pg-1", "reporting", "/sql/metrics.sql", "SELECT * FROM metrics;", undefined, undefined, "bi", undefined, "utf8");

    // Clicking "Open tab" focuses the tab and closes the dialog.
    const openTabButtons = root!.querySelectorAll<HTMLButtonElement>("[data-sql-file-open-tab]");
    expect(openTabButtons.length).toBe(2);
    openTabButtons[1]!.click();
    await flush();
    expect(mocks.switchTab).toHaveBeenCalledWith("tab-2");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  function mockBatchFiles(sql = "SELECT 1;") {
    mocks.openFileDialog.mockResolvedValue(["/sql/first.sql", "/sql/second.sql"]);
    mocks.previewSqlFile.mockImplementation(async (filePath: string) => ({
      filePath,
      fileName: filePath.split("/").pop()!,
      sizeBytes: sql.length,
      preview: sql,
      canExecuteWithoutSelectedDatabase: true,
    }));

    mocks.executeSqlFiles.mockImplementation(async (request: { executionId: string }) => {
      const handler = mocks.progressHandlers.get("latest");
      handler?.({
        executionId: request.executionId,
        status: "done",
        statementIndex: 1,
        successCount: 1,
        failureCount: 0,
        affectedRows: 3,
        elapsedMs: 12,
        statementSummary: "",
      });
    });
  }

  it.each(["streaming", "new-tab"])("uses remembered targets for %s execution when the first file switches connections", async (mode) => {
    const first = { connectionId: "pg-1", database: "warehouse", schema: "bi" };
    const second = { connectionId: "pg-1", database: "reporting", schema: "bi" };
    rememberExternalSqlFileTarget("/sql/first.sql", first);
    rememberExternalSqlFileTarget("/sql/second.sql", second);
    const sql = "SELECT * FROM orders;";
    mockBatchFiles(sql);
    mocks.readExternalSqlFileSnapshot.mockResolvedValue({ content: sql, encoding: "utf8" });

    mountDialog();
    await flush();
    expect(root!.querySelector("[data-sql-file-connection]")?.getAttribute("data-select-value")).toBe("mysql-1");
    findButton("sqlFile.browse").click();
    await flush();
    if (mode === "new-tab") {
      root!.querySelector<HTMLInputElement>("[data-sql-file-execute-in-new-tabs]")!.click();
      await flush();
    }
    findButton("sqlFile.execute").click();

    if (mode === "streaming") {
      await vi.waitFor(() => {
        expect(mocks.executeSqlFiles.mock.calls).toEqual([
          [expect.objectContaining(first), ["/sql/first.sql"]],
          [expect.objectContaining(second), ["/sql/second.sql"]],
        ]);
      });
    } else {
      await vi.waitFor(() => expect(mocks.executeCurrentSql).toHaveBeenCalledTimes(2));
      const executedTabs = mocks.executeCurrentSql.mock.calls.map(([, { tabId }]) => mocks.tabs.find((tab) => tab.id === tabId));
      expect(executedTabs).toMatchObject([
        { ...first, externalSqlPath: "/sql/first.sql", schemaQualifiesSql: true },
        { ...second, externalSqlPath: "/sql/second.sql", schemaQualifiesSql: true },
      ]);
    }
  });

  it("drops inherited database and schema overrides on a later manual connection switch", async () => {
    rememberExternalSqlFileTarget("/sql/first.sql", { connectionId: "pg-1", database: "warehouse", schema: "bi" });
    rememberExternalSqlFileTarget("/sql/second.sql", { connectionId: "pg-1", database: "reporting", schema: "public" });
    mockBatchFiles();
    mountDialog();
    await flush();
    findButton("sqlFile.browse").click();
    await flush();
    expect(root!.querySelector('[data-sql-file-item-reset][data-file-path="/sql/second.sql"]')).not.toBeNull();
    root!.querySelector<HTMLElement>('[data-sql-file-connection] [data-select-item="mysql-1"]')!.click();
    await flush();
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "mysql-1", database: "app" }), ["/sql/first.sql", "/sql/second.sql"]));
    expect(mocks.executeSqlFiles.mock.calls[0]![0].schema).toBeUndefined();
  });

  it("supports per-file target override in default in-dialog streaming batch mode and resets overrides", async () => {
    mockBatchFiles();

    mountDialog({ prefillConnectionId: "mysql-1", prefillDatabase: "app" });
    await flush();

    findButton("sqlFile.browse").click();
    await flush();

    // Override second file's database to analytics, verify reset works, then re-apply pg-1.
    const secondDbSelect = root!.querySelector<HTMLElement>('[data-sql-file-item-database][data-file-path="/sql/second.sql"]')!;
    secondDbSelect.querySelector<HTMLElement>('[data-select-item="analytics"]')!.click();
    await flush();
    expect(root!.querySelector('[data-sql-file-item-reset][data-file-path="/sql/second.sql"]')).not.toBeNull();

    root!.querySelector<HTMLButtonElement>('[data-sql-file-item-reset][data-file-path="/sql/second.sql"]')!.click();
    await flush();
    expect(root!.querySelector('[data-sql-file-item-reset][data-file-path="/sql/second.sql"]')).toBeNull();

    // Now override second file to pg-1 / reporting and execute in default streaming mode.
    root!.querySelector<HTMLElement>('[data-sql-file-item-connection][data-file-path="/sql/second.sql"] [data-select-item="pg-1"]')!.click();
    await flush();
    root!.querySelector<HTMLElement>('[data-sql-file-item-database][data-file-path="/sql/second.sql"] [data-select-item="reporting"]')!.click();
    await flush();

    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeSqlFiles).toHaveBeenCalledTimes(2));
    await flush();

    expect(mocks.executeSqlFiles).toHaveBeenNthCalledWith(1, expect.objectContaining({ connectionId: "mysql-1", database: "app" }), ["/sql/first.sql"]);
    expect(mocks.executeSqlFiles).toHaveBeenNthCalledWith(2, expect.objectContaining({ connectionId: "pg-1", database: "reporting" }), ["/sql/second.sql"]);
    expect(mocks.refreshDatabaseTreeNode).toHaveBeenCalledWith("mysql-1", "app");
    expect(mocks.refreshDatabaseTreeNode).toHaveBeenCalledWith("pg-1", "reporting");
  });

  it("blocks connection directives outside the preview before opening a new tab", async () => {
    mocks.openFileDialog.mockResolvedValue(["/sql/routed.sql"]);
    mocks.previewSqlFile.mockResolvedValue({ filePath: "/sql/routed.sql", fileName: "routed.sql", sizeBytes: 64, preview: "SELECT 1;", canExecuteWithoutSelectedDatabase: true });
    mocks.readExternalSqlFileSnapshot.mockResolvedValue({ content: "SELECT 1;\n-- @dbx connection=other\nSELECT 2;", encoding: "utf8" });
    mountDialog({ prefillConnectionId: "mysql-1", prefillDatabase: "app" });
    await flush();
    findButton("sqlFile.browse").click();
    await flush();
    root!.querySelector<HTMLInputElement>("[data-sql-file-execute-in-new-tabs]")!.click();
    await flush();
    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(root!.textContent).toContain("multiDbExecute.scriptRequired"));
    expect(mocks.openExternalSqlFile).not.toHaveBeenCalled();
    expect(mocks.executeCurrentSql).not.toHaveBeenCalled();
  });

  it("stops on first file error when continueOnError is unchecked in new-tab mode", async () => {
    mocks.openFileDialog.mockResolvedValue(["/sql/bad.sql", "/sql/good.sql"]);
    mocks.previewSqlFile.mockImplementation(async (filePath: string) => ({
      filePath,
      fileName: filePath.split("/").pop()!,
      sizeBytes: 15,
      preview: "SELECT 1;",
      canExecuteWithoutSelectedDatabase: true,
    }));
    mocks.readExternalSqlFileSnapshot.mockResolvedValue({ content: "SELECT * FROM missing;", encoding: "utf8" });
    mocks.executeCurrentSql.mockImplementationOnce(async (_sql: string, options?: { tabId?: string }) => {
      const tab = mocks.tabs.find((item) => item.id === options?.tabId);
      if (tab) tab.result = { columns: ["Error"], rows: [["table not found"]], affected_rows: 0, execution_time_ms: 0, execution_error: true };
      return true;
    });

    mountDialog({ prefillConnectionId: "mysql-1", prefillDatabase: "app" });
    await flush();

    findButton("sqlFile.browse").click();
    await flush();

    root!.querySelector<HTMLInputElement>("[data-sql-file-execute-in-new-tabs]")!.click();
    // Uncheck continueOnError.
    const continueCheckbox = Array.from(root!.querySelectorAll("label"))
      .find((el) => el.textContent?.includes("sqlFile.continueOnError"))
      ?.querySelector("input");
    expect(continueCheckbox).toBeTruthy();
    continueCheckbox!.click();
    await flush();

    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeCurrentSql).toHaveBeenCalledTimes(1));
    await flush();

    expect(mocks.openExternalSqlFile).toHaveBeenCalledTimes(1);
    expect(root!.querySelector("[data-sql-file-queue-results]")!.textContent).toContain("sqlFile.queueStatus.error");
    expect(root!.querySelector("[data-sql-file-queue-results]")!.textContent).toContain("sqlFile.queueStatus.skipped");
  });

  it("cancels active tab execution and does not open remaining files when cancelled mid-queue", async () => {
    mocks.openFileDialog.mockResolvedValue(["/sql/slow.sql", "/sql/next.sql"]);
    mocks.previewSqlFile.mockImplementation(async (filePath: string) => ({
      filePath,
      fileName: filePath.split("/").pop()!,
      sizeBytes: 15,
      preview: "SELECT SLEEP(5);",
      canExecuteWithoutSelectedDatabase: true,
    }));
    mocks.readExternalSqlFileSnapshot.mockResolvedValue({ content: "SELECT SLEEP(5);", encoding: "utf8" });

    let finishSlow: (() => void) | undefined;
    mocks.executeCurrentSql.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishSlow = () => resolve(false);
        }),
    );

    mountDialog({ prefillConnectionId: "mysql-1", prefillDatabase: "app" });
    await flush();

    findButton("sqlFile.browse").click();
    await flush();

    root!.querySelector<HTMLInputElement>("[data-sql-file-execute-in-new-tabs]")!.click();
    await flush();

    findButton("sqlFile.execute").click();
    await vi.waitFor(() => expect(mocks.executeCurrentSql).toHaveBeenCalledTimes(1));

    findButton("sqlFile.cancel").click();
    await vi.waitFor(() => expect(mocks.cancelTabExecution).toHaveBeenCalledWith("tab-1"));
    finishSlow?.();
    await flush();

    expect(mocks.openExternalSqlFile).toHaveBeenCalledTimes(1);
    expect(root!.querySelector("[data-sql-file-queue-results]")!.textContent).toContain("sqlFile.queueStatus.cancelled");
  });

  it("enforces large-batch confirmation, read-only guard, production guard, dangerous-SQL guard, and disables archive files", async () => {
    const confirmSpy = vi.fn(() => false);
    const previousConfirm = window.confirm;
    window.confirm = confirmSpy;
    try {
      const sixteenFiles = Array.from({ length: 16 }, (_, idx) => `/sql/q${idx + 1}.sql`);
      mocks.openFileDialog.mockResolvedValueOnce(sixteenFiles);
      mocks.previewSqlFile.mockImplementation(async (filePath: string) => ({
        filePath,
        fileName: filePath.split("/").pop()!,
        sizeBytes: 12,
        preview: "SELECT 1;",
        canExecuteWithoutSelectedDatabase: true,
      }));

      mountDialog({ prefillConnectionId: "mysql-1", prefillDatabase: "app" });
      await flush();

      findButton("sqlFile.browse").click();
      await flush();

      root!.querySelector<HTMLInputElement>("[data-sql-file-execute-in-new-tabs]")!.click();
      await flush();
      expect(root!.textContent).toContain("sqlFile.largeNewTabsWarning");

      findButton("sqlFile.execute").click();
      await flush();
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(mocks.openExternalSqlFile).not.toHaveBeenCalled();

      // Archive file disables executeInNewTabs.
      mocks.openFileDialog.mockResolvedValueOnce(["/sql/backup.sql.gz"]);
      mocks.previewSqlFile.mockResolvedValueOnce({
        filePath: "/sql/backup.sql.gz",
        fileName: "backup.sql.gz",
        sizeBytes: 100,
        preview: "SELECT 1;",
        canExecuteWithoutSelectedDatabase: true,
      });
      findButton("sqlFile.browse").click();
      await flush();
      const toggle = root!.querySelector<HTMLInputElement>("[data-sql-file-execute-in-new-tabs]")!;
      expect(toggle.disabled).toBe(true);
      expect(toggle.checked).toBe(false);

      // Read-only + production + dangerous SQL guards on a mutation SQL file.
      mocks.connections[0]!.read_only = true;
      mocks.connections[0]!.is_production = true;
      mocks.ensureReadOnlyWriteAccess.mockResolvedValueOnce(false);
      mocks.openFileDialog.mockResolvedValueOnce(["/sql/cleanup.sql"]);
      mocks.previewSqlFile.mockResolvedValueOnce({
        filePath: "/sql/cleanup.sql",
        fileName: "cleanup.sql",
        sizeBytes: 25,
        preview: "DELETE FROM users;",
        canExecuteWithoutSelectedDatabase: true,
      });
      mocks.readExternalSqlFileSnapshot.mockResolvedValueOnce({ content: "DELETE FROM users;", encoding: "utf8" });

      findButton("sqlFile.browse").click();
      await flush();
      toggle.click();
      await flush();

      findButton("sqlFile.execute").click();
      await vi.waitFor(() => expect(mocks.ensureReadOnlyWriteAccess).toHaveBeenCalled());
      await flush();
      expect(mocks.openExternalSqlFile).not.toHaveBeenCalled();

      // Unlock read-only, then decline production confirmation.
      mocks.connections[0]!.read_only = false;
      mocks.requestConfirmation.mockResolvedValueOnce(false);
      mocks.readExternalSqlFileSnapshot.mockResolvedValueOnce({ content: "DELETE FROM users;", encoding: "utf8" });
      findButton("sqlFile.execute").click();
      await vi.waitFor(() => expect(mocks.requestConfirmation).toHaveBeenCalled());
      await flush();
      expect(mocks.openExternalSqlFile).not.toHaveBeenCalled();

      // Non-production dangerous SQL prompts confirmation when confirmDangerousSqlExecution is enabled.
      mocks.connections[0]!.is_production = false;
      confirmSpy.mockClear();
      confirmSpy.mockReturnValueOnce(false);
      mocks.readExternalSqlFileSnapshot.mockResolvedValueOnce({ content: "DROP TABLE tmp_users;", encoding: "utf8" });
      findButton("sqlFile.execute").click();
      await vi.waitFor(() => expect(confirmSpy).toHaveBeenCalled());
      await flush();
      expect(mocks.openExternalSqlFile).not.toHaveBeenCalled();
    } finally {
      window.confirm = previousConfirm;
    }
  });
});
