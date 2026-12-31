// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import { TABLE_DATA_RESULT_MAX_BYTES } from "@/lib/dataGrid/dataGridLargeValues";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  getTablePartitionStatus: vi.fn(async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false })),
  getTableComment: vi.fn(async () => null),
  buildTableSelectSql: vi.fn(async () => 'SELECT * FROM "app"."order items" LIMIT 50'),
  executeMulti: vi.fn(async () => [{ columns: ["name"], rows: [["physical value"]], affected_rows: 0, execution_time_ms: 1 }]),
  cancelQuery: vi.fn(async () => true),
  closeQuerySession: vi.fn(async () => true),
}));
vi.mock("@/components/grid/DataGrid.vue", () => ({
  default: {
    props: ["result", "editable", "databaseActionsDisabled", "queryDisplaySourceColumns"],
    template: '<div data-test="preview-grid" :data-readonly="!editable && databaseActionsDisabled" :data-table="queryDisplaySourceColumns[0].tableName">{{result.rows[0]?.[0]}}</div>',
  },
}));

afterEach(() => vi.clearAllMocks());

async function mountEditor(table = "order items") {
  const host = document.createElement("div");
  document.body.append(host);
  const tableName = ref(table);
  const columns = createColumnDrafts([{ name: "name", data_type: "text", is_nullable: true, is_primary_key: false, column_default: null, extra: null }], "postgres");
  columns[0]!.name = "draft_name";
  const draft: TableStructureEditorDraft = {
    initialized: true,
    activeTab: "columns",
    newTableName: "draft_table",
    tableComment: "",
    originalTableComment: "",
    columns,
    indexes: [],
    foreignKeys: [],
    triggers: [],
    loadedMetadataFacets: ["columns", "indexes", "comment"],
  };
  const viewData = vi.fn();
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "conn", database: "sales", schema: "app", tableName: tableName.value, draft, onViewData: viewData })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "conn", name: "Local", db_type: "postgres", database: "sales" } as ConnectionConfig];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  app.mount(host);
  const preview = () => host.querySelector<HTMLButtonElement>("[data-structure-preview]");
  await vi.waitFor(() => expect(host.querySelector('[role="tab"]')).toBeTruthy());
  return {
    host,
    preview,
    tableName,
    viewData,
    select: async (button: HTMLButtonElement | null) => {
      expect(button).toBeTruthy();
      button!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      await nextTick();
    },
    dispose: () => {
      app.unmount();
      host.remove();
    },
  };
}

it("only requests one bounded page on explicit selection and leaves the pending rename in the structure tab", async () => {
  const editor = await mountEditor();
  try {
    const columns = editor.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    expect(api.executeMulti).not.toHaveBeenCalled();
    await editor.select(editor.preview());
    const grid = () => editor.host.querySelector<HTMLElement>('[data-test="preview-grid"]');
    await vi.waitFor(() => expect(grid()?.textContent).toBe("physical value"));
    expect(api.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "postgres", database: "sales", schema: "app", tableName: "order items", includeDatabaseName: true, limit: 50 }));
    expect(api.executeMulti).toHaveBeenCalledExactlyOnceWith("conn", "sales", 'SELECT * FROM "app"."order items" LIMIT 50', "app", expect.any(String), expect.objectContaining({ maxRows: 50, fetchSize: 50, maxResultBytes: TABLE_DATA_RESULT_MAX_BYTES }));
    expect(grid()?.dataset).toMatchObject({ readonly: "true", table: "order items" });
    expect(editor.viewData).not.toHaveBeenCalled();
    await editor.select(columns);
    await vi.waitFor(() => expect(grid()).toBeNull());
    expect(editor.host.innerHTML).toContain("draft_name");
    editor.host.querySelector<HTMLButtonElement>("[data-structure-view-data]")!.click();
    expect(editor.viewData).toHaveBeenCalledOnce();
  } finally {
    editor.dispose();
  }
});

it("does not offer a database read before the table exists", async () => {
  const editor = await mountEditor("");
  try {
    expect(editor.preview()).toBeNull();
    expect(api.executeMulti).not.toHaveBeenCalled();
  } finally {
    editor.dispose();
  }
});
