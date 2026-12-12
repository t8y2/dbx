// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, ref, type App, type ComponentPublicInstance } from "vue";
import { createPinia, setActivePinia, type Pinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DatabaseType, QueryResult, QueryResultSourceColumnRef } from "@/types/database";
import type { DataGridTableMeta } from "@/lib/dataGrid/dataGridSql";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";

const mocks = vi.hoisted(() => ({
  copyToClipboard: vi.fn(),
  toast: vi.fn(),
  extractDataGridSelection: vi.fn(),
}));

vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: mocks.copyToClipboard,
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  extractDataGridSelection: mocks.extractDataGridSelection,
}));

vi.mock("@/composables/useDataGridColumnResize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridColumnResize")>();
  const { ref } = await import("vue");
  return {
    ...actual,
    useDataGridColumnResize: () => ({
      initColumnWidths: vi.fn(),
      growColumnWidthsToFitSamples: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      autoFitAllColumns: vi.fn(),
      setColumnWidths: vi.fn(),
      resetColumnWidths: vi.fn(),
      hasUserSizedColumns: ref(false),
      renderedColumnWidths: ref([260, 180]),
      totalWidth: ref(440),
      columnVars: ref({ "--total-w": "440px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const mounted: Array<{ app: App; host: HTMLElement }> = [];

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.resetAllMocks();
});

interface GridSetupState {
  canFormatBinaryColumn: (columnIndex: number) => boolean;
  formatCell: (value: unknown, columnIndex?: number, originalBytes?: number, limitDisplay?: boolean) => string;
  onHeaderContext: (col: string, columnIndex: number) => void;
  gridContextMenuItems: ContextMenuItem[];
  onCellContext: (rowId: number, rowIndex: number, actualColIdx: number, visibleColIdx: number, event?: MouseEvent) => void;
  copyCell: () => Promise<void>;
  copyWithExtractor: (extractor: string) => Promise<boolean>;
  columnHasFormatter: (columnIndex: number) => boolean;
  formatterKeyForColumn: (columnIndex: number) => string | null;
}

async function mountOracleGrid(options?: { pinia?: Pinia; databaseType?: DatabaseType; result?: QueryResult; tableMeta?: DataGridTableMeta; queryDisplaySourceColumns?: Array<QueryResultSourceColumnRef | undefined>; resultColumnTypeLabels?: Array<string | undefined> }) {
  const pinia = options?.pinia ?? createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({ dataGridRenderMode: "dom" });
  const result = ref<QueryResult>(
    markRaw(
      options?.result ?? {
        columns: ["ID", "NAME"],
        column_types: ["RAW", "VARCHAR2"],
        rows: [
          ["0x2aa8e2903ab140c7b5889ced0009e8c1", "Alice"],
          ["0x1234", "ShortRaw"],
          [null, "NullRow"],
        ],
        affected_rows: 0,
        execution_time_ms: 1,
      },
    ),
  );
  const tableMeta: DataGridTableMeta | undefined =
    options && "tableMeta" in options
      ? options.tableMeta
      : {
          database: "ORCL",
          schema: "HR",
          tableName: "USERS",
          columns: [
            { name: "ID", data_type: "RAW(16)", is_nullable: false, is_primary_key: true },
            { name: "NAME", data_type: "VARCHAR2(100)", is_nullable: true, is_primary_key: false },
          ],
          primaryKeys: ["ID"],
        };
  const grid = ref<ComponentPublicInstance>();
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(
          TooltipProvider,
          {},
          {
            default: () =>
              h(DataGrid, {
                ref: grid,
                result: result.value,
                databaseType: options?.databaseType ?? "oracle",
                connectionId: "ora-conn-1",
                database: "ORCL",
                schema: "HR",
                tableMeta,
                queryDisplaySourceColumns: options?.queryDisplaySourceColumns,
                resultColumnTypeLabels: options?.resultColumnTypeLabels,
                context: tableMeta ? "table-data" : "results",
              }),
          },
        ),
    }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  await nextTick();
  const state = (grid.value!.$ as unknown as { setupState: GridSetupState }).setupState;
  return { pinia, settingsStore, result, state, app, host };
}

describe("DataGrid Oracle RAW(16) UUID column formatting", () => {
  it("exposes binary UUID formatting in column context menu, formats 16-byte values, copies UUID, and persists preference", async () => {
    const { pinia, settingsStore, result, state, app, host } = await mountOracleGrid();

    expect(state.canFormatBinaryColumn(0)).toBe(true);
    expect(state.canFormatBinaryColumn(1)).toBe(false);
    expect(state.formatCell(result.value.rows[0][0], 0)).toBe("0x2aa8e2903ab140c7b5889ced0009e8c1");

    // Right-clicking the RAW(16) header exposes the Column formatter submenu with binary UUID options.
    state.onHeaderContext("ID", 0);
    await nextTick();
    const formatterMenu = state.gridContextMenuItems.find((item) => item.children?.some((child) => child.label === i18n.global.t("grid.binaryColumnFormats.binary-uuid")));
    expect(formatterMenu).toBeDefined();
    expect(formatterMenu?.children?.map((child) => child.label)).toContain(i18n.global.t("grid.binaryColumnFormats.binary-uuid"));
    expect(formatterMenu?.children?.map((child) => child.label)).toContain(i18n.global.t("grid.binaryColumnFormats.binary-uuid-swapped"));

    // Non-binary VARCHAR2 header does NOT offer binary UUID submenu options.
    state.onHeaderContext("NAME", 1);
    await nextTick();
    const varcharFormatterMenu = state.gridContextMenuItems.find((item) => item.label === i18n.global.t("grid.columnFormatter"));
    expect(varcharFormatterMenu).toBeDefined();
    expect(varcharFormatterMenu?.children).toBeUndefined();

    // Selecting "Binary as UUID" applies formatting without mutating the underlying row values.
    state.onHeaderContext("ID", 0);
    await nextTick();
    const rawFormatterMenu = state.gridContextMenuItems.find((item) => item.label === i18n.global.t("grid.columnFormatter"));
    const uuidItem = rawFormatterMenu?.children?.find((child) => child.label === i18n.global.t("grid.binaryColumnFormats.binary-uuid"));
    uuidItem?.action?.();
    await nextTick();

    expect(state.columnHasFormatter(0)).toBe(true);
    expect(state.formatCell(result.value.rows[0][0], 0)).toBe("2aa8e290-3ab1-40c7-b588-9ced0009e8c1");
    // Non-16-byte RAW value and NULL remain safely preserved.
    expect(state.formatCell(result.value.rows[1][0], 0)).toBe("0x1234");
    expect(state.formatCell(result.value.rows[2][0], 0)).toBe("NULL");
    expect(result.value.rows[0][0]).toBe("0x2aa8e2903ab140c7b5889ced0009e8c1");

    // Switching to time-swapped UUID updates the displayed value cleanly.
    const swappedItem = rawFormatterMenu?.children?.find((child) => child.label === i18n.global.t("grid.binaryColumnFormats.binary-uuid-swapped"));
    swappedItem?.action?.();
    await nextTick();
    expect(state.formatCell(result.value.rows[0][0], 0)).toBe("3ab140c7-e290-2aa8-b588-9ced0009e8c1");
    uuidItem?.action?.();
    await nextTick();
    expect(state.formatCell(result.value.rows[0][0], 0)).toBe("2aa8e290-3ab1-40c7-b588-9ced0009e8c1");

    // Persistence in settingsStore uses the existing columnFormatters key.
    const key = state.formatterKeyForColumn(0)!;
    expect(settingsStore.editorSettings.columnFormatters[key]).toEqual({ kind: "binary-uuid" });

    // Copying a formatted cell writes the formatted UUID to the clipboard.
    mocks.copyToClipboard.mockResolvedValue(true);
    state.onCellContext(0, 0, 0, 0);
    await nextTick();
    await state.copyCell();
    expect(mocks.copyToClipboard).toHaveBeenCalledWith("2aa8e290-3ab1-40c7-b588-9ced0009e8c1");

    // Remounting the grid restores the persisted UUID formatter automatically.
    app.unmount();
    host.remove();
    const remounted = await mountOracleGrid({ pinia });
    expect(remounted.state.columnHasFormatter(0)).toBe(true);
    expect(remounted.state.formatCell(remounted.result.value.rows[0][0], 0)).toBe("2aa8e290-3ab1-40c7-b588-9ced0009e8c1");

    // Clearing the formatter via the header context menu restores inline hex display.
    remounted.state.onHeaderContext("ID", 0);
    await nextTick();
    const activeMenu = remounted.state.gridContextMenuItems.find((item) => item.label === i18n.global.t("grid.columnFormatter"));
    expect(activeMenu?.children?.find((child) => child.label === i18n.global.t("grid.binaryColumnFormats.binary-uuid"))?.checked).toBe(true);
    const clearItem = activeMenu?.children?.find((child) => child.label === i18n.global.t("grid.clearFormatter"));
    expect(clearItem?.disabled).toBe(false);
    clearItem?.action?.();
    await nextTick();
    expect(remounted.state.columnHasFormatter(0)).toBe(false);
    expect(remounted.state.formatCell(remounted.result.value.rows[0][0], 0)).toBe("0x2aa8e2903ab140c7b5889ced0009e8c1");
  });

  it("supports Oracle query results where column_types reports RAW without (16) and unprefixed uppercase hex", async () => {
    const { state, result } = await mountOracleGrid({
      tableMeta: undefined,
      result: {
        columns: ["USER_UUID", "LABEL"],
        column_types: ["RAW", "VARCHAR2"],
        rows: [
          ["2AA8E2903AB140C7B5889CED0009E8C1", "bare-upper"],
          ["0xdeadbeef", "short-4b"],
        ],
        affected_rows: 0,
        execution_time_ms: 1,
      },
      queryDisplaySourceColumns: [{ database: "ORCL", schema: "HR", tableName: "USERS", sourceColumn: "USER_UUID" }, undefined],
    });

    expect(state.canFormatBinaryColumn(0)).toBe(true);
    expect(state.canFormatBinaryColumn(1)).toBe(false);

    state.onHeaderContext("USER_UUID", 0);
    await nextTick();
    const menu = state.gridContextMenuItems.find((item) => item.label === i18n.global.t("grid.columnFormatter"));
    menu?.children?.find((child) => child.label === i18n.global.t("grid.binaryColumnFormats.binary-uuid"))?.action?.();
    await nextTick();

    expect(state.formatCell(result.value.rows[0][0], 0)).toBe("2aa8e290-3ab1-40c7-b588-9ced0009e8c1");
    expect(state.formatCell(result.value.rows[1][0], 0)).toBe("0xdeadbeef");
  });

  it.each(["oceanbase-oracle", "dameng"] as const)("supports %s RAW(16) columns", async (databaseType) => {
    const { state, result } = await mountOracleGrid({ databaseType });
    expect(state.canFormatBinaryColumn(0)).toBe(true);

    state.onHeaderContext("ID", 0);
    await nextTick();
    const menu = state.gridContextMenuItems.find((item) => item.label === i18n.global.t("grid.columnFormatter"));
    menu?.children?.find((child) => child.label === i18n.global.t("grid.binaryColumnFormats.binary-uuid"))?.action?.();
    await nextTick();

    expect(state.formatCell(result.value.rows[0][0], 0)).toBe("2aa8e290-3ab1-40c7-b588-9ced0009e8c1");
  });

  it("recognizes RAW(16) from enriched resultColumnTypeLabels on multi-table queries", async () => {
    const { state } = await mountOracleGrid({
      tableMeta: undefined,
      result: {
        columns: ["ORDER_UUID", "TITLE"],
        column_types: ["", "VARCHAR2"],
        rows: [["0x2aa8e2903ab140c7b5889ced0009e8c1", "Order #1"]],
        affected_rows: 0,
        execution_time_ms: 1,
      },
      queryDisplaySourceColumns: [{ database: "ORCL", schema: "HR", tableName: "ORDERS", sourceColumn: "ORDER_UUID" }, undefined],
      resultColumnTypeLabels: ["RAW(16)", "VARCHAR2(100)"],
    });

    expect(state.canFormatBinaryColumn(0)).toBe(true);
    expect(state.canFormatBinaryColumn(1)).toBe(false);
  });
});
