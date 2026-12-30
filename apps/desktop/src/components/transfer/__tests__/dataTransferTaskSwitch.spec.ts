// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, ref, type App, type ComponentPublicInstance } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import type { ConnectionConfig, TransferTask } from "@/types/database";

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
  fetchNamespaceOptionsForConnection: async () => {
    const deferred = databaseOptionRequests.shift();
    return deferred ? await new Promise<string[]>(deferred) : ["spxtdb1", "spxtdb2", "spxtdb6"];
  },
}));

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listSchemas: (_connectionId: string, database: string) =>
    new Promise<string[]>((resolve) => {
      schemaRequests.push({
        database,
        release: () => resolve(["public", "ld"]),
      });
    }),
  listTables: async (_connectionId: string, _database: string, schema: string) => (schema === "ld" ? ["tbq_cx_list_result", "other"] : ["addr_resource_rela"]).map((name) => ({ name, table_type: "BASE TABLE" })),
  listObjects: async () => [],
  getColumns: vi.fn(async () => [{ name: "id", is_primary_key: true, data_type: "int" }]),
  prepareDataCompareMissingTarget: vi.fn(),
  prepareDataCompareFromTables: vi.fn(async () => ({ result: { added: [], removed: [], modified: [] }, syncEligible: true })),
  buildDataCompareSyncPlan: vi.fn(async () => ({ syncStatements: [] })),
  loadTransferTaskLibrary: async () => null,
  saveTransferTaskLibrary: async () => undefined,
}));

import { getColumns, prepareDataCompareMissingTarget } from "@/lib/backend/api";
import { useDataCompareConfig } from "@/composables/useDataCompareConfig";
import { getDataCompareSession, startDataCompareSession as startCompare } from "@/composables/useDataCompareSession";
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

const openCompare = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useDataCompareSession", async (original) => {
  const session = await original<typeof import("@/composables/useDataCompareSession")>();
  return { ...session, startDataCompareSession: vi.fn(session.startDataCompareSession) };
});
vi.mock("@/composables/useDialogSources", async (original) => ({ ...(await original<typeof import("@/composables/useDialogSources")>()), openDataCompareSession: openCompare }));

describe("transfer data comparison", () => {
  it("opens a separate comparison for the mapped table without changing the saved task", async () => {
    const state = mountDialog();
    const task = savedTask("compare", "spxtdb1");
    task.config.targetTableNames = { tbq_cx_list_result: "other" };
    task.config.targetTableNameCase = "upper";
    const loading = state.loadTaskIntoForm(task);
    await releaseAll();
    expect(await loading).toBe(true);
    expect(state.canCompareTable("tbq_cx_list_result")).toBe(true);
    const config = useDataCompareConfig();
    const saved = config.createConfig("previous", {
      sourceConnectionId: "pg",
      sourceDatabase: "old",
      sourceSchema: "public",
      selectedSourceTables: ["customers"],
      targetConnectionId: "pg",
      targetDatabase: "old_target",
      targetSchema: "public",
      targetTable: "customers",
      detailPreviewLimit: "100",
      keyColumnsByTable: {},
      globalIgnoredColumns: [],
      ignoredColumnsByTable: {},
    });
    expect(config.activeConfigId.value).toBe(saved.id);
    state.compareTransferTable("tbq_cx_list_result");
    expect(config.activeConfigId.value).toBe("");
    expect(config.configs.value.find((item) => item.id === saved.id)).toEqual(saved);
    config.deleteConfig(saved.id);
    expect(startCompare).toHaveBeenCalledWith(
      expect.objectContaining({ sourceDatabase: "spxtdb1", targetDatabase: "spxtdb6", sourceSchema: "ld", targetSchema: "ld", selectedSourceTables: ["tbq_cx_list_result"], targetTable: "other" }),
      [{ sourceTable: "tbq_cx_list_result", targetTable: "other" }],
      expect.any(Object),
    );
    expect(openCompare).toHaveBeenCalledWith(expect.any(String));
    expect(state.isConfigDirty).toBe(false);
  });

  it("applies case conversion and excludes filtered, unselected and structure-only tables", async () => {
    const state = mountDialog();
    const task = savedTask("compare", "spxtdb1");
    task.config.targetTableNameCase = "upper";
    const loading = state.loadTaskIntoForm(task);
    await releaseAll();
    await loading;
    vi.mocked(startCompare).mockClear();
    state.compareTransferTable("tbq_cx_list_result");
    expect(startCompare).toHaveBeenCalledWith(expect.any(Object), [{ sourceTable: "tbq_cx_list_result", targetTable: "TBQ_CX_LIST_RESULT" }], expect.any(Object));
    state.compareTransferTable("other");
    state.targetColumnNameCase = "upper";
    expect(state.canCompareTable("tbq_cx_list_result")).toBe(false);
    state.targetColumnNameCase = "preserve";
    state.sourceCatalog = "external";
    expect(state.canCompareTable("tbq_cx_list_result")).toBe(false);
    state.sourceCatalog = "";
    state.targetCatalog = "external";
    expect(state.canCompareTable("tbq_cx_list_result")).toBe(false);
    state.targetCatalog = "";
    const connection = useConnectionStore().connections[0]!;
    connection.db_type = "mongodb";
    expect(state.canCompareTable("tbq_cx_list_result")).toBe(false);
    connection.db_type = "postgres";
    expect(state.canCompareTable("tbq_cx_list_result")).toBe(true);
    state.tableFilters = { tbq_cx_list_result: "id > 5" };
    state.compareTransferTable("tbq_cx_list_result");
    state.tableFilters = {};
    state.transferContent = "structureOnly";
    state.compareTransferTable("tbq_cx_list_result");
    expect(startCompare).toHaveBeenCalledOnce();
  });

  it("does not plan a table creation if the mapped target is missing", async () => {
    const state = mountDialog();
    const task = savedTask("missing", "spxtdb1");
    task.config.targetTableNames = { tbq_cx_list_result: "missing" };
    const loading = state.loadTaskIntoForm(task);
    await releaseAll();
    await loading;
    vi.mocked(getColumns)
      .mockResolvedValueOnce([{ name: "id", data_type: "int", is_primary_key: true, is_nullable: false, column_default: null, extra: null }])
      .mockRejectedValueOnce(new Error("table not found"));
    state.compareTransferTable("tbq_cx_list_result");
    const session = getDataCompareSession(openCompare.mock.calls.at(-1)?.[0]);
    await vi.waitFor(() => expect(session?.batchResults[0]?.status).toBe("error"));
    expect(session?.batchResults[0]?.error).toContain("table not found");
    expect(prepareDataCompareMissingTarget).not.toHaveBeenCalled();
    expect(session?.syncPlan.syncStatements).toEqual([]);
  });
});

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
