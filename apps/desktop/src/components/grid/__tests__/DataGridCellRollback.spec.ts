// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, ref, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ColumnInfo, QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("vue-virtual-scroller", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    RecycleScroller: defineComponent({
      props: {
        items: {
          type: Array as PropType<unknown[]>,
          default: () => [],
        },
      },
      setup(props, { attrs, slots }) {
        return () =>
          h(
            "div",
            attrs,
            props.items.map((item) => slots.default?.({ item })),
          );
      },
    }),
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
      hasUserSizedColumns: ref(false),
      renderedColumnWidths: ref([100, 160, 160]),
      totalWidth: ref(420),
      columnVars: ref({ "--total-w": "420px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

function mountGrid() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "canvas",
    dataGridMultiRowTranspose: false,
    dataGridHideNullColumns: false,
    dataGridStripedRows: true,
    dataGridQuickEntry: false,
  });

  const result = markRaw<QueryResult>({
    columns: ["id", "name", "role"],
    rows: [
      [1, "Alice", "Admin"],
      [2, "Bob", "Editor"],
    ],
    affected_rows: 0,
    execution_time_ms: 0,
  });
  const columns: ColumnInfo[] = [
    { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
    { name: "name", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    { name: "role", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
  ];

  const host = document.createElement("div");
  document.body.append(host);
  const grid = ref<{
    isSaving: boolean;
    hasPendingChanges: boolean;
    displayItems: Array<{ id: number; data: unknown[]; isDirtyCol: boolean[] }>;
  }>();
  const Root = defineComponent({
    setup() {
      return () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () =>
              h(DataGrid, {
                ref: grid,
                result,
                databaseType: "mysql",
                context: "table-data",
                editable: true,
                connectionId: "connection-1",
                database: "app",
                tableMeta: { tableName: "users", columns, primaryKeys: ["id"] },
              }),
          },
        );
    },
  });
  const app = createApp(Root);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  settingsStore.updateEditorSettings({ dataGridRenderMode: "dom" });
  const mounted = { app, host, grid, settingsStore };
  mountedApps.push({ app, host });
  return mounted;
}

async function settle() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function gridRoot(host: HTMLElement): HTMLElement {
  const root = host.querySelector<HTMLElement>("[data-grid-root]");
  if (!root) throw new Error("Data grid root not found");
  return root;
}

function cellElement(host: HTMLElement, rowIndex: number, visibleColIndex: number): HTMLElement {
  const cell = host.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"] [data-visible-col-index="${visibleColIndex}"]`);
  if (!cell) throw new Error(`Cell not found: (${rowIndex}, ${visibleColIndex})`);
  return cell;
}

function rowNumberElement(host: HTMLElement, rowIndex: number): HTMLElement {
  const rowNumber = host.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"] .data-grid-row-number`);
  if (!rowNumber) throw new Error(`Row number not found: ${rowIndex}`);
  return rowNumber;
}

async function editCell(host: HTMLElement, rowIndex: number, visibleColIndex: number, value: string) {
  const cell = cellElement(host, rowIndex, visibleColIndex);
  cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  await settle();
  gridRoot(host).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
  await settle();
  const input = host.querySelector<HTMLInputElement>(".cell-edit-input");
  if (!input) throw new Error("Cell editor did not open");
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
  await settle();
}

async function openContextMenuOn(target: HTMLElement) {
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 24, clientY: 24 }));
  await settle();
}

function contextMenuButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")];
}

function findContextMenuButton(prefix: string): HTMLButtonElement | undefined {
  return contextMenuButtons().find((button) => button.textContent?.trim().startsWith(prefix));
}

function toolbarButton(host: HTMLElement, action: "save" | "rollback"): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>(`[data-toolbar-action="${action}"]`);
  if (!button) throw new Error(`Toolbar action not found: ${action}`);
  return button;
}

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.querySelectorAll("[data-dbx-context-menu]").forEach((menu) => menu.remove());
});

describe("DataGrid cell-level rollback", () => {
  it("hides cell and row revert actions on unmodified cells", async () => {
    const { host } = mountGrid();
    await settle();

    await openContextMenuOn(cellElement(host, 0, 1));

    expect(findContextMenuButton("Revert Cell")).toBeUndefined();
    expect(findContextMenuButton("Revert Row Changes")).toBeUndefined();
  });

  it("reverts a single modified cell via context menu while preserving other uncommitted changes and clears pending state when none remain", async () => {
    const { host, grid } = mountGrid();
    await settle();

    await editCell(host, 0, 1, "Alice-Updated");
    await editCell(host, 1, 1, "Bob-Updated");
    expect(grid.value?.hasPendingChanges).toBe(true);
    expect(cellElement(host, 0, 1).classList.contains("cell-dirty")).toBe(true);
    expect(cellElement(host, 1, 1).classList.contains("cell-dirty")).toBe(true);
    expect(toolbarButton(host, "save").disabled).toBe(false);
    expect(toolbarButton(host, "rollback").disabled).toBe(false);

    // Right-click a clean cell in a dirty row: no cell revert, but row revert is available.
    await openContextMenuOn(cellElement(host, 0, 2));
    expect(findContextMenuButton("Revert Cell")).toBeUndefined();
    expect(findContextMenuButton("Revert Row Changes")).toBeDefined();
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    await settle();

    // Right-click the first dirty cell and revert only this cell.
    await openContextMenuOn(cellElement(host, 0, 1));
    const revertCellBtn = findContextMenuButton("Revert Cell");
    expect(revertCellBtn).toBeDefined();
    expect(revertCellBtn?.textContent).toContain("Esc");
    revertCellBtn!.click();
    await settle();

    expect(cellElement(host, 0, 1).classList.contains("cell-dirty")).toBe(false);
    expect(cellElement(host, 0, 1).textContent).toContain("Alice");
    expect(cellElement(host, 0, 1).textContent).not.toContain("Alice-Updated");

    // The second modified cell stays dirty and uncommitted.
    expect(cellElement(host, 1, 1).classList.contains("cell-dirty")).toBe(true);
    expect(cellElement(host, 1, 1).textContent).toContain("Bob-Updated");
    expect(grid.value?.hasPendingChanges).toBe(true);
    expect(toolbarButton(host, "save").disabled).toBe(false);

    // Revert the remaining modified cell; pending count drops to zero.
    await openContextMenuOn(cellElement(host, 1, 1));
    findContextMenuButton("Revert Cell")!.click();
    await settle();

    expect(cellElement(host, 1, 1).classList.contains("cell-dirty")).toBe(false);
    expect(cellElement(host, 1, 1).textContent).toContain("Bob");
    expect(grid.value?.hasPendingChanges).toBe(false);
    expect(toolbarButton(host, "save").disabled).toBe(true);
    expect(toolbarButton(host, "rollback").disabled).toBe(true);
  });

  it("reverts multiple selected dirty cells together while preserving dirty cells outside the selection", async () => {
    const { host, grid } = mountGrid();
    await settle();

    await editCell(host, 0, 1, "Alice-Updated");
    await editCell(host, 0, 2, "Owner");
    await editCell(host, 1, 1, "Bob-Updated");

    // Select range (0, 1) -> (0, 2) covering two dirty cells in row 0.
    const startCell = cellElement(host, 0, 1);
    const endCell = cellElement(host, 0, 2);
    startCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
    await settle();
    endCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, shiftKey: true }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
    await settle();

    await openContextMenuOn(endCell);
    const revertSelectedBtn = findContextMenuButton("Revert Selected Cells (2)");
    expect(revertSelectedBtn).toBeDefined();
    expect(revertSelectedBtn?.textContent).not.toContain("Esc");
    revertSelectedBtn!.click();
    await settle();

    expect(cellElement(host, 0, 1).classList.contains("cell-dirty")).toBe(false);
    expect(cellElement(host, 0, 2).classList.contains("cell-dirty")).toBe(false);
    expect(cellElement(host, 0, 1).textContent).toContain("Alice");
    expect(cellElement(host, 0, 2).textContent).toContain("Admin");

    // Row 1 edit outside the selection remains intact.
    expect(cellElement(host, 1, 1).classList.contains("cell-dirty")).toBe(true);
    expect(cellElement(host, 1, 1).textContent).toContain("Bob-Updated");
    expect(grid.value?.hasPendingChanges).toBe(true);
  });

  it("reverts all modified cells in a row from the row context menu while keeping other rows dirty", async () => {
    const { host, grid } = mountGrid();
    await settle();

    await editCell(host, 0, 1, "Alice-Updated");
    await editCell(host, 0, 2, "Owner");
    await editCell(host, 1, 1, "Bob-Updated");

    await openContextMenuOn(rowNumberElement(host, 0));
    expect(findContextMenuButton("Revert Cell")).toBeUndefined();
    const revertRowBtn = findContextMenuButton("Revert Row Changes");
    expect(revertRowBtn).toBeDefined();
    revertRowBtn!.click();
    await settle();

    expect(cellElement(host, 0, 1).classList.contains("cell-dirty")).toBe(false);
    expect(cellElement(host, 0, 2).classList.contains("cell-dirty")).toBe(false);
    expect(cellElement(host, 1, 1).classList.contains("cell-dirty")).toBe(true);
    expect(grid.value?.hasPendingChanges).toBe(true);
  });

  it("disables revert actions in the context menu while a save is in progress", async () => {
    const { host, grid } = mountGrid();
    await settle();

    await editCell(host, 0, 1, "Alice-Updated");
    grid.value!.isSaving = true;
    await settle();

    await openContextMenuOn(cellElement(host, 0, 1));
    const revertCellBtn = findContextMenuButton("Revert Cell");
    expect(revertCellBtn).toBeDefined();
    expect(revertCellBtn?.disabled).toBe(true);
  });

  it("offers a cell revert button in the cell detail panel for dirty cells", async () => {
    const { host, settingsStore } = mountGrid();
    settingsStore.updateEditorSettings({ dataGridCellDetailDialogDefault: false, cellDetailPanelLayout: "right" });
    await settle();

    await editCell(host, 0, 1, "Alice-Updated");
    await editCell(host, 1, 1, "Bob-Updated");

    // Open the Cell Detail Panel from the dirty cell's context menu.
    await openContextMenuOn(cellElement(host, 0, 1));
    findContextMenuButton("Open Cell Details")!.click();
    await settle();

    const detailRevertButton = [...host.querySelectorAll<HTMLButtonElement>("[data-cell-detail-panel] button")].find((button) => button.textContent?.trim() === "Revert Cell");
    expect(detailRevertButton).toBeDefined();
    detailRevertButton!.click();
    await settle();

    expect(cellElement(host, 0, 1).classList.contains("cell-dirty")).toBe(false);
    expect(cellElement(host, 0, 1).textContent).toContain("Alice");
    expect(cellElement(host, 1, 1).classList.contains("cell-dirty")).toBe(true);
  });

  it("exits detail-tab edit mode and shows the restored value when reverting from the grid context menu", async () => {
    const { host, settingsStore } = mountGrid();
    settingsStore.updateEditorSettings({ dataGridCellDetailDialogDefault: false, cellDetailPanelLayout: "right" });
    await settle();

    await editCell(host, 0, 1, "Alice-Updated");

    await openContextMenuOn(cellElement(host, 0, 1));
    findContextMenuButton("Open Cell Details")!.click();
    await settle();

    const editButton = host.querySelector<HTMLButtonElement>('[data-cell-detail-panel] button[title="Edit Value"]');
    expect(editButton).not.toBeNull();
    editButton!.click();
    await settle();
    expect(host.querySelector("[data-cell-detail-panel] [data-cell-detail-editor-root]")).not.toBeNull();

    await openContextMenuOn(cellElement(host, 0, 1));
    findContextMenuButton("Revert Cell")!.click();
    await settle();

    expect(cellElement(host, 0, 1).classList.contains("cell-dirty")).toBe(false);
    expect(host.querySelector("[data-cell-detail-panel] [data-cell-detail-editor-root]")).toBeNull();
    expect(host.querySelector("[data-cell-detail-panel] pre")?.textContent).toContain("Alice");
    expect(host.querySelector("[data-cell-detail-panel] pre")?.textContent).not.toContain("Alice-Updated");
  });
});
