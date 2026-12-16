import type { Component } from "vue";
import type { CellMenuActionId } from "./cellMenuPreferences";

export type DataGridColumnMenuItem = {
  label: string;
  value: string;
  icon?: Component;
  disabled?: boolean;
  separatorBefore?: boolean;
  checked?: boolean;
};

export type DataGridContextMenuItem = {
  cellMenuActionId?: CellMenuActionId;
  label: string;
  action?: () => void;
  disabled?: boolean | (() => boolean);
  separator?: boolean;
  icon?: Component;
  iconClass?: string;
  checked?: boolean;
  shortcut?: string;
  variant?: "default" | "destructive";
  visible?: boolean;
  children?: DataGridContextMenuItem[];
};

export type DataGridContextMenuIcons = {
  copy: Component;
  filter: Component;
  selection: Component;
  export: Component;
  database: Component;
  ascending: Component;
  descending: Component;
  clearSort: Component;
  cellDetails: Component;
  rowDetails: Component;
  columnDetails: Component;
  setNull: Component;
  bulkEdit: Component;
  transpose: Component;
  clone: Component;
  restore: Component;
  delete: Component;
};

export function createDataGridFilterSubmenu(options: {
  label: string;
  icon: Component;
  labels: Record<"equals" | "notEquals" | "like" | "notLike" | "lessThan" | "greaterThan" | "custom" | "isNull" | "isNotNull" | "clear", string>;
  apply: (mode: "equals" | "not-equals" | "like" | "not-like" | "less-than" | "greater-than" | "is-null" | "is-not-null") => void;
  applyCustom: () => void;
  clear: () => void;
  /** Result grids filter in memory and have no SQL condition builder (#13237). */
  hideCustom?: boolean;
}): DataGridContextMenuItem {
  const { labels } = options;
  return {
    label: options.label,
    icon: options.icon,
    children: [
      { label: labels.equals, action: () => options.apply("equals") },
      { label: labels.notEquals, action: () => options.apply("not-equals") },
      { label: labels.like, action: () => options.apply("like") },
      { label: labels.notLike, action: () => options.apply("not-like") },
      { label: labels.lessThan, action: () => options.apply("less-than") },
      { label: labels.greaterThan, action: () => options.apply("greater-than") },
      ...(options.hideCustom ? [] : [{ label: labels.custom, action: () => options.applyCustom() }]),
      { label: "", separator: true },
      { label: labels.isNull, action: () => options.apply("is-null") },
      { label: labels.isNotNull, action: () => options.apply("is-not-null") },
      { label: "", separator: true },
      { label: labels.clear, action: options.clear },
    ],
  };
}

export function createDataGridHighlightSubmenu(options: {
  label: string;
  icon: Component;
  labels: {
    duplicates: string;
    nulls: string;
    clear: string;
  };
  hasDuplicatesActive?: boolean;
  hasNullsActive?: boolean;
  canClear?: boolean;
  toggleDuplicates: () => void;
  toggleNulls: () => void;
  clear: () => void;
}): DataGridContextMenuItem {
  return {
    label: options.label,
    icon: options.icon,
    children: [
      {
        label: options.labels.duplicates,
        checked: options.hasDuplicatesActive,
        action: options.toggleDuplicates,
      },
      {
        label: options.labels.nulls,
        checked: options.hasNullsActive,
        action: options.toggleNulls,
      },
      { label: "", separator: true },
      {
        label: options.labels.clear,
        disabled: !options.canClear,
        action: options.clear,
      },
    ],
  };
}

export function createDataGridColumnFormatterSubmenu(options: {
  label: string;
  icon: Component;
  clearIcon?: Component;
  activeKind?: string;
  canClear?: boolean;
  binaryFormats?: ReadonlyArray<{ kind: string; label: string; action: () => void }>;
  openFormatterLabel: string;
  clearLabel: string;
  openFormatter: () => void;
  clear: () => void;
}): DataGridContextMenuItem {
  const formats = options.binaryFormats ?? [];
  if (!formats.length) {
    return {
      label: options.label,
      icon: options.icon,
      checked: options.canClear,
      action: options.openFormatter,
    };
  }
  return {
    label: options.label,
    icon: options.icon,
    children: [
      ...formats.map((format) => ({
        label: format.label,
        checked: options.activeKind === format.kind,
        action: format.action,
      })),
      { label: "", separator: true },
      { label: options.openFormatterLabel, icon: options.icon, action: options.openFormatter },
      { label: options.clearLabel, icon: options.clearIcon, disabled: !options.canClear, action: options.clear },
    ],
  };
}

export function createDataGridColumnContextMenuItems(options: {
  headerColumn: boolean;
  contextColumn: boolean;
  canCopyAlterSql: boolean;
  canCopyMetadata?: boolean;
  /** 当前列（或选中列）解析到了非空注释时才提供「复制列注释」。 */
  canCopyComment?: boolean;
  canFilter: boolean;
  hasSort: boolean;
  sortMode: "database" | "local";
  databaseSortEnabled?: boolean;
  frozenColumnCount?: number;
  contextVisibleColIdx?: number;
  hasColumnSelection?: boolean;
  hasUserSizedColumns?: boolean;
  /** 显式多选的可见列数量；为 undefined 时按 0 处理。 */
  selectedColumnCount?: number;
  /** 当前可见列总数，用于判断「选中列覆盖全部可见列」而禁用批量隐藏。 */
  visibleColumnCount?: number;
  /** 当前被隐藏的列数量，用于决定是否显示「显示全部列」。 */
  hiddenColumnCount?: number;
  canHideIdenticalColumns?: boolean;
  canDeleteColumn?: boolean;
  deferDeleteToDangerousMenu?: boolean;
  labels: Record<
    "copyName" | "copyComment" | "copyNames" | "details" | "copyAlterSql" | "databaseAscending" | "databaseDescending" | "localAscending" | "localDescending" | "clearSort" | "freezeToColumn" | "freezeSelectedColumns" | "unfreezeColumns" | "hideColumn" | "hideSelectedColumns" | "showAllColumnsMenu",
    string
  > &
    Partial<Record<"freezeCurrentColumn" | "unfreezeCurrentColumn" | "hideIdenticalColumns" | "copyMetadata" | "clearRememberedColumnWidths" | "deleteColumn", string>>;
  icons: Pick<DataGridContextMenuIcons, "copy" | "columnDetails" | "database" | "ascending" | "descending" | "clearSort"> & Partial<Record<"clearRememberedColumnWidths" | "deleteColumn", Component>>;
  actions: {
    copyName: () => void;
    copyComment: () => void;
    copyNames: () => void;
    details: () => void;
    copyAlterSql: () => void;
    copyMetadata?: () => void;
    sort: (direction: "asc" | "desc" | null, mode: "database" | "local") => void;
    freezeToColumn: () => void;
    freezeSelectedColumns: () => void;
    freezeCurrentColumn?: () => void;
    unfreezeCurrentColumn?: () => void;
    unfreezeColumns: () => void;
    hideColumn: () => void;
    hideSelectedColumns: () => void;
    hideIdenticalColumns?: () => void;
    showAllColumnsMenu: () => void;
    deleteColumn?: () => void;
    clearRememberedColumnWidths?: () => void;
  };
  filterSubmenu: DataGridContextMenuItem;
  formatterSubmenu?: DataGridContextMenuItem;
  highlightSubmenu?: DataGridContextMenuItem;
}): DataGridContextMenuItem[] {
  const items: DataGridContextMenuItem[] = [];
  if (options.headerColumn) {
    items.push({ label: options.labels.copyName, action: options.actions.copyName, icon: options.icons.copy });
    if (options.canCopyMetadata) items.push({ label: options.labels.copyMetadata ?? "Copy column metadata", action: options.actions.copyMetadata!, icon: options.icons.copy });
    // 只有解析到注释时才给出入口：无元数据的查询结果里永远为空，展示反而误导。
    if (options.canCopyComment) items.push({ label: options.labels.copyComment, action: options.actions.copyComment, icon: options.icons.copy });
    items.push({ label: options.labels.copyNames, action: options.actions.copyNames, icon: options.icons.copy });
    items.push({ label: options.labels.details, action: options.actions.details, icon: options.icons.columnDetails });
    if (options.canCopyAlterSql) items.push({ label: options.labels.copyAlterSql, action: options.actions.copyAlterSql, icon: options.icons.copy });
    if (options.formatterSubmenu) items.push({ label: "", separator: true }, options.formatterSubmenu);
    if (options.highlightSubmenu) items.push(...(options.formatterSubmenu ? [] : [{ label: "", separator: true }]), { ...options.highlightSubmenu, cellMenuActionId: "highlight" });
  }
  if (!options.contextColumn && !options.headerColumn) return items;
  if (options.contextColumn) {
    if (options.databaseSortEnabled !== false) {
      items.push(
        { cellMenuActionId: "databaseAscending", label: options.labels.databaseAscending, action: () => options.actions.sort("asc", "database"), icon: options.icons.database },
        { cellMenuActionId: "databaseDescending", label: options.labels.databaseDescending, action: () => options.actions.sort("desc", "database"), icon: options.icons.database },
        { label: "", separator: true },
      );
    }
    items.push(
      { cellMenuActionId: "localAscending", label: options.labels.localAscending, action: () => options.actions.sort("asc", "local"), icon: options.icons.ascending },
      { cellMenuActionId: "localDescending", label: options.labels.localDescending, action: () => options.actions.sort("desc", "local"), icon: options.icons.descending },
    );
    if (options.hasSort) items.push({ cellMenuActionId: "clearSort", label: options.labels.clearSort, action: () => options.actions.sort(null, options.sortMode), icon: options.icons.clearSort });
    if (options.canFilter) items.push({ label: "", separator: true }, { ...options.filterSubmenu, cellMenuActionId: "filter" });
    if (!options.headerColumn && options.highlightSubmenu) items.push({ label: "", separator: true }, { ...options.highlightSubmenu, cellMenuActionId: "highlight" });
  }
  if (options.contextVisibleColIdx !== undefined) {
    items.push({ label: "", separator: true });
    const selectedColumnCount = options.selectedColumnCount ?? 0;
    const visibleColumnCount = options.visibleColumnCount ?? 0;
    // 只剩一列时隐藏会被 helper 拒绝；用 disabled 明确表达，而不是静默无效。
    // 这里读 options.visibleColumnCount 而非本地默认值：字段可选，未传的调用方不应被误禁用。
    items.push({ label: options.labels.hideColumn, action: options.actions.hideColumn, disabled: options.visibleColumnCount !== undefined && options.visibleColumnCount <= 1 });
    // 仅在多选（>1）时提供批量隐藏；选中列覆盖全部可见列时禁用，而不是悄悄少隐藏一列。
    if (options.hasColumnSelection && selectedColumnCount > 1) {
      items.push({ label: options.labels.hideSelectedColumns, action: options.actions.hideSelectedColumns, disabled: visibleColumnCount > 0 && selectedColumnCount >= visibleColumnCount });
    }
    if (options.labels.hideIdenticalColumns && options.actions.hideIdenticalColumns) {
      items.push({
        cellMenuActionId: "hideIdenticalColumns",
        label: options.labels.hideIdenticalColumns,
        action: options.actions.hideIdenticalColumns,
        disabled: options.canHideIdenticalColumns === false,
      });
    }
    if ((options.hiddenColumnCount ?? 0) > 0) {
      items.push({ cellMenuActionId: "showAllColumns", label: options.labels.showAllColumnsMenu, action: options.actions.showAllColumnsMenu });
    }
    if (options.hasUserSizedColumns && options.labels.clearRememberedColumnWidths && options.actions.clearRememberedColumnWidths) {
      items.push({
        cellMenuActionId: "resetColumnWidths",
        label: options.labels.clearRememberedColumnWidths,
        action: options.actions.clearRememberedColumnWidths,
        icon: options.icons.clearRememberedColumnWidths,
      });
    }
    if ((options.frozenColumnCount ?? 0) > 0) {
      if ((options.contextVisibleColIdx ?? -1) < (options.frozenColumnCount ?? 0) && options.labels.unfreezeCurrentColumn && options.actions.unfreezeCurrentColumn) items.push({ label: options.labels.unfreezeCurrentColumn, action: options.actions.unfreezeCurrentColumn });
      items.push({ label: options.labels.unfreezeColumns, action: options.actions.unfreezeColumns });
    }
    if (!options.deferDeleteToDangerousMenu && options.canDeleteColumn !== undefined && options.actions.deleteColumn) {
      items.push({ label: "", separator: true });
      items.push({ label: options.labels.deleteColumn ?? "Delete column", action: options.actions.deleteColumn, disabled: !options.canDeleteColumn, variant: "destructive" });
    }
    if (options.hasColumnSelection) {
      items.push({ label: options.labels.freezeSelectedColumns, action: options.actions.freezeSelectedColumns });
    }
    if (options.labels.freezeCurrentColumn && options.actions.freezeCurrentColumn) items.push({ label: options.labels.freezeCurrentColumn, action: options.actions.freezeCurrentColumn });
    items.push({ label: options.labels.freezeToColumn, action: options.actions.freezeToColumn });
  } else if (options.labels.hideIdenticalColumns && options.actions.hideIdenticalColumns) {
    items.push({ label: "", separator: true });
    items.push({
      cellMenuActionId: "hideIdenticalColumns",
      label: options.labels.hideIdenticalColumns,
      action: options.actions.hideIdenticalColumns,
      disabled: options.canHideIdenticalColumns === false,
    });
    if ((options.hiddenColumnCount ?? 0) > 0) {
      items.push({ cellMenuActionId: "showAllColumns", label: options.labels.showAllColumnsMenu, action: options.actions.showAllColumnsMenu });
    }
    if (options.hasUserSizedColumns && options.labels.clearRememberedColumnWidths && options.actions.clearRememberedColumnWidths) {
      items.push({
        cellMenuActionId: "resetColumnWidths",
        label: options.labels.clearRememberedColumnWidths,
        action: options.actions.clearRememberedColumnWidths,
        icon: options.icons.clearRememberedColumnWidths,
      });
    }
  }
  return items;
}

export function createDataGridCellContextMenuItems(options: {
  hasCell: boolean;
  hasColumn: boolean;
  headerColumn: boolean;
  editable: boolean;
  hasCellSelection: boolean;
  hasEditableSelection: boolean;
  hasSelection: boolean;
  labels: Record<"cellDetails" | "columnDetails" | "rowDetails" | "setNull" | "bulkEdit" | "transpose", string>;
  icons: Pick<DataGridContextMenuIcons, "cellDetails" | "columnDetails" | "rowDetails" | "setNull" | "bulkEdit" | "transpose">;
  actions: Record<"cellDetails" | "columnDetails" | "rowDetails" | "setNull" | "bulkEdit" | "transpose", () => void>;
  binaryTextPreviewItem?: DataGridContextMenuItem | null;
  pluginDecodeItem?: DataGridContextMenuItem | null;
  importItem?: DataGridContextMenuItem | null;
  downloadItem?: DataGridContextMenuItem | null;
  foreignKeyItem?: DataGridContextMenuItem | null;
  copySubmenu: DataGridContextMenuItem;
  pasteCellItem?: DataGridContextMenuItem | null;
  revertCellItem?: DataGridContextMenuItem | null;
  clearSelectionItem?: DataGridContextMenuItem;
  generateSubmenu?: DataGridContextMenuItem;
}): DataGridContextMenuItem[] {
  const items: DataGridContextMenuItem[] = [];
  if (options.hasCell) {
    if (options.hasColumn) {
      items.push({ cellMenuActionId: "cellDetails", label: options.labels.cellDetails, action: options.actions.cellDetails, icon: options.icons.cellDetails });
      if (options.binaryTextPreviewItem) items.push({ ...options.binaryTextPreviewItem, cellMenuActionId: "binaryText" });
      if (options.pluginDecodeItem) items.push({ ...options.pluginDecodeItem, cellMenuActionId: "pluginDecode" });
      if (options.importItem) items.push({ ...options.importItem, cellMenuActionId: "binaryImport" });
      if (options.downloadItem) items.push({ ...options.downloadItem, cellMenuActionId: "downloadValue" });
      if (options.foreignKeyItem) items.push({ ...options.foreignKeyItem, cellMenuActionId: "foreignKey" });
      items.push({ cellMenuActionId: "columnDetails", label: options.labels.columnDetails, action: options.actions.columnDetails, icon: options.icons.columnDetails });
    }
    items.push({ cellMenuActionId: "rowDetails", label: options.labels.rowDetails, action: options.actions.rowDetails, icon: options.icons.rowDetails }, { label: "", separator: true });
  }
  if (!options.headerColumn) items.push({ ...options.copySubmenu, cellMenuActionId: "copy" });
  if (options.pasteCellItem) items.push({ ...options.pasteCellItem, cellMenuActionId: "paste" });
  if (options.editable && options.hasCellSelection) {
    if (!options.headerColumn) items.push({ cellMenuActionId: "setNull", label: options.labels.setNull, action: options.actions.setNull, disabled: !options.hasEditableSelection, icon: options.icons.setNull });
    items.push({ cellMenuActionId: "bulkEdit", label: options.labels.bulkEdit, action: options.actions.bulkEdit, disabled: !options.hasEditableSelection, icon: options.icons.bulkEdit });
    if (options.generateSubmenu) items.push({ ...options.generateSubmenu, cellMenuActionId: "generate" });
  }
  if (options.editable && options.revertCellItem) items.push({ ...options.revertCellItem, cellMenuActionId: "revertCell" });
  if (options.hasCell) items.push({ cellMenuActionId: "transpose", label: options.labels.transpose, action: options.actions.transpose, icon: options.icons.transpose });
  if (options.hasSelection && options.clearSelectionItem) items.push({ ...options.clearSelectionItem, cellMenuActionId: "clearSelection" });
  return items;
}

export function createDataGridRowContextMenuItems(options: {
  editable: boolean;
  hasRow: boolean;
  canClone: boolean;
  deleted: boolean;
  canDelete: boolean;
  revertRowItem?: DataGridContextMenuItem | null;
  deferDeleteToDangerousMenu?: boolean;
  labels: Record<"clone" | "restore" | "delete", string>;
  icons: Pick<DataGridContextMenuIcons, "clone" | "restore" | "delete">;
  actions: Record<"clone" | "restore" | "delete", () => void>;
}): DataGridContextMenuItem[] {
  if (!options.editable || !options.hasRow) return [];
  const items: DataGridContextMenuItem[] = [{ label: "", separator: true }];
  if (options.canClone) items.push({ cellMenuActionId: "cloneRow", label: options.labels.clone, action: options.actions.clone, icon: options.icons.clone });
  if (options.revertRowItem) items.push({ ...options.revertRowItem, cellMenuActionId: "revertRowChanges" });
  if (options.deleted) items.push({ cellMenuActionId: "restoreRow", label: options.labels.restore, action: options.actions.restore, icon: options.icons.restore });
  else if (options.canDelete && !options.deferDeleteToDangerousMenu) items.push({ label: options.labels.delete, action: options.actions.delete, icon: options.icons.delete, variant: "destructive" });
  items.push({ label: "", separator: true });
  return items;
}

export function createDataGridContextMenuItems(...groups: Array<readonly DataGridContextMenuItem[]>): DataGridContextMenuItem[] {
  return groups.flat();
}

export type DataGridColumnSortState = {
  column: string | null;
  columnIndex: number | null;
  direction: "asc" | "desc";
  mode: "database" | "local";
};

type SortMenuLabels = {
  databaseAscending: string;
  databaseDescending: string;
  currentPageAscending: string;
  currentPageDescending: string;
  appendCurrentPageAscending?: string;
  appendCurrentPageDescending?: string;
  removeColumn?: string;
  clear: string;
};

type SortMenuIcons = {
  database: Component;
  ascending: Component;
  descending: Component;
  clear: Component;
};

export function dataGridColumnIsSorted(state: DataGridColumnSortState, column: string, columnIndex: number): boolean {
  return state.column === column && state.columnIndex === columnIndex;
}

export function dataGridSelectedSortMenuValue(state: DataGridColumnSortState, column: string, columnIndex: number, isMultiLocalSort = false): string | undefined {
  if (!dataGridColumnIsSorted(state, column, columnIndex)) return undefined;
  if (isMultiLocalSort && state.mode === "local") return `local-append-${state.direction}`;
  return `${state.mode}-${state.direction}`;
}

export function createDataGridSortMenuItems(options: {
  column: string;
  columnIndex: number;
  state: DataGridColumnSortState;
  labels: SortMenuLabels;
  icons: SortMenuIcons;
  databaseSortEnabled?: boolean;
  canAppendLocalSort?: boolean;
  canRemoveSingleSort?: boolean;
  isMultiLocalSort?: boolean;
}): DataGridColumnMenuItem[] {
  const { column, columnIndex, state, labels, icons, databaseSortEnabled = true, canAppendLocalSort = false, canRemoveSingleSort = false, isMultiLocalSort = false } = options;
  const sorted = dataGridColumnIsSorted(state, column, columnIndex);
  const showAppendItems = canAppendLocalSort && !!labels.appendCurrentPageAscending && !!labels.appendCurrentPageDescending;
  const showRemoveItem = canRemoveSingleSort && sorted && !!labels.removeColumn;
  return [
    ...(databaseSortEnabled
      ? [
          { label: labels.databaseAscending, value: "database-asc", icon: icons.database, checked: !isMultiLocalSort && sorted && state.direction === "asc" && state.mode === "database" },
          { label: labels.databaseDescending, value: "database-desc", icon: icons.database, checked: !isMultiLocalSort && sorted && state.direction === "desc" && state.mode === "database" },
        ]
      : []),
    { label: labels.currentPageAscending, value: "local-asc", icon: icons.ascending, checked: !isMultiLocalSort && sorted && state.direction === "asc" && state.mode === "local", separatorBefore: databaseSortEnabled },
    { label: labels.currentPageDescending, value: "local-desc", icon: icons.descending, checked: !isMultiLocalSort && sorted && state.direction === "desc" && state.mode === "local" },
    ...(showAppendItems
      ? [
          { label: labels.appendCurrentPageAscending!, value: "local-append-asc", icon: icons.ascending, checked: isMultiLocalSort && sorted && state.direction === "asc" && state.mode === "local", separatorBefore: true },
          { label: labels.appendCurrentPageDescending!, value: "local-append-desc", icon: icons.descending, checked: isMultiLocalSort && sorted && state.direction === "desc" && state.mode === "local" },
        ]
      : []),
    ...(showRemoveItem ? [{ label: labels.removeColumn!, value: "remove", icon: icons.clear, separatorBefore: true }] : []),
    { label: labels.clear, value: "clear", icon: icons.clear, disabled: !sorted, separatorBefore: !showRemoveItem },
  ];
}

export function createDataGridCompactColumnActionItems(options: {
  labels: { formatter: string; clearFormatter: string; localFilter: string; serverFilter: string };
  icons: { formatter: Component; clearFormatter: Component; filter: Component; database: Component };
  formatterAvailable: boolean;
  formatterActive: boolean;
  serverFilterAvailable: boolean;
}): DataGridColumnMenuItem[] {
  const { labels, icons } = options;
  return [
    { label: labels.formatter, value: "formatter", icon: icons.formatter, disabled: !options.formatterAvailable, checked: options.formatterActive },
    { label: labels.localFilter, value: "localFilter", icon: icons.filter },
    ...(options.serverFilterAvailable ? [{ label: labels.serverFilter, value: "serverFilter", icon: icons.database }] : []),
    { label: labels.clearFormatter, value: "clearFormatter", icon: icons.clearFormatter, disabled: !options.formatterActive, separatorBefore: true },
  ];
}
