// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

const create = 'CREATE TABLE "public"."items" ("id" integer);';
const owner = 'ALTER TABLE "public"."items" OWNER TO "new owner";';
const grant = 'GRANT SELECT ON TABLE "public"."items" TO "CONCURRENTLY";';
const revoke = 'REVOKE INSERT ON TABLE "public"."items" FROM "old role";';
const concurrent = 'CREATE INDEX CONCURRENTLY "items_idx" ON "public"."items" ("id");';
const columns = [{ name: "id", data_type: "integer", is_nullable: false, is_primary_key: false, column_default: null, extra: null }];

vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: vi.fn(async () => undefined) }) }));
vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  getColumns: vi.fn(async () => columns),
  listIndexes: vi.fn(async () => []),
  listConstraints: vi.fn(async () => []),
  listForeignKeys: vi.fn(async () => []),
  listTriggers: vi.fn(async () => []),
  listObjectStatistics: vi.fn(async () => []),
  getTablePartitionStatus: vi.fn(async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false })),
  getTableOwner: vi.fn(async () => "admin"),
  getTableComment: vi.fn(async () => null),
  executeQuery: vi.fn(async () => ({ columns: [], rows: [] })),
  executeBatch: vi.fn(async () => ({ columns: [], rows: [], affected_rows: 0 })),
  buildTableOwnerChangeSql: vi.fn(async ({ owner: next, originalOwner }: { owner: string; originalOwner: string }) => ({ statements: next && next !== originalOwner ? [owner] : [], warnings: [] })),
  buildTablePartitionOperationSql: vi.fn(async () => ({ statements: ['ALTER TABLE "public"."items" DETACH PARTITION "archive"."items_2025" CONCURRENTLY;'], warnings: [] })),
  buildCreateTableSql: vi.fn(async () => ({ statements: [create], warnings: [] })),
  buildTableStructureChangeSql: vi.fn(async () => ({ statements: [], warnings: [] })),
}));
vi.mock("@/lib/metadata/objectMetadataCache", async (original) => ({
  ...(await original<typeof import("@/lib/metadata/objectMetadataCache")>()),
  loadObjectMetadataFacet: async (_request: unknown, _facet: string, load: () => Promise<unknown>) => ({ value: await load(), cacheStatus: "remote" }),
}));

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function mountEditor(creating = false, detaching = false) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const host = document.createElement("div");
  document.body.append(host);
  const draft: TableStructureEditorDraft = {
    activeTab: "columns",
    initialized: true,
    newTableName: creating ? "items" : "",
    tableComment: "",
    originalTableComment: "",
    tableOwner: creating ? "new owner" : "admin",
    originalTableOwner: creating ? "" : "admin",
    tableGrants: [
      { role: "CONCURRENTLY", action: "GRANT", privileges: ["SELECT"] },
      { role: "old role", action: "REVOKE", privileges: ["INSERT"] },
    ],
    columns: createColumnDrafts(columns, "postgres"),
    partitionOperations: detaching ? [{ id: "detach", kind: "detach", parentSchema: "public", parentTable: "items", schema: "archive", name: "items_2025", concurrently: true }] : [],
    indexes: [],
    foreignKeys: [],
    triggers: [],
    loadedMetadataFacets: ["columns", "indexes", "comment", "owner"],
  };
  const editor = ref<InstanceType<typeof TableStructureEditor>>();
  const update = vi.fn();
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { ref: editor, connectionId: "conn", database: "db", schema: "public", tableName: creating ? "" : "items", draft, "onUpdate:draft": update })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "conn", name: "Local", db_type: "postgres", database: "db" } as ConnectionConfig];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  app.mount(host);
  cleanup.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.advanceTimersByTimeAsync(350);
  expect(api.buildTableOwnerChangeSql).toHaveBeenCalled();
  await nextTick();
  return { host, update, apply: () => editor.value!.applyChanges() };
}

it("creates the table before granting and revoking, transfers ownership last and executes atomically", async () => {
  const editor = await mountEditor(true);
  expect(api.buildTableOwnerChangeSql).toHaveBeenCalledWith(expect.objectContaining({ owner: "new owner", tableName: "items", schema: "public" }));
  expect(await editor.apply()).toBe(true);
  expect(api.executeBatch).toHaveBeenCalledExactlyOnceWith("conn", "db", ['CREATE TABLE "items" ("id" integer);', grant, revoke, owner], "public", expect.anything(), true);
});

it("discards grants and revokes on refresh without replaying them on save", async () => {
  const editor = await mountEditor();
  expect(editor.host.querySelectorAll("fieldset select")).toHaveLength(2);
  editor.host.querySelector<HTMLButtonElement>("[data-refresh-structure-shortcut]")!.click();
  await vi.waitFor(() => expect(editor.host.querySelectorAll("fieldset select")).toHaveLength(0));
  await vi.waitFor(() => expect(editor.update.mock.lastCall?.[0]).toMatchObject({ tableGrants: [] }));
  expect(await editor.apply()).toBe(false);
  expect(api.executeBatch).not.toHaveBeenCalled();
});

it("blocks a concurrent index build and explains why the grant changes must be saved separately", async () => {
  vi.mocked(api.buildTableStructureChangeSql).mockResolvedValueOnce({ statements: [concurrent], warnings: [] });
  const editor = await mountEditor();
  expect(await editor.apply()).toBe(false);
  await nextTick();
  expect(editor.host.textContent).toContain(i18n.global.t("structureEditor.concurrentTableAccessConflict"));
  expect(api.executeBatch).not.toHaveBeenCalled();
});

it("blocks a concurrent partition detach before submitting a transaction with grants", async () => {
  const editor = await mountEditor(false, true);
  expect(api.buildTablePartitionOperationSql).toHaveBeenCalledWith(expect.objectContaining({ operations: [expect.objectContaining({ kind: "detach", concurrently: true })] }));
  expect(await editor.apply()).toBe(false);
  await nextTick();
  expect(editor.host.textContent).toContain(i18n.global.t("structureEditor.concurrentTableAccessConflict"));
  expect(api.executeBatch).not.toHaveBeenCalled();
});
