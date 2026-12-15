// @vitest-environment happy-dom
import { createApp, defineComponent, h, markRaw, nextTick, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { useDataGridEditor } from "@/composables/useDataGridEditor";
import type { ColumnInfo, QueryResult } from "@/types/database";
import { saveVirtualRowIdentifier } from "@/lib/table/virtualRowIdentifier";

const mocks = vi.hoisted(() => ({ prepare: vi.fn(), execute: vi.fn(), toast: vi.fn() }));
let editor: ReturnType<typeof useDataGridEditor>;
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  prepareDataGridSave: mocks.prepare,
  executeBatch: mocks.execute,
  saveEditorSettings: vi.fn().mockResolvedValue(undefined),
  getTablePartitionStatus: vi.fn().mockResolvedValue(null),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
  getTableComment: vi.fn().mockResolvedValue(null),
  executeQuery: vi.fn().mockResolvedValue({ columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 }),
  unlockConnectionWrites: vi.fn(),
  lockConnectionWrites: vi.fn(),
  connectionWriteUnlockState: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/stores/historyStore", () => ({ useHistoryStore: () => ({ add: vi.fn() }) }));
vi.mock("@/composables/useDataGridEditor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridEditor")>();
  return {
    ...actual,
    useDataGridEditor: (...args: Parameters<typeof actual.useDataGridEditor>) => {
      editor = actual.useDataGridEditor(...args);
      return editor;
    },
  };
});
vi.mock("@/composables/useDataGridColumnResize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridColumnResize")>();
  const { ref } = await import("vue");
  return {
    ...actual,
    useDataGridColumnResize: () => ({
      initColumnWidths: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      renderedColumnWidths: ref([120]),
      totalWidth: ref(120),
      columnVars: ref({ "--total-w": "120px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
async function settle() {
  for (let i = 0; i < 8; i++) {
    await nextTick();
    await Promise.resolve();
  }
}
function column(name: string, isPrimaryKey = false): ColumnInfo {
  return { name, data_type: "varchar", is_nullable: !isPrimaryKey, column_default: null, is_primary_key: isPrimaryKey, extra: null };
}
function mountGrid() {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "canvas", infiniteScroll: false, dataGridQuickEntry: false });
  const result = markRaw<QueryResult>({ columns: ["id", "name"], rows: [[1, "Alice"]], affected_rows: 1, execution_time_ms: 1 });
  const rootColumns = [column("id", true), column("name")];
  const paperColumns = [column("id", true), column("isbn"), column("edition")];
  const rootScope = { connectionId: "connection-1", database: "app", tableName: "users" };
  const paperScope = { connectionId: "connection-1", database: "app", tableName: "papers" };
  saveVirtualRowIdentifier(rootScope, ["name"], rootColumns);
  saveVirtualRowIdentifier(paperScope, ["isbn"], paperColumns);
  const state = reactive({
    result,
    tableMeta: {
      database: "app",
      tableName: "users",
      tableType: "TABLE",
      columns: rootColumns,
      primaryKeys: ["id", "name"],
      automaticRowIdentifier: ["id"],
      virtualPrimaryKeys: ["name"],
    },
    joinedWriteTargets: [
      {
        tableMeta: {
          database: "app",
          tableName: "papers",
          tableType: "TABLE",
          columns: paperColumns,
          primaryKeys: ["id", "isbn"],
          automaticRowIdentifier: ["id"],
          virtualPrimaryKeys: ["isbn"],
        },
        sourceColumns: [undefined, undefined],
      },
    ],
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () =>
              h(DataGrid, {
                ...state,
                editable: true,
                context: "results",
                databaseType: "mysql",
                connectionId: "connection-1",
                database: "app",
                sourceColumns: ["id", "name"],
                onReload: vi.fn(),
              }),
          },
        ),
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  return {
    paperScope,
    paperColumns,
    async save() {
      await settle();
      await editor.saveChanges();
      await settle();
    },
  };
}
afterEach(async () => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  await settle();
  localStorage.clear();
});
describe("DataGrid virtual row identifier stale guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request in grid test")));
    mocks.prepare.mockResolvedValue({ statements: ["UPDATE users SET name='Alicia' WHERE id=1"], rollbackStatements: [] });
    mocks.execute.mockResolvedValue({ affected_rows: 1 });
  });
  it("refuses to save when a joined write target's virtual key configuration changed in another tab", async () => {
    const grid = mountGrid();
    await settle();
    saveVirtualRowIdentifier(grid.paperScope, ["isbn", "edition"], grid.paperColumns);
    editor.dirtyRows.value.set(0, new Map([[1, "Alicia"]]));

    await grid.save();

    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(editor.saveError.value).toBe(i18n.global.t("grid.virtualRowIdentifierStale"));
    expect(editor.dirtyRows.value.get(0)?.get(1)).toBe("Alicia");
  });
});
