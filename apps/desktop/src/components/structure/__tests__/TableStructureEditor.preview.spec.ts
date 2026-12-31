// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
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
  getTableOwner: vi.fn(async () => null),
  buildTableStructureChangeSql: vi.fn(async () => ({ statements: [], warnings: [] })),
  executeQuery: vi.fn(async () => ({ columns: [], rows: [] })),
  buildTableSelectSql: vi.fn(async () => 'SELECT * FROM "app"."order items" LIMIT 50'),
  executeMulti: vi.fn(async () => [{ columns: ["name"], rows: [["physical value"]], affected_rows: 0, execution_time_ms: 1 }]),
  cancelQuery: vi.fn(async () => true),
  closeQuerySession: vi.fn(async () => true),
}));
vi.mock("@/lib/metadata/objectMetadataCache", async (original) => ({
  ...(await original<typeof import("@/lib/metadata/objectMetadataCache")>()),
  loadObjectMetadataFacet: async (_request: unknown, _facet: string, load: () => Promise<unknown>) => ({ value: await load(), cacheStatus: "remote" }),
}));
vi.mock("@/components/grid/DataGrid.vue", () => ({
  default: {
    props: ["result", "editable", "databaseActionsDisabled", "queryDisplaySourceColumns"],
    template: '<div data-test="preview-grid" :data-readonly="!editable && databaseActionsDisabled" :data-table="queryDisplaySourceColumns[0].tableName" :data-schema="queryDisplaySourceColumns[0].schema">{{result.rows[0]?.[0]}}</div>',
  },
}));

afterEach(() => vi.clearAllMocks());

async function mountEditor(table = "order items", dbType: "postgres" | "sqlite" | "sqlserver" = "postgres", schema = dbType === "sqlite" ? "" : "app") {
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
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "conn", database: "sales", schema: schema || undefined, tableName: tableName.value, draft, onViewData: viewData })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "conn", name: "Local", db_type: dbType, database: "sales" } as ConnectionConfig];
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

it("cancels the outgoing query and closes a late cursor without previewing a different table", async () => {
  let complete!: (result: Awaited<ReturnType<typeof api.executeMulti>>) => void;
  vi.mocked(api.executeMulti).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const editor = await mountEditor();
  try {
    await editor.select(editor.preview());
    await vi.waitFor(() => expect(api.executeMulti).toHaveBeenCalledOnce());
    const executionId = vi.mocked(api.executeMulti).mock.calls[0]![4];
    expect(editor.host.querySelector<HTMLButtonElement>("[data-structure-preview-refresh]")?.disabled).toBe(true);
    editor.tableName.value = "another_table";
    await vi.waitFor(() => expect(api.cancelQuery).toHaveBeenCalledExactlyOnceWith(executionId));
    complete([{ columns: ["name"], rows: [["stale"]], session_id: "cursor", execution_time_ms: 1, affected_rows: 0 }]);
    await vi.waitFor(() => expect(api.closeQuerySession).toHaveBeenCalledExactlyOnceWith("conn", "sales", "cursor"));
    expect(editor.host.textContent).not.toContain("stale");
    expect(api.executeMulti).toHaveBeenCalledOnce();
  } finally {
    editor.dispose();
  }
});

it("does not dispatch a prepared query when the preview is closed while preparing SQL", async () => {
  let complete!: (sql: string) => void;
  vi.mocked(api.buildTableSelectSql).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const editor = await mountEditor();
  try {
    const columns = editor.host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    await editor.select(editor.preview());
    await vi.waitFor(() => expect(api.buildTableSelectSql).toHaveBeenCalledOnce());
    await editor.select(columns);
    complete("SELECT 1");
    await nextTick();
    expect(api.executeMulti).not.toHaveBeenCalled();
    expect(api.cancelQuery).not.toHaveBeenCalled();
  } finally {
    editor.dispose();
  }
});

it("reports permission errors without replay and retries only on an explicit refresh", async () => {
  vi.mocked(api.executeMulti).mockResolvedValueOnce([{ columns: ["Error"], rows: [["permission denied"]], execution_error: true, execution_time_ms: 1, affected_rows: 0 }]);
  const editor = await mountEditor();
  try {
    await editor.select(editor.preview());
    await vi.waitFor(() => expect(editor.host.querySelector('[role="alert"]')?.textContent).toContain("permission denied"));
    expect(api.executeMulti).toHaveBeenCalledOnce();
    editor.host.querySelector<HTMLButtonElement>("[data-structure-preview-refresh]")!.click();
    await vi.waitFor(() => expect(editor.host.textContent).toContain("physical value"));
    expect(editor.host.querySelector('[role="alert"]')).toBeNull();
    expect(api.executeMulti).toHaveBeenCalledTimes(2);
  } finally {
    editor.dispose();
  }
});

it("keeps the selected SQLite database qualified when no explicit schema was supplied", async () => {
  const editor = await mountEditor("order items", "sqlite");
  try {
    await editor.select(editor.preview());
    await vi.waitFor(() => expect(api.buildTableSelectSql).toHaveBeenCalledOnce());
    expect(api.buildTableSelectSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "sqlite", database: "sales", schema: "sales", tableName: "order items" }));
  } finally {
    editor.dispose();
  }
});

it.each(["postgres", "sqlserver"] as const)("uses the %s metadata scope and does not mistake the database for a schema", async (type) => {
  for (const schema of ["", "app", "sales"]) {
    const editor = await mountEditor("orders", type, schema);
    try {
      await editor.select(editor.preview());
      const grid = () => editor.host.querySelector<HTMLElement>('[data-test="preview-grid"]');
      await vi.waitFor(() => expect(grid()).toBeTruthy());
      expect(vi.mocked(api.buildTableSelectSql).mock.lastCall![0].schema || "").toBe(schema);
      expect(vi.mocked(api.executeMulti).mock.lastCall![3] || "").toBe(schema);
      expect(grid()?.dataset.schema || "").toBe(schema);
    } finally {
      editor.dispose();
    }
  }
});

it.each(["postgres", "sqlserver"] as const)("protects a masked column when the %s search path resolves the schema on the server", async (type) => {
  const editor = await mountEditor("orders", type, "");
  try {
    const settings = useSettingsStore().editorSettings;
    settings.columnFormatters["conn::sales::app::orders::name"] = { kind: "mask", prefix: 1, suffix: 1 };
    await editor.select(editor.preview());
    const grid = () => editor.host.querySelector<HTMLElement>('[data-test="preview-grid"]');
    await vi.waitFor(() => expect(grid()).toBeTruthy());
    expect(grid()?.textContent).toBe("****");
    delete settings.columnFormatters["conn::sales::app::orders::name"];
    settings.columnFormatters["conn::archive::app::orders::name"] = { kind: "mask", prefix: 1, suffix: 1 };
    await nextTick();
    expect(grid()?.textContent).toBe("physical value");
    expect(api.executeMulti).toHaveBeenCalledOnce();
  } finally {
    editor.dispose();
  }
});
