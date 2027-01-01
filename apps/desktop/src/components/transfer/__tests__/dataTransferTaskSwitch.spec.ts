// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, ref, type App, type ComponentPublicInstance } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import type { ConnectionConfig, TransferTask } from "@/types/database";
import { listDorisCatalogs, listTables } from "@/lib/backend/api";

const stub = vi.hoisted(() => ({ render: () => null }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: stub,
  DialogContent: stub,
  DialogDescription: stub,
  DialogHeader: stub,
  DialogTitle: stub,
  DialogFooter: stub,
}));
vi.mock("@/components/ui/button", () => ({ Button: stub }));
vi.mock("@/components/ui/input", () => ({ Input: stub }));
vi.mock("@/components/ui/label", () => ({ Label: stub }));
vi.mock("@/components/ui/select", () => ({
  Select: stub,
  SelectContent: stub,
  SelectItem: stub,
  SelectTrigger: stub,
  SelectValue: stub,
}));
vi.mock("@/components/ui/tabs", () => ({
  Tabs: stub,
  TabsContent: stub,
  TabsList: stub,
  TabsTrigger: stub,
}));
vi.mock("@/components/ui/switch", () => ({ Switch: stub }));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", () => ({
  default: stub,
}));
vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({
  default: stub,
}));
vi.mock("@/components/transfer/ObjectSelectionTree.vue", () => ({
  default: stub,
}));
vi.mock("@/components/transfer/TransferTaskTree.vue", () => ({
  default: stub,
}));
vi.mock("@/components/transfer/DataTransferProgressDialog.vue", () => ({
  default: stub,
}));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({
  default: stub,
}));
vi.mock("@/components/editor/SqlPreviewPanel.vue", () => ({ default: stub }));
vi.mock("@/components/diff/SchemaDiffDeployStep.vue", () => ({
  default: stub,
}));

// Each listSchemas call waits until the test releases it, so the response order can be chosen.
const databaseOptionRequests = vi.hoisted(() => [] as Array<((resolve: (values: string[]) => void) => void) | undefined>);
const schemaRequests = vi.hoisted(() => [] as Array<{ database: string; release: () => void }>);

vi.mock("@/composables/useDatabaseOptions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/useDatabaseOptions")>()),
  fetchCatalogNamespaceOptions: async () => ["spxtdb1"],
  fetchNamespaceOptionsForConnection: async () => {
    const deferred = databaseOptionRequests.shift();
    return deferred ? await new Promise<string[]>(deferred) : ["spxtdb1", "spxtdb2", "spxtdb6"];
  },
}));

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listDorisCatalogs: vi.fn(),
  listSchemas: (_connectionId: string, database: string) =>
    new Promise<string[]>((resolve) => {
      schemaRequests.push({
        database,
        release: () => resolve(["public", "ld"]),
      });
    }),
  listTables: vi.fn(async (_connectionId: string, _database: string, schema: string) => (schema === "ld" ? ["tbq_cx_list_result", "other"] : ["addr_resource_rela"]).map((name) => ({ name, table_type: "BASE TABLE" }))),
  listObjects: async () => [],
  loadTransferTaskLibrary: async () => null,
  saveTransferTaskLibrary: async () => undefined,
}));

import DataTransferDialog from "../DataTransferDialog.vue";
import { useConnectionStore } from "@/stores/connectionStore";

let app: App | undefined;

function savedTask(id: string, sourceDatabase: string): TransferTask {
  return {
    id,
    name: id,
    orderIndex: 0,
    createdAt: "",
    updatedAt: "",
    config: {
      sourceConnectionId: "pg",
      sourceDatabase,
      sourceSchema: "ld",
      targetConnectionId: "pg",
      targetDatabase: "spxtdb6",
      targetSchema: "ld",
      objects: { TABLE: ["tbq_cx_list_result"] },
      content: "dataOnly",
      mode: "append",
      dropTargetBeforeCreate: false,
      dropTargetConfirmed: false,
      targetTableNameCase: "preserve",
      quoteTargetColumnNames: true,
      batchSize: 1000,
    },
  };
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function releaseAll() {
  await settle();
  while (schemaRequests.length) {
    schemaRequests.shift()!.release();
    await settle();
  }
}

type DialogState = Record<string, any>;

/** Mounts the dialog with children stubbed and exposes its setup state to drive the form directly. */
function mountDialog(props: Partial<{ open: boolean; prefillConnectionId: string; prefillDatabase: string; prefillTargetConnectionId: string; prefillTargetDatabase: string }> = {}): DialogState {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore(pinia);
  store.connections.push({
    id: "pg",
    name: "pg",
    db_type: "postgres",
    host: "localhost",
    port: 5432,
  } as ConnectionConfig);
  store.ensureConnected = async () => undefined;
  const dialog = ref<ComponentPublicInstance | null>(null);
  app = createApp({
    render: () => h(DataTransferDialog, { ref: dialog, open: false, ...props }),
  });
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      missingWarn: false,
      fallbackWarn: false,
    }),
  );
  app.mount(document.createElement("div"));
  return (dialog.value as unknown as { $: { setupState: DialogState } }).$.setupState;
}

function databaseOption(options: string[], name: string) {
  return options.find((option) => option.includes(name));
}

function formSummary(state: DialogState) {
  return [state.sourceDatabase, state.sourceSchema, state.targetDatabase, state.targetSchema, [...(state.selectedObjects.TABLE ?? [])]];
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  databaseOptionRequests.length = 0;
  schemaRequests.length = 0;
});

describe("DataTransferDialog saved task switching", () => {
  it("does not let a source schema lookup started by a form edit overwrite a saved task loaded meanwhile", async () => {
    const state = mountDialog();
    const loadA = state.loadTaskIntoForm(savedTask("a", "spxtdb1"));
    await releaseAll();
    expect(await loadA).toBe(true);

    // The user picks another source database; its schema lookup is still in flight (slow network).
    state.sourceDatabase = databaseOption(state.sourceDatabases, "spxtdb2");
    await settle();
    const editLookups = schemaRequests.splice(0);
    expect(editLookups.map((request) => request.database)).toEqual(["spxtdb2"]);

    // Before it answers, the user opens saved task B, which uses that same database.
    const loadB = state.loadTaskIntoForm(savedTask("b", "spxtdb2"));
    await releaseAll();
    expect(await loadB).toBe(true);
    const loaded = formSummary(state);
    expect(loaded.slice(1)).toEqual(["ld", databaseOption(state.targetDatabases, "spxtdb6"), "ld", ["tbq_cx_list_result"]]);

    // The late answer used to switch the source schema to its "public" default and drop the selection.
    editLookups[0].release();
    await settle();
    expect(formSummary(state)).toEqual(loaded);
    expect(state.isConfigDirty).toBe(false);
  });

  it("does not let a target schema lookup started by a form edit overwrite a saved task loaded meanwhile", async () => {
    const state = mountDialog();
    const loadA = state.loadTaskIntoForm(savedTask("a", "spxtdb1"));
    await releaseAll();
    expect(await loadA).toBe(true);

    state.targetDatabase = databaseOption(state.targetDatabases, "spxtdb2");
    await settle();
    state.targetDatabase = databaseOption(state.targetDatabases, "spxtdb6");
    await settle();
    const editLookups = schemaRequests.splice(0);
    expect(editLookups.map((request) => request.database)).toEqual(["spxtdb2", "spxtdb6"]);

    const loadB = state.loadTaskIntoForm(savedTask("b", "spxtdb2"));
    await releaseAll();
    expect(await loadB).toBe(true);
    const loaded = formSummary(state);
    expect(loaded[3]).toBe("ld");

    for (const lookup of editLookups) lookup.release();
    await settle();
    expect(formSummary(state)).toEqual(loaded);
    expect(state.isConfigDirty).toBe(false);
  });

  it.each(["source", "target"] as const)("does not let a delayed %s prefill overwrite a saved task", async (side) => {
    let resolvePrefill: ((values: string[]) => void) | undefined;
    if (side === "target") databaseOptionRequests.push(undefined);
    databaseOptionRequests.push((resolve) => {
      resolvePrefill = resolve;
    });
    const state = mountDialog({
      open: true,
      prefillConnectionId: "pg",
      prefillDatabase: "spxtdb1",
      prefillTargetConnectionId: "pg",
      prefillTargetDatabase: "spxtdb1",
    });
    await settle();
    expect(resolvePrefill).toBeTypeOf("function");

    const load = state.loadTaskIntoForm(savedTask("saved", "spxtdb2"));
    await releaseAll();
    expect(await load).toBe(true);
    const loaded = formSummary(state);
    expect(loaded).toEqual([databaseOption(state.sourceDatabases, "spxtdb2"), "ld", databaseOption(state.targetDatabases, "spxtdb6"), "ld", ["tbq_cx_list_result"]]);

    resolvePrefill!(["spxtdb1", "spxtdb2", "spxtdb6"]);
    await releaseAll();
    expect(formSummary(state)).toEqual(loaded);
    expect(state.isConfigDirty).toBe(false);
  });
});

describe("local SQL file export from transfer", () => {
  afterEach(() => localStorage.clear());

  it.each([
    ["doris", "internal", "internal"],
    ["starrocks", "default_catalog", "Internal"],
  ])("allows source table export for a confirmed built-in %s catalog", async (profile, name, type) => {
    const state = mountDialog();
    const store = useConnectionStore();
    store.connections.push({ id: "source", name: "source", db_type: "mysql", driver_profile: profile } as ConnectionConfig);
    vi.mocked(listDorisCatalogs).mockResolvedValueOnce([{ name, catalog_type: type, is_current: true }]);
    const task = savedTask("sql", "spxtdb1");
    task.config.sourceConnectionId = "source";
    task.config.objects = { TABLE: ["addr_resource_rela"] };
    const loading = state.loadTaskIntoForm(task);
    await releaseAll();
    expect(await loading).toBe(true);
    expect(state.sourceCatalog).toBe(name);
    state.saveSqlTables();
    expect(state.hasSavedSqlTables).toBe(true);
    state.openSqlExport();
    expect(store.databaseExportSource).toEqual({ connectionId: "source", database: "spxtdb1", schema: "spxtdb1", objects: [{ objectType: "TABLE", name: "addr_resource_rela" }] });
  });

  it("reloads the same database name when switching from an external to a verified internal catalog", async () => {
    const state = mountDialog({ prefillConnectionId: "source" });
    const store = useConnectionStore();
    store.connections.push({ id: "source", name: "source", db_type: "mysql", driver_profile: "starrocks" } as ConnectionConfig);
    vi.mocked(listDorisCatalogs).mockResolvedValueOnce([
      { name: "archive", catalog_type: "Iceberg", is_current: false },
      { name: "default_catalog", catalog_type: "Internal", is_current: true },
    ]);
    vi.mocked(listTables)
      .mockResolvedValueOnce([{ name: "external_only", table_type: "TABLE" }])
      .mockResolvedValueOnce([{ name: "orders", table_type: "TABLE" }]);
    await state.applyTransferPrefill();
    state.sourceCatalog = "archive";
    await settle();
    expect(state.objectGroups.TABLE).toEqual(["external_only"]);
    state.treeSelection = { TABLE: ["external_only"] };
    expect(state.sqlSelectionKey).toBe("");
    state.sourceCatalog = "default_catalog";
    await settle();
    expect(state.objectGroups.TABLE).toEqual(["orders"]);
    expect(state.selectedTableList).toEqual([]);
    state.treeSelection = { TABLE: ["orders"] };
    state.openSqlExport();
    expect(store.databaseExportSource?.objects).toEqual([{ objectType: "TABLE", name: "orders" }]);
  });

  it("does not fall back to a catalog name when metadata is missing, ambiguous or external", async () => {
    const state = mountDialog();
    const store = useConnectionStore();
    const loading = state.loadTaskIntoForm(savedTask("sql", "spxtdb1"));
    await releaseAll();
    await loading;
    Object.assign(store.connections[0]!, { db_type: "mysql", driver_profile: "doris" });
    expect(state.sqlSelectionKey).toBe("");
    state.sourceCatalog = "internal";
    for (const types of [[], [""], ["Iceberg"], ["internal", "Hive"]]) {
      state.sourceCatalogs = types.map((catalog_type) => ({ name: "internal", catalog_type, is_current: true }));
      expect(state.sqlSelectionKey).toBe("");
      state.openSqlExport();
      expect(store.databaseExportSource).toBeNull();
    }
  });

  it("does not export mixed selections, MongoDB or a connection using MySQL data charset", async () => {
    const state = mountDialog();
    const store = useConnectionStore();
    const loading = state.loadTaskIntoForm(savedTask("sql", "spxtdb1"));
    await releaseAll();
    await loading;
    state.treeSelection = { TABLE: ["other"], VIEW: ["summary"] };
    state.openSqlExport();
    expect(store.databaseExportSource).toBeNull();
    state.treeSelection = { TABLE: ["other"] };
    store.connections[0]!.db_type = "mongodb";
    expect(state.sqlSelectionKey).toBe("");
    Object.assign(store.connections[0]!, { db_type: "mysql", url_params: "dataCharset=GBK" });
    expect(state.sqlSelectionKey).toBe("");
  });

  it("keeps the current selection after a failed save or damaged local data", async () => {
    const state = mountDialog();
    const loading = state.loadTaskIntoForm(savedTask("sql", "spxtdb1"));
    await releaseAll();
    await loading;
    expect(state.canExportSqlTables).toBe(true);
    const write = vi.fn(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    vi.stubGlobal("localStorage", { setItem: write });
    try {
      state.saveSqlTables();
      expect(write).toHaveBeenCalledOnce();
      expect(state.hasSavedSqlTables).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
    localStorage.setItem(state.sqlSelectionKey, "{");
    state.restoreSqlTables();
    expect(state.selectedTableList).toEqual(["tbq_cx_list_result"]);
  });

  it("keeps the source selection by database and schema and opens an exact table export without a target connection", async () => {
    const state = mountDialog();
    const loading = state.loadTaskIntoForm(savedTask("sql", "spxtdb1"));
    await releaseAll();
    await loading;
    state.targetConnectionId = "";
    await settle();
    state.treeSelection = { TABLE: ["other", "tbq_cx_list_result"] };
    state.saveSqlTables();
    state.treeSelection = {};
    state.restoreSqlTables();
    expect(state.selectedTableList).toEqual(["other", "tbq_cx_list_result"]);
    state.openSqlExport();
    expect(useConnectionStore().databaseExportSource).toEqual({
      connectionId: "pg",
      database: "spxtdb1",
      schema: "ld",
      objects: [
        { objectType: "TABLE", name: "other" },
        { objectType: "TABLE", name: "tbq_cx_list_result" },
      ],
    });
    const another = state.loadTaskIntoForm(savedTask("sql2", "spxtdb2"));
    await releaseAll();
    await another;
    expect(state.hasSavedSqlTables).toBe(false);
  });

  it("does not silently export filtered tables or broaden a stale selection", async () => {
    const state = mountDialog();
    const loading = state.loadTaskIntoForm(savedTask("sql", "spxtdb1"));
    await releaseAll();
    await loading;
    state.saveSqlTables();
    state.tableFilters = { tbq_cx_list_result: "id > 1" };
    state.openSqlExport();
    expect(useConnectionStore().databaseExportSource).toBeNull();
    state.objectGroups = { TABLE: ["other"] };
    state.treeSelection = {};
    state.restoreSqlTables();
    expect(state.selectedTableList).toEqual([]);
    state.openSqlExport();
    expect(useConnectionStore().databaseExportSource).toBeNull();
  });
});
