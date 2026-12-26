/** Stable settings IDs are independent of the selected rows, column names and menu language. */
const view = {
  cellDetails: "grid.openCellDetailsDialog",
  rowDetails: "grid.openRowDetailsDialog",
  columnDetails: "grid.openColumnDetailsDialog",
  foreignKey: "menuCustomization.gridForeignKey",
  filter: "grid.filter",
  highlight: "grid.highlight",
  transpose: "grid.transpose",
  binaryText: "grid.binaryTextPreview",
  pluginDecode: "grid.pluginDecode",
  layerPreview: "grid.layerPreview",
  snapshot: "gridSnapshot.open",
  refresh: "grid.refresh",
};
const clipboard = {
  copy: "grid.copy",
  copyName: "grid.copyColumnName",
  copyNames: "grid.copyColumnNames",
  copyMetadata: "grid.copyColumnMetadata",
  copyComment: "grid.copyColumnComment",
  copyAlterSql: "grid.copyAlterColumnSql",
  copyAddColumnSql: "grid.copyAddColumnSql",
  paste: "grid.pasteCellText",
};
const organize = {
  databaseAscending: "grid.sortDatabaseAscending",
  databaseDescending: "grid.sortDatabaseDescending",
  localAscending: "grid.sortCurrentPageAscending",
  localDescending: "grid.sortCurrentPageDescending",
  clearSort: "grid.clearSort",
  hideColumn: "grid.hideColumn",
  hideSelected: "menuCustomization.gridHideSelected",
  hideIdenticalColumns: "grid.hideIdenticalColumns",
  showAllColumns: "grid.showAllColumnsMenu",
  resetColumnWidths: "grid.clearRememberedColumnWidths",
  freezeCurrent: "grid.freezeCurrentColumn",
  freezeSelected: "menuCustomization.gridFreezeSelected",
  freezeToColumn: "grid.freezeToColumn",
  unfreezeCurrent: "grid.unfreezeCurrentColumn",
  unfreezeAll: "menuCustomization.gridUnfreezeAll",
  clearSelection: "grid.clearSelection",
};
const edit = {
  cloneRow: "grid.cloneRow",
  revertRowChanges: "grid.revertRowChanges",
  restoreRow: "grid.restoreRow",
  bulkEdit: "grid.bulkEditSelection",
  generate: "grid.generateValue",
  setNull: "grid.setNull",
  revertCell: "grid.revertCell",
  destructive: "common.delete",
};
const transfer = {
  export: "grid.export",
  openWith: "tableToolbox.openWith",
  binaryImport: "grid.importBinaryValue",
  downloadValue: "grid.downloadBinaryValue",
  downloadSnapshot: "grid.downloadSnapshotValue",
};

export const RESULT_GRID_MENU_DOMAINS = { view, clipboard, organize, edit, transfer };
export const RESULT_GRID_MENU_LABEL_KEYS = { ...view, ...clipboard, ...organize, ...edit, ...transfer };
