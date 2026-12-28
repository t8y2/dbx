import { describe, expect, it, vi } from "vitest";
import { buildResultGridMenu } from "@/lib/dataGrid/resultGridMenuLayout";
import { normalizeCellMenuPreferences, type CellMenuItem } from "@/lib/dataGrid/cellMenuPreferences";
import {
  createDataGridCellContextMenuItems,
  createDataGridColumnContextMenuItems,
  createDataGridColumnFormatterSubmenu,
  createDataGridCompactColumnActionItems,
  createDataGridFilterSubmenu,
  createDataGridHighlightSubmenu,
  createDataGridRowContextMenuItems,
  createDataGridSortMenuItems,
  dataGridSelectedSortMenuValue,
} from "@/lib/dataGrid/dataGridContextMenu";

const icon = {};

describe("dataGridContextMenu", () => {
  it("preserves unknown actions, duplicate previews and disabled states when applying a layout", () => {
    const preview: CellMenuItem = { label: "Hex", cellMenuActionId: "binaryText" };
    const secondPreview = { ...preview, label: "Text" };
    const copy: CellMenuItem = { label: "Copy", cellMenuActionId: "copy", disabled: () => true };
    const extra = { label: "New upstream action", children: [{ label: "Child", action: vi.fn() }] };
    const separator = { label: "", separator: true };
    const items: CellMenuItem[] = [extra, separator, copy, preview, secondPreview, { label: "Filtered out", cellMenuActionId: "filter", visible: false }, { label: "Sort", cellMenuActionId: "localAscending" }, separator];
    expect(buildResultGridMenu(items, { placements: { localAscending: "hidden" }, order: [] }, { label: "More" })).toEqual([preview, secondPreview, separator, copy, separator, extra]);
  });

  it("marks only the active sort action and enables clear", () => {
    const state = { column: "id", columnIndex: 0, direction: "desc" as const, mode: "local" as const };
    const items = createDataGridSortMenuItems({
      column: "id",
      columnIndex: 0,
      state,
      labels: { databaseAscending: "db asc", databaseDescending: "db desc", currentPageAscending: "page asc", currentPageDescending: "page desc", clear: "clear" },
      icons: { database: icon, ascending: icon, descending: icon, clear: icon },
    });
    expect(items.map((item) => item.checked)).toEqual([false, false, false, true, undefined]);
    expect(items.at(-1)?.disabled).toBe(false);
    expect(dataGridSelectedSortMenuValue(state, "id", 0)).toBe("local-desc");
  });

  it.each(["local", "database"] as const)("allows clearing only local sorts while database sorting is blocked (%s)", (mode) => {
    const state = { column: "id", columnIndex: 0, direction: "desc" as const, mode };
    const items = createDataGridSortMenuItems({
      column: "id",
      columnIndex: 0,
      state,
      databaseSortEnabled: false,
      labels: { databaseAscending: "db asc", databaseDescending: "db desc", currentPageAscending: "page asc", currentPageDescending: "page desc", clear: "clear" },
      icons: { database: icon, ascending: icon, descending: icon, clear: icon },
    });
    expect(items.map((item) => item.value)).toEqual(["local-asc", "local-desc", "clear"]);
    expect(items[0]?.separatorBefore).toBeFalsy();
    expect(items.at(-1)?.disabled).toBe(mode === "database");
    expect(dataGridSelectedSortMenuValue(state, "id", 0)).toBe(mode + "-desc");
  });

  it("omits database sort entries from the column context menu when database sort is unsupported", () => {
    const action = vi.fn();
    const filter = createDataGridFilterSubmenu({
      label: "filter",
      icon,
      labels: { equals: "equals", notEquals: "not equals", like: "like", notLike: "not like", lessThan: "less", greaterThan: "greater", custom: "custom", isNull: "null", isNotNull: "not null", clear: "clear" },
      apply: action,
      applyCustom: action,
      clear: action,
    });
    const items = createDataGridColumnContextMenuItems({
      headerColumn: false,
      contextColumn: true,
      canCopyAlterSql: false,
      canFilter: true,
      hasSort: true,
      sortMode: "database",
      databaseSortEnabled: false,
      labels: { copyName: "copy name", copyComment: "copy comment", copyNames: "copy names", details: "details", copyAlterSql: "alter", databaseAscending: "db asc", databaseDescending: "db desc", localAscending: "local asc", localDescending: "local desc", clearSort: "clear sort" },
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon },
      actions: { copyName: action, copyComment: action, copyNames: action, details: action, copyAlterSql: action, sort: action },
      filterSubmenu: filter,
    });
    expect(items.map((item) => item.label)).toEqual(["local asc", "local desc", "clear sort", "", "filter"]);
    expect(items.find((item) => item.label === "clear sort")?.disabled).toBe(true);
  });

  it("omits unavailable server actions and disables unavailable formatter", () => {
    const items = createDataGridCompactColumnActionItems({
      labels: { formatter: "formatter", clearFormatter: "clear formatter", localFilter: "local", serverFilter: "server" },
      icons: { formatter: icon, clearFormatter: icon, filter: icon, database: icon },
      formatterAvailable: false,
      formatterActive: false,
      serverFilterAvailable: false,
    });
    expect(items.map((item) => item.value)).toEqual(["formatter", "localFilter", "clearFormatter"]);
    expect(items[0]?.disabled).toBe(true);
    expect(items[0]?.checked).toBe(false);
    expect(items.at(-1)).toMatchObject({ disabled: true, separatorBefore: true });
  });

  it("marks an active formatter and enables the compact clear action", () => {
    const items = createDataGridCompactColumnActionItems({
      labels: { formatter: "formatter", clearFormatter: "clear formatter", localFilter: "local", serverFilter: "server" },
      icons: { formatter: icon, clearFormatter: icon, filter: icon, database: icon },
      formatterAvailable: true,
      formatterActive: true,
      serverFilterAvailable: true,
    });
    expect(items[0]).toMatchObject({ value: "formatter", checked: true, disabled: false });
    expect(items.at(-1)).toMatchObject({ value: "clearFormatter", disabled: false, separatorBefore: true });
  });

  it("builds typed column, cell, and row capability groups", () => {
    const action = vi.fn();
    const filter = createDataGridFilterSubmenu({
      label: "filter",
      icon,
      labels: { equals: "equals", notEquals: "not equals", like: "like", notLike: "not like", lessThan: "less", greaterThan: "greater", custom: "custom", isNull: "null", isNotNull: "not null", clear: "clear" },
      apply: action,
      applyCustom: action,
      clear: action,
    });
    const columnItems = createDataGridColumnContextMenuItems({
      headerColumn: true,
      contextColumn: true,
      canCopyAlterSql: true,
      canFilter: true,
      hasSort: true,
      sortMode: "database",
      labels: { copyName: "copy name", copyComment: "copy comment", copyNames: "copy names", details: "details", copyAlterSql: "alter", databaseAscending: "db asc", databaseDescending: "db desc", localAscending: "local asc", localDescending: "local desc", clearSort: "clear sort" },
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon },
      actions: { copyName: action, copyComment: action, copyNames: action, details: action, copyAlterSql: action, sort: action },
      filterSubmenu: filter,
    });
    expect(columnItems.map((item) => item.label)).toContain("filter");

    const cellItems = createDataGridCellContextMenuItems({
      hasCell: true,
      hasColumn: true,
      headerColumn: false,
      editable: true,
      hasCellSelection: true,
      hasEditableSelection: false,
      hasSelection: true,
      labels: { cellDetails: "cell", columnDetails: "column", rowDetails: "row", setNull: "null", bulkEdit: "bulk", transpose: "transpose" },
      icons: { cellDetails: icon, columnDetails: icon, rowDetails: icon, setNull: icon, bulkEdit: icon, transpose: icon },
      actions: { cellDetails: action, columnDetails: action, rowDetails: action, setNull: action, bulkEdit: action, transpose: action },
      pluginDecodeItem: { label: "plugin decode" },
      importItem: { label: "import" },
      downloadItem: { label: "download" },
      copySubmenu: { label: "copy" },
      clearSelectionItem: { label: "clear" },
    });
    expect(cellItems.slice(0, 5).map((item) => item.label)).toEqual(["cell", "plugin decode", "import", "download", "column"]);
    expect(cellItems.find((item) => item.label === "bulk")?.disabled).toBe(true);

    const rowItems = createDataGridRowContextMenuItems({
      editable: true,
      hasRow: true,
      canClone: true,
      deleted: false,
      canDelete: true,
      labels: { clone: "clone", restore: "restore", delete: "delete" },
      icons: { clone: icon, restore: icon, delete: icon },
      actions: { clone: action, restore: action, delete: action },
    });
    expect(rowItems.find((item) => item.label === "delete")?.variant).toBe("destructive");
  });

  function columnMenuItems(overrides: {
    headerColumn?: boolean;
    contextColumn?: boolean;
    contextVisibleColIdx?: number;
    hasColumnSelection?: boolean;
    selectedColumnCount?: number;
    visibleColumnCount?: number;
    hiddenColumnCount?: number;
    canHideIdenticalColumns?: boolean;
    canCopyComment?: boolean;
    canCopyMetadata?: boolean;
    copyAddColumnItem?: CellMenuItem;
  }) {
    const action = vi.fn();
    const filter = createDataGridFilterSubmenu({
      label: "filter",
      icon,
      labels: { equals: "equals", notEquals: "not equals", like: "like", notLike: "not like", lessThan: "less", greaterThan: "greater", custom: "custom", isNull: "null", isNotNull: "not null", clear: "clear" },
      apply: action,
      applyCustom: action,
      clear: action,
    });
    return createDataGridColumnContextMenuItems({
      headerColumn: overrides.headerColumn ?? true,
      contextColumn: overrides.contextColumn ?? false,
      canCopyAlterSql: false,
      canCopyComment: overrides.canCopyComment ?? false,
      canCopyMetadata: overrides.canCopyMetadata ?? false,
      canFilter: false,
      hasSort: false,
      sortMode: "database",
      contextVisibleColIdx: overrides.contextVisibleColIdx !== undefined ? overrides.contextVisibleColIdx : 0,
      hasColumnSelection: false,
      selectedColumnCount: 1,
      visibleColumnCount: 3,
      hiddenColumnCount: 0,
      labels: {
        copyName: "copy name",
        copyComment: "copy comment",
        copyMetadata: "copy metadata",
        copyNames: "copy names",
        details: "details",
        copyAlterSql: "alter",
        databaseAscending: "db asc",
        databaseDescending: "db desc",
        localAscending: "local asc",
        localDescending: "local desc",
        clearSort: "clear sort",
        freezeToColumn: "freeze to column",
        freezeSelectedColumns: "freeze selected",
        unfreezeColumns: "unfreeze",
        hideColumn: "hide column",
        hideSelectedColumns: "hide selected (3)",
        hideIdenticalColumns: "hide identical",
        showAllColumnsMenu: "show all columns",
      },
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon },
      actions: {
        copyName: action,
        copyComment: action,
        copyMetadata: action,
        copyNames: action,
        details: action,
        copyAlterSql: action,
        sort: action,
        freezeToColumn: action,
        freezeSelectedColumns: action,
        unfreezeColumns: action,
        hideColumn: action,
        hideSelectedColumns: action,
        hideIdenticalColumns: action,
        showAllColumnsMenu: action,
      },
      filterSubmenu: filter,
      ...overrides,
    });
  }

  it("keeps the upstream ADD COLUMN action available until it is hidden in the layout", () => {
    const action = vi.fn();
    const items = columnMenuItems({ copyAddColumnItem: { label: "ADD COLUMN", action } });
    const visible = buildResultGridMenu(items, { placements: {}, order: [] }, { label: "More" });
    expect(visible.find((item) => item.cellMenuActionId === "copyAddColumnSql")?.action).toBe(action);
    const hidden = buildResultGridMenu(items, { placements: { copyAddColumnSql: "hidden" }, order: [] }, { label: "More" });
    expect(hidden.map((item) => item.label)).not.toContain("ADD COLUMN");
    expect(hidden.map((item) => item.label)).toContain("copy name");
  });

  it("offers result column metadata from the header menu", () => {
    expect(columnMenuItems({ canCopyMetadata: true }).map((item) => item.label)).toContain("copy metadata");
  });

  it("offers copy-column-comment right below copy-column-name only when the column has a comment", () => {
    expect(columnMenuItems({}).map((item) => item.label)).not.toContain("copy comment");

    const labels = columnMenuItems({ canCopyComment: true }).map((item) => item.label);
    expect(labels.indexOf("copy comment")).toBe(labels.indexOf("copy name") + 1);
  });

  it("offers hide-this-column on a header and hides the recovery entry until a column is hidden", () => {
    const labels = columnMenuItems({}).map((item) => item.label);

    expect(labels).toContain("hide column");
    expect(labels).not.toContain("hide selected (3)");
    expect(labels).not.toContain("show all columns");
  });

  it("offers batch hiding for a multi-column selection and shows the recovery entry when columns are hidden", () => {
    const items = columnMenuItems({ hasColumnSelection: true, selectedColumnCount: 3, visibleColumnCount: 5, hiddenColumnCount: 2 });
    const hideSelected = items.find((item) => item.label === "hide selected (3)");

    expect(hideSelected?.disabled).toBe(false);
    expect(items.map((item) => item.label)).toContain("show all columns");
  });

  it("disables batch hiding when the selection covers every visible column", () => {
    const items = columnMenuItems({ hasColumnSelection: true, selectedColumnCount: 3, visibleColumnCount: 3 });

    expect(items.find((item) => item.label === "hide selected (3)")?.disabled).toBe(true);
  });

  it("disables hiding this column when only one column is visible", () => {
    const items = columnMenuItems({ visibleColumnCount: 1 });
    const hideColumn = items.find((item) => item.label === "hide column");

    expect(hideColumn).toBeDefined();
    expect(hideColumn?.disabled).toBe(true);
  });

  it("keeps hiding this column enabled for callers that omit the visible column count", () => {
    const items = columnMenuItems({ visibleColumnCount: undefined });
    const hideColumn = items.find((item) => item.label === "hide column");

    expect(hideColumn).toBeDefined();
    expect(hideColumn?.disabled).toBe(false);
  });

  it("offers hide identical columns on a header and disables it when no identical columns exist", () => {
    const items = columnMenuItems({ canHideIdenticalColumns: false });
    const hideIdentical = items.find((item) => item.label === "hide identical");

    expect(hideIdentical).toBeDefined();
    expect(hideIdentical?.disabled).toBe(true);
  });

  it("enables hide identical columns when identical columns exist", () => {
    const items = columnMenuItems({ canHideIdenticalColumns: true });
    const hideIdentical = items.find((item) => item.label === "hide identical");

    expect(hideIdentical).toBeDefined();
    expect(hideIdentical?.disabled).toBe(false);
  });

  it("offers hide identical columns on a cell context menu and shows recovery entry if hidden columns exist", () => {
    const items = columnMenuItems({ headerColumn: false, contextColumn: true, contextVisibleColIdx: undefined, canHideIdenticalColumns: true, hiddenColumnCount: 2 });
    const hideIdentical = items.find((item) => item.label === "hide identical");
    const showAll = items.find((item) => item.label === "show all columns");

    expect(hideIdentical).toBeDefined();
    expect(hideIdentical?.disabled).toBe(false);
    expect(showAll).toBeDefined();
  });

  it("builds a highlight submenu with checked states and clear action", () => {
    const toggleDuplicates = vi.fn();
    const toggleNulls = vi.fn();
    const clear = vi.fn();

    const submenu = createDataGridHighlightSubmenu({
      label: "Highlight",
      icon,
      labels: {
        duplicates: "Highlight Duplicates",
        nulls: "Highlight NULL Values",
        clear: "Clear Highlights",
      },
      hasDuplicatesActive: true,
      hasNullsActive: false,
      canClear: true,
      toggleDuplicates,
      toggleNulls,
      clear,
    });

    expect(submenu.label).toBe("Highlight");
    expect(submenu.children).toHaveLength(4);
    expect(submenu.children?.[0]).toMatchObject({ label: "Highlight Duplicates", checked: true });
    expect(submenu.children?.[1]).toMatchObject({ label: "Highlight NULL Values", checked: false });
    expect(submenu.children?.[2]).toMatchObject({ separator: true });
    expect(submenu.children?.[3]).toMatchObject({ label: "Clear Highlights", disabled: false });

    submenu.children?.[0]?.action?.();
    expect(toggleDuplicates).toHaveBeenCalledTimes(1);

    submenu.children?.[1]?.action?.();
    expect(toggleNulls).toHaveBeenCalledTimes(1);

    submenu.children?.[3]?.action?.();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("lists the custom filter entry after the value comparison entries", () => {
    const apply = vi.fn();
    const applyCustom = vi.fn();
    const submenu = createDataGridFilterSubmenu({
      label: "filter",
      icon,
      labels: { equals: "equals", notEquals: "not equals", like: "like", notLike: "not like", lessThan: "less", greaterThan: "greater", custom: "custom", isNull: "null", isNotNull: "not null", clear: "clear" },
      apply,
      applyCustom,
      clear: vi.fn(),
    });

    expect(submenu.children?.map((item) => item.label)).toEqual(["equals", "not equals", "like", "not like", "less", "greater", "custom", "", "null", "not null", "", "clear"]);

    submenu.children?.[6]?.action?.();
    expect(applyCustom).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it("includes highlight submenu in header and context column items", () => {
    const action = vi.fn();
    const filter = createDataGridFilterSubmenu({
      label: "filter",
      icon,
      labels: { equals: "equals", notEquals: "not equals", like: "like", notLike: "not like", lessThan: "less", greaterThan: "greater", custom: "custom", isNull: "null", isNotNull: "not null", clear: "clear" },
      apply: action,
      applyCustom: action,
      clear: action,
    });
    const highlightSubmenu = createDataGridHighlightSubmenu({
      label: "highlight",
      icon,
      labels: { duplicates: "duplicates", nulls: "nulls", clear: "clear" },
      toggleDuplicates: action,
      toggleNulls: action,
      clear: action,
    });

    const headerItems = createDataGridColumnContextMenuItems({
      headerColumn: true,
      contextColumn: false,
      canCopyAlterSql: false,
      canFilter: false,
      hasSort: false,
      sortMode: "database",
      labels: {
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
      },
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon },
      actions: { copyName: action, copyNames: action, details: action, copyAlterSql: action, sort: action, freezeToColumn: action, freezeSelectedColumns: action, unfreezeColumns: action, hideColumn: action, hideSelectedColumns: action, showAllColumnsMenu: action },
      filterSubmenu: filter,
      highlightSubmenu,
    });

    expect(headerItems.map((item) => item.label)).toContain("highlight");

    const cellItems = createDataGridColumnContextMenuItems({
      headerColumn: false,
      contextColumn: true,
      canCopyAlterSql: false,
      canFilter: true,
      hasSort: false,
      sortMode: "database",
      labels: {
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
      },
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon },
      actions: { copyName: action, copyNames: action, details: action, copyAlterSql: action, sort: action, freezeToColumn: action, freezeSelectedColumns: action, unfreezeColumns: action, hideColumn: action, hideSelectedColumns: action, showAllColumnsMenu: action },
      filterSubmenu: filter,
      highlightSubmenu,
    });

    expect(cellItems.map((item) => item.label)).toContain("highlight");
  });

  it("includes clear remembered column widths action when hasUserSizedColumns is true and omits it otherwise", () => {
    const action = vi.fn();
    const clearAction = vi.fn();
    const filter = createDataGridFilterSubmenu({
      label: "filter",
      icon,
      labels: { equals: "equals", notEquals: "not equals", like: "like", notLike: "not like", lessThan: "less", greaterThan: "greater", custom: "custom", isNull: "null", isNotNull: "not null", clear: "clear" },
      apply: action,
      applyCustom: action,
      clear: action,
    });
    const baseOptions = {
      headerColumn: true,
      contextColumn: true,
      contextVisibleColIdx: 0,
      canCopyAlterSql: false,
      canFilter: true,
      hasSort: false,
      sortMode: "database" as const,
      labels: {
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
        clearRememberedColumnWidths: "Clear remembered column widths",
      },
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon, clearRememberedColumnWidths: icon },
      actions: {
        copyName: action,
        copyNames: action,
        details: action,
        copyAlterSql: action,
        sort: action,
        freezeToColumn: action,
        freezeSelectedColumns: action,
        unfreezeColumns: action,
        hideColumn: action,
        hideSelectedColumns: action,
        showAllColumnsMenu: action,
        clearRememberedColumnWidths: clearAction,
      },
      filterSubmenu: filter,
    };

    const withoutUserSized = createDataGridColumnContextMenuItems({
      ...baseOptions,
      hasUserSizedColumns: false,
    });
    expect(withoutUserSized.map((item) => item.label)).not.toContain("Clear remembered column widths");

    const withUserSized = createDataGridColumnContextMenuItems({
      ...baseOptions,
      hasUserSizedColumns: true,
    });
    expect(withUserSized.map((item) => item.label)).toContain("Clear remembered column widths");
    const clearItem = withUserSized.find((item) => item.label === "Clear remembered column widths");
    clearItem?.action?.();
    expect(clearAction).toHaveBeenCalledTimes(1);
  });

  it("includes cell and row revert actions only when provided on editable grids", () => {
    const action = vi.fn();
    const revertCell = vi.fn();
    const revertRow = vi.fn();

    const editableCellItems = createDataGridCellContextMenuItems({
      hasCell: true,
      hasColumn: true,
      headerColumn: false,
      editable: true,
      hasCellSelection: true,
      hasEditableSelection: true,
      hasSelection: true,
      labels: { cellDetails: "cell", columnDetails: "column", rowDetails: "row", setNull: "null", bulkEdit: "bulk", transpose: "transpose" },
      icons: { cellDetails: icon, columnDetails: icon, rowDetails: icon, setNull: icon, bulkEdit: icon, transpose: icon },
      actions: { cellDetails: action, columnDetails: action, rowDetails: action, setNull: action, bulkEdit: action, transpose: action },
      copySubmenu: { label: "copy" },
      revertCellItem: { label: "Revert Cell", action: revertCell },
    });
    const revertCellEntry = buildResultGridMenu(editableCellItems, normalizeCellMenuPreferences(undefined), { label: "More" }).find((item) => item.label === "Revert Cell");
    expect(revertCellEntry?.label).toBe("Revert Cell");
    revertCellEntry?.action?.();
    expect(revertCell).toHaveBeenCalledOnce();

    const readonlyCellItems = createDataGridCellContextMenuItems({
      hasCell: true,
      hasColumn: true,
      headerColumn: false,
      editable: false,
      hasCellSelection: true,
      hasEditableSelection: false,
      hasSelection: true,
      labels: { cellDetails: "cell", columnDetails: "column", rowDetails: "row", setNull: "null", bulkEdit: "bulk", transpose: "transpose" },
      icons: { cellDetails: icon, columnDetails: icon, rowDetails: icon, setNull: icon, bulkEdit: icon, transpose: icon },
      actions: { cellDetails: action, columnDetails: action, rowDetails: action, setNull: action, bulkEdit: action, transpose: action },
      copySubmenu: { label: "copy" },
      revertCellItem: { label: "Revert Cell", action: revertCell },
    });
    expect(readonlyCellItems.find((item) => item.cellMenuActionId === "revertCell")).toBeUndefined();

    const rowItems = createDataGridRowContextMenuItems({
      editable: true,
      hasRow: true,
      canClone: true,
      deleted: false,
      canDelete: true,
      revertRowItem: { label: "Revert Row Changes", action: revertRow },
      labels: { clone: "clone", restore: "restore", delete: "delete" },
      icons: { clone: icon, restore: icon, delete: icon },
      actions: { clone: action, restore: action, delete: action },
    });
    const rowPreferences = normalizeCellMenuPreferences({ placements: { revertRowChanges: "group" } });
    const rowMenu = buildResultGridMenu(rowItems, rowPreferences, { label: "More" });
    const revertRowEntry = rowMenu.find((item) => item.label === "More")?.children?.find((item) => item.label === "Revert Row Changes");
    expect(revertRowEntry?.label).toBe("Revert Row Changes");
    revertRowEntry?.action?.();
    expect(revertRow).toHaveBeenCalledOnce();
  });

  it("builds a column formatter submenu with binary format options and clear action", () => {
    const selectUuid = vi.fn();
    const openFormatter = vi.fn();
    const clear = vi.fn();
    const submenu = createDataGridColumnFormatterSubmenu({
      label: "Column formatter",
      icon,
      clearIcon: icon,
      activeKind: "binary-uuid",
      canClear: true,
      binaryFormats: [
        { kind: "binary-hex", label: "Binary as hexadecimal", action: vi.fn() },
        { kind: "binary-uuid", label: "Binary as UUID", action: selectUuid },
      ],
      openFormatterLabel: "Column formatter...",
      clearLabel: "Clear formatter",
      openFormatter,
      clear,
    });

    expect(submenu.label).toBe("Column formatter");
    expect(submenu.children?.map((item) => ({ label: item.label, checked: item.checked, disabled: item.disabled, separator: item.separator }))).toEqual([
      { label: "Binary as hexadecimal", checked: false, disabled: undefined, separator: undefined },
      { label: "Binary as UUID", checked: true, disabled: undefined, separator: undefined },
      { label: "", checked: undefined, disabled: undefined, separator: true },
      { label: "Column formatter...", checked: undefined, disabled: undefined, separator: undefined },
      { label: "Clear formatter", checked: undefined, disabled: false, separator: undefined },
    ]);

    submenu.children?.[1]?.action?.();
    submenu.children?.[3]?.action?.();
    submenu.children?.[4]?.action?.();
    expect(selectUuid).toHaveBeenCalledOnce();
    expect(openFormatter).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
  });

  it("returns a single formatter action for non-binary columns and avoids duplicate separators in header menus", () => {
    const openFormatter = vi.fn();
    const formatterSubmenu = createDataGridColumnFormatterSubmenu({
      label: "Column formatter",
      icon,
      canClear: false,
      openFormatterLabel: "Column formatter...",
      clearLabel: "Clear formatter",
      openFormatter,
      clear: vi.fn(),
    });
    expect(formatterSubmenu.children).toBeUndefined();
    expect(formatterSubmenu.checked).toBe(false);
    formatterSubmenu.action?.();
    expect(openFormatter).toHaveBeenCalledOnce();

    const action = vi.fn();
    const filter = createDataGridFilterSubmenu({
      label: "filter",
      icon,
      labels: { equals: "equals", notEquals: "not equals", like: "like", notLike: "not like", lessThan: "less", greaterThan: "greater", custom: "custom", isNull: "null", isNotNull: "not null", clear: "clear" },
      apply: action,
      applyCustom: action,
      clear: action,
    });
    const highlight = createDataGridHighlightSubmenu({
      label: "Highlight",
      icon,
      labels: { duplicates: "dup", nulls: "nulls", clear: "clear" },
      toggleDuplicates: action,
      toggleNulls: action,
      clear: action,
    });
    const items = createDataGridColumnContextMenuItems({
      headerColumn: true,
      contextColumn: false,
      canCopyAlterSql: false,
      canFilter: false,
      hasSort: false,
      sortMode: "database",
      labels: {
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
      },
      icons: { copy: icon, columnDetails: icon, database: icon, ascending: icon, descending: icon, clearSort: icon },
      actions: { copyName: action, copyComment: action, copyNames: action, details: action, copyAlterSql: action, sort: action, freezeToColumn: action, freezeSelectedColumns: action, unfreezeColumns: action, hideColumn: action, hideSelectedColumns: action, showAllColumnsMenu: action },
      filterSubmenu: filter,
      formatterSubmenu,
      highlightSubmenu: highlight,
    });
    const formatterIndex = items.findIndex((item) => item.label === "Column formatter");
    const highlightIndex = items.findIndex((item) => item.label === "Highlight");
    expect(formatterIndex).toBeGreaterThan(0);
    expect(items[formatterIndex - 1]?.separator).toBe(true);
    expect(highlightIndex).toBe(formatterIndex + 1);
  });
});
