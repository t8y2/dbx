import { describe, expect, it, vi } from "vitest";
import { createDataGridColumnColorSubmenu, createDataGridColumnContextMenuItems } from "@/lib/dataGrid/dataGridContextMenu";
import { DATA_GRID_COLUMN_COLOR_IDS, type DataGridColumnColor, type DataGridColumnColorId } from "@/lib/dataGrid/dataGridColumnColor";

const icon = {};
const palette = Object.fromEntries(DATA_GRID_COLUMN_COLOR_IDS.map((id) => [id, `color ${id}`])) as Record<DataGridColumnColorId, string>;

function buildSubmenu(overrides: Partial<Parameters<typeof createDataGridColumnColorSubmenu>[0]> = {}) {
  const apply = vi.fn();
  const pickCustom = vi.fn();
  const clear = vi.fn();
  const clearAll = vi.fn();
  const submenu = createDataGridColumnColorSubmenu({
    label: "Column color",
    icon,
    labels: { palette, custom: "Custom…", clear: "Clear color", clearAll: "Clear all colors" },
    activeColor: null,
    canClear: false,
    canClearAll: false,
    apply,
    pickCustom,
    clear,
    clearAll,
    ...overrides,
  });
  return { submenu, apply, pickCustom, clear, clearAll };
}

describe("createDataGridColumnColorSubmenu", () => {
  it("lists every palette tone, the custom entry and the clear actions", () => {
    const { submenu } = buildSubmenu();
    expect(submenu.label).toBe("Column color");
    const labels = submenu.children?.map((item) => item.label);
    expect(labels).toEqual([...DATA_GRID_COLUMN_COLOR_IDS.map((id) => `color ${id}`), "Custom…", "", "Clear color", "Clear all colors"]);
    expect(submenu.children?.[DATA_GRID_COLUMN_COLOR_IDS.length + 1]).toMatchObject({ separator: true });
    expect(submenu.children?.at(-2)?.disabled).toBe(true);
    expect(submenu.children?.at(-1)?.disabled).toBe(true);
    for (const item of submenu.children?.slice(0, DATA_GRID_COLUMN_COLOR_IDS.length) ?? []) {
      expect(item.icon).toBeDefined();
      expect(item.checked).toBe(false);
    }
  });

  it("checks the active palette tone and applies the chosen one", () => {
    const { submenu, apply } = buildSubmenu({ activeColor: { kind: "palette", id: "teal" }, canClear: true, canClearAll: true });
    const checked = submenu.children?.filter((item) => item.checked).map((item) => item.label);
    expect(checked).toEqual(["color teal"]);
    submenu.children?.[0]?.action?.();
    expect(apply).toHaveBeenCalledWith({ kind: "palette", id: "red" } satisfies DataGridColumnColor);
    expect(submenu.children?.at(-2)?.disabled).toBe(false);
    expect(submenu.children?.at(-1)?.disabled).toBe(false);
  });

  it("marks the custom entry when the active color is custom and routes the actions", () => {
    const { submenu, pickCustom, clear, clearAll } = buildSubmenu({ activeColor: { kind: "custom", hex: "#123456" }, canClear: true, canClearAll: true });
    const custom = submenu.children?.[DATA_GRID_COLUMN_COLOR_IDS.length];
    expect(custom).toMatchObject({ label: "Custom…", checked: true });
    expect(custom?.icon).toBeDefined();
    custom?.action?.();
    submenu.children?.at(-2)?.action?.();
    submenu.children?.at(-1)?.action?.();
    expect(pickCustom).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clearAll).toHaveBeenCalledTimes(1);
  });

  it("appears in both the header and the cell column menus", () => {
    const action = vi.fn();
    const { submenu } = buildSubmenu();
    const labels = {
      copyName: "copy name",
      copyComment: "copy comment",
      copyNames: "copy names",
      details: "details",
      copyAlterSql: "alter",
      databaseAscending: "db asc",
      databaseDescending: "db desc",
      localAscending: "local asc",
      localDescending: "local desc",
      clearSort: "clear sort",
      freezeToColumn: "freeze",
      freezeSelectedColumns: "freeze selected",
      unfreezeColumns: "unfreeze",
      hideColumn: "hide",
      hideSelectedColumns: "hide selected",
      showAllColumnsMenu: "show all",
    };
    const base = {
      canCopyAlterSql: false,
      canFilter: false,
      hasSort: false,
      sortMode: "database" as const,
      labels,
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon },
      actions: { copyName: action, copyNames: action, details: action, copyAlterSql: action, sort: action, freezeToColumn: action, freezeSelectedColumns: action, unfreezeColumns: action, hideColumn: action, hideSelectedColumns: action, showAllColumnsMenu: action },
      columnColorSubmenu: submenu,
    };
    const headerItems = createDataGridColumnContextMenuItems({ ...base, headerColumn: true, contextColumn: false });
    const cellItems = createDataGridColumnContextMenuItems({ ...base, headerColumn: false, contextColumn: true });
    expect(headerItems.map((item) => item.label)).toContain("Column color");
    expect(cellItems.map((item) => item.label)).toContain("Column color");
    // Without a highlight submenu the color submenu still gets its own separator.
    const index = headerItems.findIndex((item) => item.label === "Column color");
    expect(headerItems[index - 1]).toMatchObject({ separator: true });
  });
});
