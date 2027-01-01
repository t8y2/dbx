// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useQueryStore } from "@/stores/queryStore";
import * as api from "@/lib/backend/api";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import { sidebarTreeContextKey, type SidebarTreeContext } from "@/lib/sidebar/sidebarTreeContext";
import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { renameObjectName, renameObjectPreviewSql, showRenameObjectDialog, resetSidebarTreeDialogState } from "@/components/sidebar/sidebarTreeDialogState";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: async () => [],
  getTableOwner: async () => "sales",
  loadSchemaCache: async () => null,
  deleteSchemaCachePrefix: vi.fn(async () => {}),
  saveSchemaCache: async () => {},
  getTablePartitionStatus: async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false }),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
  buildRenameObjectSql: vi.fn(async () => 'ALTER TABLE "sales"."Orders" RENAME TO "Orders 2";'),
  executeQuery: vi.fn(async () => ({ columns: [], rows: [] })),
}));

async function mountEditor() {
  vi.clearAllMocks();
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "conn", name: "Local", db_type: "postgres", database: "db" } as ConnectionConfig];
  store.connectedIds.add("conn");
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(store, "refreshObjectListTreeNode").mockResolvedValue(undefined);
  const query = useQueryStore(pinia);
  const other = query.openTableStructure("conn", "db", "audit", "Orders");
  const origin = query.openTableStructure("conn", "db", "sales", "Orders");
  const tab = query.tabs.find((t) => t.id === origin)!;
  const draft: TableStructureEditorDraft = {
    activeTab: "columns",
    initialized: true,
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: createColumnDrafts([{ name: "id", data_type: "integer", is_nullable: false, is_primary_key: true, column_default: null, extra: null }], "postgres"),
    indexes: [],
    foreignKeys: [],
    triggers: [],
    loadedMetadataFacets: ["columns", "indexes", "comment"],
  };
  const node = { id: "other", connectionId: "conn", database: "db", schema: "audit", label: "Orders", type: "table" as const };
  const onOpenDialogController = vi.fn();
  const host = document.createElement("div");
  const app = createApp({ render: () => h(TooltipProvider, null, () => [h(SidebarTreeRuntimeHost, { node, depth: 0, onOpenDialogController }), h(TableStructureEditor, { connectionId: "conn", database: "db", schema: "sales", tableName: "Orders", originTabId: origin, draft })]) });
  app
    .use(pinia)
    .use(i18n)
    .provide(sidebarTreeContextKey, {} as SidebarTreeContext);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    resetSidebarTreeDialogState();
  });
  const button = () => host.querySelector<HTMLButtonElement>("[data-rename-structure-table]")!;
  await vi.waitFor(() => expect(button()?.disabled).toBe(false));
  expect(vi.mocked(api.executeQuery).mock.calls.every(([, , sql]) => sql.startsWith("SELECT"))).toBe(true);
  vi.mocked(api.executeQuery).mockClear();
  async function preview() {
    button().click();
    expect(showRenameObjectDialog.value).toBe(true);
    expect(renameObjectName.value).toBe("Orders");
    renameObjectName.value = "Orders 2";
    await vi.waitFor(() => expect(renameObjectPreviewSql.value).toContain('"sales"."Orders"'));
    expect(api.buildRenameObjectSql).toHaveBeenCalledWith(expect.objectContaining({ oldName: "Orders", newName: "Orders 2", schema: "sales", objectType: "TABLE" }));
    expect(api.executeQuery).not.toHaveBeenCalled();
  }
  return { store, host, button, preview, tab, safety: useProductionSafetyStore(pinia), other: query.tabs.find((t) => t.id === other)!, confirm: () => onOpenDialogController.mock.lastCall![0].confirmRenameObject() };
}

it("uses the editor's schema rather than the selected sidebar node and follows the successful rename", async () => {
  const { preview, confirm, tab, other } = await mountEditor();
  await preview();
  await confirm();
  expect(api.executeQuery).toHaveBeenCalledExactlyOnceWith("conn", "db", 'ALTER TABLE "sales"."Orders" RENAME TO "Orders 2";', "sales", undefined, expect.anything());
  expect(tab.structureTableName).toBe("Orders 2");
  expect(tab.title).toContain("Orders 2");
  expect(other.structureTableName).toBe("Orders");
  expect(api.deleteSchemaCachePrefix).toHaveBeenCalledWith(expect.stringContaining(":sales:Orders:"));
  expect(api.deleteSchemaCachePrefix).toHaveBeenCalledWith(expect.stringContaining(":sales:Orders%202:"));
});

it("preserves the old name on cancel and on a failed statement", async () => {
  const { preview, confirm, tab } = await mountEditor();
  await preview();
  showRenameObjectDialog.value = false;
  await nextTick();
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(tab.structureTableName).toBe("Orders");
  await preview();
  vi.mocked(api.executeQuery).mockRejectedValueOnce(new Error("already exists"));
  await confirm();
  expect(api.executeQuery).toHaveBeenCalledTimes(1);
  expect(tab.structureTableName).toBe("Orders");
  expect(showRenameObjectDialog.value).toBe(true);
});

it("blocks unsaved edits and rechecks read-only status before dispatch", async () => {
  const { host, button, preview, confirm, store, tab } = await mountEditor();
  const input = host.querySelector<HTMLInputElement>("[data-table-comment-input]")!;
  input.value = "draft";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  expect(button().disabled).toBe(true);
  input.value = "";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  await preview();
  store.connections[0]!.read_only = true;
  await confirm();
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(tab.structureTableName).toBe("Orders");
});

it("sends no SQL on production cancellation or a target change during review", async () => {
  const { store, safety, tab, preview, confirm } = await mountEditor();
  store.connections[0]!.production_databases = ["db"];
  await preview();
  const cancelled = confirm();
  await vi.waitFor(() => expect(safety.pending?.sql).toContain('"sales"."Orders"'));
  safety.cancel();
  await cancelled;
  expect(api.executeQuery).not.toHaveBeenCalled();

  const pending = confirm();
  await vi.waitFor(() => expect(safety.pending?.database).toBe("db"));
  tab.schema = "audit";
  safety.confirm();
  await pending;
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(tab.structureTableName).toBe("Orders");
});

it("ignores a repeated confirmation and stops when the proposed name changes while connecting", async () => {
  const { preview, confirm, store, tab } = await mountEditor();
  await preview();
  let finish!: () => void;
  vi.mocked(store.ensureConnected).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const pending = confirm();
  await confirm();
  renameObjectName.value = "Other";
  finish();
  await pending;
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(tab.structureTableName).toBe("Orders");
});
