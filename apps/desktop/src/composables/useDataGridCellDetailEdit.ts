import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { canFormatCellDetailJson, compactJsonText, formatJsonText, looksLikeJsonContainerText, valueEditorActions, type CellDetailTab } from "@/lib/dataGrid/cellDetailPresentation";
import type { DataGridCellDetail } from "@/lib/dataGrid/dataGridDetail";
import { dataGridCellEditorText, isDecodedPostgresArray } from "@/lib/dataGrid/dataGridCellCoercion";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { createJsonValueDiffSnapshot, isJsonValueDiffAvailable, type JsonValueDiffContext, type JsonValueDiffSnapshot } from "@/lib/dataGrid/jsonValueDiff";
import type { ColumnInfo, DatabaseType } from "@/types/database";

interface DetailEditRowItem {
  sourceIndex?: number;
  isNew: boolean;
  isDeleted: boolean;
}

export interface UseDataGridCellDetailEditOptions {
  activeDetail: ComputedRef<DataGridCellDetail | null>;
  activeTab: Ref<CellDetailTab>;
  jsonFormatted: ComputedRef<boolean>;
  databaseType: ComputedRef<DatabaseType | undefined>;
  resultRows: ComputedRef<readonly (readonly CellValue[])[]>;
  getColumnInfo: (columnIndex: number) => ColumnInfo | Pick<ColumnInfo, "data_type"> | undefined;
  cellEditorText?: (value: CellValue, columnIndex: number) => string;
  normalizeEditorInput?: (value: string, columnIndex: number) => string;
  nullValue?: (columnIndex: number) => string | null;
  getRowItem: (rowId: number) => DetailEditRowItem | undefined;
  hydrateLargeValueCell: (rowId: number, columnIndex: number) => Promise<boolean>;
  applyCellValue: (rowId: number, columnIndex: number, value: string | null) => void;
  restoreCellValue: (rowId: number, columnIndex: number) => boolean | void;
  syncEditor: (value: string, columnType?: string) => void;
  refreshDetail: () => void;
  warnFormattedJsonEdit: (detail: DataGridCellDetail, force?: boolean) => void;
}

export function useDataGridCellDetailEdit(options: UseDataGridCellDetailEditOptions) {
  const detailEditValue = ref("");
  const detailEditOriginalValue = ref("");
  const isEditingDetail = ref(false);
  const detailValueDiffOpen = ref(false);
  const detailValueDiffSnapshot = ref<Readonly<JsonValueDiffSnapshot> | null>(null);
  let allowActiveCellDetailResync = false;
  let lastSyncedDetailCellKey: string | null = null;
  let detailEditGeneration = 0;

  const hasPendingDetailEditorDraft = computed(() => isEditingDetail.value && detailEditValue.value !== detailEditOriginalValue.value);
  const detailJsonDiffContext = computed<JsonValueDiffContext | null>(() => {
    const detail = options.activeDetail.value;
    if (!detail) return null;
    return {
      columnName: detail.column,
      columnType: detail.type,
      originalValue: detailEditOriginalValue.value,
      isEditable: detail.isEditable,
      isEditing: isEditingDetail.value,
    };
  });
  const showDetailJsonCompare = computed(() => {
    const context = detailJsonDiffContext.value;
    return !!context && isJsonValueDiffAvailable(context);
  });
  const canCompareDetailJson = computed(() => showDetailJsonCompare.value && hasPendingDetailEditorDraft.value);
  const activeValueEditorActions = computed(() => {
    const detail = options.activeDetail.value;
    return valueEditorActions({
      canSetNull: !!detail?.isEditable && detail.value !== null,
      canFormatJson: !!detail?.isEditable && canFormatCellDetailJson(detail.value, detail.type),
    });
  });

  function editorText(value: CellValue, columnIndex: number): string {
    const columnInfo = options.getColumnInfo(columnIndex);
    const databaseType = options.databaseType.value;
    if (isDecodedPostgresArray(value, databaseType, columnInfo?.data_type)) return JSON.stringify(value, null, 2);
    if (options.cellEditorText) return options.cellEditorText(value, columnIndex);
    return dataGridCellEditorText({ value, databaseType, columnInfo });
  }

  function activeDetailEditorText(detail: DataGridCellDetail): string {
    if (options.jsonFormatted.value && detail.formattedJson) return detail.formattedJson;
    return editorText(detail.value, detail.colIndex);
  }

  /**
   * Structured values open in the value editor as a pretty-printed draft
   * (issue #12416). The baseline is formatted too, so an untouched draft still
   * commits the stored raw text — `commitDetailEdit` falls back to
   * `detail.value` while the draft matches its baseline.
   */
  function autoFormattedEditorText(value: string, columnType?: string): string {
    if (!canFormatCellDetailJson(value, columnType)) return value;
    return formatJsonText(value) ?? value;
  }

  function resetDetailEdit() {
    detailEditGeneration += 1;
    isEditingDetail.value = false;
    detailEditValue.value = "";
    detailEditOriginalValue.value = "";
    lastSyncedDetailCellKey = null;
  }

  function resyncDetailEdit() {
    if (!isEditingDetail.value) return;
    const detail = options.activeDetail.value;
    if (options.activeTab.value === "valueEditor" && detail?.isEditable) {
      const value = autoFormattedEditorText(editorText(detail.value, detail.colIndex), detail.type);
      detailEditValue.value = value;
      detailEditOriginalValue.value = value;
      syncEditorFromDetailEdit();
      lastSyncedDetailCellKey = `${detail.rowId}:${detail.colIndex}`;
      isEditingDetail.value = true;
      return;
    }
    resetDetailEdit();
  }

  function syncEditorFromDetailEdit() {
    options.syncEditor(detailEditValue.value, options.activeDetail.value?.type);
  }

  watch(options.activeTab, (tab) => {
    if (tab === "valueEditor") {
      void startDetailEdit();
    } else {
      resetDetailEdit();
    }
  });

  watch(options.activeDetail, (detail) => {
    if (options.activeTab.value !== "valueEditor") return;
    if (!detail?.isEditable) {
      resetDetailEdit();
      return;
    }
    const cellKey = `${detail.rowId}:${detail.colIndex}`;
    const isSameCellStillEditing = isEditingDetail.value && cellKey === lastSyncedDetailCellKey;
    lastSyncedDetailCellKey = cellKey;
    if (isSameCellStillEditing && !allowActiveCellDetailResync) return;
    allowActiveCellDetailResync = false;
    const value = autoFormattedEditorText(editorText(detail.value, detail.colIndex), detail.type);
    detailEditValue.value = value;
    detailEditOriginalValue.value = value;
    syncEditorFromDetailEdit();
    isEditingDetail.value = true;
  });

  async function startDetailEdit(generation = detailEditGeneration) {
    const initialDetail = options.activeDetail.value;
    if (!initialDetail || !initialDetail.isEditable) return;
    const initialCellKey = `${initialDetail.rowId}:${initialDetail.colIndex}`;
    if (!(await options.hydrateLargeValueCell(initialDetail.rowId, initialDetail.colIndex))) return;
    if (generation !== detailEditGeneration) return;
    const detail = options.activeDetail.value;
    if (!detail || !detail.isEditable || `${detail.rowId}:${detail.colIndex}` !== initialCellKey) return;
    options.warnFormattedJsonEdit(detail);
    const value = autoFormattedEditorText(activeDetailEditorText(detail), detail.type);
    detailEditValue.value = value;
    detailEditOriginalValue.value = value;
    syncEditorFromDetailEdit();
    isEditingDetail.value = true;
  }

  function commitDetailEdit() {
    const detail = options.activeDetail.value;
    if (!detail || !isEditingDetail.value) return;
    isEditingDetail.value = false;
    const item = options.getRowItem(detail.rowId);
    if (!item || item.isDeleted) return;
    const unchanged = detailEditValue.value === detailEditOriginalValue.value;
    if (unchanged && isDecodedPostgresArray(detail.value, options.databaseType.value, detail.type)) return;
    const value = unchanged && (typeof detail.value === "string" || detail.value === null) ? detail.value : (options.normalizeEditorInput?.(detailEditValue.value, detail.colIndex) ?? detailEditValue.value);
    options.applyCellValue(detail.rowId, detail.colIndex, value);
    detailEditOriginalValue.value = detailEditValue.value;
    allowActiveCellDetailResync = true;
    options.refreshDetail();
  }

  function cancelDetailEdit() {
    resetDetailEdit();
  }

  function cancelValueEditorEdit() {
    const detail = options.activeDetail.value;
    if (!detail || !detail.isEditable) return;
    const value = editorText(detail.value, detail.colIndex);
    detailEditValue.value = value;
    detailEditOriginalValue.value = value;
    syncEditorFromDetailEdit();
    isEditingDetail.value = true;
  }

  function commitValueEditorEdit() {
    commitDetailEdit();
    if (options.activeTab.value === "valueEditor") isEditingDetail.value = true;
  }

  function restoreDetailOriginalValue() {
    const detail = options.activeDetail.value;
    if (!detail || !detail.isEditable) return;
    const item = options.getRowItem(detail.rowId);
    if (!item || item.isDeleted) return;
    let restoredValue: CellValue = null;
    if (!item.isNew && item.sourceIndex !== undefined) {
      restoredValue = options.resultRows.value[item.sourceIndex]?.[detail.colIndex] ?? null;
    }
    options.restoreCellValue(detail.rowId, detail.colIndex);
    const value = editorText(restoredValue, detail.colIndex);
    detailEditValue.value = value;
    detailEditOriginalValue.value = value;
    syncEditorFromDetailEdit();
    isEditingDetail.value = options.activeTab.value === "valueEditor";
    options.refreshDetail();
  }

  function setValueEditorNull() {
    const detail = options.activeDetail.value;
    if (!detail || !detail.isEditable) return;
    const value = options.nullValue?.(detail.colIndex) ?? null;
    setDetailNull();
    detailEditValue.value = editorText(value, detail.colIndex);
    detailEditOriginalValue.value = detailEditValue.value;
    syncEditorFromDetailEdit();
    isEditingDetail.value = options.activeTab.value === "valueEditor";
  }

  function formatValueEditorJson() {
    const detail = options.activeDetail.value;
    if (!detail || !canFormatCellDetailJson(detailEditValue.value, detail.type)) return;
    detailEditValue.value = formatJsonText(detailEditValue.value) ?? detailEditValue.value;
    syncEditorFromDetailEdit();
    options.warnFormattedJsonEdit(detail, true);
  }

  // 与 formatValueEditorJson 相同的草稿格式化，但不弹「正在编辑格式化后的 JSON」
  // 提示：用户是在单元格详情面板里主动点「格式化 JSON」展开草稿（issue #9832）。
  function formatDetailJsonDraft() {
    const detail = options.activeDetail.value;
    if (!detail || !canFormatCellDetailJson(detailEditValue.value, detail.type)) return;
    detailEditValue.value = formatJsonText(detailEditValue.value) ?? detailEditValue.value;
    syncEditorFromDetailEdit();
  }

  function compactDetailJson() {
    const detail = options.activeDetail.value;
    if (!detail || !canFormatCellDetailJson(detailEditValue.value, detail.type)) return;
    detailEditValue.value = compactJsonText(detailEditValue.value) ?? detailEditValue.value;
    syncEditorFromDetailEdit();
  }

  function openDetailJsonCompare() {
    const context = detailJsonDiffContext.value;
    if (!context) return;
    const snapshot = createJsonValueDiffSnapshot({ ...context, currentValue: detailEditValue.value });
    if (!snapshot) return;
    detailValueDiffSnapshot.value = snapshot;
    detailValueDiffOpen.value = true;
  }

  function setDetailNull() {
    const detail = options.activeDetail.value;
    if (!detail || !detail.isEditable) return;
    const item = options.getRowItem(detail.rowId);
    if (!item || item.isDeleted) return;
    options.applyCellValue(detail.rowId, detail.colIndex, options.nullValue?.(detail.colIndex) ?? null);
    resetDetailEdit();
    options.refreshDetail();
  }

  return {
    detailEditValue,
    detailEditOriginalValue,
    isEditingDetail,
    detailValueDiffOpen,
    detailValueDiffSnapshot,
    hasPendingDetailEditorDraft,
    detailJsonDiffContext,
    showDetailJsonCompare,
    canCompareDetailJson,
    activeValueEditorActions,
    resetDetailEdit,
    resyncDetailEdit,
    syncEditorFromDetailEdit,
    startDetailEdit,
    commitDetailEdit,
    cancelDetailEdit,
    cancelValueEditorEdit,
    commitValueEditorEdit,
    restoreDetailOriginalValue,
    setValueEditorNull,
    formatValueEditorJson,
    formatDetailJsonDraft,
    compactDetailJson,
    openDetailJsonCompare,
    setDetailNull,
    looksLikeJsonContainerText,
  };
}
