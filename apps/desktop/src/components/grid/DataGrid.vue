<script setup lang="ts">
import QueryTimingDetails from "./QueryTimingDetails.vue";
import { applyTableDdlPreviewPreferences } from "@/lib/sql/ddlDisplay";
import { ddlTextPreferencesFrom, type DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import { applyDdlSearchMarks } from "@/lib/sql/ddlSearchMarks";
import { isAiPromptImeCompositionEvent } from "@/lib/ai/aiPromptKeyboard";
import DdlStorageToggle from "@/components/objects/DdlStorageToggle.vue";

import { useUpdateBlocker } from "@/lib/app/updatePreparation";
import { useQuerySearchScope } from "@/composables/useQuerySearchScope";
import { useResultViewUpdateTiming } from "@/composables/useResultViewUpdateTiming";
import { computed, nextTick, onMounted, onUnmounted, onActivated, onDeactivated, ref, shallowRef, toRaw, useSlots, watch, defineAsyncComponent, type Component, type CSSProperties } from "vue";
import { useI18n } from "vue-i18n";
import { RecycleScroller } from "vue-virtual-scroller";
import {
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  ArrowUpRight,
  ExternalLink,
  Download,
  Upload,
  FileUp,
  Trash2,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Search,
  Inbox,
  SearchX,
  ShieldCheck,
  Code2,
  Copy,
  ClipboardPaste,
  Loader2,
  X,
  Undo2,
  WrapText,
  Info,
  Rows3,
  ChartColumn,
  RotateCcw,
  Pencil,
  Filter,
  SquareDashed,
  CopyPlus,
  Hash,
  KeyRound,
  Link2,
  LockOpen,
  ListTree,
  Maximize2,
  RefreshCw,
  Plus,
  TableProperties,
  Network,
  UserRound,
  Database,
  Eraser,
  Columns3,
  PencilRuler,
  Pin,
  Bookmark,
  Settings2,
  WandSparkles,
  Camera,
  AlertTriangle,
  FileSpreadsheet,
  Globe2,
  Highlighter,
  Blocks,
  MoreHorizontal,
} from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import QueryLoadingState from "@/components/common/QueryLoadingState.vue";
import DataGridBusyOverlay from "@/components/grid/DataGridBusyOverlay.vue";
import { DATA_GRID_CLIPBOARD_BATCH_CHARS, DataGridClipboardCapacityError, dataGridPendingRowLimit, dataGridPreparationBatchSize, type DataGridRowPreparationOptions, type DataGridRowPreparationProgress } from "@/lib/dataGrid/dataGridRowPreparation";
import ConnectionWatermark from "@/components/common/ConnectionWatermark.vue";
import { resolveConnectionWatermark } from "@/lib/connection/connectionWatermark";
import CustomContextMenu, { type ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import { cellMenuPreferenceModel, type CellMenuItem, type CellMenuPreferences } from "@/lib/dataGrid/cellMenuPreferences";
import { buildResultGridMenu } from "@/lib/dataGrid/resultGridMenuLayout";
import LightDropdownMenu from "@/components/ui/LightDropdownMenu.vue";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import ErrorBanner from "@/components/ui/ErrorBanner.vue";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import DataGridValueTransform from "@/components/grid/DataGridValueTransform.vue";
import DataGridCellDetailPanel from "@/components/grid/DataGridCellDetailPanel.vue";
import DataGridPagination from "@/components/grid/DataGridPagination.vue";
import DataGridSearchBar from "@/components/grid/DataGridSearchBar.vue";
import DataGridToolbar from "@/components/grid/DataGridToolbar.vue";
import DataGridVirtualRowIdentifier from "@/components/grid/DataGridVirtualRowIdentifier.vue";
import DataGridExtractorDialog from "@/components/grid/DataGridExtractorDialog.vue";
import DataGridColumnHeader from "@/components/grid/DataGridColumnHeader.vue";
import { dataGridColumnSourceText } from "@/lib/dataGrid/columnSourceText";
import { formatDataGridColumnMetadataForCopy } from "@/lib/dataGrid/dataGridColumnMetadataCopy";
import DataGridQueryControls from "@/components/grid/DataGridQueryControls.vue";
import DataGridFilterBuilder from "@/components/grid/DataGridFilterBuilder.vue";
import DataGridFilterModeOrderDialog from "@/components/grid/DataGridFilterModeOrderDialog.vue";
import DataGridFilterGroupControls from "@/components/grid/DataGridFilterGroupControls.vue";
import DataGridFilterWorkbench from "@/components/grid/DataGridFilterWorkbench.vue";
import DataGridTextFilterWorkbench from "@/components/grid/DataGridTextFilterWorkbench.vue";
import DataGridSortWorkbench from "@/components/grid/DataGridSortWorkbench.vue";
import DataGridTextSortWorkbench from "@/components/grid/DataGridTextSortWorkbench.vue";
import DataGridTableInfoPanels from "@/components/grid/DataGridTableInfoPanels.vue";
import { isDataGridViewTable } from "@/lib/dataGrid/dataGridDropColumn";
import { loadDorisTableLayout } from "@/lib/table/dorisLayout";
import DataGridColumnFilterPopover from "@/components/grid/DataGridColumnFilterPopover.vue";
import DataGridCellDetailHeader from "@/components/grid/DataGridCellDetailHeader.vue";
import DataGridCellDetailHexViewer from "@/components/grid/DataGridCellDetailHexViewer.vue";
import DataGridCellDetailTextPreview from "@/components/grid/DataGridCellDetailTextPreview.vue";
import DataGridCellDetailForeignKey, { type ForeignKeyRowPreviewState } from "@/components/grid/DataGridCellDetailForeignKey.vue";
import TemporalCellEditor from "@/components/grid/TemporalCellEditor.vue";
import EnumCellEditor from "@/components/grid/EnumCellEditor.vue";
import DataGridReadonlyTextSelection from "@/components/grid/DataGridReadonlyTextSelection.vue";
import ObjectDependenciesPanel from "@/components/objects/ObjectDependenciesPanel.vue";
import { objectDependencyTarget, type ObjectDependencyTarget, type ObjectDetailsSection } from "@/lib/database/objectDependencyDetails";
import type { SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";
import GridSnapshotDialog from "@/components/grid/GridSnapshotDialog.vue";
import type { QueryResult, ColumnInfo, ConstraintInfo, DatabaseType, DorisTableLayout, ForeignKeyInfo, IndexInfo, ObjectStatistics, PgTablePartitioning, TriggerInfo, TableInfoTab, QueryResultSourceColumnRef, QueryPageJumpProgress } from "@/types/database";
import { isQueryExecutionErrorResult, queryResultFailure, resultPaginationFailures } from "@/lib/query/queryResultError";
import { shouldNavigateFromTableInfoColumnClick } from "@/lib/table/tableInfoColumnNavigation";
import { tableInfoTabForDrawerToggle } from "@/lib/table/tableInfoTabPreference";
import { findTableStatistics } from "@/lib/dataGrid/tableInfoOverview";
import * as api from "@/lib/backend/api";
import type { SqlInsertMode } from "@/lib/export/sqlInsertMode";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { dataGridCellDisplayText, dataGridCellEditorText } from "@/lib/dataGrid/dataGridCellCoercion";
import { resolveDataGridBusyStartedAt } from "@/lib/dataGrid/dataGridBusyElapsed";
import { buildDataGridMultiColumnAlterSql, resolveDataGridAlterTargetColumns } from "@/lib/dataGrid/dataGridCopyAlterSql";
import { buildTableSelectSql, normalizeWhereInput, qualifyTableReferencesInSql, quoteTableDataIdentifier } from "@/lib/table/tableSelectSql";
import { dataGridExecutedQueryConditions } from "@/lib/dataGrid/dataGridExecutedQuery";
import { uuid } from "@/lib/common/utils";
import { generateCellValues, type CellValueGenerationKind, type CellValueGenerationOptions } from "@/lib/dataGrid/cellValueGeneration";
import {
  formatMongoPageJson,
  MONGO_PAGE_JSON_PREVIEW_MAX_LENGTH,
  MONGO_DOCUMENT_GRID_NULL,
  mongoDocumentGridClipboardText,
  mongoDocumentGridDisplayText,
  mongoDocumentGridEditorText,
  mongoDocumentGridExternalValue,
  mongoDocumentGridInputValue,
  mongoDocumentGridNumericValue,
  mongoDocumentRelaxedExtendedJson,
} from "@/lib/mongo/mongoDocumentValues";
import { compactHeaderColumnType, formatMetadataColumnTypeLabel, isNumericColumnType, isUuidColumnType, resolveDataGridTypeVisualKind, resolveHeaderColumnType, resolveResultColumnType, shortHeaderTypeName } from "@/lib/dataGrid/dataGridColumnType";
import { displayColumnDataType } from "@/lib/database/postgresTypeDisplay";
import { useDuplicateColumnNotice } from "./useDuplicateColumnNotice";
import { dedupeResultColumnNames } from "@/lib/sql/resultColumnNames";
import { dataGridCellTextClass, dataGridTypeVisualClass } from "@/lib/dataGrid/dataGridCellTextVisual";
import { DATA_GRID_TYPE_COLOR_KEYS, resolveActiveDataGridTypeColors } from "@/lib/dataGrid/dataGridTypeColorScheme";
import {
  canDeleteExistingTdengineRows,
  canEditExistingTableRows,
  canInsertTableRows,
  canUseKeylessRowPredicate,
  hasCompleteTdengineRowIdentity,
  hiveTablePropertiesIndicateTransactional,
  isClickHouseExistingRowReadonlyColumn,
  isHiddenGridColumn,
  isSalesforceExistingRowReadonlyColumn,
  isSalesforceNewRowReadonlyColumn,
  isTdengineExistingRowReadonlyColumn,
  isTdengineStableTableType,
  shouldIncludeSyntheticRowId,
  showsKeylessEditWarning,
  postgresTupleLocatorUnsupportedEngine,
} from "@/lib/table/tableEditing";
import { rowIdLocatorTableKey, rowIdLocatorUnsupported } from "@/lib/table/tableRowIdSupport";
import { clickHouseResultFilterSource } from "@/lib/dataGrid/clickHouseResultFilterSql";
import { buildDataGridConditionalUpdateSql, buildDataGridContextFilterCondition, buildDataGridCountSql, buildHiveTablePropertiesSql, type DataGridColumnInfo, type DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import { sumGridCountValues } from "@/lib/dataGrid/dataGridCountValue";
import {
  buildVisibleTransposeRows,
  averageTransposeRecordWidth,
  calculateTransposeInfoWidth,
  calculateTransposeRecordWidth,
  defaultTransposeInfoWidth,
  defaultTransposeRecordWidth,
  minTransposeFieldWidth,
  minTransposeInfoWidth,
  minTransposeRecordWidth,
  nextContextTransposeState,
  nextKeyboardTransposeState,
  nextTransposeState,
  nextTransposeStateForRecordCount,
  restoreDataGridAfterTranspose,
  shouldAutoTransposeSingleRow,
  transposeRecordWidthsForDensity,
  transposeEndAlignmentSpacerWidth,
  transposeFieldWidth,
  transposeScrollLeftForRecord,
  transposeScrollTopForField,
  visibleTransposeRecordWindow,
  type TransposeScrollAlignment,
} from "@/lib/dataGrid/dataGridTranspose";
import { canApplyGridSelectionValue, canDeleteGridRowItem, canEditGridCellDetail, shouldShowQuickEntryDraftRow, type RowStatusFilter } from "@/lib/dataGrid/gridRowStatus";
import { matchesResultClientFilter, type ResultClientFilter, type ResultClientFilterMode } from "@/lib/dataGrid/gridClientFilter";
import { displayCellValue, firstLineCellDisplayValue, gridCellDisplayValue, limitDataGridCellDisplay, SQLSERVER_DATA_GRID_CELL_DISPLAY_MAX_LENGTH, type CellValue } from "@/lib/dataGrid/cellValue";
import { cellExternalUrl } from "@/lib/dataGrid/cellExternalUrl";
import { getApplicablePreviewActions, type PreviewAction } from "@/lib/dataGrid/resultPreviewRegistry";
import "@/lib/dataGrid/geometryMapPreview";
import { isHexGeometry, looksLikeWkt, parseWktGeometry } from "@/lib/dataGrid/geometryPreview";
import {
  BINARY_CELL_DOWNLOAD_MODES,
  BINARY_COLUMN_FORMATS,
  BinaryCellImportTooLargeError,
  binaryCellBytesToHexValue,
  binaryCellDisplayText,
  binaryCellDownloadFileName,
  binaryCellDownloadPayload,
  binaryCellClipboardText,
  canImportBinaryCellFile,
  canDownloadBinaryCellValue,
  downloadBinaryCellPayload,
  formatBinaryCellByteSize,
  binaryCellUtf8Text,
  hasUnsafeOpaqueAggregateStatePredicate,
  isBinaryCellTextEditable,
  isBinaryCellColumnType,
  isBinaryColumnFormat,
  isOpaqueAggregateStateColumnType,
  mergeOpaqueReadonlyColumnIndexes,
  openBinaryCellFile,
  parseBinaryCellBytes,
  retainBinaryCellDownloadMenuForHover,
  type BinaryCellDownloadMode,
} from "@/lib/dataGrid/binaryCellDownload";
import { buildBinaryHexViewRows } from "@/lib/dataGrid/binaryHexViewer";
import { canFormatCellDetailJson, defaultCellDetailTab, isGeometryColumnType, linkedCellDetailTarget, looksLikeJsonContainerText, visibleCellDetailTabs, type CellDetailTab } from "@/lib/dataGrid/cellDetailPresentation";
import {
  buildDataGridCellDetail,
  buildDataGridColumnDetail,
  buildDataGridRowDetail,
  buildDeleteRowConfirmDetails,
  CELL_DETAIL_VALUE_PREVIEW_MAX_LENGTH,
  dataGridColumnDetailJson,
  dataGridColumnDetailTsv,
  dataGridRowDetailJson,
  dataGridRowDetailTsv,
  type DataGridCellDetail,
} from "@/lib/dataGrid/dataGridDetail";
import { parseDataGridWhereCondition, structuredImportColumnTypesFor } from "@/lib/dataGrid/dataGridWhereConditionParser";
import { adjacentDataGridDetailIndex, type DataGridDetailNavigationDelta } from "@/lib/dataGrid/dataGridDetailNavigation";
import { applyColumnFormatter, DataGridDateTimePatterns, displayTimeZoneOption, formatIoTDBTimestampEditorValue, iotdbTimestampFractionDigits, iotdbTimestampPrecision, parseIoTDBTimestampEditorValue, resolveColumnFormatter, type ColumnFormatterConfig } from "@/lib/dataGrid/columnFormatter";
import { temporalCellEditorConfig, type TemporalCellEditorConfig } from "@/lib/dataGrid/dataGridTemporalEditor";
import {
  BOOLEAN_CELL_EDITOR_VALUES,
  booleanCellDisplayText,
  booleanCellEditorDisplayValues,
  booleanCellEditorValue,
  isBooleanCellValue,
  isBooleanColumnType,
  isPointInBooleanCheckbox,
  nextBooleanCellValue,
  normalizeBooleanCellValue,
  parseBooleanCellEditorValue,
} from "@/lib/dataGrid/dataGridBooleanColumn";
import { resolveDataGridColumnNullability, resolveDataGridColumnsByResultIndex } from "@/lib/dataGrid/dataGridColumnMetadata";
import { resolveDataGridNewRowCellPlaceholder } from "@/lib/dataGrid/dataGridDefaultPlaceholder";
import {
  isCancelSearchShortcut,
  isCopyCurrentRowShortcut,
  isDeleteCurrentRowShortcut,
  isEditCellShortcut,
  isEditTableStructureShortcut,
  isFocusSearchShortcut,
  isFocusWhereShortcut,
  isGoToColumnShortcut,
  isGoToFirstPageShortcut,
  isGoToLastPageShortcut,
  isGoToNextPageShortcut,
  isGoToPreviousPageShortcut,
  isModRShortcut,
  isSaveShortcut,
  isToggleTransposeShortcut,
  matchesShortcut,
} from "@/lib/editor/keyboardShortcuts";
import { handleTextInputCaseShortcut } from "@/lib/editor/textInputCaseShortcut";
import { dataGridHeaderContentWidth, scrollbarGutterWidth } from "@/lib/dataGrid/dataGridScrollGutter";
import {
  canFetchNextDataGridSegment,
  canGoNextDataGridPage,
  canStartDataGridLoadAll,
  dataGridLoadAllInitialTarget,
  dataGridLoadAllNextSegment,
  dataGridLoadAllSegment,
  dataGridTotalRowCountLabelKey,
  dataGridUserFacingPage,
  dataGridTruncationHintKey,
  ELASTICSEARCH_PAGE_JUMP_WARNING_REQUESTS,
  elasticsearchCursorPageJumpRequestCount,
  hasCompleteLocalDataGridResult,
  hasShortDataGridSqlPage,
  isDataGridSurfaceBusy,
  reconcileDataGridExactTotalWithObservedPage,
  resolveDataGridPaginationTotal,
  showDataGridRerunTotalCountAction,
  type DataGridInexactTotalRowCountMode,
} from "@/lib/dataGrid/dataGridPagination";
import { dataGridCountQueryOptions } from "@/lib/dataGrid/dataGridQueryOptions";
import { tableDataLargeValuePreviewOptions } from "@/lib/dataGrid/dataGridLargeValues";
import {
  dataGridBottomScrollTop,
  dataGridInfiniteScrollAppendCompletion,
  dataGridScrollPosition,
  didDataGridInfiniteScrollContextChange,
  isDataGridAtScrollBottom,
  isDataGridNearScrollBottom,
  shouldCheckInfiniteScrollAfterScroll,
  type DataGridScrollPosition,
} from "@/lib/dataGrid/dataGridInfiniteScroll";
import { resolveDataGridWheelScroll } from "@/lib/dataGrid/dataGridWheel";
import {
  dataGridRowHeight,
  clearFitCanvasTextCache,
  canvasDataGridActionOverlayWidth,
  canvasDataGridActionReservedWidth,
  canvasDataGridContentHeight,
  canvasDataGridDomScrollTop,
  canvasDataGridVirtualScrollTop,
  dataGridSearchMatchKey,
  drawCanvasDataGrid,
  resolveCanvasBackingStoreMetrics,
  resolveCanvasDataGridPixelRatio,
  resolveCanvasCellTextLayout,
  type CanvasDevicePixelSize,
} from "@/lib/dataGrid/canvasDataGridRenderer";
import { resolveDataGridRowNumberLabel } from "@/lib/dataGrid/dataGridRowNumber";
import { buildVisibleColumnSearchCandidates, computeColumnSearchScrollLeft, type DataGridSearchTarget } from "@/lib/dataGrid/dataGridColumnSearch";
import { resolveCrosshairTarget, type CrosshairTarget } from "@/lib/dataGrid/crosshairHighlight";
import { DATA_GRID_DARK_NEW_ROW_BG, DATA_GRID_DARK_STRIPED_ROW_BG, DATA_GRID_LIGHT_NEW_ROW_BG, DATA_GRID_LIGHT_STRIPED_ROW_BG, dataGridActiveRowBackground, dataGridConnectionColors } from "@/lib/dataGrid/dataGridPaintTheme";
import { createRowLowerTextCache } from "@/lib/dataGrid/dataGridRowLowerText";
import { dataGridPreviewLabelKey, dataGridSaveActionMode, dataGridSaveToolbarState } from "@/lib/dataGrid/dataGridSaveUi";
import { buildDataGridSavedRowRefreshPlan, dataGridSavedRowRefreshPatches, executeDataGridSavedRowRefreshQuery } from "@/lib/dataGrid/dataGridSavedRowRefresh";
import type { QueryEditabilityReason } from "@/lib/sql/sqlAnalysis";
import type { DataGridSqlPreview } from "./dataGridSqlPreview";
import { sqlWithoutCommentsForCopy } from "@/lib/sql/sqlWithoutCommentsForCopy";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import { EDITOR_FONT_FAMILY_CSS_VAR } from "@/lib/editor/editorThemes";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import {
  appendColumnValueFilterCondition,
  buildColumnValueFilterCondition,
  buildColumnValuesFilterCondition,
  combineWhereInputs,
  formatFilterRawValue,
  formatFilterRawValues,
  filterModeHasCompleteValue,
  filterModeIsSupportedForDatabase,
  filterModeNeedsValue,
  filterModeUsesLikePattern,
  filterModeUsesList,
  filterModeUsesRange,
  parseFilterValue,
  parseFilterValues,
  removeColumnValueFilterCondition,
} from "@/lib/dataGrid/dataGridColumnFilter";
import { normalizeResultPageSize, resultPageSizeMenuOptions } from "@/lib/dataGrid/paginationPageSize";
import { dataGridPageSizeSettingsPatch, preferredDataGridPageSize, resolveDataGridPageSizePreference, type DataGridPageSizePreference } from "@/lib/dataGrid/dataGridPageSizePreference";
import { savedTableOpenPageSize, saveTableOpenPageSize, type TableOpenPageScope } from "@/lib/table/tableOpenPageLimit";
import { continuousQueryResultMaxRows, effectiveDataGridPageSize, effectiveQueryResultMaxRows, resolveDiscreteQueryPaginationMaxRows, resolveQueryResultMaxRows } from "@/lib/dataGrid/queryResultRowLimit";
import { allNullColumnIndexes, identicalValueColumnIndexes } from "@/lib/dataGrid/dataGridColumnVisibility";
import { buildDataGridColumnLookupItems, dataGridColumnCommentFor, filterDataGridColumnLookupItems, type DataGridColumnLookupMatchMode } from "@/lib/dataGrid/dataGridColumnLookup";
import { columnNamesInIndexOrder, moveDisplayableColumnIndex, uniqueDataGridColumnOrderKeys } from "@/lib/dataGrid/dataGridColumnOrder";
import { dataGridColumnLayoutScopeKey, TABLE_DATA_GRID_COLUMN_ORDER_CHANGED_EVENT, tableDataGridColumnOrderScopeKey } from "@/lib/dataGrid/dataGridColumnLayoutStorage";
import { createPendingSelectionSummary, formatSelectionAggregate, formatSelectionAverage, summarizeSelection, type SelectionSummaryOptions } from "@/lib/dataGrid/gridSelection";
import { captureDataGridSelection, restoreDataGridSelection, type CaptureDataGridSelectionOptions, type PersistedDataGridSelection } from "@/lib/dataGrid/dataGridSelectionPersistence";
import { buildDataGridViewProbe, clampDataGridViewSelection, DATA_GRID_VIEW_SNAPSHOT_RESTORE, consumeDataGridViewSnapshot, peekDataGridViewSnapshot, saveDataGridViewSnapshot, shouldNotifyOverBudgetSelection, type DataGridViewSelectionSnapshot } from "@/lib/dataGrid/dataGridViewStateCache";
import { dataGridFrameCoversRow, dataGridSelectionEdgeMask, dataGridSelectionFrameKindAtCell, dataGridSelectionUsesOuterFrame, resolveDataGridSelectionFrames } from "@/lib/dataGrid/dataGridSelectionFrames";
import {
  createDataGridCellContextMenuItems,
  createDataGridColumnContextMenuItems,
  createDataGridColumnFormatterSubmenu,
  createDataGridCompactColumnActionItems,
  createDataGridContextMenuItems,
  createDataGridFilterSubmenu,
  createDataGridHighlightSubmenu,
  createDataGridRowContextMenuItems,
  createDataGridSortMenuItems,
  dataGridSelectedSortMenuValue,
  type DataGridColumnSortState,
} from "@/lib/dataGrid/dataGridContextMenu";
import { clearAllColumnHighlights, clearColumnHighlight, computeColumnHighlightMatchKeys, hasColumnHighlight, isColumnDuplicateHighlightActive, isColumnNullHighlightActive, setColumnDuplicateHighlight, setColumnNullHighlight, type ColumnHighlightRule } from "@/lib/dataGrid/dataGridColumnHighlight";
import { domCellShowsColumnColor, isDataGridNotNullColumn, resolveDataGridColumnColorFills } from "@/lib/dataGrid/dataGridColumnColor";
import { buildColumnForeignKeyMap, combineForeignKeyConditions, foreignKeyAssociationCells, foreignKeyNavigationSourceColumns, foreignKeyNavigationTarget, foreignKeySourceColumnName, type ForeignKeyAssociation } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import {
  collectForeignKeyDisplayValues,
  createForeignKeyDisplayRequestCoordinator,
  foreignKeyDisplayConfigIsUsable,
  foreignKeyDisplayLookupRequestKey,
  foreignKeyDisplayMapFromResult,
  formatForeignKeyDisplayValue,
  manualReferenceKeyColumnIsUnique,
  singleColumnForeignKey,
  splitForeignKeyDisplayValues,
  type ForeignKeyDisplayConfig,
} from "@/lib/dataGrid/dataGridForeignKeyDisplay";
import { removeVirtualRowIdentifier, saveVirtualRowIdentifier, tableDataVirtualRowIdentifierScope, type VirtualRowIdentifierScope } from "@/lib/table/virtualRowIdentifier";

import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import { useNavigationTargets } from "@/composables/useNavigationTargets";
import { useDataGridExport, type DataGridExportSheet, type DataGridTabularExportFormat, type MongoCopyUpdateTarget, type UseDataGridExportOptions } from "@/composables/useDataGridExport";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { promptExportSavePath } from "@/lib/export/exportPath";
import { canReadClipboardText, clipboardLineEndings, copyToClipboard, eventTargetAllowsNativeClipboard, isPlainClipboardShortcut, readTextFromClipboard } from "@/lib/common/clipboard";
import { claimDataGridPaste, claimDataGridSelectAll, clearDataGridClipboardCopy, parseDataGridClipboard, parseDataGridClipboardInBatches, planDataGridPaste } from "@/lib/dataGrid/dataGridClipboard";
import { parseInsertStatementPaste, parseInsertStatementPasteInBatches } from "@/lib/dataGrid/dataGridInsertPaste";
import { beginDataGridNativeSelectionBlock, finishDataGridNativeSelectionBlock } from "@/lib/dataGrid/dataGridNativeSelection";
import {
  DATA_GRID_COPY_EXTRACTOR_DESCRIPTORS,
  DATA_GRID_COPY_EXTRACTOR_IDS,
  DATA_GRID_DEFAULT_COPY_PREFERENCES,
  extractorUnavailableForDatabase,
  type DataGridCopyExtractorId,
  type DataGridCopyPreference,
  type DataGridPrimaryKeyMode,
  type DataGridSmartSingleColumnFormat,
  type DataGridSmartMultiColumnFormat,
} from "@/lib/dataGrid/dataGridCopyExtractor";
import { columnNamesForCopy, formatColumnNamesForCopy, type ColumnNameCopyQuoteStyle, type ColumnNameCopySeparator } from "@/lib/dataGrid/dataGridColumnNameCopy";
import { DATA_GRID_ROW_NUM_WIDTH, dataGridRowNumberColumnWidth, resolveDataGridMaxRowNumber, useDataGridColumnResize } from "@/composables/useDataGridColumnResize";
import { createDataGridColumnStructureSignature } from "@/lib/dataGrid/dataGridColumnWidthState";
import { useDataGridColumnLayout, useDataGridColumnLayoutState, type ColumnHeaderReferenceDragController } from "@/composables/useDataGridColumnLayout";
import { createColumnReferencePayload, createTableReferenceDragEndEvent, createTableReferenceDropEvent, createTableReferenceHoverEvent, tableReferenceInsertText } from "@/lib/editor/queryEditorTableDrop";
import { beginTableReferenceDragFeedback, isOverSqlEditorTarget, type TableReferenceDragFeedback } from "@/lib/editor/tableReferenceDragFeedback";
import { dataGridCanvasDevicePixelSize, useDataGridCanvasRuntime, type DataGridCanvasRuntime } from "@/composables/useDataGridCanvasRuntime";
import { beginPanelResize, deferUntilPanelResizeEnd, endPanelResize, isPanelResizing } from "@/lib/app/panelResizeState";
import { uiTuning } from "@/lib/app/uiTuning";
import { useDataGridScrollbars, type DataGridScrollbarsRuntime } from "@/composables/useDataGridScrollbars";
import { useDataGridSelection } from "@/composables/useDataGridSelection";
import { dataGridNavigationOrigin, dataGridPageScrollTop, dataGridRowScrollTop, moveDataGridCell, navigateDataGridCell, type DataGridNavigationDirection, type DataGridScrollAlignment } from "@/lib/dataGrid/dataGridNavigation";
import { bulkEditInputToSqlValue, dataGridDirectCellEditValue, dataGridInlineBulkEditValue, isDataGridPlainEditEnter } from "@/lib/dataGrid/dataGridInlineBulkEdit";
import { parseDataGridOrderByInput } from "@/lib/dataGrid/dataGridOrderByParser";
import type { CellPosition } from "@/lib/dataGrid/gridSelection";
import type { GridSnapshotSource } from "@/lib/gridSnapshot/gridSnapshot";
import { createDataGridRuntimeScope } from "@/lib/dataGrid/dataGridRuntime";
import { tabResultGroupPendingChangesState } from "@/lib/dataGrid/dataGridPendingChanges";
import { useDataGridEditor, type SavedRowRefreshRequest } from "@/composables/useDataGridEditor";
import { useDataGridSort } from "@/composables/useDataGridSort";
import { buildDataGridStructuredOrderBy, combineDataGridOrderByInputs, useDataGridSortBuilder } from "@/composables/useDataGridSortBuilder";
import { useDataGridSearch, type DataGridSearchMatch } from "@/composables/useDataGridSearch";
import { findDataGridReplacementMatches, prepareDataGridCellReplacements, type DataGridReplaceScope } from "@/lib/dataGrid/dataGridReplace";
import { useDataGridResultLifecycle } from "@/composables/useDataGridResultLifecycle";
import { useDataGridAutoRefresh } from "@/composables/useDataGridAutoRefresh";
import { useDataGridAsyncSurface } from "@/composables/useDataGridAsyncSurface";
import { useSqlPluginCodecs } from "@/composables/useSqlPluginCodecs";
import type { PluginDecodeRequest } from "@/lib/dataGrid/sqlPluginCodec";
import { createDataGridFilterConditionCache, useDataGridFilterBuilder, type DataGridStructuredFilterRule } from "@/composables/useDataGridFilterBuilder";
import { DATA_GRID_DISTINCT_VALUE_DEFAULT_LIMIT, useDataGridDistinctValueLoader } from "@/composables/useDataGridDistinctValueLoader";
import { dataGridDistinctValueKey, dataGridNullSuggestionFilterMode, toggleAllDataGridDistinctValueOptions, type DataGridDistinctValueSource, type DataGridDistinctValueSuggestionState, type DataGridDistinctValueSuggestionTarget } from "@/lib/dataGrid/dataGridDistinctValueSuggestions";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import {
  cloneDataGridStructuredFilterRules,
  loadDataGridStructuredFilterState,
  removeDataGridAppliedFilterColumns,
  removeDataGridStructuredFilterColumnsForTab,
  saveDataGridStructuredFilterState,
  type DataGridCachedServerColumnFilter,
  type DataGridStructuredFilterCacheState,
} from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
import { createDataGridSearchScopeKey } from "@/lib/dataGrid/dataGridSearchStatePersistence";
import { useTabUiState } from "@/lib/tabs/tabUiState";
import { useSqlHighlighter } from "@/composables/useSqlHighlighter";
import { useCellDetailEditor, type UseCellDetailEditorReturn } from "@/composables/useCellDetailEditor";
import { useDataGridCellDetailEdit } from "@/composables/useDataGridCellDetailEdit";
import { useTheme } from "@/composables/useTheme";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { TABLE_FONT_SIZE_DEFAULT, useSettingsStore } from "@/stores/settingsStore";
import { databaseSortSupportedForDatabase, simpleDataGridOrderByMatchesSort, simpleDataGridOrderByReferencesMissingColumn, type DataGridSortDirection, type DataGridSortMode } from "@/lib/dataGrid/dataGridSort";
import { resolveGridFocusRestoreTarget, shouldRestoreDataGridFocusAfterEditCommit } from "@/lib/dataGrid/dataGridFocusRestore";
import { useDataGridRows } from "@/composables/useDataGridRows";
import { sourceRowItem, type GridRowItem as RowItem } from "@/lib/dataGrid/gridRowChanges";
import { createGridRowModel, filterGridRowOrder, sourceRowStatus, type DisplayRowRef } from "@/lib/dataGrid/gridDisplayRows";
import type { GridInsertRowPosition, GridNewRowPlacement } from "@/lib/dataGrid/gridNewRowPlacement";
import { formatQueryDuration } from "@/lib/format/duration";
import {
  DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH,
  DATA_GRID_TOOLBAR_ACTION_COLLAPSE_ORDER,
  dataGridDeleteRowToolbarState,
  dataGridToolbarActionCollapseCount,
  shouldCompactDataGridConditionInput,
  isDataGridToolbarCompact,
  type DataGridReloadIntent,
  type DataGridToolbarActionCapability,
  type DataGridToolbarAddRowCapability,
  type DataGridToolbarAutoRefreshCapability,
  type DataGridToolbarSaveCapability,
} from "@/lib/dataGrid/dataGridToolbar";
import {
  dataGridColumnNameKey,
  dataGridDroppedColumnNames,
  dataGridDropColumnToolbarState,
  dataGridDropColumnVisibleIndexes,
  dataGridDropTabsHavePending,
  dataGridDropTargetTabs,
  dataGridSqlTextReferencesAnyColumn,
  isDataGridColumnNameCaseSensitive,
  sameOptionalScope as sameOptionalDropScope,
  type DataGridDropColumnCandidate,
} from "@/lib/dataGrid/dataGridDropColumn";
import { buildDropTableChildObjectSql } from "@/lib/database/dbAdminSql";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { invalidateTableMetadataCache } from "@/lib/metadata/tableMetadataCache";
import { invalidateObjectMetadataCache } from "@/lib/metadata/objectMetadataCache";
import { isProtectedManticoreIdColumn } from "@/lib/table/tableStructureEditorState";
import { queryTimeoutSecsForConnection } from "@/lib/sql/queryTimeout";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { getTableStructureCapabilities, hasTableStructureDatabaseContext } from "@/lib/table/tableStructureCapabilities";
import { constraintsForConstraintsTab } from "@/lib/table/constraintPresentation";
import { filterObjectBrowserTableColumns } from "@/lib/table/objectBrowserTableInfo";
import { gaussdbMTypeDisplayName } from "@/lib/table/postgresDataTypeHelp";
import { reserveDataGridHeaderLine } from "@/lib/dataGrid/dataGridHeaderLayout";
import { buildColumnIndexMap, columnIndexCacheAction, columnIndexColorClass, columnIndexNameKey, type ColumnIndexKind } from "@/lib/dataGrid/dataGridColumnIndexIcon";
import { getDatabaseCapability, isSchemaAware, supportsTableStructureEditing } from "@/lib/database/databaseCapabilities";
import { loadTableDataQueryDefaults, removeTableDataQueryDefaults, saveTableDataQueryDefaults, type TableDataQueryDefaultsScope } from "@/lib/table/tableDataQueryDefaults";
import { rememberDataGridConditionHistory } from "@/lib/dataGrid/dataGridConditionHistory";
import { buildDataGridLocalFilterOptions, restoreDataGridLocalColumnFilters, type DataGridLocalFilterOption } from "@/lib/dataGrid/dataGridLocalColumnFilterState";
import { effectiveDatabaseTypeForConnection, gaussdbCountQueryDopHint } from "@/lib/database/jdbcDialect";
import { orderDataGridFilterModeOptions } from "@/lib/dataGrid/dataGridFilterModeOrder";
import { mongoCollectionSupportsIndexes, supportsMongoIndexMutations } from "@/lib/mongo/mongoCapabilities";
import { isProtectedMongoIndex, mongoDropAllIndexesPreview, mongoDropIndexFailureCount, mongoDropIndexPreview } from "@/lib/sidebar/mongoCollectionMutation";
import { runMongoMutation } from "@/lib/sidebar/runMongoSidebarMutation";
import { dataGridConditionColumnOptions, dataGridConditionIdentifierQuote, dataGridFilterColumns } from "@/lib/dataGrid/dataGridConditionCompletion";
import { getPlatform, isMacOS } from "@/lib/backend/platform";
import { appendDebugLog, isDebugLoggingEnabled } from "@/lib/backend/debugLog";
import { formatShortcut } from "@/lib/editor/shortcutRegistry";
import { formatShortcutTooltip } from "@/lib/editor/shortcutDisplay";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useDataGridColumnFormatter } from "@/composables/useDataGridColumnFormatter";
import { useDataGridTableMetadataLoaders } from "@/composables/useDataGridTableMetadataLoaders";
import { useTableInfoHeaderLayout } from "@/composables/useTableInfoHeaderLayout";
import { DATA_GRID_SERVER_COLUMN_FILTER_LIMIT, useDataGridColumnFilters } from "@/composables/useDataGridColumnFilters";
import { useDataGridLargeValues, type LargeValueSnapshotDownloadTarget } from "@/composables/useDataGridLargeValues";
import { useDataGridSaveConfirmation } from "@/composables/useDataGridSaveConfirmation";

const SqlPreviewPanel = defineAsyncComponent(() => import("@/components/editor/SqlPreviewPanel.vue"));
const ImagePreviewDialog = defineAsyncComponent(() => import("@/components/grid/ImagePreviewDialog.vue"));
const DataGridCellDetailDialog = defineAsyncComponent(() => import("@/components/grid/DataGridCellDetailDialog.vue"));
const DataGridValueDiffDialog = defineAsyncComponent(() => import("@/components/grid/DataGridValueDiffDialog.vue"));
const DataGridMongoJsonPreview = defineAsyncComponent(() => import("@/components/grid/DataGridMongoJsonPreview.vue"));
const DataGridDetailDialogs = defineAsyncComponent(() => import("@/components/grid/DataGridDetailDialogs.vue"));
const DataGridBulkEditDialog = defineAsyncComponent(() => import("@/components/grid/DataGridBulkEditDialog.vue"));
const DataGridCopyColumnNamesDialog = defineAsyncComponent(() => import("@/components/grid/DataGridCopyColumnNamesDialog.vue"));
const DataGridResultStatisticsDialog = defineAsyncComponent(() => import("@/components/grid/DataGridResultStatisticsDialog.vue"));
const DataGridInsertRowsDialog = defineAsyncComponent(() => import("@/components/grid/DataGridInsertRowsDialog.vue"));
const ExportProgressDialog = defineAsyncComponent(() => import("@/components/export/ExportProgressDialog.vue"));
const FORMATTED_JSON_EDIT_WARNING_COUNT_STORAGE_KEY = "dbx-cell-detail-formatted-json-edit-warning-count";
const FORMATTED_JSON_EDIT_WARNING_MAX_COUNT = 3;
let largeValueRuntime: ReturnType<typeof useDataGridLargeValues> | undefined;

function scheduleVisibleLargeValuePreviewHydration(delay = 150) {
  largeValueRuntime?.scheduleVisibleLargeValuePreviewHydration(delay);
}

async function hydrateLargeValueCell(rowId: number, columnIndex: number): Promise<boolean> {
  return largeValueRuntime?.hydrateLargeValueCell(rowId, columnIndex) ?? false;
}

const { t } = useI18n();

// Header chrome strings depend only on the locale. Resolving them inside the per-column v-for costs a
// vue-i18n call per label per column on every render and for every freshly mounted grid.
const columnHeaderLabels = computed(() => ({
  copyColumnName: t("grid.copyColumnName"),
  copyColumnComment: t("grid.copyColumnComment"),
  columnName: t("grid.columnName"),
  columnSource: t("grid.columnSource"),
  columnType: t("grid.columnType"),
  columnComment: t("grid.columnComment"),
  nullable: t("structureEditor.nullable"),
  yes: t("structureEditor.yes"),
  no: t("structureEditor.no"),
  columnIndex: t("grid.tableInfoIndexes"),
  primaryIndex: t("grid.columnPrimaryIndex"),
  uniqueIndex: t("grid.columnUniqueIndex"),
  regularIndex: t("grid.columnRegularIndex"),
  formatterActive: t("grid.columnFormatterActive"),
  highlightActive: t("grid.highlightActive"),
  filterActive: t("grid.filterActive"),
  sort: t("grid.sort"),
  columnActions: t("grid.columnActions"),
}));

const slots = useSlots();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const MenuPreferencesDialog = defineAsyncComponent(() => import("@/components/ui/MenuPreferencesDialog.vue"));
const cellMenuPreferencesOpen = ref(false);

function saveCellMenuPreferences(preferences: CellMenuPreferences) {
  return settingsStore.updateEditorSettingsAndPersist({ cellMenuPreferences: preferences });
}
const cellDetailButtonEnabled = computed(() => settingsStore.editorSettings.dataGridCellDetailButtonVisible);
const cellDetailDialogDefault = computed(() => settingsStore.editorSettings.dataGridCellDetailDialogDefault);
const dataGridCrosshairHighlight = computed(() => settingsStore.editorSettings.dataGridCrosshairHighlight);
const tableFontSize = computed(() => settingsStore.editorSettings.tableFontSize);
const gridRowHeight = computed(() => dataGridRowHeight(tableFontSize.value, settingsStore.editorSettings.dataGridRowPadding));
const rowNumberWidth = ref(DATA_GRID_ROW_NUM_WIDTH);
const largeValueResolutionVersion = ref(0);
// Direct table browsing uses a byte-budgeted preview. Keep that fast path, but
// let the user explicitly expand the current page (and then bypass the display
// cache for this table) instead of guessing from a column width (#12289).
const tableDataFullTextMode = ref(false);
const tableDataFullTextLoading = ref(false);
const tableDataPreviewNoticeDismissed = ref(false);
// Dismissing the banner only silences it for the current result, so every new
// table or page brought it back. The "don't show again" action persists here
// and leaves a compact icon that still loads the full text on demand (#12906).
const TABLE_DATA_PREVIEW_NOTICE_HIDDEN_KEY = "dbx-table-data-preview-notice-hidden";
function readTableDataPreviewNoticeHidden(): boolean {
  try {
    return localStorage.getItem(TABLE_DATA_PREVIEW_NOTICE_HIDDEN_KEY) === "1";
  } catch {
    return false;
  }
}
const tableDataPreviewNoticeHidden = ref(readTableDataPreviewNoticeHidden());
const tableDataPreviewTruncated = computed(() => !!props.tableMeta && (props.result.large_value_cells?.length ?? 0) > 0);
const showTableDataPreviewNotice = computed(() => tableDataPreviewTruncated.value && !tableDataFullTextMode.value && !tableDataPreviewNoticeHidden.value && !tableDataPreviewNoticeDismissed.value);
const tableDataFullTextEnabled = computed(() => !!props.tableMeta && tableDataFullTextMode.value);
const multiRowTranspose = computed(() => settingsStore.editorSettings.dataGridMultiRowTranspose);
const hideNullColumns = computed(() => settingsStore.editorSettings.dataGridHideNullColumns);
const hideEmptyColumns = computed(() => settingsStore.editorSettings.dataGridHideEmptyColumns);
const booleanCellsUseCheckbox = computed(() => settingsStore.editorSettings.dataGridBooleanDisplayMode === "checkbox");
const booleanCellValueStyle = computed(() => settingsStore.editorSettings.dataGridBooleanValueStyle);
const booleanEditorDisplayValues = computed(() => booleanCellEditorDisplayValues(booleanCellValueStyle.value));
const booleanDisplayMode = computed(() => settingsStore.editorSettings.dataGridBooleanDisplayMode);
const colorizeDataGridCellTypes = computed(() => settingsStore.editorSettings.colorizeDataGridCellTypes);
const { isDark, themePalette } = useTheme();
const { toast } = useToast();
let tableMetadataLoaderFetchForeignKeys: () => Promise<void> = async () => {};

function fetchForeignKeys() {
  return tableMetadataLoaderFetchForeignKeys();
}
// 外键单元格跳转复用导航入口；对话框引用传 stub（同 AiAssistant 模式）
const { openTableTarget } = useNavigationTargets({
  showFieldLineageDialog: ref(false),
  showDatabaseSearchDialog: ref(false),
  showDiagramDialog: ref(false),
});
const { highlight } = useSqlHighlighter();
const binaryCellDownloadMenuItems = computed(() =>
  BINARY_CELL_DOWNLOAD_MODES.map((mode) => ({
    label: t(`grid.binaryDownload.${mode}`),
    value: mode,
  })),
);

interface PreparedCopyValue {
  key: string;
  text: string;
  loading: boolean;
  ready: boolean;
}

type SortMenuValue = "local-asc" | "local-desc" | "database-asc" | "database-desc" | "clear";

interface DataGridProps {
  result: QueryResult;
  sql?: string;
  editable?: boolean;
  databaseType?: DatabaseType;
  connectionId?: string;
  database?: string;
  executionDatabase?: string;
  errorHint?: { title: string; message: string };
  schema?: string;
  columnLayoutScopeKey?: string;
  context?: "results" | "table-data";
  colorizeConnection?: boolean;
  pageSizePreference?: DataGridPageSizePreference;
  /** Per-query row-cap override confirmed by the user ("For now"). */
  queryResultMaxRowsOverride?: number;
  autoTransposeSingleRow?: boolean;
  resultTransposeEnabled?: boolean;
  sourceColumns?: Array<string | undefined>;
  joinedWriteTargets?: import("@/types/database").QueryTab["queryWriteTargets"];
  queryMultiSource?: boolean;
  hasUniqueQueryInsertTarget?: boolean;
  readonlyColumnIndexes?: number[];
  /**
   * Column comments for a multi-source query result (e.g. JOIN), indexed by
   * result-column ordinal (projection order). Populated even when the result is
   * not editable, so joined results still show comments. `undefined` for a
   * column that cannot be resolved back to exactly one base column (ambiguous
   * or computed) — the grid shows no comment instead of a wrong one.
   */
  resultColumnComments?: Array<string | undefined>;
  /**
   * Display-only type labels from multi-source enrichment (by result ordinal),
   * carrying declared length/precision when ResultSet column_types omit them.
   */
  resultColumnTypeLabels?: Array<string | undefined>;
  /**
   * Display-only result-column -> source mapping for multi-source results,
   * indexed by result-column ordinal; each entry carries the source identity
   * (sourceKey + canonical source column name). Used to resolve column
   * comments per source instead of first-source-wins; never used for row
   * identity or editing.
   */
  queryDisplaySourceColumns?: Array<QueryResultSourceColumnRef | undefined>;
  initialWhereInput?: string;
  initialOrderByInput?: string;
  sortColumn?: string;
  sortColumnIndex?: number;
  sortDirection?: DataGridSortDirection;
  sortMode?: DataGridSortMode;
  databaseSortEnabled?: boolean;
  /** A sibling result owns the query slot, but this grid is still interactive. */
  databaseActionsDisabled?: boolean;
  tableMeta?: {
    catalog?: string;
    database?: string;
    schema?: string;
    tableName: string;
    tableType?: string;
    columns: ColumnInfo[];
    primaryKeys: string[];
    accessMethod?: string;
    virtualPrimaryKeys?: string[];
  };
  tableInfoTab?: TableInfoTab;
  autoShowTableInfo?: boolean;
  pageOffset?: number;
  pageLimit?: number;
  /**
   * Pagination of the segment that produced the currently displayed rows. It
   * differs from `pageOffset`/`pageLimit` once a result was extended by
   * "load all" or infinite scroll, because those stay on the logical first page.
   */
  executedPageOffset?: number;
  executedPageLimit?: number;
  countSql?: string;
  totalRowCount?: number;
  totalRowCountIsExact?: boolean;
  inexactTotalRowCountMode?: DataGridInexactTotalRowCountMode;
  paginationTotalRowCount?: number;
  paginationEnabled?: boolean;
  loadAllRowsEnabled?: boolean;
  totalRowCountLoading?: boolean;
  pageJumpProgress?: QueryPageJumpProgress;
  /** Document stores (e.g. MongoDB) count exactly on demand without SQL tableMeta/countSql. */
  countTotalRows?: () => Promise<number | undefined>;
  loading?: boolean;
  /** Tab that owns this grid; a running save is tracked by tab (#13226). */
  tabId?: string;
  cacheKey?: string;
  columnWidthCacheKey?: string;
  columnWidthResultKey?: string;
  pendingStateKey?: string;
  /**
   * Owner key for the tab-switch view snapshot. Defaults to `cacheKey`, which
   * is what query and data tabs use. Document tabs (MongoDB collections) set it
   * on its own because `cacheKey` also scopes structured filters, column widths
   * and pending edits, and they must keep those scopes as they are (#8679).
   */
  viewStateKey?: string;
  /**
   * Logical-result identity (`QueryTab.resultViewGeneration`) the grid is
   * currently rendering. The tab-switch view snapshot is captured with this
   * value and replayed only when it still matches, so a replaced dataset never
   * adopts a stale viewport or selection (#7341).
   */
  viewGeneration?: string;
  /** Stable logical query identity used to gate local-filter restoration. */
  localColumnFilterRestoreKey?: string;
  /** Column names captured with a document-store local-filter snapshot. */
  localColumnFilterColumns?: string[];
  exportSql?: string;
  pageSql?: string;
  onExecuteSql?: (sql: string) => Promise<void>;
  onExecuteResultFilter?: (sql: string) => void;
  fullExportResult?: (onProgress?: (info: { rowsExported: number; totalRows: number | null }) => void) => Promise<QueryResult | undefined>;
  captureFullExportResult?: UseDataGridExportOptions["captureFullExportResult"];
  captureQueryResultExportRequest?: UseDataGridExportOptions["captureQueryResultExportRequest"];
  queryResultExportRequest?: (options: {
    exportId: string;
    filePath: string;
    format: "csv" | "xlsx" | "json" | "txt" | "sql";
    includeSqlSheet?: boolean;
    exportTableName?: string;
    exportColumnTypes?: Array<string | null | undefined>;
    exportColumnExtras?: Array<string | null | undefined>;
    insertMode?: SqlInsertMode;
  }) => Promise<api.QueryResultExportRequest | undefined>;
  transferQueryResult?: () => void;
  allExportResults?: DataGridExportSheet[];
  exportFileBaseName?: string;
  customSaveHandler?: import("@/composables/useDataGridEditor").CustomSaveHandler;
  manualTransactionSessionId?: string;
  ensureManualTransactionSession?: () => Promise<string>;
  onManualTransactionMutation?: () => void;
  mongoUpdateTarget?: MongoCopyUpdateTarget;
  /** Enables MongoDB collection-grid presentation for BSON null values. */
  mongoCollectionGrid?: boolean;
  queryEditabilityReason?: QueryEditabilityReason;
  allowInsertRows?: boolean;
  allowDeleteRows?: boolean;
  /**
   * Offers a stop action in the busy overlay. Query and data tabs pass this
   * while an execution with an id is running, so the elapsed pill can also be
   * used to end a slow load/refresh (#9979-adjacent feedback). Loaders that
   * call the backend directly cannot be cancelled and keep it off.
   */
  showCancel?: boolean;
  cancelling?: boolean;
  cancelDisabled?: boolean;
  revealColumnRequest?: { id: number; columnName: string };
  /**
   * Start of the query execution behind the busy overlay, when the busy surface
   * is driven by one. Switching the result view unmounts this grid, so the
   * elapsed pill must read the execution start from the tab instead of the
   * mount time (issue #12821).
   */
  busyStartedAt?: number;
}

const props = withDefaults(defineProps<DataGridProps>(), {
  // Vue casts absent Boolean props to false unless a default is explicit.
  resultTransposeEnabled: undefined,
  // Regular grids have exact totals; document stores opt into lower-bound totals.
  totalRowCountIsExact: true,
  inexactTotalRowCountMode: "at-least",
  paginationEnabled: true,
  databaseSortEnabled: true,
  loadAllRowsEnabled: true,
  // Omitted row-action limits must keep normal table-data editing.
  allowInsertRows: undefined,
  allowDeleteRows: undefined,
});

const tableColumnsByResultIndex = computed(() =>
  resolveDataGridColumnsByResultIndex({
    resultColumns: props.result.columns,
    sourceColumns: props.sourceColumns,
    tableColumns: props.tableMeta?.columns ?? [],
  }),
);

const dataGridTraceId = uuid().slice(0, 8);
const dataGridCreatedAt = performance.now();
const dataGridElapsed = () => `${Math.round(performance.now() - dataGridCreatedAt)}ms`;
const dataGridRuntimeScope = createDataGridRuntimeScope();
const dataGridResultLifecycle = useDataGridResultLifecycle({
  resultKey: computed(() => props.result),
  runtimeScope: dataGridRuntimeScope,
});
const isMac = isMacOS();
const shortcutMod = isMac ? "Cmd" : "Ctrl";
const saveShortcutLabel = computed(() => formatShortcut(settingsStore.editorSettings.shortcuts.saveSql));
const AUTO_REFRESH_INTERVAL_OPTIONS = [5, 10, 30, 60, 300];

function logDataGridTiming(message: string, payload?: Record<string, unknown>) {
  appendDebugLog("info", message, payload);
}

const emit = defineEmits<{
  viewSql: [preview: DataGridSqlPreview];
  reload: [sql?: string, searchText?: string, whereInput?: string, orderBy?: string, limit?: number, offset?: number, intent?: DataGridReloadIntent];
  paginate: [offset: number, limit: number, whereInput?: string, orderBy?: string, appendResult?: boolean, queryResultMaxRowsOverride?: number];
  sort: [column: string, columnIndex: number, direction: "asc" | "desc" | null, whereInput?: string, mode?: DataGridSortMode, effectiveOrderBy?: string];
  "update:whereInput": [value: string];
  "update:orderByInput": [value: string];
  "update:resultTransposeEnabled": [value: boolean];
  "update:structuredOrderByInput": [value: string];
  "update:sortColumn": [value: string | undefined];
  "update:sortColumnIndex": [value: number | undefined];
  "update:sortDirection": [value: DataGridSortDirection | undefined];
  "update:sortMode": [value: DataGridSortMode | undefined];
  "local-column-filters-change": [value: Record<string, string[]>];
  "column-reveal-handled": [requestId: number];
  changeQueryTimeout: [connectionId: string];
  cancel: [];
  openDependencyObject: [context: ObjectDependencyTarget, target: SqlObjectNavigationTarget];
}>();

const autoRefresh = useDataGridAutoRefresh({
  canRefresh: computed(() => !props.databaseActionsDisabled && !isSaving.value && !props.loading && !hasPendingChanges.value && !hasPendingDataEditorDraft.value),
  refresh: () => reloadTableData("auto-refresh"),
});
const autoRefreshIntervalSeconds = autoRefresh.intervalSeconds;
const autoRefreshEnabled = autoRefresh.enabled;
const autoRefreshSweepKey = autoRefresh.sweepKey;
const autoRefreshLabel = computed(() => (autoRefreshEnabled.value ? t("tabs.autoRefreshEvery", { seconds: autoRefreshIntervalSeconds.value }) : t("tabs.autoRefresh")));

if (isDebugLoggingEnabled()) {
  logDataGridTiming("[DBX][DataGrid:setup]", {
    traceId: dataGridTraceId,
    cacheKey: props.cacheKey,
    rowCount: props.result.rows.length,
    columnCount: props.result.columns.length,
    backendMs: props.result.execution_time_ms,
    loading: props.loading,
  });
}

const transposeRowIndex = ref<number | null>(null);
const showTranspose = ref(false);
// Capture the scope once: editing a cell must not collapse a multi-record view.
const transposeSelectedRowIds = ref<Set<number> | null>(null);
const preserveTransposeOnNextResult = ref(false);
let preservedTransposeScopeOnNextResult: { selection: PersistedDataGridSelection | null } | null = null;
let preservedSelectionOnNextResult: {
  selection: PersistedDataGridSelection;
  sourceResult: QueryResult;
} | null = null;
let preservedTransposeRecordOnNextResult: {
  selection: PersistedDataGridSelection;
  sourceResult: QueryResult;
} | null = null;
let preservedDetailsOnNextResult: {
  sideCell?: PersistedDataGridSelection;
  sideCellHasPendingDraft?: boolean;
  cellDialog?: PersistedDataGridSelection;
  rowDialog?: PersistedDataGridSelection;
  columnDialog?: PersistedDataGridSelection;
} | null = null;
let preservedViewportAnchorOnNextResult: {
  anchor: {
    row?: PersistedDataGridSelection;
    fallbackDisplayIndex: number;
    offsetWithinRow: number;
  };
  sourceResult: QueryResult;
} | null = null;

watch(
  () => props.result,
  (result) => {
    if (!isDebugLoggingEnabled()) return;
    const startedAt = performance.now();
    logDataGridTiming("[DBX][DataGrid:result:prop]", {
      traceId: dataGridTraceId,
      cacheKey: props.cacheKey,
      rowCount: result.rows.length,
      columnCount: result.columns.length,
      backendMs: result.execution_time_ms,
      loading: props.loading,
      elapsedSinceSetup: dataGridElapsed(),
    });

    nextTick(() => {
      logDataGridTiming("[DBX][DataGrid:result:nextTick]", {
        traceId: dataGridTraceId,
        cacheKey: props.cacheKey,
        elapsed: `${Math.round(performance.now() - startedAt)}ms`,
        loading: props.loading,
      });
      requestAnimationFrame(() => {
        logDataGridTiming("[DBX][DataGrid:result:first-frame]", {
          traceId: dataGridTraceId,
          cacheKey: props.cacheKey,
          elapsed: `${Math.round(performance.now() - startedAt)}ms`,
          loading: props.loading,
        });
      });
    });
  },
  { immediate: true },
);

watch(
  () => props.result,
  (result) => {
    const shouldOpen = () =>
      props.resultTransposeEnabled ??
      shouldAutoTransposeSingleRow({
        enabled: !!props.autoTransposeSingleRow,
        preserveTranspose: preserveTransposeOnNextResult.value,
        rowCount: result.rows.length,
        columnCount: result.columns.length,
      });
    if (!shouldOpen() || result.rows.length === 0 || preserveTransposeOnNextResult.value) return;
    nextTick(() => {
      if (props.result !== result || !shouldOpen()) return;
      applyTransposeState({ showTranspose: true, transposeRowIndex: 0 }, "start");
    });
  },
  { immediate: true },
);

const hasData = computed(() => props.result.columns.length > 0);

const columnTypeMap = computed(() => {
  const map = new Map<string, string>();
  if (props.tableMeta?.columns) {
    for (const col of props.tableMeta.columns) {
      map.set(
        col.name,
        formatMetadataColumnTypeLabel({
          dataType: shortTypeName(col.data_type),
          characterMaximumLength: col.character_maximum_length,
          numericPrecision: col.numeric_precision,
          numericScale: col.numeric_scale,
          databaseType: resolvedDatabaseType.value,
        }),
      );
    }
  }
  return map;
});
const resolvedConnectionConfig = computed(() => connectionStore.getConfig(props.connectionId ?? ""));
const compatibilityReadOnly = computed(() => mysqlDataCharsetEnabled(resolvedConnectionConfig.value));
const effectiveEditable = computed(() => !!props.editable && !compatibilityReadOnly.value);
const resolvedDatabaseType = computed(() => props.databaseType ?? effectiveDatabaseTypeForConnection(resolvedConnectionConfig.value));
const gridCompatibilityMode = computed(() => (resolvedDatabaseType.value === "kingbase" ? resolvedConnectionConfig.value?.database_info?.compatibilityMode : undefined));
const tableRelationsSection = ref<ObjectDetailsSection>("dependencies");
const tableDependencyTarget = computed(() => {
  const metadata = props.tableMeta;
  const database = metadata?.database || props.database;
  if (!metadata?.tableName || !props.connectionId || !database) return undefined;
  return objectDependencyTarget({ connectionId: props.connectionId, database, catalog: metadata.catalog, schema: metadata.schema || props.schema || database, name: metadata.tableName, objectType: (metadata.tableType || "TABLE").toUpperCase().replaceAll(" ", "_") }, resolvedDatabaseType.value);
});
function viewRelationSql(context: ObjectDependencyTarget, sql: string) {
  queryStore.createTab(context.connectionId, context.database, t("objectDependencies.viewSql"), "query", context.schema, sql, context.catalog, { forceNew: true });
}
const productionProtected = computed(() => productionContextForDatabase(resolvedConnectionConfig.value, props.database).active);
const watermark = computed(() => resolveConnectionWatermark(resolvedConnectionConfig.value, productionProtected.value));
const connectionColors = computed(() => (props.colorizeConnection ? dataGridConnectionColors(resolvedConnectionConfig.value?.color, productionProtected.value, isDark.value) : undefined));
// The collection grid and Mongo query-result grids share the document-grid value
// encoding (BSON null sentinel + JSON-prefixed containers), so every display,
// editor and clipboard path must decode it whenever MongoDB values are on screen.
const usesMongoDocumentGridValues = computed(() => props.mongoCollectionGrid === true || resolvedDatabaseType.value === "mongodb");
const isResultsContext = computed(() => props.context === "results");
const clickHouseFilterSource = computed(() => {
  if (!isResultsContext.value || resolvedDatabaseType.value !== "clickhouse" || !props.onExecuteResultFilter || !props.exportSql || !props.result.sourceStatement || props.result.sourceStatementAmbiguous || isQueryExecutionErrorResult(props.result)) return undefined;
  return clickHouseResultFilterSource(props.exportSql);
});
const canShowWhereSearch = computed(() => !!props.onExecuteSql && !isResultsContext.value && resolvedDatabaseType.value !== "victoriametrics" && resolvedDatabaseType.value !== "nebula");
const canUseWhereSearch = computed(() => !!props.tableMeta && canShowWhereSearch.value);
const canUseServerColumnFilter = computed(() => canUseWhereSearch.value && !!props.connectionId && !!props.tableMeta);
const tableStructureCapabilities = computed(() => getTableStructureCapabilities(resolvedDatabaseType.value, resolvedConnectionConfig.value?.db_type));

const columnCommentMap = computed(() => {
  const map = new Map<string, string>();
  if (props.tableMeta?.columns) {
    for (const col of props.tableMeta.columns) {
      if (col.comment) map.set(col.name, col.comment);
    }
    for (const col of props.tableMeta.columns) {
      if (!col.comment) continue;
      const normalizedName = col.name.toLowerCase();
      if (!map.has(normalizedName)) map.set(normalizedName, col.comment);
    }
  }
  return map;
});
const dataGridTopbarWidth = ref(0);
const dataGridViewportWidth = ref(0);
const dataGridTopbarOverflowCompact = ref(false);
const dataGridTopbarOverflowActionCount = ref(0);
const dataGridTopbarExpandedRequiredWidth = ref(0);
const dataGridFilterExpandedRequiredWidth = ref(0);
const columnCommentsInInfoArea = computed(() => settingsStore.editorSettings.dataGridColumnCommentsInInfoArea);
// #13171: header comments and the selected column's info-area comment are
// independent surfaces; enabling the info area no longer hides the header line.
const showColumnCommentsInHeader = computed(() => settingsStore.editorSettings.showColumnCommentsInHeader);
const showColumnTypesInHeader = computed(() => settingsStore.editorSettings.showColumnTypesInHeader);
const showColumnHeaderTooltips = computed(() => settingsStore.editorSettings.showColumnHeaderTooltips !== false);
const transposeMetadataInInfoColumn = computed(() => settingsStore.editorSettings.dataGridTransposeMetadataInInfoColumn);
const showTransposeFieldMetadata = computed(() => settingsStore.editorSettings.dataGridShowTransposeFieldMetadata && !transposeMetadataInInfoColumn.value);
const showTransposeColumnComments = computed(() => settingsStore.editorSettings.showColumnCommentsInHeader);
const showIndexIndicatorsInHeader = computed(() => settingsStore.editorSettings.showIndexIndicatorsInHeader !== false);
const indexes = ref<IndexInfo[]>([]);
const indexesLoaded = ref(false);
const indexesLoading = ref(false);
const indexesError = ref("");
const primaryKeyColumnNames = computed(() => {
  const names = new Set(props.tableMeta?.primaryKeys ?? []);
  for (const column of props.tableMeta?.columns ?? []) {
    if (column.is_primary_key) names.add(column.name);
  }
  return [...names];
});
const columnIndexMap = computed(() => buildColumnIndexMap(indexes.value, primaryKeyColumnNames.value));
const compactColumnHeaderActions = computed(() => settingsStore.editorSettings.compactColumnHeaderActions);
const dataGridRenderMode = computed(() => settingsStore.editorSettings.dataGridRenderMode);
const dataGridSearchMode = computed(() => settingsStore.editorSettings.dataGridSearchMode);
const dataGridRowNumberMode = computed(() => settingsStore.editorSettings.dataGridRowNumberMode);
const splitDataGridToolbar = computed(() => settingsStore.editorSettings.dataGridToolbarLayout === "split");
const compactDataGridToolbar = computed(() => dataGridTopbarOverflowCompact.value || (!splitDataGridToolbar.value && isDataGridToolbarCompact(dataGridTopbarWidth.value, dataGridViewportWidth.value, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)));
const responsiveDataGridToolbarActionCount = computed(() => (splitDataGridToolbar.value ? 0 : dataGridToolbarActionCollapseCount(dataGridTopbarWidth.value, dataGridViewportWidth.value, DATA_GRID_CONDITION_TOOLBAR_MIN_WIDTH)));
const compactDataGridToolbarActionCount = computed(() => Math.max(responsiveDataGridToolbarActionCount.value, dataGridTopbarOverflowActionCount.value));
const compactDataGridToolbarLeading = computed(() => (splitDataGridToolbar.value ? compactDataGridToolbarActionCount.value > 0 : compactDataGridToolbar.value));
const compactDataGridToolbarActions = computed(() => settingsStore.editorSettings.dataGridHideToolbarLabels || compactDataGridToolbarLeading.value);
watch(splitDataGridToolbar, () => {
  resetDataGridTopbarOverflowCompact();
  nextTick(updateDataGridTopbarWidth);
});
const infiniteScrollEnabled = computed(() => props.paginationEnabled && settingsStore.editorSettings.infiniteScroll);
const localQueryResultMaxRowsOverride = ref<number | undefined>(props.queryResultMaxRowsOverride);
watch(
  () => props.queryResultMaxRowsOverride,
  (value) => {
    localQueryResultMaxRowsOverride.value = value;
  },
);
watch(
  () => [settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows] as const,
  () => {
    localQueryResultMaxRowsOverride.value = undefined;
  },
);
const configuredQueryResultMaxRows = computed(() => effectiveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows));
const queryResultMaxRows = computed(() => resolveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows, localQueryResultMaxRowsOverride.value));
const paginationFailure = computed(() => resultPaginationFailures.get(props.result));
const paginationBlocked = computed(() => props.databaseActionsDisabled || paginationFailure.value?.kind === "session-lost");
const paginationErrorMessage = computed(() => {
  const failure = paginationFailure.value;
  if (!failure) return "";
  if (failure.kind === "session-lost") return t("grid.paginationSessionLost");
  if (failure.kind === "disconnected") return t("grid.paginationDisconnected");
  return t("grid.paginationFailed", { message: String(failure.errorResult.rows[0]?.[0] ?? "") });
});
const paginationMaxRows = computed(() =>
  resolveDiscreteQueryPaginationMaxRows({
    isResultsContext: isResultsContext.value,
    maxRows: queryResultMaxRows.value,
    hasServerSqlPagination: Boolean(props.pageSql || props.result.sqlPage),
    hasExplicitPaginationTotal: props.paginationTotalRowCount !== undefined,
  }),
);
const infiniteScrollMaxRows = computed(() => continuousQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows));
const showWhitespaceEnabled = computed(() => settingsStore.editorSettings.dataGridShowWhitespace);
const flatteningMultiLineEnabled = computed(() => settingsStore.editorSettings.flatteningMultiLineText);
const dataGridStripedRows = computed(() => settingsStore.editorSettings.dataGridStripedRows);
const expandedCellEditor = ref<{ rowId: number; col: number } | null>(null);
const readonlyTextCell = ref<{
  rowId: number;
  col: number;
  value: string;
  expanded: boolean;
} | null>(null);

function resolvedColumnComment(column: string, actualColIdx: number): string | undefined {
  // Multi-source results resolve comments per result ordinal; ambiguous or
  // unresolved columns yield undefined instead of falling back to a
  // first-source-wins name map.
  const ordinalComments = props.resultColumnComments;
  if (ordinalComments) return ordinalComments[actualColIdx];
  return dataGridColumnCommentFor(columnCommentMap.value, column, props.sourceColumns?.[actualColIdx]);
}

function headerColumnComment(column: string, actualColIdx: number): string {
  if (!showColumnCommentsInHeader.value) return "";
  return resolvedColumnComment(column, actualColIdx) ?? "";
}

function headerColumnType(column: string, actualColIdx: number): string {
  if (!showColumnTypesInHeader.value) return "";
  const resolved = resolveHeaderColumnType({
    tableColumnType: columnTypeMap.value.get(column),
    displayColumnType: props.resultColumnTypeLabels?.[actualColIdx],
    resultColumnTypes: props.result.column_types,
    actualColIdx,
  });
  return resolved ? shortTypeName(compactHeaderColumnType(resolved)) : "";
}

function headerColumnNullability(actualColIdx: number): "nullable" | "required" | undefined {
  return resolveDataGridColumnNullability(props.context, tableColumnForGridColumn(actualColIdx));
}

const reserveColumnTypeLine = computed(() => reserveDataGridHeaderLine(showColumnTypesInHeader.value, props.result.columns, (column, index) => headerColumnType(column, index)));
// Match the rendered header columns so comments from unprojected metadata cannot add an empty row.
const reserveColumnCommentLine = computed(() => reserveDataGridHeaderLine(showColumnCommentsInHeader.value, props.result.columns, (column, index) => headerColumnComment(column, index)));

function shortTypeName(t: string): string {
  // GaussDB M mode uses MySQL-style type names
  if (resolvedDatabaseType.value === "gaussdb") {
    const conn = resolvedConnectionConfig.value;
    if (conn?.driver_profile?.toLowerCase() === "gaussdb-m") {
      return gaussdbMTypeDisplayName(t);
    }
  }
  // PostgreSQL metadata reports format_type() spellings; show pg_type.typname
  // (udt_name) so headers agree with query-result types (#15861).
  return shortHeaderTypeName(displayColumnDataType(resolvedDatabaseType.value, t));
}

function tableInfoColumnType(dataType: string): string {
  if (resolvedDatabaseType.value === "gaussdb") {
    const conn = resolvedConnectionConfig.value;
    if (conn?.driver_profile?.toLowerCase() === "gaussdb-m") {
      return gaussdbMTypeDisplayName(dataType);
    }
  }
  return displayColumnDataType(resolvedDatabaseType.value, dataType);
}

function headerColumnSortable(actualColIdx: number): boolean {
  const resolved = props.result.column_sortables?.[actualColIdx];
  return resolved !== undefined ? resolved : true;
}

function columnIsSorted(column: string, columnIndex: number): boolean {
  return sortCol.value === column && sortColIndex.value === columnIndex;
}

function currentColumnSortState(): DataGridColumnSortState {
  return {
    column: sortCol.value,
    columnIndex: sortColIndex.value,
    direction: sortDir.value,
    mode: localSortMode.value,
  };
}

const canSortOnDatabase = computed(() => !props.databaseActionsDisabled && props.databaseSortEnabled !== false && databaseSortSupportedForDatabase(resolvedDatabaseType.value));

const sortMenuLabels = computed(() => ({
  databaseAscending: t("grid.sortDatabaseAscending"),
  databaseDescending: t("grid.sortDatabaseDescending"),
  currentPageAscending: t("grid.sortCurrentPageAscending"),
  currentPageDescending: t("grid.sortCurrentPageDescending"),
  clear: t("grid.clearSort"),
}));

function sortMenuItems(column: string, columnIndex: number) {
  return createDataGridSortMenuItems({
    column,
    columnIndex,
    state: currentColumnSortState(),
    databaseSortEnabled: canSortOnDatabase.value,
    labels: sortMenuLabels.value,
    icons: {
      database: Database,
      ascending: ArrowUp,
      descending: ArrowDown,
      clear: Eraser,
    },
  });
}

function selectedSortMenuValue(column: string, columnIndex: number): SortMenuValue | undefined {
  return dataGridSelectedSortMenuValue(currentColumnSortState(), column, columnIndex) as SortMenuValue | undefined;
}

function typeColorClass(t: string): string {
  return dataGridTypeVisualClass(resolveDataGridTypeVisualKind(t, resolvedDatabaseType.value));
}
const contextCell = ref<{
  rowId: number;
  rowIndex: number;
  col: number;
} | null>(null);
type ContextFilterTarget = {
  id: number;
  rowId: number;
  rowIndex: number;
  col: number;
  columnName: string;
  columnInfo?: DataGridColumnInfo;
  sourceResult: QueryResult;
  sourceIndex?: number;
  sourceValue: CellValue;
  requiresHydration: boolean;
};
// The context menu closes before invoking its action. Keep an immutable target
// for asynchronous filter actions instead of reading the cleared selection.
const contextFilterTarget = ref<ContextFilterTarget | null>(null);
let nextContextFilterTargetId = 0;
const activeContextFilterActions = new Set<number>();
// True when onCellContext created a synthetic single-cell selection (the cell
// was not previously selected). Lets buildRequest distinguish a genuine 1×1
// selection (user Ctrl+click) from a synthetic one (right-click on unselected).
const contextSelectionIsSynthetic = ref(false);
const contextHeaderColumn = ref<string | null>(null);
const contextHeaderColumnIndex = ref<number | null>(null);
const contextHeaderVisibleColIdx = ref<number | null>(null);
const gridContextMenuRef = ref<InstanceType<typeof CustomContextMenu>>();
let contextMenuLifecycle = 0;

function invalidateContextMenuTarget() {
  contextSelectionIsSynthetic.value = false;
  contextCell.value = null;
  contextHeaderColumn.value = null;
  contextHeaderColumnIndex.value = null;
  contextHeaderVisibleColIdx.value = null;
}

function onGridContextMenuOpen() {
  clearResultCellHoverPreview();
  contextMenuLifecycle += 1;
  const cell = contextCell.value;
  const columnName = cell ? props.result.columns[cell.col] : undefined;
  const sourceItem = cell ? getRowItem(cell.rowId) : undefined;
  contextFilterTarget.value =
    cell && columnName && sourceItem
      ? {
          id: ++nextContextFilterTargetId,
          rowId: cell.rowId,
          rowIndex: cell.rowIndex,
          col: cell.col,
          columnName,
          columnInfo: filterColumnInfoForGridColumn(cell.col, columnName),
          sourceResult: props.result,
          sourceIndex: sourceItem.sourceIndex,
          sourceValue: sourceItem.data[cell.col] ?? null,
          requiresHydration: sourceItem.sourceIndex !== undefined && isLargeValuePreview(sourceItem, cell.col),
        }
      : null;
}

watch(
  () => props.result,
  (result) => {
    if (contextFilterTarget.value?.sourceResult !== result) contextFilterTarget.value = null;
  },
);

function onGridContextMenuClose() {
  const lifecycle = ++contextMenuLifecycle;
  const target = contextFilterTarget.value;
  const targetId = target?.id;
  queueMicrotask(() => {
    if (lifecycle !== contextMenuLifecycle) return;
    invalidateContextMenuTarget();
    // CustomContextMenu closes before starting an item action. Its action runs
    // in this turn, so only a menu dismissal leaves this target unclaimed.
    if (targetId !== undefined && contextFilterTarget.value?.id === targetId && !activeContextFilterActions.has(targetId)) contextFilterTarget.value = null;
  });
}

const bulkEditDialogOpen = ref(false);
const bulkEditValue = ref("");
const bulkEditScope = ref<"selection" | "condition">("selection");
const conditionalBulkEditConditionSource = ref<"current" | "builder" | "sql">("builder");
const conditionalBulkEditCurrentWhereInput = ref("");
const conditionalBulkEditWhereInput = ref("");
const conditionalBulkEditMatchCount = ref<number | undefined>(undefined);
const conditionalBulkEditMatchCountLoading = ref(false);
const conditionalBulkEditMatchCountError = ref("");
const conditionalBulkEditMatchCountStale = ref(false);
const conditionalBulkEditConfirmOpen = ref(false);
const conditionalBulkEditStatement = ref("");
let conditionalBulkEditMatchCountRequestId = 0;
const inlineBulkEditActive = ref(false);
const cellEditUsesSelectionStyle = ref(false);
const copyColumnNamesDialogOpen = ref(false);
const copyColumnNamesDialogColumns = ref<string[]>([]);
const insertRowsDialogOpen = ref(false);
// Configured placement for newly inserted rows; the dropdown exposes it as a
// mutually-exclusive radio group and the main "add row" button inserts here.
const insertPosition = ref<GridInsertRowPosition>("below");
const generateIncrementDialogOpen = ref(false);
const generateIncrementStartValue = ref("1");
const generateIncrementPadLength = ref("");
const generateIncrementPrefix = ref("");
const generateIncrementSuffix = ref("");
const generateIncrementTarget = ref<"selection" | "detail">("selection");
const gridSnapshotOpen = ref(false);
const gridSnapshotSource = ref<GridSnapshotSource | null>(null);
const detailCell = ref<{ rowIndex: number; col: number } | null>(null);
const hoveredDetailCell = ref<{ rowIndex: number; col: number } | null>(null);
const quickDownloadMenuCell = ref<{ rowIndex: number; col: number } | null>(null);
const showCellDetail = ref(false);
const showMongoJsonPreview = ref(false);
const mongoJsonPreviewScope = ref<"selected" | "page">("selected");
const activeCellDetailTab = ref<CellDetailTab>(defaultCellDetailTab());
const cellDetailDialogOpen = ref(false);
const binaryTextPreviewDetail = shallowRef<DataGridCellDetail | null>(null);
const cellDetailDialogTarget = ref<{ rowIndex: number; col: number } | null>(null);
const cellDetailPanelRef = ref<{ openSearch: () => boolean } | null>(null);
const rowDetailDialogOpen = ref(false);
const rowDetailDialogRowId = ref<number | null>(null);
const columnDetailDialogOpen = ref(false);
const columnDetailDialogColumnIndex = ref<number | null>(null);
const isResizingDetail = ref(false);
const imagePreviewOpen = ref(false);
const imagePreviewSrc = ref("");
const imagePreviewTitle = ref("");
const bulkEditDialogMounted = useDataGridAsyncSurface(bulkEditDialogOpen);
const copyColumnNamesDialogMounted = useDataGridAsyncSurface(copyColumnNamesDialogOpen);
const insertRowsDialogMounted = useDataGridAsyncSurface(insertRowsDialogOpen);
const cellDetailDialogMounted = useDataGridAsyncSurface(cellDetailDialogOpen);
const { codecs: sqlPluginCodecs } = useSqlPluginCodecs();
const cellDetailPluginDecodeRequest = ref<PluginDecodeRequest | null>(null);
let cellDetailPluginDecodeRequestId = 0;
watch(cellDetailDialogOpen, (isOpen) => {
  if (!isOpen) cellDetailPluginDecodeRequest.value = null;
});
const detailDialogsMounted = useDataGridAsyncSurface(computed(() => rowDetailDialogOpen.value || columnDetailDialogOpen.value));
const imagePreviewMounted = useDataGridAsyncSurface(imagePreviewOpen);
const previewDialogOpen = ref(false);
const previewDialogConfig = shallowRef<{
  component: any;
  props: Record<string, any>;
} | null>(null);
const transposeScrollRef = ref<HTMLElement | { $el?: HTMLElement }>();
const transposeScrollLeft = ref(0);
const transposeViewportWidth = ref(0);
const { sortColumn: sortCol, sortColumnIndex: sortColIndex, sortDirection: sortDir, sortMode: localSortMode, setSort, clearSort } = useDataGridSort();
const queryControlsRef = ref<InstanceType<typeof DataGridQueryControls>>();
const searchBarRef = ref<{ focus: (select?: boolean) => void } | null>(null);
const searchTarget = ref<DataGridSearchTarget>("data");
const replaceOpen = ref(false);
const replacementText = ref("");
const replaceScope = ref<DataGridReplaceScope>("loaded");
const replaceCaseSensitive = ref(false);
const replaceColumn = ref(-1);
watch(searchTarget, (target) => {
  if (target === "columns" && replaceOpen.value) replaceOpen.value = false;
});
watch(replaceOpen, (open) => {
  if (open && searchTarget.value !== "data") searchTarget.value = "data";
});
const dataGridSearch = useDataGridSearch({
  columns: () => props.result.columns,
  suggestionColumns: () => props.tableMeta?.columns.map((column) => column.name) ?? props.result.columns,
  // A search can scan the page without pinning a second RowItem[] in a
  // computed value. Resolve each display ref with the same edit/preview rules.
  rows: function* () {
    for (const ref of displayRowModel.value.rows()) yield rowItemFromDisplayRef(ref);
  },
  getCellSearchText: (row, columnIndex) => {
    if (row.data[columnIndex] === null) return "";
    const preview = props.context === "table-data" && !replaceOpen.value && !row.isDirtyCol[columnIndex] ? largeValueRuntime?.visibleLargeValuePreviewSearchText(row.sourceIndex, columnIndex) : undefined;
    return preview ?? rowLowerTextCache.get(row.data, columnIndex);
  },
  getCellRawSearchText: (row, columnIndex) => (typeof row.data[columnIndex] === "string" ? (row.data[columnIndex] as string) : replaceOpen.value ? "" : String(row.data[columnIndex] ?? "")),
  caseSensitive: () => (replaceOpen.value || searchTarget.value === "columns") && replaceCaseSensitive.value,
  literalQuery: () => replaceOpen.value && searchTarget.value === "data",
  searchTarget,
  columnCandidates: () =>
    buildVisibleColumnSearchCandidates({
      columns: props.result.columns,
      displayColumnNames: displayColumnNames.value,
      visibleColumnIndexes: visibleColumnIndexes.value,
      sourceColumns: props.sourceColumns,
      columnComments: allColumnComments.value,
    }),
  isCellSearchable: (row, columnIndex) => transposeIncludesRow(row.id) && (!replaceOpen.value || (canReplaceGridCell(row, columnIndex) && replacementCellInScope(row.id, columnIndex))),
  onNavigate: () => nextTick(scrollToCurrentMatch),
  // Same key as useDataGridEditor below: table data tabs use the tab id, query
  // results use resultGridInstanceKey so a re-execute starts with a clean search.
  persistenceKey: () => props.pendingStateKey ?? props.cacheKey,
  persistenceScopeKey: () => createDataGridSearchScopeKey(props.result.columns),
});
const {
  searchText,
  deferredSearchText: deferredClientSearchText,
  overlayVisible: searchOverlayVisible,
  currentMatchIndex,
  suggestions: searchSuggestions,
  suggestionIndex,
  matchCount: searchMatchCount,
  matchAt: searchMatchAt,
  matchLookup: searchMatchSet,
  currentMatch: currentSearchMatch,
} = dataGridSearch;

// Registered ahead of useDataGridEditor's own onMounted so a restored query
// resolves the row set — "filter" search mode shrinks searchedRowOrder — before
// applyScrollPosition measures the content height. Deliberately does not focus the
// search input: the user is returning to the grid, not to the search box.
onMounted(() => dataGridSearch.restorePersistedState());

const orderByInput = ref(props.initialOrderByInput ?? "");
const whereFilterInput = ref(props.initialWhereInput ?? "");
const typedWhereDraft = shallowRef<{ appliedWhere?: string; importedRules?: StructuredFilterRule[] }>();
const structuredWhereDraft = shallowRef<{ appliedWhere?: string; manualWhere: string; displayedWhere: string }>();
const displayedWhereInput = computed(() => {
  if (structuredWhereDraft.value) return structuredWhereDraft.value.displayedWhere;
  if (typedWhereDraft.value || !appliedStructuredWhereInput.value) return whereFilterInput.value;
  return combineWhereInputs(whereFilterInput.value, appliedStructuredWhereInput.value) ?? "";
});
const conditionInputRevision = ref(0);
const appliedConditionInputRevision = ref(0);
const queryControlError = ref("");
const filterBuilderColumns = computed(() =>
  dataGridFilterColumns({
    databaseType: resolvedDatabaseType.value,
    context: props.context,
    urlParams: resolvedConnectionConfig.value?.url_params,
    connectionString: resolvedConnectionConfig.value?.connection_string,
    tableColumns: props.tableMeta?.columns ?? [],
    resultColumns: props.result.columns,
    resultColumnTypes: props.result.column_types,
  }),
);
const conditionColumns = computed(() => dataGridConditionColumnOptions(props.tableMeta ? filterBuilderColumns.value.map((column) => ({ name: column.name, dataType: column.columnInfo?.data_type, comment: column.columnInfo?.comment ?? undefined })) : props.result.columns, resolvedDatabaseType.value));
const conditionIdentifierQuote = computed(() => dataGridConditionIdentifierQuote(resolvedDatabaseType.value, connectionStore.connectionIdentifierQuote?.(props.connectionId)));
const conditionHistoryScope = computed(() => ({
  connectionId: props.connectionId,
  database: props.database,
  schema: props.tableMeta?.schema ?? props.schema,
  tableName: props.tableMeta?.tableName,
}));
type LocalFilterMode = "local" | "server";
type LocalColumnFilterDraft = {
  columnIndex: number;
  values: Set<string>;
  mode: LocalFilterMode;
  touched: boolean;
};

type FilterMode = DataGridContextFilterMode;

type StructuredFilterRule = DataGridStructuredFilterRule;

const localColumnFilters = ref<Record<number, Set<string>>>(restoreDataGridLocalColumnFilters(props.result.local_column_filters, props.result.columns.length, props.result.columns, props.localColumnFilterColumns));
// #13237: query-result grids cannot re-query the server, so their「筛选此值」
// menu filters the loaded rows in memory. Only active outside table-data mode
// (which keeps its server-side WHERE filtering). Keyed by column index so a
// filter on a second column AND-composes with the first instead of replacing it.
const resultClientFilters = ref<Record<number, ResultClientFilter>>({});
const canClientFilterResult = computed(() => !canUseWhereSearch.value);
/** True while at least one in-memory cell filter actually narrows the rows. */
const hasResultClientFilters = computed(() => canClientFilterResult.value && Object.keys(resultClientFilters.value).length > 0);
function clearResultClientFilters(columnIndex?: number) {
  if (columnIndex === undefined) {
    resultClientFilters.value = {};
    return;
  }
  if (!resultClientFilters.value[columnIndex]) return;
  const next = { ...resultClientFilters.value };
  delete next[columnIndex];
  resultClientFilters.value = next;
}
const localFilterOpenColumn = ref<number | null>(null);
const headerActionMenuOpenColumn = ref<number | null>(null);
const headerSortMenuOpenColumn = ref<number | null>(null);
const headerPanelDismissGuardUntil = ref(0);
const localFilterSearch = ref("");
const localFilterDraft = ref<LocalColumnFilterDraft | null>(null);
// Default sized to fully render a uuidv4 value (36 chars in text-xs mono) next to the
// checkbox and count columns; persisted per-editor as settings.localFilterPopoverWidth.
const LOCAL_FILTER_POPOVER_DEFAULT_WIDTH = 360;
const LOCAL_FILTER_POPOVER_MIN_WIDTH = 240;
const LOCAL_FILTER_POPOVER_VIEWPORT_PADDING = 16;

function localFilterPopoverMaxWidth() {
  if (typeof window === "undefined") return LOCAL_FILTER_POPOVER_DEFAULT_WIDTH;
  return Math.max(0, window.innerWidth - 32);
}

function clampLocalFilterPopoverWidth(width: number, maximumWidth = localFilterPopoverMaxWidth()) {
  const normalizedWidth = Number.isFinite(width) ? width : LOCAL_FILTER_POPOVER_DEFAULT_WIDTH;
  const maxWidth = Math.max(0, Math.min(localFilterPopoverMaxWidth(), maximumWidth));
  const minWidth = Math.min(LOCAL_FILTER_POPOVER_MIN_WIDTH, maxWidth);
  return Math.round(Math.max(minWidth, Math.min(maxWidth, normalizedWidth)));
}

const localFilterPopoverWidth = ref(clampLocalFilterPopoverWidth(settingsStore.editorSettings.localFilterPopoverWidth));
const localFilterPopoverOffsetX = ref(0);
const isResizingLocalFilter = ref(false);
let localFilterResizeDirection: "left" | "right" = "right";
let localFilterResizeStartX = 0;
let localFilterResizeStartWidth = LOCAL_FILTER_POPOVER_DEFAULT_WIDTH;
let localFilterResizeStartOffsetX = 0;
let localFilterResizeStartLeft = 0;
let localFilterResizeStartRight = 0;
const serverColumnFilters = ref<Record<number, DataGridCachedServerColumnFilter>>({});
let getGridNewRows: () => readonly (readonly CellValue[])[] = () => [];
let getGridRowData: (row: CellValue[], sourceIndex: number) => readonly CellValue[] = (row) => row;
let resetLocalFilterGridScroll: () => void = () => {};
const allFilterModeOptions: Array<{ value: FilterMode; labelKey: string }> = [
  { value: "equals", labelKey: "grid.filterBuilderEquals" },
  { value: "not-equals", labelKey: "grid.filterBuilderNotEquals" },
  { value: "like", labelKey: "grid.filterBuilderContains" },
  { value: "not-like", labelKey: "grid.filterBuilderNotContains" },
  { value: "like-pattern", labelKey: "grid.filterBuilderLikePattern" },
  { value: "not-like-pattern", labelKey: "grid.filterBuilderNotLikePattern" },
  { value: "ilike", labelKey: "grid.filterBuilderContainsCaseInsensitive" },
  { value: "not-ilike", labelKey: "grid.filterBuilderNotContainsCaseInsensitive" },
  { value: "begins-with", labelKey: "grid.filterBuilderBeginsWith" },
  { value: "ends-with", labelKey: "grid.filterBuilderEndsWith" },
  { value: "not-begins-with", labelKey: "grid.filterBuilderNotBeginsWith" },
  { value: "not-ends-with", labelKey: "grid.filterBuilderNotEndsWith" },
  { value: "greater-than", labelKey: "grid.filterBuilderGreaterThan" },
  {
    value: "greater-than-or-equal",
    labelKey: "grid.filterBuilderGreaterThanOrEqual",
  },
  { value: "less-than", labelKey: "grid.filterBuilderLessThan" },
  {
    value: "less-than-or-equal",
    labelKey: "grid.filterBuilderLessThanOrEqual",
  },
  { value: "in", labelKey: "grid.filterBuilderIn" },
  { value: "not-in", labelKey: "grid.filterBuilderNotIn" },
  { value: "between", labelKey: "grid.filterBuilderBetween" },
  { value: "not-between", labelKey: "grid.filterBuilderNotBetween" },
  { value: "is-null", labelKey: "grid.filterBuilderIsNull" },
  { value: "is-not-null", labelKey: "grid.filterBuilderIsNotNull" },
  { value: "is-blank", labelKey: "grid.filterBuilderIsBlank" },
  { value: "is-not-blank", labelKey: "grid.filterBuilderIsNotBlank" },
];
const supportedFilterModeOptions = computed(() => allFilterModeOptions.filter((option) => filterModeIsSupportedForDatabase(option.value, resolvedDatabaseType.value)));
const filterModeOptions = computed(() => orderDataGridFilterModeOptions(resolvedDatabaseType.value, supportedFilterModeOptions.value));
const defaultFilterMode = computed(() => filterModeOptions.value[0]?.value);
const filterModeOrderDialogOpen = ref(false);
function openFilterModeOrderDialog() {
  filterModeOrderDialogOpen.value = true;
}
const filterBuilderColumnOptions = computed(() => filterBuilderColumns.value.map((column) => column.name));
const filterDateTimeColumns = computed(() => {
  const names = new Set<string>();
  const databaseType = resolvedDatabaseType.value;
  for (const { name, columnInfo } of filterBuilderColumns.value) {
    if (temporalCellEditorConfig(columnInfo)?.kind !== "datetime") continue;
    const dataType = columnInfo?.data_type.trim().toLowerCase();
    // SQL Server timestamp is a rowversion. IoTDB timestamps are epoch values even when precision is unknown.
    if (dataType === "timestamp" && (databaseType === "sqlserver" || databaseType === "iotdb")) continue;
    if (iotdbTimestampPrecision(databaseType, dataType)) continue;
    names.add(name);
  }
  return names;
});
const structuredFilterCacheKey = computed(() => props.cacheKey || [props.connectionId ?? "", props.database ?? "", props.context ?? "", props.tableMeta?.schema ?? "", props.tableMeta?.tableName ?? ""].join("\u0001"));
const structuredFilterScopeKey = computed(() => [props.connectionId ?? "", props.database ?? "", props.schema ?? "", props.context ?? "", props.tableMeta?.schema ?? "", props.tableMeta?.tableName ?? "", props.tableMeta?.columns.map((column) => column.name).join("\0") ?? ""].join("\u0001"));
const sortBuilderScopeKey = computed(() =>
  JSON.stringify({
    filterScope: structuredFilterScopeKey.value,
    columns: filterBuilderColumnOptions.value,
  }),
);
function isStructuredFilterRuleComplete(rule: StructuredFilterRule): boolean {
  return filterModeIsSupportedForDatabase(rule.mode, resolvedDatabaseType.value) && filterModeHasCompleteValue(rule.mode, rule.rawValue, rule.rawEndValue);
}

const literalLikeModes = new Set<FilterMode>(["like", "not-like", "ilike", "not-ilike", "begins-with", "not-begins-with", "ends-with", "not-ends-with"]);

function structuredFilterValue(rule: StructuredFilterRule, columnInfo: DataGridColumnInfo | undefined) {
  if (filterModeUsesLikePattern(rule.mode)) return rule.rawValue;
  if (filterModeUsesList(rule.mode) || !filterModeNeedsValue(rule.mode)) return null;
  const databaseType = resolvedDatabaseType.value;
  // PostgreSQL matches these rules as text, including when the builder casts
  // a non-text column. Preserve the value's spelling when regenerating SQL.
  const valueType = literalLikeModes.has(rule.mode) && filterModeIsSupportedForDatabase("ilike", databaseType) ? { data_type: "text" } : columnInfo;
  return parseFilterValue(rule.rawValue, valueType, databaseType);
}

async function buildStructuredFilterCondition(rule: StructuredFilterRule): Promise<string | undefined> {
  const columnInfo = filterBuilderColumns.value.find((column) => column.name === rule.columnName)?.columnInfo;
  const usesList = filterModeUsesList(rule.mode);
  const usesRange = filterModeUsesRange(rule.mode);
  return (
    (await buildDataGridContextFilterCondition({
      databaseType: resolvedDatabaseType.value,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
      compatibilityMode: gridCompatibilityMode.value,
      columnName: rule.columnName,
      columnInfo,
      mode: rule.mode,
      value: structuredFilterValue(rule, columnInfo),
      values: usesList ? parseFilterValues(rule.rawValue, columnInfo, resolvedDatabaseType.value) : undefined,
      endValue: usesRange ? parseFilterValue(rule.rawEndValue, columnInfo, resolvedDatabaseType.value) : undefined,
    })) ?? undefined
  );
}

// 导入的逐列声明类型与 columns 同序（驱动 column_types 与结果列索引对齐），
// 解析器据此做 LIKE 文本族门控（#15448 复审）。
function structuredImportColumnTypes(columns: readonly string[]): Array<string | undefined> {
  const resultTypes = structuredImportColumnTypesFor(columns, props.result.columns, props.result.column_types);
  return columns.map((name, index) => filterBuilderColumns.value.find((column) => column.name === name)?.columnInfo?.data_type || resultTypes[index]);
}
const filterBuilder = useDataGridFilterBuilder({
  columns: filterBuilderColumnOptions,
  defaultMode: defaultFilterMode,
  commentByColumn: columnCommentMap,
  createId: uuid,
  isComplete: isStructuredFilterRuleComplete,
  buildCondition: buildStructuredFilterCondition,
  // #15320: 手输的 WHERE 条件在打开筛选器时反解析进规则行，解析失败维持原状。
  currentWhere: () => whereFilterInput.value,
  importFromWhere: (where, columns) =>
    parseDataGridWhereCondition(where, columns, {
      createId: uuid,
      databaseType: resolvedDatabaseType.value,
      columnTypes: structuredImportColumnTypes(columns),
    }),
});
const conditionalBulkEditFilterBuilder = useDataGridFilterBuilder({
  columns: filterBuilderColumnOptions,
  commentByColumn: columnCommentMap,
  createId: uuid,
  isComplete: isStructuredFilterRuleComplete,
  buildCondition: buildStructuredFilterCondition,
});
const conditionalBulkEditRules = conditionalBulkEditFilterBuilder.rules;
const conditionalBulkEditColumnSearch = conditionalBulkEditFilterBuilder.columnSearch;
const filteredConditionalBulkEditColumns = conditionalBulkEditFilterBuilder.filteredColumns;

function addConditionalBulkEditRule() {
  if (!conditionalBulkEditRules.value.length) {
    conditionalBulkEditFilterBuilder.ensureRule();
    return;
  }
  conditionalBulkEditFilterBuilder.addRule();
}

function resetConditionalBulkEditMatchCountPreview() {
  conditionalBulkEditMatchCountRequestId++;
  conditionalBulkEditMatchCount.value = undefined;
  conditionalBulkEditMatchCountLoading.value = false;
  conditionalBulkEditMatchCountError.value = "";
  conditionalBulkEditMatchCountStale.value = false;
}

function invalidateConditionalBulkEditMatchCountPreview() {
  conditionalBulkEditMatchCountRequestId++;
  if (conditionalBulkEditMatchCount.value !== undefined || conditionalBulkEditMatchCountLoading.value) conditionalBulkEditMatchCountStale.value = true;
  conditionalBulkEditMatchCount.value = undefined;
  conditionalBulkEditMatchCountLoading.value = false;
  conditionalBulkEditMatchCountError.value = "";
}

watch([conditionalBulkEditConditionSource, conditionalBulkEditCurrentWhereInput, conditionalBulkEditWhereInput, conditionalBulkEditRules], invalidateConditionalBulkEditMatchCountPreview, { deep: true });

const structuredFilterRules = filterBuilder.rules;
// Keep the selected column out of group drafts, SQL previews and storage until the user accepts it.
const quickFilterSuggestion = shallowRef<{ ruleId: string; columnName: string }>();
const filterEditorRules = computed(() => {
  const suggestion = quickFilterSuggestion.value;
  const rules = structuredFilterRules.value;
  if (!suggestion?.columnName) return rules;
  return rules.map((rule) => (rule.id === suggestion.ruleId ? { ...rule, columnName: suggestion.columnName } : rule));
});
// Group drafts belong to this filter scope. The applied SQL stays independent
// so inspecting or editing another group does not silently change the result.
const activeFilterGroupNumber = ref(1);
const inactiveFilterGroupRules = shallowRef(new Map<number, StructuredFilterRule[]>());
const filterGroupNumbers = computed(() => [activeFilterGroupNumber.value, ...inactiveFilterGroupRules.value.keys()].sort((a, b) => a - b));
const allFilterRulesDisabled = computed(() => structuredFilterRules.value.every((rule) => rule.disabled));
const filterGroupControlBindings = computed(() => ({
  groupNumbers: filterGroupNumbers.value,
  activeGroup: activeFilterGroupNumber.value,
  hasRules: filterEditorRules.value.some((rule) => !!rule.columnName),
  allDisabled: allFilterRulesDisabled.value,
  disabled: applyingOnlyStructuredFilter.value || isApplyingWhere.value,
  onAddGroup: addStructuredFilterGroup,
  onSelectGroup: selectStructuredFilterGroup,
  onDeleteGroup: deleteStructuredFilterGroup,
  onToggleAll: toggleAllStructuredFilterRules,
}));
const filterBuilderOpen = filterBuilder.open;
const filterWorkbenchRef = ref<{ focusRuleValue: (ruleId: string) => void }>();
const filterBuilderColumnSearch = filterBuilder.columnSearch;
const filteredFilterBuilderColumnOptions = filterBuilder.filteredColumns;
// Keep the applied WHERE independent from edits to the active draft.
const appliedStructuredWhereInput = ref("");
const appliedStructuredRules = shallowRef<StructuredFilterRule[]>();
const filterValueSuggestionRuleId = ref<string>();
const filterValueSuggestionTarget = ref<DataGridDistinctValueSuggestionTarget>();
const filterValueSuggestionSearch = ref("");
const filterValueSuggestionDraftValues = ref(new Map<string, CellValue>());
const filterValueSuggestionLoader = useDataGridDistinctValueLoader({
  scopeIdentity: structuredFilterScopeKey,
  getConnectionId: () => props.connectionId,
  getExecutionDatabase: () => props.executionDatabase ?? props.database ?? "",
  getSchema: () => props.schema,
  getDatabaseType: () => resolvedDatabaseType.value,
  getConnectionConfig: () => (props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined),
  getIdentifierQuote: () => connectionStore.connectionIdentifierQuote?.(props.connectionId),
  getGlobalQueryTimeoutSecs: () => settingsStore.editorSettings.globalQueryTimeoutSecs,
  waitForTableMeta,
  formatValue: (value, columnIndex) => formatCellCached(value, columnIndex),
  keyForValue: dataGridDistinctValueKey,
});
const FILTER_VALUE_SOURCE_STORAGE_KEY = "dbx-filter-distinct-value-source";

function readFilterValueSuggestionSource(): DataGridDistinctValueSource {
  return safeLocalStorageGet(FILTER_VALUE_SOURCE_STORAGE_KEY) === "page" ? "page" : "database";
}

const filterValueSuggestionSource = ref<DataGridDistinctValueSource>(readFilterValueSuggestionSource());
const effectiveFilterValueSuggestionSource = computed<DataGridDistinctValueSource>(() => {
  if (!canUseServerColumnFilter.value) return "page";
  return filterValueSuggestionSource.value;
});

const pageFilterValueSuggestions = computed(() => {
  if (effectiveFilterValueSuggestionSource.value !== "page" || !filterValueSuggestionRuleId.value) {
    return { options: [] as DataGridLocalFilterOption[], limited: false };
  }
  const rule = filterValueSuggestionRule();
  if (!rule || !rule.columnName) return { options: [] as DataGridLocalFilterOption[], limited: false };
  const columnIndex = filterValueSuggestionColumnIndex(rule.columnName);
  if (columnIndex < 0) return { options: [] as DataGridLocalFilterOption[], limited: false };
  const columnInfo = filterBuilderColumns.value.find((c) => c.name === rule.columnName)?.columnInfo;

  const rawOptions = buildDataGridLocalFilterOptions({
    rows: props.result.rows,
    newRows: getGridNewRows(),
    columnIndex,
    getRowData: (row, sourceIndex) => getGridRowData(row, sourceIndex),
    formatValue: (value, colIdx) => formatCell(value, colIdx, undefined, false),
  });

  const query = filterValueSuggestionSearch.value.trim().toLowerCase();
  const optionsWithKey = rawOptions.map((opt) => ({
    ...opt,
    key: dataGridDistinctValueKey(opt.value, columnInfo),
  }));

  const filtered = query ? optionsWithKey.filter((opt) => opt.label.toLowerCase().includes(query)) : optionsWithKey;

  const limit = DATA_GRID_DISTINCT_VALUE_DEFAULT_LIMIT;
  return {
    options: filtered.slice(0, limit),
    limited: filtered.length > limit,
  };
});

const filterValueSuggestionState = computed<DataGridDistinctValueSuggestionState>(() => {
  const isPage = effectiveFilterValueSuggestionSource.value === "page";
  return {
    ruleId: filterValueSuggestionRuleId.value,
    target: filterValueSuggestionTarget.value,
    source: effectiveFilterValueSuggestionSource.value,
    search: filterValueSuggestionSearch.value,
    options: isPage ? pageFilterValueSuggestions.value.options : filterValueSuggestionLoader.options.value,
    loading: isPage ? false : filterValueSuggestionLoader.loading.value,
    error: isPage ? "" : filterValueSuggestionLoader.error.value,
    limited: isPage ? pageFilterValueSuggestions.value.limited : filterValueSuggestionLoader.limited.value,
    limit: DATA_GRID_DISTINCT_VALUE_DEFAULT_LIMIT,
    selectedKeys: new Set(filterValueSuggestionDraftValues.value.keys()),
    canUseServerFilter: canUseServerColumnFilter.value,
  };
});
const draftStructuredWhereInput = ref("");
const filterEditorView = computed(() => settingsStore.editorSettings.dataGridFilterEditorView);
const dataGridOrderByVisible = computed(() => settingsStore.editorSettings.dataGridOrderByVisible);
const dataGridWhereRatio = computed(() => settingsStore.editorSettings.dataGridWhereRatio);
const isPersistentFilterView = computed(() => filterEditorView.value === "conditions" || filterEditorView.value === "text");
// Keep the persisted preference as the initial state for persistent views, but
// do not use it as a lock: the toolbar toggle must always be able to close them.
filterBuilderOpen.value = isPersistentFilterView.value && settingsStore.editorSettings.dataGridKeepFilterEditorExpanded;
const structuredFilterCount = computed(() => structuredFilterRules.value.filter((rule) => !rule.disabled && !!rule.columnName && filterModeHasCompleteValue(rule.mode, rule.rawValue, rule.rawEndValue)).length);
// Column names with an active structured rule (#14969): the header funnel must
// track exactly the same completeness rule as the toolbar count badge.
const structuredFilteredColumnNames = computed(() => {
  const names = new Set<string>();
  for (const rule of structuredFilterRules.value) {
    if (!rule.disabled && !!rule.columnName && filterModeHasCompleteValue(rule.mode, rule.rawValue, rule.rawEndValue)) {
      names.add(rule.columnName);
    }
  }
  return names;
});
const hasStructuredFilters = computed(() => !!combineWhereInputs(undefined, appliedStructuredWhereInput.value));
interface ForeignKeyDisplayLabelState {
  keyDataType?: string;
  labels: Map<string, string>;
}

const foreignKeyDisplayLabels = shallowRef(new Map<number, ForeignKeyDisplayLabelState>());
const foreignKeyDisplayRequests = createForeignKeyDisplayRequestCoordinator();

function formatForeignKeyCellDisplay(value: CellValue, columnIndex: number): string {
  const state = foreignKeyDisplayLabels.value.get(columnIndex);
  return formatForeignKeyDisplayValue(value, state?.labels, state?.keyDataType);
}

const localColumnFilterRuntime = useDataGridColumnFilters({
  state: {
    localColumnFilters,
    localFilterOpenColumn,
    localFilterSearch,
    localFilterDraft,
    serverColumnFilters,
  },
  getResult: () => props.result,
  getTableMeta: () => props.tableMeta,
  getConnectionId: () => props.connectionId,
  getSchema: () => props.schema,
  getExecutionDatabase: () => props.executionDatabase ?? props.database ?? "",
  scopeIdentity: structuredFilterScopeKey,
  resolvedDatabaseType,
  canUseWhereSearch,
  canUseServerColumnFilter,
  structuredFilterCount,
  hasStructuredFilters,
  whereFilterInput,
  getConnectionConfig: () => (props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined),
  getIdentifierQuote: () => connectionStore.connectionIdentifierQuote?.(props.connectionId),
  getCompatibilityMode: () => gridCompatibilityMode.value,
  getGlobalQueryTimeoutSecs: () => settingsStore.editorSettings.globalQueryTimeoutSecs,
  // Let the shared local-filter chip, funnel and clear path cover the
  // in-memory result-cell filters too (#13419).
  getClientColumnFilterActive: (columnIndex) => canClientFilterResult.value && !!resultClientFilters.value[columnIndex],
  getClientFilterCount: () => (canClientFilterResult.value ? Object.keys(resultClientFilters.value).length : 0),
  clearClientFilters: clearResultClientFilters,
  getDistinctWhereInput: (columnIndex) => {
    const current = serverColumnFilters.value[columnIndex]?.condition;
    const manualWhere = current ? removeColumnValueFilterCondition(whereFilterInput.value, current) : whereFilterInput.value;
    return combineWhereInputs(manualWhere, appliedStructuredWhereInput.value);
  },
  getNewRows: () => getGridNewRows(),
  getRowData: (row, sourceIndex) => getGridRowData(row, sourceIndex),
  formatValue: (value, columnIndex) => formatCell(value, columnIndex, undefined, false),
  waitForTableMeta,
  applyWhereFilter,
  resetGridVerticalScroll: () => resetLocalFilterGridScroll(),
  onOpen: () => {
    localFilterPopoverOffsetX.value = 0;
  },
  onClose: () => {
    onLocalFilterResizeEnd();
    localFilterPopoverOffsetX.value = 0;
  },
  emitLocalFiltersChange: (filters) => emit("local-column-filters-change", filters),
});
const {
  localFilterActive,
  localFilterCount,
  serverColumnFilterCount,
  hasLocalColumnFilters,
  hasServerColumnFilters,
  filterButtonCount,
  filterButtonActive,
  localFilterSummaries,
  localFilteredRows,
  localFilterAllOptions,
  localFilterOptions,
  localFilterSort,
  toggleLocalFilterSort,
  localFilterTypedValue,
  canApplyTypedLocalFilterValue,
  serverFilterLoading,
  serverFilterError,
  serverFilterLimited,
  resetDistinctValueCache,
  openLocalFilter,
  closeLocalFilter,
  toggleLocalFilterValue,
  toggleAllLocalFilterOptions,
  applyLocalFilter,
  applyTypedLocalFilterValue,
  clearLocalFilter,
} = localColumnFilterRuntime;

function guardHeaderPanelDismiss() {
  headerPanelDismissGuardUntil.value = Date.now() + 350;
}

function shouldIgnoreHeaderPanelClose(columnIndex: number, openColumn: number | null): boolean {
  return compactColumnHeaderActions.value && openColumn === columnIndex && Date.now() < headerPanelDismissGuardUntil.value;
}

function openCompactLocalFilter(colIdx: number, mode: LocalFilterMode = "local") {
  headerActionMenuOpenColumn.value = null;
  guardHeaderPanelDismiss();
  nextTick(() => {
    window.setTimeout(() => {
      guardHeaderPanelDismiss();
      openLocalFilter(colIdx, mode);
    }, 0);
  });
}

const compactColumnActionLabels = computed(() => ({
  formatter: t("grid.columnFormatter"),
  clearFormatter: t("grid.clearFormatter"),
  localFilter: t("grid.localFilter"),
  serverFilter: t("grid.databaseValueFilter"),
}));

function compactColumnActionMenuItems(columnIndex: number) {
  return createDataGridCompactColumnActionItems({
    labels: compactColumnActionLabels.value,
    icons: { formatter: Code2, clearFormatter: Eraser, filter: Filter, database: Database },
    formatterAvailable: !!formatterKeyForColumn(columnIndex),
    formatterActive: columnHasFormatter(columnIndex),
    serverFilterAvailable: canUseServerColumnFilter.value,
  });
}

function columnFilterPanelTitle(columnName: string): string {
  return localFilterDraft.value?.mode === "server" ? t("grid.databaseValueFilterFor", { column: columnName }) : t("grid.localFilterFor", { column: columnName });
}

function selectCompactColumnAction(value: string, columnIndex: number) {
  if (value === "formatter") {
    openCompactColumnFormatter(columnIndex);
  } else if (value === "clearFormatter") {
    clearColumnFormatter(columnIndex);
  } else if (value === "localFilter") {
    openCompactLocalFilter(columnIndex, "local");
  } else if (value === "serverFilter") {
    openCompactLocalFilter(columnIndex, "server");
  }
}

function handleLocalFilterOpenChange(value: boolean, columnIndex: number) {
  if (value) {
    openLocalFilter(columnIndex, "local");
  } else if (!shouldIgnoreHeaderPanelClose(columnIndex, localFilterOpenColumn.value)) {
    closeLocalFilter();
  }
}

function onLocalFilterResizeStart(event: MouseEvent, direction: "left" | "right") {
  event.preventDefault();
  isResizingLocalFilter.value = true;
  localFilterResizeDirection = direction;
  localFilterResizeStartX = event.clientX;
  const handle = event.currentTarget as HTMLElement | null;
  const popoverRect = handle?.parentElement?.getBoundingClientRect();
  const renderedWidth = popoverRect?.width;
  localFilterResizeStartWidth = clampLocalFilterPopoverWidth(renderedWidth ?? localFilterPopoverWidth.value);
  localFilterResizeStartOffsetX = localFilterPopoverOffsetX.value;
  localFilterResizeStartLeft = popoverRect?.left ?? LOCAL_FILTER_POPOVER_VIEWPORT_PADDING;
  localFilterResizeStartRight = popoverRect?.right ?? localFilterResizeStartWidth;
  localFilterPopoverWidth.value = localFilterResizeStartWidth;
  document.body.classList.add("select-none", "cursor-col-resize");
  window.addEventListener("mousemove", onLocalFilterResizeMove);
  window.addEventListener("mouseup", onLocalFilterResizeEnd);
}

function onLocalFilterResizeMove(event: MouseEvent) {
  if (!isResizingLocalFilter.value) return;
  const deltaX = event.clientX - localFilterResizeStartX;
  if (localFilterResizeDirection === "right") {
    const maxWidth = typeof window === "undefined" ? LOCAL_FILTER_POPOVER_DEFAULT_WIDTH : window.innerWidth - LOCAL_FILTER_POPOVER_VIEWPORT_PADDING - localFilterResizeStartLeft;
    localFilterPopoverWidth.value = clampLocalFilterPopoverWidth(localFilterResizeStartWidth + deltaX, maxWidth);
    return;
  }
  const maxWidth = localFilterResizeStartRight - LOCAL_FILTER_POPOVER_VIEWPORT_PADDING;
  const nextWidth = clampLocalFilterPopoverWidth(localFilterResizeStartWidth - deltaX, maxWidth);
  localFilterPopoverWidth.value = nextWidth;
  localFilterPopoverOffsetX.value = localFilterResizeStartOffsetX + localFilterResizeStartWidth - nextWidth;
}

function onLocalFilterResizeEnd() {
  if (!isResizingLocalFilter.value) return;
  isResizingLocalFilter.value = false;
  settingsStore.updateEditorSettings({
    localFilterPopoverWidth: localFilterPopoverWidth.value,
  });
  document.body.classList.remove("select-none", "cursor-col-resize");
  window.removeEventListener("mousemove", onLocalFilterResizeMove);
  window.removeEventListener("mouseup", onLocalFilterResizeEnd);
}

watch(
  () => settingsStore.editorSettings.localFilterPopoverWidth,
  (width) => {
    if (!isResizingLocalFilter.value) localFilterPopoverWidth.value = clampLocalFilterPopoverWidth(width);
  },
);

function openCompactColumnFormatter(columnIndex: number) {
  headerActionMenuOpenColumn.value = null;
  guardHeaderPanelDismiss();
  nextTick(() => {
    window.setTimeout(() => {
      guardHeaderPanelDismiss();
      void openColumnFormatter(columnIndex);
    }, 0);
  });
}

function defaultStructuredFilterRule(): StructuredFilterRule {
  return filterBuilder.defaultRule();
}

function cachedStructuredFilterState(): DataGridStructuredFilterCacheState | undefined {
  return loadDataGridStructuredFilterState(structuredFilterCacheKey.value, structuredFilterScopeKey.value);
}

const structuredFilterConditionCache = createDataGridFilterConditionCache();
async function buildStructuredWhereFromRules(rules: StructuredFilterRule[]): Promise<string> {
  structuredFilterConditionCache.retain(rules.map((rule) => rule.id));
  const rulesWithConditions = (
    await Promise.all(
      rules.map(async (rule) => {
        if (rule.disabled) return { rule, condition: null };
        if (!rule.columnName) return { rule, condition: null };
        if (!filterModeIsSupportedForDatabase(rule.mode, resolvedDatabaseType.value)) return { rule, condition: null };
        if (!filterModeHasCompleteValue(rule.mode, rule.rawValue, rule.rawEndValue)) return { rule, condition: null };
        const columnInfo = filterBuilderColumns.value.find((column) => column.name === rule.columnName)?.columnInfo;
        const usesList = filterModeUsesList(rule.mode);
        const usesRange = filterModeUsesRange(rule.mode);
        const options = {
          databaseType: resolvedDatabaseType.value,
          identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
          compatibilityMode: gridCompatibilityMode.value,
          columnName: rule.columnName,
          columnInfo,
          mode: rule.mode,
          value: structuredFilterValue(rule, columnInfo),
          values: usesList ? parseFilterValues(rule.rawValue, columnInfo, resolvedDatabaseType.value) : undefined,
          endValue: usesRange ? parseFilterValue(rule.rawEndValue, columnInfo, resolvedDatabaseType.value) : undefined,
        };
        return {
          rule,
          condition: await structuredFilterConditionCache.resolve(rule.id, JSON.stringify(options), async () => (await buildDataGridContextFilterCondition(options)) ?? null),
        };
      }),
    )
  ).filter((item): item is { rule: StructuredFilterRule; condition: string } => !!item.condition);

  return buildGroupedWhere(
    rulesWithConditions.map((item) => item.condition),
    rulesWithConditions.map((item) => item.rule),
  );
}

function closeFilterValueSuggestions() {
  filterValueSuggestionRuleId.value = undefined;
  filterValueSuggestionTarget.value = undefined;
  filterValueSuggestionSearch.value = "";
  filterValueSuggestionDraftValues.value = new Map();
  filterValueSuggestionLoader.reset();
}

function filterValueSuggestionRule(): StructuredFilterRule | undefined {
  return filterEditorRules.value.find((rule) => rule.id === filterValueSuggestionRuleId.value);
}

function filterValueSuggestionColumnIndex(columnName: string): number {
  const exact = props.result.columns.indexOf(columnName);
  if (exact >= 0) return exact;
  const normalized = columnName.toLowerCase();
  return props.result.columns.findIndex((column) => column.toLowerCase() === normalized);
}

function filterValueSuggestionRequest(searchValue = filterValueSuggestionSearch.value) {
  const rule = filterValueSuggestionRule();
  if (!rule) return undefined;
  const columnIndex = filterValueSuggestionColumnIndex(rule.columnName);
  if (columnIndex < 0) return undefined;
  return {
    columnIndex,
    columnName: rule.columnName,
    searchValue,
    limit: DATA_GRID_DISTINCT_VALUE_DEFAULT_LIMIT,
    includeCounts: true,
  };
}

async function openFilterValueSuggestions(ruleId: string, target: DataGridDistinctValueSuggestionTarget) {
  const rule = filterEditorRules.value.find((item) => item.id === ruleId);
  if (!rule || rule.disabled || !rule.columnName || !filterModeNeedsValue(rule.mode)) return;
  const columnInfo = filterBuilderColumns.value.find((column) => column.name === rule.columnName)?.columnInfo;
  const currentValues = filterModeUsesList(rule.mode) ? parseFilterValues(rule.rawValue, columnInfo, resolvedDatabaseType.value) : [];
  filterValueSuggestionRuleId.value = ruleId;
  filterValueSuggestionTarget.value = target;
  filterValueSuggestionSearch.value = "";
  filterValueSuggestionDraftValues.value = new Map(currentValues.filter((value) => value === null || typeof value !== "object").map((value): [string, CellValue] => [dataGridDistinctValueKey(value, columnInfo), value]));
  if (effectiveFilterValueSuggestionSource.value === "database") {
    filterValueSuggestionLoader.reset();
    const request = filterValueSuggestionRequest();
    if (request) await filterValueSuggestionLoader.load(request);
  } else {
    filterValueSuggestionLoader.reset();
  }
}

function updateFilterValueSuggestionSearch(value: string) {
  filterValueSuggestionSearch.value = value;
  if (effectiveFilterValueSuggestionSource.value === "database") {
    const request = filterValueSuggestionRequest(value);
    if (request) filterValueSuggestionLoader.schedule(request);
  }
}

async function updateFilterValueSuggestionSource(source: DataGridDistinctValueSource) {
  filterValueSuggestionSource.value = source;
  safeLocalStorageSet(FILTER_VALUE_SOURCE_STORAGE_KEY, source);
  if (source === "database") {
    filterValueSuggestionLoader.reset();
    const request = filterValueSuggestionRequest();
    if (request) await filterValueSuggestionLoader.load(request);
  } else {
    filterValueSuggestionLoader.reset();
  }
}

function selectFilterValueSuggestion(option: DataGridLocalFilterOption) {
  const rule = filterValueSuggestionRule();
  const target = filterValueSuggestionTarget.value;
  if (!rule || !target) return;
  if (option.value === null) {
    updateStructuredFilterRule(rule.id, { mode: dataGridNullSuggestionFilterMode(rule.mode) });
  } else {
    updateStructuredFilterRule(rule.id, target === "end" ? { rawEndValue: formatFilterRawValue(option.value) } : { rawValue: formatFilterRawValue(option.value) });
  }
}

function toggleFilterValueSuggestion(option: DataGridLocalFilterOption) {
  const next = new Map(filterValueSuggestionDraftValues.value);
  if (next.has(option.key)) next.delete(option.key);
  else next.set(option.key, option.value);
  filterValueSuggestionDraftValues.value = next;
}

function toggleAllFilterValueSuggestions() {
  filterValueSuggestionDraftValues.value = toggleAllDataGridDistinctValueOptions(filterValueSuggestionDraftValues.value, filterValueSuggestionState.value.options);
}

function applyFilterValueSuggestions() {
  const rule = filterValueSuggestionRule();
  if (!rule || !filterModeUsesList(rule.mode)) return;
  updateStructuredFilterRule(rule.id, { rawValue: formatFilterRawValues([...filterValueSuggestionDraftValues.value.values()]) });
}

function persistStructuredFilterState() {
  if (typedWhereDraft.value || structuredWhereDraft.value) return;
  saveDataGridStructuredFilterState(structuredFilterCacheKey.value, {
    scopeKey: structuredFilterScopeKey.value,
    manualWhereInput: whereFilterInput.value,
    rules: structuredFilterRules.value,
    groups: {
      active: activeFilterGroupNumber.value,
      inactive: [...inactiveFilterGroupRules.value].map(([number, rules]) => ({ number, rules })),
    },
    appliedRules: appliedStructuredWhereInput.value ? appliedStructuredRules.value : undefined,
    appliedWhereInput: appliedStructuredWhereInput.value,
    ...(rulesRepresentCurrentWhere() ? { rulesRepresentManualWhere: true } : {}),
    // Vue wraps ref-held objects in proxies; structuredClone cannot clone those proxies.
    serverColumnFilters: structuredClone(toRaw(serverColumnFilters.value)),
  });
}

function rulesRepresentCurrentWhere(): boolean {
  return filterBuilder.importedWhereInput.value !== undefined && filterBuilder.importedWhereInput.value === whereFilterInput.value.trim();
}

function rulesReplaceWhere(): boolean {
  return rulesRepresentCurrentWhere() || structuredWhereDraft.value?.manualWhere === "";
}

function loadStructuredFilterStateForScope() {
  quickFilterSuggestion.value = undefined;
  typedWhereDraft.value = undefined;
  structuredWhereDraft.value = undefined;
  filterBuilder.importedWhereInput.value = undefined;
  const cached = cachedStructuredFilterState();
  activeFilterGroupNumber.value = cached?.groups?.active ?? 1;
  inactiveFilterGroupRules.value = new Map(cached?.groups?.inactive.map(({ number, rules }) => [number, rules]));
  appliedStructuredRules.value = cached?.appliedRules;
  if (cached) {
    const cacheKey = structuredFilterCacheKey.value;
    const scopeKey = structuredFilterScopeKey.value;
    structuredFilterRules.value = cached.rules;
    // The active group contains drafts. Restore the last applied SQL directly.
    appliedStructuredWhereInput.value = cached.appliedWhereInput;
    serverColumnFilters.value = structuredClone(cached.serverColumnFilters ?? {});
    // Restore the applied SQL before the manual input so the whereInput watcher
    // emits the combined condition instead of a brief empty WHERE (#8831).
    whereFilterInput.value = cached.manualWhereInput;
    refreshEmptyFilterMode();
    if (cached.rulesRepresentManualWhere) filterBuilder.importedWhereInput.value = cached.manualWhereInput.trim();
    nextTick(() => {
      if (structuredFilterCacheKey.value !== cacheKey || structuredFilterScopeKey.value !== scopeKey) return;
      emit("update:whereInput", currentWhereInput() ?? "");
      markConditionInputsApplied();
      restoreTabSwitchViewSnapshot();
    });
    return;
  }
  appliedStructuredWhereInput.value = "";
  serverColumnFilters.value = {};
  whereFilterInput.value = props.initialWhereInput ?? "";
  structuredFilterRules.value = filterBuilderColumnOptions.value.length > 0 ? [defaultStructuredFilterRule()] : [];
  markConditionInputsApplied();
}

function switchStructuredFilterGroup(number: number, rules: StructuredFilterRule[], discardActive = false) {
  startStructuredWhereDraft();
  closeFilterValueSuggestions();
  const groups = new Map(inactiveFilterGroupRules.value);
  if (!discardActive) groups.set(activeFilterGroupNumber.value, cloneDataGridStructuredFilterRules(structuredFilterRules.value));
  groups.delete(number);
  inactiveFilterGroupRules.value = groups;
  activeFilterGroupNumber.value = number;
  structuredFilterRules.value = cloneDataGridStructuredFilterRules(rules);
  ensureStructuredFilterRule();
}

function addStructuredFilterGroup() {
  switchStructuredFilterGroup(Math.max(...filterGroupNumbers.value) + 1, []);
}

function selectStructuredFilterGroup(number: number) {
  const rules = inactiveFilterGroupRules.value.get(number);
  if (rules) switchStructuredFilterGroup(number, rules);
}

function deleteStructuredFilterGroup() {
  const next = inactiveFilterGroupRules.value.entries().next();
  if (!next.done) switchStructuredFilterGroup(next.value[0], next.value[1], true);
}

function toggleAllStructuredFilterRules() {
  startStructuredWhereDraft();
  closeFilterValueSuggestions();
  const disabled = !allFilterRulesDisabled.value;
  structuredFilterRules.value = filterEditorRules.value.map((rule) => ({ ...rule, disabled }));
  quickFilterSuggestion.value = undefined;
}

// Choosing just an operator creates a draft even if the value and column are empty.
const filterRulesPristine = computed(() => !typedWhereDraft.value && !structuredWhereDraft.value && structuredFilterRules.value.length <= 1 && filterBuilder.rulesArePristine());
// A separate WHERE or column filter prevents prefilling a field, but the empty rule still uses the default operator.
const hasFilterConditions = computed(() => !filterRulesPristine.value || !!whereFilterInput.value.trim() || filterButtonActive.value);

function refreshEmptyFilterMode() {
  const rule = structuredFilterRules.value[0];
  if (filterRulesPristine.value && rule && defaultFilterMode.value) rule.mode = defaultFilterMode.value;
}

watch(defaultFilterMode, refreshEmptyFilterMode);

const quickFilterOpen = computed(() => filterBuilderOpen.value && filterEditorView.value === "quick");
watch(quickFilterOpen, (open) => {
  if (!open) {
    // Removing a sibling or returning from another group can leave just the original empty row.
    const rules = structuredFilterRules.value;
    if (rules.length === 1 && rules[0].id === quickFilterSuggestion.value?.ruleId && !structuredWhereDraft.value?.appliedWhere) {
      structuredWhereDraft.value = undefined;
    }
    quickFilterSuggestion.value = undefined;
    return;
  }
  const rule = structuredFilterRules.value[0];
  if (hasFilterConditions.value || !rule || !defaultFilterMode.value) return;
  refreshEmptyFilterMode();
  const index = selection.singleSelectedColumnIndex();
  const column = index === undefined ? "" : visibleColumns.value[index];
  quickFilterSuggestion.value = { ruleId: rule.id, columnName: filterBuilderColumnOptions.value.includes(column) ? column : "" };
});

function ensureStructuredFilterRule() {
  filterBuilder.ensureRule();
}

function addStructuredFilterRule() {
  if (quickFilterSuggestion.value) startStructuredWhereDraft();
  filterBuilder.addRule();
}

function startStructuredWhereDraft({ clearingRules = false } = {}) {
  // Keep a pending deletion only when there is a WHERE to remove or replace.
  if (clearingRules && !currentWhereInput() && !whereFilterInput.value.trim()) {
    structuredWhereDraft.value = undefined;
    return;
  }
  if (structuredWhereDraft.value || (typedWhereDraft.value && !rulesRepresentCurrentWhere())) return;
  structuredWhereDraft.value = {
    appliedWhere: currentWhereInput(),
    manualWhere: rulesRepresentCurrentWhere() ? "" : whereFilterInput.value,
    displayedWhere: displayedWhereInput.value,
  };
  typedWhereDraft.value = undefined;
}

function removeStructuredFilterRule(ruleId: string) {
  startStructuredWhereDraft({ clearingRules: structuredFilterRules.value.length === 1 });
  if (filterValueSuggestionRuleId.value === ruleId) closeFilterValueSuggestions();
  filterBuilder.removeRule(ruleId);
}

function updateStructuredFilterRule(ruleId: string, patch: Partial<StructuredFilterRule>) {
  startStructuredWhereDraft();
  if (filterValueSuggestionRuleId.value === ruleId) closeFilterValueSuggestions();
  const suggestion = quickFilterSuggestion.value;
  if (suggestion?.ruleId === ruleId) {
    patch = { columnName: suggestion.columnName, ...patch };
    quickFilterSuggestion.value = undefined;
  }
  filterBuilder.updateRule(ruleId, patch);
}

function moveStructuredFilterRule(ruleId: string, targetIndex: number) {
  startStructuredWhereDraft();
  filterBuilder.moveRule(ruleId, targetIndex);
}

function updateTextFilterPanelHeight(height: number) {
  settingsStore.updateEditorSettings({ dataGridTextFilterPanelHeight: height });
}

function resetStructuredFilters() {
  closeFilterValueSuggestions();
  filterBuilder.reset();
}

function resetStructuredFilterDraft() {
  startStructuredWhereDraft({ clearingRules: true });
  resetStructuredFilters();
}

// Invalidate earlier asynchronous applies before accepting another edit or clear.
let structuredFilterApplySeq = 0;
function beginStructuredFilterApply(): () => boolean {
  const seq = ++structuredFilterApplySeq;
  return () => seq === structuredFilterApplySeq;
}

async function clearAllFilters() {
  beginStructuredFilterApply();
  typedWhereDraft.value = undefined;
  structuredWhereDraft.value = undefined;
  filterBuilder.importedWhereInput.value = undefined;
  whereFilterInput.value = "";
  appliedStructuredWhereInput.value = "";
  appliedStructuredRules.value = undefined;
  resetStructuredFilters();
  clearLocalFilter(undefined, false);
  if (canUseWhereSearch.value) await applyWhereFilter();
}

function buildGroupedWhere(conditions: string[], rules: StructuredFilterRule[]): string {
  if (conditions.length === 0) return "";
  if (conditions.length === 1) return conditions[0];

  const groups: { conditions: string[]; conjunction: string }[] = [];
  let current = { conditions: [conditions[0]], conjunction: "AND" };

  for (let i = 1; i < conditions.length; i++) {
    const conj = rules[i].conjunction;
    if (conj !== current.conjunction) {
      groups.push(current);
      current = { conditions: [conditions[i]], conjunction: conj };
    } else {
      current.conditions.push(conditions[i]);
    }
  }
  groups.push(current);

  if (groups.length === 1) {
    const g = groups[0];
    return g.conditions.length > 1 ? `(${g.conditions.join(` ${g.conjunction} `)})` : g.conditions[0];
  }

  const groupClauses = groups.map((g) => {
    const inner = g.conditions.join(` ${g.conjunction} `);
    return g.conditions.length > 1 ? `(${inner})` : inner;
  });

  let result = groupClauses[0];
  for (let i = 1; i < groupClauses.length; i++) {
    result = `(${result}) ${groups[i].conjunction} (${groupClauses[i]})`;
  }
  return result;
}

async function applyStructuredWhere(where: string, rules: StructuredFilterRule[]) {
  appliedStructuredRules.value = where ? rules : undefined;
  if (rulesReplaceWhere()) {
    typedWhereDraft.value = undefined;
    // Rules imported from WHERE update the same predicate shown in the editor.
    filterBuilder.importedWhereInput.value = where.trim();
    whereFilterInput.value = where;
    appliedStructuredWhereInput.value = "";
  } else {
    appliedStructuredWhereInput.value = where;
  }
  structuredWhereDraft.value = undefined;
  if (filterEditorView.value === "quick") filterBuilderOpen.value = false;
  persistStructuredFilterState();
  await applyWhereFilter();
}

function acceptQuickFilterSuggestionForApply(ruleId?: string) {
  const suggestion = quickFilterSuggestion.value;
  if (!suggestion?.columnName || (ruleId && ruleId !== suggestion.ruleId)) return;
  const rule = filterEditorRules.value.find((item) => item.id === suggestion.ruleId);
  if (!rule || !isStructuredFilterRuleComplete(rule)) return;
  structuredFilterRules.value = filterEditorRules.value;
  quickFilterSuggestion.value = undefined;
}

async function applyStructuredFilters() {
  if (!canUseWhereSearch.value || (typedWhereDraft.value && !rulesRepresentCurrentWhere())) return;
  acceptQuickFilterSuggestionForApply();
  const scopeKey = structuredFilterScopeKey.value;
  const cacheKey = structuredFilterCacheKey.value;
  const revision = conditionInputRevision.value;
  const isLatestApply = beginStructuredFilterApply();
  const sourceRules = structuredFilterRules.value;
  const rules = cloneDataGridStructuredFilterRules(sourceRules);
  const hadAppliedWhere = Boolean(appliedStructuredWhereInput.value.trim() || whereFilterInput.value.trim() || structuredWhereDraft.value?.appliedWhere?.trim());
  const hasIncompleteEnabledRule = rules.some((rule) => !rule.disabled && (!rule.columnName || !isStructuredFilterRuleComplete(rule)));
  const where = await buildStructuredWhereFromRules(rules);
  if (!isLatestApply() || structuredFilterScopeKey.value !== scopeKey || structuredFilterCacheKey.value !== cacheKey || revision !== conditionInputRevision.value || sourceRules !== structuredFilterRules.value) return;
  if (!where && (hasIncompleteEnabledRule || !hadAppliedWhere)) {
    toast(t("grid.filterBuilderCompleteRuleFirst"));
    return;
  }
  await applyStructuredWhere(where, rules);
}

const applyingOnlyStructuredFilter = ref(false);
async function applyOnlyStructuredFilter(ruleId: string) {
  if (!canUseWhereSearch.value || applyingOnlyStructuredFilter.value || isApplyingWhere.value || (typedWhereDraft.value && !rulesRepresentCurrentWhere())) return;
  acceptQuickFilterSuggestionForApply(ruleId);
  const rule = structuredFilterRules.value.find((item) => item.id === ruleId);
  if (!rule) return;
  if (!rule.columnName || !isStructuredFilterRuleComplete(rule)) {
    toast(t("grid.filterBuilderCompleteRuleFirst"));
    return;
  }
  applyingOnlyStructuredFilter.value = true;
  const scopeKey = structuredFilterScopeKey.value;
  const cacheKey = structuredFilterCacheKey.value;
  const rulesSnapshot = JSON.stringify(structuredFilterRules.value);
  const revision = conditionInputRevision.value;
  const isLatestApply = beginStructuredFilterApply();
  try {
    // Build before changing enabled states so an invalid condition cannot clear the filter.
    const rules = [{ ...rule, disabled: false }];
    const where = await buildStructuredWhereFromRules(rules);
    if (!isLatestApply() || scopeKey !== structuredFilterScopeKey.value || cacheKey !== structuredFilterCacheKey.value || revision !== conditionInputRevision.value || rulesSnapshot !== JSON.stringify(structuredFilterRules.value)) return;
    if (!where) {
      toast(t("grid.filterBuilderCompleteRuleFirst"));
      return;
    }
    filterBuilder.enableOnlyRule(ruleId);
    await applyStructuredWhere(where, rules);
  } catch (error: unknown) {
    toast(error instanceof Error ? error.message : String(error));
  } finally {
    applyingOnlyStructuredFilter.value = false;
  }
}

let structuredFilterPreviewRequestId = 0;
async function refreshStructuredFilterPreview() {
  const requestId = ++structuredFilterPreviewRequestId;
  if (typedWhereDraft.value?.importedRules === structuredFilterRules.value) {
    draftStructuredWhereInput.value = whereFilterInput.value;
    return;
  }
  const draft = structuredWhereDraft.value;
  const scope = structuredFilterScopeKey.value;
  const rules = structuredFilterRules.value;
  try {
    const preview = await buildStructuredWhereFromRules(rules);
    if (requestId !== structuredFilterPreviewRequestId || scope !== structuredFilterScopeKey.value || rules !== structuredFilterRules.value) return;
    draftStructuredWhereInput.value = preview;
    if (draft && draft === structuredWhereDraft.value) {
      structuredWhereDraft.value = { ...draft, displayedWhere: combineWhereInputs(draft.manualWhere, preview) ?? "" };
    }
  } catch {
    // Keep the last valid preview while the predicate builder is unavailable.
  }
}

const filterSqlPreview = computed(() => {
  if (structuredWhereDraft.value) return displayedWhereInput.value ? `WHERE ${displayedWhereInput.value}` : "";
  if (typedWhereDraft.value && (!rulesRepresentCurrentWhere() || typedWhereDraft.value.importedRules === structuredFilterRules.value)) {
    const typedWhere = normalizeWhereInput(whereFilterInput.value);
    return typedWhere ? `WHERE ${typedWhere}` : "";
  }
  const condition = rulesRepresentCurrentWhere() ? draftStructuredWhereInput.value : combineWhereInputs(whereFilterInput.value, draftStructuredWhereInput.value);
  return condition ? `WHERE ${condition}` : "";
});

function copyFilterSqlPreview() {
  if (!filterSqlPreview.value) return;
  void copyText(filterSqlPreview.value);
  toast(t("grid.filterSqlCopied"));
}

watch([structuredFilterCacheKey, structuredFilterScopeKey], loadStructuredFilterStateForScope, { immediate: true });

watch(filterEditorView, (view) => {
  closeFilterValueSuggestions();
  filterBuilderOpen.value = (view === "conditions" || view === "text") && settingsStore.editorSettings.dataGridKeepFilterEditorExpanded;
  if (view === "conditions" || view === "text") ensureStructuredFilterRule();
});

watch(
  () => settingsStore.editorSettings.dataGridKeepFilterEditorExpanded,
  (expanded) => {
    if (isPersistentFilterView.value) filterBuilderOpen.value = expanded;
  },
);

const filterPreviewVisible = computed(() => canUseWhereSearch.value && (filterEditorView.value === "conditions" || filterEditorView.value === "text"));
watch(
  [filterPreviewVisible, structuredFilterRules],
  ([visible]) => {
    if (visible || structuredWhereDraft.value) void refreshStructuredFilterPreview();
    else {
      structuredFilterPreviewRequestId++;
      draftStructuredWhereInput.value = "";
    }
  },
  { deep: true, immediate: true },
);

watch(
  [structuredFilterRules, activeFilterGroupNumber, inactiveFilterGroupRules, appliedStructuredRules, appliedStructuredWhereInput, serverColumnFilters],
  () => {
    const columns = filterBuilderColumnOptions.value;
    if (columns.length > 0 && structuredFilterRules.value.some((rule) => rule.columnName && !columns.includes(rule.columnName))) {
      structuredFilterRules.value = structuredFilterRules.value.map((rule) => (!rule.columnName || columns.includes(rule.columnName) ? rule : { ...rule, columnName: columns[0] ?? "" }));
      return;
    }
    persistStructuredFilterState();
  },
  { deep: true },
);

function acceptSuggestion() {
  if (dataGridSearch.acceptSuggestion()) searchBarRef.value?.focus();
}

function dismissSuggestions() {
  searchSuggestions.value = [];
  suggestionIndex.value = -1;
}

function navigateSuggestion(delta: number) {
  dataGridSearch.navigateSuggestion(delta);
}

function focusWhere(): boolean {
  if (!canUseWhereSearch.value) return false;
  return queryControlsRef.value?.focusWhere() ?? false;
}

function focusSearch(target: Element | null = null): boolean {
  const panel = target?.closest("[data-column-lookup-panel], [data-table-info-drawer]");
  const input = panel?.querySelector<HTMLInputElement>("[data-column-lookup-search], [data-table-info-search]");
  if (input) {
    input.focus();
    input.select();
    return true;
  }
  searchOverlayVisible.value = true;
  nextTick(() => {
    searchBarRef.value?.focus(true);
  });
  return true;
}

function closeSearch() {
  replaceOpen.value = false;
  searchTarget.value = "data";
  dataGridSearch.close();
}

const isErrorResult = computed(() => isQueryExecutionErrorResult(props.result) && props.result.rows.length > 0);
const sqlSearchPeer = useQuerySearchScope(
  "results",
  () => (isResultsContext.value && !isErrorResult.value ? props.tabId : undefined),
  (text) => {
    if (!focusSearch()) return false;
    searchText.value = text;
    return true;
  },
);

function switchSearchToSql() {
  if (sqlSearchPeer.value?.(searchText.value)) closeSearch();
}

function handleGridFindShortcut(event: KeyboardEvent): boolean {
  const shortcuts = settingsStore.editorSettings.shortcuts;
  if (event.defaultPrevented || !isFocusSearchShortcut(event, shortcuts)) return false;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (isGoToColumnShortcut(event, shortcuts) && !target?.closest("[data-column-lookup-panel]")) return false;
  event.preventDefault();
  event.stopPropagation();
  return focusSearch(target);
}

const PAIRS: Record<string, string> = { "'": "'", '"': '"', "(": ")" };

function onSearchKeydown(e: KeyboardEvent) {
  if (replaceOpen.value || searchTarget.value === "columns") {
    if (isCancelSearchShortcut(e)) {
      e.preventDefault();
      closeSearch();
    } else if (e.key === "Enter") {
      e.preventDefault();
      navigateMatch(e.shiftKey ? -1 : 1);
    } else if (searchTarget.value === "columns" && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      navigateMatch(e.key === "ArrowDown" ? 1 : -1);
    }
    return;
  }
  if (e.key in PAIRS && !e.ctrlKey && !e.metaKey) {
    const input = e.target as HTMLInputElement;
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? 0;
    const close = PAIRS[e.key];

    if (start !== end) {
      // Wrap selection: 'text' → 'text'
      e.preventDefault();
      const selected = searchText.value.slice(start, end);
      searchText.value = searchText.value.slice(0, start) + e.key + selected + close + searchText.value.slice(end);
      nextTick(() => {
        input.setSelectionRange(start + 1 + selected.length, start + 1 + selected.length);
      });
      suggestionIndex.value = -1;
      return;
    }

    if (e.key === close && searchText.value[start] === close) {
      // Cursor before matching close char → skip over it (only for quotes)
      e.preventDefault();
      input.setSelectionRange(start + 1, start + 1);
      return;
    }

    e.preventDefault();
    searchText.value = searchText.value.slice(0, start) + e.key + close + searchText.value.slice(end);
    nextTick(() => {
      input.setSelectionRange(start + 1, start + 1);
    });
    suggestionIndex.value = -1;
    return;
  }

  if (searchSuggestions.value.length > 0) {
    if (e.key === "Tab") {
      e.preventDefault();
      acceptSuggestion();
      return;
    }
    if (isCancelSearchShortcut(e)) {
      e.preventDefault();
      dismissSuggestions();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      navigateSuggestion(1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      navigateSuggestion(-1);
      return;
    }
  }
  if (isCancelSearchShortcut(e)) {
    e.preventDefault();
    closeSearch();
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    navigateMatch(e.shiftKey ? -1 : 1);
  }
}

watch(
  [whereFilterInput, orderByInput],
  () => {
    conditionInputRevision.value += 1;
  },
  { flush: "sync" },
);

function markConditionInputsApplied() {
  appliedConditionInputRevision.value = conditionInputRevision.value;
}

function hasPendingConditionInputs(): boolean {
  return conditionInputRevision.value !== appliedConditionInputRevision.value;
}

watch(whereFilterInput, () => {
  if (typedWhereDraft.value) return;
  emit("update:whereInput", currentWhereInput() ?? "");
  persistStructuredFilterState();
});

function clearOrderByInput() {
  void clearStructuredSortRules();
}

watch(orderByInput, (value) => {
  emit("update:orderByInput", value);
});

watch(
  () => props.initialOrderByInput ?? "",
  (value) => {
    if (value !== orderByInput.value) orderByInput.value = value;
  },
);

watch(
  () => props.tableMeta?.columns.map((column) => column.name),
  (columns) => {
    if (!columns?.length || !simpleDataGridOrderByReferencesMissingColumn(orderByInput.value, columns)) return;
    clearSort();
    orderByInput.value = "";
  },
  { immediate: true },
);

const isApplyingWhere = ref(false);
const sortBuilder = useDataGridSortBuilder({
  columns: filterBuilderColumnOptions,
  cacheKey: structuredFilterCacheKey,
  scopeKey: sortBuilderScopeKey,
  createId: uuid,
});
const structuredSortRules = sortBuilder.rules;
const sortBuilderOpen = sortBuilder.open;
const appliedStructuredOrderByInput = sortBuilder.appliedOrderByInput;
const sortButtonCount = sortBuilder.activeRuleCount;
const sortButtonActive = computed(() => !!appliedStructuredOrderByInput.value);
const displayedOrderByInput = computed({
  get: () => (!appliedStructuredOrderByInput.value ? orderByInput.value : !orderByInput.value ? appliedStructuredOrderByInput.value : (effectiveOrderBy() ?? "")),
  set: setDisplayedOrderByInput,
});

watch(
  [appliedStructuredWhereInput, appliedStructuredOrderByInput],
  () => {
    conditionInputRevision.value += 1;
  },
  { flush: "sync" },
);

function setDisplayedOrderByInput(value: string) {
  const rules = parseDataGridOrderByInput(value, filterBuilderColumnOptions.value, resolvedDatabaseType.value);
  structuredSortRules.value = rules?.map((rule) => ({ ...rule, id: uuid() })) ?? [];
  orderByInput.value = rules?.length ? "" : value;
  sortBuilder.markApplied(rules?.length ? value : "");
  emit("update:orderByInput", orderByInput.value);
  emit("update:structuredOrderByInput", appliedStructuredOrderByInput.value);
}

watch(
  [orderByInput, appliedStructuredOrderByInput],
  () => {
    // Document browsers own their JSON sort and controlled column indicator.
    // Their fields need not have SQL table metadata or a SQL ORDER BY editor.
    if (!canShowWhereSearch.value) return;
    const orderBy = combineDataGridOrderByInputs(orderByInput.value, appliedStructuredOrderByInput.value) ?? "";
    const rules = parseDataGridOrderByInput(orderBy, filterBuilderColumnOptions.value, resolvedDatabaseType.value);
    if (rules?.length && !appliedStructuredOrderByInput.value) {
      setDisplayedOrderByInput(orderByInput.value);
      return;
    }
    const first = rules?.[0];
    if (first) setSort(first.columnName, props.result.columns.indexOf(first.columnName), first.direction, "database");
    else if (localSortMode.value === "database") clearSort();
  },
  { immediate: true },
);
const applyingOnlyStructuredSort = ref(false);
const sortSqlPreview = computed(() => {
  const draftStructuredOrderBy = buildDataGridStructuredOrderBy(structuredSortRules.value, queryColumnRef) ?? "";
  const orderBy = combineDataGridOrderByInputs(orderByInput.value, draftStructuredOrderBy);
  return orderBy ? `ORDER BY ${orderBy}` : "";
});

function copySortSqlPreview() {
  if (!sortSqlPreview.value) return;
  void copyText(sortSqlPreview.value);
  toast(t("grid.sortSqlCopied"));
}

function setSortBuilderOpen(value: boolean) {
  sortBuilder.setOpen(value);
}

async function applyStructuredSortRules() {
  const nextOrderBy = buildDataGridStructuredOrderBy(structuredSortRules.value, queryColumnRef);
  if (nextOrderBy === undefined) {
    toast(t("grid.sortBuilderCompleteRuleFirst"));
    return;
  }
  const applied = await applyOrderBySearch(undefined, nextOrderBy);
  if (!applied) return;
  if (filterEditorView.value === "quick") sortBuilder.setOpen(false);
}

async function applyOnlyStructuredSortRule(ruleId: string) {
  if (!canUseWhereSearch.value || applyingOnlyStructuredSort.value || isApplyingWhere.value) return;
  const rule = structuredSortRules.value.find((item) => item.id === ruleId);
  if (!rule?.columnName) {
    toast(t("grid.sortBuilderCompleteRuleFirst"));
    return;
  }
  const nextOrderBy = buildDataGridStructuredOrderBy([{ ...rule, disabled: false }], queryColumnRef);
  if (!nextOrderBy) {
    toast(t("grid.sortBuilderCompleteRuleFirst"));
    return;
  }
  applyingOnlyStructuredSort.value = true;
  const scopeKey = sortBuilderScopeKey.value;
  const cacheKey = structuredFilterCacheKey.value;
  try {
    sortBuilder.enableOnlyRule(ruleId);
    const applied = await applyOrderBySearch(undefined, nextOrderBy);
    if (applied && filterEditorView.value === "quick" && scopeKey === sortBuilderScopeKey.value && cacheKey === structuredFilterCacheKey.value) sortBuilder.setOpen(false);
  } finally {
    applyingOnlyStructuredSort.value = false;
  }
}

async function clearStructuredSortRules() {
  if (isApplyingWhere.value) return;
  sortBuilder.clear();
  orderByInput.value = "";
  await applyOrderBySearch(undefined, "");
}

watch(filterEditorView, () => sortBuilder.setOpen(false));
watch(
  dataGridOrderByVisible,
  async (visible, previousVisible) => {
    if (!visible) {
      // On initial mount, wait for the prop-backed sort state watcher below to
      // hydrate the owning tab's sort before clearing any persisted ORDER BY.
      if (previousVisible === undefined) {
        await nextTick();
        if (dataGridOrderByVisible.value) return;
      }

      sortBuilder.setOpen(false);
      const hadManualOrder = !!orderByInput.value.trim();
      const hadStructuredOrder = !!appliedStructuredOrderByInput.value.trim();
      const activeSortColumn = sortCol.value;
      const activeSortColumnIndex = sortColIndex.value ?? 0;
      const activeSortMode = localSortMode.value;
      const hadColumnSort = !!activeSortColumn;
      const hadPropDrivenDatabaseColumnSort = !!props.sortColumn && !!props.sortDirection && (props.sortMode ?? "database") === "database";
      const hadDatabaseColumnSort = hadColumnSort && activeSortMode === "database" && hadPropDrivenDatabaseColumnSort;

      sortBuilder.clear();
      orderByInput.value = "";
      emit("update:orderByInput", "");
      emit("update:structuredOrderByInput", "");
      clearSort();

      if (hadColumnSort && activeSortColumn && (hadPropDrivenDatabaseColumnSort || activeSortMode === "local")) {
        // Keep the owning tab's sort state in sync too. For database sorts this
        // event also reloads without ORDER BY; for local sorts it restores the
        // original row order and clears the persisted column indicator.
        emit("sort", activeSortColumn, activeSortColumnIndex, null, currentWhereInput(), activeSortMode, hadDatabaseColumnSort ? "" : undefined);
      }

      // Clearing a database column sort above already requests the replacement
      // query with an explicit empty ORDER BY, so avoid issuing it a second time.
      if ((hadManualOrder || hadStructuredOrder) && !hadDatabaseColumnSort) {
        if (props.onExecuteSql) {
          await applyOrderBySearch(undefined, "");
        } else {
          emit("reload", props.sql, searchText.value, currentWhereInput(), undefined, pageSize.value, (currentPage.value - 1) * pageSize.value);
        }
      }
    }
  },
  { immediate: true },
);

const rowStatusFilter = ref<RowStatusFilter>("all");

const gridRef = ref<HTMLDivElement>();
const dataGridTopbarRef = ref<HTMLDivElement>();
const headerRef = ref<HTMLDivElement>();
const gridScrollbarGutter = ref(0);
const gridHorizontalScrollbarTrackRef = ref<HTMLDivElement>();
const gridHorizontalScrollbarThumbRef = ref<HTMLDivElement>();
const gridVerticalScrollbarTrackRef = ref<HTMLDivElement>();
const gridVerticalScrollbarThumbRef = ref<HTMLDivElement>();
const hasGridHorizontalOverflow = ref(false);
const hasGridVerticalOverflow = ref(false);
const gridHorizontalScrollbarDragging = ref(false);
const statusSqlTooltipOpen = ref(false);
let gridHorizontalScrollbarThumbLeftPercent = 0;
let gridHorizontalScrollbarThumbWidthPercent = 100;
let gridVerticalScrollbarThumbTopPercent = 0;
let gridVerticalScrollbarThumbHeightPercent = 100;
let gridScrollbarsRuntime: DataGridScrollbarsRuntime;
let dataGridTopbarResizeObserver: ResizeObserver | null = null;
let dataGridTopbarMutationObserver: MutationObserver | null = null;
let dataGridTopbarRecheckTimer: ReturnType<typeof setTimeout> | null = null;
const DATA_GRID_TOPBAR_RECHECK_DELAY_MS = 360;
const DATA_GRID_TOPBAR_EXPAND_HYSTERESIS_PX = 16;
let cellEditResizeObserver: ResizeObserver | null = null;
// vue-virtual-scroller's @resize only fires in pageMode (it observes window),
// so in container-scroll mode (transpose uses RecycleScroller without pageMode)
// container size changes from window resize / sidebar drag never reach
// updateTransposeViewport. Observe the scroller element directly instead.
let transposeViewportResizeObserver: ResizeObserver | null = null;
let resetCellEditTextareaScrollOnResize = false;
let gridHorizontalScrollbarDragState: {
  scroller: HTMLElement;
  trackRect: DOMRect;
  thumbOffsetPx: number;
  maxScrollLeft: number;
} | null = null;
let gridVerticalScrollbarDragState: {
  scroller: HTMLElement;
  trackRect: DOMRect;
  thumbOffsetPx: number;
  maxScrollTop: number;
} | null = null;
const GRID_HORIZONTAL_SCROLLBAR_DRAGGING_CLASS = "data-grid-horizontal-scrollbar--dragging";
const GRID_VERTICAL_SCROLLBAR_DRAGGING_CLASS = "data-grid-vertical-scrollbar--dragging";
const highlightedColumnIndex = ref<number | null>(null);
let highlightedColumnTimer = 0;

const goToColumnOpen = ref(false);
const goToColumnSearch = ref("");
const goToColumnMatchMode = ref<DataGridColumnLookupMatchMode>("fuzzy");
const goToColumnSearchInput = ref<HTMLInputElement>();
const goToColumnListRef = ref<HTMLElement>();
const goToColumnSelectedIndex = ref(0);
const goToColumnTooltip = computed(() => formatShortcutTooltip(t("grid.goToColumn"), settingsStore.editorSettings.shortcuts.goToColumn));
const goToColumnPanelPinned = computed(() => settingsStore.editorSettings.goToColumnPanelPinned);
const GO_TO_COLUMN_PANEL_WIDTH = 280;
const columnOrderKeys = computed(() => uniqueDataGridColumnOrderKeys(props.result.columns, props.sourceColumns));
const columnLayoutScope = computed(() => ({
  connectionId: props.connectionId,
  database: props.database,
  schema: props.schema,
  context: props.context,
  tableSchema: props.tableMeta?.schema,
  tableName: props.tableMeta?.tableName,
  sql: props.sql,
  databaseType: resolvedDatabaseType.value,
  columns: props.result.columns,
  sourceColumns: props.sourceColumns,
}));
const resolvedColumnLayoutScopeKey = computed(() => props.columnLayoutScopeKey ?? dataGridColumnLayoutScopeKey(columnLayoutScope.value));
const legacyColumnLayoutScopeKey = computed(() => (props.columnLayoutScopeKey ? undefined : dataGridColumnLayoutScopeKey(columnLayoutScope.value, true)));
const tableColumnOrderScopeKey = computed(() => {
  if (props.context !== "table-data" || !props.connectionId || !props.database || !props.tableMeta?.tableName) return "";
  return tableDataGridColumnOrderScopeKey({
    connectionId: props.connectionId,
    database: props.database,
    schema: props.tableMeta.schema,
    tableName: props.tableMeta.tableName,
  });
});
const displayableColumnIndexes = computed(() =>
  props.result.columns
    .map((column, index) => ({ column, index }))
    .filter(({ column, index }) => !props.result.hidden_column_indexes?.includes(index) && !isHiddenGridColumn(props.databaseType, column, props.tableMeta?.primaryKeys ?? [], props.tableMeta?.tableType))
    .map(({ index }) => index),
);
const allNullColumnIndexesForResult = computed(() => allNullColumnIndexes(props.result.rows, displayableColumnIndexes.value));
const allEmptyColumnIndexesForResult = computed(() => allNullColumnIndexes(props.result.rows, displayableColumnIndexes.value, true));
const allEmptyColumnCount = computed(() => allEmptyColumnIndexesForResult.value.length);
const {
  hiddenColumnIndexes,
  nullColumnsHidden,
  orderedDisplayableColumnIndexes,
  visibleColumnIndexes,
  displayableColumnCount,
  hiddenColumnCount,
  allNullColumnCount,
  hasCustomColumnOrder,
  canToggleAllNullColumns,
  orderedColumnLayoutOptions,
  filteredColumnLayoutOptions,
  isColumnVisible,
  toggleColumnVisibility,
  hideColumns: hideColumnsInLayout,
  showColumns: showColumnsInLayout,
  showAllColumns: showAllColumnsInLayout,
  showOnlyColumns: showOnlyColumnsInLayout,
  invertColumnVisibility: invertColumnVisibilityInLayout,
  showColumn,
  persistColumnOrder,
  previewColumnOrder,
  hasTemporaryColumnOrder,
  resetColumnOrder: resetColumnOrderInLayout,
  toggleAllNullColumns,
  resetColumnVisibility,
  onTableDataGridColumnOrderChanged,
  frozenColumnCount,
  freezeToColumn,
  freezeSelectedColumnsIncrementally,
  unfreezeSelectedColumns,
  unfreezeAllColumns: unfreezeAllColumnsInLayout,
} = useDataGridColumnLayoutState({
  columns: computed(() => props.result.columns),
  sourceColumns: computed(() => props.sourceColumns),
  columnComments: () => props.resultColumnComments,
  commentByColumn: columnCommentMap,
  displayableColumnIndexes,
  allNullColumnIndexes: allNullColumnIndexesForResult,
  allEmptyColumnIndexes: allEmptyColumnIndexesForResult,
  hideEmptyColumns,
  columnOrderKeys,
  layoutScopeKey: resolvedColumnLayoutScopeKey,
  legacyLayoutScopeKey: legacyColumnLayoutScopeKey,
  tableScopeKey: tableColumnOrderScopeKey,
  // Existing tab snapshots may still carry this field; new changes persist in the internal layout store.
  initialHiddenColumnKeys: computed(() => props.result.local_hidden_column_keys),
  hideNullColumns,
  freezeFirstColumn: () => settingsStore.editorSettings.dataGridFreezeFirstColumn,
  onHideNullColumnsChange: (value) => settingsStore.updateEditorSettings({ dataGridHideNullColumns: value }),
  onRefreshMetrics: scheduleColumnLayoutRefresh,
});
const quickBuilderColumns = computed(() => {
  if (!hasCustomColumnOrder.value) return undefined;
  const columns = filterBuilderColumnOptions.value;
  const available = new Set(columns);
  const ordered = new Set(orderedDisplayableColumnIndexes.value.map((index) => props.result.columns[index]).filter((name) => available.has(name)));
  // A field can be filterable even when it is absent from the current result.
  for (const name of columns) ordered.add(name);
  return [...ordered];
});
// The WHERE field dropdown follows the grid's custom column order instead of the
// stored result order, so it matches what the user sees after reordering columns
// (#14836). Falls back to the table/result columns when nothing is displayable yet.
const whereFilterColumns = computed<string[]>(() => {
  const ordered = columnNamesInIndexOrder(props.result.columns, orderedDisplayableColumnIndexes.value);
  return ordered.length ? ordered : (props.tableMeta?.columns.map((column) => column.name) ?? props.result.columns);
});

// The go-to-column list mirrors the column filter panel, so both follow the
// user's local column order instead of the database order.
const goToColumnItems = computed(() =>
  buildDataGridColumnLookupItems({
    columns: props.result.columns,
    sourceColumns: props.sourceColumns,
    columnComments: props.resultColumnComments,
    displayableIndexes: orderedDisplayableColumnIndexes.value,
    commentByColumn: columnCommentMap.value,
  }),
);
const filteredGoToColumns = computed(() => {
  return filterDataGridColumnLookupItems(goToColumnItems.value, goToColumnSearch.value, goToColumnMatchMode.value);
});
const visibleColumns = computed(() => visibleColumnIndexes.value.map((index) => props.result.columns[index]));
// Header labels only: SQL generation, sorting, transfer and export keep the raw
// result columns so duplicate-label handling (#12214) and INSERT targets stay
// correct. Duplicate labels are disambiguated for display only (#12452).
const displayColumnNames = computed(() => dedupeResultColumnNames(props.result.columns));
const duplicateColumnMappings = computed(() => {
  if (props.context !== "results") return "";
  const mappings: string[] = [];
  displayColumnNames.value.forEach((display, index) => {
    const original = props.result.columns[index];
    if (display !== original) mappings.push(`${original} → ${display}`);
  });
  return mappings.join(" · ");
});
const { duplicateWarningDismissed, hideDuplicateWarningToday } = useDuplicateColumnNotice(() => props.result);
const visibleColumnIndexIndicators = computed(() =>
  visibleColumns.value.map((column) => {
    if (!showIndexIndicatorsInHeader.value) return false;
    const kind = columnIndexMap.value.get(columnIndexNameKey(column));
    return !!kind && kind !== "none";
  }),
);
const visibleSourceColumns = computed(() => {
  if (!props.sourceColumns || props.sourceColumns.length !== props.result.columns.length) return undefined;
  return visibleColumnIndexes.value.map((index) => props.sourceColumns?.[index]);
});
const tableColumnTypesByName = computed(() => {
  const map = new Map<string, string>();
  for (const column of props.tableMeta?.columns ?? []) {
    map.set(column.name.toLocaleLowerCase(), column.data_type);
  }
  return map;
});
const allColumnTypes = computed(() =>
  props.result.columns.map((_, index) =>
    resolveResultColumnType({
      resultColumnType: props.result.column_types?.[index],
      resultColumnName: props.result.columns[index]?.toLocaleLowerCase(),
      sourceColumnName: props.sourceColumns?.[index]?.toLocaleLowerCase(),
      tableColumnTypesByName: tableColumnTypesByName.value,
    }),
  ),
);
// Only binary columns and UUIDs can produce a special binary display.
// Resolve the type once per column, outside the full-page search loop.
const binaryDisplayColumns = computed(() => allColumnTypes.value.map((type) => isBinaryCellColumnType(type) || isUuidColumnType(type)));
const visibleColumnTypes = computed(() => visibleColumnIndexes.value.map((index) => allColumnTypes.value[index]));
const allColumnTypeVisualKinds = computed(() => allColumnTypes.value.map((type) => resolveDataGridTypeVisualKind(type, resolvedDatabaseType.value)));
const visibleColumnTypeVisualKinds = computed(() => visibleColumnIndexes.value.map((index) => allColumnTypeVisualKinds.value[index] ?? "unknown"));
const allColumnComments = computed(() => props.result.columns.map((column, index) => resolvedColumnComment(column, index)));
const visibleColumnComments = computed(() => visibleColumnIndexes.value.map((index) => allColumnComments.value[index]));
const visibleColumnCount = computed(() => visibleColumnIndexes.value.length);

const numericColumnRightAlign = computed(() => (settingsStore.editorSettings.numericColumnRightAlign ?? true) && !showTranspose.value);
const columnAligns = computed<("left" | "right")[]>(() => {
  if (!numericColumnRightAlign.value) return [];
  return visibleColumnTypes.value.map((type) => (isNumericColumnType(type) ? "right" : "left"));
});

function cellEditTextAlign(): "left" | "right" {
  const actualCol = editingCell.value?.col;
  if (actualCol === undefined) return "left";
  return columnAligns.value[visibleColumnIndexes.value.indexOf(actualCol)] ?? "left";
}

function gridCellTextColorClass(item: RowItem, actualColIdx: number, visibleColIdx: number): string {
  const value = item.data[actualColIdx];
  const isGridNull = value === null || (usesMongoDocumentGridValues.value && value === MONGO_DOCUMENT_GRID_NULL);
  if (isGridNull) return "text-muted-foreground italic";
  if (!colorizeDataGridCellTypes.value) return "text-foreground";
  const checkbox = booleanCellsUseCheckbox.value && isBooleanGridCell(item, actualColIdx) && value !== null;
  return dataGridCellTextClass({
    colorizeTypes: colorizeDataGridCellTypes.value,
    typeKind: allColumnTypeVisualKinds.value[actualColIdx] ?? "unknown",
    isNull: isGridNull,
    isDraft: item.isDraft && value === null,
    isEditing: editingCell.value?.rowId === item.id && editingCell.value.col === actualColIdx,
    isControl: checkbox,
    isSelected: rowCellsUseSelectionVisual(item.id) || cellIsSelected(item.displayIndex, visibleColIdx),
    isCurrentSearchMatch: cellIsCurrentMatch(item.displayIndex, actualColIdx),
    isSearchMatch: cellIsSearchMatch(item.displayIndex, actualColIdx),
    isDirty: item.isDirtyCol[actualColIdx],
    isDeleted: item.isDeleted,
  });
}

function transposeCellTextColorClass(recordIndex: number, actualColIdx: number): string {
  const item = displayItemAt(recordIndex);
  if (!item) return "text-foreground";
  const value = item.data[actualColIdx];
  const isGridNull = value === null || (usesMongoDocumentGridValues.value && value === MONGO_DOCUMENT_GRID_NULL);
  if (isGridNull) return "text-muted-foreground italic";
  if (!colorizeDataGridCellTypes.value) return "text-foreground";
  return dataGridCellTextClass({
    colorizeTypes: colorizeDataGridCellTypes.value,
    typeKind: allColumnTypeVisualKinds.value[actualColIdx] ?? "unknown",
    isNull: isGridNull,
    isDraft: item.isDraft && value === null,
    isEditing: editingCell.value?.rowId === item.id && editingCell.value.col === actualColIdx,
    isControl: booleanCellsUseCheckbox.value && isBooleanGridCell(item, actualColIdx) && value !== null,
    isSelected: transposeRecordUsesSelectionVisual(recordIndex) || transposeCellIsSelected(recordIndex, actualColIdx),
    isCurrentSearchMatch: cellIsCurrentMatch(recordIndex, actualColIdx),
    isSearchMatch: cellIsSearchMatch(recordIndex, actualColIdx),
    isDirty: item.isDirtyCol[actualColIdx],
    isDeleted: item.isDeleted,
  });
}

/** Preview actions from the result preview registry for the current result. */
const previewActions = computed(() => {
  if (!props.result) return [];
  return getApplicablePreviewActions(props.result);
});
const firstVisibleColumnIndex = computed(() => visibleColumnIndexes.value[0] ?? 0);
function actualColumnIndex(visibleColumnIndex: number): number {
  return visibleColumnIndexes.value[visibleColumnIndex] ?? visibleColumnIndex;
}
function scrollToColumn(columnIndex: number) {
  scrollToColumnIndex(columnIndex);
  gridRef.value?.focus();
}

function focusGoToColumnSearch() {
  goToColumnSearchInput.value?.focus();
}

function scrollGoToColumnSelectionIntoView() {
  void nextTick(() => {
    goToColumnListRef.value?.querySelectorAll<HTMLButtonElement>("button")[goToColumnSelectedIndex.value]?.scrollIntoView({ block: "nearest" });
  });
}

function openGoToColumn(): boolean {
  if (!displayableColumnIndexes.value.length) return false;

  const alreadyOpen = goToColumnOpen.value;
  if (!alreadyOpen) {
    goToColumnSearch.value = "";
    goToColumnSelectedIndex.value = 0;
  }
  goToColumnOpen.value = true;
  if (alreadyOpen) void nextTick(focusGoToColumnSearch);
  return true;
}

function toggleGoToColumn(): boolean {
  if (goToColumnOpen.value) {
    goToColumnOpen.value = false;
    return false;
  }
  return openGoToColumn();
}

function toggleGoToColumnPanelPinned() {
  settingsStore.updateEditorSettings({ goToColumnPanelPinned: !goToColumnPanelPinned.value });
}

watch(
  [() => settingsStore.editorSettings.goToColumnPanelPinned, () => props.result.columns, () => props.context],
  ([pinned, columns]) => {
    if (pinned && columns.length > 0 && displayableColumnIndexes.value.length > 0) goToColumnOpen.value = true;
  },
  { immediate: true },
);

function moveGoToColumnSelection(delta: number) {
  const count = filteredGoToColumns.value.length;
  if (!count) return;
  goToColumnSelectedIndex.value = (goToColumnSelectedIndex.value + delta + count) % count;
  scrollGoToColumnSelectionIntoView();
}

let goToColumnComposition: "composing" | "saw-enter" | undefined;
let goToColumnCommit: { timeStamp: number; acceptEqualTimeStamp: boolean } | undefined;

function finishGoToColumnComposition(event?: CompositionEvent) {
  goToColumnCommit = undefined;
  if (goToColumnComposition === "composing" && event && event.data !== "") {
    // WebKit can deliver an earlier physical keydown after compositionend.
    const commit = { timeStamp: event.timeStamp, acceptEqualTimeStamp: true };
    goToColumnCommit = commit;
    // Rounded timestamps can tie. Expire only the tie so a later press at the same precision can select a column.
    window.setTimeout(() => {
      commit.acceptEqualTimeStamp = false;
    }, 0);
  }
  goToColumnComposition = undefined;
}

function onGoToColumnInputKeydown(event: KeyboardEvent) {
  const commit = goToColumnCommit;
  goToColumnCommit = undefined;
  const plainEnter = event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  const trailingImeEnter = plainEnter && commit && (event.timeStamp < commit.timeStamp || (event.timeStamp === commit.timeStamp && commit.acceptEqualTimeStamp));
  if (!trailingImeEnter && !isAiPromptImeCompositionEvent(event, goToColumnComposition !== undefined)) {
    handleTextInputCaseShortcut(event, settingsStore.editorSettings.shortcuts);
    return;
  }
  if (goToColumnComposition && (event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter")) goToColumnComposition = "saw-enter";
  event.stopPropagation();
}

function onGoToColumnKeydown(event: KeyboardEvent) {
  if (handleGridFindShortcut(event)) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    event.stopPropagation();
    moveGoToColumnSelection(1);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    moveGoToColumnSelection(-1);
  } else if (matchesShortcut(event, "Enter")) {
    const selected = filteredGoToColumns.value[goToColumnSelectedIndex.value];
    if (!selected) return;
    event.preventDefault();
    event.stopPropagation();
    scrollToColumn(selected.index);
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    goToColumnOpen.value = false;
    goToColumnSearch.value = "";
  }
}

watch(goToColumnOpen, (open) => {
  if (!open) {
    finishGoToColumnComposition();
    goToColumnSearch.value = "";
    return;
  }
  goToColumnSelectedIndex.value = 0;
  void nextTick(() => {
    focusGoToColumnSearch();
    scrollGoToColumnSelectionIntoView();
  });
});

watch(goToColumnSearch, () => {
  goToColumnSelectedIndex.value = 0;
  scrollGoToColumnSelectionIntoView();
});

watch(goToColumnMatchMode, () => {
  goToColumnSelectedIndex.value = 0;
  scrollGoToColumnSelectionIntoView();
});

watch(filteredGoToColumns, (columns) => {
  if (goToColumnSelectedIndex.value >= columns.length) goToColumnSelectedIndex.value = Math.max(columns.length - 1, 0);
});

function matchesTableInfoColumn(resultColumn: string, sourceColumn: string | undefined, columnName: string): boolean {
  const target = columnName.toLocaleLowerCase();
  return resultColumn.toLocaleLowerCase() === target || sourceColumn?.toLocaleLowerCase() === target;
}
function scrollToTableInfoColumn(columnName: string) {
  const columnIndex = props.result.columns.findIndex((column, index) => matchesTableInfoColumn(column, props.sourceColumns?.[index], columnName));
  scrollToColumnIndex(columnIndex);
}

function onTableInfoColumnClick(columnName: string) {
  if (!shouldNavigateFromTableInfoColumnClick(window.getSelection())) return;
  scrollToTableInfoColumn(columnName);
}
function scrollToColumnIndex(columnIndex: number): boolean {
  if (columnIndex < 0 || !displayableColumnIndexes.value.includes(columnIndex)) return false;

  if (hiddenColumnIndexes.value.has(columnIndex)) {
    showColumn(columnIndex);
  }

  highlightedColumnIndex.value = columnIndex;
  clearTimeout(highlightedColumnTimer);
  highlightedColumnTimer = window.setTimeout(() => {
    highlightedColumnIndex.value = null;
  }, 1400);

  nextTick(() => {
    const visibleColIdx = visibleColumnIndexes.value.indexOf(columnIndex);
    if (visibleColIdx < 0) return;
    if (isTransposeMode.value) {
      scrollTransposeFieldIntoView(visibleColIdx);
      return;
    }
    const scroller = gridRef.value?.querySelector<HTMLElement>(".data-grid-scroller");
    if (!scroller) return;

    const targetLeft = Math.max(0, columnContentOffsetLeft(visibleColIdx) - scroller.clientWidth / 2 + (renderedColumnWidths.value[visibleColIdx] ?? 0) / 2);
    scroller.scrollLeft = targetLeft;
    updateGridHorizontalViewport(scroller);
    if (headerRef.value) {
      headerRef.value.scrollLeft = scroller.scrollLeft;
    }
  });
  return true;
}

let lastHandledRevealColumnRequestId: number | null = null;

function handleRevealColumnRequest(request?: { id: number; columnName: string }) {
  if (!request?.columnName || request.id === lastHandledRevealColumnRequestId) return;
  if (!props.result.columns || props.result.columns.length === 0) return;
  const columnIndex = props.mongoCollectionGrid ? props.result.columns.indexOf(request.columnName) : props.result.columns.findIndex((column, index) => matchesTableInfoColumn(column, props.sourceColumns?.[index], request.columnName));
  if (!scrollToColumnIndex(columnIndex)) return;
  lastHandledRevealColumnRequestId = request.id;
  emit("column-reveal-handled", request.id);
}

watch(
  () => props.revealColumnRequest,
  (request) => {
    handleRevealColumnRequest(request);
  },
  { immediate: true, deep: true },
);

watch(
  () => props.result.columns,
  () => {
    if (props.revealColumnRequest && props.revealColumnRequest.id !== lastHandledRevealColumnRequestId) {
      void nextTick(() => {
        handleRevealColumnRequest(props.revealColumnRequest);
      });
    }
  },
);

onMounted(() => {
  if (props.revealColumnRequest && props.revealColumnRequest.id !== lastHandledRevealColumnRequestId) {
    void nextTick(() => {
      handleRevealColumnRequest(props.revealColumnRequest);
    });
  }
});

onActivated(() => {
  if (props.revealColumnRequest && props.revealColumnRequest.id !== lastHandledRevealColumnRequestId) {
    void nextTick(() => {
      handleRevealColumnRequest(props.revealColumnRequest);
    });
  }
});

// --- Column resize composable ---
const columnWidthDensity = computed(() => settingsStore.editorSettings.columnWidthDensity);
const columnWidthMode = computed(() => settingsStore.editorSettings.dataGridColumnWidthMode ?? "content");
const tableFontFamily = computed(() => settingsStore.editorSettings.tableFontFamily);
const columnWidthCacheKey = computed(() => props.columnWidthCacheKey?.trim() || props.cacheKey?.trim() || undefined);
const columnStructureSignature = computed(() => createDataGridColumnStructureSignature(props.result.columns, props.result.column_types));
// The configured header font is re-measured once ready (grown-only, never clearing user
// adjustments), without reacting to unrelated fonts loaded elsewhere in the application.
const columnHeaderMeasurementKey = computed(() => [tableFontSize.value, tableFontFamily.value, showColumnTypesInHeader.value, showColumnCommentsInHeader.value]);
const headerMetadataFontSize = computed(() => Math.max(11, tableFontSize.value - 2));
let columnHeaderMeasureContext: CanvasRenderingContext2D | null | undefined;
let triggerGrowColumnWidths: (() => void) | undefined;

// Invalidate cached canvas font metrics after the configured fonts finish loading.
const dataGridFontReadyTick = ref(0);
if (typeof document !== "undefined" && document.fonts) {
  let fontLoadRequestId = 0;
  watch(
    [tableFontSize, tableFontFamily],
    async ([fontSize, fontFamily]) => {
      const requestId = ++fontLoadRequestId;
      try {
        await Promise.all([document.fonts.load(`400 ${fontSize}px ${fontFamily}`), document.fonts.load(`600 ${fontSize}px ${fontFamily}`), document.fonts.load(`italic 400 ${fontSize}px ${fontFamily}`)]);
      } catch {
        return;
      }
      if (requestId === fontLoadRequestId) {
        clearFitCanvasTextCache();
        dataGridFontReadyTick.value++;
        triggerGrowColumnWidths?.();
      }
    },
    { immediate: true },
  );
  onUnmounted(() => fontLoadRequestId++);
}

function measureColumnHeaderText(text: string): number | undefined {
  if (typeof document === "undefined") return undefined;
  if (columnHeaderMeasureContext === undefined) columnHeaderMeasureContext = document.createElement("canvas").getContext("2d");
  if (!columnHeaderMeasureContext) return undefined;
  // Match the rendered semibold header font instead of estimating proportional glyphs by character count.
  columnHeaderMeasureContext.font = `600 ${tableFontSize.value}px ${tableFontFamily.value}`;
  return Math.ceil(columnHeaderMeasureContext.measureText(text).width);
}

function measureColumnHeaderMetadata(column: string, actualColIdx: number | undefined): number | undefined {
  if (!columnHeaderMeasureContext || actualColIdx === undefined) return undefined;
  const type = headerColumnType(column, actualColIdx);
  const comment = headerColumnComment(column, actualColIdx);
  if (!type && !comment) return undefined;
  columnHeaderMeasureContext.font = `400 ${headerMetadataFontSize.value}px ${tableFontFamily.value}`;
  const context = columnHeaderMeasureContext;
  // An unusually long comment stays available in the tooltip without making
  // a short data column occupy most of the result pane.
  const typeWidth = type ? context.measureText(type).width : 0;
  const commentWidth = comment ? Math.min(200, context.measureText(comment.slice(0, 200)).width) : 0;
  return Math.ceil(Math.max(typeWidth, commentWidth));
}

let columnFormatterForWidth: ((columnIndex: number) => ColumnFormatterConfig | undefined) | undefined;
const groupedNumberDisplay: ColumnFormatterConfig = { kind: "number", useGrouping: true };

function displayColumnFormatter(columnIndex: number, configured: ColumnFormatterConfig | undefined): ColumnFormatterConfig | undefined {
  if (configured || !settingsStore.editorSettings.globalNumberGrouping) return configured;
  const kind = allColumnTypeVisualKinds.value[columnIndex];
  return kind === "integer" || kind === "numeric" ? groupedNumberDisplay : undefined;
}
const gridViewportWidth = ref(0);

function columnWidthDisplayValue(value: CellValue, columnIndex: number): CellValue {
  const formatter = columnFormatterForWidth?.(columnIndex);
  const display = formatter ? applyColumnFormatter(value, formatter) : value;
  return showWhitespaceEnabled.value && typeof display === "string" ? gridCellDisplayValue(display, flatteningMultiLineEnabled.value, true) : display;
}

const { initColumnWidths, growColumnWidthsToFitSamples, onResizeStart, autoFitColumn, autoFitAllColumns, setColumnWidths, resetColumnWidths, hasUserSizedColumns, renderedColumnWidths, totalWidth, columnVars, getIsResizing } = useDataGridColumnResize({
  columns: visibleColumns,
  sourceRows: computed(() => props.result.rows),
  columnIndexes: visibleColumnIndexes,
  density: columnWidthDensity,
  widthMode: columnWidthMode,
  compactColumnHeaderActions,
  columnIndexIndicators: visibleColumnIndexIndicators,
  cacheKey: columnWidthCacheKey,
  resultKey: computed(() => props.columnWidthResultKey),
  columnStructureSignature,
  measureHeaderText: measureColumnHeaderText,
  measureHeaderMetadata: measureColumnHeaderMetadata,
  headerMeasurementKey: columnHeaderMeasurementKey,
  valueWidthScale: computed(() => tableFontSize.value / TABLE_FONT_SIZE_DEFAULT),
  rowNumberWidth,
  viewportWidth: gridViewportWidth,
  displayValue: columnWidthDisplayValue,
});
triggerGrowColumnWidths = growColumnWidthsToFitSamples;
const resultGridBackground = computed(() => (props.context === "results" ? settingsStore.editorSettings.dataGridResultBackground : ""));
const gridStyle = computed(() => ({
  "--data-grid-connection-header-bg": connectionColors.value?.header,
  "--data-grid-connection-header-hover-bg": connectionColors.value?.headerHover,
  "--data-grid-row-number-default-bg": connectionColors.value?.rowNumber,
  ...(resultGridBackground.value ? { "--data-grid-background": resultGridBackground.value } : {}),
  ...columnVars.value,
  "--header-total-w": dataGridHeaderContentWidth("var(--total-w)", gridScrollbarGutter.value),
  "--grid-scrollbar-gutter": `${gridScrollbarGutter.value}px`,
  [EDITOR_FONT_FAMILY_CSS_VAR]: settingsStore.editorSettings.fontFamily,
  "--dbx-data-grid-font-family": tableFontFamily.value,
  "--dbx-table-font-size": `${tableFontSize.value}px`,
  "--dbx-grid-header-metadata-font-size": `${headerMetadataFontSize.value}px`,
  "--dbx-table-row-height": `${gridRowHeight.value}px`,
  ...(settingsStore.editorSettings.dataGridCrosshairRowBg?.trim() ? { "--data-grid-cell-crosshair-row-bg": settingsStore.editorSettings.dataGridCrosshairRowBg.trim() } : {}),
  ...(settingsStore.editorSettings.dataGridCrosshairColBg?.trim() ? { "--data-grid-cell-crosshair-col-bg": settingsStore.editorSettings.dataGridCrosshairColBg.trim() } : {}),
}));
const gridHorizontalScrollLeft = ref(0);
let gridScrollLeftBeforeTranspose = 0;
let gridScrollTopBeforeKeyboardTranspose: number | null = null;
let restoreGridScrollTopAfterTranspose = false;

function applyColumnOrderChange(change: () => void) {
  const previousVisibleColumnIndexes = [...visibleColumnIndexes.value];
  change();
  const nextVisibleColumnIndexes = [...visibleColumnIndexes.value];
  if (previousVisibleColumnIndexes.length === nextVisibleColumnIndexes.length && previousVisibleColumnIndexes.every((index, position) => index === nextVisibleColumnIndexes[position])) return;
  selection.reconcileSelectionAfterColumnReorder(previousVisibleColumnIndexes, nextVisibleColumnIndexes);
}

function onSynchronizedTableDataGridColumnOrderChanged(event: Event) {
  applyColumnOrderChange(() => onTableDataGridColumnOrderChanged(event));
}

const pendingColumnOrder = shallowRef<{ scope: string; keys: string[]; current: number[]; next: number[] } | null>(null);
const confirmColumnOrderOpen = computed({
  get: () => pendingColumnOrder.value !== null,
  set: (open: boolean) => {
    if (!open) pendingColumnOrder.value = null;
  },
});

function requestColumnOrderPersistence(indexes: number[]) {
  const current = orderedDisplayableColumnIndexes.value;
  if (current.every((index, position) => index === indexes[position])) return;
  if (props.context !== "table-data") {
    applyColumnOrderChange(() => persistColumnOrder(indexes));
    return;
  }
  pendingColumnOrder.value = { scope: tableColumnOrderScopeKey.value, keys: [...columnOrderKeys.value], current: [...current], next: indexes };
}

function applyColumnHeaderOrder(indexes: number[]) {
  if (props.context === "table-data" && !settingsStore.editorSettings.dataGridConfirmColumnHeaderReorder) {
    applyColumnOrderChange(() => previewColumnOrder(indexes));
    return;
  }
  requestColumnOrderPersistence(indexes);
}

const confirmColumnHeaderReorder = computed(() => (props.context === "table-data" ? settingsStore.editorSettings.dataGridConfirmColumnHeaderReorder : undefined));

function setConfirmColumnHeaderReorder(value: boolean) {
  settingsStore.updateEditorSettings({ dataGridConfirmColumnHeaderReorder: value });
}

function savePreviewColumnOrder() {
  if (hasTemporaryColumnOrder.value) applyColumnOrderChange(() => persistColumnOrder(orderedDisplayableColumnIndexes.value));
}

function moveDisplayableColumn(fromDisplayableIndex: number, toDisplayableIndex: number) {
  const next = moveDisplayableColumnIndex({
    orderedIndexes: orderedDisplayableColumnIndexes.value,
    fromDisplayableIndex,
    toDisplayableIndex,
  });
  requestColumnOrderPersistence(next);
}

function confirmColumnOrder() {
  const pending = pendingColumnOrder.value;
  pendingColumnOrder.value = null;
  if (!pending || props.context !== "table-data" || pending.scope !== tableColumnOrderScopeKey.value) return;
  const keys = columnOrderKeys.value;
  const order = orderedDisplayableColumnIndexes.value;
  if (keys.length !== pending.keys.length || !keys.every((key, index) => key === pending.keys[index])) return;
  if (order.length !== pending.current.length || !order.every((column, index) => column === pending.current[index])) return;
  applyColumnOrderChange(() => persistColumnOrder(pending.next));
}

function resetColumnOrder() {
  applyColumnOrderChange(resetColumnOrderInLayout);
}

function freezeSelectedColumns(selectedVisibleColumnIndexes: number[]) {
  applyColumnOrderChange(() => freezeSelectedColumnsIncrementally(selectedVisibleColumnIndexes));
}

function freezeCurrentOrSelectedColumns(selectedVisibleColumnIndexes: number[]) {
  applyColumnOrderChange(() => freezeSelectedColumnsIncrementally(selectedVisibleColumnIndexes));
}

function unfreezeCurrentOrSelectedColumns(selectedVisibleColumnIndexes: number[]) {
  applyColumnOrderChange(() => unfreezeSelectedColumns(selectedVisibleColumnIndexes));
}

function unfreezeAllColumns() {
  applyColumnOrderChange(unfreezeAllColumnsInLayout);
}

// 隐藏列后列宽/滚动范围都会缩短：让滚动条贴回新的最大偏移，避免右侧出现空白槽。
function clampGridHorizontalScroll() {
  const scroller = gridScrollerElement();
  if (!scroller) return;
  const previousLeft = scroller.scrollLeft;
  clampGridScrollerBounds(scroller); // 复用既有边界收敛，保持单一事实来源
  if (scroller.scrollLeft === previousLeft) return; // 未越界，无需同步
  updateGridHorizontalViewport(scroller);
  if (headerRef.value) headerRef.value.scrollLeft = scroller.scrollLeft;
}

// 批量隐藏（表头右键菜单）：一次布局提交 + 一次持久化，并把可见索引变化交给
// applyColumnOrderChange 处理，随后清空单元格选区、重测列宽并收敛横向滚动。
function hideColumns(columnIndexes: number[]) {
  if (columnIndexes.length === 0) return;
  applyColumnOrderChange(() => hideColumnsInLayout(columnIndexes));
  clearCellSelection();
  void nextTick(() => {
    scheduleColumnLayoutRefresh();
    clampGridHorizontalScroll();
  });
}

function hideContextColumn() {
  const columnIndex = contextHeaderColumnIndex.value;
  if (columnIndex === null || columnIndex < 0) return;
  hideColumns([columnIndex]);
}

function hideSelectedColumns() {
  const actualColumnIndexes = selectedVisibleColumnIndexes()
    .map((visibleColIdx) => visibleColumnIndexes.value[visibleColIdx])
    .filter((index): index is number => index !== undefined);
  hideColumns(actualColumnIndexes);
}

function showColumns(columnIndexes: number[]) {
  if (columnIndexes.length === 0) return;
  applyColumnOrderChange(() => showColumnsInLayout(columnIndexes));
  clearCellSelection();
  void nextTick(() => {
    scheduleColumnLayoutRefresh();
    clampGridHorizontalScroll();
  });
}

function showAllColumns() {
  applyColumnOrderChange(showAllColumnsInLayout);
  void nextTick(scheduleColumnLayoutRefresh);
}

function showOnlyColumns(columnIndexes: number[]) {
  if (columnIndexes.length === 0) return;
  applyColumnOrderChange(() => showOnlyColumnsInLayout(columnIndexes));
  clearCellSelection();
  void nextTick(() => {
    scheduleColumnLayoutRefresh();
    clampGridHorizontalScroll();
  });
}

// 反选会改变可见列集合，必须与批量隐藏走同一套选择重映射 + 刷新收敛管线。
function invertColumnVisibility(columnIndexes?: number[]) {
  if (columnIndexes !== undefined && columnIndexes.length === 0) return;
  applyColumnOrderChange(() => invertColumnVisibilityInLayout(columnIndexes));
  clearCellSelection();
  void nextTick(() => {
    scheduleColumnLayoutRefresh();
    clampGridHorizontalScroll();
  });
}

function getComparisonRows(): ReadonlyArray<ReadonlyArray<unknown>> {
  // 比较行必须取全宽 data：identicalValueColumnIndexes 的候选索引是原始列索引，
  // 不能用经过可见列投影（visibleRowData 重排）后的行。
  const affected = affectedRowIds();
  if (affected.length > 1) {
    const affectedSet = new Set(affected);
    return displayRowRefs.value.filter((ref) => affectedSet.has(ref.id) && !("isDraft" in ref)).map((ref) => rowItemFromDisplayRef(ref).data);
  }
  const displayRows = displayItems.value.filter((item) => !item.isDraft).map((item) => item.data);
  return displayRows.length > 0 ? displayRows : props.result.rows;
}

function hideIdenticalColumns() {
  const identical = identicalValueColumnIndexes(getComparisonRows(), visibleColumnIndexes.value);
  if (identical.length === 0) return;
  hideColumns(identical);
}

// --- 表头拖拽进 SQL 编辑器：目标导向模式切换的控制器 ---
// 按选择顺序（Set 插入序）取列名；被拖列未选中时仅拖该列。
function columnReferenceDragNames(draggedVisibleColIdx: number): string[] | null {
  const selected = [...selection.selectedColumnIndexes.value];
  const ordered = selected.includes(draggedVisibleColIdx) ? selected : [draggedVisibleColIdx];
  const names = ordered.map((index) => visibleColumns.value[index]).filter((name): name is string => !!name);
  return names.length > 0 ? names : null;
}

function buildColumnReferencePayload(draggedVisibleColIdx: number) {
  const columnNames = columnReferenceDragNames(draggedVisibleColIdx);
  if (!columnNames) return null;
  return createColumnReferencePayload({
    connectionId: props.connectionId,
    database: props.database,
    schema: props.schema,
    columnNames,
    databaseType: resolvedDatabaseType.value,
  });
}

let referenceDragFeedback: TableReferenceDragFeedback | null = null;

// 拖拽 chip 文案：≤3 个列名直接平铺，更多时走 i18n 摘要模板。
function columnReferenceDragLabel(names: string[]): string {
  if (names.length <= 3) return names.join(", ");
  return t("grid.columnDragChipMany", { names: names.slice(0, 2).join(", "), count: names.length });
}

const columnHeaderReferenceDragController: ColumnHeaderReferenceDragController = {
  isOverEditorTarget: (clientX, clientY) => !!queryControlsRef.value?.conditionEditorAt(clientX, clientY) || isOverSqlEditorTarget(clientX, clientY),
  onEnter(sourceVisibleIndex) {
    const names = columnReferenceDragNames(sourceVisibleIndex);
    if (!names) return null;
    const label = columnReferenceDragLabel(names);
    referenceDragFeedback?.end();
    referenceDragFeedback = beginTableReferenceDragFeedback(label);
    return label;
  },
  onMove(_sourceVisibleIndex, clientX, clientY) {
    referenceDragFeedback?.update(clientX, clientY);
    window.dispatchEvent(createTableReferenceHoverEvent({ clientX, clientY }));
  },
  onDrop(sourceVisibleIndex, clientX, clientY) {
    const payload = buildColumnReferencePayload(sourceVisibleIndex);
    if (!payload) return false;
    const conditionEditor = queryControlsRef.value?.conditionEditorAt(clientX, clientY);
    if (conditionEditor) return conditionEditor.insertColumnReference(tableReferenceInsertText(payload, undefined, { columnNameSeparator: "comma" }));
    window.dispatchEvent(createTableReferenceDropEvent({ payload, clientX, clientY }));
    return true;
  },
  onCancel() {
    referenceDragFeedback?.end();
    referenceDragFeedback = null;
    window.dispatchEvent(createTableReferenceDragEndEvent());
  },
};

const {
  renderedColumnOffsets,
  horizontalColumnWindow,
  renderedGridColumns,
  renderedColumnStyle,
  columnContentOffsetLeft,
  columnHeaderTooltipsDisabled,
  columnHeaderPreviewOffsets,
  columnHeaderPreviewSourceVisibleIndex,
  columnHeaderPointerInteractionActive,
  startColumnHeaderResize,
  startColumnHeaderDrag,
  suppressHeaderClickIfNeeded,
  columnHeaderDragClass,
  columnHeaderStyle,
  horizontalColumnWindowBeforeWidth,
} = useDataGridColumnLayout({
  columnNames: computed(() => props.result.columns),
  visibleColumnIndexes,
  renderedColumnWidths,
  scrollLeft: gridHorizontalScrollLeft,
  viewportWidth: gridViewportWidth,
  rowNumberWidth,
  headerRef,
  getScrollElement: gridScrollerElement,
  orderedColumnIndexes: orderedDisplayableColumnIndexes,
  hiddenColumnIndexes,
  getIsResizing,
  onResizeStart,
  onCanvasMouseLeave,
  onCanvasDrawSchedule: scheduleCanvasDraw,
  onHorizontalScroll: (scroller) => {
    updateGridHorizontalViewport(scroller);
    if (headerRef.value) headerRef.value.scrollLeft = scroller.scrollLeft;
  },
  onRefreshMetrics: scheduleColumnLayoutRefresh,
  onPersistColumnOrder: applyColumnHeaderOrder,
  frozenColumnCount,
  columnReferenceDrag: columnHeaderReferenceDragController,
});

function onHeaderClickCapture(event: MouseEvent) {
  suppressHeaderClickIfNeeded(event);
}

function onHeaderClick(visibleColIdx: number, event: MouseEvent) {
  if (suppressHeaderClickIfNeeded(event)) return;
  // A bulk edit writes to the current selection, so it has to end before the selection moves.
  commitInlineBulkEdit(currentIoTDBTimestampEditValue());
  if (isResultsContext.value && settingsStore.editorSettings.queryResultHeaderClickOpensFilter && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const columnIndex = visibleColumnIndexes.value[visibleColIdx];
    if (columnIndex !== undefined && localFilterOpenColumn.value !== columnIndex) openCompactLocalFilter(columnIndex);
    return;
  }
  selectColumn(visibleColIdx, event);
}

function updateGridHorizontalViewport(element: HTMLElement) {
  const nextScrollLeft = element.scrollLeft;
  const nextViewportWidth = element.clientWidth;
  const horizontalChanged = gridHorizontalScrollLeft.value !== nextScrollLeft || gridViewportWidth.value !== nextViewportWidth;
  if (gridHorizontalScrollLeft.value !== nextScrollLeft) gridHorizontalScrollLeft.value = nextScrollLeft;
  if (gridViewportWidth.value !== nextViewportWidth) gridViewportWidth.value = nextViewportWidth;
  if (horizontalChanged) updateGridHorizontalScrollbar(element);
  updateGridVerticalScrollbar(element);
}

function gridScrollerElement(): HTMLElement | null {
  return gridRef.value?.querySelector<HTMLElement>(".data-grid-scroller") ?? null;
}

function updateGridHorizontalScrollbar(element: HTMLElement | null = gridScrollerElement()) {
  if (!element) {
    setGridHorizontalOverflow(false);
    gridHorizontalScrollbarThumbLeftPercent = 0;
    gridHorizontalScrollbarThumbWidthPercent = 100;
    applyGridHorizontalScrollbarThumbStyle();
    return;
  }

  const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth);
  setGridHorizontalOverflow(maxScrollLeft > 1);

  const rawThumbWidth = element.scrollWidth > 0 ? (element.clientWidth / element.scrollWidth) * 100 : 100;
  const thumbWidth = Math.min(100, Math.max(6, rawThumbWidth));
  const thumbTravel = Math.max(0, 100 - thumbWidth);
  gridHorizontalScrollbarThumbWidthPercent = thumbWidth;
  gridHorizontalScrollbarThumbLeftPercent = maxScrollLeft > 0 ? (element.scrollLeft / maxScrollLeft) * thumbTravel : 0;
  if (!applyGridHorizontalScrollbarThumbStyle() && hasGridHorizontalOverflow.value) {
    nextTick(applyGridHorizontalScrollbarThumbStyle);
  }
}

function updateGridVerticalScrollbar(element: HTMLElement | null = gridScrollerElement()) {
  if (!element) {
    setGridVerticalOverflow(false);
    gridVerticalScrollbarThumbTopPercent = 0;
    gridVerticalScrollbarThumbHeightPercent = 100;
    applyGridVerticalScrollbarThumbStyle();
    return;
  }

  const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
  setGridVerticalOverflow(maxScrollTop > 1);

  const rawThumbHeight = element.scrollHeight > 0 ? (element.clientHeight / element.scrollHeight) * 100 : 100;
  const thumbHeight = Math.min(100, Math.max(6, rawThumbHeight));
  const thumbTravel = Math.max(0, 100 - thumbHeight);
  gridVerticalScrollbarThumbHeightPercent = thumbHeight;
  gridVerticalScrollbarThumbTopPercent = maxScrollTop > 0 ? (element.scrollTop / maxScrollTop) * thumbTravel : 0;
  if (!applyGridVerticalScrollbarThumbStyle() && hasGridVerticalOverflow.value) {
    nextTick(applyGridVerticalScrollbarThumbStyle);
  }
}

function setGridHorizontalOverflow(overflow: boolean) {
  if (hasGridHorizontalOverflow.value === overflow) return;
  const scroller = gridScrollerElement();
  const preserveBottom = overflow && !!scroller && isDataGridAtScrollBottom(scroller);
  hasGridHorizontalOverflow.value = overflow;
  if (!overflow) return;
  nextTick(() => {
    applyGridHorizontalScrollbarThumbStyle();
    if (!preserveBottom || gridScrollerElement() !== scroller) return;
    // The custom horizontal scrollbar changes the scrollable geometry after render;
    // restore bottom anchoring through the normal handlers so every grid mode stays synchronized.
    scroller.scrollTop = dataGridBottomScrollTop(scroller);
    if (useCanvasGridRows.value) {
      onCanvasScroll({ target: scroller } as unknown as Event);
    } else {
      onScrollerScroll({ target: scroller } as unknown as Event);
    }
  });
}

function setGridVerticalOverflow(overflow: boolean) {
  if (hasGridVerticalOverflow.value === overflow) return;
  hasGridVerticalOverflow.value = overflow;
  if (overflow) nextTick(applyGridVerticalScrollbarThumbStyle);
}

function applyGridHorizontalScrollbarThumbStyle(): boolean {
  const thumb = gridHorizontalScrollbarThumbRef.value;
  if (!thumb) return false;
  // Scroll thumb position changes on every drag frame; update it outside Vue's
  // render path so large result grids do not re-render while the user drags.
  thumb.style.width = `${gridHorizontalScrollbarThumbWidthPercent}%`;
  thumb.style.left = `${gridHorizontalScrollbarThumbLeftPercent}%`;
  return true;
}

function applyGridVerticalScrollbarThumbStyle(): boolean {
  const thumb = gridVerticalScrollbarThumbRef.value;
  if (!thumb) return false;
  thumb.style.height = `${gridVerticalScrollbarThumbHeightPercent}%`;
  thumb.style.top = `${gridVerticalScrollbarThumbTopPercent}%`;
  return true;
}

function setGridHorizontalScrollbarDragging(dragging: boolean) {
  gridHorizontalScrollbarDragging.value = dragging;
  if (dragging) statusSqlTooltipOpen.value = false;
  gridHorizontalScrollbarTrackRef.value?.classList.toggle(GRID_HORIZONTAL_SCROLLBAR_DRAGGING_CLASS, dragging);
}

function updateStatusSqlTooltipOpen(open: boolean) {
  statusSqlTooltipOpen.value = gridHorizontalScrollbarDragging.value ? false : open;
}

function setGridVerticalScrollbarDragging(dragging: boolean) {
  gridVerticalScrollbarTrackRef.value?.classList.toggle(GRID_VERTICAL_SCROLLBAR_DRAGGING_CLASS, dragging);
}

function observeGridHorizontalScrollbarScroller() {
  gridScrollbarsRuntime.observeScroller();
}

let dataGridTopbarRafId: number | null = null;

function updateDataGridTopbarWidth() {
  const topbar = dataGridTopbarRef.value;
  if (!topbar) return;

  // Reading scrollWidth/clientWidth here forces a document-wide synchronous
  // relayout; while a divider drag is in flight that stacks on top of
  // CodeMirror's measurement. Defer to a single re-measure when the drag ends.
  if (deferUntilPanelResizeEnd(updateDataGridTopbarWidth)) return;

  const performMeasure = () => {
    dataGridTopbarRafId = null;
    const currentTopbar = dataGridTopbarRef.value;
    if (!currentTopbar) return;

    const previousActionCount = compactDataGridToolbarActionCount.value;
    dataGridTopbarWidth.value = currentTopbar.clientWidth ?? 0;
    dataGridViewportWidth.value = typeof window === "undefined" ? 0 : window.innerWidth;

    if (compactDataGridToolbarActionCount.value !== previousActionCount) {
      scheduleDataGridTopbarRecheck();
      return;
    }

    if (splitDataGridToolbar.value) {
      // Split rows each have the whole pane: the single-row breakpoint reserves
      // space for controls that no longer share their row. Measure them separately.
      const filters = currentTopbar.querySelector<HTMLElement>('[data-grid-topbar-row="filters"]');
      const filterWidth = filters?.clientWidth ?? 0;
      const conditionEditors = filters?.querySelectorAll<HTMLElement>("[data-grid-condition-editor]") ?? [];
      let conditionInputsNeedCompact = false;
      for (const editor of conditionEditors) {
        const input = editor.querySelector<HTMLElement>("[data-grid-condition-input-viewport]");
        if (!input) continue;
        // Input widths change when the WHERE/ORDER BY divider moves even when
        // the whole toolbar keeps the same width. Observe their own viewports.
        dataGridTopbarResizeObserver?.observe(input);
        const label = editor.querySelector<HTMLElement>(".data-grid-topbar-condition-label");
        const hiddenLabelWidth = label ? Math.max(0, label.scrollWidth - label.clientWidth) : 0;
        conditionInputsNeedCompact ||= shouldCompactDataGridConditionInput(input.clientWidth, hiddenLabelWidth, dataGridTopbarOverflowCompact.value);
      }
      const filtersOverflow = filterWidth > 0 && !!filters && filters.scrollWidth > filterWidth + 1;
      let changed = false;
      if (dataGridTopbarOverflowCompact.value && filterWidth >= dataGridFilterExpandedRequiredWidth.value && !conditionInputsNeedCompact) {
        dataGridTopbarOverflowCompact.value = false;
        dataGridFilterExpandedRequiredWidth.value = 0;
        changed = true;
      } else if (!dataGridTopbarOverflowCompact.value && filterWidth > 0 && (filtersOverflow || conditionInputsNeedCompact)) {
        dataGridFilterExpandedRequiredWidth.value = filtersOverflow ? filters!.scrollWidth + DATA_GRID_TOPBAR_EXPAND_HYSTERESIS_PX : 0;
        dataGridTopbarOverflowCompact.value = true;
        changed = true;
      }

      const actionRows = currentTopbar.querySelectorAll<HTMLElement>(':scope > [data-grid-topbar-row="actions"]');
      const actionsWidth = Array.from(actionRows).reduce((width, row) => width + Math.max(row.clientWidth, row.scrollWidth), 0);
      if (dataGridTopbarOverflowActionCount.value > 0 && dataGridTopbarWidth.value >= dataGridTopbarExpandedRequiredWidth.value) {
        dataGridTopbarOverflowActionCount.value = 0;
        dataGridTopbarExpandedRequiredWidth.value = 0;
        changed = true;
      } else if (dataGridTopbarWidth.value > 0 && actionsWidth > dataGridTopbarWidth.value + 1 && dataGridTopbarOverflowActionCount.value < DATA_GRID_TOOLBAR_ACTION_COLLAPSE_ORDER.length) {
        dataGridTopbarExpandedRequiredWidth.value = Math.max(dataGridTopbarExpandedRequiredWidth.value, actionsWidth + DATA_GRID_TOPBAR_EXPAND_HYSTERESIS_PX);
        dataGridTopbarOverflowActionCount.value += 1;
        changed = true;
      }
      if (changed) scheduleDataGridTopbarRecheck();
      return;
    }

    if (dataGridTopbarOverflowCompact.value || dataGridTopbarOverflowActionCount.value > 0) {
      if (dataGridTopbarWidth.value >= dataGridTopbarExpandedRequiredWidth.value) {
        dataGridTopbarOverflowCompact.value = false;
        dataGridTopbarOverflowActionCount.value = 0;
        dataGridTopbarExpandedRequiredWidth.value = 0;
        scheduleDataGridTopbarRecheck();
        return;
      }
    }

    if (currentTopbar.scrollWidth > currentTopbar.clientWidth + 1) {
      dataGridTopbarExpandedRequiredWidth.value = Math.max(dataGridTopbarExpandedRequiredWidth.value, currentTopbar.scrollWidth + DATA_GRID_TOPBAR_EXPAND_HYSTERESIS_PX);
      if (!compactDataGridToolbar.value) {
        dataGridTopbarOverflowCompact.value = true;
      } else if (compactDataGridToolbarActionCount.value < DATA_GRID_TOOLBAR_ACTION_COLLAPSE_ORDER.length) {
        dataGridTopbarOverflowActionCount.value = compactDataGridToolbarActionCount.value + 1;
      } else {
        return;
      }
      scheduleDataGridTopbarRecheck();
    }
  };

  if (dataGridTopbarRafId !== null) cancelAnimationFrame(dataGridTopbarRafId);
  dataGridTopbarRafId = requestAnimationFrame(performMeasure);
}

function resetDataGridTopbarOverflowCompact() {
  if (!dataGridTopbarOverflowCompact.value && dataGridTopbarOverflowActionCount.value === 0) return;
  dataGridTopbarOverflowCompact.value = false;
  dataGridTopbarOverflowActionCount.value = 0;
  dataGridTopbarExpandedRequiredWidth.value = 0;
  dataGridFilterExpandedRequiredWidth.value = 0;
  scheduleDataGridTopbarRecheck();
}

function scheduleDataGridTopbarRecheck() {
  if (dataGridTopbarRecheckTimer) clearTimeout(dataGridTopbarRecheckTimer);
  dataGridTopbarRecheckTimer = setTimeout(() => {
    dataGridTopbarRecheckTimer = null;
    updateDataGridTopbarWidth();
  }, DATA_GRID_TOPBAR_RECHECK_DELAY_MS);
}

function clearDataGridTopbarRecheckTimer() {
  if (!dataGridTopbarRecheckTimer) return;
  clearTimeout(dataGridTopbarRecheckTimer);
  dataGridTopbarRecheckTimer = null;
}

function observeDataGridTopbarWidth() {
  dataGridTopbarResizeObserver?.disconnect();
  dataGridTopbarResizeObserver = null;
  dataGridTopbarMutationObserver?.disconnect();
  dataGridTopbarMutationObserver = null;
  clearDataGridTopbarRecheckTimer();
  const topbar = dataGridTopbarRef.value;
  updateDataGridTopbarWidth();
  if (topbar && typeof ResizeObserver !== "undefined") {
    dataGridTopbarResizeObserver = new ResizeObserver(updateDataGridTopbarWidth);
    dataGridTopbarResizeObserver.observe(topbar);
  }
  if (topbar && typeof MutationObserver !== "undefined") {
    dataGridTopbarMutationObserver = new MutationObserver(updateDataGridTopbarWidth);
    dataGridTopbarMutationObserver.observe(topbar, { childList: true, characterData: true, subtree: true });
  }
}

function applyPendingGridHorizontalScrollbarDrag(clientX: number) {
  const dragState = gridHorizontalScrollbarDragState;
  if (!dragState) return;

  const thumbWidthPx = dragState.trackRect.width * (gridHorizontalScrollbarThumbWidthPercent / 100);
  const maxThumbLeftPx = Math.max(1, dragState.trackRect.width - thumbWidthPx);
  const thumbLeftPx = Math.min(maxThumbLeftPx, Math.max(0, clientX - dragState.trackRect.left - dragState.thumbOffsetPx));
  const scroller = dragState.scroller;
  const nextScrollLeft = (thumbLeftPx / maxThumbLeftPx) * dragState.maxScrollLeft;
  if (Math.abs(scroller.scrollLeft - nextScrollLeft) < 0.5) return;
  scroller.scrollLeft = nextScrollLeft;
  updateGridHorizontalViewport(scroller);
  if (headerRef.value) headerRef.value.scrollLeft = scroller.scrollLeft;
  if (useCanvasGridRows.value) {
    drawCanvasGridNow();
  }
}

function scheduleGridHorizontalScrollbarDrag(clientX: number) {
  gridScrollbarsRuntime.scheduleHorizontalDrag(clientX);
}

function flushGridHorizontalScrollbarDrag() {
  gridScrollbarsRuntime.flushHorizontalDrag();
}

function onGridHorizontalScrollbarPointerMove(event: PointerEvent) {
  if (!gridHorizontalScrollbarDragState) return;
  event.preventDefault();
  scheduleGridHorizontalScrollbarDrag(event.clientX);
}

function stopGridHorizontalScrollbarDrag() {
  if (!gridHorizontalScrollbarDragState) return;
  flushGridHorizontalScrollbarDrag();
  gridHorizontalScrollbarDragState = null;
  setGridHorizontalScrollbarDragging(false);
  window.removeEventListener("pointermove", onGridHorizontalScrollbarPointerMove, true);
  window.removeEventListener("pointerup", stopGridHorizontalScrollbarDrag, true);
  window.removeEventListener("pointercancel", stopGridHorizontalScrollbarDrag, true);
  document.body.style.userSelect = "";
}

function stopGridVerticalScrollbarDrag() {
  if (!gridVerticalScrollbarDragState) return;
  flushGridVerticalScrollbarDrag();
  gridVerticalScrollbarDragState = null;
  setGridVerticalScrollbarDragging(false);
  window.removeEventListener("pointermove", onGridVerticalScrollbarPointerMove, true);
  window.removeEventListener("pointerup", stopGridVerticalScrollbarDrag, true);
  window.removeEventListener("pointercancel", stopGridVerticalScrollbarDrag, true);
  document.body.style.userSelect = "";
}

function startGridHorizontalScrollbarDrag(event: PointerEvent) {
  const scroller = gridScrollerElement();
  const track = gridHorizontalScrollbarTrackRef.value;
  if (!scroller || !track || !hasGridHorizontalOverflow.value) return;

  const maxScrollLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  if (maxScrollLeft <= 1) return;
  const trackRect = track.getBoundingClientRect();
  const thumbLeftPx = trackRect.width * (gridHorizontalScrollbarThumbLeftPercent / 100);
  const thumbWidthPx = trackRect.width * (gridHorizontalScrollbarThumbWidthPercent / 100);
  const pointerX = event.clientX - trackRect.left;
  const pointerInsideThumb = pointerX >= thumbLeftPx && pointerX <= thumbLeftPx + thumbWidthPx;

  gridHorizontalScrollbarDragState = {
    scroller,
    trackRect,
    thumbOffsetPx: pointerInsideThumb ? pointerX - thumbLeftPx : thumbWidthPx / 2,
    maxScrollLeft,
  };
  setGridHorizontalScrollbarDragging(true);
  document.body.style.userSelect = "none";
  window.addEventListener("pointermove", onGridHorizontalScrollbarPointerMove, true);
  window.addEventListener("pointerup", stopGridHorizontalScrollbarDrag, true);
  window.addEventListener("pointercancel", stopGridHorizontalScrollbarDrag, true);
  event.preventDefault();
  scheduleGridHorizontalScrollbarDrag(event.clientX);
}

function applyPendingGridVerticalScrollbarDrag(clientY: number) {
  const dragState = gridVerticalScrollbarDragState;
  if (!dragState) return;

  const thumbHeightPx = dragState.trackRect.height * (gridVerticalScrollbarThumbHeightPercent / 100);
  const maxThumbTopPx = Math.max(1, dragState.trackRect.height - thumbHeightPx);
  const thumbTopPx = Math.min(maxThumbTopPx, Math.max(0, clientY - dragState.trackRect.top - dragState.thumbOffsetPx));
  const scroller = dragState.scroller;
  const nextScrollTop = (thumbTopPx / maxThumbTopPx) * dragState.maxScrollTop;
  if (Math.abs(scroller.scrollTop - nextScrollTop) < 0.5) return;
  scroller.scrollTop = nextScrollTop;
  updateGridVerticalScrollbar(scroller);
  if (useCanvasGridRows.value) {
    canvasScrollTop.value = canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight);
    drawCanvasGridNow();
  }
}

function scheduleGridVerticalScrollbarDrag(clientY: number) {
  gridScrollbarsRuntime.scheduleVerticalDrag(clientY);
}

function flushGridVerticalScrollbarDrag() {
  gridScrollbarsRuntime.flushVerticalDrag();
}

gridScrollbarsRuntime = useDataGridScrollbars({
  update: () => {
    updateGridHorizontalScrollbar();
    updateGridVerticalScrollbar();
  },
  getScroller: gridScrollerElement,
  applyHorizontalDrag: applyPendingGridHorizontalScrollbarDrag,
  applyVerticalDrag: applyPendingGridVerticalScrollbarDrag,
  frameDriver: {
    request: (callback) => requestAnimationFrame(callback),
    cancel: (frameId) => cancelAnimationFrame(frameId),
  },
});

function onGridVerticalScrollbarPointerMove(event: PointerEvent) {
  if (!gridVerticalScrollbarDragState) return;
  event.preventDefault();
  scheduleGridVerticalScrollbarDrag(event.clientY);
}

function startGridVerticalScrollbarDrag(event: PointerEvent) {
  const scroller = gridScrollerElement();
  const track = gridVerticalScrollbarTrackRef.value;
  if (!scroller || !track || !hasGridVerticalOverflow.value) return;

  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (maxScrollTop <= 1) return;
  const trackRect = track.getBoundingClientRect();
  const thumbTopPx = trackRect.height * (gridVerticalScrollbarThumbTopPercent / 100);
  const thumbHeightPx = trackRect.height * (gridVerticalScrollbarThumbHeightPercent / 100);
  const pointerY = event.clientY - trackRect.top;
  const pointerInsideThumb = pointerY >= thumbTopPx && pointerY <= thumbTopPx + thumbHeightPx;

  gridVerticalScrollbarDragState = {
    scroller,
    trackRect,
    thumbOffsetPx: pointerInsideThumb ? pointerY - thumbTopPx : thumbHeightPx / 2,
    maxScrollTop,
  };
  setGridVerticalScrollbarDragging(true);
  document.body.style.userSelect = "none";
  window.addEventListener("pointermove", onGridVerticalScrollbarPointerMove, true);
  window.addEventListener("pointerup", stopGridVerticalScrollbarDrag, true);
  window.addEventListener("pointercancel", stopGridVerticalScrollbarDrag, true);
  event.preventDefault();
  scheduleGridVerticalScrollbarDrag(event.clientY);
}

function updateGridScrollbarGutter(element: HTMLElement) {
  gridScrollbarGutter.value = scrollbarGutterWidth(element);
}

function refreshGridScrollerMetrics() {
  const scrollerEl = gridRef.value?.querySelector<HTMLElement>(".data-grid-scroller");
  if (!scrollerEl) return;
  updateGridScrollbarGutter(scrollerEl);
  updateGridHorizontalViewport(scrollerEl);
  rememberInfiniteScrollPosition(scrollerEl);
  if (headerRef.value) {
    headerRef.value.scrollLeft = scrollerEl.scrollLeft;
  }
  observeGridHorizontalScrollbarScroller();
  scheduleVisibleLargeValuePreviewHydration();
}

let scrollerMetricsRefreshFrame: number | null = null;

function scheduleScrollerMetricsRefresh() {
  if (!gridScrollbarsRuntime.active || scrollerMetricsRefreshFrame !== null) return;
  scrollerMetricsRefreshFrame = requestAnimationFrame(() => {
    scrollerMetricsRefreshFrame = null;
    if (gridScrollbarsRuntime.active) refreshGridScrollerMetrics();
  });
}

let columnLayoutRefreshFrame = 0;
function scheduleColumnLayoutRefresh() {
  if (columnLayoutRefreshFrame) return;
  columnLayoutRefreshFrame = requestAnimationFrame(() => {
    try {
      initColumnWidths();
      refreshGridScrollerMetrics();
    } finally {
      columnLayoutRefreshFrame = 0;
    }
  });
}

function syncHeaderScroll(e: Event) {
  const target = e.target as HTMLElement;
  updateGridScrollbarGutter(target);
  updateGridHorizontalViewport(target);
  if (headerRef.value) {
    headerRef.value.scrollLeft = target.scrollLeft;
  }
}

let scrollingTimer = 0;
const isScrolling = ref(false);
let infiniteScrollPositions = new WeakMap<HTMLElement, DataGridScrollPosition>();

function updateDomGridVisibleItemsDuringScroll(scroller: HTMLElement) {
  if (useCanvasGridRows.value || scroller !== gridScrollerElement()) return;
  (
    scrollerRef.value as {
      updateVisibleItems?: (itemsChanged: boolean, checkPositionDiff?: boolean) => void;
    } | null
  )?.updateVisibleItems?.(false, true);
}

function markGridScrolling() {
  if (!isScrolling.value) isScrolling.value = true;
  clearTimeout(scrollingTimer);
  scrollingTimer = window.setTimeout(() => {
    const scroller = gridScrollerElement();
    if (scroller) updateDomGridVisibleItemsDuringScroll(scroller);
    isScrolling.value = false;
    scheduleVisibleLargeValuePreviewHydration();
  }, 120);
}

function rememberInfiniteScrollPosition(scroller: HTMLElement) {
  infiniteScrollPositions.set(scroller, dataGridScrollPosition(scroller.scrollTop, scroller.scrollLeft));
}

function maybeCheckInfiniteScroll(scroller: HTMLElement) {
  const current = dataGridScrollPosition(scroller.scrollTop, scroller.scrollLeft);
  const previous = infiniteScrollPositions.get(scroller);
  infiniteScrollPositions.set(scroller, current);
  if (shouldCheckInfiniteScrollAfterScroll(previous, current)) {
    checkInfiniteScroll(scroller);
  }
}

function clampGridScrollerBounds(scroller: HTMLElement) {
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  const nextTop = Math.max(0, Math.min(maxTop, scroller.scrollTop));
  const nextLeft = Math.max(0, Math.min(maxLeft, scroller.scrollLeft));
  if (nextTop !== scroller.scrollTop) scroller.scrollTop = nextTop;
  if (nextLeft !== scroller.scrollLeft) scroller.scrollLeft = nextLeft;
}

function onScrollerScroll(e: Event) {
  const target = e.target;
  if (target instanceof HTMLElement) {
    clampGridScrollerBounds(target);
    updateDomGridVisibleItemsDuringScroll(target);
    syncHeaderScroll(e);
    if (domGridScrollTop.value !== target.scrollTop) domGridScrollTop.value = target.scrollTop;
    recordScrollPosition({ top: target.scrollTop, left: target.scrollLeft });
    maybeCheckInfiniteScroll(target);
  } else {
    syncHeaderScroll(e);
  }
  if (editingCell.value) scheduleActiveCellEditTextareaResize();
  markGridScrolling();
}

watch(isScrolling, (scrolling) => {
  if (scrolling) {
    hoveredDetailCell.value = null;
    quickDownloadMenuCell.value = null;
  }
});

const localFilterScopeKey = computed(() =>
  [
    props.connectionId ?? "",
    props.database ?? "",
    props.schema ?? "",
    props.context ?? "",
    props.tableMeta?.schema ?? "",
    props.tableMeta?.tableName ?? "",
    props.tableMeta ? "" : (props.sql ?? ""),
    props.result.columns.join("\0"),
    (props.sourceColumns ?? []).map((column) => column ?? "").join("\0"),
  ].join("\u0001"),
);
const localFilterRestoreKey = computed(() => props.localColumnFilterRestoreKey);
watch([localFilterScopeKey, localFilterRestoreKey], ([, restoreKey], [, previousRestoreKey]) => {
  const canRestoreForSameQuery = restoreKey !== undefined && restoreKey === previousRestoreKey;
  localColumnFilters.value = canRestoreForSameQuery ? restoreDataGridLocalColumnFilters(props.result.local_column_filters, props.result.columns.length, props.result.columns, props.localColumnFilterColumns) : {};
  resetColumnVisibility();
  closeLocalFilter();
});

// --- Pagination ---
const pageSizePreference = computed(() => resolveDataGridPageSizePreference(props.context, props.pageSizePreference));
const tablePageSizeScope = computed<TableOpenPageScope | undefined>(() => {
  if (props.context !== "table-data" || !props.connectionId || !props.tableMeta?.tableName) return undefined;
  const database = props.tableMeta.database ?? props.database;
  if (database === undefined) return undefined;
  return { connectionId: props.connectionId, database, catalog: props.tableMeta.catalog, schema: props.tableMeta.schema ?? props.schema, tableName: props.tableMeta.tableName };
});
const tableDefaultPageSize = ref<number>();
watch(
  tablePageSizeScope,
  (scope) => {
    tableDefaultPageSize.value = scope ? savedTableOpenPageSize(scope) : undefined;
  },
  { immediate: true },
);
const defaultPageSize = computed(() => tableDefaultPageSize.value ?? preferredDataGridPageSize(settingsStore.editorSettings, pageSizePreference.value));
const pageSize = ref(preferredDataGridPageSize(settingsStore.editorSettings, pageSizePreference.value, props.pageLimit ?? tableDefaultPageSize.value));
const resultsQueryResultMaxRows = computed(() => (pageSizePreference.value === "results" ? configuredQueryResultMaxRows.value : undefined));
const resultsActiveQueryResultMaxRows = computed(() => (pageSizePreference.value === "results" ? queryResultMaxRows.value : undefined));
const effectivePageSize = computed(() => effectiveDataGridPageSize(pageSize.value, resultsActiveQueryResultMaxRows.value));
const currentPage = ref(1);
const pageSizeOptions = computed(() => resultPageSizeMenuOptions(pageSize.value));
const customPageSizeInput = ref(String(pageSize.value));
const infiniteScrollLoading = ref(false);
const isInfiniteScrollPaginating = ref(false);
let lastInfiniteScrollPage = 0;
let infiniteScrollCheckScheduled = false;
let infiniteScrollAllLoaded = false;
let infiniteScrollRequestedOffset: number | undefined;
let infiniteScrollRequestedLimit: number | undefined;
let infiniteScrollLoadAllPending = false;
// True while an explicit "load all" run is still appending chunks. The per-request
// row cap bounds each request, not the run — the run only stops when the server
// runs out of rows, so a table larger than the cap does not silently stop halfway (#10752).
let loadAllRowsLoopActive = false;
// Set when a "load all" reloads a jumped-to discrete page from the first row;
// the replacing result must still land the view on the last row (#11940).
let loadAllRowsReloadPending = false;
let loadAllRowsReloadLimit: number | undefined;
const loadAllRowsActive = ref(false);
// Tracks whether the current loading cycle was triggered by a refresh/rollback
// (as opposed to a normal paginate). Used to decide whether to auto-redirect
// when the current page no longer exists after data was deleted.
const isRefreshingData = ref(false);
watch(pageSize, (value) => {
  customPageSizeInput.value = String(value);
});
watch(
  () => settingsStore.editorSettings.pageSize,
  (value) => {
    // Table-open grids keep their own pagination state instead of following SQL result settings.
    if (pageSizePreference.value !== "results") return;
    pageSize.value = normalizeResultPageSize(value, pageSize.value);
  },
);
watch(
  () => infiniteScrollEnabled.value,
  (enabled, prevEnabled) => {
    // Switched between paginated and infinite scroll: reset to first page
    if (enabled !== prevEnabled) {
      resetInfiniteScrollState();
      emit("paginate", 0, pageSize.value, currentWhereInput(), effectiveOrderBy());
    }
  },
);
watch(
  () => [props.pageOffset, props.pageLimit],
  ([offset, limit]) => {
    if (typeof offset !== "number" || typeof limit !== "number" || limit <= 0) return;
    // Skip resetting pagination state during infinite scroll pagination
    if (isInfiniteScrollPaginating.value) return;
    const normalizedLimit = normalizeResultPageSize(limit);
    pageSize.value = normalizedLimit;
    const stepSize = effectiveDataGridPageSize(normalizedLimit, resultsActiveQueryResultMaxRows.value);
    currentPage.value = Math.floor(offset / stepSize) + 1;
  },
  { immediate: true },
);
// Complete an append only after both the loading state and appended result have
// propagated. Large results can update those props in separate render cycles.
watch(
  () => [props.loading, props.result.rows.length, props.result.appended_from_row_count, paginationFailure.value, props.result] as const,
  ([loading, , , failure, result], [wasLoading, , , previousFailure, previousResult]) => {
    // Cancelling a cursorless reload keeps the displayed page without publishing a failure.
    const reloadStoppedOnSamePage = wasLoading && !loading && loadAllRowsReloadPending && result === previousResult;
    if (!loading && infiniteScrollLoading.value) {
      const shouldSelectLastRow = infiniteScrollLoadAllPending;
      infiniteScrollLoadAllPending = false;
      infiniteScrollLoading.value = false;
      isInfiniteScrollPaginating.value = false;
      const requestedOffset = infiniteScrollRequestedOffset;
      const requestedLimit = infiniteScrollRequestedLimit;
      infiniteScrollRequestedOffset = undefined;
      infiniteScrollRequestedLimit = undefined;
      if (requestedOffset === undefined || props.result.appended_from_row_count !== requestedOffset) {
        // Failed/stale append requests preserve the old result. Roll back the
        // optimistic page marker so a later scroll can retry the same segment.
        currentPage.value = Math.max(1, currentPage.value - 1);
        lastInfiniteScrollPage = Math.max(0, currentPage.value - 1);
        loadAllRowsActive.value = false;
        loadAllRowsLoopActive = false;
        return;
      }
      const appendedRows = props.result.rows.length - requestedOffset;
      if (loadAllRowsLoopActive) {
        finishOrContinueLoadAllRun(requestedOffset, requestedLimit);
        return;
      }
      if (props.result.page_has_more === false || props.result.rows.length >= infiniteScrollMaxRows.value || appendedRows < (requestedLimit ?? pageSize.value)) {
        infiniteScrollAllLoaded = true;
      }
      if (shouldSelectLastRow) selectAndRevealLastLoadedRow();
    } else if (reloadStoppedOnSamePage || (!loading && failure && failure !== previousFailure)) {
      loadAllRowsActive.value = false;
      loadAllRowsReloadPending = false;
      loadAllRowsReloadLimit = undefined;
      const displayedPageSize = normalizeResultPageSize(props.pageLimit ?? pageSize.value);
      pageSize.value = displayedPageSize;
      const stepSize = effectiveDataGridPageSize(displayedPageSize, resultsActiveQueryResultMaxRows.value);
      currentPage.value = Math.floor((props.pageOffset ?? 0) / stepSize) + 1;
    }
  },
  { flush: "post" },
);
const manualTotalRowCount = ref<number | undefined>(undefined);
const manualTotalRowCountLoading = ref(false);
/** True only for count-then-navigate flows (e.g. jump to last page), where the grid must stay covered. */
const manualTotalRowCountCoversSurface = ref(false);
let manualTotalRowCountGeneration = 0;
function invalidateManualTotalRowCount() {
  manualTotalRowCountGeneration++;
  manualTotalRowCount.value = undefined;
}
const esDeepPageJumpConfirmOpen = ref(false);
const pendingEsDeepPageJump = ref<{ targetPage: number; requestCount: number; updateCurrentPage: boolean }>();
// One "load all" click fetches the whole remaining segment in a single request;
// with the result-row cap disabled that segment is effectively unbounded, so a
// large shot needs an explicit confirmation the way ES deep page jumps do.
const LOAD_ALL_ROWS_CONFIRM_ROW_THRESHOLD = 100_000;
const loadAllRowsConfirmOpen = ref(false);
const pendingLoadAllRows = ref<{ remaining: number; reloadFromFirstRow?: boolean }>();
watch(loadAllRowsConfirmOpen, (open) => {
  if (!open) pendingLoadAllRows.value = undefined;
});
watch(esDeepPageJumpConfirmOpen, (open) => {
  if (!open) {
    pendingEsDeepPageJump.value = undefined;
  }
});
const showTruncationWarning = computed(() => props.result.truncated === true && typeof props.pageLimit !== "number" && props.result.has_more !== true);
const truncationHintKey = computed(() => dataGridTruncationHintKey(resolvedDatabaseType.value));
// affected_rows reported by the backend can be larger than the rows we
// actually have in memory — e.g. ES auto-pages SELECT * on a big index and
// reports the index's true match count. Surface that in the status bar so
// the user sees the real total, but do NOT use it to unlock pagination:
// we don't have those rows, so letting the user page into them would just
// show blank screens.
const inferredBackendTotalRowCount = computed(() => {
  const affected = props.result.affected_rows;
  if (typeof affected !== "number" || !Number.isFinite(affected)) return undefined;
  if (affected <= props.result.rows.length) return undefined;
  return affected;
});
const serverKnownTotalRowCount = computed(() => (typeof manualTotalRowCount.value === "number" ? manualTotalRowCount.value : props.totalRowCount));
const displayedTotalRowCount = computed(() => serverKnownTotalRowCount.value ?? inferredBackendTotalRowCount.value);
const totalRowCountIsExact = computed(() => typeof manualTotalRowCount.value === "number" || props.totalRowCountIsExact !== false);
const totalRowCountLabelKey = computed(() => dataGridTotalRowCountLabelKey(totalRowCountIsExact.value, props.inexactTotalRowCountMode));
// The COUNT behind an exact total and the query serving a page are two
// separate snapshots: rows can land in between (a table being written to), and
// an agent result session serves the snapshot it was opened with. A page that
// lands with rows past the exact total must not render row indexes beyond the
// claimed end of the result (#10968) — adopt the observed extent instead.
watch(
  () => [props.loading, props.pageOffset, props.result.rows.length, props.result.appended_from_row_count] as const,
  ([loading, offset, rowCount, appendedFromRowCount]) => {
    if (loading || isInfiniteScrollPaginating.value || appendedFromRowCount !== undefined) return;
    const exactTotal = serverKnownTotalRowCount.value;
    if (!totalRowCountIsExact.value || typeof offset !== "number" || typeof exactTotal !== "number") return;
    const reconciled = reconcileDataGridExactTotalWithObservedPage({ offset, rowCount, exactTotal });
    if (reconciled !== undefined) manualTotalRowCount.value = reconciled;
  },
  { flush: "post" },
);
// A backend can expose an exact display total while deliberately restricting
// offset pagination to a smaller safe range.
const paginationTotalRowCount = computed(() =>
  resolveDataGridPaginationTotal({
    paginationTotalRowCount: props.paginationTotalRowCount,
    serverKnownTotalRowCount: serverKnownTotalRowCount.value,
    totalRowCountIsExact: totalRowCountIsExact.value,
    maxRows: paginationMaxRows.value,
  }),
);
// Only a server-confirmed total drives pagination — an inferred total means
// rows exist that we never fetched, so navigation must stay inside rows.length.
const hasKnownPaginationTotalRowCount = computed(() => typeof paginationTotalRowCount.value === "number" && paginationTotalRowCount.value >= 0);
// When context=results and the caller hasn't configured server-side
// pagination (no pageLimit), the backend handed us every row up-front and the
// grid renders them all, so the pager must treat the result as one page.
// Moving to another page would only shift the row numbers (#12107).
const allRowsLoaded = computed(() => isResultsContext.value && props.pageLimit === undefined);
// Skip re-executing a query when the first page already contains every row.
// This also covers paginated queries whose first page is shorter than the limit.
const hasCompleteLocalResult = computed(() =>
  hasCompleteLocalDataGridResult({
    isResultsContext: isResultsContext.value,
    rowCount: props.result.rows.length,
    pageLimit: props.pageLimit,
    pageOffset: props.pageOffset,
    totalRowCount: serverKnownTotalRowCount.value,
    truncated: props.result.truncated,
    hasMore: props.result.has_more,
    pageHasMore: props.result.page_has_more,
  }),
);
const canGoNextPage = computed(() => {
  return canGoNextDataGridPage({
    hasMore: props.result.has_more,
    pageHasMore: props.result.page_has_more,
    maxRows: paginationMaxRows.value,
    rowCount: props.result.rows.length,
    pageSize: effectivePageSize.value,
    pageOffset: props.pageOffset,
    currentPage: currentPage.value,
    totalRowCount: hasKnownPaginationTotalRowCount.value ? paginationTotalRowCount.value : undefined,
    allRowsLoaded: allRowsLoaded.value,
  });
});
const maximumPage = computed(() => {
  if (allRowsLoaded.value) return 1;
  if (props.result.page_has_more === false) return currentPage.value;
  const total = hasKnownPaginationTotalRowCount.value ? paginationTotalRowCount.value : undefined;
  if (props.result.page_has_more === true && canGoNextPage.value && typeof total === "number" && total <= (props.pageOffset ?? 0) + props.result.rows.length) return undefined;
  if (typeof total === "number" && Number.isFinite(total) && total >= 0) return Math.max(1, Math.ceil(total / effectivePageSize.value));
  return canGoNextPage.value ? undefined : currentPage.value;
});
const canFetchNextInfiniteScrollSegment = computed(() =>
  canFetchNextDataGridSegment({
    hasMore: props.result.has_more,
    pageHasMore: props.result.page_has_more,
    loadedRowCount: props.result.rows.length,
    pageSize: effectivePageSize.value,
    totalRowCount: hasKnownPaginationTotalRowCount.value ? paginationTotalRowCount.value : undefined,
    allRowsLoaded: allRowsLoaded.value,
  }),
);
const canAppendNextPage = computed(() => (props.pageOffset ?? 0) === 0 && canFetchNextInfiniteScrollSegment.value && props.result.rows.length < infiniteScrollMaxRows.value);
// Editable query results also carry table metadata, but their SQL predicates
// are not the table browser's whereInput. Never count that table as a fallback.
const canCountTableRows = computed(() => props.context !== "results" && !!props.tableMeta);
const canJumpLastPage = computed(() => canGoNextPage.value && (hasKnownPaginationTotalRowCount.value || canCalculateTotalRowCount.value));
const totalRowCountBusy = computed(() => props.totalRowCountLoading === true || manualTotalRowCountLoading.value);
const pageJumpBusy = computed(() => !!props.pageJumpProgress && props.pageJumpProgress.totalRequests > 1);
const rowPreparationProgress = shallowRef<DataGridRowPreparationProgress | null>(null);
let rowPreparationController: AbortController | null = null;
let gridClipboardLifecycle = 0;
let gridClipboardActive = true;
let gridOwnsKeyboardAfterSelection = false;
let gridPassiveFocusTarget: Element | null = null;
let gridKeyboardNavigationPending = false;

function currentGridClipboardGuard() {
  const lifecycle = gridClipboardLifecycle;
  return () => gridClipboardActive && lifecycle === gridClipboardLifecycle;
}

/**
 * Automatic background counts keep rows interactive. A manual footer count only covers the grid when it is
 * part of a navigation flow; counting total rows on demand must not look like a table refresh.
 */
const gridSurfaceBusy = computed(() =>
  isDataGridSurfaceBusy({
    isRefreshingData: isRefreshingData.value,
    loading: props.loading === true,
    pageJumpBusy: pageJumpBusy.value,
    rowPreparationBusy: rowPreparationProgress.value !== null,
    manualTotalRowCountLoading: manualTotalRowCountLoading.value,
    manualTotalRowCountCoversSurface: manualTotalRowCountCoversSurface.value,
  }),
);
const gridPaginationBusy = computed(() => gridSurfaceBusy.value || totalRowCountBusy.value);
const dataGridNativeSelectionBlockOwner = {};
watch(
  gridSurfaceBusy,
  (busy, prevBusy) => {
    if (busy) beginDataGridNativeSelectionBlock(dataGridNativeSelectionBlockOwner);
    else if (prevBusy) finishDataGridNativeSelectionBlock(dataGridNativeSelectionBlockOwner);
  },
  { immediate: true },
);
const canCalculateTotalRowCount = computed(() => !!props.countTotalRows || (!!props.connectionId && (canCountTableRows.value || !!props.countSql)));
const showExactTotalCountAction = computed(() => canCalculateTotalRowCount.value && (totalRowCountIsExact.value === false || typeof displayedTotalRowCount.value !== "number"));
const showRerunTotalCountAction = computed(() =>
  showDataGridRerunTotalCountAction({
    canCalculateTotalRowCount: canCalculateTotalRowCount.value,
    displayedTotalRowCount: displayedTotalRowCount.value,
    totalRowCountIsExact: totalRowCountIsExact.value,
  }),
);
watch(
  [
    () =>
      resolveDataGridMaxRowNumber({
        infiniteScroll: infiniteScrollEnabled.value,
        allRowsLoaded: allRowsLoaded.value,
        currentPage: currentPage.value,
        pageSize: pageSize.value,
        rowCount: props.result.rows.length,
      }),
    tableFontSize,
    tableFontFamily,
  ],
  ([maxRowNumber, fontSize, fontFamily]) => {
    rowNumberWidth.value = dataGridRowNumberColumnWidth(maxRowNumber, fontSize, (text) => {
      if (typeof document === "undefined") return undefined;
      if (columnHeaderMeasureContext === undefined) columnHeaderMeasureContext = document.createElement("canvas").getContext("2d");
      if (!columnHeaderMeasureContext) return undefined;
      columnHeaderMeasureContext.font = `400 ${fontSize}px ${fontFamily}`;
      return Math.ceil(columnHeaderMeasureContext.measureText(text).width);
    });
  },
  { immediate: true },
);
// When a refresh/rollback completes and the current page exceeds the last
// available page (e.g. data was deleted while viewing), auto-navigate to the
// last available page instead of showing an empty page.
watch(
  () => props.loading,
  (loading, prevLoading) => {
    // Only act when loading completes (transitions from true to false)
    // and the completion was triggered by a refresh/rollback.
    if (!loading && prevLoading && isRefreshingData.value) {
      isRefreshingData.value = false;
      if (preservedSelectionOnNextResult?.sourceResult === props.result) preservedSelectionOnNextResult = null;
      if (preservedViewportAnchorOnNextResult?.sourceResult === props.result) preservedViewportAnchorOnNextResult = null;
      const total = paginationTotalRowCount.value;
      if (!total || total <= 0) return;
      const lastPageNum = Math.max(1, Math.ceil(total / effectivePageSize.value));
      if (currentPage.value <= lastPageNum) return;
      currentPage.value = lastPageNum;
      resetGridVerticalScroll(true);
      emitPaginate((lastPageNum - 1) * effectivePageSize.value, pageSize.value);
    }
  },
);
const showQueryEditReadOnlyBadge = computed(() => isResultsContext.value && hasData.value && !effectiveEditable.value && !!props.queryEditabilityReason);
const queryEditReadOnlyReason = computed(() => (props.queryEditabilityReason ? t(`grid.queryEditUnsupported.${props.queryEditabilityReason}`) : ""));
const showKeylessEditWarning = computed(() => !!effectiveEditable.value && !!props.tableMeta && showsKeylessEditWarning(props.databaseType, props.tableMeta.primaryKeys ?? [], props.tableMeta.tableType));
type DataGridTableMeta = NonNullable<typeof props.tableMeta>;
const hiveTableTransactional = ref<boolean | undefined>(undefined);
const resultSourceColumns = computed(() => props.result.columns.map((column, index) => props.sourceColumns?.[index] ?? column));
const canEditExistingRows = computed(
  () => !!props.customSaveHandler || (canEditExistingTableRows(props.databaseType, hiveTableTransactional.value, props.tableMeta?.primaryKeys ?? []) && hasCompleteTdengineRowIdentity(props.databaseType, props.tableMeta?.primaryKeys ?? [], resultSourceColumns.value)),
);
const canUpdateExistingRows = computed(() => canEditExistingRows.value && props.customSaveHandler?.canUpdate !== false);
const customReadonlyColumns = computed(() => new Set((props.customSaveHandler?.readonlyColumns ?? []).map((column) => column.toLowerCase())));
const hasDataGridSaveTarget = computed(() => !!props.tableMeta || !!props.customSaveHandler);
const hasDataGridInsertTarget = computed(() => {
  if (props.allowInsertRows === false) return false;
  const handler = props.customSaveHandler;
  if (handler) return handler.supportsInsert === true || handler.canInsert === true;
  return !!props.tableMeta && canInsertTableRows(props.databaseType);
});
const canInsertRows = computed(() => !!effectiveEditable.value && hasDataGridInsertTarget.value);
const canDeleteRows = computed(() => props.allowDeleteRows !== false && (!props.customSaveHandler || props.customSaveHandler.canDelete !== false));
const canDeleteExistingRows = computed(() => !!props.customSaveHandler || canDeleteExistingTdengineRows(props.databaseType, props.tableMeta?.primaryKeys ?? []));
watch(
  () => [props.databaseType, props.connectionId, props.database, props.tableMeta?.schema, props.tableMeta?.tableName],
  async () => {
    if (!getDatabaseCapability(props.databaseType).tableData.requiresTransactionalTableForExistingRows || !props.connectionId || !props.database || !props.tableMeta) {
      hiveTableTransactional.value = undefined;
      return;
    }
    try {
      const sql = await buildHiveTablePropertiesSql({
        databaseType: props.databaseType,
        schema: props.tableMeta.schema || props.database,
        tableName: props.tableMeta.tableName,
        propertyName: "transactional",
      });
      const result = await api.executeQuery(props.connectionId, props.database, sql, props.tableMeta.schema);
      hiveTableTransactional.value = hiveTablePropertiesIndicateTransactional(result);
    } catch {
      hiveTableTransactional.value = false;
    }
  },
  { immediate: true },
);
function currentWhereInput(): string | undefined {
  if (typedWhereDraft.value) return typedWhereDraft.value.appliedWhere;
  if (structuredWhereDraft.value) return structuredWhereDraft.value.appliedWhere;
  return combineWhereInputs(whereFilterInput.value, appliedStructuredWhereInput.value);
}

const tableQueryDefaultsScope = computed<TableDataQueryDefaultsScope | undefined>(() => {
  const meta = props.tableMeta;
  const database = meta?.database ?? props.database;
  if (props.context !== "table-data" || !props.connectionId || database === undefined || !meta?.tableName) return undefined;
  return { connectionId: props.connectionId, database, schema: meta.schema ?? props.schema, catalog: meta.catalog, tableName: meta.tableName };
});
const hasSavedTableQueryDefaults = ref(false);
const canSaveTableQueryDefaults = computed(() => !gridSurfaceBusy.value && !props.result.execution_error && !hasPendingConditionInputs() && !!(currentWhereInput() || (dataGridOrderByVisible.value && effectiveOrderBy())));

function refreshTableQueryDefaults() {
  const scope = tableQueryDefaultsScope.value;
  hasSavedTableQueryDefaults.value = !!scope && !!loadTableDataQueryDefaults(scope);
}

watch(tableQueryDefaultsScope, refreshTableQueryDefaults, { immediate: true });

function saveCurrentTableQueryDefaults() {
  const scope = tableQueryDefaultsScope.value;
  if (!scope || !canSaveTableQueryDefaults.value) return;
  if (!saveTableDataQueryDefaults(scope, { whereInput: currentWhereInput(), orderBy: dataGridOrderByVisible.value ? effectiveOrderBy() : undefined })) {
    toast(t("grid.tableQueryDefaultsSaveFailed"));
    return;
  }
  refreshTableQueryDefaults();
}

function clearSavedTableQueryDefaults() {
  const scope = tableQueryDefaultsScope.value;
  if (!scope) return;
  removeTableDataQueryDefaults(scope);
  refreshTableQueryDefaults();
}

function effectiveOrderBy(): string | undefined {
  const columnOrderBy = localSortMode.value === "database" && sortCol.value ? `${queryColumnRef(sortCol.value)} ${sortDir.value.toUpperCase()}` : undefined;
  if (!dataGridOrderByVisible.value) {
    return columnOrderBy;
  }
  // 列头排序会被导入结构化排序（orderByInput 随之清空），此时列头状态只是显式
  // 排序的镜像。把它当兜底而不是第三个来源，否则同一列会拼接两次（#16782/#16758）。
  return combineDataGridOrderByInputs(orderByInput.value, appliedStructuredOrderByInput.value) ?? columnOrderBy;
}

function emitPaginate(offset: number, limit: number, maxRowsOverride = localQueryResultMaxRowsOverride.value) {
  if (maxRowsOverride !== undefined) {
    emit("paginate", offset, limit, currentWhereInput(), effectiveOrderBy(), undefined, maxRowsOverride);
  } else {
    emit("paginate", offset, limit, currentWhereInput(), effectiveOrderBy());
  }
}

function executeServerPageJump(targetPage: number, updateCurrentPage = false) {
  if (paginationBlocked.value) return;
  const offset = (targetPage - 1) * effectivePageSize.value;
  if (!Number.isSafeInteger(offset)) {
    return;
  }
  if (updateCurrentPage) {
    currentPage.value = targetPage;
  }
  resetGridVerticalScroll(true);
  emitPaginate(offset, pageSize.value);
}

function requestServerPageJump(targetPage: number, updateCurrentPage = false) {
  const usesElasticsearchCursor = isResultsContext.value && (resolvedDatabaseType.value === "elasticsearch" || resolvedDatabaseType.value === "easysearch");
  const requestCount = elasticsearchCursorPageJumpRequestCount(currentPage.value, targetPage);
  if (usesElasticsearchCursor && requestCount >= ELASTICSEARCH_PAGE_JUMP_WARNING_REQUESTS) {
    pendingEsDeepPageJump.value = { targetPage, requestCount, updateCurrentPage };
    esDeepPageJumpConfirmOpen.value = true;
    return;
  }

  executeServerPageJump(targetPage, updateCurrentPage);
}

function confirmEsDeepPageJump() {
  const pending = pendingEsDeepPageJump.value;
  if (!pending) {
    return;
  }
  pendingEsDeepPageJump.value = undefined;
  esDeepPageJumpConfirmOpen.value = false;
  executeServerPageJump(pending.targetPage, pending.updateCurrentPage);
}

watch(
  () => [props.countSql ?? "", props.tableMeta?.schema ?? "", props.tableMeta?.tableName ?? "", currentWhereInput() ?? "", props.database ?? "", props.connectionId ?? ""],
  (values, previousValues) => {
    if (!didDataGridInfiniteScrollContextChange(values, previousValues)) return;
    invalidateManualTotalRowCount();
  },
  { flush: "sync" },
);

function syncOrderByInputWithSort(column: string | null, direction: "asc" | "desc" | null) {
  const nextOrderByInput = column && direction ? `${queryColumnRef(column)} ${direction.toUpperCase()}` : "";
  setDisplayedOrderByInput(nextOrderByInput);
}

watch(
  () => [props.sortColumn, props.sortColumnIndex, props.sortDirection, props.sortMode] as const,
  ([column, columnIndex, direction, mode], previous) => {
    const previousOrderWasControlled = (previous?.[3] ?? "database") === "database" && simpleDataGridOrderByMatchesSort(displayedOrderByInput.value, previous?.[0], previous?.[2]);
    const isControlledSort = !!column && !!direction;
    if (!isControlledSort && !previousOrderWasControlled && combineDataGridOrderByInputs(orderByInput.value, appliedStructuredOrderByInput.value)) return;
    setSort(column && direction ? column : null, typeof columnIndex === "number" && direction ? columnIndex : null, direction ?? "asc", mode ?? "database");
    if (isControlledSort && localSortMode.value === "database") {
      const first = parseDataGridOrderByInput(displayedOrderByInput.value, filterBuilderColumnOptions.value, resolvedDatabaseType.value)?.[0];
      if (!canShowWhereSearch.value || first?.columnName !== column || first?.direction !== direction) syncOrderByInputWithSort(sortCol.value, sortDir.value);
    } else if (previousOrderWasControlled) {
      syncOrderByInputWithSort(null, null);
    }
  },
  { immediate: true },
);

function firstPage() {
  if (paginationBlocked.value || currentPage.value <= 1) return;
  currentPage.value = 1;
  lastInfiniteScrollPage = 0;
  resetGridVerticalScroll(true);
  emitPaginate(0, pageSize.value);
}
function prevPage() {
  if (currentPage.value <= 1) {
    return;
  }
  requestServerPageJump(currentPage.value - 1, true);
}
function nextPage() {
  if (paginationBlocked.value || !canGoNextPage.value) return;
  currentPage.value++;
  resetGridVerticalScroll(true);
  emitPaginate((currentPage.value - 1) * effectivePageSize.value, pageSize.value);
}

function jumpPage(page: number) {
  if (gridPaginationBusy.value || infiniteScrollEnabled.value || !Number.isSafeInteger(page) || page < 1) {
    return;
  }
  const targetPage = Math.min(page, maximumPage.value ?? page);
  if (targetPage === currentPage.value || allRowsLoaded.value) {
    return;
  }
  requestServerPageJump(targetPage);
}

function infiniteScrollNextPage() {
  if (paginationBlocked.value || infiniteScrollLoading.value || props.loading) return;
  if (!canFetchNextInfiniteScrollSegment.value) {
    infiniteScrollAllLoaded = true;
    return;
  }
  const nextOffset = props.result.rows.length;
  const remainingRows = infiniteScrollMaxRows.value - nextOffset;
  if (remainingRows <= 0) return;
  const nextLimit = Math.min(effectivePageSize.value, remainingRows);
  const nextPageNum = currentPage.value + 1;
  // Stop if we already know all data is loaded
  if (infiniteScrollAllLoaded) return;
  infiniteScrollLoading.value = true;
  isInfiniteScrollPaginating.value = true;
  infiniteScrollRequestedOffset = nextOffset;
  infiniteScrollRequestedLimit = nextLimit;
  currentPage.value = nextPageNum;
  // Fetch only the missing segment. Re-reading offset 0 grows transfer and replaces
  // row identities, which would invalidate pending edits while the user scrolls.
  emit("paginate", nextOffset, nextLimit, currentWhereInput(), effectiveOrderBy());
}

function selectAndRevealLastLoadedRow() {
  nextTick(() => {
    let rowIndex = displayRowCount.value - 1;
    while (rowIndex >= 0 && !("sourceIndex" in displayRowModel.value.at(rowIndex)!)) rowIndex--;
    if (rowIndex < 0 || !transposeIncludesRow(displayRowModel.value.idAt(rowIndex)!)) return;
    selectRow(rowIndex);
    if (showTranspose.value) {
      transposeRowIndex.value = rowIndex;
      nextTick(() => scrollTransposeRecordIntoView(rowIndex, "nearest"));
      return;
    }

    const rowHeight = gridRowHeight.value;
    const expectedRowBottom = (rowIndex + 1) * rowHeight;
    let remainingFrames = 12;
    const revealWhenReady = () => {
      const scroller = gridScrollerElement();
      if (scroller) {
        if (useCanvasGridRows.value) scrollCanvasRowIntoView(rowIndex, "end");
        else scrollDomRowIntoView(rowIndex, "end");
        const expectedScrollTop = Math.max(0, expectedRowBottom - scroller.clientHeight);
        const currentVirtualScrollTop = useCanvasGridRows.value ? canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight) : scroller.scrollTop;
        if (currentVirtualScrollTop >= expectedScrollTop - 1) return;
      }
      remainingFrames--;
      if (remainingFrames > 0) requestAnimationFrame(revealWhenReady);
    };
    requestAnimationFrame(revealWhenReady);
  });
}

// SQL-page counts can come from another session. Explicit load-all must
// observe exhaustion on the original execution path, even at a cached total.
const loadsSqlPages = computed(() => isResultsContext.value && !!props.pageSql);
// Without a live cursor, fetching the tail runs the query again. Rows can
// cross the page boundary, so load-all must replace the entire prefix.
const sqlLoadAllNeedsReload = computed(() => loadsSqlPages.value && !(props.result.has_more && props.result.session_id));
const sqlPageExhausted = computed(() => {
  if (typeof props.result.page_has_more === "boolean") return !props.result.page_has_more;
  if (props.result.truncated === true) return false;
  return hasShortDataGridSqlPage({
    rowCount: props.result.rows.length,
    pageOffset: props.pageOffset,
    pageLimit: props.pageLimit,
    executedPageOffset: props.executedPageOffset,
    executedPageLimit: props.executedPageLimit,
  });
});
// The SQL planner can clamp a reload to the per-request cap. A full page
// without a cursor can still have a next page, even when has_more is false.
const sqlLoadAllCapped = computed(() => sqlLoadAllNeedsReload.value && !sqlPageExhausted.value && props.result.rows.length >= infiniteScrollMaxRows.value);
function nextLoadAllSegment() {
  if (loadsSqlPages.value) {
    if (sqlPageExhausted.value) return null;
    const segment = dataGridLoadAllSegment(props.result.rows.length, infiniteScrollMaxRows.value, true);
    // Preserve the existing bulk load while more rows are expected; a
    // cached end only needs a normal page to probe the actual source.
    return segment && !canFetchNextInfiniteScrollSegment.value ? { offset: segment.offset, limit: Math.min(segment.limit, pageSize.value) } : segment;
  }
  const effectiveTotal = paginationTotalRowCount.value ?? displayedTotalRowCount.value;
  // The "no more rows" marker must gate a re-request even when the total is
  // unknown: re-fetching an exhausted result duplicated rows (#11321). The
  // marker also gets set by the result-row cap; a capped result is not
  // exhausted, and load-all is the only way past the cap (#10752).
  const canFetchMore = canStartDataGridLoadAll({
    hasMore: props.result.has_more,
    loadedRowCount: props.result.rows.length,
    pageSize: pageSize.value,
    totalRowCount: hasKnownPaginationTotalRowCount.value ? paginationTotalRowCount.value : undefined,
    exactTotal: totalRowCountIsExact.value ? effectiveTotal : undefined,
    allRowsLoaded: infiniteScrollAllLoaded,
    localResultComplete: allRowsLoaded.value,
    resultRowCap: infiniteScrollMaxRows.value,
  });
  const targetMaxRows = dataGridLoadAllInitialTarget(props.result.rows.length, infiniteScrollMaxRows.value, totalRowCountIsExact.value ? effectiveTotal : undefined);
  return dataGridLoadAllSegment(props.result.rows.length, targetMaxRows, canFetchMore);
}

function loadAllRowsAndGoToLast() {
  if (paginationBlocked.value || !props.loadAllRowsEnabled || gridSurfaceBusy.value || infiniteScrollLoading.value || props.result.rows.length === 0 || loadAllWouldDiscardEdits.value) return;
  // search_after cursor paging fetches page by page; a single giant append
  // against those cursors is untested, so ES/Easysearch grids keep the
  // reveal-only shortcut instead of loading everything.
  if (isResultsContext.value && (resolvedDatabaseType.value === "elasticsearch" || resolvedDatabaseType.value === "easysearch")) return;
  // A result sitting on a jumped-to page is a discrete window, not a
  // contiguous 0..rows.length prefix: continuing the run from rows.length
  // would splice rows starting at the wrong offset (issue #11940 — jumping
  // past the end left a stale page and "load all" then appended from that
  // stale boundary, corrupting the row set). "Load all" from here means
  // reloading every row from the first one in a single request.
  if (!loadAllRowsLoopActive && (props.pageOffset ?? 0) > 0) {
    const total = paginationTotalRowCount.value ?? displayedTotalRowCount.value;
    const reloadLimit = typeof total === "number" && Number.isFinite(total) && total > 0 ? total : infiniteScrollMaxRows.value;
    if (reloadLimit > LOAD_ALL_ROWS_CONFIRM_ROW_THRESHOLD) {
      pendingLoadAllRows.value = { remaining: reloadLimit, reloadFromFirstRow: true };
      loadAllRowsConfirmOpen.value = true;
      return;
    }
    startLoadAllRows({ offset: 0, limit: reloadLimit }, true);
    return;
  }
  const segment = nextLoadAllSegment();
  if (!segment) {
    loadAllRowsActive.value = !sqlLoadAllCapped.value;
    infiniteScrollAllLoaded = !sqlLoadAllCapped.value;
    selectAndRevealLastLoadedRow();
    return;
  }
  const knownTotal = paginationTotalRowCount.value ?? displayedTotalRowCount.value;
  const remaining = typeof knownTotal === "number" && Number.isFinite(knownTotal) && knownTotal >= props.result.rows.length ? knownTotal - props.result.rows.length : segment.limit;
  const reloadFromFirstRow = sqlLoadAllNeedsReload.value;
  if (remaining > LOAD_ALL_ROWS_CONFIRM_ROW_THRESHOLD) {
    pendingLoadAllRows.value = { remaining, reloadFromFirstRow };
    loadAllRowsConfirmOpen.value = true;
    return;
  }
  startLoadAllRows(reloadFromFirstRow ? { offset: 0, limit: infiniteScrollMaxRows.value } : segment, reloadFromFirstRow);
}

function startLoadAllRows(segment: { offset: number; limit: number }, reloadFromFirstRow = false) {
  if (paginationBlocked.value || (reloadFromFirstRow && loadAllWouldDiscardEdits.value)) return;
  loadAllRowsActive.value = true;
  loadAllRowsLoopActive = !reloadFromFirstRow;
  loadAllRowsReloadPending = reloadFromFirstRow;
  loadAllRowsReloadLimit = reloadFromFirstRow ? segment.limit : undefined;
  infiniteScrollAllLoaded = false;
  // A reload-from-first-row run replaces the page through the normal (non-
  // append) execution path; the append watcher must not treat it as one of
  // its own chunks.
  infiniteScrollLoadAllPending = !reloadFromFirstRow;
  infiniteScrollLoading.value = !reloadFromFirstRow;
  isInfiniteScrollPaginating.value = !reloadFromFirstRow;
  infiniteScrollRequestedOffset = reloadFromFirstRow ? undefined : segment.offset;
  infiniteScrollRequestedLimit = reloadFromFirstRow ? undefined : segment.limit;
  if (!reloadFromFirstRow) currentPage.value++;
  // A reload-from-first-row run replaces the discrete page with the full
  // result in one request (appendRequested=false); chunked runs append.
  emit("paginate", segment.offset, segment.limit, currentWhereInput(), effectiveOrderBy(), !reloadFromFirstRow);
}

// Continues an explicit "load all" run chunk by chunk until the server runs
// out of rows (a chunk returns fewer rows than requested) or an exact known
// total has been reached. Returns true when another chunk was dispatched.
// The per-request result-row cap bounds each chunk, never the run (#10752).
function finishOrContinueLoadAllRun(requestedOffset: number | undefined, requestedLimit: number | undefined): boolean {
  if (!loadAllRowsLoopActive) return false;
  const effectiveTotal = paginationTotalRowCount.value ?? displayedTotalRowCount.value;
  const canFetchMore = canStartDataGridLoadAll({
    hasMore: props.result.has_more,
    loadedRowCount: props.result.rows.length,
    pageSize: pageSize.value,
    totalRowCount: hasKnownPaginationTotalRowCount.value ? paginationTotalRowCount.value : undefined,
    exactTotal: totalRowCountIsExact.value ? effectiveTotal : undefined,
    allRowsLoaded: infiniteScrollAllLoaded,
    localResultComplete: allRowsLoaded.value,
    // The marker also gets set by the result-row cap; a capped result is not
    // exhausted, and load-all is the only way past the cap (#10752).
    resultRowCap: infiniteScrollMaxRows.value,
  });
  const nextSegment = loadsSqlPages.value
    ? nextLoadAllSegment()
    : canFetchMore
      ? dataGridLoadAllNextSegment({
          loadedRowCount: props.result.rows.length,
          requestedOffset: requestedOffset ?? props.result.rows.length,
          requestedLimit: requestedLimit ?? pageSize.value,
          totalRowCount: totalRowCountIsExact.value ? effectiveTotal : undefined,
        })
      : null;
  if (!nextSegment) {
    loadAllRowsLoopActive = false;
    infiniteScrollAllLoaded = true;
    selectAndRevealLastLoadedRow();
    return false;
  }
  startLoadAllRows(nextSegment);
  return true;
}

function confirmLoadAllRows() {
  const pending = pendingLoadAllRows.value;
  if (!pending) return;
  pendingLoadAllRows.value = undefined;
  loadAllRowsConfirmOpen.value = false;
  if (pending.reloadFromFirstRow) {
    if (sqlLoadAllNeedsReload.value && (props.pageOffset ?? 0) === 0) {
      startLoadAllRows({ offset: 0, limit: infiniteScrollMaxRows.value }, true);
      return;
    }
    const total = paginationTotalRowCount.value ?? displayedTotalRowCount.value;
    const reloadLimit = typeof total === "number" && Number.isFinite(total) && total > 0 ? total : infiniteScrollMaxRows.value;
    startLoadAllRows({ offset: 0, limit: reloadLimit }, true);
    return;
  }
  const segment = nextLoadAllSegment();
  if (segment) startLoadAllRows(segment);
}
function checkInfiniteScroll(scroller: HTMLElement) {
  if (paginationBlocked.value || !infiniteScrollEnabled.value || infiniteScrollLoading.value || props.loading) return;
  if (infiniteScrollAllLoaded) return;
  if (infiniteScrollCheckScheduled) return;
  infiniteScrollCheckScheduled = true;
  requestAnimationFrame(() => {
    infiniteScrollCheckScheduled = false;
    // Only trigger when near bottom AND page has changed since last trigger
    if (!paginationBlocked.value && isDataGridNearScrollBottom(scroller) && currentPage.value !== lastInfiniteScrollPage) {
      lastInfiniteScrollPage = currentPage.value;
      infiniteScrollNextPage();
    }
  });
}

function changePageSize(size: number, options?: { raiseQueryResultMaxRows?: boolean }) {
  const normalizedSize = normalizeResultPageSize(size);
  const maxRowsOverride = options?.raiseQueryResultMaxRows === true && pageSizePreference.value === "results" && configuredQueryResultMaxRows.value !== undefined && normalizedSize > configuredQueryResultMaxRows.value ? normalizedSize : undefined;
  localQueryResultMaxRowsOverride.value = maxRowsOverride;
  pageSize.value = normalizedSize;
  currentPage.value = 1;
  lastInfiniteScrollPage = 0;
  infiniteScrollAllLoaded = false;
  loadAllRowsActive.value = false;
  loadAllRowsLoopActive = false;
  loadAllRowsReloadPending = false;
  loadAllRowsReloadLimit = undefined;
  infiniteScrollPositions = new WeakMap();
  resetGridVerticalScroll(true);
  emitPaginate(0, normalizedSize, maxRowsOverride);
}

function setDefaultPageSize(size = pageSize.value, raiseQueryResultMaxRows = false) {
  settingsStore.updateEditorSettings(
    dataGridPageSizeSettingsPatch(pageSizePreference.value, size, {
      queryResultMaxRowsEnabled: settingsStore.editorSettings.queryResultMaxRowsEnabled,
      queryResultMaxRows: settingsStore.editorSettings.queryResultMaxRows,
      raiseQueryResultMaxRows,
    }),
  );
}

function applyCustomPageSizeAndSetDefault(raiseQueryResultMaxRows = false) {
  const normalizedSize = normalizeResultPageSize(customPageSizeInput.value, pageSize.value);
  setDefaultPageSize(normalizedSize, raiseQueryResultMaxRows);
  changePageSize(normalizedSize);
}

function applyCustomPageSizeAndSaveForTable() {
  const scope = tablePageSizeScope.value;
  if (!scope) return;
  applyCustomPageSize();
  if (saveTableOpenPageSize(scope, pageSize.value)) tableDefaultPageSize.value = pageSize.value;
}

function resetTableDefaultPageSize() {
  const scope = tablePageSizeScope.value;
  if (!scope) return;
  if (saveTableOpenPageSize(scope)) tableDefaultPageSize.value = undefined;
}

function applyCustomPageSize(raiseQueryResultMaxRows = false) {
  changePageSize(normalizeResultPageSize(customPageSizeInput.value, pageSize.value), { raiseQueryResultMaxRows });
}

function jumpToCountedLastPage(total: number) {
  const paginationTotal = resolveDataGridPaginationTotal({ paginationTotalRowCount: total, totalRowCountIsExact: true, maxRows: paginationMaxRows.value });
  if (paginationTotal === undefined || paginationTotal <= 0) {
    return;
  }
  const lastPageNum = Math.max(1, Math.ceil(paginationTotal / effectivePageSize.value));
  if (lastPageNum <= currentPage.value) {
    return;
  }
  // Do not bump currentPage before the new page loads — otherwise stale rows
  // briefly render with last-page indexes (e.g. 12001-13000) and flash a fake full page.
  requestServerPageJump(lastPageNum);
}

async function beginManualTotalRowCount(coversSurface = false): Promise<number | undefined> {
  if (manualTotalRowCountLoading.value) return undefined;
  const generation = manualTotalRowCountGeneration;
  manualTotalRowCountCoversSurface.value = coversSurface;
  manualTotalRowCountLoading.value = true;
  // Flush the button spinner (and the overlay for count-then-navigate flows) before the slow COUNT starts.
  await nextTick();
  return generation;
}

function finishManualTotalRowCount() {
  manualTotalRowCountLoading.value = false;
  manualTotalRowCountCoversSurface.value = false;
}

async function lastPage() {
  if (paginationBlocked.value || infiniteScrollEnabled.value || allRowsLoaded.value) return;
  // Navicat-style: always re-COUNT when jumping to the last page.
  if (props.countTotalRows) {
    const generation = await beginManualTotalRowCount(true);
    if (generation === undefined) return;
    try {
      if (generation !== manualTotalRowCountGeneration) return;
      const total = await props.countTotalRows();
      if (generation !== manualTotalRowCountGeneration) return;
      if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return;
      manualTotalRowCount.value = total;
      jumpToCountedLastPage(total);
      // Keep the busy overlay until the parent query loading flag can take over.
      await nextTick();
    } catch (e: any) {
      toast(
        t("grid.calculateTotalRowsFailed", {
          message: e?.message || String(e),
        }),
        5000,
      );
    } finally {
      finishManualTotalRowCount();
    }
    return;
  }
  if (props.connectionId && (props.countSql || canCountTableRows.value)) {
    const generation = await beginManualTotalRowCount(true);
    if (generation === undefined) return;
    try {
      if (generation !== manualTotalRowCountGeneration) return;
      const countTarget = await buildCurrentCountTarget();
      const sql = countTarget?.sql;
      if (!sql || generation !== manualTotalRowCountGeneration) return;
      const result = await api.executeQuery(props.connectionId, props.executionDatabase ?? props.database ?? "", sql, countTarget.schema, undefined, dataGridCountQueryOptions(connectionStore.getConfig(props.connectionId), settingsStore.editorSettings.globalQueryTimeoutSecs));
      if (generation !== manualTotalRowCountGeneration) return;
      if (isQueryExecutionErrorResult(result)) throw queryResultFailure(result);
      // InfluxQL aggregates return one count per field column with a leading time cell.
      const total = sumGridCountValues(result.rows?.[0]) ?? 0;
      if (!Number.isFinite(total) || total < 0) return;
      manualTotalRowCount.value = total;
      jumpToCountedLastPage(total);
      await nextTick();
    } catch (error) {
      if (generation === manualTotalRowCountGeneration) {
        toast(t("grid.calculateTotalRowsFailed", { message: translateBackendError(t, error) }), 5000);
      }
    } finally {
      finishManualTotalRowCount();
    }
    return;
  }
  if (hasKnownPaginationTotalRowCount.value) {
    jumpToCountedLastPage(paginationTotalRowCount.value ?? 0);
  }
}

function handleGridPaginationShortcut(event: KeyboardEvent): boolean {
  if (paginationBlocked.value || !props.paginationEnabled || gridPaginationBusy.value || infiniteScrollEnabled.value) return false;
  const shortcuts = settingsStore.editorSettings.shortcuts;
  let navigate: (() => void) | undefined;
  if (currentPage.value > 1 && isGoToFirstPageShortcut(event, shortcuts)) navigate = firstPage;
  else if (currentPage.value > 1 && isGoToPreviousPageShortcut(event, shortcuts)) navigate = prevPage;
  else if (canGoNextPage.value && isGoToNextPageShortcut(event, shortcuts)) navigate = nextPage;
  else if (canJumpLastPage.value && isGoToLastPageShortcut(event, shortcuts)) navigate = lastPage;
  if (!navigate) return false;
  event.preventDefault();
  event.stopPropagation();
  void navigate();
  return true;
}

async function buildCurrentCountTarget(): Promise<{ sql: string; schema?: string } | undefined> {
  if (props.countSql) return { sql: props.countSql, schema: props.schema };
  if (canCountTableRows.value && props.tableMeta) {
    const countHint = resolvedDatabaseType.value === "gaussdb" && props.connectionId ? gaussdbCountQueryDopHint(connectionStore.getConfig(props.connectionId)) : undefined;
    const sql = await buildDataGridCountSql({
      databaseType: props.databaseType,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
      catalog: props.tableMeta.catalog,
      database: props.tableMeta.database,
      schema: props.tableMeta.schema,
      tableName: props.tableMeta.tableName,
      whereInput: currentWhereInput(),
      countHint,
    });
    return {
      sql,
      schema: props.context === "table-data" ? undefined : (props.tableMeta.schema ?? props.schema),
    };
  }
  return undefined;
}

async function calculateTotalRowCount() {
  const generation = await beginManualTotalRowCount();
  if (generation === undefined) return;
  try {
    if (generation !== manualTotalRowCountGeneration) return;
    if (props.countTotalRows) {
      const total = await props.countTotalRows();
      if (generation !== manualTotalRowCountGeneration) return;
      if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
        manualTotalRowCount.value = total;
      }
      return;
    }
    if (!props.connectionId) return;
    const countTarget = await buildCurrentCountTarget();
    if (!countTarget?.sql || generation !== manualTotalRowCountGeneration) return;
    const result = await api.executeQuery(props.connectionId, props.executionDatabase ?? props.database ?? "", countTarget.sql, countTarget.schema, undefined, dataGridCountQueryOptions(connectionStore.getConfig(props.connectionId), settingsStore.editorSettings.globalQueryTimeoutSecs));
    if (generation !== manualTotalRowCountGeneration) return;
    if (isQueryExecutionErrorResult(result)) throw queryResultFailure(result);
    // InfluxQL returns zero rows when nothing matches instead of a count of 0.
    const total = sumGridCountValues(result.rows?.[0]) ?? 0;
    if (Number.isFinite(total) && total >= 0) {
      manualTotalRowCount.value = total;
    }
  } catch (e: any) {
    toast(t("grid.calculateTotalRowsFailed", { message: e?.message || String(e) }), 5000);
  } finally {
    finishManualTotalRowCount();
  }
}

// --- Editing (composable) ---

async function refreshSavedRows(request: SavedRowRefreshRequest): Promise<boolean> {
  const tableMeta = props.tableMeta;
  const connectionId = props.connectionId;
  if (!tableMeta || !connectionId) return false;
  if (connectionStore.getConfig(connectionId)?.db_type === "jdbc" && resolvedDatabaseType.value === "oracle" && tableMeta.columns.some((column) => /^(?:CLOB|BLOB)$/i.test(column.data_type.trim()))) return false;

  const planResult = buildDataGridSavedRowRefreshPlan({
    context: props.context,
    infiniteScroll: infiniteScrollEnabled.value,
    filterActive: !!currentWhereInput() || hasLocalColumnFilters.value,
    orderActive: !!effectiveOrderBy(),
    columns: request.columns,
    sourceColumns: props.sourceColumns,
    rows: request.rows,
    primaryKeys: tableMeta.primaryKeys,
    dirtyRows: request.dirtyRows,
  });
  if (!planResult.eligible || planResult.plan.sourceIndexes.length === 0) return false;

  const identityConditions: string[] = [];
  for (const sourceIndex of planResult.plan.sourceIndexes) {
    const row = request.rows[sourceIndex];
    if (!row) return false;
    const conditions: string[] = [];
    for (let identityIndex = 0; identityIndex < planResult.plan.identityColumns.length; identityIndex++) {
      const columnName = planResult.plan.identityColumns[identityIndex]!;
      const value = row[planResult.plan.identityColumnIndexes[identityIndex]!] ?? null;
      const condition = await buildDataGridContextFilterCondition({
        databaseType: resolvedDatabaseType.value,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(connectionId),
        compatibilityMode: resolvedDatabaseType.value === "kingbase" ? connectionStore.getConfig(connectionId)?.database_info?.compatibilityMode : undefined,
        columnName,
        columnInfo: tableMeta.columns.find((column) => column.name.toLocaleLowerCase() === columnName.toLocaleLowerCase()),
        mode: value === null ? "is-null" : "equals",
        value,
      });
      if (!condition) return false;
      conditions.push(`(${condition})`);
    }
    identityConditions.push(`(${conditions.join(" AND ")})`);
  }

  const largeValuePreviewOptions = tableDataLargeValuePreviewOptions(resolvedDatabaseType.value, tableMeta.columns, tableMeta.primaryKeys, pageSize.value);
  const sql = await buildTableSelectSql({
    databaseType: resolvedDatabaseType.value,
    driverProfile: connectionStore.getConfig(connectionId)?.driver_profile,
    serverVersion: connectionStore.getConfig(connectionId)?.database_info?.productVersion,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(connectionId),
    catalog: tableMeta.catalog,
    database: tableMeta.database,
    schema: tableMeta.schema,
    tableName: tableMeta.tableName,
    tableType: tableMeta.tableType,
    columns: tableMeta.columns.map((column) => column.name),
    includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
    primaryKeys: tableMeta.primaryKeys,
    ...largeValuePreviewOptions,
    whereInput: identityConditions.join(" OR "),
    limit: planResult.plan.sourceIndexes.length + 1,
    includeRowId:
      shouldIncludeSyntheticRowId(resolvedDatabaseType.value, tableMeta.primaryKeys, tableMeta.tableType, tableMeta.accessMethod) &&
      !(props.connectionId && rowIdLocatorUnsupported(props.connectionId, rowIdLocatorTableKey(props.connectionId, tableMeta.database, tableMeta.schema, tableMeta.catalog, tableMeta.tableName))) &&
      !postgresTupleLocatorUnsupportedEngine(props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined),
  });
  if (!request.isCurrent()) return false;
  const refreshed = await executeDataGridSavedRowRefreshQuery(api, {
    connectionId,
    database: props.executionDatabase ?? props.database ?? "",
    schema: tableMeta.schema ?? props.schema,
    sql,
    rowLimit: planResult.plan.sourceIndexes.length + 1,
    primaryKeys: tableMeta.primaryKeys,
    largeValuePreview: "largeValuePreviewSize" in largeValuePreviewOptions,
  });
  if (!refreshed || !request.isCurrent()) return false;
  const patches = dataGridSavedRowRefreshPatches(planResult.plan, request.columns, props.sourceColumns, refreshed.columns, refreshed.rows);
  if (!patches) return false;

  const refreshedSourceIndexes = new Set(patches.map((patch) => patch.sourceIndex));
  for (const patch of patches) props.result.rows[patch.sourceIndex] = patch.row;
  if (props.result.large_value_cells || refreshed.large_value_cells) {
    props.result.large_value_cells = [
      ...(props.result.large_value_cells ?? []).filter((cell) => !refreshedSourceIndexes.has(cell.row_index)),
      ...patches.flatMap((patch) => (refreshed.large_value_cells ?? []).filter((cell) => cell.row_index === patch.refreshedRowIndex).map((cell) => ({ ...cell, row_index: patch.sourceIndex }))),
    ];
  }
  if (props.result.spatial_values || refreshed.spatial_values) {
    props.result.spatial_values ??= props.result.rows.map(() => []);
    for (const patch of patches) props.result.spatial_values[patch.sourceIndex] = [...(refreshed.spatial_values?.[patch.refreshedRowIndex] ?? [])];
  }
  clearCellFormatCache();
  scheduleCanvasDraw();
  return true;
}

// Non-transactional or specialized mutations can require a final review of the
// exact statements after changes have been staged. Salesforce and guarded
// InfluxDB 1.x deletion share the promise-backed dialog state below.
const {
  open: saveConfirmOpen,
  updates: saveConfirmUpdates,
  inserts: saveConfirmInserts,
  deletes: saveConfirmDeletes,
  total: saveConfirmTotal,
  targetLabel: saveConfirmTarget,
  statements: saveConfirmStatements,
  request: requestDataGridSaveConfirmation,
  confirm: confirmDataGridSave,
} = useDataGridSaveConfirmation();
const isSalesforceGrid = computed(() => resolvedDatabaseType.value === "salesforce");
const isInfluxDbV1DeleteGrid = computed(() => props.customSaveHandler?.confirmation === "influxdb-v1-delete");
const salesforceIdentity = computed(() => (isSalesforceGrid.value && props.connectionId ? connectionStore.salesforceCurrentUser(props.connectionId) : null));
const salesforceIdentityLabel = computed(() => {
  const identity = salesforceIdentity.value;
  if (!identity) return "";
  return identity.username || identity.name || identity.email;
});
const salesforceSaveConfirmSummary = computed(() => {
  const parts: string[] = [];
  if (saveConfirmUpdates.value > 0) parts.push(t("grid.salesforceSaveUpdates", { count: saveConfirmUpdates.value }));
  if (saveConfirmInserts.value > 0) parts.push(t("grid.salesforceSaveInserts", { count: saveConfirmInserts.value }));
  if (saveConfirmDeletes.value > 0) parts.push(t("grid.salesforceSaveDeletes", { count: saveConfirmDeletes.value }));
  return parts.join(" · ");
});
// The save dialog names the profile alongside the user: writability comes from
// the profile's FLS plus record sharing, not from the admin flag alone.
const salesforceIdentityProfile = computed(() => {
  const profileName = salesforceIdentity.value?.profileName;
  return profileName ? t("grid.salesforceSaveProfile", { name: profileName }) : t("toolbar.salesforceIdentityUnknownProfile");
});
const salesforceSaveConfirmDetails = computed(() => {
  const lines = [salesforceSaveConfirmSummary.value, t("grid.salesforceSaveTarget", { object: saveConfirmTarget.value || t("grid.salesforceSaveUnknownObject") })];
  if (salesforceIdentity.value) {
    const identity = { user: salesforceIdentityLabel.value, profile: salesforceIdentityProfile.value };
    if (salesforceIdentity.value.isAdmin === true) lines.push(t("grid.salesforceSaveAdminIdentity", identity));
    else if (salesforceIdentity.value.isAdmin === false) lines.push(t("grid.salesforceSaveNonAdminIdentity", identity));
    else lines.push(t("grid.salesforceSaveUnknownRights", identity));
  }
  return lines.filter((line) => !!line).join("\n");
});
const saveConfirmSql = computed(() => saveConfirmStatements.value.join("\n"));
const saveConfirmTitle = computed(() => (isInfluxDbV1DeleteGrid.value ? t("grid.influxDeleteConfirmTitle") : t("grid.salesforceSaveConfirmTitle")));
const saveConfirmMessage = computed(() => (isInfluxDbV1DeleteGrid.value ? t("grid.influxDeleteConfirmMessage", { count: saveConfirmDeletes.value }) : t("grid.salesforceSaveConfirmMessage", { count: saveConfirmTotal.value })));
const saveConfirmDetails = computed(() => (isInfluxDbV1DeleteGrid.value ? t("grid.influxDeleteTarget", { measurement: saveConfirmTarget.value || "—" }) : salesforceSaveConfirmDetails.value));
const saveConfirmLabel = computed(() => (isInfluxDbV1DeleteGrid.value ? t("grid.influxDeleteConfirm") : t("grid.salesforceSaveConfirm")));
watch(saveConfirmOpen, (isOpen) => {
  if (!isOpen || !isSalesforceGrid.value || !props.connectionId) return;
  void connectionStore.loadSalesforceCurrentUser(props.connectionId);
});

let resyncDetailEditOnDiscard: (() => void) | undefined;

const editor = useDataGridEditor({
  result: computed(() => props.result),
  editable: computed(() => effectiveEditable.value),
  databaseType: computed(() => props.databaseType),
  connectionId: computed(() => props.connectionId),
  database: computed(() => props.executionDatabase ?? props.database),
  tableMeta: computed(() => props.tableMeta),
  sourceColumns: computed(() => props.sourceColumns),
  joinedWriteTargets: computed(() => props.joinedWriteTargets),
  readonlyColumnIndexes: computed(() => mergeOpaqueReadonlyColumnIndexes(props.readonlyColumnIndexes, allColumnTypes.value)),
  canEditExistingRows,
  onExecuteSql: computed(() => props.onExecuteSql),
  customSaveHandler: computed(() => props.customSaveHandler),
  manualTransactionSessionId: computed(() => props.manualTransactionSessionId),
  ensureManualTransactionSession: computed(() => props.ensureManualTransactionSession),
  onManualTransactionMutation: () => props.onManualTransactionMutation?.(),
  onSaveConflict: (message) => toast(message, 5000),
  onAdoptedSaveCompleted: () => toast(t("grid.saveCompleted"), 3000),
  hasPendingEditorDraft: () => hasPendingDataEditorDraft.value,
  onChangesDiscarded: () => resyncDetailEditOnDiscard?.(),
  sql: computed(() => props.sql),
  searchText,
  whereFilterInput,
  currentWhereInput: computed(() => currentWhereInput()),
  orderByInput: computed(() => effectiveOrderBy() ?? ""),
  rowStatusFilter,
  dataGridQuickEntryEnabled: computed(() => settingsStore.editorSettings.dataGridQuickEntry),
  confirmDangerousRowDeletion: computed(() => settingsStore.editorSettings.confirmDangerousSqlExecution),
  confirmSaveRequest: computed(() => (isSalesforceGrid.value || isInfluxDbV1DeleteGrid.value ? requestDataGridSaveConfirmation : undefined)),
  includeDatabaseNameInSaveSql: computed(() => settingsStore.editorSettings.generateSqlIncludeDatabaseName),
  initialEditColumn: firstVisibleColumnIndex,
  cellEditorText: cellEditorTextForValue,
  normalizeEditorInput: (value) => (usesMongoDocumentGridValues.value ? mongoDocumentGridInputValue(value) : value),
  getRowItem,
  pageSize,
  currentPage,
  cacheKey: computed(() => props.pendingStateKey ?? props.cacheKey),
  // A save outlives a tab switch that unmounts this grid, so it is tracked by
  // tab and result payload rather than by component instance (#13226).
  tabId: computed(() => props.tabId),
  resultViewGeneration: computed(() => props.viewGeneration),
  onResultPayloadMutated: () => queryStore.invalidateResultEstimateForPayload(props.result),
  refreshSavedRows,
  prepareSaveBaseline: async (changes) => {
    await largeValueRuntime?.prepareSaveBaseline(changes);
  },
  onCellValueChanged: (rowId, columnIndex) => largeValueRuntime?.invalidateVisibleLargeValuePreviewCell(rowId, columnIndex),
  prepareFullReload,
  emit,
});

const {
  editingCell,
  editValue,
  scrollerRef,
  dirtyRows,
  newRows,
  newRowMeta: editorNewRowMeta,
  deletedRows,
  quickEntryDraftRow,
  quickEntryDraftRowId,
  pendingChangesVersion,
  pendingChangeCount,
  hasPendingChanges,
  transactionActive,
  isSaving,
  adoptedSaveChangeCount,
  saveError,
  previewValidationMessage,
  useTransaction,
  beginBatch,
  commitBatch,
  exitTransaction,
  startEdit,
  commitEdit,
  commitEditAndMaybeAutoSave,
  commitEditFromBlur,
  applyCellValue,
  stageCellReplacements,
  restoreCellValue,
  restoreCellValues,
  restoreRowChanges,
  cancelUntouchedPendingRow,
  cancelEdit,
  onEditKeydown,
  addRowsInBatches: addEditorRowsInBatches,
  availableInsertRows,
  appendPastedRowsToNewRow,
  appendPastedRowsToNewRowInBatches,
  appendPastedRowsAsNewRows,
  appendPastedRowsAsNewRowsInBatches,
  cloneRow: cloneEditorRow,
  showDeleteRowConfirm,
  requestDeleteRow,
  confirmDeleteRow,
  restoreRow,
  restoreRows,
  pendingDeleteRowIds,
  requestDeleteRows,
  cloneRows: cloneEditorRows,
  saveChanges,
  executeConditionalUpdate,
  cancelConditionalUpdate,
  discardChanges,
  canUndoPendingChange,
  canRedoPendingChange,
  undoPendingChange,
  redoPendingChange,
  rowDataWithChanges,
  ensureQuickEntryDraftRow,
  isSavingNewRow,
  isConditionalUpdateActive,
  conditionalUpdateExecution,
  coerceCellValue,
  canEditColumn,
  clonedColumnClearPredicate,
  resetGridVerticalScroll,
  getResetScrollAfterResult,
  clearResetScrollAfterResult,
  cleanupFrames,
  recordScrollPosition,
  isPreviewLoading,
  previewChanges,
  isUntouchedNewRow,
} = editor;
getGridNewRows = () => newRows.value;
getGridRowData = rowDataWithChanges;
resetLocalFilterGridScroll = resetGridVerticalScroll;
const pendingQuickEntryDraftCellFocus = ref<{
  rowId: number;
  col: number;
} | null>(null);
const batchAppendPasteRowId = ref<number | null>(null);

const sqlPreviewMode = ref<"panel" | "dialog" | null>(null);
const previewSqlText = ref("");
const sqlPreviewPanelProps = computed(() => ({
  sql: previewSqlText.value,
  emptyMessage: previewValidationMessage.value || undefined,
  loading: isPreviewLoading.value,
  canUndo: canUndoPendingChange.value,
  canRedo: canRedoPendingChange.value,
  onUndo: undoGridChange,
  onRedo: redoGridChange,
  onClose: closeSqlPreview,
}));
const SQL_PREVIEW_DEFAULT_HEIGHT = 208;
const SQL_PREVIEW_MIN_HEIGHT = 120;
const SQL_PREVIEW_RESERVED_GRID_HEIGHT = 120;
const sqlPreviewHeight = ref(SQL_PREVIEW_DEFAULT_HEIGHT);
const isResizingSqlPreview = ref(false);
let sqlPreviewResizeStartY = 0;
let sqlPreviewResizeStartHeight = SQL_PREVIEW_DEFAULT_HEIGHT;
let sqlPreviewResizeObserver: ResizeObserver | null = null;

function clampSqlPreviewHeight(height: number) {
  const availableHeight = gridRef.value?.clientHeight;
  const maxHeight = availableHeight ? Math.max(SQL_PREVIEW_MIN_HEIGHT, availableHeight - SQL_PREVIEW_RESERVED_GRID_HEIGHT) : height;
  return Math.min(Math.max(height, SQL_PREVIEW_MIN_HEIGHT), maxHeight);
}

function onSqlPreviewResizeStart(event: PointerEvent) {
  if (event.button !== 0) return;
  isResizingSqlPreview.value = true;
  sqlPreviewResizeStartY = event.clientY;
  sqlPreviewResizeStartHeight = sqlPreviewHeight.value;
  beginPanelResize();
  document.body.classList.add("select-none", "cursor-row-resize");
  window.addEventListener("pointermove", onSqlPreviewResizeMove);
  window.addEventListener("pointerup", onSqlPreviewResizeEnd);
  window.addEventListener("pointercancel", onSqlPreviewResizeEnd);
}

function onSqlPreviewResizeMove(event: PointerEvent) {
  if (!isResizingSqlPreview.value) return;
  sqlPreviewHeight.value = clampSqlPreviewHeight(sqlPreviewResizeStartHeight + sqlPreviewResizeStartY - event.clientY);
}

function onSqlPreviewResizeEnd() {
  if (!isResizingSqlPreview.value) return;
  isResizingSqlPreview.value = false;
  document.body.classList.remove("select-none", "cursor-row-resize");
  window.removeEventListener("pointermove", onSqlPreviewResizeMove);
  window.removeEventListener("pointerup", onSqlPreviewResizeEnd);
  window.removeEventListener("pointercancel", onSqlPreviewResizeEnd);
  endPanelResize();
}

let previewRefreshTimer: ReturnType<typeof setTimeout> | null = null;

async function refreshPreviewSql() {
  if (!sqlPreviewMode.value) return;
  const stmts = await previewChanges();
  if (sqlPreviewMode.value) {
    previewSqlText.value = stmts.join("\n");
  }
}

function schedulePreviewRefresh() {
  if (!sqlPreviewMode.value) return;
  if (pendingChangeCount.value === 0) {
    // Keep the panel visible so undo/redo results are explicit in the SQL preview area.
    previewSqlText.value = "";
    return;
  }
  if (previewRefreshTimer) clearTimeout(previewRefreshTimer);
  previewRefreshTimer = setTimeout(() => {
    previewRefreshTimer = null;
    void refreshPreviewSql();
  }, 500);
}

async function openSqlPreview() {
  const lifecycle = gridClipboardLifecycle;
  const operation = dataGridResultLifecycle.beginOperation();
  const stmts = await previewChanges();
  if (!gridClipboardActive || lifecycle !== gridClipboardLifecycle || !dataGridResultLifecycle.isCurrent(operation)) return;
  previewSqlText.value = stmts.join("\n");
  if (stmts.length > 0 || previewValidationMessage.value) {
    sqlPreviewMode.value = settingsStore.editorSettings.dataGridSqlPreviewDialogDefault ? "dialog" : "panel";
  }
}

function closeSqlPreview() {
  onSqlPreviewResizeEnd();
  sqlPreviewMode.value = null;
  if (previewRefreshTimer) {
    clearTimeout(previewRefreshTimer);
    previewRefreshTimer = null;
  }
}

// #13237: the in-memory cell filter belongs to the logical result, not to the
// result object. Load-more appends publish a new object with the same
// generation, so keying the reset on the object dropped the filter (#13419).
watch(
  () => props.viewGeneration,
  () => {
    resultClientFilters.value = {};
  },
);
// Watch for edits — auto-refresh preview when panel is open
watch([pendingChangeCount, pendingChangesVersion], () => {
  schedulePreviewRefresh();
});

watch(
  pendingChangeCount,
  (count) => {
    if (props.context !== "table-data" || !props.cacheKey) return;
    const tab = queryStore.tabs.find((item) => item.id === props.cacheKey);
    if (tab?.mode === "data") tab.pendingDataChangeCount = count || undefined;
  },
  { immediate: true, flush: "sync" },
);

const saveActionMode = computed(() =>
  dataGridSaveActionMode({
    pendingChangeCount: pendingChangeCount.value,
    useTransaction: !!useTransaction.value,
  }),
);
const previewLabelKey = computed(() => dataGridPreviewLabelKey(resolvedDatabaseType.value));
const saveToolbarState = computed(() =>
  dataGridSaveToolbarState({
    editable: effectiveEditable.value,
    hasSaveTarget: hasDataGridSaveTarget.value,
    hasPendingChanges: hasPendingChanges.value,
    isSaving: isSaving.value,
  }),
);
const hasSearchBarSlot = computed(() => !!slots["search-bar"]);
const hasResultToolbarLeadingSlot = computed(() => !!slots["result-toolbar-leading"]);
const hasResultToolbarActionsSlot = computed(() => !!slots["result-toolbar-actions"]);
const resultStatisticsOpen = ref(false);
const canShowResultStatistics = computed(() => isResultsContext.value && hasResultToolbarActionsSlot.value && props.result.rows.length > 0 && props.result.columns.length > 0 && !props.result.execution_error && !props.result.server_message);
const virtualRowIdentifierScope = computed<VirtualRowIdentifierScope | undefined>(() => {
  if (!props.connectionId || !props.database || !props.tableMeta?.tableName) return undefined;
  const scope = {
    connectionId: props.connectionId,
    database: props.tableMeta.database ?? props.database,
    catalog: props.tableMeta.catalog,
    schema: props.tableMeta.schema,
    tableName: props.tableMeta.tableName,
  };
  return props.context === "table-data" ? tableDataVirtualRowIdentifierScope(connectionStore.getConfig(props.connectionId), scope) : scope;
});
const virtualRowIdentifierColumns = computed(() => props.tableMeta?.virtualPrimaryKeys ?? []);
const showVirtualRowIdentifierControl = computed(() => {
  if (!virtualRowIdentifierScope.value || !props.tableMeta?.columns.length || props.customSaveHandler) return false;
  return virtualRowIdentifierColumns.value.length > 0 || props.tableMeta.primaryKeys.length === 0;
});
const virtualRowIdentifierDisabled = computed(() => props.loading === true || isSaving.value || hasPendingChanges.value);

function applyVirtualRowIdentifier(columns: string[]) {
  const scope = virtualRowIdentifierScope.value;
  const tableColumns = props.tableMeta?.columns;
  if (!scope || !tableColumns || !saveVirtualRowIdentifier(scope, columns, tableColumns)) {
    toast(t("grid.virtualRowIdentifierSaveFailed"), 5000);
    return;
  }
  toast(t("grid.virtualRowIdentifierApplied"));
  void reloadTableData("row-identifier-change");
}

function clearVirtualRowIdentifier() {
  const scope = virtualRowIdentifierScope.value;
  if (!scope) return;
  removeVirtualRowIdentifier(scope);
  toast(t("grid.virtualRowIdentifierCleared"));
  void reloadTableData("row-identifier-change");
}
const quickEntryEnabled = computed(() => settingsStore.editorSettings.dataGridQuickEntry);
const showQuickEntryDraftRow = computed(() =>
  shouldShowQuickEntryDraftRow({
    editable: !!effectiveEditable.value,
    hasInsertTarget: hasDataGridInsertTarget.value,
    quickEntryEnabled: quickEntryEnabled.value,
    rowStatusFilter: rowStatusFilter.value,
    hasPendingChanges: hasPendingChanges.value,
  }),
);
const showDataGridTopbar = computed(
  () =>
    (useTransaction.value && !!effectiveEditable.value && hasDataGridSaveTarget.value) ||
    hasLocalColumnFilters.value ||
    canShowWhereSearch.value ||
    hasSearchBarSlot.value ||
    hasResultToolbarLeadingSlot.value ||
    hasResultToolbarActionsSlot.value ||
    showVirtualRowIdentifierControl.value ||
    showQueryEditReadOnlyBadge.value ||
    props.context !== "results" ||
    (!!effectiveEditable.value && hasDataGridSaveTarget.value) ||
    transactionActive.value ||
    saveToolbarState.value.showActions,
);

function canEditRowItem(item: RowItem | undefined): boolean {
  return !isConditionalUpdateActive.value && !!effectiveEditable.value && !!item && !item.isDeleted && (item.isNew || item.isDraft || canEditExistingRows.value);
}

function canEditCellItem(item: RowItem | undefined, columnIndex: number): boolean {
  if (!canEditRowItem(item) || !item || !canEditColumn(columnIndex)) return false;
  if (isOpaqueAggregateStateColumnType(allColumnTypes.value[columnIndex])) return false;
  if (!item.isNew && !item.isDraft && !canUpdateExistingRows.value) return false;
  if (isSavingNewRow(item)) return false;
  const column = props.result.columns[columnIndex] ?? "";
  if (customReadonlyColumns.value.has(column.toLowerCase())) return false;
  const sourceColumn = props.sourceColumns?.[columnIndex] ?? column;
  if (item?.isNew || item?.isDraft) {
    // A new Salesforce record cannot carry non-createable fields (Id, CreatedDate, …).
    if (isSalesforceNewRowReadonlyColumn(props.databaseType, sourceColumn, props.tableMeta?.columns ?? [])) return false;
  } else {
    if (props.databaseType === "spark" && props.tableMeta?.primaryKeys.some((key) => key.toLowerCase() === sourceColumn.toLowerCase())) return false;
    if (isClickHouseExistingRowReadonlyColumn(props.databaseType, sourceColumn, props.tableMeta?.primaryKeys ?? [], props.tableMeta?.columns ?? [])) return false;
    if (isTdengineExistingRowReadonlyColumn(props.databaseType, column, props.tableMeta?.columns ?? [])) return false;
    if (isSalesforceExistingRowReadonlyColumn(props.databaseType, sourceColumn, props.tableMeta?.primaryKeys ?? [], props.tableMeta?.columns ?? [])) return false;
  }
  return true;
}

function cellUsesExpandedEditor(rowId: number | undefined, columnIndex: number): boolean {
  return !!expandedCellEditor.value && expandedCellEditor.value.rowId === rowId && expandedCellEditor.value.col === columnIndex;
}

async function startCellEdit(rowId: number, columnIndex: number, expanded: boolean, initialValue?: string): Promise<boolean> {
  if (!(await hydrateLargeValueCell(rowId, columnIndex))) return false;
  closeReadonlyCellTextSelection();
  expandedCellEditor.value = expanded ? { rowId, col: columnIndex } : null;
  const item = getRowItem(rowId);
  startEdit(rowId, columnIndex, initialValue === undefined);
  const started = editingCell.value?.rowId === rowId && editingCell.value.col === columnIndex;
  if (!started) return false;
  cellEditUsesSelectionStyle.value = initialValue !== undefined;
  editValue.value = initialValue ?? (item ? inlineCellEditorText(item.data[columnIndex] ?? null, columnIndex) : editValue.value);
  return true;
}

async function startDomCellEdit(rowId: number, columnIndex: number, displayText: string, event: MouseEvent) {
  const target = event.currentTarget;
  if (!(await hydrateLargeValueCell(rowId, columnIndex))) return;
  const item = getRowItem(rowId);
  const editText = item ? cellEditorTextForValue(item.data[columnIndex], columnIndex) : displayText;
  await startCellEdit(
    rowId,
    columnIndex,
    cellEditContentNeedsExpandedEditor({
      displayText,
      editText,
      target,
    }),
  );
}

function readonlyTextCellMatches(rowId: number | undefined, columnIndex: number): boolean {
  return !!readonlyTextCell.value && readonlyTextCell.value.rowId === rowId && readonlyTextCell.value.col === columnIndex;
}

async function startReadonlyCellTextSelection(rowId: number, columnIndex: number, displayText: string, expanded: boolean) {
  if (!(await hydrateLargeValueCell(rowId, columnIndex))) return;
  const item = getRowItem(rowId);
  if (!item) return;
  const value = cellEditorTextForValue(item.data[columnIndex], columnIndex);
  readonlyTextCell.value = {
    rowId,
    col: columnIndex,
    value,
    expanded: expanded || value.includes("\n") || value.includes("\r") || value.length > displayText.length,
  };
}

function closeReadonlyCellTextSelection(restoreGridFocus = false) {
  readonlyTextCell.value = null;
  if (restoreGridFocus) nextTick(() => gridRef.value?.focus({ preventScroll: true }));
}

function escapeReadonlyCellTextSelection() {
  closeReadonlyCellTextSelection(true);
}

async function onDomCellDblClick(item: RowItem, actualColIdx: number, event: MouseEvent) {
  if (booleanCellsUseCheckbox.value && isBooleanGridCell(item, actualColIdx) && canEditCellItem(item, actualColIdx)) return;
  if (!canEditCellItem(item, actualColIdx)) {
    const displayText = formatCellCached(item.data[actualColIdx], actualColIdx);
    await startReadonlyCellTextSelection(item.id, actualColIdx, displayText, cellEditContentNeedsExpandedEditor({ displayText, editText: cellEditorTextForValue(item.data[actualColIdx], actualColIdx), target: event.currentTarget }));
    return;
  }
  await startDomCellEdit(item.id, actualColIdx, formatCellCached(item.data[actualColIdx], actualColIdx), event);
}

function cellEditContentNeedsExpandedEditor(options: { displayText: string; editText: string; target: EventTarget | null }): boolean {
  const text = options.editText || options.displayText;
  if (text.includes("\n") || text.includes("\r")) return true;
  if (text.length > options.displayText.length) return true;
  return cellTextOverflowsElement(options.displayText, options.target);
}

function cellEditorTextForValue(value: CellValue | undefined, columnIndex: number): string {
  if (usesMongoDocumentGridValues.value) {
    const documentGridText = mongoDocumentGridEditorText(value);
    if (documentGridText !== undefined) return documentGridText;
  }
  return dataGridCellEditorText({
    value: value ?? null,
    databaseType: resolvedDatabaseType.value,
    columnInfo: tableColumnForGridColumn(columnIndex) ?? resultColumnInfoForGridColumn(columnIndex),
  });
}

function cellTextOverflowsElement(text: string, target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const style = window.getComputedStyle(target);
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
  const paddingRight = Number.parseFloat(style.paddingRight) || 0;
  const availableWidth = Math.max(0, target.clientWidth - paddingLeft - paddingRight - 2);
  return measureCellTextWidth(text, style.font) > availableWidth;
}

function measureCellTextWidth(text: string, font: string): number {
  const canvas = activeCanvasSurface() ?? document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return 0;
  context.save();
  context.font = font;
  const width = context.measureText(text).width;
  context.restore();
  return width;
}

const cellTextWidthCache = new Map<string, number>();

function measureCellTextWidthCached(text: string, font: string): number {
  const key = `${font}|${text}`;
  let width = cellTextWidthCache.get(key);
  if (width === undefined) {
    width = measureCellTextWidth(text, font);
    if (cellTextWidthCache.size >= 200) cellTextWidthCache.clear();
    cellTextWidthCache.set(key, width);
  }
  return width;
}

function tableColumnForGridColumn(columnIndex: number): ColumnInfo | undefined {
  return tableColumnsByResultIndex.value[columnIndex];
}

const resultColumnInfoByIndex = computed(() =>
  props.result.column_types?.map((type) => {
    const dataType = type?.trim();
    return dataType ? { data_type: dataType } : undefined;
  }),
);

function resultColumnInfoForGridColumn(columnIndex: number): Pick<ColumnInfo, "data_type"> | undefined {
  return resultColumnInfoByIndex.value?.[columnIndex];
}

function filterColumnInfoForGridColumn(columnIndex: number, columnName: string): DataGridColumnInfo | undefined {
  const tableColumn = props.tableMeta?.columns.find((column) => column.name === columnName) ?? tableColumnForGridColumn(columnIndex);
  const resultType = props.result.column_types?.[columnIndex]?.trim();
  if (tableColumn) {
    return tableColumn.data_type.trim() || !resultType ? tableColumn : { ...tableColumn, data_type: resultType };
  }
  return resultType ? { name: columnName, data_type: resultType, is_nullable: true } : undefined;
}

function temporalEditorConfigForColumn(columnIndex: number): TemporalCellEditorConfig | undefined {
  if (resolvedDatabaseType.value === "iotdb") {
    const resultType = props.result.column_types?.[columnIndex];
    const tableType = tableColumnForGridColumn(columnIndex)?.data_type;
    if ((resultType ?? tableType)?.trim().toUpperCase().startsWith("TIMESTAMP")) {
      const precision = iotdbTimestampPrecision(resolvedDatabaseType.value, resultType);
      return precision ? { kind: "datetime", fractionPrecision: iotdbTimestampFractionDigits(precision) } : undefined;
    }
  }
  return temporalCellEditorConfig(tableColumnForGridColumn(columnIndex), props.databaseType);
}

function isIoTDBTimestampColumn(columnIndex: number): boolean {
  const columnType = props.result.column_types?.[columnIndex] ?? tableColumnForGridColumn(columnIndex)?.data_type;
  return !!iotdbTimestampPrecision(resolvedDatabaseType.value, columnType);
}

function inlineCellEditorText(value: CellValue, columnIndex: number): string {
  if (usesMongoDocumentGridValues.value) {
    const documentGridText = mongoDocumentGridEditorText(value);
    if (documentGridText !== undefined) return documentGridText;
  }
  const columnInfo = tableColumnForGridColumn(columnIndex) ?? resultColumnInfoForGridColumn(columnIndex);
  const columnType = props.result.column_types?.[columnIndex] ?? columnInfo?.data_type;
  return (
    formatIoTDBTimestampEditorValue(value, resolvedDatabaseType.value, columnType, resolvedConnectionConfig.value?.url_params) ??
    dataGridCellEditorText({
      value,
      databaseType: resolvedDatabaseType.value,
      columnInfo,
    })
  );
}

function normalizeTemporalCellEditorValue(value: string, columnIndex: number): string {
  if (!isIoTDBTimestampColumn(columnIndex)) return value;
  const columnType = props.result.column_types?.[columnIndex] ?? tableColumnForGridColumn(columnIndex)?.data_type;
  const timestamp = parseIoTDBTimestampEditorValue(value, resolvedDatabaseType.value, columnType, resolvedConnectionConfig.value?.url_params);
  if (timestamp === null) return "NULL";
  if (timestamp === undefined) return value;
  return formatIoTDBTimestampEditorValue(timestamp, resolvedDatabaseType.value, columnType, resolvedConnectionConfig.value?.url_params) ?? value;
}

function enumValuesForGridColumn(columnIndex: number): string[] {
  return tableColumnForGridColumn(columnIndex)?.enum_values ?? [];
}

function isEnumGridColumn(columnIndex: number): boolean {
  return (tableColumnForGridColumn(columnIndex)?.enum_values?.length ?? 0) > 0;
}

function isEnumGridColumnNullable(columnIndex: number): boolean {
  return tableColumnForGridColumn(columnIndex)?.is_nullable ?? false;
}

function isGridCellInitialNull(rowId: number | undefined, columnIndex: number): boolean {
  if (rowId === undefined) return false;
  return getRowItem(rowId)?.data[columnIndex] === null;
}

const booleanGridColumns = computed(() =>
  props.result.columns.map((_, columnIndex) => {
    const columnInfo = tableColumnsByResultIndex.value[columnIndex] ?? resultColumnInfoForGridColumn(columnIndex);
    return isBooleanColumnType(columnInfo?.data_type, props.databaseType);
  }),
);

function isBooleanGridColumn(columnIndex: number): boolean {
  return booleanGridColumns.value[columnIndex] === true;
}

function isBooleanGridCell(item: RowItem | undefined, columnIndex: number): boolean {
  return !!item && isBooleanGridColumn(columnIndex) && isBooleanCellValue(item.data[columnIndex]);
}

function isBooleanGridColumnNullable(columnIndex: number): boolean {
  return tableColumnForGridColumn(columnIndex)?.is_nullable ?? true;
}

const booleanEditorModelValue = computed({
  get: () => booleanCellEditorValue(editValue.value),
  set: (value: string) => {
    editValue.value = value;
  },
});

function booleanCellChecked(value: unknown): boolean {
  return normalizeBooleanCellValue(value) === true;
}

function cycleBooleanGridCell(item: RowItem | undefined, actualColIdx: number, event?: MouseEvent) {
  if (!item || !isBooleanGridCell(item, actualColIdx) || !canEditCellItem(item, actualColIdx)) return;
  event?.stopPropagation();
  const next = nextBooleanCellValue(item.data[actualColIdx], isBooleanGridColumnNullable(actualColIdx));
  applyCellValue(item.id, actualColIdx, next === null ? null : next ? "true" : "false");
}

function cellEditInputModeForColumn(columnIndex: number): "decimal" | "numeric" | undefined {
  const dataType = normalizedColumnDataType(tableColumnForGridColumn(columnIndex));
  if (isIntegerColumnType(dataType)) return "numeric";
  if (isDecimalColumnType(dataType)) return "decimal";
  return undefined;
}

function normalizedColumnDataType(column: ColumnInfo | undefined): string {
  return (column?.data_type ?? "").trim().toLowerCase();
}

function isIntegerColumnType(dataType: string): boolean {
  return /^(tinyint|smallint|mediumint|int|integer|bigint|serial|smallserial|bigserial|int2|int4|int8|uint|uint8|uint16|uint32|uint64)\b/.test(dataType);
}

function isDecimalColumnType(dataType: string): boolean {
  return /^(decimal|numeric|number|float|double|real|money|smallmoney|dec|fixed)\b/.test(dataType);
}

function canDeleteRowItem(item: RowItem | undefined): boolean {
  if (!item) return false;
  if (!item.isNew && canUseKeylessRowPredicate(props.databaseType, props.tableMeta?.primaryKeys ?? []) && hasUnsafeOpaqueAggregateStatePredicate(allColumnTypes.value, item.data)) return false;
  const canDelete = canDeleteGridRowItem({
    editable: !!effectiveEditable.value && canDeleteRows.value,
    isDraft: !!item.isDraft,
    isDeleted: item.isDeleted,
    isNew: item.isNew,
    canEditExistingRows: canEditExistingRows.value && canDeleteExistingRows.value,
    isSavingNewRow: isSavingNewRow(item),
  });
  if (!canDelete || item.isNew || !props.customSaveHandler?.canDeleteRow) return canDelete;
  return item.sourceIndex !== undefined && props.customSaveHandler.canDeleteRow(item.sourceIndex, item.data);
}

function resetInfiniteScrollState() {
  currentPage.value = 1;
  lastInfiniteScrollPage = 0;
  infiniteScrollAllLoaded = false;
  infiniteScrollRequestedOffset = undefined;
  infiniteScrollRequestedLimit = undefined;
  isInfiniteScrollPaginating.value = false;
  infiniteScrollLoading.value = false;
  infiniteScrollLoadAllPending = false;
  loadAllRowsActive.value = false;
  loadAllRowsLoopActive = false;
  loadAllRowsReloadPending = false;
  loadAllRowsReloadLimit = undefined;
  infiniteScrollPositions = new WeakMap();
  resetGridVerticalScroll(true);
}

function prepareFullReload() {
  // Counts belong to the previous data snapshot; paging can reuse them, but
  // refresh/rollback must also reject any pending COUNT from that snapshot.
  invalidateManualTotalRowCount();
  const viewportAnchor = captureViewportAnchorForRefresh();
  if (infiniteScrollEnabled.value || loadAllRowsActive.value) {
    resetInfiniteScrollState();
  }
  const selection = captureCurrentSelectionForRefresh();
  preservedSelectionOnNextResult = selection ? { selection, sourceResult: props.result } : null;
  preservedViewportAnchorOnNextResult = viewportAnchor ? { anchor: viewportAnchor, sourceResult: props.result } : null;
  preservedDetailsOnNextResult = captureDetailsForRefresh();
  preserveTransposeForRefresh();
  isRefreshingData.value = true;
  beginDataGridNativeSelectionBlock(dataGridNativeSelectionBlockOwner);
}

async function onToolbarRefresh() {
  if (props.databaseActionsDisabled) return;
  if (typedWhereDraft.value) {
    beginStructuredFilterApply();
    commitTypedWhereDraft();
  }
  await reloadTableData("refresh");
}

async function reloadTableData(intent: DataGridReloadIntent) {
  if (props.databaseActionsDisabled) return;
  const currentResultTab = props.context === "results" && props.tabId ? queryStore.tabs.find((candidate) => candidate.id === props.tabId) : undefined;
  const groupPendingState = currentResultTab?.mode === "query" ? tabResultGroupPendingChangesState(currentResultTab) : undefined;
  if (intent === "auto-refresh" && (isSaving.value || props.loading || hasPendingChanges.value || hasPendingDataEditorDraft.value || groupPendingState !== undefined)) {
    return;
  }
  const deferReloadPreparation = (intent === "refresh" || intent === "row-identifier-change") && currentResultTab?.mode === "query" && (currentResultTab.results?.length ?? 0) > 1 && groupPendingState !== undefined;
  if (deferReloadPreparation) {
    // Whole-group refresh goes through the shared pending-changes guard first,
    // so avoid arming the busy overlay or discarding local transaction state
    // before the user confirms replacement.
    emit("reload", props.sql, searchText.value, currentWhereInput(), effectiveOrderBy(), pageSize.value, hasPendingConditionInputs() ? 0 : (currentPage.value - 1) * pageSize.value, intent);
    return;
  }
  if (transactionActive.value) {
    discardChanges();
  }
  const resetToFirstPage = hasPendingConditionInputs();
  if (resetToFirstPage) {
    currentPage.value = 1;
    resetGridVerticalScroll(true);
  }
  markConditionInputsApplied();
  prepareFullReload();
  emit("reload", props.sql, searchText.value, currentWhereInput(), effectiveOrderBy(), pageSize.value, resetToFirstPage ? 0 : (currentPage.value - 1) * pageSize.value, intent);
}

function setAutoRefreshInterval(seconds: number) {
  autoRefresh.setIntervalSeconds(seconds);
}

function toggleAutoRefresh() {
  autoRefresh.toggle();
}

async function onToolbarCommit() {
  await saveChanges();
}

function onToolbarRollback() {
  if (props.databaseActionsDisabled) return;
  discardChanges();
  prepareFullReload();
  emit("reload", props.sql, searchText.value, currentWhereInput(), effectiveOrderBy(), pageSize.value, (currentPage.value - 1) * pageSize.value);
}

function addRow() {
  if (!canInsertRows.value) return;
  insertRows(1, insertPosition.value);
}

const refreshToolbarCapability = computed<DataGridToolbarActionCapability>(() => ({
  label: t("grid.refresh"),
  tooltip: `${t("grid.refresh")} (${shortcutMod}+R)`,
  disabled: isSaving.value || !!props.databaseActionsDisabled,
  loading: props.loading,
  onTrigger: onToolbarRefresh,
}));
const autoRefreshToolbarCapability = computed<DataGridToolbarAutoRefreshCapability>(() => ({
  label: autoRefreshLabel.value,
  shortLabel: t("tabs.autoRefreshShort"),
  startLabel: t("tabs.startAutoRefresh"),
  stopLabel: t("tabs.stopAutoRefresh"),
  enabled: autoRefreshEnabled.value,
  intervalSeconds: autoRefreshIntervalSeconds.value,
  sweepKey: autoRefreshSweepKey.value,
  intervalOptions: AUTO_REFRESH_INTERVAL_OPTIONS,
  intervalLabel: (seconds) => t("tabs.autoRefreshEvery", { seconds }),
  onToggle: toggleAutoRefresh,
  onSelectInterval: setAutoRefreshInterval,
}));
const canPlaceInsertAtSelection = computed(() => {
  if (selectedRowCount.value !== 1) return false;
  const selectedId = [...selectedRowIds.value][0];
  if (selectedId === undefined) return false;
  const item = getRowItem(selectedId);
  if (!item || item.isDraft) return false;
  return item.sourceIndex !== undefined || (item.isNew && item.newIndex !== undefined);
});

function selectedRowPlacement(position: "above" | "below"): GridNewRowPlacement | null {
  if (!canPlaceInsertAtSelection.value) return null;
  const selectedId = [...selectedRowIds.value][0]!;
  const item = getRowItem(selectedId);
  if (!item) return null;
  if (item.isNew && item.newIndex !== undefined) {
    const meta = editorNewRowMeta.value[item.newIndex];
    if (meta) return { anchorId: -meta.token, position };
  }
  if (item.sourceIndex !== undefined) return { anchorId: item.sourceIndex, position };
  return null;
}

async function prepareGridRows<T>(prepare: (options: DataGridRowPreparationOptions) => Promise<T>): Promise<T | undefined> {
  if (rowPreparationController || isSaving.value || !gridClipboardActive) return undefined;
  const controller = new AbortController();
  rowPreparationController = controller;
  const operation = dataGridResultLifecycle.beginOperation();
  const pendingVersion = pendingChangesVersion.value;
  try {
    return await prepare({
      signal: controller.signal,
      isCurrent: () => gridClipboardActive && dataGridResultLifecycle.isCurrent(operation) && pendingChangesVersion.value === pendingVersion,
      onProgress: (progress) => {
        rowPreparationProgress.value = progress;
      },
    });
  } finally {
    rowPreparationController = null;
    rowPreparationProgress.value = null;
  }
}

function cancelRowPreparation() {
  rowPreparationController?.abort();
}

function onRowPreparationOpenChange(open: boolean) {
  if (!open) cancelRowPreparation();
}

async function insertRows(count: number, position: "above" | "below" | "end") {
  const placement: GridNewRowPlacement | null = position === "end" ? null : selectedRowPlacement(position);
  const firstNewRowId = await prepareGridRows((options) => addEditorRowsInBatches(count, placement, options));
  if (firstNewRowId !== undefined) {
    nextTick(() => {
      const displayIndex = displayRowIndexById(firstNewRowId);
      if (displayIndex >= 0) scrollGridRowIntoView(displayIndex);
    });
    focusInsertedTransposeRecord(firstNewRowId);
  }
}

async function handleAddRowMenuSelect(value: string) {
  if (value === "paste-new-rows") {
    await pasteClipboardAsNewRows();
    return;
  }
  if (value === "insert-multiple") {
    insertRowsDialogOpen.value = true;
    return;
  }
  if (value === "position-above") {
    insertPosition.value = "above";
    return;
  }
  if (value === "position-below") {
    insertPosition.value = "below";
    return;
  }
  if (value === "position-end") {
    insertPosition.value = "end";
    return;
  }
  insertRows(1, "end");
}

const addRowToolbarCapability = computed<DataGridToolbarAddRowCapability>(() => ({
  label: t("grid.addRow"),
  tooltip: `${t("grid.addRow")} (${shortcutMod}+N)`,
  visible: canInsertRows.value,
  items: [
    { value: "insert-multiple", label: t("grid.insertMultipleRows") },
    { value: "paste-new-rows", label: t("grid.pasteAsNewRows"), disabled: isSaving.value || isConditionalUpdateActive.value },
    {
      value: "position-above",
      label: t("grid.insertPositionAbove"),
      separatorBefore: true,
      selected: insertPosition.value === "above",
      disabled: !canPlaceInsertAtSelection.value,
    },
    {
      value: "position-below",
      label: t("grid.insertPositionBelow"),
      selected: insertPosition.value === "below",
      disabled: !canPlaceInsertAtSelection.value,
    },
    {
      value: "position-end",
      label: t("grid.insertPositionEnd"),
      selected: insertPosition.value === "end",
    },
  ],
  onTrigger: addRow,
  onSelect: handleAddRowMenuSelect,
}));
const deleteRowToolbarTargetCount = computed(() => deletableRowIds(selectedOrCurrentRowIds()).length);
const deleteRowToolbarState = computed(() =>
  dataGridDeleteRowToolbarState({
    editable: !!effectiveEditable.value,
    canDeleteRows: canDeleteRows.value,
    canDeleteExistingRows: canDeleteExistingRows.value,
    deletableTargetCount: deleteRowToolbarTargetCount.value,
    isSaving: isSaving.value,
  }),
);
const deleteRowToolbarCapability = computed<DataGridToolbarActionCapability>(() => ({
  label: deleteRowToolbarTargetCount.value > 1 ? t("grid.deleteRows", { count: deleteRowToolbarTargetCount.value }) : t("grid.deleteRow"),
  tooltip: `${t("grid.deleteRow")} (${formatShortcut(settingsStore.editorSettings.shortcuts.deleteCurrentRow)})`,
  visible: deleteRowToolbarState.value.visible,
  disabled: deleteRowToolbarState.value.disabled,
  onTrigger: () => {
    deleteCurrentRow();
  },
}));
const showDropColumnConfirm = ref(false);
const dropColumnLoading = ref(false);
const dropColumnPreviewSql = ref("");
const pendingDropColumnNames = ref<string[]>([]);
const pendingDropColumnStatements = ref<string[]>([]);
interface DropColumnTarget {
  connectionId: string;
  database: string;
  schema: string;
  catalog: string;
  tableName: string;
  /** Schema argument for getColumns, which falls back to the database for non-schema-aware engines. */
  columnsSchema: string;
}
// Snapshot of the table the confirm dialog was opened for; the props may move on before confirm.
const pendingDropColumnTarget = ref<DropColumnTarget | null>(null);
let dropColumnRequestId = 0;

function currentDropColumnTarget(): DropColumnTarget | null {
  const table = props.tableMeta;
  const database = table?.database || props.database;
  if (!table?.tableName || !props.connectionId || !database) return null;
  const schema = table.schema ?? props.schema ?? "";
  return {
    connectionId: props.connectionId,
    database,
    schema,
    catalog: table.catalog ?? "",
    tableName: table.tableName,
    columnsSchema: schema || (isSchemaAware(resolvedDatabaseType.value) ? "" : database),
  };
}

function sameDropColumnTarget(left: DropColumnTarget | null, right: DropColumnTarget | null): boolean {
  return !!left && !!right && left.connectionId === right.connectionId && left.database === right.database && left.schema === right.schema && left.catalog === right.catalog && left.tableName === right.tableName;
}

// Table or connection changed under an open confirm: drop it so the user reselects.
watch(
  () => {
    const target = currentDropColumnTarget();
    return target ? [target.connectionId, target.database, target.schema, target.catalog, target.tableName].join("\u0000") : "";
  },
  () => {
    if (!showDropColumnConfirm.value || dropColumnLoading.value) return;
    if (sameDropColumnTarget(pendingDropColumnTarget.value, currentDropColumnTarget())) return;
    dropColumnRequestId++;
    showDropColumnConfirm.value = false;
  },
);
// Replaced once selection state exists. Toolbar computeds read it lazily on render.
let dropColumnCandidatesNow = (): DataGridDropColumnCandidate[] => [];

// ponytail: MySQL only. Doris/StarRocks external catalogs need catalog-aware DDL, so they stay hidden.
const dropColumnCaseSensitive = () => isDataGridColumnNameCaseSensitive(tableStructureCapabilities.value.dialect);
const dropColumnKey = (name: string) => dataGridColumnNameKey(name, dropColumnCaseSensitive());
// Unsaved rows or a cell draft in ANY open page of this table: the post-drop refresh would wipe them.
const dropColumnOpenTabsPending = () => {
  const target = currentDropColumnTarget();
  return !!target && dataGridDropTabsHavePending(dataGridDropTargetTabs(queryStore.tabs, target));
};

const dropColumnToolbarState = computed(() =>
  dataGridDropColumnToolbarState({
    available: false,
    busy: props.loading === true || isSaving.value || dropColumnLoading.value,
    pendingChanges: hasPendingChanges.value || dropColumnOpenTabsPending(),
    tableColumnCount: props.tableMeta?.columns.length ?? 0,
    targets: dropColumnCandidatesNow(),
  }),
);
const dropColumnToolbarTooltip = computed(() => {
  switch (dropColumnToolbarState.value.blockedReason) {
    case "pending":
      return t("grid.deleteColumnPendingChanges");
    case "primary-key":
      return t("grid.deleteColumnPrimaryKey");
    case "protected":
      return t("grid.deleteColumnProtected");
    case "last-column":
      return t("grid.deleteColumnLastColumn");
    case "no-target":
      return t("grid.deleteColumnSelectColumn");
    default:
      return t("grid.deleteColumnTooltip");
  }
});
const deleteColumnToolbarCapability = computed<DataGridToolbarActionCapability>(() => {
  const count = dropColumnCandidatesNow().length;
  return {
    label: count > 1 ? t("grid.deleteColumns", { count }) : t("grid.deleteColumn"),
    tooltip: dropColumnToolbarTooltip.value,
    visible: dropColumnToolbarState.value.visible,
    disabled: dropColumnToolbarState.value.disabled,
    onTrigger: () => {
      void requestDropColumns();
    },
  };
});
const dropColumnConfirmMessage = computed(() => {
  const table = pendingDropColumnTarget.value?.tableName ?? "";
  if (pendingDropColumnNames.value.length > 1) {
    return t("grid.deleteColumnsMessage", {
      table,
      count: pendingDropColumnNames.value.length,
      columns: pendingDropColumnNames.value.join(", "),
    });
  }
  return t("grid.deleteColumnMessage", { table, column: pendingDropColumnNames.value[0] ?? "" });
});

async function requestDropColumns() {
  if (dropColumnToolbarState.value.disabled || dropColumnLoading.value || showDropColumnConfirm.value) return;
  const target = currentDropColumnTarget();
  if (!target || !props.database) return;
  const names = dropColumnCandidatesNow().map((candidate) => candidate.name);
  if (names.length === 0) return;
  const requestId = ++dropColumnRequestId;
  pendingDropColumnTarget.value = target;
  pendingDropColumnNames.value = names;
  pendingDropColumnStatements.value = [];
  dropColumnPreviewSql.value = "";
  showDropColumnConfirm.value = true;
  try {
    const identifierQuote =
      resolvedDatabaseType.value === "kingbase" && props.connectionId
        ? ((await connectionStore.ensureConnectionIdentifierQuote?.(props.connectionId, props.database)) ?? connectionStore.connectionIdentifierQuote?.(props.connectionId))
        : connectionStore.connectionIdentifierQuote?.(props.connectionId);
    const statements = await Promise.all(
      names.map((name) =>
        buildDropTableChildObjectSql({
          databaseType: resolvedDatabaseType.value,
          objectType: "COLUMN",
          schema: target.schema || undefined,
          tableName: target.tableName,
          name,
          identifierQuote,
        }),
      ),
    );
    if (requestId !== dropColumnRequestId || !showDropColumnConfirm.value) return;
    pendingDropColumnStatements.value = statements.filter((statement) => statement.trim());
    dropColumnPreviewSql.value = pendingDropColumnStatements.value.join("\n");
  } catch (error: unknown) {
    if (requestId !== dropColumnRequestId) return;
    showDropColumnConfirm.value = false;
    const message = error instanceof Error ? error.message : String(error);
    toast(t("grid.deleteColumnFailed", { message }), 5000);
  }
}

async function forgetDroppedColumnQueryState(names: string[]): Promise<boolean> {
  const dropped = new Set(names.map(dropColumnKey));
  let cleared = false;
  const nextServerFilters = { ...serverColumnFilters.value };
  for (const [index, filter] of Object.entries(serverColumnFilters.value)) {
    const columnName = props.result.columns[Number(index)];
    if (!columnName || !dropped.has(dropColumnKey(columnName))) continue;
    whereFilterInput.value = removeColumnValueFilterCondition(whereFilterInput.value, filter.condition);
    delete nextServerFilters[Number(index)];
    cleared = true;
  }
  if (cleared) serverColumnFilters.value = nextServerFilters;
  if (dataGridSqlTextReferencesAnyColumn(whereFilterInput.value, names, dropColumnCaseSensitive())) {
    whereFilterInput.value = "";
    cleared = true;
  }
  const keepRules = (rules: StructuredFilterRule[]) => rules.filter((rule) => !dropped.has(dropColumnKey(rule.columnName)));
  const remainingRules = keepRules(structuredFilterRules.value);
  if (remainingRules.length !== structuredFilterRules.value.length) {
    structuredFilterRules.value = remainingRules.length > 0 ? remainingRules : [defaultStructuredFilterRule()];
  }
  inactiveFilterGroupRules.value = new Map([...inactiveFilterGroupRules.value].map(([number, rules]) => [number, keepRules(rules)]));
  const previousAppliedWhere = appliedStructuredWhereInput.value;
  const applied = await removeDataGridAppliedFilterColumns({ appliedWhereInput: previousAppliedWhere, appliedRules: appliedStructuredRules.value }, names, dropColumnCaseSensitive(), buildStructuredWhereFromRules, resolveSqlDialectId({ databaseType: resolvedDatabaseType.value }));
  appliedStructuredWhereInput.value = applied.appliedWhereInput;
  appliedStructuredRules.value = applied.appliedRules;
  if (applied.appliedWhereInput !== previousAppliedWhere) cleared = true;
  if (sortCol.value && dropped.has(dropColumnKey(sortCol.value))) {
    clearSort();
    syncOrderByInputWithSort(null, null);
    cleared = true;
  } else if (dataGridSqlTextReferencesAnyColumn(orderByInput.value, names, dropColumnCaseSensitive())) {
    orderByInput.value = "";
    cleared = true;
  }
  const droppedIndexes = new Set<number>();
  props.result.columns.forEach((columnName, index) => {
    if (columnName && dropped.has(dropColumnKey(columnName))) droppedIndexes.add(index);
  });
  if ([...droppedIndexes].some((index) => localColumnFilters.value[index])) {
    const nextLocalFilters: Record<number, Set<string>> = {};
    for (const [index, values] of Object.entries(localColumnFilters.value)) {
      if (!droppedIndexes.has(Number(index))) nextLocalFilters[Number(index)] = values;
    }
    localColumnFilters.value = nextLocalFilters;
    cleared = true;
  }
  return cleared;
}

async function patchOpenDataTabsAfterColumnDrop(target: DropColumnTarget, names: string[]) {
  if (names.length === 0) return;
  // Flush the current grid's cleaned visual rules before migrating their scope.
  persistStructuredFilterState();
  const dropped = new Set(names.map(dropColumnKey));
  const keep = (name: string) => !dropped.has(dropColumnKey(name));
  for (const tab of dataGridDropTargetTabs(queryStore.tabs, target)) {
    const meta = tab.tableMeta!;
    // Other tabs keep their query inputs in QueryTab. Clear references before
    // refreshing them, otherwise refreshDataTab would execute SQL against the
    // column that was just removed.
    if (dataGridSqlTextReferencesAnyColumn(tab.whereInput, names, dropColumnCaseSensitive())) tab.whereInput = "";
    if (dataGridSqlTextReferencesAnyColumn(tab.orderByInput, names, dropColumnCaseSensitive())) tab.orderByInput = undefined;
    if (dataGridSqlTextReferencesAnyColumn(tab.structuredOrderByInput, names, dropColumnCaseSensitive())) tab.structuredOrderByInput = undefined;
    const cached = await removeDataGridStructuredFilterColumnsForTab(
      tab.id,
      meta.columns.map((column) => column.name),
      names,
      dropColumnCaseSensitive(),
      buildStructuredWhereFromRules,
      resolveSqlDialectId({ databaseType: resolvedDatabaseType.value }),
    );
    if (cached) tab.whereInput = combineWhereInputs(cached.manualWhereInput, cached.appliedWhereInput) ?? "";
    if (tab.result?.local_column_filters) {
      // The stored result still has its old columns. Keep indexes paired with
      // that snapshot; the result lifecycle resets local filters on schema change.
      const columns = tab.result.columns;
      queryStore.updateDataGridLocalColumnFilters(tab.id, Object.fromEntries(Object.entries(tab.result.local_column_filters).filter(([index]) => keep(columns[Number(index)] ?? ""))));
    }
    queryStore.setTableMeta(tab.id, {
      ...meta,
      columns: meta.columns.filter((column) => keep(column.name)),
      primaryKeys: meta.primaryKeys.filter(keep),
      ...(meta.virtualPrimaryKeys ? { virtualPrimaryKeys: meta.virtualPrimaryKeys.filter(keep) } : {}),
    });
    // Pending state appearing since the confirm would be lost on refresh; leave that page for the user to reload.
    if (tab.id !== props.cacheKey && tab.id !== queryStore.activeTabId && !dataGridDropTabsHavePending([tab])) void queryStore.refreshDataTab(tab.id);
  }
}

/**
 * Refreshes caches, tabs, sidebar and the grid after a drop attempt, trusting the
 * server's column list over the attempt: `executeBatch` runs one ALTER per column, so a
 * failure part-way leaves some columns dropped. `fallback` is used when the list can't be read.
 */
async function publishColumnDrop(target: DropColumnTarget, attempted: string[], fallback: string[]): Promise<{ dropped: string[]; cleared: boolean }> {
  const { connectionId, database, tableName } = target;
  const schema = target.schema || undefined;
  const catalog = target.catalog || undefined;
  invalidateTableMetadataCache({ connectionId, database, tableName });
  const metadataMatch = { connectionId, database, schema, tableName, catalog };
  void invalidateObjectMetadataCache(metadataMatch).catch((error: unknown) => {
    console.warn("[DBX][drop-column:metadata]", error);
  });
  connectionStore.invalidateCompletionTableCache(connectionId, database, tableName, schema, catalog);
  queryStore.invalidateTableStructure(connectionId, database, schema, tableName);
  let dropped = fallback;
  try {
    const remaining = (await api.getColumns(connectionId, database, target.columnsSchema, tableName, catalog)).map((column) => column.name);
    dropped = dataGridDroppedColumnNames(attempted, remaining, dropColumnCaseSensitive());
  } catch (error: unknown) {
    console.warn("[DBX][drop-column:verify]", error);
  }
  const stillCurrent = sameDropColumnTarget(target, currentDropColumnTarget());
  const cleared = stillCurrent && dropped.length > 0 ? await forgetDroppedColumnQueryState(dropped) : false;
  await patchOpenDataTabsAfterColumnDrop(target, dropped);
  const groups: typeof connectionStore.treeNodes = [];
  const visit = (nodes: typeof connectionStore.treeNodes | undefined) => {
    if (!nodes) return;
    for (const node of nodes) {
      if (node.type === "group-columns" && node.connectionId === connectionId && node.tableName === tableName && (node.database || "") === database && sameOptionalDropScope(node.schema, target.schema) && sameOptionalDropScope(node.catalog, target.catalog)) {
        groups.push(node);
      }
      visit(node.children);
      visit(node.hiddenChildren);
    }
  };
  visit(connectionStore.treeNodes);
  for (const group of groups) {
    try {
      await connectionStore.refreshTreeNode(group);
    } catch (error: unknown) {
      console.warn("[DBX][drop-column:sidebar-refresh]", error);
    }
  }
  if (stillCurrent) await reloadTableData("refresh");
  return { dropped, cleared };
}

function toastColumnsDropped(names: string[]) {
  if (names.length === 0) return;
  toast(names.length > 1 ? t("grid.deleteColumnsSuccess", { count: names.length }) : t("grid.deleteColumnSuccess", { column: names[0] ?? "" }), 4000);
}

async function confirmDropColumns() {
  if (dropColumnLoading.value) return;
  const target = pendingDropColumnTarget.value;
  const names = pendingDropColumnNames.value.slice();
  const statements = pendingDropColumnStatements.value.slice();
  if (!target || statements.length === 0) return;
  if (!sameDropColumnTarget(target, currentDropColumnTarget())) {
    showDropColumnConfirm.value = false;
    return;
  }
  if (hasPendingChanges.value || dropColumnOpenTabsPending()) {
    showDropColumnConfirm.value = false;
    toast(t("grid.deleteColumnPendingChanges"), 5000);
    return;
  }
  dropColumnLoading.value = true;
  const sql = statements.join("\n");
  let started = false;
  try {
    const connection = connectionStore.getConfig(target.connectionId);
    const result = await executeWithProductionSqlGuard({
      connection,
      database: target.database,
      sql,
      source: t("production.sourceDataGrid"),
      execute: () => {
        started = true;
        return api.executeBatch(target.connectionId, target.database, statements, target.schema || undefined, queryTimeoutSecsForConnection(connection, settingsStore.editorSettings.globalQueryTimeoutSecs), false);
      },
    });
    if (!started || result === undefined) return;
    showDropColumnConfirm.value = false;
    const { dropped, cleared } = await publishColumnDrop(target, names, names);
    toastColumnsDropped(dropped);
    if (cleared) toast(t("grid.deleteColumnFilterCleared"), 4000);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    toast(t("grid.deleteColumnFailed", { message }), 5000);
    if (started) {
      showDropColumnConfirm.value = false;
      // Earlier columns may already be gone; if the list can't be read, assume none.
      const { dropped } = await publishColumnDrop(target, names, []);
      toastColumnsDropped(dropped);
    }
  } finally {
    dropColumnLoading.value = false;
  }
}
const previewToolbarCapability = computed<DataGridToolbarActionCapability>(() => ({
  label: t(previewLabelKey.value),
  visible: saveToolbarState.value.showActions && pendingChangeCount.value > 0,
  disabled: isPreviewLoading.value,
  loading: isPreviewLoading.value,
  onTrigger: openSqlPreview,
}));
watch(
  () => previewToolbarCapability.value.visible,
  (visible, previousVisible) => {
    if (previousVisible && !visible) resetDataGridTopbarOverflowCompact();
  },
);
// Save/rollback disappear with saveToolbarState.showActions (committing or
// discarding all pending edits), which shortens the action list while compact
// just like the preview action disappearing does.
watch(
  () => saveToolbarState.value.showActions,
  (showActions, previousShowActions) => {
    if (previousShowActions && !showActions) resetDataGridTopbarOverflowCompact();
  },
);
const layerPreviewToolbarCapability = computed<DataGridToolbarActionCapability>(() => {
  const action = previewActions.value.find((candidate) => candidate.id === "geometry-map-preview");
  return {
    label: t("grid.layerPreview"),
    visible: !!action,
    disabled: props.loading || !action,
    onTrigger: () => {
      if (action) executePreviewAction(action);
    },
  };
});
const saveToolbarCapability = computed<DataGridToolbarSaveCapability>(() => ({
  label: t(saveActionMode.value.labelKey, { count: pendingChangeCount.value }),
  tooltip: t(saveActionMode.value.tooltipKey, {
    count: pendingChangeCount.value,
  }),
  visible: saveToolbarState.value.showActions,
  disabled: saveToolbarState.value.actionsDisabled,
  loading: isSaving.value,
  pendingCount: pendingChangeCount.value,
  shortcutLabel: saveShortcutLabel.value,
  onTrigger: onToolbarCommit,
}));
const BULK_SAVE_PROGRESS_MIN_ROWS = 1000;
const bulkSaveStatus = computed(() => {
  if (!isSaving.value) return "";
  const adoptedCount = adoptedSaveChangeCount.value;
  if (!adoptedCount && pendingChangeCount.value < BULK_SAVE_PROGRESS_MIN_ROWS) return "";
  return t("grid.savingBulkChanges", { count: (adoptedCount || pendingChangeCount.value).toLocaleString() });
});
const rollbackToolbarCapability = computed<DataGridToolbarActionCapability>(() => ({
  label: t(saveActionMode.value.secondaryActionKey),
  visible: saveToolbarState.value.showActions,
  disabled: saveToolbarState.value.actionsDisabled || (useTransaction.value && !!props.databaseActionsDisabled),
  onTrigger: useTransaction.value ? onToolbarRollback : discardChanges,
}));

// #13237: run the in-memory result-cell filters inside the existing client
// filter pipeline, so empty states, the funnel, the local-filter chip and the
// Ctrl+F row filter all observe the same narrowed row set (#13419).
const clientFilteredRows = computed(() => {
  if (!hasResultClientFilters.value) return localFilteredRows.value;
  const filters = Object.values(resultClientFilters.value);
  const rows = props.result.rows;
  return filterGridRowOrder(localFilteredRows.value, (sourceIndex) => {
    const row = rows[sourceIndex];
    return filters.every((filter) => matchesResultClientFilter(row ?? [], filter, allColumnTypes.value[filter.colIndex]));
  });
});

const searchedRowOrder = computed(() => {
  let indices = clientFilteredRows.value;
  const q = deferredClientSearchText.value;
  if (q && dataGridSearchMode.value === "filter" && !replaceOpen.value && searchTarget.value === "data") {
    // Preserve the legacy Ctrl+F behavior when the user chooses row filtering.
    const rows = props.result.rows;
    indices = filterGridRowOrder(indices, (sourceIndex) => {
      const data = rows[sourceIndex];
      return data.some((cell, columnIndex) => {
        if (cell === null) return false;
        const preview = props.context === "table-data" ? largeValueRuntime?.visibleLargeValuePreviewSearchText(sourceIndex, columnIndex) : undefined;
        const text = preview ?? rowLowerTextCache.get(data, columnIndex);
        if (text.includes(q)) return true;
        // The display cache is truncated at the cell display cap, so a match
        // past the cut would wrongly hide a row that a WHERE clause finds;
        // re-check the full raw string value (#11956).
        return text.endsWith("...") && typeof cell === "string" && cell.toLowerCase().includes(q);
      });
    });
  }
  return indices;
});

const cleanDirtyColumns = computed(() => Object.freeze(Array(props.result.columns.length).fill(false)) as boolean[]);

const displayRowModel = computed(() => {
  const filter = rowStatusFilter.value;
  const draftRowId = showQuickEntryDraftRow.value ? quickEntryDraftRowId : undefined;
  if (draftRowId !== undefined) ensureQuickEntryDraftRow();
  return createGridRowModel({
    source: searchedRowOrder.value,
    newRowMeta: editorNewRowMeta.value,
    newRowCount: newRows.value.length,
    filter,
    statusAt: (index) => sourceRowStatus(deletedRows.value.has(index), dirtyRows.value.get(index)?.size ?? 0),
    editingRowId: filter !== "all" && quickEntryEnabled.value ? editingCell.value?.rowId : undefined,
    draftRowId,
  });
});

const { displayRowCount, domRowIds, displayItemAt, domRowAt } = useDataGridRows(displayRowModel, rowItemFromDisplayRef);
// Only operations that enumerate the entire display need this snapshot.
const displayRowRefs = computed(() => displayRowModel.value.slice());

function inlineBulkEditPreviewItem(item: RowItem): RowItem {
  if (!inlineBulkEditActive.value) return item;
  let data: CellValue[] | undefined;
  for (let visibleCol = 0; visibleCol < visibleColumnIndexes.value.length; visibleCol++) {
    const actualCol = visibleColumnIndexes.value[visibleCol]!;
    if (!cellIsSelected(item.displayIndex, visibleCol) || !canEditCellItem(item, actualCol)) continue;
    data ??= [...item.data];
    data[actualCol] = editValue.value;
  }
  return data ? { ...item, data } : item;
}

function rowItemFromDisplayRef(ref: DisplayRowRef): RowItem {
  void largeValueResolutionVersion.value;
  if (ref.isNew) {
    const data = newRows.value[ref.newIndex] ?? cleanDirtyColumns.value.map(() => null);
    return inlineBulkEditPreviewItem({
      ...ref,
      data,
      isDeleted: false,
      status: isUntouchedNewRow(data, ref.newIndex) ? "clean" : "new",
      isDirtyCol: cleanDirtyColumns.value,
    });
  }
  if (!("sourceIndex" in ref)) {
    ensureQuickEntryDraftRow();
    return inlineBulkEditPreviewItem({
      ...ref,
      isDeleted: false,
      status: "draft",
      data: quickEntryDraftRow.value,
      isDirtyCol: cleanDirtyColumns.value,
    });
  }
  return inlineBulkEditPreviewItem(sourceRowItem(ref, props.result.rows[ref.sourceIndex] ?? [], dirtyRows.value.get(ref.sourceIndex), deletedRows.value.has(ref.sourceIndex), cleanDirtyColumns.value));
}

function displayRowIndexById(rowId: number): number {
  // Multi-row actions use the model index instead of scanning displayed rows.
  return displayRowModel.value.indexOf(rowId);
}

const displayItems = computed<RowItem[]>(() => Array.from(displayRowModel.value.rows(), rowItemFromDisplayRef));

const {
  formatterOpenColumn,
  formatterKind,
  formatterDateUnit,
  formatterDatetimePattern,
  formatterDateTimezone,
  timezoneOptions,
  formatterJsonPath,
  formatterMaskPrefix,
  formatterMaskSuffix,
  formatterNumberGrouping,
  formatterNumberDecimalPlaces,
  formatterEnumMappingJson,
  formatterEnumMappingDraft,
  formatterCustomId,
  formatterCustomName,
  formatterCustomTemplate,
  formatterCustomDeleteOpen,
  formatterCustomDeleteLoading,
  formatterCustomDeleteName,
  formatterForeignKeyRefSchema,
  formatterForeignKeyRefTable,
  formatterForeignKeyRefColumn,
  formatterForeignKeyDisplayColumn,
  formatterForeignKeyManual,
  formatterForeignKeySchemas,
  formatterForeignKeyTables,
  formatterForeignKeyColumns,
  formatterForeignKeyReferenceMetadataStatus,
  formatterForeignKeySchemasLoading,
  formatterForeignKeyTablesLoading,
  formatterForeignKeyColumnsLoading,
  formatterForeignKeyTargetError,
  formatterForeignKeyColumnsError,
  formatterForeignKeyReferenceMetadataError,
  formatterForeignKeyFilterEnabled,
  formatterForeignKeyFilterColumn,
  formatterForeignKeyFilterMode,
  formatterForeignKeyFilterValue,
  formatterForeignKeyFilterEndValue,
  formatterForeignKeyReferenceColumns,
  formatterForeignKeyReferenceValidation,
  savedCustomFormatters,
  formatterKeyForColumn,
  savedColumnFormatter,
  columnFormatter,
  columnHasFormatter,
  canFormatBinaryColumn,
  openColumnFormatter,
  closeColumnFormatter,
  handleColumnFormatterOpenChange,
  saveColumnFormatter,
  applyQuickColumnFormatter,
  clearColumnFormatter,
  formatterDraftIsSavable,
  selectFormatterKind,
  selectFormatterForeignKeySchema,
  selectFormatterForeignKeyTable,
  selectFormatterForeignKeyFilterMode,
  selectCustomFormatter,
  requestDeleteCustomFormatter,
  confirmDeleteCustomFormatter,
  formatterPreviewRows,
  CUSTOM_FORMATTER_NEW,
} = useDataGridColumnFormatter({
  props,
  settingsStore,
  resolvedDatabaseType,
  resolvedConnectionUrlParams: computed(() => resolvedConnectionConfig.value?.url_params),
  tableColumnForGridColumn,
  foreignKeyForColumn: (columnIndex) => singleColumnForeignKey(cellForeignKeyAssociation(columnIndex)),
  fetchForeignKeys,
  displayRowCount,
  displayItemAt,
  shouldIgnoreHeaderPanelClose,
  formatForeignKeyCellDisplay,
  toast,
});
columnFormatterForWidth = (columnIndex) => displayColumnFormatter(columnIndex, columnFormatter(columnIndex));

initColumnWidths();
watch([visibleColumnIndexes, () => renderedColumnWidths.value.length], () => scheduleColumnLayoutRefresh());

watch(
  () => displayRowCount.value,
  (length) => {
    const shouldLogTiming = isDebugLoggingEnabled();
    const startedAt = shouldLogTiming ? performance.now() : 0;
    if (shouldLogTiming) {
      logDataGridTiming("[DBX][DataGrid:display-items:ready]", {
        traceId: dataGridTraceId,
        cacheKey: props.cacheKey,
        displayItemCount: length,
        sourceRowCount: props.result.rows.length,
        elapsedSinceSetup: dataGridElapsed(),
      });
    }
    nextTick(() => {
      const scrollerEl = gridRef.value?.querySelector<HTMLElement>(".data-grid-scroller");
      if (scrollerEl) {
        updateGridScrollbarGutter(scrollerEl);
        updateGridHorizontalViewport(scrollerEl);
      }
      if (!shouldLogTiming) return;
      requestAnimationFrame(() => {
        const renderedRows = gridRef.value?.querySelectorAll(".vue-recycle-scroller__item-view").length;
        logDataGridTiming("[DBX][DataGrid:display-items:first-frame]", {
          traceId: dataGridTraceId,
          cacheKey: props.cacheKey,
          displayItemCount: length,
          renderedRows,
          elapsed: `${Math.round(performance.now() - startedAt)}ms`,
          elapsedSinceSetup: dataGridElapsed(),
          loading: props.loading,
        });
      });
    });
  },
  { immediate: true },
);

function cellIsSearchMatch(displayRow: number, col: number): boolean {
  if (isScrolling.value) return false;
  return searchMatchSet.value.has(dataGridSearchMatchKey(displayRow, col));
}

function cellIsCurrentMatch(displayRow: number, col: number): boolean {
  if (isScrolling.value) return false;
  const m = currentSearchMatch.value;
  if (!m) return false;
  return m.kind === "cell" && m.displayRow === displayRow && m.col === col;
}

// Transpose view renders fields as rows; a column-name match (displayRow = -1)
// maps to the field row header at the field's column index.
function columnHeaderIsSearchMatch(col: number): boolean {
  return searchMatchSet.value.has(dataGridSearchMatchKey(-1, col));
}

function columnHeaderIsCurrentMatch(col: number): boolean {
  const m = currentSearchMatch.value;
  return !!m && m.kind === "column" && m.col === col;
}

function transposeHeaderIsSearchMatch(fieldIndex: number): boolean {
  if (isScrolling.value) return false;
  return searchMatchSet.value.has(dataGridSearchMatchKey(-1, fieldIndex));
}

function transposeHeaderIsCurrentMatch(fieldIndex: number): boolean {
  if (isScrolling.value) return false;
  const m = currentSearchMatch.value;
  if (!m) return false;
  return m.kind === "column" && m.col === fieldIndex;
}

const columnHighlightRules = ref<Map<number, ColumnHighlightRule>>(new Map());

watch(
  () => props.result,
  () => {
    clearAllColumnHighlights(columnHighlightRules.value);
  },
);

function columnHighlightMatchesFor(rules: ReadonlyMap<number, ColumnHighlightRule>) {
  return computeColumnHighlightMatchKeys({
    rows: displayItems.value,
    rules,
    isNullValue: (value) => value === null || (usesMongoDocumentGridValues.value && value === MONGO_DOCUMENT_GRID_NULL),
  });
}

const columnHighlightMatches = computed(() => {
  // Empty rules must short-circuit before displayItems: the derived key sets are
  // read on every canvas draw, and row materialization is paid per invalidation
  // (#8524 precedent).
  if (columnHighlightRules.value.size === 0) {
    return { duplicateKeys: new Set<number>(), nullKeys: new Set<number>() };
  }
  return columnHighlightMatchesFor(columnHighlightRules.value);
});

const duplicateHighlightKeys = computed(() => columnHighlightMatches.value.duplicateKeys);
const nullHighlightKeys = computed(() => columnHighlightMatches.value.nullKeys);

// Structural column colors (Settings → Grid): primary-key and NOT NULL columns.
// Resolved once per theme into a fill map shared by the canvas renderer, the DOM
// cells and the DOM header.
const columnColorFills = computed(() =>
  resolveDataGridColumnColorFills({
    columnCount: props.result.columns.length,
    rules: {
      primaryKeyEnabled: settingsStore.editorSettings.dataGridPrimaryKeyColumnColorEnabled,
      primaryKeyColor: settingsStore.editorSettings.dataGridPrimaryKeyColumnColor,
      notNullEnabled: settingsStore.editorSettings.dataGridNotNullColumnColorEnabled,
      notNullColor: settingsStore.editorSettings.dataGridNotNullColumnColor,
    },
    isPrimaryKeyColumn: (actualColIdx) => primaryKeyColumnNames.value.includes(props.result.columns[actualColIdx] ?? ""),
    isNotNullColumn: (actualColIdx) => isDataGridNotNullColumn(tableColumnForGridColumn(actualColIdx)),
    isDark: isDark.value,
  }),
);

function headerColumnColorFor(actualColIdx: number): string | undefined {
  // Solid primary-key / NOT NULL fills would hide the connection tint. Keep them on data cells.
  return connectionColors.value ? undefined : columnColorFills.value.get(actualColIdx);
}

/** DOM render mode: CSS variable for the column color layer, or nothing when a cell state owns the background. */
function domCellColumnColorStyle(item: RowItem, actualColIdx: number, visibleColIdx: number): Record<string, string> | undefined {
  const fill = columnColorFills.value.get(actualColIdx);
  if (!fill) return undefined;
  const show = domCellShowsColumnColor({
    selected: cellIsSelected(item.displayIndex, visibleColIdx),
    rowSelected: rowCellsUseSelectionVisual(item.id),
    dirty: !!item.isDirtyCol[actualColIdx],
    deleted: !!item.isDeleted,
    editing: editingCell.value?.rowId === item.id && editingCell.value?.col === actualColIdx,
    crosshairColumn: !!crosshairTarget.value?.columnCrosshair && crosshairTarget.value.visibleColIdx === visibleColIdx,
    searchMatch: cellIsSearchMatch(item.displayIndex, actualColIdx),
    currentSearchMatch: cellIsCurrentMatch(item.displayIndex, actualColIdx),
    duplicateHighlight: cellIsDuplicateHighlight(item.displayIndex, actualColIdx),
    nullHighlight: cellIsNullHighlight(item.displayIndex, actualColIdx),
  });
  return show ? { "--data-grid-column-color": fill } : undefined;
}

function columnHasHighlight(colIdx: number): boolean {
  return hasColumnHighlight(columnHighlightRules.value, colIdx);
}

function columnHasStructuredFilter(column: string): boolean {
  return structuredFilteredColumnNames.value.has(column);
}

function cellIsDuplicateHighlight(displayRow: number, col: number): boolean {
  if (isScrolling.value) return false;
  return duplicateHighlightKeys.value.has(dataGridSearchMatchKey(displayRow, col));
}

function cellIsNullHighlight(displayRow: number, col: number): boolean {
  if (isScrolling.value) return false;
  return nullHighlightKeys.value.has(dataGridSearchMatchKey(displayRow, col));
}

function navigateMatch(delta: number) {
  dataGridSearch.navigateMatch(delta);
}

function scrollToCurrentMatch() {
  const idx = currentMatchIndex.value;
  if (idx < 0 || idx >= searchMatchCount.value) return;
  const match = searchMatchAt(idx);
  if (!match) return;
  if (showTranspose.value) {
    scrollTransposeMatchIntoView(match);
    return;
  }
  const visibleColIdx = visibleColumnIndexes.value.indexOf(match.col);
  if (match.kind === "column") {
    if (visibleColIdx >= 0) scrollGridColumnForSearch(visibleColIdx);
    return;
  }
  if (visibleColIdx >= 0) scrollGridColumnIntoView(visibleColIdx);
  const scrollEl = gridRef.value;
  if (!scrollEl) return;
  if (useCanvasGridRows.value) {
    const scroller = canvasScrollerElement();
    if (!scroller) return;
    const targetTop = Math.max(0, match.displayRow * gridRowHeight.value - (scroller.clientHeight - gridRowHeight.value) / 2);
    scroller.scrollTop = canvasDomScrollTop(targetTop, scroller.clientHeight);
    syncCanvasViewport();
    return;
  }
  // The DOM grid only renders rows near the viewport, so a match far away (for
  // example after a sort moved it) has no element yet: scroll to it first.
  scrollDomRowIntoView(match.displayRow, "nearest");
  requestAnimationFrame(() => {
    const rowEl = gridRef.value?.querySelector<HTMLElement>(`[data-row-index="${match.displayRow}"]`);
    rowEl?.scrollIntoView({ block: "center" });
  });
}

function scrollTransposeFieldIntoView(visibleFieldIndex: number, alignment: TransposeScrollAlignment = "start") {
  const actualColumnIndex = visibleColumnIndexes.value[visibleFieldIndex];
  const sortedIndex = transposeRows.value.findIndex((item) => item.columnIndex === actualColumnIndex);
  if (sortedIndex < 0) return;
  const scroller = transposeScrollRef.value;
  if (scroller && !(scroller instanceof HTMLElement)) {
    (scroller as { scrollToItem?: (index: number, options?: { align?: TransposeScrollAlignment }) => void }).scrollToItem?.(sortedIndex, { align: alignment });
  } else if (scroller instanceof HTMLElement) {
    scroller.scrollTop = transposeScrollTopForField({
      fieldIndex: sortedIndex,
      totalFields: transposeRows.value.length,
      rowHeight: transposeRowHeight.value,
      viewportHeight: scroller.clientHeight,
      currentScrollTop: scroller.scrollTop,
      alignment,
    });
  }
}

// Transpose fields are vertical rows, while records are horizontal columns.
function scrollTransposeMatchIntoView(match: DataGridSearchMatch) {
  nextTick(() => {
    // Both match kinds use `col` as the field (transpose row) index: cell
    // matches store the field/value index, column-name matches store the field.
    const fieldIndex = match.col;
    const visibleFieldIndex = visibleColumnIndexes.value.indexOf(fieldIndex);
    if (visibleFieldIndex >= 0) scrollTransposeFieldIntoView(visibleFieldIndex);
    if (match.kind === "cell") {
      scrollTransposeRecordIntoView(match.displayRow);
    }
  });
}

function getRowItem(rowId: number): RowItem | undefined {
  const rowIndex = displayRowIndexById(rowId);
  return rowIndex >= 0 ? displayItemAt(rowIndex) : undefined;
}

function visibleRowData(row: CellValue[]): CellValue[] {
  return visibleColumnIndexes.value.map((index) => row[index]);
}

function visibleDirtyColumns(row: boolean[]): boolean[] {
  return visibleColumnIndexes.value.map((index) => row[index] ?? false);
}

function projectVisibleRow(item: RowItem): RowItem {
  return { ...item, data: visibleRowData(item.data), isDirtyCol: visibleDirtyColumns(item.isDirtyCol) };
}

const visibleDisplayItems = computed<RowItem[]>(() => displayItems.value.map(projectVisibleRow));

const largeValueRuntimeInstance = useDataGridLargeValues({
  result: computed(() => props.result),
  tableMeta: computed(() => props.tableMeta),
  databaseType: resolvedDatabaseType,
  connectionId: computed(() => props.connectionId),
  executionDatabase: computed(() => props.executionDatabase ?? props.database ?? ""),
  resultSourceColumns,
  allColumnTypes,
  renderedGridColumns,
  showTranspose,
  displayRowCount,
  rowHeight: gridRowHeight,
  gridScrollerElement,
  getScrollTop: () => {
    if (!useCanvasGridRows.value) return gridScrollerElement()?.scrollTop ?? 0;
    const scroller = canvasScrollerElement();
    return scroller ? canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight) : canvasScrollTop.value;
  },
  displayItemAt,
  getRowItem,
  tableColumnForGridColumn,
  formatCell,
  formatCellCached,
  scheduleCanvasDraw,
  clearCellFormatCache,
  invalidateResultEstimate: (result) => queryStore.invalidateResultEstimateForPayload(result),
  connectionIdentifierQuote: (connectionId) => (connectionId ? connectionStore.connectionIdentifierQuote(connectionId) : undefined),
  getConnectionConfig: (connectionId) => connectionStore.getConfig(connectionId),
  includeDatabaseName: computed(() => settingsStore.editorSettings.generateSqlIncludeDatabaseName),
  globalQueryTimeoutSecs: computed(() => settingsStore.editorSettings.globalQueryTimeoutSecs),
  resultLifecycle: dataGridResultLifecycle,
  largeValueResolutionVersion,
  runtimeScope: dataGridRuntimeScope,
  uuid,
  translate: (key, params) => (params ? t(key, params) : t(key)),
  translateBackendError: (error) => translateBackendError(t, error),
  appendDebugLog,
  toast,
  cloneRow: (rowId, resolved) => cloneEditorRow(rowId, resolved),
  cloneRows: cloneEditorRows,
});
largeValueRuntime = largeValueRuntimeInstance;
const { isLargeValuePreview, isPendingDecode, formatGridItemCell, formatGridItemCellForConfirmation, resolveLargeValueCells, hydrateLargeValueCells, reportLargeValueLoadError, cloneRow, cloneRows } = largeValueRuntimeInstance;

// Pagination/refresh replaces tab.result without remounting the grid, so the
// page-scoped full-text state must follow the result it was loaded for; the
// next page starts from the byte-budgeted preview again (#12289).
watch(
  () => props.result,
  () => {
    tableDataFullTextMode.value = false;
    tableDataPreviewNoticeDismissed.value = false;
  },
);

async function loadCurrentPageFullText() {
  if (tableDataFullTextLoading.value || !props.tableMeta) return;
  const sourceResult = props.result;
  tableDataFullTextLoading.value = true;
  try {
    const rowIds = displayRowRefs.value.filter((ref) => !("isDraft" in ref)).map((ref) => ref.id);
    const columnIndexes = sourceResult.columns.map((_, index) => index);
    const count = await hydrateLargeValueCells(rowIds, columnIndexes);
    if (props.result !== sourceResult) return;
    tableDataFullTextMode.value = true;
    tableDataPreviewNoticeDismissed.value = true;
    clearCellFormatCache();
    toast(t("grid.tableDataPreviewLoaded", { count }), 3000);
  } catch (error: any) {
    toast(t("grid.tableDataPreviewLoadFailed", { message: translateBackendError(t, error) }), 5000);
  } finally {
    tableDataFullTextLoading.value = false;
  }
}

function dismissTableDataPreviewNotice() {
  tableDataPreviewNoticeDismissed.value = true;
}

/// Persistently silences the banner across tables and pages. The toolbar action
/// row keeps "load the full text for this page" reachable without leaving an
/// empty banner line behind.
function hideTableDataPreviewNoticeForGood() {
  tableDataPreviewNoticeHidden.value = true;
  try {
    localStorage.setItem(TABLE_DATA_PREVIEW_NOTICE_HIDDEN_KEY, "1");
  } catch {
    // Storage can be unavailable (private mode, quota); the banner then simply
    // comes back on the next start instead of failing the click.
  }
}

const exportContextCell = computed(() => {
  if (!contextCell.value) return null;
  const visibleCol = visibleColumnIndexes.value.indexOf(contextCell.value.col);
  return { ...contextCell.value, col: visibleCol };
});

const deleteRowDetails = computed(() => {
  const header = props.tableMeta?.tableName ? t("dangerDialog.deleteRowDetails", { table: props.tableMeta.tableName }) : t("dangerDialog.deleteRowDetailsNoTable");
  return buildDeleteRowConfirmDetails({
    header,
    rowIds: pendingDeleteRowIds.value,
    columns: resultSourceColumns.value,
    getRow: getRowItem,
    formatCell: (item, columnIndex) => formatGridItemCellForConfirmation(item, columnIndex),
  });
});

const hasVisibleRows = computed(() => displayRowCount.value > 0);
const hasActiveFilter = computed(() => (dataGridSearchMode.value === "filter" && !replaceOpen.value && searchTarget.value === "data" && !!deferredClientSearchText.value) || rowStatusFilter.value !== "all" || hasLocalColumnFilters.value || hasServerColumnFilters.value);
const emptyTitle = computed(() => (hasActiveFilter.value ? t("grid.noFilteredRows") : t("grid.noRows")));
// A TDengine super table is never read without a condition (the SQL builder returns an empty
// page), so an empty grid there means "add a condition", not "no data".
const tdengineStableAwaitsCondition = computed(() => resolvedDatabaseType.value === "tdengine" && isTdengineStableTableType(props.tableMeta?.tableType) && !currentWhereInput()?.trim());
const emptyDescription = computed(() => (hasActiveFilter.value ? t("grid.noFilteredRowsDescription") : tdengineStableAwaitsCondition.value ? t("grid.tdengineStableNeedsCondition") : t("grid.noRowsDescription")));
watch([hasVisibleRows, () => props.result.columns.length], scheduleScrollerMetricsRefresh, { flush: "post", immediate: true });
const errorMessage = computed(() => (isErrorResult.value ? String(props.result.rows[0]?.[0] ?? "") : ""));
function onUserCellSelection() {
  gridPassiveFocusTarget = typeof document !== "undefined" ? document.activeElement : null;
  gridKeyboardNavigationPending = false;
  gridOwnsKeyboardAfterSelection = true;
  invalidateContextMenuTarget();
}
// --- Selection composable ---
const selection = useDataGridSelection({
  columns: visibleColumns,
  rowModel: displayRowModel,
  rowDataAt: (index) => {
    const item = displayItemAt(index);
    return item && visibleRowData(item.data);
  },
  editingCell,
  showTranspose,
  transposeRowIndex,
  gridRef,
  getScrollElement: dataGridSelectionScroller,
  cellFromClientPoint: dataGridCellFromClientPoint,
  rowFromClientPoint: dataGridRowFromClientPoint,
  onUserCellSelection,
  // Canvas schedules its draw before the document-level mousemove handler runs,
  // so its row state must be current before that frame is painted.
  shouldUpdateDraggedRowsImmediately: () => useCanvasGridRows.value,
  onDraggedRowSelectionChange: scheduleCanvasDraw,
  runtimeScope: dataGridRuntimeScope,
});

const {
  isSelectingAll,
  isSelectingCells,
  selectedRange,
  selectionAnchor,
  selectedCells,
  selectedCellKeys,
  firstSelectedCellPosition,
  selectedCellMatrix,
  selectedCellCount,
  hasCellSelection,
  clearCellSelection,
  selectSingleCell,
  selectRow,
  selectColumn,
  selectAllCells,
  extendCellSelectionTo,
  selectionFocus,
  finishCellSelection,
  extendCellSelection,
  isCellSelectionDragConfirmed,
  restoreCellSelectionState,
  cellIsSelected,
  columnIsSelected,
  columnIsExclusivelySelected,
  selectedRangeStart,
  selectedRowIds,
  selectedColumnIndexes,
  hasRowSelection,
  selectedRowCount,
  hasColumnSelection,
  clearRowSelection,
  handleRowClick,
  beginRowSelection,
  handleDataCellMousedown,
  isRowSelected,
} = selection;

dropColumnCandidatesNow = () => {
  const selected = hasColumnSelection.value ? [...selectedColumnIndexes.value].filter((index) => index >= 0 && index < visibleColumnIndexes.value.length) : [];
  const seen = new Set<string>();
  const targets: DataGridDropColumnCandidate[] = [];
  // A row selection is about rows. Don't treat its leftover cell focus as a column to drop.
  const focusVisibleIndex = hasColumnSelection.value || hasRowSelection.value ? undefined : selectionFocus.value?.colIndex;
  for (const visibleIndex of dataGridDropColumnVisibleIndexes(selected, focusVisibleIndex)) {
    const column = tableColumnForGridColumn(actualColumnIndex(visibleIndex));
    if (!column?.name || seen.has(column.name)) continue;
    seen.add(column.name);
    targets.push({
      name: column.name,
      primaryKey: column.is_primary_key,
      protectedColumn: isProtectedManticoreIdColumn(resolvedDatabaseType.value, column.name),
    });
  }
  return targets;
};

// 行列十字高亮目标：以 selectionFocus（原始坐标系）为中心解析，整行/整列选中时从
// lastClickedRowIndex / selectedRowIds / selectedColumnIndexes 派生。开关关闭时恒为 null。
const crosshairTarget = computed<CrosshairTarget | null>(() => {
  if (!dataGridCrosshairHighlight.value) return null;
  let fallbackRowIndex = selection.lastClickedRowIndex.value;
  if (fallbackRowIndex === null && selectedRowIds.value.size > 0) {
    const firstSelectedId = selectedRowIds.value.values().next().value!;
    const firstSelectedIndex = displayRowIndexById(firstSelectedId);
    fallbackRowIndex = firstSelectedIndex >= 0 ? firstSelectedIndex : null;
  }
  if (fallbackRowIndex === null && transposeRowIndex.value !== null) fallbackRowIndex = transposeRowIndex.value;
  const fallbackColumnIndex = selectedColumnIndexes.value.size > 0 ? [...selectedColumnIndexes.value][0] : null;
  return resolveCrosshairTarget({
    selectionFocus: selectionFocus.value,
    selectionAnchor: selectionAnchor.value,
    hasRowSelection: hasRowSelection.value,
    hasColumnSelection: hasColumnSelection.value,
    visibleColumnIndexes: visibleColumnIndexes.value,
    fallbackRowIndex,
    fallbackColumnIndex,
  });
});

function selectionCaptureBase(): Omit<CaptureDataGridSelectionOptions, "selectedRowIds" | "selectedColumnIndexes" | "selectedCellKeys" | "selectionAnchor" | "selectionFocus" | "selectingAll" | "lastClickedRowIndex"> {
  return {
    columns: props.result.columns,
    sourceColumns: props.sourceColumns,
    rows: props.result.rows,
    primaryKeys: props.tableMeta?.primaryKeys ?? [],
    visibleColumnIndexes: visibleColumnIndexes.value,
    displayItems: displayRowModel.value,
  };
}

function resolveSavedSelection(snapshot: PersistedDataGridSelection) {
  return restoreDataGridSelection({ ...selectionCaptureBase(), snapshot });
}

function captureCurrentSelectionForRefresh(): PersistedDataGridSelection | null {
  return captureDataGridSelection({
    ...selectionCaptureBase(),
    selectedRowIds: selectedRowIds.value,
    selectedColumnIndexes: selectedColumnIndexes.value,
    selectedCellKeys: selectedCellKeys.value,
    selectionAnchor: selectionAnchor.value,
    selectionFocus: selectionFocus.value,
    selectingAll: isSelectingAll.value,
    lastClickedRowIndex: selection.lastClickedRowIndex.value,
  });
}

function preserveTransposeForRefresh() {
  preserveTransposeOnNextResult.value = showTranspose.value;
  preservedTransposeScopeOnNextResult =
    showTranspose.value && transposeSelectedRowIds.value
      ? {
          selection: captureDataGridSelection({
            ...selectionCaptureBase(),
            selectedRowIds: transposeSelectedRowIds.value,
            selectedColumnIndexes: new Set(),
            selectedCellKeys: new Set(),
            selectionAnchor: null,
            selectionFocus: null,
            selectingAll: false,
          }),
        }
      : null;
}

function restoreTransposeScopeAfterRefresh(snapshot: { selection: PersistedDataGridSelection | null } | null) {
  if (!snapshot) {
    transposeSelectedRowIds.value = null;
    return;
  }
  const restored = snapshot.selection ? resolveSavedSelection(snapshot.selection) : null;
  // Missing records must not silently expand a restricted view to all records.
  transposeSelectedRowIds.value = new Set(restored?.kind === "rows" ? restored.rowIds : []);
}

function captureCellTargetForRefresh(target: { rowIndex: number; col: number } | null): PersistedDataGridSelection | undefined {
  if (!target) return undefined;
  const visibleColumnIndex = visibleColumnIndexes.value.indexOf(target.col);
  if (visibleColumnIndex < 0) return undefined;
  return (
    captureDataGridSelection({
      ...selectionCaptureBase(),
      selectedRowIds: new Set(),
      selectedColumnIndexes: new Set(),
      selectedCellKeys: new Set(),
      selectionAnchor: { rowIndex: target.rowIndex, colIndex: visibleColumnIndex },
      selectionFocus: { rowIndex: target.rowIndex, colIndex: visibleColumnIndex },
      selectingAll: false,
    }) ?? undefined
  );
}

function captureRowTargetForRefresh(rowId: number | null): PersistedDataGridSelection | undefined {
  if (rowId === null) return undefined;
  return (
    captureDataGridSelection({
      ...selectionCaptureBase(),
      selectedRowIds: new Set([rowId]),
      selectedColumnIndexes: new Set(),
      selectedCellKeys: new Set(),
      selectionAnchor: null,
      selectionFocus: null,
      selectingAll: false,
    }) ?? undefined
  );
}

function captureViewportAnchorForRefresh(): { row?: PersistedDataGridSelection; fallbackDisplayIndex: number; offsetWithinRow: number } | null {
  if (showTranspose.value || displayRowCount.value === 0) return null;
  const scroller = useCanvasGridRows.value ? canvasScrollerElement() : gridScrollerElement();
  if (!scroller) return null;
  // Already viewing the top of the grid: don't anchor to the row currently
  // there. Anchoring would re-pin that row to the same on-screen offset even
  // after a refresh prepends new rows above it (e.g. newly inserted rows
  // under a DESC sort), pushing the new rows above the visible area (#8339).
  const currentScrollTop = useCanvasGridRows.value ? canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight) : scroller.scrollTop;
  if (currentScrollTop <= 0) return null;
  const rowHeight = gridRowHeight.value;
  const fallbackDisplayIndex = Math.max(0, Math.min(displayRowCount.value - 1, Math.floor(currentScrollTop / rowHeight)));
  const item = displayRowModel.value.at(fallbackDisplayIndex);
  return {
    row: item ? captureRowTargetForRefresh(item.id) : undefined,
    fallbackDisplayIndex,
    offsetWithinRow: Math.max(0, currentScrollTop - fallbackDisplayIndex * rowHeight),
  };
}

function restoreViewportAnchorAfterRefresh(anchor: { row?: PersistedDataGridSelection; fallbackDisplayIndex: number; offsetWithinRow: number }) {
  if (showTranspose.value || displayRowCount.value === 0) return;
  let displayRowIndex = anchor.fallbackDisplayIndex;
  if (anchor.row) {
    const restored = resolveSavedSelection(anchor.row);
    if (restored?.kind === "rows") displayRowIndex = restored.scrollRowIndex;
  }
  displayRowIndex = Math.max(0, Math.min(displayRowCount.value - 1, displayRowIndex));
  nextTick(() => {
    requestAnimationFrame(() => {
      const canvasMode = useCanvasGridRows.value;
      const scroller = canvasMode ? canvasScrollerElement() : gridScrollerElement();
      if (!scroller) return;
      const rowHeight = gridRowHeight.value;
      const virtualTargetTop = displayRowIndex * rowHeight + anchor.offsetWithinRow;
      const nextScrollTop = canvasMode ? canvasDomScrollTop(virtualTargetTop, scroller.clientHeight) : Math.max(0, Math.min(virtualTargetTop, scroller.scrollHeight - scroller.clientHeight));
      const virtualScroller = scrollerRef.value;
      if (!canvasMode && virtualScroller && !(virtualScroller instanceof HTMLElement)) virtualScroller.scrollToPosition?.(nextScrollTop);
      else scroller.scrollTop = nextScrollTop;
      if (canvasMode) syncCanvasViewport();
      else updateGridVerticalScrollbar(scroller);
    });
  });
}

function captureColumnTargetForRefresh(columnIndex: number | null): PersistedDataGridSelection | undefined {
  if (columnIndex === null) return undefined;
  const visibleColumnIndex = visibleColumnIndexes.value.indexOf(columnIndex);
  if (visibleColumnIndex < 0) return undefined;
  return (
    captureDataGridSelection({
      ...selectionCaptureBase(),
      selectedRowIds: new Set(),
      selectedColumnIndexes: new Set([visibleColumnIndex]),
      selectedCellKeys: new Set(),
      selectionAnchor: null,
      selectionFocus: null,
      selectingAll: false,
    }) ?? undefined
  );
}

function captureDetailsForRefresh() {
  const details = {
    sideCell: cellDetailPanelActive.value ? captureCellTargetForRefresh(detailCell.value) : undefined,
    // A refresh must not silently discard an unsaved value-editor draft: closing
    // and reopening the panel (even at the "same" cell) would re-derive its text
    // from the freshly fetched row, wiping whatever the user was typing.
    sideCellHasPendingDraft: cellDetailPanelActive.value && hasPendingDetailEditorDraft.value,
    cellDialog: cellDetailDialogOpen.value ? captureCellTargetForRefresh(cellDetailDialogTarget.value) : undefined,
    rowDialog: rowDetailDialogOpen.value ? captureRowTargetForRefresh(rowDetailDialogRowId.value) : undefined,
    columnDialog: columnDetailDialogOpen.value ? captureColumnTargetForRefresh(columnDetailDialogColumnIndex.value) : undefined,
  };
  return Object.values(details).some(Boolean) ? details : null;
}

function restoreDetailCellAfterRefresh(snapshot: PersistedDataGridSelection | undefined): { rowIndex: number; col: number } | null {
  if (!snapshot) return null;
  const restored = resolveSavedSelection(snapshot);
  if (restored?.kind !== "range") return null;
  const columnIndex = visibleColumnIndexes.value[restored.focus.colIndex];
  return columnIndex === undefined ? null : { rowIndex: restored.focus.rowIndex, col: columnIndex };
}

function restoreDetailsAfterRefresh(details: NonNullable<typeof preservedDetailsOnNextResult>) {
  // When the side panel was left open with an unsaved value-editor draft, it was
  // deliberately kept open (not closed) across this refresh, so there is nothing
  // to restore here - reassigning detailCell would re-derive the editor text from
  // the freshly fetched row and clobber the draft the user is still editing.
  if (!details.sideCellHasPendingDraft) {
    const sideCell = restoreDetailCellAfterRefresh(details.sideCell);
    if (sideCell) {
      detailCell.value = sideCell;
      showCellDetail.value = true;
      hydrateCellDetailTarget(sideCell);
    }
  }

  const cellDialog = restoreDetailCellAfterRefresh(details.cellDialog);
  if (cellDialog) openCellDetailDialog(cellDialog.rowIndex, cellDialog.col);

  if (details.rowDialog) {
    const restored = resolveSavedSelection(details.rowDialog);
    if (restored?.kind === "rows" && restored.rowIds[0] !== undefined) openRowDetailDialog(restored.rowIds[0]);
  }

  if (details.columnDialog) {
    const restored = resolveSavedSelection(details.columnDialog);
    if (restored?.kind === "columns") {
      const columnIndex = visibleColumnIndexes.value[restored.columnIndexes[0] ?? -1];
      if (columnIndex !== undefined) openColumnDetailDialog(columnIndex);
    }
  }
}

function restoreSelectionAfterRefresh(snapshot: PersistedDataGridSelection) {
  const restored = resolveSavedSelection(snapshot);
  if (!restored) return;

  if (restored.kind === "rows") {
    selectedRowIds.value = new Set(restored.rowIds);
    selection.lastClickedRowIndex.value = restored.anchorRowIndex;
  } else if (restored.kind === "columns") {
    selectedColumnIndexes.value = new Set(restored.columnIndexes);
  } else if (restored.kind === "range") {
    restoreCellSelectionState({ anchor: restored.anchor, focus: restored.focus, selectingAll: restored.selectingAll });
  } else {
    restoreCellSelectionState({ cellKeys: restored.cellKeys });
  }

  if (restored.kind === "columns") return;
  nextTick(() => {
    if (restored.kind === "range") scrollCellIntoView(restored.scrollRowIndex, restored.focus.colIndex);
    else scrollGridRowIntoView(restored.scrollRowIndex);
  });
}

function restoreTransposeRecordAfterRefresh(snapshot: PersistedDataGridSelection) {
  const restored = resolveSavedSelection(snapshot);
  if (restored?.kind !== "rows") return;
  transposeRowIndex.value = restored.scrollRowIndex;
  nextTick(() => scrollTransposeRecordIntoView(restored.scrollRowIndex));
}

/** Bounded settling envelope for a replayed tab-switch viewport. */
const MAX_VIEW_SNAPSHOT_RESTORE_FRAMES = 8;
let viewSnapshotRestoreFrame = 0;

function cancelViewSnapshotRestoreFrame() {
  if (viewSnapshotRestoreFrame) cancelAnimationFrame(viewSnapshotRestoreFrame);
  viewSnapshotRestoreFrame = 0;
}

/** Bounded integrity probe of the result the grid is currently rendering. */
/** Snapshot owner; falls back to `cacheKey` for query and data tabs. */
const viewSnapshotOwnerKey = computed(() => props.viewStateKey?.trim() || props.cacheKey?.trim() || undefined);

function currentViewProbe(): string {
  const rows = props.result.rows;
  return buildDataGridViewProbe({
    columns: props.result.columns,
    columnTypes: props.result.column_types,
    rowCount: rows.length,
    firstRow: rows[0],
    lastRow: rows[rows.length - 1],
    largeValueCells: props.result.large_value_cells,
    navigation: {
      whereInput: currentWhereInput(),
      orderByInput: effectiveOrderBy() ?? "",
      pageOffset: props.pageOffset,
      pageLimit: pageSize.value,
      sortColumn: props.sortColumn,
      sortDirection: props.sortDirection,
      sortMode: props.sortMode,
    },
  });
}

/**
 * Copy the current selection into display coordinates. O(selection size): a
 * generation match already guarantees the same dataset on return, so the
 * identity-token machinery of the refresh path (which scans every row) is not
 * needed here.
 *
 * Large row sets are represented compactly: a contiguous range (or "all" when
 * every row is selected) costs a single range pair instead of one id per row.
 */
function captureViewSelection(): { selection?: DataGridViewSelectionSnapshot; droppedSelection: boolean } {
  const selectedRowCount = selectedRowIds.value.size;
  const hasRows = selectedRowCount > 0;
  const hasCells = selectedCellKeys.value.size > 0;
  const hasColumns = selectedColumnIndexes.value.size > 0;
  const hasRange = !!selectionAnchor.value && !!selectionFocus.value;
  if (!hasRows && !hasCells && !hasColumns && !hasRange) return { selection: undefined, droppedSelection: false };

  if (hasRows) {
    const displayCount = displayRowCount.value;
    const contiguous = selectedRowCount === displayCount || selectedRowsContiguous(selectedRowIds.value);
    if (contiguous) {
      const anchorRowIndex = selection.lastClickedRowIndex.value;
      if (selectedRowCount === displayCount) {
        return { selection: { kind: "all", anchorRowIndex }, droppedSelection: false };
      }
      return { selection: { kind: "rows", rowIndexes: minimalRowRange(selectedRowIds.value), contiguous: true, anchorRowIndex }, droppedSelection: false };
    }
    const { selection: capturedRows, droppedSelection } = clampDataGridViewSelection({ kind: "rows", rowIndexes: selectedRowIdsAsDisplayIndexes(selectedRowIds.value), anchorRowIndex: selection.lastClickedRowIndex.value });
    return { selection: capturedRows.kind === "rows" && capturedRows.rowIndexes.length ? capturedRows : undefined, droppedSelection };
  }

  if (hasColumns) {
    return { selection: { kind: "columns", columnIndexes: [...selectedColumnIndexes.value] }, droppedSelection: false };
  }

  if (hasRange) {
    return {
      selection: { kind: "range", anchor: { ...selectionAnchor.value! }, focus: { ...selectionFocus.value! }, selectingAll: isSelectingAll.value || undefined, lastClickedRowIndex: selection.lastClickedRowIndex.value },
      droppedSelection: false,
    };
  }

  const { selection: capturedCells, droppedSelection } = clampDataGridViewSelection({ kind: "cells", cellKeys: [...selectedCellKeys.value], anchor: selectionAnchor.value ? { ...selectionAnchor.value } : undefined, focus: selectionFocus.value ? { ...selectionFocus.value } : undefined });
  return { selection: capturedCells.kind === "cells" && capturedCells.cellKeys.length ? capturedCells : undefined, droppedSelection };
}

/** Display indexes of the selected row ids, bounded to the displayed rows. */
function selectedRowIdsAsDisplayIndexes(selectedIds: ReadonlySet<number>): number[] {
  const indexes: number[] = [];
  for (const rowId of selectedIds) {
    const index = displayRowIndexById(rowId);
    if (index >= 0) indexes.push(index);
  }
  return indexes;
}

/**
 * True when the selected rows form a contiguous block in display order.
 * Iterates only the selected ids via the O(1) index lookup, so a single-row
 * selection on a 100k-row result stays O(1) instead of scanning every row.
 */
function selectedRowsContiguous(selectedIds: ReadonlySet<number>): boolean {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let count = 0;
  for (const rowId of selectedIds) {
    const index = displayRowIndexById(rowId);
    if (index < 0) continue;
    if (index < min) min = index;
    if (index > max) max = index;
    count += 1;
  }
  return count > 0 && max - min + 1 === count;
}

/** The [first, last] display indexes of the selected rows, when contiguous. */
function minimalRowRange(selectedIds: ReadonlySet<number>): number[] {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const rowId of selectedIds) {
    const index = displayRowIndexById(rowId);
    if (index < 0) continue;
    if (index < min) min = index;
    if (index > max) max = index;
  }
  return Number.isFinite(min) ? [min, max] : [];
}

/** Expand a [first, last] row range into every display index in between. */
function expandRowRange(range: readonly number[], displayCount: number): number[] {
  const [first, last] = range;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first) return [];
  const indexes: number[] = [];
  const end = Math.min(last, displayCount - 1);
  for (let index = first; index <= end; index += 1) indexes.push(index);
  return indexes;
}

/**
 * Capture scroll/selection before this instance is unmounted by a tab switch.
 * Skips transpose (explicitly out of scope) and grids without an owner key or
 * generation, so a snapshot can never be replayed without an identity check.
 */
function captureTabSwitchViewSnapshot() {
  if (!DATA_GRID_VIEW_SNAPSHOT_RESTORE) return;
  const ownerKey = viewSnapshotOwnerKey.value;
  if (!ownerKey || !props.viewGeneration) return;
  if (showTranspose.value) return;
  const scroller = useCanvasGridRows.value ? canvasScrollerElement() : gridScrollerElement();
  if (!scroller) return;
  const { selection, droppedSelection } = captureViewSelection();
  saveDataGridViewSnapshot({
    ownerKey,
    viewGeneration: props.viewGeneration,
    probe: currentViewProbe(),
    renderer: useCanvasGridRows.value ? "canvas" : "dom",
    rowCount: props.result.rows.length,
    columnCount: props.result.columns.length,
    viewport: { top: Math.max(0, scroller.scrollTop), left: Math.max(0, scroller.scrollLeft) },
    selection,
    selectionDropped: droppedSelection || undefined,
  });
}

/**
 * Replay a tab-switch snapshot captured from a previous instance of the same
 * logical result. Every gate must pass; any mismatch degrades to a clean start
 * rather than a partial restore.
 */
function restoreTabSwitchViewSnapshot() {
  if (!DATA_GRID_VIEW_SNAPSHOT_RESTORE) return;
  const ownerKey = viewSnapshotOwnerKey.value;
  if (!ownerKey || !props.viewGeneration) return;
  if (showTranspose.value) return;
  const snapshot = peekDataGridViewSnapshot(ownerKey);
  if (!snapshot) return;
  if (snapshot.viewGeneration !== props.viewGeneration) return;
  if (snapshot.renderer !== (useCanvasGridRows.value ? "canvas" : "dom")) return;
  if (snapshot.probe !== currentViewProbe()) return;

  // The selection rides along for free: indexes stay valid under a generation
  // match, and out-of-range entries simply never match any display row.
  const capturedSelection = snapshot.selection;
  if (capturedSelection) {
    if (capturedSelection.kind === "cells") {
      if (capturedSelection.cellKeys.length) restoreCellSelectionState({ cellKeys: new Set(capturedSelection.cellKeys) });
    } else if (capturedSelection.kind === "range") {
      restoreCellSelectionState({ anchor: capturedSelection.anchor, focus: capturedSelection.focus, selectingAll: capturedSelection.selectingAll === true });
      if (capturedSelection.lastClickedRowIndex != null) selection.lastClickedRowIndex.value = capturedSelection.lastClickedRowIndex;
    } else if (capturedSelection.kind === "columns") {
      selectedColumnIndexes.value = new Set(capturedSelection.columnIndexes);
    } else if (capturedSelection.kind === "rows") {
      const indexes = capturedSelection.contiguous ? expandRowRange(capturedSelection.rowIndexes, displayRowCount.value) : capturedSelection.rowIndexes;
      selectedRowIds.value = new Set(indexes.map((index) => displayRowModel.value.idAt(index)).filter((id): id is number => typeof id === "number"));
      if (capturedSelection.anchorRowIndex != null) selection.lastClickedRowIndex.value = capturedSelection.anchorRowIndex;
    } else if (capturedSelection.kind === "all") {
      selectedRowIds.value = new Set(displayRowModel.value.ids());
      if (capturedSelection.anchorRowIndex != null) selection.lastClickedRowIndex.value = capturedSelection.anchorRowIndex;
    }
  }

  // DOM virtualization and canvas layout can report an incomplete scroll height
  // for more than a frame, which would clamp the saved position to the top.
  // Mirror `restoreScrollAcrossFrames`: immediate, then nextTick, then a
  // bounded rAF settling loop that stops once the position sticks.
  let settled = false;
  let previousMaxTop = -1;
  const applyView = (): boolean => {
    const scroller = useCanvasGridRows.value ? canvasScrollerElement() : gridScrollerElement();
    if (!scroller) return false;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const targetTop = Math.min(Math.max(0, snapshot.viewport.top), maxTop);
    const targetLeft = Math.min(Math.max(0, snapshot.viewport.left), maxLeft);
    scroller.scrollTop = targetTop;
    scroller.scrollLeft = targetLeft;
    if (useCanvasGridRows.value) syncCanvasViewport();
    const accepted = Math.abs(scroller.scrollTop - targetTop) < 0.5 && Math.abs(scroller.scrollLeft - targetLeft) < 0.5;
    // A saved offset of 0 is settled as soon as it is accepted. Otherwise the
    // scroller must be tall enough to hold the saved position AND its measured
    // geometry must hold still — an unmeasured virtual scroller clamps the
    // target to 0 and would otherwise be mistaken for a finished restore.
    const roomForSavedTop = maxTop >= snapshot.viewport.top;
    const stable = maxTop === previousMaxTop;
    previousMaxTop = maxTop;
    return accepted && (snapshot.viewport.top === 0 || (roomForSavedTop && stable));
  };
  const attempt = (): boolean => {
    if (settled || !applyView()) return settled;
    settled = true;
    cancelViewSnapshotRestoreFrame();
    consumeDataGridViewSnapshot(ownerKey);
    // Report a dropped selection only once the restore it belongs to actually
    // happened — never while merely leaving the tab.
    if (snapshot.selectionDropped && shouldNotifyOverBudgetSelection(ownerKey, props.viewGeneration!)) {
      toast(t("grid.viewSnapshotSelectionNotRestored"), 4000);
    }
    return true;
  };
  if (attempt()) return;
  nextTick(() => {
    if (attempt()) return;
    if (typeof requestAnimationFrame !== "function") return;
    let frames = 0;
    const onFrame = () => {
      if (attempt()) return;
      frames += 1;
      if (frames >= MAX_VIEW_SNAPSHOT_RESTORE_FRAMES) return;
      viewSnapshotRestoreFrame = requestAnimationFrame(onFrame);
    };
    viewSnapshotRestoreFrame = requestAnimationFrame(onFrame);
  });
}

const multiRowCount = computed(() => {
  if (hasRowSelection.value) return selectedRowCount.value;
  const range = selectedRange.value;
  if (range && range.startRow !== range.endRow) return Math.abs(range.endRow - range.startRow) + 1;
  return 1;
});

// The MongoDB collection grid keeps int32/int64/decimal128 scalars as typed text
// (`NumberLong("-7")`, `{"$numberDecimal":"-12.5"}`). Resolving those here keeps
// SUM/AVG over a whole column equal to every number in that column.
const selectionSummaryOptions = computed<SelectionSummaryOptions>(() => (usesMongoDocumentGridValues.value ? { numericValue: mongoDocumentGridNumericValue } : {}));

// 框选拖拽中不物化 selectedCells / 不做数值汇总（大选区下这是 DOM 卡顿主因）
const selectionSummary = computed(() => {
  if (!hasCellSelection.value) return null;
  if (isSelectingCells.value) {
    return createPendingSelectionSummary(selectedCellCount.value, multiRowCount.value);
  }
  return summarizeSelection(selectedCells.value, selectionSummaryOptions.value);
});
const selectionSummarySumText = computed(() => {
  if (isSelectingCells.value) return "…";
  const summary = selectionSummary.value;
  if (!summary) return "0";
  return formatSelectionAggregate(summary.sum);
});
const selectionSummaryAverageText = computed(() => {
  if (isSelectingCells.value) return "…";
  return formatSelectionAverage(selectionSummary.value?.average);
});
const selectionSummaryMedianText = computed(() => {
  if (isSelectingCells.value) return "…";
  return formatSelectionAverage(selectionSummary.value?.median);
});
const selectionSummaryMinText = computed(() => {
  if (isSelectingCells.value) return "…";
  const min = selectionSummary.value?.min;
  return typeof min === "string" ? formatSelectionAggregate(min) : "—";
});
const selectionSummaryMaxText = computed(() => {
  if (isSelectingCells.value) return "…";
  const max = selectionSummary.value?.max;
  return typeof max === "string" ? formatSelectionAggregate(max) : "—";
});

const isMultiRow = computed(() => multiRowCount.value > 1);

// Navicat 风格选区形态：单个单元格细边框，多格范围浅色填充 + 一圈细外框；
// 离散点选（Ctrl）退回逐格描边
const selectionFramesData = computed(() =>
  resolveDataGridSelectionFrames({
    sparseCellCount: selectedCellKeys.value.size,
    hasColumnSelection: hasColumnSelection.value,
    selectedColumnIndexes: selectedColumnIndexes.value,
    selectedRange: selectedRange.value,
    rowCount: displayRowCount.value,
  }),
);
const selectionUsesOuterFrame = computed(() => dataGridSelectionUsesOuterFrame(selectionFramesData.value.frames));
// DOM 框选拖拽：overlay 只画外框（与 canvas strokeRect 一致），填充仍走格子 cell-selected
const domSelectionDragOverlayActive = computed(() => {
  if (!isSelectingCells.value || dataGridRenderMode.value === "canvas") return false;
  const range = selectedRange.value;
  if (!range) return false;
  return range.startRow !== range.endRow || range.startCol !== range.endCol;
});
const domGridScrollTop = ref(0);

function selectionFrameKindForCell(rowIndex: number, visibleColIdx: number): "single" | "range" | null {
  const frames = selectionFramesData.value.frames;
  if (frames.length === 0) return null;
  // 框选热路径：已确定是多格外框时，选中格必为 range，避免再扫 frames
  if (selectionUsesOuterFrame.value && frames.length === 1) {
    const frame = frames[0]!;
    if (rowIndex < frame.startRow || rowIndex > frame.endRow || visibleColIdx < frame.startCol || visibleColIdx > frame.endCol) return null;
    return "range";
  }
  return dataGridSelectionFrameKindAtCell(frames, rowIndex, visibleColIdx);
}

// 行号的选区覆盖指示（Navicat 风格），但行选中（--selected）和行状态色（新增/编辑/删除）优先，
// 与 canvas 渲染器的 rowNumberFill 优先级顺序保持一致
function rowNumberShowsSelectionTint(item: RowItem): boolean {
  if (isSelectingAll.value) return false;
  if (isRowSelected(item.id)) return false;
  if (item.status !== "clean") return false;
  const frames = selectionFramesData.value.frames;
  return frames.length > 0 && dataGridFrameCoversRow(frames, item.displayIndex);
}

// 多格范围的外框：松手后用单元格 bitmask class；拖拽中改由 overlay 画一圈外框（与 canvas 一致，文字仍在格子里）
function selectionFrameEdgeClass(rowIndex: number, visibleColIdx: number): string {
  if (domSelectionDragOverlayActive.value || !selectionUsesOuterFrame.value) return "";
  const mask = dataGridSelectionEdgeMask(selectionFramesData.value.frames, rowIndex, visibleColIdx);
  return mask === 0 ? "" : `cell-sel-frame-${mask}`;
}

const domSelectionDragOverlayStyle = computed((): CSSProperties | undefined => {
  if (!domSelectionDragOverlayActive.value) return undefined;
  const range = selectedRange.value;
  if (!range) return undefined;
  const startCol = range.startCol;
  const endCol = range.endCol;
  const startFrozen = startCol < frozenColumnCount.value;
  const endFrozen = endCol < frozenColumnCount.value;
  const left = rowNumberWidth.value + (renderedColumnOffsets.value[startCol] ?? 0) - (startFrozen ? 0 : gridHorizontalScrollLeft.value);
  const right = rowNumberWidth.value + (renderedColumnOffsets.value[endCol] ?? 0) + (renderedColumnWidths.value[endCol] ?? 0) - (endFrozen ? 0 : gridHorizontalScrollLeft.value);
  const top = range.startRow * gridRowHeight.value - domGridScrollTop.value;
  const bottom = (range.endRow + 1) * gridRowHeight.value - domGridScrollTop.value;
  const viewportWidth = gridViewportWidth.value;
  const scroller = gridScrollerElement();
  const viewportHeight = scroller?.clientHeight ?? 0;
  const clippedLeft = Math.max(rowNumberWidth.value, left);
  const clippedTop = Math.max(0, top);
  const clippedRight = viewportWidth > 0 ? Math.min(viewportWidth, right) : right;
  const clippedBottom = viewportHeight > 0 ? Math.min(viewportHeight, bottom) : bottom;
  const width = clippedRight - clippedLeft;
  const height = clippedBottom - clippedTop;
  if (width < 1 || height < 1) return undefined;
  return {
    left: `${clippedLeft}px`,
    top: `${clippedTop}px`,
    width: `${width}px`,
    height: `${height}px`,
  };
});

function stopReleasedSelectionGesture(event: MouseEvent): boolean {
  if ((event.buttons & 1) !== 0) return false;
  let stopped = false;
  if (isSelectingCells.value) {
    finishCellSelection();
    stopped = true;
  }
  if (selection.isSelectingRows.value) {
    selection.finishRowSelection();
    stopped = true;
  }
  return stopped;
}

const resultCellHoverPreview = shallowRef<{ text: string; style: CSSProperties } | null>(null);
let resultCellHoverTimer: ReturnType<typeof setTimeout> | undefined;

function clearResultCellHoverPreview() {
  clearTimeout(resultCellHoverTimer);
  resultCellHoverTimer = undefined;
  resultCellHoverPreview.value = null;
}

function scheduleResultCellHoverPreview(rowIndex: number, visibleColIdx: number, actualColIdx: number, event: MouseEvent) {
  const item = displayItemAt(rowIndex);
  const surface = event.currentTarget;
  if (!isResultsContext.value || event.buttons || !item || typeof item.data[actualColIdx] !== "string" || !(surface instanceof HTMLElement)) return;
  const { clientX, clientY } = event;
  clearResultCellHoverPreview();
  resultCellHoverTimer = setTimeout(() => {
    resultCellHoverTimer = undefined;
    const currentItem = displayItemAt(rowIndex);
    if (currentItem?.id !== item.id || !surface.isConnected || isScrolling.value || editingCell.value || readonlyTextCell.value) return;
    const text = formatGridItemCell(currentItem, actualColIdx);
    if (!text.trim()) return;
    const overflows = useCanvasGridRows.value ? canvasCellContentOverflows(currentItem, actualColIdx, visibleColIdx) : surface.scrollWidth > surface.clientWidth || /[\r\n]/.test(text);
    if (!overflows) return;
    resultCellHoverPreview.value = {
      text: limitDataGridCellDisplay(text, 300),
      style: {
        left: `clamp(8px, ${clientX}px, max(8px, calc(100vw - 20rem - 8px)))`,
        ...(clientY < window.innerHeight / 2 ? { top: `${clientY + 14}px` } : { bottom: `${window.innerHeight - clientY + 14}px` }),
      },
    };
  }, 450);
}

watch([isScrolling, () => props.result, dataGridRenderMode], clearResultCellHoverPreview);
onDeactivated(clearResultCellHoverPreview);
onUnmounted(clearResultCellHoverPreview);

function onCellMouseenter(rowIndex: number, visibleColIdx: number, actualColIdx: number, event: MouseEvent) {
  stopReleasedSelectionGesture(event);
  if (!isSelectingCells.value) {
    quickDownloadMenuCell.value = retainBinaryCellDownloadMenuForHover(quickDownloadMenuCell.value, { rowIndex, col: actualColIdx });
    if (!isScrolling.value) {
      hoveredDetailCell.value = { rowIndex, col: actualColIdx };
      scheduleResultCellHoverPreview(rowIndex, visibleColIdx, actualColIdx, event);
    }
  }
  if (isCellSelectionDragConfirmed()) extendCellSelection(rowIndex, visibleColIdx);
}

function onCellMouseleave(rowIndex: number, actualColIdx: number) {
  if (isScrolling.value) return;
  if (hoveredDetailCell.value?.rowIndex === rowIndex && hoveredDetailCell.value.col === actualColIdx) {
    clearResultCellHoverPreview();
    hoveredDetailCell.value = null;
  }
}

function quickDownloadMenuOpenFor(rowIndex: number, actualColIdx: number): boolean {
  return quickDownloadMenuCell.value?.rowIndex === rowIndex && quickDownloadMenuCell.value.col === actualColIdx;
}

function handleQuickDownloadMenuOpenChange(open: boolean, rowIndex: number, actualColIdx: number) {
  if (open) {
    quickDownloadMenuCell.value = { rowIndex, col: actualColIdx };
    hoveredDetailCell.value = { rowIndex, col: actualColIdx };
    return;
  }
  if (quickDownloadMenuOpenFor(rowIndex, actualColIdx)) {
    quickDownloadMenuCell.value = null;
  }
}

function cellDetailButtonVisible(rowIndex: number, actualColIdx: number) {
  if (isScrolling.value) return false;
  return (hoveredDetailCell.value?.rowIndex === rowIndex && hoveredDetailCell.value.col === actualColIdx) || quickDownloadMenuOpenFor(rowIndex, actualColIdx) || (cellDetailPanelActive.value && detailCell.value?.rowIndex === rowIndex && detailCell.value.col === actualColIdx);
}

function affectedRowIds(): number[] {
  if (hasRowSelection.value && selectedRowCount.value > 0) {
    return [...selectedRowIds.value].filter((rowId) => !getRowItem(rowId)?.isDraft);
  }
  if (contextCell.value?.col === -1 && contextCell.value.rowId !== undefined) {
    const item = getRowItem(contextCell.value.rowId);
    return item && !item.isDraft ? [item.id] : [];
  }
  const range = selectedRange.value;
  if (range && range.startRow !== range.endRow) {
    const minRow = Math.min(range.startRow, range.endRow);
    const maxRow = Math.max(range.startRow, range.endRow);
    return displayRowModel.value
      .slice(minRow, maxRow + 1)
      .filter((ref) => !("isDraft" in ref && ref.isDraft) && transposeIncludesRow(ref.id))
      .map((ref) => ref.id);
  }
  return [];
}

function targetColumnIndexes(): number[] {
  if (hasColumnSelection.value && selectedColumnIndexes.value.size > 0) {
    return [...selectedColumnIndexes.value].sort((a, b) => a - b);
  }
  if (contextHeaderVisibleColIdx.value !== null && contextHeaderVisibleColIdx.value !== undefined) {
    return [contextHeaderVisibleColIdx.value];
  }
  if (contextHeaderColumnIndex.value !== null) {
    const idx = visibleColumnIndexes.value.indexOf(contextHeaderColumnIndex.value);
    if (idx >= 0) return [idx];
  }
  return [];
}

const hasSelectedRows = computed(() => affectedRowIds().length > 0);
const hasSelectedColumns = computed(() => targetColumnIndexes().length > 0);

function activeCellSelectionTarget(): { rowIds: number[]; columnIndexes: number[] } | null {
  if (selectedCellMatrix.value && selectedCellMatrix.value.rowIndexes.length > 0 && selectedCellMatrix.value.columnIndexes.length > 0) {
    const rowIds = selectedCellMatrix.value.rowIndexes
      .map((rowIndex) => displayItemAt(rowIndex))
      .filter((item): item is RowItem => !!item && !item.isDraft)
      .map((item) => item.id);
    if (rowIds.length > 0) {
      return {
        rowIds,
        columnIndexes: selectedCellMatrix.value.columnIndexes.slice(),
      };
    }
  }
  return null;
}

const hasSelectedCells = computed(() => !hasRowSelection.value && !hasColumnSelection.value && hasCellSelection.value && !!activeCellSelectionTarget());

function deletableRowIds(rowIds: number[]): number[] {
  const eligible = rowIds.filter((rowId) => canDeleteRowItem(getRowItem(rowId)));
  // A custom row-safety predicate is an all-or-nothing contract. Never silently
  // drop an unsafe row from a multi-row request while deleting its neighbors.
  if (props.customSaveHandler?.canDeleteRow && eligible.length !== rowIds.length) return [];
  return eligible;
}

function exportSelectedRowsCsv() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return exportCsv({ rowIds, columnIndexes });
}

function exportSelectedRowsXlsx() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return exportXlsx({ rowIds, columnIndexes });
}

function openSelectedRowsXlsx() {
  const cellTarget = activeCellSelectionTarget();
  if (cellTarget) return openXlsx(cellTarget);
  const rowIds = affectedRowIds();
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  if (rowIds.length === 0 && columnIndexes === undefined) return openXlsx();
  return openXlsx({ rowIds: rowIds.length > 0 ? rowIds : undefined, columnIndexes });
}

function exportSelectedRowsXlsxWithSql() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return exportXlsxWithSql({ rowIds, columnIndexes });
}

function exportSelectedRowsJson() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return exportJson({ rowIds, columnIndexes });
}

function exportSelectedRowsMarkdown() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return isTransposeMode.value ? exportTransposedRecordsMarkdown(rowIds, columnIndexes) : exportMarkdown({ rowIds, columnIndexes });
}

function exportTransposedRecordsMarkdown(rowIds: number[], selectedColumnIndexes?: number[]) {
  if (!rowIds.length) return;
  const visibleIndexBySource = new Map(visibleColumnIndexes.value.map((sourceIndex, visibleIndex) => [sourceIndex, visibleIndex]));
  const selectedColumns = selectedColumnIndexes ? new Set(selectedColumnIndexes) : undefined;
  const columnIndexes = transposeRows.value.flatMap(({ columnIndex }) => {
    const visibleIndex = visibleIndexBySource.get(columnIndex);
    return visibleIndex === undefined || (selectedColumns && !selectedColumns.has(visibleIndex)) ? [] : [visibleIndex];
  });
  return exportMarkdown({ rowIds, columnIndexes, transposeRecords: true });
}

function exportDisplayedMarkdown(currentPage = false) {
  if (!isTransposeMode.value) return currentPage ? exportCurrentPageMarkdown() : exportMarkdown();
  const rowIds = transposeScopeRecordIndexes.value.flatMap((index) => {
    const item = displayItemAt(index);
    return item && !item.isDraft ? [item.id] : [];
  });
  return exportTransposedRecordsMarkdown(rowIds);
}

function exportSelectedRowsHtml() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return exportHtml({ rowIds, columnIndexes });
}

function exportSelectedRowsSql() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return exportSql({ rowIds, columnIndexes });
}

function exportSelectedRowsTxt() {
  const rowIds = affectedRowIds();
  if (rowIds.length === 0) return;
  const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes() : undefined;
  return exportTxt({ rowIds, columnIndexes });
}

function exportSelectedColumnsCsv() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportCsv({ rowIds, columnIndexes });
}

function exportSelectedColumnsXlsx() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportXlsx({ rowIds, columnIndexes });
}

function exportSelectedColumnsXlsxWithSql() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportXlsxWithSql({ rowIds, columnIndexes });
}

function exportSelectedColumnsJson() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportJson({ rowIds, columnIndexes });
}

function exportSelectedColumnsMarkdown() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportMarkdown({ rowIds, columnIndexes });
}

function exportSelectedColumnsHtml() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportHtml({ rowIds, columnIndexes });
}

function exportSelectedColumnsSql() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportSql({ rowIds, columnIndexes });
}

const showSelectedColumnsUpdateExport = computed(() => hasColumnSelection.value && props.databaseType !== "mongodb" && !extractorUnavailableForDatabase("sql-updates", props.databaseType));

function exportSelectedColumnsUpdateSql() {
  if (!showSelectedColumnsUpdateExport.value) return;
  return exportWithExtractor("sql-updates");
}

function exportSelectedColumnsTxt() {
  const columnIndexes = targetColumnIndexes();
  if (columnIndexes.length === 0) return;
  const rowIds = hasSelectedRows.value ? affectedRowIds() : undefined;
  return exportTxt({ rowIds, columnIndexes });
}

function exportSelectedCellsCsv() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportCsv(target);
}

function exportSelectedCellsXlsx() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportXlsx(target);
}

function exportSelectedCellsXlsxWithSql() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportXlsxWithSql(target);
}

function exportSelectedCellsJson() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportJson(target);
}

function exportSelectedCellsMarkdown() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportMarkdown(target);
}

function exportSelectedCellsHtml() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportHtml(target);
}

function exportSelectedCellsSql() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportSql(target);
}

function exportSelectedCellsTxt() {
  const target = activeCellSelectionTarget();
  if (!target) return;
  return exportTxt(target);
}

// Preview actions index columns by actual data position; the cell selection
// matrix and column selection track visible grid positions.
function cellSelectionTargetWithActualColumns(cellTarget: { rowIds: number[]; columnIndexes: number[] }): { rowIds: number[]; columnIndexes: number[] } {
  return { rowIds: cellTarget.rowIds, columnIndexes: cellTarget.columnIndexes.map(actualColumnIndex) };
}

function previewActionTargetSelection(): { rowIds: number[]; columnIndexes?: number[] } {
  if (hasRowSelection.value && selectedRowCount.value > 0) {
    const rowIds = [...selectedRowIds.value].filter((rowId) => !getRowItem(rowId)?.isDraft);
    const columnIndexes = hasSelectedColumns.value ? targetColumnIndexes().map(actualColumnIndex) : undefined;
    return { rowIds, columnIndexes };
  }
  if (contextCell.value && contextCell.value.rowId !== undefined) {
    const item = getRowItem(contextCell.value.rowId);
    const colIdx = contextCell.value.col >= 0 ? contextCell.value.col : undefined;
    if (item && !item.isDraft) {
      const cellTarget = activeCellSelectionTarget();
      if (cellTarget && cellTarget.rowIds.includes(item.id)) {
        return cellSelectionTargetWithActualColumns(cellTarget);
      }
      return { rowIds: [item.id], columnIndexes: colIdx !== undefined ? [colIdx] : undefined };
    }
  }
  const cellTarget = activeCellSelectionTarget();
  if (cellTarget && cellTarget.rowIds.length > 0) {
    return cellSelectionTargetWithActualColumns(cellTarget);
  }
  const range = selectedRange.value;
  if (range) {
    const minRow = Math.min(range.startRow, range.endRow);
    const maxRow = Math.max(range.startRow, range.endRow);
    const rowIds = displayRowModel.value
      .slice(minRow, maxRow + 1)
      .filter((ref) => !("isDraft" in ref && ref.isDraft) && transposeIncludesRow(ref.id))
      .map((ref) => ref.id);
    const minCol = Math.min(range.startCol, range.endCol);
    const maxCol = Math.max(range.startCol, range.endCol);
    const columnIndexes = Array.from({ length: maxCol - minCol + 1 }, (_, i) => actualColumnIndex(minCol + i));
    if (rowIds.length > 0) {
      return { rowIds, columnIndexes };
    }
  }
  return { rowIds: [] };
}

function executePreviewAction(action: PreviewAction) {
  const target = previewActionTargetSelection();
  const config = action.execute({
    result: props.result,
    selectedRowIds: target.rowIds,
    selectedColumnIndexes: target.columnIndexes,
    displayRowRefs: displayRowRefs.value.filter((ref) => "sourceIndex" in ref),
  });
  if (config) {
    previewDialogConfig.value = config;
    previewDialogOpen.value = true;
  } else if (action.id === "geometry-map-preview") {
    toast(t("grid.layerPreviewNoGeometryData"), 3000);
  }
}

function isRowActive(index: number): boolean {
  const item = displayItemAt(index);
  if (item && isRowSelected(item.id)) return true;
  const range = selectedRange.value;
  if (!range) return false;
  const coversAllVisibleRows = range.startRow === 0 && range.endRow >= displayRowCount.value - 1;
  const coversAllVisibleColumns = range.startCol === 0 && range.endCol >= visibleColumnCount.value - 1;
  if (coversAllVisibleRows && !coversAllVisibleColumns) return false;
  return index >= range.startRow && index <= range.endRow;
}

const contextRowItem = computed(() => (contextCell.value ? getRowItem(contextCell.value.rowId) : undefined));
const contextColumn = computed(() => {
  if (!contextCell.value || contextCell.value.col < 0) return null;
  return props.result.columns[contextCell.value.col] ?? null;
});
const contextCellDetail = computed(() => {
  const cell = contextCell.value;
  if (!cell || cell.col < 0) return null;
  return cellDetailFor(cell.rowIndex, cell.col);
});
// The MongoDB collection grid stores an internal sentinel for explicit BSON
// null; detail panes must render display text instead of leaking that marker.
function gridDetailRawValue(value: CellValue): string {
  return usesMongoDocumentGridValues.value ? (mongoDocumentGridDisplayText(value) ?? displayCellValue(value)) : displayCellValue(value);
}

function gridDetailIsNullValue(value: CellValue): boolean {
  return value === null || (usesMongoDocumentGridValues.value && value === MONGO_DOCUMENT_GRID_NULL);
}

function cellDetailFor(rowIndex: number, columnIndex: number): DataGridCellDetail | null {
  const item = displayItemAt(rowIndex);
  if (!item) return null;
  return buildDataGridCellDetail({
    rowIndex,
    rowId: item.id,
    row: item.data,
    columns: props.result.columns,
    columnIndex,
    typeByColumn: columnTypeMap.value,
    resultColumnTypes: props.result.column_types,
    commentByColumn: columnCommentMap.value,
    displayValue: (value, index) => formatCellCached(value, index),
    rawValue: gridDetailRawValue,
    isNullValue: gridDetailIsNullValue,
    isEditable: canEditGridCellDetail({
      canEditCell: canEditCellItem(item, columnIndex),
      isDraft: !!item.isDraft,
    }),
    databaseType: resolvedDatabaseType.value,
    isValuePreviewTruncated: isLargeValuePreview(item, columnIndex),
    pendingDecodePlaceholder: isPendingDecode(item, columnIndex) ? t("grid.largeValuePendingDecode") : undefined,
  });
}

const activeCellDetail = computed(() => {
  const cell = detailCell.value;
  return cell ? cellDetailFor(cell.rowIndex, cell.col) : null;
});

const activeCellDetailCanRevert = computed(() => {
  const detail = activeCellDetail.value;
  if (!detail?.isEditable) return false;
  return canRevertCellItem(getRowItem(detail.rowId), detail.colIndex);
});

function columnSourceText(actualColIdx: number): string | undefined {
  return dataGridColumnSourceText(props.queryDisplaySourceColumns?.[actualColIdx]);
}

function columnInfoText(actualColIdx: number, includeName = true): string {
  const column = props.result.columns[actualColIdx];
  if (column === undefined) return "";
  const metadata = tableColumnForGridColumn(actualColIdx);
  return [includeName ? column : undefined, allColumnTypes.value[actualColIdx], metadata ? `${t("structureEditor.nullable")}: ${t(metadata.is_nullable ? "structureEditor.yes" : "structureEditor.no")}` : undefined, resolvedColumnComment(column, actualColIdx)].filter(Boolean).join(" · ");
}

const selectedColumnInfo = computed(() => {
  if (!columnCommentsInInfoArea.value || hasRowSelection.value) return "";
  const visibleIndex = hasColumnSelection.value ? [...selectedColumnIndexes.value][0] : selectionFocus.value?.colIndex;
  const actualIndex = visibleIndex === undefined ? undefined : visibleColumnIndexes.value[visibleIndex];
  return actualIndex === undefined ? "" : columnInfoText(actualIndex);
});

const canShowMongoJsonPreview = computed(() => props.databaseType === "mongodb" && !!props.result.mongo_documents && props.result.mongo_documents.length === props.result.rows.length);
const mongoJsonPreviewOpen = computed(() => showMongoJsonPreview.value && canShowMongoJsonPreview.value);
const cellDetailPanelPinned = computed(() => settingsStore.editorSettings.cellDetailPanelLayout === "right-pinned");
const cellDetailPanelActive = computed(() => showCellDetail.value || (cellDetailPanelPinned.value && !cellDetailDialogDefault.value && !mongoJsonPreviewOpen.value));
const activeMongoJsonDocument = computed(() => {
  if (!mongoJsonPreviewOpen.value) return undefined;
  const selectedCell = currentSelectedCellPosition();
  if (!selectedCell) return undefined;
  const item = displayItemAt(selectedCell.rowIndex);
  return item?.sourceIndex === undefined ? undefined : props.result.mongo_documents?.[item.sourceIndex];
});
function* visibleMongoDocuments() {
  const documents = props.result.mongo_documents ?? [];
  for (const row of displayRowModel.value.rows()) {
    if ("sourceIndex" in row) yield mongoDocumentRelaxedExtendedJson(documents[row.sourceIndex]);
  }
}

function formatMongoJsonPreview(limit = Infinity): string {
  if (!mongoJsonPreviewOpen.value) return "";
  try {
    if (mongoJsonPreviewScope.value === "selected") {
      const document = activeMongoJsonDocument.value;
      return document === undefined ? "" : (JSON.stringify(mongoDocumentRelaxedExtendedJson(document), null, 2) ?? "").slice(0, limit);
    }
    return formatMongoPageJson(visibleMongoDocuments(), limit);
  } catch {
    return "";
  }
}
const mongoJsonPreviewLimit = computed(() => (mongoJsonPreviewScope.value === "page" ? MONGO_PAGE_JSON_PREVIEW_MAX_LENGTH : CELL_DETAIL_VALUE_PREVIEW_MAX_LENGTH));
const mongoJsonPreview = computed(() => formatMongoJsonPreview(mongoJsonPreviewLimit.value + 1));
const mongoJsonPreviewText = computed(() => mongoJsonPreview.value.slice(0, mongoJsonPreviewLimit.value));
const mongoJsonPreviewTruncated = computed(() => mongoJsonPreviewText.value.length < mongoJsonPreview.value.length);
const mongoJsonPreviewUsesCodeEditor = computed(() => !!mongoJsonPreviewText.value && !mongoJsonPreviewTruncated.value);

watch(canShowMongoJsonPreview, (available) => {
  if (!available) showMongoJsonPreview.value = false;
});

// Result-set switches remount the grid, but re-executing the same result set
// keeps this component alive. Clear the ephemeral preview before fresh query
// data arrives so it cannot retain a stale row selection or drawer state.
watch(
  () => props.loading,
  (loading) => {
    if (loading) showMongoJsonPreview.value = false;
  },
);

const dialogCellDetail = computed(() => {
  const target = cellDetailDialogTarget.value;
  return target ? cellDetailFor(target.rowIndex, target.col) : null;
});

const cellDetailJsonFormatted = computed(() => settingsStore.editorSettings.cellDetailJsonFormatted);
const cellDetailMetadataCollapsed = computed(() => settingsStore.editorSettings.cellDetailMetadataCollapsed);
const sideDetailJsonView = computed(() => cellDetailJsonFormatted.value && !!activeCellDetail.value?.formattedJson);

const rowDetail = computed(() => {
  if (rowDetailDialogRowId.value === null) return null;
  const item = getRowItem(rowDetailDialogRowId.value);
  if (!item) return null;
  return buildDataGridRowDetail({
    rowIndex: item.displayIndex,
    rowId: item.id,
    row: item.data,
    columns: props.result.columns,
    columnIndexes: visibleColumnIndexes.value,
    typeByColumn: columnTypeMap.value,
    resultColumnTypes: props.result.column_types,
    commentByColumn: columnCommentMap.value,
    displayValue: (value, index) => formatCellCached(value, index),
    rawValue: gridDetailRawValue,
    isNullValue: gridDetailIsNullValue,
    isEditableColumn: (columnIndex) =>
      canEditGridCellDetail({
        canEditCell: canEditCellItem(item, columnIndex),
        isDraft: !!item.isDraft,
      }),
    isValuePreviewTruncated: (columnIndex) => isLargeValuePreview(item, columnIndex),
    pendingDecodePlaceholder: (columnIndex) => (isPendingDecode(item, columnIndex) ? t("grid.largeValuePendingDecode") : undefined),
  });
});

const columnDetail = computed(() => {
  if (columnDetailDialogColumnIndex.value === null) return null;
  const columnIndex = columnDetailDialogColumnIndex.value;
  return buildDataGridColumnDetail({
    rows: displayItems.value
      .filter((item) => !item.isDraft)
      .map((item) => ({
        rowIndex: item.displayIndex,
        rowId: item.id,
        row: item.data,
        isEditable: canEditGridCellDetail({
          canEditCell: canEditCellItem(item, columnIndex),
          isDraft: !!item.isDraft,
        }),
        isValuePreviewTruncated: isLargeValuePreview(item, columnIndex),
        pendingDecodePlaceholder: isPendingDecode(item, columnIndex) ? t("grid.largeValuePendingDecode") : undefined,
      })),
    columns: props.result.columns,
    columnIndex,
    typeByColumn: columnTypeMap.value,
    resultColumnTypes: props.result.column_types,
    commentByColumn: columnCommentMap.value,
    comment: resolvedColumnComment(props.result.columns[columnIndex] ?? "", columnIndex),
    displayValue: (value, index) => formatCellCached(value, index),
    rawValue: gridDetailRawValue,
    isNullValue: gridDetailIsNullValue,
  });
});

watch(cellDetailDialogOpen, (open) => {
  if (!open) cellDetailDialogTarget.value = null;
});

watch(rowDetailDialogOpen, (open) => {
  if (!open) {
    rowDetailDialogRowId.value = null;
  }
});

watch(columnDetailDialogOpen, (open) => {
  if (!open) {
    columnDetailDialogColumnIndex.value = null;
  }
});

// The "referenced row" tab is offered for foreign-key cells; defined before the tab list because a watcher reads that list during setup.
const foreignKeyRowPreviewAvailable = computed(() => {
  const cell = detailCell.value;
  return !!cell && canvasCellForeignKey(cell.rowIndex, cell.col) !== null;
});

const activeCellDetailTabs = computed(() => {
  const detail = activeCellDetail.value;
  return visibleCellDetailTabs({
    isEditable: !!detail?.isEditable,
    hasBinaryHexViewer: isBinaryCellColumnType(detail?.type),
    hasForeignKeyPreview: foreignKeyRowPreviewAvailable.value,
  });
});

const activeBinaryHexBytes = computed(() => {
  if (activeCellDetailTab.value !== "hexViewer") return null;
  const detail = activeCellDetail.value;
  return detail ? parseBinaryCellBytes(detail.value, detail.type, resolvedDatabaseType.value) : null;
});

const activeBinaryHexRows = computed(() => (activeBinaryHexBytes.value ? buildBinaryHexViewRows(activeBinaryHexBytes.value) : []));
const activeBinaryHexByteCount = computed(() => activeBinaryHexBytes.value?.length ?? 0);

watch(activeCellDetailTabs, (tabs) => {
  if (!tabs.includes(activeCellDetailTab.value)) {
    activeCellDetailTab.value = defaultCellDetailTab();
  }
});

const hasPendingInlineEditorDraft = computed(() => {
  const cell = editingCell.value;
  if (!cell) return false;
  const item = getRowItem(cell.rowId);
  if (!item || item.isDeleted) return false;
  const originalValue = inlineCellEditorText(item.data[cell.col] ?? null, cell.col);
  return editValue.value !== originalValue;
});

const detailSqlConditionCopy = ref<PreparedCopyValue>({
  key: "",
  text: "",
  loading: false,
  ready: false,
});

const detailSqlConditionKey = computed(() => {
  const detail = activeCellDetail.value;
  if (!detail) return "";
  return JSON.stringify({
    databaseType: props.databaseType ?? null,
    column: detail.column,
    value: detail.value,
    type: detail.type,
    schema: props.tableMeta?.schema ?? null,
    tableName: props.tableMeta?.tableName ?? null,
  });
});

function canCopyPreparedDetailSqlCondition(): boolean {
  const detail = activeCellDetail.value;
  if (detail && isLargeValuePreview(getRowItem(detail.rowId), detail.colIndex)) return false;
  return detailSqlConditionCopy.value.ready && detailSqlConditionCopy.value.key === detailSqlConditionKey.value;
}

async function prefetchDetailSqlCondition() {
  const detail = activeCellDetail.value;
  const key = detailSqlConditionKey.value;
  if (!detail || !key) {
    detailSqlConditionCopy.value = {
      key: "",
      text: "",
      loading: false,
      ready: false,
    };
    return;
  }
  const current = detailSqlConditionCopy.value;
  if ((current.loading || current.ready) && current.key === key) return;

  detailSqlConditionCopy.value = {
    key,
    text: "",
    loading: true,
    ready: false,
  };

  try {
    const condition = await buildDataGridContextFilterCondition({
      databaseType: resolvedDatabaseType.value,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
      compatibilityMode: gridCompatibilityMode.value,
      columnName: detail.column,
      columnInfo: filterColumnInfoForGridColumn(detail.colIndex, detail.column),
      mode: "equals",
      value: detail.value,
    });
    if (detailSqlConditionCopy.value.key !== key) return;
    detailSqlConditionCopy.value = {
      key,
      text: condition ?? "",
      loading: false,
      ready: !!condition,
    };
  } catch {
    if (detailSqlConditionCopy.value.key !== key) return;
    detailSqlConditionCopy.value = {
      key,
      text: "",
      loading: false,
      ready: false,
    };
  }
}

watch(activeCellDetail, () => {
  void prefetchDetailSqlCondition();
});

const detailTemporalEditorConfig = computed(() => {
  const detail = activeCellDetail.value;
  return detail && !isIoTDBTimestampColumn(detail.colIndex) ? temporalEditorConfigForColumn(detail.colIndex) : undefined;
});
const sideDetailValueFillsHeight = computed(() => cellDetailPanelIsBottom.value || isEditingDetail.value || (!cellDetailPanelIsBottom.value && !activeCellDetail.value?.imagePreviewUrl));
const canCompactDetailJson = computed(() => {
  const detail = activeCellDetail.value;
  return !!detail && isEditingDetail.value && canFormatCellDetailJson(detailEditValue.value, detail.type);
});
const showCompactDetailJson = computed(() => {
  const detail = activeCellDetail.value;
  if (!detail || !isEditingDetail.value) return false;
  return !!detail.formattedJson || looksLikeJsonContainerText(detailEditValue.value);
});

// CodeMirror-based cell detail editors
const valueEditorContainer = ref<HTMLElement>();
const detailTransformOpen = ref(false);
watch([showCellDetail, activeCellDetailTab, () => activeCellDetail.value?.rowId, () => activeCellDetail.value?.colIndex], () => {
  detailTransformOpen.value = false;
});
let valueDetailEditor: UseCellDetailEditorReturn | null = null;

const editorThemeAccessor = () => settingsStore.editorSettings.theme;
const editorAppAppearance = () => (isDark.value ? "dark" : "light") as import("@/lib/app/appTheme").AppThemeAppearance;
const editorAppPalette = () => themePalette.value;
const editorFontSize = () => settingsStore.editorSettings.fontSize;
const detailEditorFontFamily = () => tableFontFamily.value;
const SIDE_DETAIL_EDITOR_MIN_HEIGHT = 160;
const SIDE_DETAIL_EDITOR_MAX_HEIGHT = 360;
const SIDE_DETAIL_EDITOR_LINE_HEIGHT = 20;
const SIDE_DETAIL_EDITOR_SOFT_WRAP_CHARS = 48;
const sideDetailEditorStyle = computed(() => {
  if (cellDetailPanelIsBottom.value || isEditingDetail.value) return undefined;
  const lines = detailEditValue.value.split(/\r\n|\r|\n/).reduce((total, line) => total + Math.max(1, Math.ceil(line.length / SIDE_DETAIL_EDITOR_SOFT_WRAP_CHARS)), 0);
  const height = Math.min(SIDE_DETAIL_EDITOR_MAX_HEIGHT, Math.max(SIDE_DETAIL_EDITOR_MIN_HEIGHT, lines * SIDE_DETAIL_EDITOR_LINE_HEIGHT + 28));
  return { height: `${height}px` };
});

function getDetailEditor(): UseCellDetailEditorReturn | null {
  return valueDetailEditor;
}

watch(valueEditorContainer, async (el) => {
  if (el && !valueDetailEditor) {
    valueDetailEditor = useCellDetailEditor({
      onChange: (v) => {
        detailEditValue.value = v;
      },
      onEscape: () => restoreDetailOriginalValue(),
      onBlur: () => {
        if (!detailValueDiffOpen.value && !detailTransformOpen.value) commitValueEditorEdit();
      },
      // 非 temporal 值编辑器（CodeMirror）里按 Ctrl/Cmd+S：仅靠网格全局快捷键不会把
      // 草稿提交成待保存变更，必须在这里认领保存键——先 commitValueEditorEdit 落脏，
      // 再触发保存（#10515；temporal 走 @save→onTemporalCellEditorSave）。
      // useCellDetailEditor 对每个 keydown 都会回调本钩子，必须先用 isSaveShortcut
      // 过滤：否则普通按键也被吞掉（preventDefault），编辑器将完全无法输入。
      onSaveShortcut: (event) => {
        if (!isSaveShortcut(event, settingsStore.editorSettings.shortcuts)) return false;
        commitValueEditorEdit();
        void nextTick().then(() => {
          void saveGridChangesFromShortcut();
        });
        return true;
      },
      editorTheme: editorThemeAccessor,
      appAppearance: editorAppAppearance,
      appPalette: editorAppPalette,
      fontSize: editorFontSize,
      fontFamily: detailEditorFontFamily,
      lineWrapping: () => settingsStore.editorSettings.wordWrap,
      lineNumbers: true,
      folding: true,
    });
    const editor = valueDetailEditor;
    await editor.create(el, detailEditValue.value, activeCellDetail.value?.type);
    // The editor initializes asynchronously (theme loading can yield here), so
    // detailEditValue may have changed before CodeMirror owns the document.
    // Reconcile the latest value after create and ignore an editor replaced by
    // a fast tab unmount/remount.
    if (valueDetailEditor !== editor) return;
    if (editor.getValue() !== detailEditValue.value) {
      editor.setValue(detailEditValue.value, activeCellDetail.value?.type);
    }
  } else if (!el && valueDetailEditor) {
    valueDetailEditor.destroy();
    valueDetailEditor = null;
  }
});

const detailEdit = useDataGridCellDetailEdit({
  activeDetail: activeCellDetail,
  activeTab: activeCellDetailTab,
  jsonFormatted: cellDetailJsonFormatted,
  databaseType: resolvedDatabaseType,
  resultRows: computed(() => props.result.rows),
  getColumnInfo: (columnIndex) => tableColumnForGridColumn(columnIndex) ?? resultColumnInfoForGridColumn(columnIndex),
  cellEditorText: cellEditorTextForValue,
  normalizeEditorInput: (value) => (usesMongoDocumentGridValues.value ? mongoDocumentGridInputValue(value) : value),
  nullValue: () => (props.mongoCollectionGrid ? MONGO_DOCUMENT_GRID_NULL : null),
  getRowItem,
  hydrateLargeValueCell,
  applyCellValue: (rowId, columnIndex, value) => {
    // An untouched detail draft can pass the Mongo grid's stored value back unchanged.
    if (usesMongoDocumentGridValues.value && getRowItem(rowId)?.data[columnIndex] === value) return;
    applyCellValue(rowId, columnIndex, value);
  },
  restoreCellValue,
  syncEditor: (value, columnType) => {
    const editor = getDetailEditor();
    if (editor && editor.getValue() !== value) editor.setValue(value, columnType);
  },
  refreshDetail: () => {
    detailCell.value = detailCell.value ? { ...detailCell.value } : null;
  },
  warnFormattedJsonEdit: warnFormattedJsonEditIfNeeded,
});

const {
  detailEditValue,
  detailEditOriginalValue,
  isEditingDetail,
  detailValueDiffOpen,
  detailValueDiffSnapshot,
  hasPendingDetailEditorDraft,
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
} = detailEdit;
resyncDetailEditOnDiscard = resyncDetailEdit;

const hasPendingDataEditorDraft = computed(() => hasPendingDetailEditorDraft.value || hasPendingInlineEditorDraft.value);
const loadAllWouldDiscardEdits = computed(() => {
  if (!sqlLoadAllNeedsReload.value || !(hasPendingChanges.value || hasPendingDataEditorDraft.value)) return false;
  return (props.pageOffset ?? 0) > 0 || (!sqlPageExhausted.value && props.result.rows.length < infiniteScrollMaxRows.value);
});

function syncPendingDataEditorDraft(pending: boolean) {
  if (props.context !== "table-data" || !props.cacheKey) return;
  const tab = queryStore.tabs.find((item) => item.id === props.cacheKey);
  if (tab?.mode === "data") tab.hasPendingDataEditorDraft = pending || undefined;
}

watch(hasPendingDataEditorDraft, syncPendingDataEditorDraft, {
  immediate: true,
  flush: "sync",
});

function closeCellDetails() {
  resetDetailEdit();
  showCellDetail.value = false;
  detailCell.value = null;
}

function dismissCellDetailPanel() {
  if (cellDetailPanelPinned.value) settingsStore.updateEditorSettings({ cellDetailPanelLayout: "right" });
  closeCellDetails();
}

function escapeCellDetails(fromGrid = false) {
  // Portalled overlays may keep focus in the grid. Let their own Escape handlers win.
  // Context menus close during capture, but remain mounted until Vue's next update.
  if (document.querySelector("[data-dbx-context-menu], [data-slot='dialog-content'][data-state='open'], [data-slot='popover-content'][data-state='open'], [data-slot='dropdown-menu-content'][data-state='open']")) return false;
  // Escape from the grid dismisses an untouched value editor. Input and toolbar focus continue to cancel editing.
  const dismissUntouchedValueEditor = fromGrid && activeCellDetailTab.value === "valueEditor" && !hasPendingDetailEditorDraft.value;
  if (isEditingDetail.value && !dismissUntouchedValueEditor) {
    if (activeCellDetailTab.value === "valueEditor") {
      if (detailTemporalEditorConfig.value) cancelValueEditorEdit();
      else restoreDetailOriginalValue();
    } else cancelDetailEdit();
    return true;
  }
  dismissCellDetailPanel();
  nextTick(() => gridRef.value?.focus({ preventScroll: true }));
  return true;
}

function toggleMongoJsonPreview() {
  if (!canShowMongoJsonPreview.value) return;
  showMongoJsonPreview.value = !showMongoJsonPreview.value;
  if (showMongoJsonPreview.value) {
    closeCellDetails();
    if (!currentSelectedCellPosition() && displayRowCount.value > 0 && visibleColumnIndexes.value.length > 0) {
      selectSingleCell(0, 0);
    }
  }
}

function closeMongoJsonPreview() {
  showMongoJsonPreview.value = false;
}

function copyMongoJsonPreview() {
  const text = mongoJsonPreviewTruncated.value ? formatMongoJsonPreview() : mongoJsonPreviewText.value;
  if (text) copyText(text);
}

function warnFormattedJsonEditIfNeeded(detail: DataGridCellDetail, force = false) {
  if (!force && (!sideDetailJsonView.value || !detail.formattedJson)) return;
  const count = Number(safeLocalStorageGet(FORMATTED_JSON_EDIT_WARNING_COUNT_STORAGE_KEY)) || 0;
  if (count >= FORMATTED_JSON_EDIT_WARNING_MAX_COUNT) return;
  toast(t("grid.formattedJsonEditWarning"), 6000);
  safeLocalStorageSet(FORMATTED_JSON_EDIT_WARNING_COUNT_STORAGE_KEY, String(count + 1));
}

function toggleCellDetailJsonFormatted() {
  settingsStore.updateEditorSettings({
    cellDetailJsonFormatted: !cellDetailJsonFormatted.value,
  });
}

function toggleCellDetailMetadataCollapsed() {
  settingsStore.updateEditorSettings({
    cellDetailMetadataCollapsed: !cellDetailMetadataCollapsed.value,
  });
}

function applyColumnSort(column: string, columnIndex: number, direction: "asc" | "desc" | null, mode: DataGridSortMode = "database") {
  if (getIsResizing() || (mode === "database" && props.databaseActionsDisabled)) return;
  if (mode === "local" && direction && props.result.large_value_cells?.some((cell) => cell.column_index === columnIndex)) {
    toast(t("grid.largeValueLocalSortUnavailable"), 5000);
    return;
  }
  if (showTranspose.value) {
    const selection = captureCurrentSelectionForRefresh();
    preservedSelectionOnNextResult = selection ? { selection, sourceResult: props.result } : null;
    const activeRecord = transposeRowIndex.value === null ? undefined : displayItemAt(transposeRowIndex.value);
    const activeRecordSelection = captureRowTargetForRefresh(activeRecord?.id ?? null);
    preservedTransposeRecordOnNextResult = activeRecordSelection ? { selection: activeRecordSelection, sourceResult: props.result } : null;
    preserveTransposeForRefresh();
  }
  if (mode === "database" && (infiniteScrollEnabled.value || loadAllRowsActive.value)) {
    resetInfiniteScrollState();
  } else {
    currentPage.value = 1;
    resetGridVerticalScroll(true);
  }
  if (direction) {
    setSort(column, columnIndex, direction, mode);
    if (mode === "database") {
      syncOrderByInputWithSort(column, direction);
    } else {
      syncOrderByInputWithSort(null, null);
    }
  } else {
    clearSort();
    syncOrderByInputWithSort(null, null);
  }
  if (mode === "database") emit("sort", column, columnIndex, direction, currentWhereInput(), mode, effectiveOrderBy());
  else emit("sort", column, columnIndex, direction, currentWhereInput(), mode);
}

function selectHeaderSort(value: string, column: string, columnIndex: number) {
  if (value === "clear") {
    applyColumnSort(column, columnIndex, null, localSortMode.value);
    return;
  }
  const [mode, direction] = value.split("-") as [DataGridSortMode, DataGridSortDirection];
  applyColumnSort(column, columnIndex, direction, mode);
}

function toggleHeaderSort(column: string, columnIndex: number): void {
  const mode = canSortOnDatabase.value ? localSortMode.value : "local";
  const direction = columnIsSorted(column, columnIndex) && sortDir.value === "asc" ? "desc" : "asc";
  headerSortMenuOpenColumn.value = null;
  applyColumnSort(column, columnIndex, direction, mode);
}

function applyContextSort(direction: "asc" | "desc" | null, mode: DataGridSortMode = "database") {
  if (!contextColumn.value || !contextCell.value) return;
  applyColumnSort(contextColumn.value, contextCell.value.col, direction, mode);
}

async function contextFilterCondition(target: ContextFilterTarget, mode: FilterMode): Promise<string | null> {
  const { columnName, sourceResult, sourceIndex, sourceValue, requiresHydration } = target;
  // CustomContextMenu closes before invoking its action. Keep the target
  // stable across hydration after the close lifecycle clears contextCell.
  if (filterModeNeedsValue(mode)) {
    if (!(await hydrateLargeValueCell(target.rowId, target.col))) return null;
  }
  if (props.result !== sourceResult) return null;
  const value = requiresHydration && sourceIndex !== undefined ? (sourceResult.rows[sourceIndex]?.[target.col] ?? null) : sourceValue;
  const condition = await buildDataGridContextFilterCondition({
    databaseType: resolvedDatabaseType.value,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
    compatibilityMode: gridCompatibilityMode.value,
    columnName,
    columnInfo: target.columnInfo,
    mode,
    value,
  });
  return props.result === sourceResult ? (condition ?? null) : null;
}

function appendContextFilter(condition: string) {
  if (rulesReplaceWhere()) {
    // The editor owns the previous predicate. Keep it separate so a later
    // rule edit replaces it without dropping the cell filter or applying both versions.
    const applied = currentWhereInput() ?? "";
    if (applied !== appliedStructuredWhereInput.value) appliedStructuredRules.value = undefined;
    appliedStructuredWhereInput.value = applied;
    whereFilterInput.value = condition;
  } else if (typedWhereDraft.value) {
    whereFilterInput.value = appendColumnValueFilterCondition(typedWhereDraft.value.appliedWhere, condition);
    commitTypedWhereDraft();
    return;
  } else {
    whereFilterInput.value = appendColumnValueFilterCondition(whereFilterInput.value, condition);
  }

  // End the preview without replacing the user's editable rows.
  typedWhereDraft.value = undefined;
  structuredWhereDraft.value = undefined;
  filterBuilder.importedWhereInput.value = undefined;
}

async function applyContextFilter(mode: FilterMode) {
  if (!canUseWhereSearch.value) {
    if (!canClientFilterResult.value) return;
    // The client filter mirrors the server submenu minus "custom", which is a
    // SQL condition with no in-memory semantics.
    const clientMode: Partial<Record<FilterMode, ResultClientFilterMode>> = {
      equals: "equals",
      "not-equals": "not-equals",
      like: "like",
      "not-like": "not-like",
      "less-than": "less-than",
      "greater-than": "greater-than",
      "is-null": "is-null",
      "is-not-null": "is-not-null",
    };
    const mapped = clientMode[mode];
    if (!mapped) return;
    const target = contextFilterTarget.value;
    if (!target) return;
    // Keep the raw value so NULL stays NULL and text is never stringified
    // into a numeric comparison (#13419). Per-column keying AND-composes.
    resultClientFilters.value = { ...resultClientFilters.value, [target.col]: { colIndex: target.col, mode: mapped, value: target.sourceValue ?? null } };
    contextFilterTarget.value = null;
    return;
  }
  const target = contextFilterTarget.value;
  if (!target) return;
  const isLatestApply = beginStructuredFilterApply();
  activeContextFilterActions.add(target.id);
  try {
    const condition = await contextFilterCondition(target, mode);
    if (!condition || props.result !== target.sourceResult || !isLatestApply()) return;
    appendContextFilter(condition);
    await applyWhereFilter();
  } finally {
    activeContextFilterActions.delete(target.id);
    if (contextFilterTarget.value?.id === target.id) contextFilterTarget.value = null;
  }
}

async function filterClickHouseResultOnServer() {
  const target = contextFilterTarget.value;
  const source = clickHouseFilterSource.value;
  const executeSql = props.onExecuteResultFilter;
  if (!target || !source || !executeSql || props.loading) return;

  activeContextFilterActions.add(target.id);
  try {
    const mode = target.sourceValue === null && !target.requiresHydration ? "is-null" : "equals";
    const condition = await contextFilterCondition(target, mode);
    if (!condition || !gridRef.value?.isConnected || props.result !== target.sourceResult || clickHouseFilterSource.value !== source || props.loading) return;

    console.debug("[DBX][grid:server-result-filter:execute]", { columnIndex: target.col });
    executeSql(`SELECT * FROM (
${source}
) AS dbx_filtered_result
WHERE ${condition}`);
  } catch (error) {
    console.warn("[DBX][grid:server-result-filter:error]", error instanceof Error ? error.name : typeof error);
    toast(translateBackendError(t, error), 5000);
  } finally {
    activeContextFilterActions.delete(target.id);
    if (contextFilterTarget.value?.id === target.id) contextFilterTarget.value = null;
  }
}

async function openContextCustomFilter() {
  if (!canUseWhereSearch.value) return;
  const target = contextFilterTarget.value;
  if (!target) return;
  const rule = filterBuilder.addRule({
    columnName: target.columnName,
    mode: "equals",
    rawValue: target.requiresHydration ? "" : formatFilterRawValue(target.sourceValue),
  });
  // The quick and text views only expose a raw WHERE string, so a hand-tuned
  // condition needs the rule builder; select it and open its panel.
  settingsStore.updateEditorSettings({ dataGridFilterEditorView: "conditions" });
  await nextTick();
  filterBuilderOpen.value = true;
  await nextTick();
  filterWorkbenchRef.value?.focusRuleValue(rule.id);
  if (contextFilterTarget.value?.id === target.id) contextFilterTarget.value = null;
}

async function clearContextFilter() {
  if (canClientFilterResult.value) {
    clearResultClientFilters();
    return;
  }
  await clearAllFilters();
}

function waitForTableMeta(timeoutMs = 2500): Promise<DataGridTableMeta | null> {
  if (props.tableMeta) return Promise.resolve(props.tableMeta);
  return new Promise((resolve) => {
    let stop: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      stop?.();
      resolve(null);
    }, timeoutMs);
    stop = watch(
      () => props.tableMeta,
      (tableMeta) => {
        if (!tableMeta) return;
        window.clearTimeout(timer);
        stop?.();
        resolve(tableMeta);
      },
      { flush: "sync" },
    );
  });
}

async function applyOrderBySearch(_value?: string, structuredOrderByOverride?: string): Promise<boolean> {
  if (!props.onExecuteSql) return false;
  const structuredOrderBy = structuredOrderByOverride === undefined ? appliedStructuredOrderByInput.value : structuredOrderByOverride;
  const orderByClause = combineDataGridOrderByInputs(orderByInput.value, structuredOrderBy);
  const sortScopeKey = sortBuilderScopeKey.value;
  const sortCacheKey = structuredFilterCacheKey.value;
  emit("update:orderByInput", orderByInput.value);
  // Mirror applyWhereFilter's push into tab state: the structured clause lives
  // in its own tab field so store-side rebuilds keep the composite ORDER BY
  // while the manual input stays free of the structured terms.
  emit("update:structuredOrderByInput", structuredOrderBy ?? "");
  // Record the clause that is actually applied, so sorts built with the sort
  // builder (not only the manual ORDER BY input) are restorable from the ORDER BY
  // history. This mirrors applyWhereFilter, which remembers currentWhereInput()
  // and therefore already keeps structured filter rules in the WHERE history (#12224).
  if (orderByClause) rememberDataGridConditionHistory("orderBy", conditionHistoryScope.value, orderByClause);
  isApplyingWhere.value = true;
  queryControlError.value = "";
  currentPage.value = 1;
  clearSort();
  try {
    const tableMeta = await waitForTableMeta();
    if (!tableMeta) return false;
    const sql = await buildTableSelectSql({
      databaseType: resolvedDatabaseType.value,
      driverProfile: props.connectionId ? connectionStore.getConfig(props.connectionId)?.driver_profile : undefined,
      serverVersion: props.connectionId ? connectionStore.getConfig(props.connectionId)?.database_info?.productVersion : undefined,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
      catalog: tableMeta.catalog,
      database: tableMeta.database,
      schema: tableMeta.schema,
      tableName: tableMeta.tableName,
      tableType: tableMeta.tableType,
      columns: tableMeta.columns.map((column) => column.name),
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      primaryKeys: tableMeta.primaryKeys,
      ...tableDataLargeValuePreviewOptions(resolvedDatabaseType.value, tableMeta.columns, tableMeta.primaryKeys, pageSize.value, !!props.connectionId && connectionStore.getConfig(props.connectionId)?.db_type === "jdbc"),
      orderBy: orderByClause,
      guardUnboundedScan: true,
      limit: pageSize.value,
      whereInput: currentWhereInput(),
      includeRowId:
        shouldIncludeSyntheticRowId(resolvedDatabaseType.value, tableMeta.primaryKeys, tableMeta.tableType, tableMeta.accessMethod) &&
        !(props.connectionId && rowIdLocatorUnsupported(props.connectionId, rowIdLocatorTableKey(props.connectionId, tableMeta.database, tableMeta.schema, tableMeta.catalog, tableMeta.tableName))) &&
        !postgresTupleLocatorUnsupportedEngine(props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined),
    });
    markConditionInputsApplied();
    await props.onExecuteSql(sql);
    if (sortScopeKey !== sortBuilderScopeKey.value || sortCacheKey !== structuredFilterCacheKey.value) return true;
    if (structuredOrderByOverride !== undefined && sortScopeKey === sortBuilderScopeKey.value && sortCacheKey === structuredFilterCacheKey.value) sortBuilder.markApplied(structuredOrderByOverride);
    const first = parseDataGridOrderByInput(orderByClause ?? "", filterBuilderColumnOptions.value, resolvedDatabaseType.value)?.[0];
    if (first) setSort(first.columnName, props.result.columns.indexOf(first.columnName), first.direction, "database");
    emit("update:sortColumn", first?.columnName);
    emit("update:sortColumnIndex", first ? props.result.columns.indexOf(first.columnName) : undefined);
    emit("update:sortDirection", first?.direction);
    emit("update:sortMode", first ? "database" : undefined);
    return true;
  } catch (e: any) {
    queryControlError.value = String(e?.message || e);
    return false;
  } finally {
    isApplyingWhere.value = false;
  }
}

function updateTypedWhereInput(value: string) {
  if (value === displayedWhereInput.value) return;
  beginStructuredFilterApply();
  const appliedWhere = currentWhereInput();
  structuredWhereDraft.value = undefined;
  typedWhereDraft.value = appliedWhere || value.trim() ? { appliedWhere } : undefined;
  whereFilterInput.value = value;
  if (filterBuilder.importTypedWhere(true)) {
    typedWhereDraft.value = { appliedWhere, importedRules: structuredFilterRules.value };
  } else if (!value.trim() || filterBuilder.importedWhereInput.value !== undefined) {
    // An unfinished expression has no equivalent rows. Keep the applied SQL
    // intact and remove the stale draft rows until the expression parses again.
    structuredFilterRules.value = [];
    ensureStructuredFilterRule();
    if (!value.trim()) filterBuilder.importedWhereInput.value = "";
  }
}

function commitTypedWhereDraft() {
  // Re-running the displayed WHERE must not overwrite unrelated edits in the builder.
  const importedWhere = rulesRepresentCurrentWhere() || filterBuilder.importTypedWhere(!!typedWhereDraft.value);
  typedWhereDraft.value = undefined;
  // The committed WHERE fully replaces the executed filter. When it cannot be
  // imported as rules, a previously applied structured WHERE is dropped from
  // execution too, so its rules must not stay active in the editor (#15694).
  const hadAppliedStructuredWhere = Boolean(appliedStructuredWhereInput.value);
  appliedStructuredWhereInput.value = "";
  appliedStructuredRules.value = importedWhere ? cloneDataGridStructuredFilterRules(structuredFilterRules.value) : undefined;
  if (!importedWhere && (hadAppliedStructuredWhere || filterBuilder.importedWhereInput.value !== undefined)) {
    filterBuilder.importedWhereInput.value = undefined;
    resetStructuredFilters();
  }
  persistStructuredFilterState();
}

async function applyTypedWhereFilter() {
  if (structuredWhereDraft.value) return applyStructuredFilters();
  beginStructuredFilterApply();
  if (!typedWhereDraft.value && appliedStructuredWhereInput.value) return applyWhereFilter();
  commitTypedWhereDraft();
  await applyWhereFilter();
}

async function applyWhereFilter() {
  if (!props.onExecuteSql) return;
  const whereInput = currentWhereInput();
  if (whereInput) rememberDataGridConditionHistory("where", conditionHistoryScope.value, whereInput);
  isApplyingWhere.value = true;
  queryControlError.value = "";
  currentPage.value = 1;
  emit("update:whereInput", whereInput ?? "");
  try {
    const tableMeta = await waitForTableMeta();
    if (!tableMeta) return;
    const sql = await buildTableSelectSql({
      databaseType: resolvedDatabaseType.value,
      driverProfile: props.connectionId ? connectionStore.getConfig(props.connectionId)?.driver_profile : undefined,
      serverVersion: props.connectionId ? connectionStore.getConfig(props.connectionId)?.database_info?.productVersion : undefined,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
      catalog: tableMeta.catalog,
      database: tableMeta.database,
      schema: tableMeta.schema,
      tableName: tableMeta.tableName,
      tableType: tableMeta.tableType,
      columns: tableMeta.columns.map((column) => column.name),
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      primaryKeys: tableMeta.primaryKeys,
      ...tableDataLargeValuePreviewOptions(resolvedDatabaseType.value, tableMeta.columns, tableMeta.primaryKeys, pageSize.value, !!props.connectionId && connectionStore.getConfig(props.connectionId)?.db_type === "jdbc"),
      orderBy: effectiveOrderBy(),
      limit: pageSize.value,
      guardUnboundedScan: true,
      whereInput,
      includeRowId:
        shouldIncludeSyntheticRowId(resolvedDatabaseType.value, tableMeta.primaryKeys, tableMeta.tableType, tableMeta.accessMethod) &&
        !(props.connectionId && rowIdLocatorUnsupported(props.connectionId, rowIdLocatorTableKey(props.connectionId, tableMeta.database, tableMeta.schema, tableMeta.catalog, tableMeta.tableName))) &&
        !postgresTupleLocatorUnsupportedEngine(props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined),
    });
    markConditionInputsApplied();
    await props.onExecuteSql(sql);
  } catch (e: any) {
    queryControlError.value = String(e?.message || e);
  } finally {
    isApplyingWhere.value = false;
  }
}

const CELL_FORMAT_CACHE_LIMIT = 20_000;
const CELL_FORMAT_CACHE_PRUNE_COUNT = 5_000;
const CELL_FORMAT_CACHE_STRING_KEY_MAX_LENGTH = 512;

const resolvedColumnFormatters = computed(() => props.result.columns.map((_, columnIndex) => columnFormatter(columnIndex)));
const statisticsColumnIndexes = computed(() => visibleColumnIndexes.value.filter((index) => resolvedColumnFormatters.value[index]?.kind !== "mask"));
const displayColumnFormatters = computed(() => resolvedColumnFormatters.value.map((formatter, index) => displayColumnFormatter(index, formatter)));
const exportColumnFormatters = computed(() => resolvedColumnFormatters.value.map((formatter) => (formatter?.kind === "enum-mapping" ? undefined : formatter)));
const exportDisplayColumnFormatters = computed(() => exportColumnFormatters.value.map((formatter, index) => displayColumnFormatter(index, formatter)));
const columnFormatterSignatures = computed(() => displayColumnFormatters.value.map(formatterSignature));
// BSON dates carry their type with each value. Mixed columns and subdocuments
// may contain dates even when the column itself has no temporal type.
const mongoDateDisplayFormatter = computed(() => {
  if (!usesMongoDocumentGridValues.value) return undefined;
  return resolveColumnFormatter(undefined, {}, { pattern: settingsStore.editorSettings.globalDateTimeDisplayFormat, columnType: "datetime" });
});
const mongoDateDisplaySignature = computed(() => formatterSignature(mongoDateDisplayFormatter.value));
const primitiveCellFormatCache = new Map<string, string>();
let objectCellFormatCache = new WeakMap<object, Map<number, string>>();
// 搜索用小写文本缓存：按行数组身份挂 WeakMap（工作集=当前结果行，GC 回收），
// 不用固定容量 LRU——搜索是全量顺序扫描，超限修剪会导致第二遍零命中抖动
// The row cache already stores the formatted, normalized search text.
// A full scan through the display cache evicts the viewport and builds a
// composite string key for every cell, even when all values are distinct.
const rowLowerTextCache = createRowLowerTextCache(formatCell);
watch(deferredClientSearchText, (query) => {
  if (!query) rowLowerTextCache.clear();
});

function formatterSignature(formatter: ColumnFormatterConfig | undefined): string {
  return formatter ? JSON.stringify(formatter) : "";
}

function clearCellFormatCache() {
  primitiveCellFormatCache.clear();
  objectCellFormatCache = new WeakMap<object, Map<number, string>>();
  rowLowerTextCache.clear();
}

function rememberPrimitiveCellFormat(key: string, display: string): string {
  primitiveCellFormatCache.set(key, display);
  if (primitiveCellFormatCache.size > CELL_FORMAT_CACHE_LIMIT) {
    let removed = 0;
    for (const cacheKey of primitiveCellFormatCache.keys()) {
      primitiveCellFormatCache.delete(cacheKey);
      removed++;
      if (removed >= CELL_FORMAT_CACHE_PRUNE_COUNT) break;
    }
  }
  return display;
}

function primitiveCellFormatKey(value: CellValue, columnIndex?: number): string {
  return `${columnIndex ?? -1}\u0000${typeof value}\u0000${String(value)}`;
}

function formatCell(value: CellValue, columnIndex?: number, originalBytes?: number, limitDisplay = true, formatters?: readonly (ColumnFormatterConfig | undefined)[]): string {
  const formatter = columnIndex === undefined ? undefined : (formatters ?? displayColumnFormatters.value)[columnIndex];
  if (usesMongoDocumentGridValues.value) {
    const documentGridText = mongoDocumentGridDisplayText(value, formatter ?? mongoDateDisplayFormatter.value);
    if (documentGridText !== undefined) return documentGridText;
  }
  if (formatter?.kind === "foreign-key-display" && columnIndex !== undefined) {
    const display = formatForeignKeyCellDisplay(value, columnIndex);
    return limitDisplay && !tableDataFullTextEnabled.value ? limitDataGridCellDisplay(display, resolvedDatabaseType.value === "sqlserver" ? SQLSERVER_DATA_GRID_CELL_DISPLAY_MAX_LENGTH : undefined) : display;
  }
  const columnInfo = columnIndex === undefined ? undefined : tableColumnForGridColumn(columnIndex);
  const displayColumnInfo = columnInfo ?? (columnIndex === undefined ? undefined : resultColumnInfoForGridColumn(columnIndex));
  const arrayDisplay = formatter
    ? undefined
    : dataGridCellDisplayText({
        value,
        databaseType: props.databaseType,
        columnInfo: displayColumnInfo,
      });
  if (arrayDisplay !== undefined) return arrayDisplay;
  const binaryDisplay = !formatter && columnIndex !== undefined && binaryDisplayColumns.value[columnIndex] ? binaryCellDisplayText(value, allColumnTypes.value[columnIndex], originalBytes, resolvedDatabaseType.value) : null;
  if (binaryDisplay !== null) return binaryDisplay;
  const booleanDisplay = formatter ? undefined : booleanCellDisplayText(value, booleanCellValueStyle.value);
  if (booleanDisplay !== undefined) return booleanDisplay;
  const s = applyColumnFormatter(value, formatter);
  return limitDisplay && !tableDataFullTextEnabled.value ? limitDataGridCellDisplay(s, resolvedDatabaseType.value === "sqlserver" ? SQLSERVER_DATA_GRID_CELL_DISPLAY_MAX_LENGTH : undefined) : s;
}

function formatCellCached(value: CellValue, columnIndex?: number, originalBytes?: number): string {
  // A cache hit still needs to track changes to the column's display formatter.
  void columnFormatterSignatures.value[columnIndex ?? -1];
  if (originalBytes === undefined && value !== null && typeof (value as unknown) === "object") {
    const objectValue = value as unknown as object;
    const cacheColumn = columnIndex ?? -1;
    const columnCache = objectCellFormatCache.get(objectValue);
    const cached = columnCache?.get(cacheColumn);
    if (cached !== undefined) return cached;

    const display = formatCell(value, columnIndex);
    if (columnCache) {
      columnCache.set(cacheColumn, display);
    } else {
      objectCellFormatCache.set(objectValue, new Map([[cacheColumn, display]]));
    }
    return display;
  }

  // Avoid retaining a second copy of large text values in Map keys. Long
  // values are truncated for display anyway, so formatting them on demand is
  // cheaper than keeping the full source string in the primitive cache.
  if (typeof value === "string" && value.length > CELL_FORMAT_CACHE_STRING_KEY_MAX_LENGTH) {
    return formatCell(value, columnIndex, originalBytes);
  }

  const key = `${primitiveCellFormatKey(value, columnIndex)}\u0000${originalBytes ?? ""}\u0000${mongoDateDisplaySignature.value}`;
  const cached = primitiveCellFormatCache.get(key);
  if (cached !== undefined) return cached;
  return rememberPrimitiveCellFormat(key, formatCell(value, columnIndex, originalBytes));
}

function rowNumberPageOffset(): number {
  if (infiniteScrollEnabled.value) return 0;
  if (typeof props.pageOffset === "number" && props.pageOffset >= 0) return props.pageOffset;
  return (currentPage.value - 1) * effectivePageSize.value;
}

function rowNumberText(item: RowItem | undefined): string {
  if (!item) return "";
  if (item.isNew && item.status === "clean") return "*";
  return resolveDataGridRowNumberLabel({
    displayIndex: item.displayIndex,
    sourceIndex: item.sourceIndex,
    isDraft: item.isDraft,
    sourceRowNumbers: dataGridRowNumberMode.value === "source",
    pageOffset: rowNumberPageOffset(),
  });
}

const quickEntryDraftPlaceholder = computed(() => t("grid.quickEntryDraftPlaceholder"));

function newRowCellPlaceholder(item: RowItem | undefined, columnIndex: number): string | null {
  return resolveDataGridNewRowCellPlaceholder({
    row: item,
    columnIndex,
    column: tableColumnsByResultIndex.value[columnIndex],
    draftFallback: quickEntryDraftPlaceholder.value,
  });
}

function columnTypeCacheSignature(): string {
  const resultTypes = props.result.column_types?.join("\u0000") ?? "";
  const tableTypes = props.tableMeta?.columns?.map((column) => `${column.name}:${column.data_type}`).join("\u0000") ?? "";
  return `${resultTypes}\u0001${tableTypes}`;
}

watch(
  () => [props.result.columns.join("\u0000"), columnFormatterSignatures.value.join("\u0000"), columnTypeCacheSignature()],
  () => {
    clearCellFormatCache();
    scheduleCanvasDraw();
  },
);
watch(mongoDateDisplaySignature, () => {
  clearCellFormatCache();
  scheduleCanvasDraw();
});

function quoteIdent(name: string): string {
  return quoteTableDataIdentifier(props.databaseType, name, connectionStore.connectionIdentifierQuote?.(props.connectionId));
}

function queryColumnRef(name: string): string {
  const quoted = quoteIdent(name);
  return props.databaseType === "neo4j" ? `n.${quoted}` : quoted;
}

function rowNumberStatusClass(item: RowItem): string {
  if (item.status === "draft") {
    return "border-muted-foreground/20 bg-muted/20 font-semibold text-muted-foreground";
  }
  if (item.status === "new") {
    return "border-emerald-500/40 bg-emerald-500/15 font-semibold text-emerald-700 dark:text-emerald-300";
  }
  if (item.status === "edited") {
    return "border-amber-500/40 bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300";
  }
  if (item.status === "deleted") {
    return "border-destructive/40 bg-destructive/15 font-semibold text-destructive line-through";
  }
  return "text-muted-foreground";
}

function rowCellsUseSelectionVisual(rowId: number): boolean {
  return hasRowSelection.value && isRowSelected(rowId);
}

function dataGridRowStyle(item: RowItem): CSSProperties {
  const dark = isDark.value || (typeof document !== "undefined" && document.documentElement.classList.contains("dark"));
  const activeRowBg = dataGridActiveRowBackground(dark);
  // 新增行/斑马纹行底色走 CSS 变量：DOM 与 Canvas（canvasDataGridRenderer 的 theme.rowNew /
  // theme.rowMuted）共用同一色源，避免两侧各写一份字面色后悄悄漂移。
  const newRowBg = `var(--data-grid-row-new-bg, ${dark ? DATA_GRID_DARK_NEW_ROW_BG : DATA_GRID_LIGHT_NEW_ROW_BG})`;
  const mutedRowBg = `var(--data-grid-row-muted-bg, ${dark ? DATA_GRID_DARK_STRIPED_ROW_BG : DATA_GRID_LIGHT_STRIPED_ROW_BG})`;
  // 待插入行底色优先于活动行底色（isRowActive 会排除 isNew）：光标总落在刚新增的那一行上
  // （新增后立即进入编辑），若让活动行底色盖掉它，「这行还没保存」恰好在这时看不见（#11634）。
  // 光标位置仍由行号列的活动色与选中单元格表达。Canvas 侧同序（resolveCanvasDataGridRowFill）。
  const rowBg = item.isDeleted
    ? dark
      ? "rgb(55, 31, 32)"
      : "rgb(255, 244, 244)"
    : isRowActive(item.displayIndex) && !item.isNew
      ? activeRowBg
      : item.isNew
        ? newRowBg
        : item.isDraft
          ? mutedRowBg
          : dataGridStripedRows.value && item.displayIndex % 2 === 1
            ? settingsStore.editorSettings.dataGridZebraRowBg?.trim() || mutedRowBg
            : "var(--data-grid-background)";
  const rowNumberBg =
    item.isNew && item.status === "clean"
      ? rowBg
      : item.status === "new"
        ? dark
          ? "rgb(33, 45, 40)"
          : "rgb(219, 244, 233)"
        : item.status === "edited"
          ? dark
            ? "rgb(48, 41, 28)"
            : "rgb(253, 241, 219)"
          : item.status === "deleted"
            ? dark
              ? "rgb(55, 31, 32)"
              : "rgb(255, 244, 244)"
            : isRowActive(item.displayIndex) && !item.isDeleted
              ? activeRowBg
              : "var(--data-grid-row-number-default-bg)";
  return {
    "--data-grid-cell-bg": rowBg,
    "--data-grid-row-number-bg": rowNumberBg,
    "--data-grid-cell-selected-bg": dark ? "rgb(30, 64, 100)" : "rgb(179, 208, 254)",
    "--data-grid-cell-selected-single-bg": dark ? "rgb(30, 64, 96)" : "rgb(191, 219, 254)",
    "--data-grid-cell-selected-dirty-bg": dark ? "rgb(76, 66, 38)" : "rgb(235, 224, 184)",
    "--data-grid-cell-selected-border": dark ? "rgb(96, 165, 250)" : "rgb(37, 99, 235)",
    "--data-grid-row-number-active-bg": activeRowBg,
    "--data-grid-row-number-selected-bg": dark ? "rgb(30, 64, 96)" : "rgb(191, 219, 254)",
  } as CSSProperties;
}

const canvasRef = ref<HTMLCanvasElement>();
const canvasBackRef = ref<HTMLCanvasElement>();
// WKWebView（macOS）会为 canvas 元素滞留幽灵合成层：屏幕显示旧帧位图，2D 缓冲重绘
// （甚至改尺寸）都无法清除，只有把显示元素换掉才有效。双 canvas 交替翻转：绘制进
// 隐藏的那一张，画完移交可见性，幽灵层随旧元素的 display:none 一并废弃。
const canvasUsingBackSurface = ref(false);
function activeCanvasSurface(): HTMLCanvasElement | null {
  return (canvasUsingBackSurface.value ? canvasBackRef.value : canvasRef.value) ?? null;
}
function inactiveCanvasSurface(): HTMLCanvasElement | null {
  return (canvasUsingBackSurface.value ? canvasRef.value : canvasBackRef.value) ?? null;
}
const canvasOverlayRef = ref<HTMLElement>();

function isCanvasGridInteractionTarget(target: Node): boolean {
  return canvasOverlayRef.value?.contains(target) === true || canvasRef.value?.contains(target) === true || canvasBackRef.value?.contains(target) === true;
}

const canvasViewportWidth = ref(0);
const canvasViewportHeight = ref(0);
const canvasScrollTop = ref(0);
const canvasHoverCell = ref<{ rowIndex: number; visibleColIdx: number } | null>(null);
const canvasDevicePixelRatio = ref(typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
const canvasMeasuredDevicePixelSize = ref<CanvasDevicePixelSize | null>(null);
// devicePixelRatio already includes WebView zoom on all supported platforms.
const canvasBackingPixelRatio = computed(() => resolveCanvasDataGridPixelRatio({ devicePixelRatio: canvasDevicePixelRatio.value, uiScale: settingsStore.editorSettings.uiScale, platform: getPlatform() }));
const useCanvasGridRows = computed(() => dataGridRenderMode.value === "canvas");
const canvasContentHeight = computed(() => canvasDataGridContentHeight(displayRowCount.value, gridRowHeight.value));

function canvasVirtualScrollTop(domScrollTop: number, viewportHeight = canvasViewportHeight.value): number {
  return canvasDataGridVirtualScrollTop({
    scrollTop: domScrollTop,
    rowCount: displayRowCount.value,
    rowHeight: gridRowHeight.value,
    viewportHeight,
  });
}

function canvasDomScrollTop(virtualScrollTop: number, viewportHeight = canvasViewportHeight.value): number {
  return canvasDataGridDomScrollTop({
    virtualScrollTop,
    rowCount: displayRowCount.value,
    rowHeight: gridRowHeight.value,
    viewportHeight,
  });
}
// Clamp the sticky canvas/overlay to the content width. A viewport-wide sticky surface inflates the
// scroller's scrollWidth up to clientWidth, so with few columns it sits right on the overflow threshold
// and the custom horizontal scrollbar flickers while the pane shrinks (canvas width lags clientWidth).
const canvasSurfaceWidth = computed(() => {
  const total = totalWidth.value;
  const vw = canvasViewportWidth.value;
  if (total <= 0) return Math.max(0, vw);
  if (vw <= 0) return total;
  return Math.min(vw, total);
});
// The canvas render state caches the resolved paint theme by this key, so the
// active type palette has to take part or a recolor never repaints.
const dataGridTypeColorKey = computed(() => {
  const settings = settingsStore.editorSettings;
  const colors = resolveActiveDataGridTypeColors(settings.dataGridTypeColorSchemes, settings.activeDataGridTypeColorSchemeId);
  return colors ? DATA_GRID_TYPE_COLOR_KEYS.map((key) => colors[key]).join(",") : "auto";
});
const canvasRenderStyleKey = computed(
  () =>
    `${settingsStore.editorSettings.theme}:${settingsStore.editorSettings.uiScale}:${canvasBackingPixelRatio.value}:${isDark.value}:${themePalette.value}:${tableFontFamily.value}:${tableFontSize.value}:${dataGridFontReadyTick.value}:${!!saveError.value}:${dataGridTypeColorKey.value}:${dataGridStripedRows.value}:${settingsStore.editorSettings.dataGridZebraRowBg}:${resultGridBackground.value}:${connectionColors.value?.rowNumber}:${settingsStore.editorSettings.dataGridCrosshairRowBg}:${settingsStore.editorSettings.dataGridCrosshairColBg}`,
);
const CANVAS_MOUSE_WHEEL_SCROLL_MULTIPLIER = 1.5;
const CANVAS_TRACKPAD_DELTA_THRESHOLD = 40;
let canvasPixelRatioMediaQuery: MediaQueryList | null = null;
let canvasPixelRatioMediaQueryCleanup: (() => void) | null = null;
let dataGridIsActive = true;
let canvasRuntime: DataGridCanvasRuntime;
const { elapsedMs: resultViewUpdateMs, canvasDrawCompleted: completeResultCanvasDraw } = useResultViewUpdateTiming(
  () => props.result,
  () => isResultsContext.value,
  () => (useCanvasGridRows.value ? "canvas" : "dom"),
);

// Width reads can force a full WebKit layout. Coalesce result changes outside
// Vue's flush so the refresh cannot keep re-entering the same render cycle.
watch([totalWidth, displayRowCount, useCanvasGridRows, () => props.result.columns.join("\u0000")], scheduleScrollerMetricsRefresh, { flush: "post" });

function canvasScrollerElement(): HTMLElement | null {
  const scroller = scrollerRef.value;
  if (!scroller) return null;
  if (scroller instanceof HTMLElement) return scroller;
  if (scroller.$el instanceof HTMLElement) return scroller.$el;
  if (scroller.el instanceof HTMLElement) return scroller.el;
  if (scroller.el?.value instanceof HTMLElement) return scroller.el.value;
  return null;
}

function dataGridSelectionScroller(): HTMLElement | null {
  if (showTranspose.value) return null;
  return canvasScrollerElement();
}

function canvasMeasurementSurface(): HTMLElement | null {
  return canvasOverlayRef.value ?? null;
}

function dataGridCellFromClientPoint(clientX: number, clientY: number): { rowIndex: number; colIndex: number } | null {
  const scroller = dataGridSelectionScroller();
  if (!scroller) return null;
  const rect = scroller.getBoundingClientRect();
  const clampedX = Math.min(rect.right - 1, Math.max(rect.left + rowNumberWidth.value + 1, clientX));
  const clampedY = Math.min(rect.bottom - 1, Math.max(rect.top + 1, clientY));

  if (useCanvasGridRows.value) {
    const virtualScrollTop = canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight);
    const rowIndex = Math.floor((virtualScrollTop + clampedY - rect.top) / gridRowHeight.value);
    const visibleColIdx = canvasColumnAt(scroller.scrollLeft + clampedX - rect.left - rowNumberWidth.value);
    if (rowIndex < 0 || rowIndex >= displayRowCount.value || visibleColIdx < 0) return null;
    const item = displayItemAt(rowIndex);
    return item ? { rowIndex: item.displayIndex, colIndex: visibleColIdx } : null;
  }

  const target = document.elementFromPoint(clampedX, clampedY);
  const cell = target instanceof Element ? target.closest<HTMLElement>("[data-row-index] [data-visible-col-index]") : null;
  const row = cell?.closest<HTMLElement>("[data-row-index]");
  const rowIndex = Number(row?.dataset.rowIndex);
  const colIndex = Number(cell?.dataset.visibleColIndex);
  if (!Number.isInteger(rowIndex) || !Number.isInteger(colIndex)) return null;
  return { rowIndex, colIndex };
}

function dataGridRowFromClientPoint(_clientX: number, clientY: number): number | null {
  const scroller = dataGridSelectionScroller();
  if (!scroller) return null;
  const rect = scroller.getBoundingClientRect();
  const clampedY = Math.min(rect.bottom - 1, Math.max(rect.top + 1, clientY));

  if (useCanvasGridRows.value) {
    const virtualScrollTop = canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight);
    const rowIndex = Math.floor((virtualScrollTop + clampedY - rect.top) / gridRowHeight.value);
    const item = displayItemAt(rowIndex);
    return item?.displayIndex ?? null;
  }

  const target = document.elementFromPoint(rect.left + Math.min(rowNumberWidth.value / 2, rect.width / 2), clampedY);
  const row = target instanceof Element ? target.closest<HTMLElement>("[data-row-index]") : null;
  const rowIndex = Number(row?.dataset.rowIndex);
  return Number.isInteger(rowIndex) ? rowIndex : null;
}

function syncCanvasViewportRaw(entries?: readonly ResizeObserverEntry[]) {
  if (!dataGridIsActive) return;
  const scroller = canvasScrollerElement();
  if (!scroller) return;
  const measurementSurface = canvasMeasurementSurface();
  const surfaceEntry = measurementSurface ? entries?.find((entry) => entry.target === measurementSurface) : undefined;
  if (surfaceEntry) canvasMeasuredDevicePixelSize.value = dataGridCanvasDevicePixelSize(surfaceEntry);
  canvasViewportWidth.value = scroller.clientWidth;
  canvasViewportHeight.value = scroller.clientHeight;
  canvasScrollTop.value = canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight);
  updateGridScrollbarGutter(scroller);
  updateGridHorizontalViewport(scroller);
  canvasRuntime?.drawNow();
}

// Public entry: ResizeObserver / imperative callers. During divider drags the
// step tracker owns refreshes, so plain notifications are dropped here.
function syncCanvasViewport(entries?: readonly ResizeObserverEntry[]) {
  if (!dataGridIsActive) return;
  if (isPanelResizing.value) return;
  syncCanvasViewportRaw(entries);
}

watch(gridRowHeight, () => {
  if (useCanvasGridRows.value) syncCanvasViewport();
});

// During divider drags the ResizeObserver would fire every frame; re-measure
// and redraw the canvas on a fixed step instead (same cadence as the SQL
// editor's pinned-box tracking, tunable via ~/.dbx/ui-tuning.json) so the
// grid follows the drag at reduced cost.
let canvasTrackFrameId = 0;
let canvasTrackFrameCount = 0;

function canvasTrackStep() {
  canvasTrackFrameId = requestAnimationFrame(canvasTrackStep);
  if (++canvasTrackFrameCount < uiTuning.value.panelResizeTrackEveryFrames) return;
  canvasTrackFrameCount = 0;
  syncCanvasViewportRaw();
}

function stopCanvasResizeTracking() {
  if (canvasTrackFrameId) {
    cancelAnimationFrame(canvasTrackFrameId);
    canvasTrackFrameId = 0;
  }
  canvasTrackFrameCount = 0;
}

watch(isPanelResizing, (resizing) => {
  if (resizing) {
    if (!canvasTrackFrameId) canvasTrackFrameId = requestAnimationFrame(canvasTrackStep);
  } else {
    stopCanvasResizeTracking();
    syncCanvasViewportRaw();
  }
});

function currentCanvasDevicePixelRatio(): number {
  if (typeof window === "undefined") return 1;
  const dpr = window.devicePixelRatio;
  return typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

function scheduleCanvasPixelRatioRefresh() {
  if (!dataGridIsActive) return;
  canvasRuntime.schedulePixelRatioRefresh();
}

function refreshDataGridViewportMetrics() {
  scheduleCanvasPixelRatioRefresh();
  updateDataGridTopbarWidth();
}

function attachCanvasPixelRatioWatcher() {
  canvasPixelRatioMediaQueryCleanup?.();
  canvasPixelRatioMediaQueryCleanup = null;
  canvasPixelRatioMediaQuery = null;
  if (!dataGridIsActive || !useCanvasGridRows.value || typeof window === "undefined" || !window.matchMedia) return;

  const ratio = currentCanvasDevicePixelRatio();
  canvasDevicePixelRatio.value = ratio;
  canvasPixelRatioMediaQuery = window.matchMedia(`(resolution: ${ratio}dppx)`);
  const onChange = () => scheduleCanvasPixelRatioRefresh();
  canvasPixelRatioMediaQuery.addEventListener("change", onChange);
  canvasPixelRatioMediaQueryCleanup = () => {
    canvasPixelRatioMediaQuery?.removeEventListener("change", onChange);
  };
}

function attachCanvasResizeObserver() {
  if (!dataGridIsActive) return;
  if (!useCanvasGridRows.value) return;
  // 画布（重）挂载后 canvas 元素是全新的，重置签名强制下一帧走翻转，
  // 甩掉空/错误/正常分支切换时旧元素可能滞留的幽灵层。
  lastPresentedCanvasBackingKey = null;
  attachCanvasPixelRatioWatcher();
  canvasRuntime.observeViewport();
}

function scheduleCanvasDraw() {
  if (!dataGridIsActive) return;
  if (!useCanvasGridRows.value) return;
  canvasRuntime.scheduleDraw();
}

function drawCanvasGridNow() {
  if (!useCanvasGridRows.value) return;
  canvasRuntime.drawNow();
}

canvasRuntime = useDataGridCanvasRuntime({
  draw: drawCanvasGrid,
  syncViewport: syncCanvasViewport,
  getViewport: canvasScrollerElement,
  getSurface: canvasMeasurementSurface,
  refreshPixelRatio: () => {
    const next = currentCanvasDevicePixelRatio();
    if (Math.abs(next - canvasDevicePixelRatio.value) > 0.001) {
      canvasDevicePixelRatio.value = next;
      attachCanvasPixelRatioWatcher();
    }
    syncCanvasViewport();
  },
});

function canvasColumnAt(contentX: number): number {
  const offsets = renderedColumnOffsets.value;
  const totalColumns = renderedColumnWidths.value.length;
  if (contentX < 0 || totalColumns === 0 || contentX >= (offsets[totalColumns] ?? 0)) return -1;
  let low = 0;
  let high = totalColumns - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((offsets[mid + 1] ?? 0) <= contentX) low = mid + 1;
    else high = mid;
  }
  return low;
}

function canvasEventSurface(event: MouseEvent): HTMLCanvasElement | null {
  const currentTarget = event.currentTarget;
  return currentTarget instanceof HTMLCanvasElement ? currentTarget : activeCanvasSurface();
}

function canvasHitTest(event: MouseEvent): { rowIndex: number; visibleColIdx: number; rowNumber: boolean } | null {
  const canvas = canvasEventSurface(event);
  const scroller = canvasScrollerElement();
  if (!canvas || !scroller) return null;
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const virtualScrollTop = canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight);
  const rowIndex = Math.floor((virtualScrollTop + y) / gridRowHeight.value);
  if (rowIndex < 0 || rowIndex >= displayRowCount.value) return null;
  if (x < rowNumberWidth.value) return { rowIndex, visibleColIdx: -1, rowNumber: true };
  // 冻结列区域不受 scrollLeft 影响，需要特殊处理
  const frozenWidth = frozenColumnCount.value > 0 ? (renderedColumnOffsets.value[frozenColumnCount.value] ?? 0) : 0;
  let contentX: number;
  if (frozenWidth > 0 && x - rowNumberWidth.value < frozenWidth) {
    contentX = x - rowNumberWidth.value;
  } else {
    contentX = scroller.scrollLeft + x - rowNumberWidth.value;
  }
  const visibleColIdx = canvasColumnAt(contentX);
  if (visibleColIdx < 0) return null;
  return { rowIndex, visibleColIdx, rowNumber: false };
}

function onCanvasScroll(event: Event) {
  const target = event.target;
  const scroller = target instanceof HTMLElement ? target : canvasScrollerElement();
  if (!scroller) return;

  const scrollTop = scroller.scrollTop;
  const scrollLeft = scroller.scrollLeft;
  const viewportWidth = scroller.clientWidth;
  const viewportHeight = scroller.clientHeight;
  const virtualScrollTop = canvasVirtualScrollTop(scrollTop, viewportHeight);
  const scrollTopChanged = canvasScrollTop.value !== virtualScrollTop;
  const viewportHeightChanged = canvasViewportHeight.value !== viewportHeight;
  const scrollLeftChanged = gridHorizontalScrollLeft.value !== scrollLeft;
  const viewportWidthChanged = gridViewportWidth.value !== viewportWidth || canvasViewportWidth.value !== viewportWidth;

  if (canvasScrollTop.value !== virtualScrollTop) canvasScrollTop.value = virtualScrollTop;
  if (canvasViewportWidth.value !== viewportWidth) canvasViewportWidth.value = viewportWidth;
  if (canvasViewportHeight.value !== viewportHeight) canvasViewportHeight.value = viewportHeight;
  if (scrollLeftChanged || viewportWidthChanged) {
    gridHorizontalScrollLeft.value = scrollLeft;
    gridViewportWidth.value = viewportWidth;
    updateGridHorizontalScrollbar(scroller);
  }
  if (scrollTopChanged || viewportHeightChanged) {
    updateGridVerticalScrollbar(scroller);
  }
  maybeCheckInfiniteScroll(scroller);
  if (viewportWidthChanged || viewportHeightChanged) {
    const gutter = scrollbarGutterWidth(scroller);
    if (gridScrollbarGutter.value !== gutter) gridScrollbarGutter.value = gutter;
  }
  if (headerRef.value && headerRef.value.scrollLeft !== scrollLeft) headerRef.value.scrollLeft = scrollLeft;
  recordScrollPosition({ top: scrollTop, left: scrollLeft });
  if (editingCell.value) scheduleActiveCellEditTextareaResize();
  markGridScrolling();
  scheduleCanvasDraw();
}

function shouldAccelerateCanvasWheel(event: WheelEvent): boolean {
  if (event.ctrlKey || event.metaKey) return false;
  if (event.deltaX !== 0) return true;
  if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return true;
  return (event.shiftKey || event.altKey) && Math.abs(event.deltaY) > Math.abs(event.deltaX) && Math.abs(event.deltaY) >= CANVAS_TRACKPAD_DELTA_THRESHOLD;
}

function onCanvasWheel(event: WheelEvent) {
  const accelerate = shouldAccelerateCanvasWheel(event);
  if (!accelerate && !event.shiftKey && !event.altKey) return;
  const scroller = canvasScrollerElement();
  if (!scroller) return;

  const wheelScroll = resolveDataGridWheelScroll({
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    lineSize: gridRowHeight.value,
    metrics: scroller,
    accelerationFactor: accelerate ? CANVAS_MOUSE_WHEEL_SCROLL_MULTIPLIER : 1,
  });
  if (!wheelScroll.moved) {
    if (wheelScroll.preventDefault) event.preventDefault();
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  scroller.scrollTop = wheelScroll.nextScrollTop;
  scroller.scrollLeft = wheelScroll.nextScrollLeft;
  onCanvasScroll({ target: scroller } as unknown as Event);
}

function onDomGridWheel(event: WheelEvent) {
  const scroller = event.currentTarget instanceof HTMLElement ? event.currentTarget : gridScrollerElement();
  if (!scroller) return;

  const wheelScroll = resolveDataGridWheelScroll({
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    lineSize: gridRowHeight.value,
    metrics: scroller,
  });
  if (!wheelScroll.moved) {
    if (wheelScroll.preventDefault) event.preventDefault();
    return;
  }
  event.preventDefault();
  event.stopPropagation();

  scroller.scrollTop = wheelScroll.nextScrollTop;
  scroller.scrollLeft = wheelScroll.nextScrollLeft;
  onScrollerScroll({ target: scroller } as unknown as Event);
}

function onCanvasMouseMove(event: MouseEvent) {
  stopReleasedSelectionGesture(event);
  const cursorSurface = canvasEventSurface(event);
  if (columnHeaderPointerInteractionActive()) {
    if (cursorSurface) cursorSurface.style.cursor = "default";
    onCanvasMouseLeave();
    return;
  }
  const hit = canvasHitTest(event);
  const hitItem = hit ? displayItemAt(hit.rowIndex) : undefined;
  const next =
    hit && hitItem
      ? {
          rowIndex: hitItem.displayIndex,
          visibleColIdx: hit.rowNumber ? -1 : hit.visibleColIdx,
        }
      : null;
  const actualColIdx = next ? visibleColumnIndexes.value[next.visibleColIdx] : undefined;
  if (cursorSurface) {
    const overBooleanInteractive =
      booleanCellsUseCheckbox.value && hit != null && !hit.rowNumber && hitItem != null && actualColIdx !== undefined && isBooleanGridCell(hitItem, actualColIdx) && canEditCellItem(hitItem, actualColIdx) && booleanInteractiveHitFromCanvasEvent(hitItem, hit, actualColIdx, event);
    cursorSurface.style.cursor = hit?.rowNumber ? "default" : overBooleanInteractive ? "pointer" : hitItem && actualColIdx !== undefined ? "text" : "cell";
  }
  if (next?.rowIndex === canvasHoverCell.value?.rowIndex && next?.visibleColIdx === canvasHoverCell.value?.visibleColIdx) {
    return;
  }
  const previous = canvasHoverCell.value;
  if (previous) {
    const previousActualColIdx = visibleColumnIndexes.value[previous.visibleColIdx];
    if (previousActualColIdx !== undefined) onCellMouseleave(previous.rowIndex, previousActualColIdx);
  }
  canvasHoverCell.value = next;
  if (next && actualColIdx !== undefined) onCellMouseenter(next.rowIndex, next.visibleColIdx, actualColIdx, event);
  scheduleCanvasDraw();
}

function onCanvasMouseLeave(event?: MouseEvent) {
  const relatedTarget = event?.relatedTarget;
  // A draw swaps the visible canvas surface. Treat that as an in-grid move so
  // the action overlay does not disappear between the two surfaces.
  if (relatedTarget instanceof Node && isCanvasGridInteractionTarget(relatedTarget)) return;
  const previous = canvasHoverCell.value;
  if (previous) {
    const previousActualColIdx = visibleColumnIndexes.value[previous.visibleColIdx];
    if (previousActualColIdx !== undefined) onCellMouseleave(previous.rowIndex, previousActualColIdx);
  }
  canvasHoverCell.value = null;
  scheduleCanvasDraw();
}

function keepCanvasDetailHover() {
  const cell = canvasDetailButtonCell.value;
  if (!cell) return;
  canvasHoverCell.value = {
    rowIndex: cell.rowIndex,
    visibleColIdx: cell.visibleColIdx,
  };
  hoveredDetailCell.value = { rowIndex: cell.rowIndex, col: cell.actualColIdx };
  scheduleCanvasDraw();
}

function clearCanvasDetailHover(event?: MouseEvent) {
  const relatedTarget = event?.relatedTarget;
  if (relatedTarget instanceof Node && isCanvasGridInteractionTarget(relatedTarget)) {
    return;
  }
  onCanvasMouseLeave();
}

function booleanCheckboxHitFromCanvasEvent(item: RowItem, hit: { rowIndex: number; visibleColIdx: number }, actualColIdx: number, event: MouseEvent): boolean {
  if (item.data[actualColIdx] === null) return false;
  const canvas = canvasEventSurface(event);
  const canvasRect = canvas?.getBoundingClientRect();
  const cellRect = canvasCellViewportRect(hit.rowIndex, hit.visibleColIdx);
  if (!canvasRect || !cellRect) return false;
  return isPointInBooleanCheckbox(
    { x: event.clientX - canvasRect.left, y: event.clientY - canvasRect.top },
    {
      left: cellRect.left,
      top: cellRect.top,
      width: cellRect.width,
      height: cellRect.height,
    },
  );
}

function booleanNullTextHitFromCanvasEvent(item: RowItem, hit: { rowIndex: number; visibleColIdx: number }, actualColIdx: number, event: MouseEvent): boolean {
  if (item.data[actualColIdx] !== null) return false;
  const canvas = canvasEventSurface(event);
  const canvasRect = canvas?.getBoundingClientRect();
  const cellRect = canvasCellViewportRect(hit.rowIndex, hit.visibleColIdx);
  if (!canvasRect || !cellRect) return false;
  const text = firstLineCellDisplayValue(formatCellCached(item.data[actualColIdx], actualColIdx), flatteningMultiLineEnabled.value);
  if (!text) return false;
  const textWidth = measureCellTextWidthCached(text, `italic 400 ${tableFontSize.value}px ${tableFontFamily.value}`);
  if (textWidth <= 0) return false;
  const left = cellRect.left + (cellRect.width - textWidth) / 2 - 2;
  const right = left + textWidth + 4;
  const x = event.clientX - canvasRect.left;
  const y = event.clientY - canvasRect.top;
  return x >= left && x <= right && y >= cellRect.top && y <= cellRect.top + cellRect.height;
}

function booleanInteractiveHitFromCanvasEvent(item: RowItem, hit: { rowIndex: number; visibleColIdx: number }, actualColIdx: number, event: MouseEvent): boolean {
  return item.data[actualColIdx] === null ? booleanNullTextHitFromCanvasEvent(item, hit, actualColIdx, event) : booleanCheckboxHitFromCanvasEvent(item, hit, actualColIdx, event);
}

function tryCycleBooleanCheckboxOnCanvasMouseDown(item: RowItem, hit: { rowIndex: number; visibleColIdx: number }, actualColIdx: number, event: MouseEvent): boolean {
  if (!booleanCellsUseCheckbox.value || !isBooleanGridCell(item, actualColIdx) || !canEditCellItem(item, actualColIdx)) return false;
  if (!booleanInteractiveHitFromCanvasEvent(item, hit, actualColIdx, event)) return false;
  cycleBooleanGridCell(item, actualColIdx);
  return true;
}

function onCanvasMouseDown(event: MouseEvent) {
  if (event.button !== 0) return;
  const hit = canvasHitTest(event);
  if (!hit) {
    commitHiddenCanvasEditBeforeCellInteraction();
    return;
  }
  const item = displayItemAt(hit.rowIndex);
  const actualColIdx = hit.rowNumber ? undefined : visibleColumnIndexes.value[hit.visibleColIdx];
  if (item && actualColIdx !== undefined) prepareDataCellMouseDown(item, actualColIdx);
  commitHiddenCanvasEditBeforeCellInteraction();
  if (!item) return;
  if (hit.rowNumber) {
    onRowNumberMouseDown(item, event);
  } else {
    handleDataCellMousedown(item.displayIndex, hit.visibleColIdx, item.id, event);
    if (actualColIdx !== undefined) tryCycleBooleanCheckboxOnCanvasMouseDown(item, hit, actualColIdx, event);
  }
  gridRef.value?.focus({ preventScroll: true });
  scheduleCanvasDraw();
}

function onCanvasContext(event: MouseEvent) {
  commitHiddenCanvasEditBeforeCellInteraction();
  const hit = canvasHitTest(event);
  if (!hit) return;
  const item = displayItemAt(hit.rowIndex);
  if (!item) return;
  if (hit.rowNumber) {
    onRowContext(item.id, item.displayIndex);
    return;
  }
  const actualColIdx = visibleColumnIndexes.value[hit.visibleColIdx];
  if (actualColIdx === undefined) return;
  onCellContext(item.id, item.displayIndex, actualColIdx, hit.visibleColIdx, event);
}

async function onCanvasDblClick(event: MouseEvent) {
  const hit = canvasHitTest(event);
  if (!hit) return;
  if (hit.rowNumber) {
    const item = displayItemAt(hit.rowIndex);
    if (item) toggleTranspose(item.displayIndex);
    return;
  }
  const item = displayItemAt(hit.rowIndex);
  const actualColIdx = visibleColumnIndexes.value[hit.visibleColIdx];
  if (!item || actualColIdx === undefined) return;
  if (!canEditCellItem(item, actualColIdx)) {
    await startReadonlyCellTextSelection(item.id, actualColIdx, formatCellCached(item.data[actualColIdx], actualColIdx), canvasCellContentOverflows(item, actualColIdx, hit.visibleColIdx));
    return;
  }
  if (booleanCellsUseCheckbox.value && isBooleanGridCell(item, actualColIdx) && canEditCellItem(item, actualColIdx)) return;
  await startCellEdit(item.id, actualColIdx, canvasCellContentOverflows(item, actualColIdx, hit.visibleColIdx));
}

function canvasCellContentOverflows(item: RowItem, actualColIdx: number, visibleColIdx: number): boolean {
  const cellWidth = renderedColumnWidths.value[visibleColIdx] ?? 0;
  if (cellWidth <= 0) return false;
  const formattedText = formatCellCached(item.data[actualColIdx], actualColIdx);
  const editText = cellEditorTextForValue(item.data[actualColIdx], actualColIdx);
  // Detect truncated previews before visual whitespace markers add characters.
  if (editText.includes("\n") || editText.includes("\r") || editText.length > formattedText.length) return true;
  const displayText = showWhitespaceEnabled.value ? gridCellDisplayValue(formattedText, flatteningMultiLineEnabled.value, true) : formattedText;
  const canvas = activeCanvasSurface();
  const context = canvas?.getContext("2d");
  if (!context) {
    const textWidth = measureCellTextWidth(displayText, `400 ${tableFontSize.value}px ${tableFontFamily.value}`);
    return textWidth > Math.max(0, cellWidth - 24);
  }

  const isRightAlign = columnAligns.value[visibleColIdx] === "right";
  const actionCell = canvasRightAlignedActionCell.value;
  const reservedWidth = actionCell?.rowIndex === item.displayIndex && actionCell.visibleColIdx === visibleColIdx ? actionCell.reservedWidth : 0;
  const { maxWidth } = resolveCanvasCellTextLayout({
    drawX: 0,
    colWidth: cellWidth,
    dpr: 1,
    isRightAlign,
    reservedWidth,
  });
  context.save();
  context.font = `400 ${tableFontSize.value}px ${tableFontFamily.value}`;
  if ("fontVariantNumeric" in context) (context as CanvasRenderingContext2D & { fontVariantNumeric?: string }).fontVariantNumeric = "tabular-nums";
  const textWidth = context.measureText(displayText).width;
  context.restore();
  return textWidth > maxWidth;
}

function canvasCellViewportRect(rowIndex: number, visibleColIdx: number) {
  const widths = renderedColumnWidths.value;
  const colWidth = widths[visibleColIdx];
  if (colWidth === undefined) return null;
  // 冻结列不受 scrollLeft 影响
  const isFrozen = visibleColIdx < frozenColumnCount.value;
  const left = rowNumberWidth.value + (renderedColumnOffsets.value[visibleColIdx] ?? 0) - (isFrozen ? 0 : gridHorizontalScrollLeft.value);
  return {
    left,
    top: rowIndex * gridRowHeight.value - canvasScrollTop.value,
    width: colWidth,
    height: gridRowHeight.value,
  };
}

function canvasEditingCellViewportRect() {
  const editing = editingCell.value;
  if (!editing || !useCanvasGridRows.value) return null;
  const rowIndex = displayRowIndexById(editing.rowId);
  const visibleColIdx = visibleColumnIndexes.value.indexOf(editing.col);
  if (rowIndex < 0 || visibleColIdx < 0) return null;
  return canvasCellViewportRect(rowIndex, visibleColIdx);
}

function canvasEditingCellIsVisible() {
  const rect = canvasEditingCellViewportRect();
  if (!rect) return false;
  const viewportWidth = canvasEffectiveViewportWidth();
  const viewportHeight = canvasEffectiveViewportHeight();
  const clippedLeft = Math.max(rowNumberWidth.value, rect.left);
  const clippedRight = viewportWidth > 0 ? Math.min(viewportWidth, rect.left + rect.width) : rect.left + rect.width;
  return rect.top + rect.height > 0 && rect.top < viewportHeight && clippedRight - clippedLeft > 0;
}

function commitHiddenCanvasEditBeforeCellInteraction() {
  if (!editingCell.value || !useCanvasGridRows.value) return;
  if (canvasEditingCellIsVisible()) return;
  void commitEditFromCellBlur();
}

const canvasEditingCell = computed(() => {
  const editing = editingCell.value;
  if (!editing || !useCanvasGridRows.value) return null;
  const rowIndex = displayRowIndexById(editing.rowId);
  const visibleColIdx = visibleColumnIndexes.value.indexOf(editing.col);
  if (rowIndex < 0 || visibleColIdx < 0) return null;
  const rect = canvasCellViewportRect(rowIndex, visibleColIdx);
  if (!rect) return null;
  return {
    rowId: editing.rowId,
    rowIndex,
    visibleColIdx,
    actualColIdx: editing.col,
    rect,
  };
});

const canvasReadonlyTextCell = computed(() => {
  const cell = readonlyTextCell.value;
  if (!cell || !useCanvasGridRows.value) return null;
  const rowIndex = displayRowIndexById(cell.rowId);
  const visibleColIdx = visibleColumnIndexes.value.indexOf(cell.col);
  if (rowIndex < 0 || visibleColIdx < 0) return null;
  const rect = canvasCellViewportRect(rowIndex, visibleColIdx);
  if (!rect) return null;
  return { ...cell, rowIndex, visibleColIdx, actualColIdx: cell.col, rect };
});

function canvasEffectiveViewportWidth(): number {
  return canvasViewportWidth.value || canvasScrollerElement()?.clientWidth || 0;
}

function canvasEffectiveViewportHeight(): number {
  return canvasViewportHeight.value || canvasScrollerElement()?.clientHeight || 0;
}

const canvasOverlayStyle = computed(() => {
  const vh = canvasEffectiveViewportHeight();
  return {
    width: `${canvasSurfaceWidth.value}px`,
    height: `${vh}px`,
    marginTop: `-${vh}px`,
  };
});

const canvasEditingCellStyle = computed(() => {
  const cell = canvasEditingCell.value;
  if (!cell) return {};
  const viewportWidth = canvasEffectiveViewportWidth();
  const clippedLeft = Math.max(rowNumberWidth.value, cell.rect.left);
  const clippedRight = viewportWidth > 0 ? Math.min(viewportWidth, cell.rect.left + cell.rect.width) : cell.rect.left + cell.rect.width;
  return {
    left: `${clippedLeft}px`,
    top: `${cell.rect.top}px`,
    width: `${Math.max(0, clippedRight - clippedLeft)}px`,
    height: `${cell.rect.height}px`,
  };
});

const canvasReadonlyTextCellStyle = computed(() => {
  const cell = canvasReadonlyTextCell.value;
  if (!cell) return {};
  const viewportWidth = canvasEffectiveViewportWidth();
  const clippedLeft = Math.max(rowNumberWidth.value, cell.rect.left);
  const clippedRight = viewportWidth > 0 ? Math.min(viewportWidth, cell.rect.left + cell.rect.width) : cell.rect.left + cell.rect.width;
  return {
    left: `${clippedLeft}px`,
    top: `${cell.rect.top}px`,
    width: `${Math.max(0, clippedRight - clippedLeft)}px`,
    height: `${cell.rect.height}px`,
  };
});

const canvasDetailButtonCell = computed(() => {
  if (!useCanvasGridRows.value || isScrolling.value) return null;
  const target = hoveredDetailCell.value ?? quickDownloadMenuCell.value ?? (cellDetailPanelActive.value ? detailCell.value : null);
  if (!target || !cellDetailButtonVisible(target.rowIndex, target.col)) return null;
  const editing = editingCell.value;
  if (editing && editing.rowId === displayRowModel.value.idAt(target.rowIndex) && editing.col === target.col) return null;
  const visibleColIdx = visibleColumnIndexes.value.indexOf(target.col);
  if (visibleColIdx < 0) return null;
  const rect = canvasCellViewportRect(target.rowIndex, visibleColIdx);
  if (!rect) return null;
  const viewportWidth = canvasEffectiveViewportWidth();
  const viewportHeight = canvasEffectiveViewportHeight();
  const visibleLeft = Math.max(rowNumberWidth.value, rect.left);
  const visibleRight = viewportWidth > 0 ? Math.min(viewportWidth, rect.left + rect.width) : rect.left + rect.width;
  const canQuickDownload = canQuickDownloadCellValue(target.rowIndex, target.col);
  const foreignKey = canvasCellForeignKey(target.rowIndex, target.col);
  const externalUrl = cellExternalUrl(displayItemAt(target.rowIndex)?.data[target.col]);
  if (!cellDetailButtonEnabled.value && !canQuickDownload && !foreignKey && !externalUrl) return null;
  const minWidth = canvasDataGridActionOverlayWidth(canQuickDownload, !!foreignKey, cellDetailButtonEnabled.value, !!externalUrl) + 2;
  if (rect.top < 0 || rect.top > viewportHeight - 1 || visibleRight - visibleLeft < minWidth) return null;
  return {
    rowIndex: target.rowIndex,
    visibleColIdx,
    actualColIdx: target.col,
    rect,
    canQuickDownload,
    foreignKey,
    externalUrl,
  };
});

const canvasDetailButtonStyle = computed(() => {
  const cell = canvasDetailButtonCell.value;
  if (!cell) return {};
  const actionWidth = canvasDataGridActionOverlayWidth(cell.canQuickDownload, !!cell.foreignKey, cellDetailButtonEnabled.value, !!cell.externalUrl);
  const edgeGap = 6;
  return {
    left: `${Math.max(rowNumberWidth.value, cell.rect.left + cell.rect.width - actionWidth - edgeGap)}px`,
    top: `${cell.rect.top + cell.rect.height / 2}px`,
  };
});

const canvasRightAlignedActionCell = computed(() => {
  const cell = canvasDetailButtonCell.value;
  if (!cell || columnAligns.value[cell.visibleColIdx] !== "right") return null;
  return {
    rowIndex: cell.rowIndex,
    visibleColIdx: cell.visibleColIdx,
    reservedWidth: canvasDataGridActionReservedWidth(cell.canQuickDownload, !!cell.foreignKey, cellDetailButtonEnabled.value, !!cell.externalUrl),
  };
});

// 幽灵合成层只在后备存储（canvas.width/height）被重建时滞留，而后备存储仅随像素
// 尺寸/DPR 变化而重建（见 canvasDataGridRenderer 对 pixelWidth/pixelHeight 的比较）。
// 因此只有尺寸变化这一帧才画进隐藏 canvas 再翻转（换掉显示元素甩掉幽灵层）；纯滚动、
// hover、选区、搜索、编辑等尺寸不变的重绘直接就地画在可见 canvas 上、不翻转，避免每帧
// 销毁+重建两个合成层造成的卡顿（issue #10132 / tauri-apps/wry#1848）。
let lastPresentedCanvasBackingKey: string | null = null;

function drawCanvasGrid() {
  const scroller = canvasScrollerElement();
  if (!scroller || !useCanvasGridRows.value) return;

  const width = Math.max(1, canvasSurfaceWidth.value || scroller.clientWidth);
  const height = Math.max(1, canvasViewportHeight.value || scroller.clientHeight);
  const backingMetrics = resolveCanvasBackingStoreMetrics({
    width,
    height,
    // 与渲染器 drawCanvasDataGrid 内部 fallbackRatio=Math.max(1, pixelRatio) 对齐，
    // 保证签名算出的后备存储尺寸与渲染器实际重建判定逐位一致，不受上游 ratio 口径变化影响。
    pixelRatio: Math.max(1, canvasBackingPixelRatio.value),
    devicePixelSize: canvasMeasuredDevicePixelSize.value,
  });
  const backingKey = `${backingMetrics.pixelWidth}x${backingMetrics.pixelHeight}`;
  const needsSurfaceSwap = backingKey !== lastPresentedCanvasBackingKey;
  const canvas = needsSurfaceSwap ? inactiveCanvasSurface() : activeCanvasSurface();
  if (!canvas) return;

  const drawnResult = props.result;
  const drawn = drawCanvasDataGrid({
    canvas,
    scroller,
    width,
    height,
    virtualScrollTop: canvasVirtualScrollTop(scroller.scrollTop, height),
    pixelRatio: canvasBackingPixelRatio.value,
    devicePixelSize: canvasMeasuredDevicePixelSize.value,
    isDark: isDark.value,
    styleKey: canvasRenderStyleKey.value,
    rowCount: displayRowCount.value,
    rowHeight: gridRowHeight.value,
    rowAt: displayItemAt,
    renderedColumnWidths: renderedColumnWidths.value,
    renderedColumnOffsets: renderedColumnOffsets.value,
    columnPreviewOffsets: columnHeaderPreviewOffsets.value,
    columnPreviewSourceVisibleIndex: columnHeaderPreviewSourceVisibleIndex.value,
    visibleColumnIndexes: visibleColumnIndexes.value,
    rowNumberWidth: rowNumberWidth.value,
    hoverCell: canvasHoverCell.value,
    isScrolling: isScrolling.value,
    editingCell: editingCell.value,
    searchMatchKeys: searchMatchSet.value,
    currentSearchMatch: currentSearchMatch.value,
    duplicateHighlightKeys: duplicateHighlightKeys.value,
    nullHighlightKeys: nullHighlightKeys.value,
    columnColorFills: columnColorFills.value,
    formatCell: (_value, columnIndex, row) => formatGridItemCell(row, columnIndex, false),
    isNullValue: (value) => value === null || (usesMongoDocumentGridValues.value && value === MONGO_DOCUMENT_GRID_NULL),
    newRowCellPlaceholder,
    isRowActive,
    rowCellsUseSelectionVisual,
    cellIsSelected,
    selectionFrames: selectionFramesData.value.frames,
    selectingAll: isSelectingAll.value,
    cellCanHover: canEditCellItem,
    infiniteScrollEnabled: infiniteScrollEnabled.value,
    pageOffset: rowNumberPageOffset(),
    frozenColumnCount: frozenColumnCount.value,
    columnAligns: columnAligns.value,
    columnTypeVisualKinds: visibleColumnTypeVisualKinds.value,
    colorizeDataTypes: colorizeDataGridCellTypes.value,
    crosshair: crosshairTarget.value,
    rightAlignedActionCell: canvasRightAlignedActionCell.value,
    columnIsBoolean: isBooleanGridColumn,
    booleanDisplayMode: booleanDisplayMode.value,
    flatteningMultiLineEnabled: flatteningMultiLineEnabled.value,
    showWhitespace: showWhitespaceEnabled.value,
    stripedRows: dataGridStripedRows.value,
    zebraRowBg: settingsStore.editorSettings.dataGridZebraRowBg,
    crosshairRowBg: settingsStore.editorSettings.dataGridCrosshairRowBg,
    crosshairColBg: settingsStore.editorSettings.dataGridCrosshairColBg,
    rowNumberMode: dataGridRowNumberMode.value,
  });
  if (!drawn) return;
  if (needsSurfaceSwap) flipCanvasSurface();
  lastPresentedCanvasBackingKey = backingKey;
  completeResultCanvasDraw(drawnResult);
}

function flipCanvasSurface() {
  // 双 canvas 翻转：刚绘制的帧离开前景层，幽灵层随隐藏一并废弃，新显画布接到下一帧
  canvasUsingBackSurface.value = !canvasUsingBackSurface.value;
}

watch(
  [useCanvasGridRows, hasVisibleRows, isErrorResult],
  () => {
    // Empty and error surfaces replace the canvas scroller. Reattach after the
    // normal branch remounts so the canvas/overlay get real viewport dimensions.
    nextTick(attachCanvasResizeObserver);
  },
  { immediate: true },
);
watch(showDataGridTopbar, () => nextTick(observeDataGridTopbarWidth), {
  immediate: true,
});
watch(columnAligns, () => scheduleCanvasDraw());
watch(booleanDisplayMode, () => scheduleCanvasDraw());
// The value style is baked into the cached cell text, so flipping it must drop
// the cache as well as repaint; canvas otherwise keeps the stale TRUE/FALSE.
watch(booleanCellValueStyle, () => {
  clearCellFormatCache();
  scheduleCanvasDraw();
});
watch(flatteningMultiLineEnabled, () => scheduleCanvasDraw());
watch(showWhitespaceEnabled, () => scheduleCanvasDraw());
watch(dataGridStripedRows, () => scheduleCanvasDraw());
watch(colorizeDataGridCellTypes, () => scheduleCanvasDraw());
watch(
  [
    displayRowModel,
    () => props.result.rows,
    renderedColumnWidths,
    visibleColumnIndexes,
    selectedRange,
    selectedRowIds,
    hasCellSelection,
    hasRowSelection,
    isSelectingAll,
    searchMatchSet,
    currentSearchMatch,
    columnColorFills,
    isDark,
    canvasRenderStyleKey,
    canvasDevicePixelRatio,
    canvasBackingPixelRatio,
    isScrolling,
    hoveredDetailCell,
    detailCell,
    showCellDetail,
    cellDetailButtonEnabled,
    editingCell,
    frozenColumnCount,
    saveError,
    // Pending edit structures can contain large nested cell maps; the editor
    // version ref gives the canvas a cheap invalidation signal without a deep watch.
    pendingChangesVersion,
  ],
  scheduleCanvasDraw,
);

function pauseCanvasGridWork() {
  dataGridIsActive = false;
  releaseGridKeyboardOwnership();
  stopLoadingElapsedTimer();
  gridFocusActivationToken += 1;
  gridRef.value?.setAttribute("data-grid-active", "false");
  if (gridSurfaceBusy.value) finishDataGridNativeSelectionBlock(dataGridNativeSelectionBlockOwner);
  canvasRuntime.pause();
  // KeepAlive retains the canvas elements; release their bitmaps while hidden.
  for (const canvas of [canvasRef.value, canvasBackRef.value]) {
    if (!canvas) continue;
    canvas.width = 0;
    canvas.height = 0;
  }
  lastPresentedCanvasBackingKey = null;
  stopCanvasResizeTracking();
  gridScrollbarsRuntime.pause();
  if (scrollerMetricsRefreshFrame !== null) cancelAnimationFrame(scrollerMetricsRefreshFrame);
  scrollerMetricsRefreshFrame = null;
  disconnectCellEditResizeObserver();
  dataGridTopbarResizeObserver?.disconnect();
  dataGridTopbarResizeObserver = null;
  dataGridTopbarMutationObserver?.disconnect();
  dataGridTopbarMutationObserver = null;
  clearDataGridTopbarRecheckTimer();
  disconnectTransposeViewportObserver();
  canvasPixelRatioMediaQueryCleanup?.();
  canvasPixelRatioMediaQueryCleanup = null;
  canvasPixelRatioMediaQuery = null;
}

function resumeCanvasGridWork() {
  dataGridIsActive = true;
  startLoadingElapsedTimer();
  gridRef.value?.setAttribute("data-grid-active", "true");
  if (gridSurfaceBusy.value) beginDataGridNativeSelectionBlock(dataGridNativeSelectionBlockOwner);
  canvasRuntime.resume();
  gridScrollbarsRuntime.resume();
  nextTick(() => {
    attachCanvasResizeObserver();
    observeDataGridTopbarWidth();
    observeTransposeViewport();
    scheduleScrollerMetricsRefresh();
  });
}

function clearInternalClipboardCopy() {
  clearDataGridClipboardCopy();
}

// Remember the last element that held focus inside the grid. Switching to
// another tab moves focus onto the tab strip (or body) and the kept-alive
// grid never gets it back on its own, which breaks arrow-key cell navigation
// after returning to the tab.
let lastFocusedWithinGrid: HTMLElement | null = null;
let gridFocusActivationToken = 0;

function onGridFocusIn(event: FocusEvent) {
  if (event.target instanceof HTMLElement) lastFocusedWithinGrid = event.target;
}

function onGridFocusOut(event: FocusEvent) {
  if (!pendingPasteAsNewRows.value) return;
  const next = event.relatedTarget as Node | null;
  if (next && gridRef.value?.contains(next)) return;
  pendingPasteAsNewRows.value = null;
}

function restoreGridFocusAfterActivation() {
  if (!lastFocusedWithinGrid) return;
  const activationToken = ++gridFocusActivationToken;
  nextTick(() => {
    if (!dataGridIsActive || activationToken !== gridFocusActivationToken) return;
    if (editingCell.value) return; // the cell editor restores its own input focus
    const target = resolveGridFocusRestoreTarget(gridRef.value, lastFocusedWithinGrid, document.activeElement);
    target?.focus({ preventScroll: true });
  });
}

onActivated(restoreGridFocusAfterActivation);

onMounted(resumeCanvasGridWork);
onActivated(resumeCanvasGridWork);
onMounted(() => {
  if (typeof window === "undefined") return;
  window.addEventListener("resize", refreshDataGridViewportMetrics);
  window.visualViewport?.addEventListener("resize", refreshDataGridViewportMetrics);
  window.addEventListener("dbx:ui-scale-applied", refreshDataGridViewportMetrics);
  window.addEventListener(TABLE_DATA_GRID_COLUMN_ORDER_CHANGED_EVENT, onSynchronizedTableDataGridColumnOrderChanged);
  window.addEventListener("dbx:before-tab-switch", captureTabSwitchViewSnapshot);
  window.addEventListener("blur", clearInternalClipboardCopy);
  window.addEventListener("blur", onSqlPreviewResizeEnd);
  document.addEventListener("visibilitychange", clearInternalClipboardCopy);
  nextTick(restoreTabSwitchViewSnapshot);
  nextTick(() => {
    if (gridRef.value && typeof ResizeObserver !== "undefined") {
      sqlPreviewResizeObserver = new ResizeObserver(() => {
        if (sqlPreviewMode.value === "panel") sqlPreviewHeight.value = clampSqlPreviewHeight(sqlPreviewHeight.value);
      });
      sqlPreviewResizeObserver.observe(gridRef.value);
    }
  });
});
onDeactivated(pauseCanvasGridWork);
onUnmounted(() => {
  // Capture before teardown: a tab switch unmounts this instance, and the
  // snapshot is the only carrier of its viewport/selection. This runs after the
  // `dbx:before-tab-switch` capture and wins, because it observes the final
  // rendered viewport. Closing a tab blocks both writes via the cache's
  // closing-tab tombstone.
  captureTabSwitchViewSnapshot();
  cancelViewSnapshotRestoreFrame();
  onLocalFilterResizeEnd();
  onSqlPreviewResizeEnd();
  sqlPreviewResizeObserver?.disconnect();
  sqlPreviewResizeObserver = null;
  dataGridRuntimeScope.dispose();
  foreignKeyDisplayRequests.dispose();
  clearCellFormatCache();
  pauseCanvasGridWork();
  canvasRuntime.dispose();
  gridScrollbarsRuntime.dispose();
  dataGridTopbarResizeObserver?.disconnect();
  dataGridTopbarMutationObserver?.disconnect();
  clearDataGridTopbarRecheckTimer();
  disconnectCellEditResizeObserver();
  disconnectTransposeViewportObserver();
  stopGridHorizontalScrollbarDrag();
  stopGridVerticalScrollbarDrag();
  if (columnLayoutRefreshFrame) cancelAnimationFrame(columnLayoutRefreshFrame);
  columnLayoutRefreshFrame = 0;
  if (typeof window === "undefined") return;
  window.removeEventListener("resize", refreshDataGridViewportMetrics);
  window.visualViewport?.removeEventListener("resize", refreshDataGridViewportMetrics);
  window.removeEventListener("dbx:ui-scale-applied", refreshDataGridViewportMetrics);
  window.removeEventListener(TABLE_DATA_GRID_COLUMN_ORDER_CHANGED_EVENT, onSynchronizedTableDataGridColumnOrderChanged);
  window.removeEventListener("dbx:before-tab-switch", captureTabSwitchViewSnapshot);
  window.removeEventListener("blur", clearInternalClipboardCopy);
  window.removeEventListener("blur", onSqlPreviewResizeEnd);
  document.removeEventListener("visibilitychange", clearInternalClipboardCopy);
});

function setRowStatusFilter(value: string) {
  rowStatusFilter.value = value as RowStatusFilter;
}

// --- Export progress dialog state ---
const exportProgressDialog = ref(false);
const exportProgressDialogMounted = useDataGridAsyncSurface(exportProgressDialog);
const exportProgressState = ref({
  title: "",
  tableName: "",
  format: "csv" as string,
  rowsExported: 0,
  totalRows: null as number | null,
  status: "",
  runningMessage: undefined as string | undefined,
  errorMessage: null as string | null,
  filePath: null as string | null,
  startedAt: undefined as number | undefined,
  finishedAt: undefined as number | undefined,
});
const exportCancelHandler = ref<(() => Promise<void>) | null>(null);
const exportCanMinimize = ref(false);

async function cancelActiveExport() {
  await exportCancelHandler.value?.();
}

function changeExportQueryTimeout() {
  if (!props.connectionId) return;
  exportProgressDialog.value = false;
  emit("changeQueryTimeout", props.connectionId);
}

const userFacingSql = ref("");
let userFacingSqlGeneration = 0;
// Legacy snapshots may retain a display page without the actual execution text.
// Do not present the original, unpaginated statement as the executed SQL there.
const actualExecutionSql = computed(() => props.result.sqlPage?.executedSql || props.result.executedStatement || (!props.pageSql ? props.result.sourceStatement || props.sql || "" : ""));
// Both copy entries use the same reconstructed SQL for the displayed result.
const canCopyQuickQuerySql = computed(() => !!userFacingSql.value && !props.loading && !isApplyingWhere.value && !isQueryExecutionErrorResult(props.result));

async function copyQuickQuerySql() {
  if (canCopyQuickQuerySql.value) await copyUserFacingSql();
}

function sqlWithDisplayDatabaseName(sql: string): string {
  const database = props.tableMeta?.database ?? props.database;
  if (!settingsStore.editorSettings.generateSqlIncludeDatabaseName || !database) return sql;
  return qualifyTableReferencesInSql(sql, {
    databaseType: resolvedDatabaseType.value,
    database,
    includeDatabaseName: true,
  });
}

// Columns the copied table SQL should select once some columns are hidden
// through the column-visibility menu, in display order. Undefined when nothing is
// hidden, or when a visible column cannot be mapped back to a table column (the
// SQL then stays `SELECT *`, as before).
function visibleSelectColumns(): string[] | undefined {
  if (props.context !== "table-data" || hiddenColumnCount.value === 0 || visibleColumnIndexes.value.length === 0) return undefined;
  const sourceColumns = props.sourceColumns?.length === props.result.columns.length ? props.sourceColumns : undefined;
  const names = visibleColumnIndexes.value.map((index) => (sourceColumns ? sourceColumns[index] : props.result.columns[index]));
  if (!names.every((name): name is string => !!name)) return undefined;
  return new Set(names.map((name) => name.toLocaleLowerCase())).size === names.length ? names : undefined;
}

async function syncUserFacingSql() {
  const generation = ++userFacingSqlGeneration;
  const executionSql = (props.result.sqlPage?.sql || props.pageSql || props.result.sourceStatement || props.sql)?.trim() ?? "";
  const includeDatabaseName = settingsStore.editorSettings.generateSqlIncludeDatabaseName;
  const hasPreviewProjection = executionSql.includes("__DBX_LARGE_VALUE_BYTES_");
  const projectedColumns = visibleSelectColumns();
  const shouldRebuildSql = hasPreviewProjection || includeDatabaseName || !!projectedColumns;
  if (props.context !== "table-data" || !shouldRebuildSql) {
    userFacingSql.value = sqlWithDisplayDatabaseName(executionSql);
    return;
  }

  // Clearing first prevents a copy of the previous page while its replacement
  // is being rebuilt. A failed rebuild must never expose internal preview SQL.
  userFacingSql.value = "";
  const conditions = props.tableMeta?.tableName ? dataGridExecutedQueryConditions(executionSql, props.tableMeta.tableName, resolvedDatabaseType.value) : null;
  if (!props.tableMeta?.tableName || !conditions) {
    if (!hasPreviewProjection) userFacingSql.value = sqlWithDisplayDatabaseName(executionSql);
    return;
  }

  try {
    const config = props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined;
    const footerPage = dataGridUserFacingPage({
      executedPageLimit: props.result.sqlPage?.executedLimit ?? props.executedPageLimit,
      executedPageOffset: props.result.sqlPage?.executedOffset ?? props.executedPageOffset,
      pageLimit: props.result.sqlPage?.limit ?? props.pageLimit,
      pageOffset: props.result.sqlPage?.offset ?? props.pageOffset,
      fallbackLimit: pageSize.value,
      fallbackOffset: Math.max(0, currentPage.value - 1) * pageSize.value,
    });
    const sql = await buildTableSelectSql({
      databaseType: resolvedDatabaseType.value,
      driverProfile: config?.driver_profile,
      serverVersion: config?.database_info?.productVersion,
      identifierQuote: props.connectionId ? connectionStore.connectionIdentifierQuote?.(props.connectionId) : undefined,
      catalog: props.tableMeta.catalog,
      database: props.tableMeta.database,
      schema: props.tableMeta.schema,
      tableName: props.tableMeta.tableName,
      tableType: props.tableMeta.tableType,
      includeDatabaseName,
      ...(projectedColumns ? { columns: projectedColumns, projectColumns: true } : {}),
      guardUnboundedScan: true,
      whereInput: conditions.whereInput,
      orderBy: conditions.orderBy,
      limit: footerPage.limit,
      offset: footerPage.offset,
    });
    if (generation === userFacingSqlGeneration) userFacingSql.value = sqlWithDisplayDatabaseName(sql);
  } catch {
    if (generation === userFacingSqlGeneration && !hasPreviewProjection) userFacingSql.value = sqlWithDisplayDatabaseName(executionSql);
  }
}

watch(
  () => [
    props.sql,
    props.pageSql,
    props.result,
    props.result.sqlPage,
    props.result.sourceStatement,
    props.context,
    props.tableMeta,
    props.pageLimit,
    props.pageOffset,
    props.executedPageLimit,
    props.executedPageOffset,
    settingsStore.editorSettings.generateSqlIncludeDatabaseName,
    visibleColumnIndexes.value,
    hiddenColumnCount.value,
  ],
  () => void syncUserFacingSql(),
  { immediate: true },
);

// --- Export composable ---
const {
  copyText,
  copyCell,
  copyRow,
  copyRowCount,
  canCopyRow,
  copyAll,
  copyAllWithPreference,
  copyWithExtractor,
  copyWithPreference,
  previewWithPreference,
  canCopyWithExtractor,
  exportWithExtractor,
  exportTransposedTabular,
  exportCsv,
  exportCurrentPageCsv,
  exportJson,
  exportCurrentPageJson,
  exportMarkdown,
  exportCurrentPageMarkdown,
  exportHtml,
  exportCurrentPageHtml,
  exportXlsx,
  openXlsx,
  openBrowser,
  exportXlsxWithSql,
  exportCurrentPageXlsx,
  exportCurrentPageXlsxWithSql,
  exportAllResultsXlsx,
  exportAllResultsXlsxWithSql,
  exportAllResultsMergedXlsx,
  exportAllResultsMergedXlsxWithSql,
  exportResultSheetsXlsx,
  exportSql,
  exportCurrentPageSql,
  exportTxt,
  exportCurrentPageTxt,
} = useDataGridExport({
  mysqlDataCharsetReadOnly: compatibilityReadOnly,
  columns: visibleColumns,
  displayItems: visibleDisplayItems,
  allColumns: computed(() => props.result.columns),
  allDisplayItems: displayItems,
  allSourceColumns: computed(() => props.sourceColumns),
  visibleColumnIndexes,
  extractorOptions: computed(() => settingsStore.editorSettings.dataGridExtractorOptions),
  smartSingleColumnFormat: computed(() => settingsStore.editorSettings.dataGridSmartSingleColumnFormat),
  smartMultiColumnFormat: computed(() => settingsStore.editorSettings.dataGridSmartMultiColumnFormat),
  sql: computed(() => props.sql),
  exportSql: computed(() => props.exportSql),
  pageSql: computed(() => props.pageSql),
  tableMeta: computed(() => {
    if (!props.tableMeta) return undefined;
    const database = props.tableMeta.database ?? props.executionDatabase ?? props.database;
    const schema = props.tableMeta.schema ?? props.schema;
    return {
      ...props.tableMeta,
      ...(database && !props.tableMeta.database ? { database } : {}),
      ...(schema && !props.tableMeta.schema ? { schema } : {}),
    };
  }),
  includeDatabaseName: computed(() => settingsStore.editorSettings.generateSqlIncludeDatabaseName),
  hasUniqueQueryInsertTarget: computed(() => props.hasUniqueQueryInsertTarget === true),
  copyInsertTargetLabel: computed(() => props.tableMeta?.tableName ?? props.customSaveHandler?.targetLabel),
  mongoUpdateTarget: computed(() => props.mongoUpdateTarget),
  databaseType: resolvedDatabaseType,
  identifierQuote: computed(() => connectionStore.connectionIdentifierQuote(props.connectionId)),
  compatibilityMode: gridCompatibilityMode,
  connectionId: computed(() => props.connectionId),
  database: computed(() => props.executionDatabase ?? props.database),
  context: computed(() => props.context),
  sourceColumns: visibleSourceColumns,
  columnComments: visibleColumnComments,
  allColumnComments,
  waitForColumnMetadata: () => queryStore.waitForQueryDisplayMetadata(props.result),
  displayValue: (value, index) => formatCell(value, index, undefined, false, exportDisplayColumnFormatters.value),
  captureColumnFormatterDisplay: () => {
    const formatters = exportColumnFormatters.value.map((formatter) => (formatter ? (JSON.parse(JSON.stringify(formatter)) as ColumnFormatterConfig) : undefined));
    const mongo = usesMongoDocumentGridValues.value;
    const mongoDateFormatter = mongoDateDisplayFormatter.value;
    const foreignKeys = new Map([...foreignKeyDisplayLabels.value].map(([index, state]) => [index, { ...state, labels: new Map(state.labels) }]));
    return (value, index) => {
      const formatter = formatters[index];
      if (mongo) {
        const text = mongoDocumentGridDisplayText(value, formatter ?? mongoDateFormatter);
        if (text !== undefined) return text;
      }
      if (formatter?.kind === "foreign-key-display") {
        const state = foreignKeys.get(index);
        return formatForeignKeyDisplayValue(value, state?.labels, state?.keyDataType);
      }
      return applyColumnFormatter(value, formatter);
    };
  },
  editValue: (value, index) => cellEditorTextForValue(value, index),
  hasColumnFormatter: (index: number) => Boolean(exportColumnFormatters.value[index]),
  hasBinaryColumnFormatter: (index: number) => isBinaryColumnFormat(resolvedColumnFormatters.value[index]?.kind),
  applyColumnFormattersOnExport: computed(() => settingsStore.editorSettings.applyColumnFormattersOnExport),
  cellClipboardText: (value) => (usesMongoDocumentGridValues.value ? mongoDocumentGridClipboardText(value) : undefined),
  externalCellValue: (value) => (usesMongoDocumentGridValues.value ? mongoDocumentGridExternalValue(value) : value),
  mongoDocuments: computed(() => props.result.mongo_copy_documents ?? props.result.mongo_documents),
  spatialColumns: computed(() => props.result.spatial_columns),
  spatialValues: computed(() => props.result.spatial_values),
  columnTypes: visibleColumnTypes,
  allColumnTypes,
  whereInput: computed(() => currentWhereInput()),
  orderBy: computed(() => effectiveOrderBy()),
  exportBatchSize: computed(() => settingsStore.editorSettings.exportBatchSize),
  hasCellSelection,
  hasColumnSelection,
  selectedCells,
  selectedCellMatrix,
  selectedRange,
  contextCell: exportContextCell,
  contextSelectionIsSynthetic,
  getRowItem: (rowId: number) => {
    const item = getRowItem(rowId);
    return item && projectVisibleRow(item);
  },
  selectedRowIds,
  hasRowSelection,
  resolveSourceValues: resolveLargeValueCells,
  captureSourceValues: largeValueRuntimeInstance.captureSourceValues,
  fullExportResult: props.fullExportResult,
  captureFullExportResult: () => props.captureFullExportResult?.(),
  captureQueryResultExportRequest: (queued) => props.captureQueryResultExportRequest?.(queued),
  queryResultExportRequest: props.queryResultExportRequest,
  hasCompleteLocalResult,
  partialLoadCopyInfo: computed(() =>
    hasCompleteLocalResult.value
      ? null
      : {
          loadedRows: props.result.rows.length,
          totalRows: typeof displayedTotalRowCount.value === "number" ? displayedTotalRowCount.value : null,
          hasMore: props.result.has_more === true || props.result.truncated === true,
        },
  ),
  completeLocalResult: computed(() => (hasCompleteLocalResult.value ? props.result : undefined)),
  snapshotResult: computed(() => props.result),
  allExportResults: computed(() => props.allExportResults),
  currentResultLabel: computed(() => props.result.sourceLabel),
  exportFileBaseName: computed(() => props.exportFileBaseName),
  exportProgressDialog,
  exportProgressState,
  exportCancelHandler,
  exportCanMinimize,
});

const copyExtractorLabels = computed<Record<DataGridCopyExtractorId, string>>(() => ({
  raw: t("grid.copyExtractorRaw"),
  tsv: "TSV",
  "tsv-with-headers": t("grid.copyExtractorWithHeaders", { format: "TSV" }),
  csv: "CSV",
  "csv-with-headers": t("grid.copyExtractorWithHeaders", { format: "CSV" }),
  "pipe-separated": t("grid.copyExtractorPipeSeparated"),
  dsv: "DSV",
  json: t("grid.copyExtractorJsonArray"),
  "json-lines": "JSON Lines",
  "one-row": t("grid.copyExtractorOneRow"),
  "sql-in-list": t("grid.copyExtractorSqlInList"),
  "sql-inserts": t("grid.copyExtractorSqlInserts"),
  "sql-deletes": t("grid.copyExtractorSqlDeletes"),
  "sql-deletes-inserts": t("grid.copyExtractorSqlDeletesInserts"),
  "sql-updates": t("grid.copyExtractorSqlUpdates"),
  "sql-select": t("grid.copyExtractorSqlSelect"),
  "where-clause": t("grid.copyExtractorWhereClause"),
  markdown: "Markdown",
  html: "HTML",
  xml: "XML",
  pretty: t("grid.copyExtractorPretty"),
  dbunit: "DbUnit",
  php: "PHP",
}));

function copyExtractorLabel(extractor: DataGridCopyExtractorId): string {
  return copyExtractorLabels.value[extractor];
}

function copyPreferenceLabel(preference: DataGridCopyPreference): string {
  if (preference === "smart") return t("grid.copyExtractorSmart");
  if (preference !== "sql-inserts") return copyExtractorLabel(preference);
  return sqlInsertModeLabel(settingsStore.editorSettings.dataGridExtractorOptions.sql.primaryKeyMode);
}

function sqlInsertModeLabel(mode: DataGridPrimaryKeyMode): string {
  if (mode === "exclude-all") return t("grid.copyExtractorSqlInsertsWithoutAllPrimaryKeys");
  if (mode === "exclude-generated") return t("grid.copyExtractorSqlInsertsWithoutPrimaryKeys");
  return t("grid.copyExtractorSqlInsertsWithPrimaryKeys");
}

const selectedCopyPreference = computed(() => settingsStore.editorSettings.dataGridCopyExtractor);
const defaultCopyPreferenceLabel = computed(() => copyPreferenceLabel(selectedCopyPreference.value));

function copyActiveResult(isSessionValid?: () => boolean): Promise<boolean> {
  const result = props.result;
  const connectionId = props.connectionId;
  return copyAllWithPreference(selectedCopyPreference.value, () => !gridSurfaceBusy.value && props.result === result && props.connectionId === connectionId && (isSessionValid?.() ?? true));
}
const extractorConfigOpen = ref(false);
const advancedCopyOpen = ref(false);
let advancedCopySession = 0;
const advancedCopyGeneration = ref(0);
let advancedCopyBinding: ReturnType<typeof advancedCopySnapshot> | undefined;

const advancedCopySelectionKey = computed(() =>
  JSON.stringify({
    rows: [...selectedRowIds.value].sort((a, b) => a - b),
    columns: [...selectedColumnIndexes.value].sort((a, b) => a - b),
    cells: [...selectedCellKeys.value].sort(),
    range: selectedRange.value,
    anchor: selectionAnchor.value,
    focus: selectionFocus.value,
  }),
);

watch(
  [() => props.result, advancedCopySelectionKey],
  () => {
    advancedCopyGeneration.value += 1;
  },
  { flush: "sync" },
);

function advancedCopySnapshot() {
  return {
    result: props.result,
    rows: props.result.rows,
    columns: props.result.columns,
    selection: advancedCopySelectionKey.value,
    generation: advancedCopyGeneration.value,
  };
}

function isAdvancedCopySessionValid(session: number, binding: ReturnType<typeof advancedCopySnapshot>): boolean {
  const current = advancedCopySnapshot();
  return advancedCopyOpen.value && session === advancedCopySession && current.result === binding.result && current.rows === binding.rows && current.columns === binding.columns && current.selection === binding.selection && current.generation === binding.generation;
}

function openAdvancedCopy() {
  advancedCopySession += 1;
  advancedCopyBinding = advancedCopySnapshot();
  advancedCopyOpen.value = true;
}

watch(advancedCopyOpen, (open) => {
  if (open) return;
  advancedCopySession += 1;
  advancedCopyBinding = undefined;
});
onUnmounted(() => {
  advancedCopySession += 1;
  advancedCopyOpen.value = false;
});

function canCopySelectionWithPreference(preference: DataGridCopyPreference): boolean {
  // Saved-format copy needs a rectangular selection, even for a single-cell SQL predicate.
  if (hasCellSelection.value && !selectedCellMatrix.value) return false;
  if (preference === "smart") return canCopyWithExtractor("raw") || canCopyWithExtractor("tsv");
  return canCopyWithExtractor(preference);
}

async function copyAdvancedFormat(preference: DataGridCopyPreference, extractorOptions: typeof settingsStore.editorSettings.dataGridExtractorOptions): Promise<boolean> {
  const session = advancedCopySession;
  const binding = advancedCopyBinding;
  const isValid = () => !!binding && isAdvancedCopySessionValid(session, binding);
  if (!isValid()) throw new Error(t("grid.copyExtractorSelectionChanged"));
  const copied = await copyWithPreference(preference, extractorOptions, isValid);
  if (!copied && !isValid()) throw new Error(t("grid.copyExtractorSelectionChanged"));
  return copied;
}

async function previewAdvancedCopy(preference: DataGridCopyPreference, extractorOptions: typeof settingsStore.editorSettings.dataGridExtractorOptions) {
  const session = advancedCopySession;
  const binding = advancedCopyBinding;
  const isValid = () => !!binding && isAdvancedCopySessionValid(session, binding);
  if (!isValid()) throw new Error(t("grid.copyExtractorSelectionChanged"));
  const preview = await previewWithPreference(preference, extractorOptions);
  if (!isValid()) throw new Error(t("grid.copyExtractorSelectionChanged"));
  return preview;
}

const copyPreferenceMenuItems = computed(() =>
  DATA_GRID_DEFAULT_COPY_PREFERENCES.map((preference) => {
    const extractor = preference === "smart" ? undefined : preference;
    return {
      value: preference,
      label: copyPreferenceLabel(preference),
      disabled: extractor ? extractorUnavailableForDatabase(extractor, props.databaseType) || ((extractor === "sql-updates" || extractor === "sql-deletes" || extractor === "sql-deletes-inserts") && !props.tableMeta?.primaryKeys.length) : false,
      separatorBefore: extractor ? DATA_GRID_COPY_EXTRACTOR_DESCRIPTORS[extractor].separatorBefore : false,
    };
  }),
);
const visibleCopyExtractorItems = computed(() =>
  DATA_GRID_COPY_EXTRACTOR_IDS.map((extractor) => ({
    value: extractor,
    label: copyExtractorLabel(extractor),
    disabled: extractorUnavailableForDatabase(extractor, props.databaseType) || ((extractor === "sql-updates" || extractor === "sql-deletes" || extractor === "sql-deletes-inserts") && !props.tableMeta?.primaryKeys.length),
  })),
);
function openExtractorConfiguration() {
  extractorConfigOpen.value = true;
}

function setDefaultCopyPreference(value: string) {
  const item = copyPreferenceMenuItems.value.find((candidate) => candidate.value === value);
  if (!item || item.disabled) return;
  settingsStore.updateEditorSettings({
    dataGridCopyExtractor: item.value as DataGridCopyPreference,
  });
}

function sqlInsertExtractorOptions(primaryKeyMode: DataGridPrimaryKeyMode) {
  const options = settingsStore.editorSettings.dataGridExtractorOptions;
  return {
    ...options,
    sql: { ...options.sql, primaryKeyMode },
  };
}

function saveExtractorConfiguration(value: {
  preference: DataGridCopyPreference;
  singleColumnFormat: DataGridSmartSingleColumnFormat;
  multiColumnFormat: DataGridSmartMultiColumnFormat;
  options: typeof settingsStore.editorSettings.dataGridExtractorOptions;
  visibleCopyExtractors: typeof settingsStore.editorSettings.dataGridVisibleCopyExtractors;
}) {
  settingsStore.updateEditorSettings({
    dataGridCopyExtractor: value.preference,
    dataGridSmartSingleColumnFormat: value.singleColumnFormat,
    dataGridSmartMultiColumnFormat: value.multiColumnFormat,
    dataGridExtractorOptions: value.options,
    dataGridVisibleCopyExtractors: value.visibleCopyExtractors,
  });
  // The dialog closes on save; without this the write is invisible and users
  // report the save button as doing nothing (#9872).
  toast(t("grid.copyExtractorSaved"));
}

const pageSizeMenuItems = computed(() =>
  pageSizeOptions.value.map((size) => {
    const cap = resultsQueryResultMaxRows.value;
    return {
      value: String(size),
      label: `${size} ${t("grid.rowsPerPageShort")}`,
      ...(cap !== undefined && size > cap ? { title: t("grid.pageSizeCappedByMaxRowsHint", { effective: cap, requested: size, maxRows: cap }) } : {}),
    };
  }),
);

const unrestrictedExportMenuItems = computed(() => {
  const hasFullResultExport = !!props.fullExportResult;
  const canIncludeSql = props.context === "results" && !!(props.exportSql || props.sql)?.trim();
  const canTransferToDatabase = props.context === "results" && !!props.transferQueryResult;
  const allResultItems =
    (props.allExportResults?.length ?? 0) > 1
      ? [
          {
            value: "all-results-xlsx",
            label: t("grid.exportAllResultsXlsx"),
            separatorBefore: true,
          },
          ...(canIncludeSql
            ? [
                {
                  value: "all-results-xlsx-with-sql",
                  label: t("grid.exportAllResultsXlsxWithSql"),
                },
              ]
            : []),
          {
            value: "all-results-xlsx-single-sheet",
            label: t("grid.exportAllResultsXlsxSingleSheet"),
            separatorBefore: true,
          },
          ...(canIncludeSql
            ? [
                {
                  value: "all-results-xlsx-single-sheet-with-sql",
                  label: t("grid.exportAllResultsXlsxSingleSheetWithSql"),
                },
              ]
            : []),
        ]
      : [];
  const selectedRowsItems = hasSelectedRows.value
    ? [
        {
          value: "selected-csv",
          label: t("grid.exportSelectedRowsCsv"),
          separatorBefore: true,
        },
        { value: "selected-xlsx", label: t("grid.exportSelectedRowsXlsx") },
        ...(canIncludeSql
          ? [
              {
                value: "selected-xlsx-with-sql",
                label: t("grid.exportSelectedRowsXlsxWithSql"),
              },
            ]
          : []),
        { value: "selected-json", label: t("grid.exportSelectedRowsJson") },
        {
          value: "selected-markdown",
          label: t("grid.exportSelectedRowsMarkdown"),
        },
        {
          value: "selected-html",
          label: t("grid.exportSelectedRowsHtml"),
        },
        { value: "selected-sql", label: t("grid.exportSelectedRowsSql") },
        { value: "selected-txt", label: t("grid.exportSelectedRowsTxt") },
      ]
    : [];
  const selectedColumnsItems = hasSelectedColumns.value
    ? [
        {
          value: "selected-columns-csv",
          label: t("grid.exportSelectedColumnsCsv"),
        },
        { value: "selected-columns-xlsx", label: t("grid.exportSelectedColumnsXlsx") },
        ...(canIncludeSql
          ? [
              {
                value: "selected-columns-xlsx-with-sql",
                label: t("grid.exportSelectedColumnsXlsxWithSql"),
              },
            ]
          : []),
        { value: "selected-columns-json", label: t("grid.exportSelectedColumnsJson") },
        {
          value: "selected-columns-markdown",
          label: t("grid.exportSelectedColumnsMarkdown"),
        },
        {
          value: "selected-columns-html",
          label: t("grid.exportSelectedColumnsHtml"),
        },
        { value: "selected-columns-sql", label: t("grid.exportSelectedColumnsSql") },
        ...(showSelectedColumnsUpdateExport.value ? [{ value: "selected-columns-sql-updates", label: t("grid.exportSelectedColumnsSqlUpdates"), disabled: !canCopyWithExtractor("sql-updates") }] : []),
        { value: "selected-columns-txt", label: t("grid.exportSelectedColumnsTxt") },
      ]
    : [];
  const selectedCellsItems = hasSelectedCells.value
    ? [
        {
          value: "selected-cells-csv",
          label: t("grid.exportSelectedCellsCsv"),
          separatorBefore: true,
        },
        { value: "selected-cells-xlsx", label: t("grid.exportSelectedCellsXlsx") },
        ...(canIncludeSql
          ? [
              {
                value: "selected-cells-xlsx-with-sql",
                label: t("grid.exportSelectedCellsXlsxWithSql"),
              },
            ]
          : []),
        { value: "selected-cells-json", label: t("grid.exportSelectedCellsJson") },
        {
          value: "selected-cells-markdown",
          label: t("grid.exportSelectedCellsMarkdown"),
        },
        {
          value: "selected-cells-html",
          label: t("grid.exportSelectedCellsHtml"),
        },
        { value: "selected-cells-sql", label: t("grid.exportSelectedCellsSql") },
        { value: "selected-cells-txt", label: t("grid.exportSelectedCellsTxt") },
      ]
    : [];

  if (!hasFullResultExport) {
    return [
      ...selectedColumnsItems,
      ...(canTransferToDatabase ? [{ value: "database", label: t("grid.exportDatabase"), separatorBefore: selectedColumnsItems.length > 0 }] : []),
      { value: "csv", label: t("grid.exportCsv"), separatorBefore: selectedColumnsItems.length > 0 && !canTransferToDatabase },
      { value: "xlsx", label: t("grid.exportXlsx") },
      ...(canIncludeSql ? [{ value: "xlsx-with-sql", label: t("grid.exportXlsxWithSql") }] : []),
      { value: "json", label: t("grid.exportJson") },
      { value: "markdown", label: t("grid.exportMarkdown") },
      { value: "html", label: t("grid.exportHtml") },
      { value: "sql", label: t("grid.exportSql") },
      { value: "txt", label: t("grid.exportTxt") },
      ...allResultItems,
      ...selectedRowsItems,
      ...selectedCellsItems,
    ];
  }

  return [
    ...selectedColumnsItems,
    ...(canTransferToDatabase ? [{ value: "database", label: t("grid.exportDatabase"), separatorBefore: selectedColumnsItems.length > 0 }] : []),
    { value: "page-csv", label: t("grid.exportCurrentPageCsv"), separatorBefore: selectedColumnsItems.length > 0 && !canTransferToDatabase },
    { value: "page-xlsx", label: t("grid.exportCurrentPageXlsx") },
    ...(canIncludeSql
      ? [
          {
            value: "page-xlsx-with-sql",
            label: t("grid.exportCurrentPageXlsxWithSql"),
          },
        ]
      : []),
    { value: "page-json", label: t("grid.exportCurrentPageJson") },
    { value: "page-markdown", label: t("grid.exportCurrentPageMarkdown") },
    { value: "page-html", label: t("grid.exportCurrentPageHtml") },
    { value: "page-sql", label: t("grid.exportCurrentPageSql") },
    { value: "page-txt", label: t("grid.exportCurrentPageTxt") },
    {
      value: "csv",
      label: t("grid.exportCurrentResultCsv"),
      separatorBefore: true,
    },
    { value: "xlsx", label: t("grid.exportCurrentResultXlsx") },
    ...(canIncludeSql
      ? [
          {
            value: "xlsx-with-sql",
            label: t("grid.exportCurrentResultXlsxWithSql"),
          },
        ]
      : []),
    { value: "json", label: t("grid.exportCurrentResultJson") },
    { value: "markdown", label: t("grid.exportCurrentResultMarkdown") },
    { value: "html", label: t("grid.exportCurrentResultHtml") },
    { value: "sql", label: t("grid.exportCurrentResultSql") },
    { value: "txt", label: t("grid.exportCurrentResultTxt") },
    ...allResultItems,
    ...selectedRowsItems,
    ...selectedCellsItems,
  ];
});

const exportMenuItems = computed(() => unrestrictedExportMenuItems.value.filter((item) => !compatibilityReadOnly.value || /(?:^|-)(?:csv|json|xlsx)(?:-with-sql)?$/.test(item.value)));

function selectPageSizeMenuItem(value: string) {
  changePageSize(Number(value));
}

const exportWarning = computed(() => {
  if (!settingsStore.editorSettings.warnIncompleteExport) return "";
  const count = displayRowCount.value;
  const total = displayedTotalRowCount.value;
  const partial = props.result.truncated === true || props.result.has_more === true || props.result.page_has_more === true || (props.pageOffset ?? 0) > 0 || props.result.rows.length > count || (typeof total === "number" && total > count);
  return partial ? t("grid.incompleteExportWarning", { count }) : "";
});
const exportAllResultsHint = computed(() => (props.context === "results" && !hasCompleteLocalResult.value && (Boolean(props.queryResultExportRequest) || Boolean(props.fullExportResult)) ? t("grid.exportAllResultsRequeryHint") : ""));
const loadAllToolbarState = computed(() => ({
  visible: props.paginationEnabled && props.loadAllRowsEnabled,
  disabled: paginationBlocked.value || gridPaginationBusy.value || infiniteScrollLoading.value || props.result.rows.length === 0 || loadAllWouldDiscardEdits.value,
}));

function selectExportMenuItem(value: string) {
  if (compatibilityReadOnly.value && !exportMenuItems.value.some((item) => item.value === value)) return;
  const actions: Record<string, () => void> = {
    database: () => props.transferQueryResult?.(),
    "page-csv": exportCurrentPageCsv,
    "page-xlsx": exportCurrentPageXlsx,
    "page-xlsx-with-sql": exportCurrentPageXlsxWithSql,
    "page-json": exportCurrentPageJson,
    "page-markdown": () => exportDisplayedMarkdown(true),
    "page-html": exportCurrentPageHtml,
    "page-sql": exportCurrentPageSql,
    "page-txt": exportCurrentPageTxt,
    csv: exportCsv,
    xlsx: exportXlsx,
    "xlsx-with-sql": exportXlsxWithSql,
    "all-results-xlsx": exportAllResultsXlsx,
    "all-results-xlsx-with-sql": exportAllResultsXlsxWithSql,
    "all-results-xlsx-single-sheet": exportAllResultsMergedXlsx,
    "all-results-xlsx-single-sheet-with-sql": exportAllResultsMergedXlsxWithSql,
    json: exportJson,
    markdown: () => (props.fullExportResult ? exportMarkdown() : exportDisplayedMarkdown()),
    html: exportHtml,
    sql: exportSql,
    txt: exportTxt,
    "selected-csv": exportSelectedRowsCsv,
    "selected-xlsx": exportSelectedRowsXlsx,
    "selected-xlsx-with-sql": exportSelectedRowsXlsxWithSql,
    "selected-json": exportSelectedRowsJson,
    "selected-markdown": exportSelectedRowsMarkdown,
    "selected-html": exportSelectedRowsHtml,
    "selected-sql": exportSelectedRowsSql,
    "selected-txt": exportSelectedRowsTxt,
    "selected-columns-csv": exportSelectedColumnsCsv,
    "selected-columns-xlsx": exportSelectedColumnsXlsx,
    "selected-columns-xlsx-with-sql": exportSelectedColumnsXlsxWithSql,
    "selected-columns-json": exportSelectedColumnsJson,
    "selected-columns-markdown": exportSelectedColumnsMarkdown,
    "selected-columns-html": exportSelectedColumnsHtml,
    "selected-columns-sql": exportSelectedColumnsSql,
    "selected-columns-sql-updates": exportSelectedColumnsUpdateSql,
    "selected-columns-txt": exportSelectedColumnsTxt,
    "selected-cells-csv": exportSelectedCellsCsv,
    "selected-cells-xlsx": exportSelectedCellsXlsx,
    "selected-cells-xlsx-with-sql": exportSelectedCellsXlsxWithSql,
    "selected-cells-json": exportSelectedCellsJson,
    "selected-cells-markdown": exportSelectedCellsMarkdown,
    "selected-cells-html": exportSelectedCellsHtml,
    "selected-cells-sql": exportSelectedCellsSql,
    "selected-cells-txt": exportSelectedCellsTxt,
  };
  actions[value]?.();
}

// --- Cell selection and detail ---
function hydrateCellDetailTarget(target: { rowIndex: number; col: number }) {
  const item = displayItemAt(target.rowIndex);
  if (item && isLargeValuePreview(item, target.col)) void hydrateLargeValueCell(item.id, target.col);
}

function showCellDetails(rowIndex: number, colIndex: number, preferredTab: "valueEditor" | "details" = "valueEditor") {
  closeMongoJsonPreview();
  resetDetailEdit();
  detailCell.value = { rowIndex, col: colIndex };
  const detail = activeCellDetail.value;
  activeCellDetailTab.value = detail?.isEditable && !detail.isSourceTruncated ? preferredTab : defaultCellDetailTab();
  showCellDetail.value = true;
  hydrateCellDetailTarget(detailCell.value);
  // Move focus off the trigger so Escape can close the newly opened panel.
  gridRef.value?.focus({ preventScroll: true });
}

function showCellDetailsForVisibleCell(rowIndex: number, visibleColIdx: number, actualColIdx: number) {
  clearRowSelection();
  invalidateContextMenuTarget();
  selectSingleCell(rowIndex, visibleColIdx);
  if (cellDetailDialogDefault.value) {
    showCellDetail.value = false;
    openCellDetailDialog(rowIndex, actualColIdx);
  } else {
    showCellDetails(rowIndex, actualColIdx);
  }
}

function openCellDetailDialog(rowIndex: number, columnIndex: number) {
  cellDetailDialogTarget.value = { rowIndex, col: columnIndex };
  cellDetailDialogOpen.value = true;
  hydrateCellDetailTarget(cellDetailDialogTarget.value);
}

function openColumnDetailDialog(columnIndex: number) {
  if (!props.result.columns[columnIndex]) return;
  columnDetailDialogColumnIndex.value = columnIndex;
  columnDetailDialogOpen.value = true;
}

function openPreferredCellDetails(rowIndex: number, columnIndex: number) {
  if (cellDetailDialogDefault.value) {
    openCellDetailDialog(rowIndex, columnIndex);
  } else {
    showCellDetails(rowIndex, columnIndex);
  }
}

function openContextCellDetailDialog() {
  const cell = contextCell.value;
  if (cell && cell.col >= 0) openPreferredCellDetails(cell.rowIndex, cell.col);
}

function openContextColumnDetailDialog() {
  const cell = contextCell.value;
  if (cell && cell.col >= 0) {
    openColumnDetailDialog(cell.col);
    return;
  }
  if (contextHeaderColumnIndex.value === null) return;
  openColumnDetailDialog(contextHeaderColumnIndex.value);
}

function openActiveCellDetailDialog() {
  const detail = activeCellDetail.value;
  if (!detail) return;
  openCellDetailDialog(detail.rowNumber - 1, detail.colIndex);
}

function openActiveColumnDetailDialog() {
  const detail = activeCellDetail.value;
  if (!detail) return;
  openColumnDetailDialog(detail.colIndex);
}

function openRowDetailDialog(rowId: number) {
  rowDetailDialogRowId.value = rowId;
  rowDetailDialogOpen.value = true;
}

function navigateRowDetail(delta: DataGridDetailNavigationDelta) {
  if (!rowDetailDialogOpen.value || rowDetailDialogRowId.value === null) return;
  const nextRowIndex = adjacentDataGridDetailIndex(displayRowIndexById(rowDetailDialogRowId.value), delta, displayRowCount.value);
  if (nextRowIndex === null) return;
  const nextItem = displayItemAt(nextRowIndex);
  if (!nextItem) return;
  rowDetailDialogRowId.value = nextItem.id;
}

function navigateColumnDetail(delta: DataGridDetailNavigationDelta) {
  if (!columnDetailDialogOpen.value || columnDetailDialogColumnIndex.value === null) return;
  const currentColumnPosition = visibleColumnIndexes.value.indexOf(columnDetailDialogColumnIndex.value);
  const nextColumnPosition = adjacentDataGridDetailIndex(currentColumnPosition, delta, visibleColumnIndexes.value.length);
  if (nextColumnPosition === null) return;
  const nextColumnIndex = visibleColumnIndexes.value[nextColumnPosition];
  if (nextColumnIndex === undefined) return;
  columnDetailDialogColumnIndex.value = nextColumnIndex;
}

function openContextRowDetailDialog() {
  const cell = contextCell.value;
  if (!cell) return;
  openRowDetailDialog(cell.rowId);
}

function openActiveRowDetailDialog() {
  const detail = activeCellDetail.value;
  if (!detail) return;
  openRowDetailDialog(detail.rowId);
}

function closeDetailDialogs() {
  cellDetailDialogOpen.value = false;
  cellDetailDialogTarget.value = null;
  rowDetailDialogOpen.value = false;
  rowDetailDialogRowId.value = null;
  columnDetailDialogOpen.value = false;
  columnDetailDialogColumnIndex.value = null;
}

function transposeCellIsSelected(rowIndex: number, actualColIdx: number) {
  const visibleColIdx = visibleColumnIndexes.value.indexOf(actualColIdx);
  return visibleColIdx >= 0 && cellIsSelected(rowIndex, visibleColIdx);
}

// Transposed cells render at a compact row height (30px by default), while the
// expanded editor (long text) grows well beyond that. Like the normal grid cell,
// the transposed cell must stop clipping its content while the editor / readonly
// text selection is active, otherwise the editor gets cropped below the row.
function transposeCellEditorActive(recordIndex: number, valueIndex: number): boolean {
  const rowId = displayRowModel.value.idAt(recordIndex);
  if (rowId === undefined) return false;
  return (editingCell.value?.rowId === rowId && editingCell.value.col === valueIndex) || readonlyTextCellMatches(rowId, valueIndex);
}

function onTransposeCellMouseenter(rowIndex: number, actualColIdx: number) {
  quickDownloadMenuCell.value = retainBinaryCellDownloadMenuForHover(quickDownloadMenuCell.value, { rowIndex, col: actualColIdx });
  if (isScrolling.value) return;
  hoveredDetailCell.value = { rowIndex, col: actualColIdx };
}

function selectTransposeCell(rowIndex: number, actualColIdx: number, event: MouseEvent) {
  const visibleColIdx = visibleColumnIndexes.value.indexOf(actualColIdx);
  if (visibleColIdx < 0) return;
  clearRowSelection();
  invalidateContextMenuTarget();
  applyCellNavigation({ rowIndex, colIndex: visibleColIdx }, event.shiftKey || event.metaKey || event.ctrlKey);
  transposeRowIndex.value = rowIndex;
  gridRef.value?.focus({ preventScroll: true });
}

function showTransposeCellDetails(rowIndex: number, actualColIdx: number) {
  const visibleColIdx = visibleColumnIndexes.value.indexOf(actualColIdx);
  if (visibleColIdx < 0) return;
  clearRowSelection();
  invalidateContextMenuTarget();
  selectSingleCell(rowIndex, visibleColIdx);
  transposeRowIndex.value = rowIndex;
  if (cellDetailDialogDefault.value) {
    showCellDetail.value = false;
    openCellDetailDialog(rowIndex, actualColIdx);
  } else {
    showCellDetails(rowIndex, actualColIdx);
  }
  gridRef.value?.focus({ preventScroll: true });
}

async function onTransposeCellDblClick(rowIndex: number, actualColIdx: number, displayText: string, event: MouseEvent) {
  const target = event.currentTarget;
  const item = displayItemAt(rowIndex);
  if (!item) return;
  if (!canEditCellItem(item, actualColIdx)) {
    await startReadonlyCellTextSelection(item.id, actualColIdx, displayText, cellEditContentNeedsExpandedEditor({ displayText, editText: cellEditorTextForValue(item.data[actualColIdx], actualColIdx), target }));
    return;
  }
  await startDomCellEdit(item.id, actualColIdx, displayText, event);
}

function onTransposeCellContext(rowIndex: number, actualColIdx: number, event: MouseEvent) {
  const item = displayItemAt(rowIndex);
  if (item && isRowSelected(item.id)) {
    // Keep the selected records for export, but target this cell for actions such as filtering.
    invalidateContextMenuTarget();
    transposeRowIndex.value = rowIndex;
    gridRef.value?.focus({ preventScroll: true });
  } else {
    selectTransposeCell(rowIndex, actualColIdx, event);
  }
  contextCell.value = item ? { rowId: item.id, rowIndex, col: actualColIdx } : null;
}

watch([selectedRange, cellDetailPanelActive, isEditingDetail, isSelectingCells], () => {
  if (isSelectingCells.value) return;
  const selectedCell = currentSelectedCellPosition();
  const target = linkedCellDetailTarget({
    isOpen: cellDetailPanelActive.value,
    isEditing: isEditingDetail.value && activeCellDetailTab.value !== "valueEditor",
    selectedCell: selectedCell
      ? {
          rowIndex: selectedCell.rowIndex,
          visibleColIndex: selectedCell.colIndex,
        }
      : null,
    actualColumnIndex,
  });
  if (!target) return;
  detailCell.value = target;
  hydrateCellDetailTarget(target);
});

function openImagePreview(src: string, title: string) {
  imagePreviewSrc.value = src;
  imagePreviewTitle.value = title;
  imagePreviewOpen.value = true;
}

function onDrawerContextMenu(event: MouseEvent) {
  event.stopPropagation();
  const target = event.target as HTMLElement | null;
  if (target?.closest("input, textarea, [contenteditable='true'], [role='textbox']")) return;
  event.preventDefault();
}

function clipboardShortcut(event: KeyboardEvent, key: string): boolean {
  return isPlainClipboardShortcut(event, key);
}

// The copy/extract "NULL text" a copy writes for a NULL cell, so a paste can
// turn the very same text back into NULL instead of the literal string
// (issue #12727). Empty means "no configured sentinel": empty clipboard fields
// then stay empty strings, which is what the DBX grid copies for both.
const clipboardNullText = computed(() => settingsStore.editorSettings.dataGridExtractorOptions.dsv.nullText);

async function pasteClipboardIntoSelection() {
  if (!effectiveEditable.value) return;
  const operation = dataGridResultLifecycle.beginOperation();
  const lifecycle = gridClipboardLifecycle;
  const text = await readTextFromClipboard();
  if (!gridClipboardActive || lifecycle !== gridClipboardLifecycle || !dataGridResultLifecycle.isCurrent(operation)) return;
  await pasteTextIntoGrid(text);
}

async function pasteClipboardTextIntoCell(rowId: number, columnIndex: number) {
  const operation = dataGridResultLifecycle.beginOperation();
  const lifecycle = gridClipboardLifecycle;
  const version = pendingChangesVersion.value;
  const isCurrent = () => gridClipboardActive && lifecycle === gridClipboardLifecycle && dataGridResultLifecycle.isCurrent(operation) && pendingChangesVersion.value === version;
  try {
    const text = await readTextFromClipboard();
    if (!isCurrent() || isSaving.value || rowPreparationController || !canEditCellItem(getRowItem(rowId), columnIndex)) return;
    if (!text || !clipboardWithinGridCapacity(text)) return;
    applyCellValue(rowId, columnIndex, text, { preserveEmptyString: true });
    toast(t("grid.pasted"));
  } catch (error) {
    if (isCurrent()) toast(t("grid.pasteCellTextFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  }
}

interface PasteAsNewRowsContext {
  operation: ReturnType<typeof dataGridResultLifecycle.beginOperation>;
  lifecycle: number;
  columnIndexes: number[];
  fromSelectedColumn: boolean;
}

function beginPasteAsNewRowsContext(startPosition?: number): PasteAsNewRowsContext {
  return {
    operation: dataGridResultLifecycle.beginOperation(),
    lifecycle: gridClipboardLifecycle,
    // Capture the column mapping with the result, before the asynchronous read.
    columnIndexes: visibleColumnIndexes.value.slice(startPosition),
    fromSelectedColumn: startPosition !== undefined,
  };
}

// Set while the grid waits for a real paste event because the runtime cannot
// read the clipboard on demand (plain-HTTP web builds have no
// `navigator.clipboard`, issue #15158).
const pendingPasteAsNewRows = ref<PasteAsNewRowsContext | null>(null);

// A new result invalidates the captured generation anyway, but clear the armed
// state so the next paste is not hijacked after the user switches data.
watch(
  () => props.result,
  () => {
    pendingPasteAsNewRows.value = null;
  },
);

async function pasteClipboardAsNewRows(startPosition?: number) {
  if (!canInsertRows.value || isSaving.value || isConditionalUpdateActive.value) return;
  const context = beginPasteAsNewRowsContext(startPosition);
  if (!canReadClipboardText()) {
    pendingPasteAsNewRows.value = context;
    toast(t("grid.pasteAsNewRowsAwaitingPaste"), 8000);
    gridRef.value?.focus();
    return;
  }
  let text: string;
  try {
    text = await readTextFromClipboard();
  } catch (error) {
    if (gridClipboardActive && context.lifecycle === gridClipboardLifecycle && dataGridResultLifecycle.isCurrent(context.operation)) reportGridPasteError(error);
    return;
  }
  await pasteTextAsNewRows(text, context);
}

async function pasteTextAsNewRows(text: string, context: PasteAsNewRowsContext) {
  if (!canInsertRows.value || isSaving.value || isConditionalUpdateActive.value) return;
  const { operation, lifecycle, columnIndexes } = context;
  try {
    if (!gridClipboardActive || lifecycle !== gridClipboardLifecycle || !dataGridResultLifecycle.isCurrent(operation) || !canInsertRows.value || isSaving.value || isConditionalUpdateActive.value) return;
    if (!clipboardWithinGridCapacity(text)) return;
    const firstNewRowId = -(newRows.value.length + 1);
    const limits = { maxRows: availableInsertRows.value };
    const result = await prepareGridRows(async (options) => {
      const insertPaste = await parseInsertStatementPasteInBatches(text, options, limits);
      if (options.signal?.aborted || options.isCurrent?.() === false) return undefined;
      const rows = insertPaste?.rows ?? (await parseDataGridClipboardInBatches(text, options, limits, clipboardNullText.value));
      if (!rows) return undefined;
      if (context.fromSelectedColumn) {
        if (insertPaste?.columnNames?.length) {
          toast(t("grid.pasteNamedInsertHint", { action: t("grid.pasteAsNewRows") }), 5000);
          return undefined;
        }
        const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
        if (width > columnIndexes.length) {
          toast(t("grid.pasteColumnOverflow"), 5000);
          return undefined;
        }
        const clearsOnInsert = clonedColumnClearPredicate();
        if (columnIndexes.slice(0, width).some((index) => !canEditColumn(index) || clearsOnInsert(index))) {
          toast(t("grid.batchAppendPasteReadonlyColumn"), 5000);
          return undefined;
        }
      }
      return appendPastedRowsAsNewRowsInBatches(rows, columnIndexes, insertPaste?.columnNames, options);
    });
    if (!result || (!result.ok && result.reason === "cancelled")) return;
    if (!result.ok) {
      toast(batchAppendPasteError(result.reason), 5000);
      return;
    }
    toast(t("grid.pasted"));
    nextTick(() => {
      const displayIndex = displayRowIndexById(firstNewRowId);
      if (displayIndex >= 0) scrollGridRowIntoView(displayIndex);
    });
    focusInsertedTransposeRecord(firstNewRowId);
  } catch (error) {
    if (gridClipboardActive && lifecycle === gridClipboardLifecycle && dataGridResultLifecycle.isCurrent(operation)) reportGridPasteError(error);
  }
}

function batchAppendPasteTargetRowId(): number | null {
  const rowId = batchAppendPasteRowId.value;
  if (rowId === null) return null;
  const item = getRowItem(rowId);
  if ((!item?.isNew && !item?.isDraft) || item.isDeleted || selectedRowIds.value.size !== 1 || !selectedRowIds.value.has(rowId)) {
    batchAppendPasteRowId.value = null;
    return null;
  }
  return rowId;
}

function canAppendPastedRows(): boolean {
  return !!effectiveEditable.value && batchAppendPasteTargetRowId() !== null;
}

function batchAppendPasteError(reason: string): string {
  const messages: Record<string, string> = {
    "not-editable": "grid.batchAppendPasteNotEditable",
    "invalid-target": "grid.batchAppendPasteInvalidTarget",
    "target-not-empty": "grid.batchAppendPasteTargetNotEmpty",
    "empty-paste": "grid.batchAppendPasteEmpty",
    "readonly-column": "grid.batchAppendPasteReadonlyColumn",
    "no-matching-columns": "grid.batchAppendPasteNoMatchingColumns",
    "capacity-exceeded": "grid.insertRowsCapacityExceeded",
  };
  return t(messages[reason] ?? "grid.batchAppendPasteInvalidTarget", { max: availableInsertRows.value });
}

function clipboardWithinGridCapacity(text: string): boolean {
  if (text.length > 16 * 1024 * 1024) {
    toast(t("grid.insertRowsClipboardTooLarge"), 5000);
    return false;
  }
  return true;
}

function reportGridPasteError(error: unknown) {
  toast(error instanceof DataGridClipboardCapacityError ? t("grid.insertRowsClipboardTooLarge") : t("grid.copyFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
}

function blankSelectionBatchAppendPasteTarget(pastedRowCount: number): { rowId: number; columnIndexes: number[] } | null {
  if (pastedRowCount <= 1) return null;
  const range = selectedRange.value;
  if (!range) return null;
  const selectedItems = Array.from({ length: range.endRow - range.startRow + 1 }, (_, offset) => displayItemAt(range.startRow + offset));
  if (selectedItems.some((item) => (!item?.isNew && !item?.isDraft) || item.isDeleted || item.data.some((value) => value !== null && (typeof value !== "string" || value.trim() !== "")))) return null;
  const item = selectedItems[0];
  const columnIndex = visibleColumnIndexes.value[range.startCol];
  if (!item || columnIndex === undefined || !canEditCellItem(item, columnIndex)) return null;
  return { rowId: item.id, columnIndexes: visibleColumnIndexes.value.slice(range.startCol) };
}

function appendParsedRowsToBlankTarget(targetRowId: number, rows: readonly (readonly (string | null)[])[], columnIndexes: readonly number[], columnNames?: readonly string[] | null, preparation?: DataGridRowPreparationOptions): boolean | Promise<boolean> {
  if (preparation) return appendPastedRowsToNewRowInBatches(targetRowId, rows, columnIndexes, columnNames, preparation).then(finishParsedRowsAppend);
  if (rows.length > dataGridPreparationBatchSize(props.result.columns.length) || newRows.value.length > dataGridPreparationBatchSize(props.result.columns.length)) {
    return prepareGridRows((options) => appendPastedRowsToNewRowInBatches(targetRowId, rows, columnIndexes, columnNames, options)).then((result) => (result ? finishParsedRowsAppend(result) : false));
  }
  return finishParsedRowsAppend(appendPastedRowsToNewRow(targetRowId, rows, columnIndexes, columnNames));
}

function finishParsedRowsAppend(result: ReturnType<typeof appendPastedRowsToNewRow>): boolean {
  if (!result.ok) {
    if (result.reason === "cancelled") return false;
    if (result.reason === "invalid-target" || result.reason === "target-not-empty") {
      batchAppendPasteRowId.value = null;
    }
    toast(batchAppendPasteError(result.reason), 5000);
    return false;
  }
  batchAppendPasteRowId.value = null;
  toast(t("grid.pasted"));
  return true;
}

function pasteTextIntoGrid(text: string): boolean | Promise<boolean> {
  if (rowPreparationController || !gridClipboardActive || !clipboardWithinGridCapacity(text)) return false;
  const insertionTarget = batchAppendPasteTargetRowId() !== null || blankSelectionBatchAppendPasteTarget(2) !== null;
  const limits = insertionTarget ? { maxRows: dataGridPendingRowLimit(props.result.columns.length) } : {};
  if (text.length > DATA_GRID_CLIPBOARD_BATCH_CHARS) {
    return prepareGridRows(async (options) => {
      const insertPaste = await parseInsertStatementPasteInBatches(text, options, limits);
      if (options.signal?.aborted || options.isCurrent?.() === false) return false;
      const rows = insertPaste?.rows ?? (await parseDataGridClipboardInBatches(text, options, limits, clipboardNullText.value));
      if (!rows || options.signal?.aborted || options.isCurrent?.() === false) return false;
      return applyParsedGridPaste(rows, insertPaste?.columnNames, options);
    })
      .then((result) => result ?? false)
      .catch((error) => {
        reportGridPasteError(error);
        return false;
      });
  }
  try {
    const insertPaste = parseInsertStatementPaste(text, limits);
    return applyParsedGridPaste(insertPaste?.rows ?? parseDataGridClipboard(text, limits, clipboardNullText.value), insertPaste?.columnNames);
  } catch (error) {
    reportGridPasteError(error);
    return false;
  }
}

function applyParsedGridPaste(rows: readonly (readonly (string | null)[])[], columnNames?: readonly string[] | null, preparation?: DataGridRowPreparationOptions): boolean | Promise<boolean> {
  // SQL INSERT statements are only meaningful as new rows, so they are honored
  // on the blank-new-row targets below; any other target pastes the parsed
  // values through the regular cell path instead of treating the whole
  // statement as literal text.
  const targetRowId = batchAppendPasteTargetRowId();
  if (targetRowId !== null) {
    return appendParsedRowsToBlankTarget(targetRowId, rows, visibleColumnIndexes.value, columnNames, preparation);
  }
  const cellTarget = blankSelectionBatchAppendPasteTarget(rows.length);
  if (cellTarget) return appendParsedRowsToBlankTarget(cellTarget.rowId, rows, cellTarget.columnIndexes, columnNames, preparation);
  return pasteRowsIntoSelection(rows, columnNames, preparation);
}

function pasteRowsIntoSelection(rows: readonly (readonly (string | null)[])[], columnNames?: readonly string[] | null, preparation?: DataGridRowPreparationOptions): boolean | Promise<boolean> {
  const allowDraftSelectionValue = selectedRangeTargetsOnlyDraftRow();

  if (rows.length === 1 && rows[0]?.length === 1 && fillSelectionWithValue(rows[0][0], { preserveEmptyString: true })) {
    toast(t("grid.pasted"));
    return true;
  }

  const start = pasteStartCell();
  if (!start) return false;
  const recordIndexes = isTransposeMode.value ? transposeScopeRecordIndexes.value : null;
  const startPosition = recordIndexes ? recordIndexes.indexOf(start.rowIndex) : start.rowIndex;
  if (startPosition < 0) return false;

  // Split the clipboard into the part that overwrites existing cells and the
  // part that overflows past the end of the result. Previously the overflow
  // was silently dropped by planDataGridPaste (issue #15263).
  const rowSlots = Math.max(0, (recordIndexes?.length ?? displayRowCount.value) - startPosition);
  const overwriteRows = rows.slice(0, rowSlots);
  const overflowRows = rows.slice(rowSlots);

  const startItem = displayItemAt(start.rowIndex);
  const insertColumnIndexes = visibleColumnIndexes.value.slice(start.colIndex);
  const canAppendOverflow = overflowRows.length > 0 && !recordIndexes && canInsertRows.value && overflowRows.length <= availableInsertRows.value && insertColumnIndexes.length > 0;
  const pastesOverSavedRows = canAppendOverflow && !hasColumnSelection.value && !!startItem && !startItem.isNew && !startItem.isDraft && !startItem.isDeleted && insertColumnIndexes.every((col) => canEditColumn(col));
  // Selecting a column in an empty table supplies a starting column but no
  // cell to overwrite. Append the clipboard rows from that column instead.
  const pastesIntoEmptyTable =
    canAppendOverflow &&
    hasColumnSelection.value &&
    !columnNames?.length &&
    props.context === "table-data" &&
    !props.loading &&
    displayRowCount.value === 0 &&
    props.result.rows.length === 0 &&
    !props.totalRowCount &&
    !(props.executedPageOffset ?? props.pageOffset) &&
    !hasActiveFilter.value &&
    !currentWhereInput()?.trim() &&
    rows.every((row) => row.length <= insertColumnIndexes.length);
  const canOverflow = pastesOverSavedRows || pastesIntoEmptyTable;

  let applied = false;
  // Capture one shared undo snapshot only when overwriting and appending in
  // the same paste. The append helper handles an append-only paste itself.
  const combinesOverwriteAndAppend = canOverflow && overwriteRows.length > 0;
  beginBatch({ captureUndo: combinesOverwriteAndAppend });
  try {
    for (const cell of planDataGridPaste(overwriteRows, rowSlots, visibleColumns.value.length - start.colIndex)) {
      const rowIndex = recordIndexes ? recordIndexes[startPosition + cell.rowOffset] : start.rowIndex + cell.rowOffset;
      const item = displayItemAt(rowIndex);
      if (!item) continue;
      const visibleCol = start.colIndex + cell.columnOffset;
      // Pasting is a literal value transfer, so an empty field stays an empty
      // string instead of clearing the cell to NULL (issue #12727).
      applied = applyVisibleSelectedCellValue(item, visibleCol, cell.value, allowDraftSelectionValue, { preserveEmptyString: true }) || applied;
    }
  } finally {
    commitBatch();
  }

  const finish = (inserted: boolean) => {
    if (overflowRows.length > 0 && !inserted) {
      // Insert was not available; make the dropped rows explicit instead of
      // silently losing them, even though the in-bounds cells were overwritten.
      toast(t("grid.pasteRowsTruncated", { applied: overwriteRows.length, dropped: overflowRows.length }), 5000);
    } else if (applied || inserted) {
      toast(t("grid.pasted"));
    }
    return applied || inserted;
  };

  if (!canOverflow) return finish(false);

  // Append the overflow as new rows, reusing the existing batch-aware
  // preparation (capacity checks, generated-column clearing, NULL fidelity)
  // while skipping its own undo snapshot — beginBatch already captured one.
  if (preparation) {
    // The overwrite segment's commitBatch() advanced pendingChangesVersion, so
    // the caller's isCurrent() (captured before the paste) would now report
    // stale. Rebuild a preparation that keeps cancellation/progress but relies
    // on the composable's fresh isCurrent() for state consistency.
    const appendPreparation: DataGridRowPreparationOptions = {
      signal: preparation.signal,
      onProgress: preparation.onProgress,
      isCurrent: () => !preparation.signal?.aborted && gridClipboardActive,
    };
    return appendPastedRowsAsNewRowsInBatches(overflowRows, insertColumnIndexes, undefined, appendPreparation, { skipUndoSnapshot: combinesOverwriteAndAppend }).then((result) => finish(result.ok));
  }
  return finish(appendPastedRowsAsNewRows(overflowRows, insertColumnIndexes, undefined, { skipUndoSnapshot: combinesOverwriteAndAppend }).ok);
}

function onGridPaste(event: ClipboardEvent) {
  if (pendingPasteAsNewRows.value) {
    const pendingContext = pendingPasteAsNewRows.value;
    const pendingText = event.clipboardData?.getData("text/plain");
    // No payload yet: keep waiting instead of silently dropping the armed paste.
    if (pendingText === undefined) return;
    pendingPasteAsNewRows.value = null;
    event.preventDefault();
    void pasteTextAsNewRows(pendingText, pendingContext);
    return;
  }
  const intent = claimDataGridPaste(event, effectiveEditable.value, !!selectedRange.value || hasColumnSelection.value || canAppendPastedRows());
  if (intent === "native") return;
  if (intent === "block") return;
  const text = event.clipboardData?.getData("text/plain");
  if (text === undefined) return;
  pasteTextIntoGrid(text);
}

function pasteStartCell() {
  const start = selectedRangeStart();
  if (start) return start;
  if (!hasColumnSelection.value) return null;
  const firstCol = selectedVisibleColumnIndexes()[0];
  return firstCol === undefined ? null : { rowIndex: 0, colIndex: firstCol };
}

function selectedVisibleColumnIndexes(): number[] {
  return [...selectedColumnIndexes.value].filter((index) => index >= 0 && index < visibleColumns.value.length).sort((a, b) => a - b);
}

function applyVisibleCellValue(item: RowItem, visibleCol: number, value: string | null, options: { preserveEmptyString?: boolean; emptyStringAsNull?: boolean } = {}): boolean {
  const actualCol = actualColumnIndex(visibleCol);
  if (!canEditCellItem(item, actualCol)) return false;
  applyCellValue(item.id, actualCol, value, options);
  return true;
}

function applyVisibleSelectedCellValue(item: RowItem, visibleCol: number, value: string | null, allowDraft = selectedRangeTargetsOnlyDraftRow(), options: { preserveEmptyString?: boolean; emptyStringAsNull?: boolean } = {}): boolean {
  if (!transposeIncludesRow(item.id) || !canApplyGridSelectionValue({ isDraft: !!item.isDraft, allowDraft })) return false;
  return applyVisibleCellValue(item, visibleCol, value, options);
}

function selectedRangeTargetsOnlyDraftRow(): boolean {
  const range = selectedRange.value;
  if (!range) return false;
  if (range.startRow !== range.endRow) return false;
  return displayItemAt(range.startRow)?.isDraft === true;
}

const replaceAvailable = computed(() => !!effectiveEditable.value && hasDataGridSaveTarget.value && canUpdateExistingRows.value && !resolvedConnectionConfig.value?.read_only && !isConditionalUpdateActive.value);
const replaceResolving = ref(false);
const replaceBusy = computed(() => replaceResolving.value || isSaving.value || gridSurfaceBusy.value || props.loading === true);

function replacementRowItem(rowId: number): RowItem | undefined {
  const row = props.result.rows[rowId];
  if (!row || rowId < 0) return undefined;
  return sourceRowItem({ id: rowId, displayIndex: displayRowIndexById(rowId), sourceIndex: rowId, isNew: false }, row, dirtyRows.value.get(rowId), deletedRows.value.has(rowId), cleanDirtyColumns.value);
}

function canReplaceGridCell(item: RowItem | undefined, col: number): boolean {
  const type = allColumnTypes.value[col];
  return replaceAvailable.value && !!item && item.sourceIndex !== undefined && !item.isNew && !item.isDraft && typeof item.data[col] === "string" && canEditCellItem(item, col) && !isBinaryCellColumnType(type) && !isNumericColumnType(type) && !isBooleanGridCell(item, col);
}

function replacementCellInScope(rowId: number, col: number): boolean {
  if (!transposeIncludesRow(rowId)) return false;
  if (replaceScope.value === "loaded") return true;
  if (replaceScope.value === "column") return col === replaceColumn.value;
  const rowIndex = displayRowIndexById(rowId);
  const visibleCol = visibleColumnIndexes.value.indexOf(col);
  return rowIndex >= 0 && visibleCol >= 0 && (cellIsSelected(rowIndex, visibleCol) || isRowSelected(rowId) || columnIsSelected(visibleCol));
}

const replacementMatches = computed(() => {
  if (!replaceOpen.value || !replaceAvailable.value) return [];
  const items = new Map(props.result.rows.map((_, rowId) => [rowId, replacementRowItem(rowId)!]));
  return findDataGridReplacementMatches({
    rows: [...items.values()].map((item) => ({ rowId: item.id, data: item.data })),
    search: deferredClientSearchText.value,
    caseSensitive: replaceCaseSensitive.value,
    includesCell: replacementCellInScope,
    canReplaceCell: (rowId, col) => canReplaceGridCell(items.get(rowId), col),
  });
});

const canReplaceCurrent = computed(() => {
  if (searchText.value !== deferredClientSearchText.value) return false;
  const match = currentSearchMatch.value;
  if (!match || match.kind !== "cell") return false;
  const item = displayItemAt(match.displayRow);
  return !!item && replacementMatches.value.some((candidate) => candidate.rowId === item.id && candidate.col === match.col);
});

watch([replaceOpen, replaceScope], () => {
  if (!replaceOpen.value || replaceScope.value !== "column") return;
  const selectionCol = selectionFocus.value?.colIndex ?? [...selectedColumnIndexes.value][0];
  replaceColumn.value = selectionCol !== null && selectionCol !== undefined ? actualColumnIndex(selectionCol) : (currentSearchMatch.value?.col ?? visibleColumnIndexes.value[0] ?? -1);
});

watch(
  () => props.result,
  () => {
    resultStatisticsOpen.value = false;
    replaceOpen.value = false;
    replaceColumn.value = -1;
  },
);

async function replaceGridMatches(currentOnly = false) {
  if (!replaceAvailable.value || replaceBusy.value) return;
  if (currentOnly && !canReplaceCurrent.value) return;
  const current = currentSearchMatch.value;
  const currentRowId = current?.kind === "cell" ? displayItemAt(current.displayRow)?.id : undefined;
  const matches = replacementMatches.value.filter((match) => !currentOnly || (match.rowId === currentRowId && match.col === current?.col));
  if (!matches.length) return;
  const sourceResult = props.result;
  const search = deferredClientSearchText.value;
  const replacement = replacementText.value;
  const caseSensitive = replaceCaseSensitive.value;
  replaceResolving.value = true;
  try {
    const changes = await prepareDataGridCellReplacements({
      matches,
      search,
      replacement,
      caseSensitive,
      needsResolution: (rowId, col) => isLargeValuePreview(replacementRowItem(rowId), col),
      resolveValues: resolveLargeValueCells,
    });
    if (props.result !== sourceResult) return;
    const count = stageCellReplacements(changes);
    if (count > 0) toast(t("grid.replaceStagedCells", { count }), 5000);
  } catch (error) {
    if (props.result === sourceResult) reportLargeValueLoadError(error);
  } finally {
    replaceResolving.value = false;
  }
}

function fillSelectionWithValue(value: string | null, options: { preserveEmptyString?: boolean; emptyStringAsNull?: boolean; skipCell?: CellPosition } = {}): boolean {
  const range = selectedRange.value;
  let applied = false;
  const allowDraftSelectionValue = selectedRangeTargetsOnlyDraftRow();
  beginBatch();
  try {
    if (selectedCellKeys.value.size > 0) {
      for (const key of selectedCellKeys.value) {
        const [rStr, cStr] = key.split(":");
        const rowIndex = Number(rStr);
        const visibleCol = Number(cStr);
        if (Number.isNaN(rowIndex) || Number.isNaN(visibleCol)) continue;
        if (options.skipCell?.rowIndex === rowIndex && options.skipCell.colIndex === visibleCol) continue;
        const item = displayItemAt(rowIndex);
        if (!item) continue;
        if (cellIsSelected(rowIndex, visibleCol)) applied = applyVisibleSelectedCellValue(item, visibleCol, value, allowDraftSelectionValue, options) || applied;
      }
      return applied;
    }

    if (range) {
      for (let rowIndex = range.startRow; rowIndex <= range.endRow; rowIndex++) {
        const item = displayItemAt(rowIndex);
        if (!item) continue;
        for (let visibleCol = range.startCol; visibleCol <= range.endCol; visibleCol++) {
          if (options.skipCell?.rowIndex === rowIndex && options.skipCell.colIndex === visibleCol) continue;
          if (cellIsSelected(rowIndex, visibleCol)) applied = applyVisibleSelectedCellValue(item, visibleCol, value, allowDraftSelectionValue, options) || applied;
        }
      }
      return applied;
    }

    if (!hasColumnSelection.value) return false;
    const visibleColumnIndexes = selectedVisibleColumnIndexes();
    if (!visibleColumnIndexes.length) return false;
    for (let rowIndex = 0; rowIndex < displayRowCount.value; rowIndex++) {
      const item = displayItemAt(rowIndex);
      if (!item) continue;
      for (const visibleCol of visibleColumnIndexes) {
        applied = applyVisibleSelectedCellValue(item, visibleCol, value, undefined, options) || applied;
      }
    }
    return applied;
  } finally {
    commitBatch();
  }
}

function selectionHasEditableCells(): boolean {
  if (selectedCellKeys.value.size > 0) {
    for (const key of selectedCellKeys.value) {
      const [rStr, cStr] = key.split(":");
      const rowIndex = Number(rStr);
      const visibleCol = Number(cStr);
      if (Number.isNaN(rowIndex) || Number.isNaN(visibleCol)) continue;
      const item = displayItemAt(rowIndex);
      if (!item) continue;
      if (transposeIncludesRow(item.id) && cellIsSelected(rowIndex, visibleCol) && canEditCellItem(item, actualColumnIndex(visibleCol))) return true;
    }
    return false;
  }

  const range = selectedRange.value;
  if (range) {
    for (let rowIndex = range.startRow; rowIndex <= range.endRow; rowIndex++) {
      const item = displayItemAt(rowIndex);
      if (!item) continue;
      for (let visibleCol = range.startCol; visibleCol <= range.endCol; visibleCol++) {
        if (transposeIncludesRow(item.id) && cellIsSelected(rowIndex, visibleCol) && canEditCellItem(item, actualColumnIndex(visibleCol))) return true;
      }
    }
    return false;
  }

  if (!hasColumnSelection.value) return false;
  const visibleColumnIndexes = selectedVisibleColumnIndexes();
  for (let rowIndex = 0; rowIndex < displayRowCount.value; rowIndex++) {
    const item = displayItemAt(rowIndex);
    if (!item) continue;
    for (const visibleCol of visibleColumnIndexes) {
      if (canEditCellItem(item, actualColumnIndex(visibleCol))) return true;
    }
  }
  return false;
}

function setSelectionNull() {
  if (!effectiveEditable.value || !selectionHasEditableCells()) return;
  fillSelectionWithValue(null);
}

interface RevertibleCellTarget {
  rowId: number;
  col: number;
}

function canRevertCellItem(item: RowItem | undefined, columnIndex: number): boolean {
  if (!item || item.isNew || item.isDraft || item.isDeleted || item.sourceIndex === undefined) return false;
  if (!item.isDirtyCol[columnIndex]) return false;
  return canEditCellItem(item, columnIndex);
}

function revertibleSelectionCells(): RevertibleCellTarget[] {
  if (!effectiveEditable.value) return [];
  const seen = new Set<string>();
  const targets: RevertibleCellTarget[] = [];
  const pushIfRevertible = (item: RowItem | undefined, actualCol: number) => {
    if (!item || actualCol < 0 || !canRevertCellItem(item, actualCol)) return;
    const key = `${item.id}:${actualCol}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ rowId: item.id, col: actualCol });
  };

  if (selectedCellKeys.value.size > 0) {
    for (const key of selectedCellKeys.value) {
      const [rStr, cStr] = key.split(":");
      const rowIndex = Number(rStr);
      const visibleCol = Number(cStr);
      if (Number.isNaN(rowIndex) || Number.isNaN(visibleCol)) continue;
      const item = displayItemAt(rowIndex);
      if (!item || !transposeIncludesRow(item.id) || !cellIsSelected(rowIndex, visibleCol)) continue;
      pushIfRevertible(item, actualColumnIndex(visibleCol));
    }
  } else if (selectedRange.value) {
    const range = selectedRange.value;
    for (let rowIndex = range.startRow; rowIndex <= range.endRow; rowIndex++) {
      const item = displayItemAt(rowIndex);
      if (!item || !transposeIncludesRow(item.id)) continue;
      for (let visibleCol = range.startCol; visibleCol <= range.endCol; visibleCol++) {
        if (cellIsSelected(rowIndex, visibleCol)) pushIfRevertible(item, actualColumnIndex(visibleCol));
      }
    }
  } else if (hasColumnSelection.value) {
    const visibleCols = selectedVisibleColumnIndexes();
    for (let rowIndex = 0; rowIndex < displayRowCount.value; rowIndex++) {
      const item = displayItemAt(rowIndex);
      if (!item || !transposeIncludesRow(item.id)) continue;
      for (const visibleCol of visibleCols) {
        pushIfRevertible(item, actualColumnIndex(visibleCol));
      }
    }
  }

  // Right-clicking a cell while rows are selected (or in transpose mode) may
  // leave cell selection empty while still targeting contextCell.
  if (targets.length === 0 && !contextHeaderColumn.value && contextCell.value && contextCell.value.col >= 0) {
    pushIfRevertible(getRowItem(contextCell.value.rowId), contextCell.value.col);
  }
  return targets;
}

function revertibleRowIds(rowIds: readonly number[]): number[] {
  if (!effectiveEditable.value) return [];
  const seen = new Set<number>();
  const targets: number[] = [];
  for (const rowId of rowIds) {
    if (seen.has(rowId)) continue;
    seen.add(rowId);
    const item = getRowItem(rowId);
    if (!item || item.isNew || item.isDraft || item.isDeleted || item.sourceIndex === undefined) continue;
    const rowChanges = dirtyRows.value.get(item.sourceIndex);
    if (!rowChanges?.size) continue;
    if ([...rowChanges.keys()].some((col) => canEditCellItem(item, col))) {
      targets.push(rowId);
    }
  }
  return targets;
}

function syncCellDetailAfterRevert(revertedCellMatcher: (rowId: number, col: number) => boolean) {
  const detail = activeCellDetail.value;
  if (!detail || !revertedCellMatcher(detail.rowId, detail.colIndex)) return;
  if (activeCellDetailTab.value === "valueEditor") {
    if (isEditingDetail.value) cancelValueEditorEdit();
  } else {
    cancelDetailEdit();
  }
  if (detailCell.value) detailCell.value = { ...detailCell.value };
}

function revertCells(targets: readonly RevertibleCellTarget[]) {
  if (!effectiveEditable.value || isSaving.value || isConditionalUpdateActive.value || targets.length === 0) return;
  const revertedCount = restoreCellValues(targets);
  if (revertedCount > 0) {
    const targetKeys = new Set(targets.map(({ rowId, col }) => `${rowId}:${col}`));
    syncCellDetailAfterRevert((rowId, col) => targetKeys.has(`${rowId}:${col}`));
  }
}

function revertDirtyRows(rowIds: readonly number[]) {
  if (!effectiveEditable.value || isSaving.value || isConditionalUpdateActive.value || rowIds.length === 0) return;
  const revertedCount = restoreRowChanges(rowIds);
  if (revertedCount > 0) {
    const revertedRowSet = new Set(rowIds);
    syncCellDetailAfterRevert((rowId) => revertedRowSet.has(rowId));
  }
}

function openBulkEditDialog() {
  if (!effectiveEditable.value || !selectionHasEditableCells()) return;
  const currentWhere = currentWhereInput()?.trim() ?? "";
  bulkEditValue.value = "";
  bulkEditScope.value = "selection";
  conditionalBulkEditCurrentWhereInput.value = currentWhere;
  conditionalBulkEditWhereInput.value = currentWhere;
  conditionalBulkEditConditionSource.value = currentWhere ? "current" : "builder";
  conditionalBulkEditFilterBuilder.reset();
  resetConditionalBulkEditMatchCountPreview();
  bulkEditDialogOpen.value = true;
}

interface ConditionalBulkEditTarget {
  columnIndex: number;
  columnName: string;
}

const conditionalBulkEditTarget = computed<ConditionalBulkEditTarget | null>(() => {
  if (props.context !== "table-data" || resolvedDatabaseType.value !== "mysql" || !props.connectionId || !props.tableMeta || props.customSaveHandler || hasPendingChanges.value) return null;

  let visibleColumnIndex: number | undefined;
  if (selectedRange.value) {
    if (selectedRange.value.startCol !== selectedRange.value.endCol) return null;
    visibleColumnIndex = selectedRange.value.startCol;
  } else if (hasColumnSelection.value) {
    const selectedColumns = selectedVisibleColumnIndexes();
    if (selectedColumns.length !== 1) return null;
    visibleColumnIndex = selectedColumns[0];
  }
  if (visibleColumnIndex === undefined) return null;

  const columnIndex = actualColumnIndex(visibleColumnIndex);
  const sourceColumn = props.sourceColumns ? props.sourceColumns[columnIndex] : props.result.columns[columnIndex];
  if (!sourceColumn) return null;
  const columnInfo = props.tableMeta.columns.find((column) => column.name.toLowerCase() === sourceColumn.toLowerCase());
  if (!columnInfo) return null;
  if (columnInfo.is_primary_key || props.tableMeta.primaryKeys.some((primaryKey) => primaryKey.toLowerCase() === columnInfo.name.toLowerCase())) return null;
  const extra = columnInfo.extra?.toLowerCase() ?? "";
  if (extra.includes("generated always as") && !extra.includes("identity")) return null;
  if (!selectionHasEditableCells()) return null;
  const hasExistingTarget = editableSelectionCells().some(({ item }) => !item.isNew && !item.isDraft);
  if (!hasExistingTarget) return null;
  return { columnIndex, columnName: columnInfo.name };
});

async function currentConditionalBulkEditWhere(): Promise<string> {
  switch (conditionalBulkEditConditionSource.value) {
    case "current":
      return conditionalBulkEditCurrentWhereInput.value.trim();
    case "builder":
      return conditionalBulkEditFilterBuilder.buildWhere();
    case "sql":
      return conditionalBulkEditWhereInput.value.trim();
  }
}

async function previewConditionalBulkEditMatchCount() {
  if (!props.connectionId || !props.tableMeta) return;
  const requestId = ++conditionalBulkEditMatchCountRequestId;
  conditionalBulkEditMatchCount.value = undefined;
  conditionalBulkEditMatchCountError.value = "";
  conditionalBulkEditMatchCountStale.value = false;
  conditionalBulkEditMatchCountLoading.value = true;
  try {
    const whereInput = await currentConditionalBulkEditWhere();
    if (requestId !== conditionalBulkEditMatchCountRequestId) return;
    if (!normalizeWhereInput(whereInput)) {
      conditionalBulkEditMatchCountError.value = t("grid.conditionalBulkEditConditionRequired");
      return;
    }
    const sql = await buildDataGridCountSql({
      databaseType: resolvedDatabaseType.value,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
      catalog: props.tableMeta.catalog,
      database: props.tableMeta.database,
      schema: props.tableMeta.schema,
      tableName: props.tableMeta.tableName,
      whereInput,
    });
    if (requestId !== conditionalBulkEditMatchCountRequestId) return;
    const result = await api.executeQuery(props.connectionId, props.executionDatabase ?? props.database ?? "", sql, undefined, undefined, dataGridCountQueryOptions(connectionStore.getConfig(props.connectionId), settingsStore.editorSettings.globalQueryTimeoutSecs));
    const count = sumGridCountValues(result.rows?.[0]);
    if (count === undefined || count < 0) throw new Error("Invalid row count returned by the database");
    if (requestId !== conditionalBulkEditMatchCountRequestId) return;
    conditionalBulkEditMatchCount.value = count;
  } catch (error: any) {
    if (requestId !== conditionalBulkEditMatchCountRequestId) return;
    conditionalBulkEditMatchCountError.value = t("grid.conditionalBulkEditPreviewCountFailed", { message: error?.message || String(error) });
  } finally {
    if (requestId === conditionalBulkEditMatchCountRequestId) conditionalBulkEditMatchCountLoading.value = false;
  }
}

async function applyBulkEditValue() {
  if (bulkEditScope.value === "condition") {
    const target = conditionalBulkEditTarget.value;
    if (!target || !props.tableMeta) {
      toast(t("grid.conditionalBulkEditUnavailable"), 5000);
      return;
    }
    try {
      const whereInput = await currentConditionalBulkEditWhere();
      if (!normalizeWhereInput(whereInput)) {
        toast(t("grid.conditionalBulkEditConditionRequired"), 5000);
        return;
      }
      const rawValue = bulkEditInputToSqlValue(bulkEditValue.value);
      const value = rawValue === null ? null : coerceCellValue(rawValue, undefined, target.columnIndex);
      const statement = await buildDataGridConditionalUpdateSql({
        databaseType: resolvedDatabaseType.value,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
        tableMeta: props.tableMeta,
        columnName: target.columnName,
        value,
        whereInput,
      });
      if (!statement) {
        toast(t("grid.conditionalBulkEditUnavailable"), 5000);
        return;
      }
      conditionalBulkEditStatement.value = statement;
      bulkEditDialogOpen.value = false;
      conditionalBulkEditConfirmOpen.value = true;
    } catch (error: any) {
      toast(t("grid.conditionalBulkEditPrepareFailed", { message: error?.message || String(error) }), 5000);
    }
    return;
  }

  // Empty input clears the text; the bare keyword NULL explicitly sets SQL NULL.
  const value = bulkEditInputToSqlValue(bulkEditValue.value);
  if (!fillSelectionWithValue(value)) return;
  bulkEditDialogOpen.value = false;
}

async function confirmConditionalBulkEdit() {
  const statement = conditionalBulkEditStatement.value;
  if (!statement) return;
  conditionalBulkEditConfirmOpen.value = false;
  const result = await executeConditionalUpdate(statement);
  if (!result) {
    if (saveError.value) toast(saveError.value, 5000);
    return;
  }
  conditionalBulkEditStatement.value = "";
  if (typeof result.affectedRows === "number") {
    toast(t("grid.conditionalBulkEditAppliedCount", { count: result.affectedRows }));
  } else {
    toast(t("grid.conditionalBulkEditApplied"));
  }
}

async function cancelRunningConditionalBulkEdit() {
  const cancelled = await cancelConditionalUpdate();
  if (!cancelled && saveError.value) toast(saveError.value, 5000);
}

interface EditableSelectionCell {
  item: RowItem;
  visibleCol: number;
}

function editableSelectionCells(): EditableSelectionCell[] {
  const cells: EditableSelectionCell[] = [];
  const range = selectedRange.value;
  if (range) {
    for (let rowIndex = range.startRow; rowIndex <= range.endRow; rowIndex++) {
      const item = displayItemAt(rowIndex);
      if (!item || !transposeIncludesRow(item.id)) continue;
      for (let visibleCol = range.startCol; visibleCol <= range.endCol; visibleCol++) {
        if (cellIsSelected(rowIndex, visibleCol) && canEditCellItem(item, actualColumnIndex(visibleCol))) cells.push({ item, visibleCol });
      }
    }
    return cells;
  }

  const visibleColumnIndexes = selectedVisibleColumnIndexes();
  for (let rowIndex = 0; rowIndex < displayRowCount.value; rowIndex++) {
    const item = displayItemAt(rowIndex);
    if (!item || !transposeIncludesRow(item.id)) continue;
    for (const visibleCol of visibleColumnIndexes) {
      if (cellIsSelected(rowIndex, visibleCol) && canEditCellItem(item, actualColumnIndex(visibleCol))) cells.push({ item, visibleCol });
    }
  }
  return cells;
}

function beginInlineBulkEdit(initialValue: string): boolean {
  if (!effectiveEditable.value) return false;
  const target = editableSelectionCells()[0];
  if (!target || selectedCellCount.value <= 1) return false;
  const actualCol = actualColumnIndex(target.visibleCol);
  editValue.value = initialValue;
  inlineBulkEditActive.value = true;
  void startCellEdit(target.item.id, actualCol, false, initialValue).then((started) => {
    if (!started) inlineBulkEditActive.value = false;
  });
  return true;
}

function applyGeneratedSelectionValue(kind: CellValueGenerationKind, generationOptions?: CellValueGenerationOptions | bigint): boolean {
  if (!effectiveEditable.value) return false;
  const cells = editableSelectionCells();
  if (!cells.length) return false;
  const options = typeof generationOptions === "bigint" ? { startValue: generationOptions } : (generationOptions ?? {});
  const values = generateCellValues(kind, cells.length, options);
  const allowDraftSelectionValue = selectedRangeTargetsOnlyDraftRow();
  let applied = false;
  beginBatch();
  try {
    cells.forEach((cell, index) => {
      applied = applyVisibleSelectedCellValue(cell.item, cell.visibleCol, generatedGridValue(kind, values[index] ?? null), allowDraftSelectionValue, { preserveEmptyString: kind === "empty" }) || applied;
    });
  } finally {
    commitBatch();
  }
  if (applied) {
    toast(t("grid.generatedValuesApplied", { count: cells.length }));
    void nextTick(() => window.requestAnimationFrame(() => gridRef.value?.focus({ preventScroll: true })));
  }
  return applied;
}

function applyGeneratedDetailValue(kind: CellValueGenerationKind, generationOptions?: CellValueGenerationOptions | bigint): boolean {
  const detail = activeCellDetail.value;
  if (!detail?.isEditable) return false;
  const options = typeof generationOptions === "bigint" ? { startValue: generationOptions } : (generationOptions ?? {});
  const value = generatedGridValue(kind, generateCellValues(kind, 1, options)[0] ?? null);
  applyCellValue(detail.rowId, detail.colIndex, value, {
    preserveEmptyString: kind === "empty",
  });
  detailEditValue.value = cellEditorTextForValue(value, detail.colIndex);
  detailEditOriginalValue.value = detailEditValue.value;
  syncEditorFromDetailEdit();
  isEditingDetail.value = activeCellDetailTab.value === "valueEditor";
  detailCell.value = { ...detailCell.value! };
  return true;
}

function generatedGridValue(kind: CellValueGenerationKind, value: string | null): string | null {
  // MongoDB collection grids reserve an empty cell for a missing field. Their
  // private null marker becomes $set: null in the document save layer.
  if (kind === "null" && props.mongoCollectionGrid) return MONGO_DOCUMENT_GRID_NULL;
  return value;
}

function openGenerateIncrementDialog(target: "selection" | "detail") {
  if (target === "selection" && (!effectiveEditable.value || !selectionHasEditableCells())) return;
  if (target === "detail" && !activeCellDetail.value?.isEditable) return;
  generateIncrementTarget.value = target;
  generateIncrementStartValue.value = "1";
  generateIncrementPadLength.value = "";
  generateIncrementPrefix.value = "";
  generateIncrementSuffix.value = "";
  generateIncrementDialogOpen.value = true;
}

const generateIncrementPreview = computed(() => {
  try {
    const rawStart = generateIncrementStartValue.value.trim();
    const startValue = BigInt(rawStart || "1");
    let padLength: number | undefined;
    const trimmedPad = generateIncrementPadLength.value.trim();
    if (trimmedPad) {
      const parsed = Number(trimmedPad);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 64) {
        return "";
      }
      padLength = parsed;
    }
    const totalCount = generateIncrementTarget.value === "detail" ? 1 : editableSelectionCells().length;
    const count = Math.min(Math.max(1, totalCount), 3);
    const values = generateCellValues("increment", count, {
      startValue,
      padLength,
      prefix: generateIncrementPrefix.value,
      suffix: generateIncrementSuffix.value,
    });
    if (totalCount > 3) {
      return `${values.slice(0, 2).join(", ")}, … (${totalCount})`;
    }
    return values.join(", ");
  } catch {
    return "";
  }
});

function applyGenerateIncrementValue() {
  let startValue: bigint;
  try {
    startValue = BigInt(generateIncrementStartValue.value.trim() || "1");
  } catch {
    toast(t("grid.generateStartInvalid"));
    return;
  }
  let padLength: number | undefined;
  const trimmedPad = generateIncrementPadLength.value.trim();
  if (trimmedPad) {
    const parsed = Number(trimmedPad);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 64) {
      toast(t("grid.generatePadLengthInvalid"));
      return;
    }
    padLength = parsed;
  }
  const options: CellValueGenerationOptions = {
    startValue,
    padLength,
    prefix: generateIncrementPrefix.value,
    suffix: generateIncrementSuffix.value,
  };
  const applied = generateIncrementTarget.value === "detail" ? applyGeneratedDetailValue("increment", options) : applyGeneratedSelectionValue("increment", options);
  if (applied) generateIncrementDialogOpen.value = false;
}

function generateSelectionMenuItems(disabled: boolean): ContextMenuItem[] {
  return [
    {
      label: t("grid.generateEmptyString"),
      action: () => applyGeneratedSelectionValue("empty"),
      disabled,
    },
    {
      label: t("grid.generateNull"),
      action: () => applyGeneratedSelectionValue("null"),
      disabled,
    },
    {
      label: t("grid.generateCurrentDatetime"),
      action: () => applyGeneratedSelectionValue("datetime"),
      disabled,
    },
    {
      label: t("grid.generateCurrentDatetimeMilliseconds"),
      action: () => applyGeneratedSelectionValue("datetime-ms"),
      disabled,
    },
    {
      label: t("grid.generateCurrentDate"),
      action: () => applyGeneratedSelectionValue("date"),
      disabled,
    },
    {
      label: t("grid.generateCurrentTimestampSeconds"),
      action: () => applyGeneratedSelectionValue("timestamp-seconds"),
      disabled,
    },
    {
      label: t("grid.generateCurrentTimestampMilliseconds"),
      action: () => applyGeneratedSelectionValue("timestamp-ms"),
      disabled,
    },
    {
      label: t("grid.generateUuidV4"),
      action: () => applyGeneratedSelectionValue("uuid"),
      disabled,
    },
    {
      label: t("grid.generateUuidV7"),
      action: () => applyGeneratedSelectionValue("uuid-v7"),
      disabled,
    },
    {
      label: t("grid.generateUuidV4Compact"),
      action: () => applyGeneratedSelectionValue("uuid-compact"),
      disabled,
    },
    {
      label: t("grid.generateUuidV7Compact"),
      action: () => applyGeneratedSelectionValue("uuid-v7-compact"),
      disabled,
    },
    {
      label: t("grid.generateSnowflakeId"),
      action: () => applyGeneratedSelectionValue("snowflake"),
      disabled,
    },
    {
      label: t("grid.generateIncrementId"),
      action: () => openGenerateIncrementDialog("selection"),
      disabled,
    },
  ];
}

async function cutSelection() {
  if (!effectiveEditable.value || !selectedRange.value) return;
  const range = selectedRange.value;
  const isCurrent = currentGridClipboardGuard();
  if (!(await copyWithExtractor("tsv", undefined, isCurrent)) || !isCurrent()) return;
  const allowDraftSelectionValue = selectedRangeTargetsOnlyDraftRow();
  beginBatch();
  try {
    for (let rowIndex = range.startRow; rowIndex <= range.endRow; rowIndex++) {
      const item = displayItemAt(rowIndex);
      if (!item) continue;
      for (let visibleCol = range.startCol; visibleCol <= range.endCol; visibleCol++) {
        applyVisibleSelectedCellValue(item, visibleCol, null, allowDraftSelectionValue);
      }
    }
  } finally {
    commitBatch();
  }
}

function selectedStoredRowIndex(): number | undefined {
  if (hasColumnSelection.value || isSelectingAll.value) return;

  let row: RowItem | undefined;
  if (hasRowSelection.value) {
    if (selectedRowIds.value.size !== 1) return;
    const rowId = selectedRowIds.value.values().next().value;
    if (rowId !== undefined) row = getRowItem(rowId);
  } else if (selectedCellKeys.value.size) {
    const indexes = selectedCellMatrix.value?.rowIndexes;
    if (indexes?.length === 1) row = displayItemAt(indexes[0]!);
  } else {
    const range = selectedRange.value;
    if (range && range.startRow === range.endRow) row = displayItemAt(range.startRow);
  }

  return row && !row.isDeleted ? row.sourceIndex : undefined;
}

function currentSelectedCellPosition() {
  const range = selectedRange.value;
  if (!range) return null;
  return { rowIndex: range.startRow, colIndex: range.startCol };
}

function scrollCellIntoView(rowIndex: number, colIndex: number, block: DataGridScrollAlignment = "nearest", previousPageRowIndex?: number) {
  if (isTransposeMode.value) {
    nextTick(() => {
      // Clicks and keyboard steps pass "nearest" so an already-visible field stays put;
      // only explicit jump callers still align the field to the top.
      scrollTransposeFieldIntoView(colIndex, block === "nearest" ? "nearest" : "start");
      scrollTransposeRecordIntoView(rowIndex);
    });
    return;
  }
  nextTick(() => {
    if (useCanvasGridRows.value) {
      scrollGridColumnIntoView(colIndex);
      scrollCanvasRowIntoView(rowIndex, block, previousPageRowIndex);
      return;
    }
    scrollGridColumnIntoView(colIndex);
    scrollDomRowIntoView(rowIndex, block, previousPageRowIndex);
    requestAnimationFrame(() => {
      const rowEl = gridRef.value?.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"]`);
      const cellEl = rowEl?.querySelector<HTMLElement>(`[data-visible-col-index="${colIndex}"]`);
      (cellEl ?? rowEl)?.scrollIntoView({
        block: previousPageRowIndex === undefined ? block : "nearest",
        inline: "nearest",
      });
    });
  });
}

function scrollGridColumnForSearch(visibleColIdx: number) {
  const scroller = gridRef.value?.querySelector<HTMLElement>(".data-grid-scroller");
  if (!scroller) return;
  const frozenWidth = frozenColumnCount.value > 0 ? (renderedColumnOffsets.value[frozenColumnCount.value] ?? 0) : 0;
  const targetLeft = computeColumnSearchScrollLeft({
    visibleColIdx,
    frozenColumnCount: frozenColumnCount.value,
    colLeft: columnContentOffsetLeft(visibleColIdx),
    colWidth: renderedColumnWidths.value[visibleColIdx] ?? 0,
    pinnedLeftWidth: rowNumberWidth.value + frozenWidth,
    currentScrollLeft: scroller.scrollLeft,
    viewportWidth: scroller.clientWidth,
    scrollWidth: scroller.scrollWidth,
  });
  if (targetLeft === null) return;
  scroller.scrollLeft = targetLeft;
  updateGridHorizontalViewport(scroller);
  if (headerRef.value) headerRef.value.scrollLeft = scroller.scrollLeft;
  if (useCanvasGridRows.value) syncCanvasViewport();
}

function scrollGridColumnIntoView(visibleColIdx: number) {
  const scroller = gridRef.value?.querySelector<HTMLElement>(".data-grid-scroller");
  if (!scroller) return;
  // 冻结列始终可见，不需要滚动
  if (visibleColIdx < frozenColumnCount.value) return;
  const colLeft = columnContentOffsetLeft(visibleColIdx);
  const colRight = colLeft + (renderedColumnWidths.value[visibleColIdx] ?? 0);
  const frozenWidth = frozenColumnCount.value > 0 ? (renderedColumnOffsets.value[frozenColumnCount.value] ?? 0) : 0;
  const viewportLeft = scroller.scrollLeft + rowNumberWidth.value + frozenWidth;
  const viewportRight = scroller.scrollLeft + scroller.clientWidth;

  if (colLeft < viewportLeft) {
    scroller.scrollLeft = Math.max(0, colLeft - rowNumberWidth.value - frozenWidth);
  } else if (colRight > viewportRight) {
    scroller.scrollLeft = Math.max(0, colRight - scroller.clientWidth);
  }

  updateGridHorizontalViewport(scroller);
  if (headerRef.value) headerRef.value.scrollLeft = scroller.scrollLeft;
  if (useCanvasGridRows.value) syncCanvasViewport();
}

function selectAdjacentGridColumn(direction: -1 | 1): boolean {
  const columnCount = visibleColumnIndexes.value.length;
  const selected = [...selectedColumnIndexes.value];
  const from = selected.length ? (direction === 1 ? Math.max(...selected) : Math.min(...selected)) : (selectionFocus.value?.colIndex ?? currentSelectedCellPosition()?.colIndex ?? (direction === 1 ? -1 : columnCount));
  const next = from + direction;
  if (next < 0 || next >= columnCount) return false;
  invalidateContextMenuTarget();
  selectColumn(next);
  scrollGridColumnIntoView(next);
  return true;
}

function scrollCanvasRowIntoView(rowIndex: number, block: DataGridScrollAlignment, previousPageRowIndex?: number) {
  const target = Math.max(0, Math.min(displayRowCount.value - 1, rowIndex));
  const scroller = canvasScrollerElement();
  if (!scroller) return;
  const currentVirtualScrollTop = canvasVirtualScrollTop(scroller.scrollTop, scroller.clientHeight);
  const maxVirtualScrollTop = Math.max(0, displayRowCount.value * gridRowHeight.value - scroller.clientHeight);
  const targetVirtualScrollTop =
    previousPageRowIndex === undefined
      ? dataGridRowScrollTop({
          rowIndex: target,
          rowHeight: gridRowHeight.value,
          viewportHeight: scroller.clientHeight,
          currentScrollTop: currentVirtualScrollTop,
          alignment: block,
        })
      : dataGridPageScrollTop({
          previousRowIndex: previousPageRowIndex,
          rowIndex: target,
          rowHeight: gridRowHeight.value,
          currentScrollTop: currentVirtualScrollTop,
          maximumScrollTop: maxVirtualScrollTop,
        });
  scroller.scrollTop = canvasDomScrollTop(targetVirtualScrollTop, scroller.clientHeight);
  syncCanvasViewport();
}

function scrollDomRowIntoView(rowIndex: number, block: DataGridScrollAlignment, previousPageRowIndex?: number) {
  const target = Math.max(0, Math.min(displayRowCount.value - 1, rowIndex));
  const scroller = gridScrollerElement();
  if (!scroller) return;
  const nextScrollTop =
    previousPageRowIndex === undefined
      ? dataGridRowScrollTop({
          rowIndex: target,
          rowHeight: gridRowHeight.value,
          viewportHeight: scroller.clientHeight,
          currentScrollTop: scroller.scrollTop,
          alignment: block,
        })
      : dataGridPageScrollTop({
          previousRowIndex: previousPageRowIndex,
          rowIndex: target,
          rowHeight: gridRowHeight.value,
          currentScrollTop: scroller.scrollTop,
          maximumScrollTop: scroller.scrollHeight - scroller.clientHeight,
        });
  const virtualScroller = scrollerRef.value;
  if (virtualScroller && !(virtualScroller instanceof HTMLElement)) {
    virtualScroller.scrollToPosition?.(nextScrollTop);
  } else {
    scroller.scrollTop = nextScrollTop;
  }
}

function scrollGridRowIntoView(rowIndex: number) {
  const target = Math.max(0, Math.min(displayRowCount.value - 1, rowIndex));
  nextTick(() => {
    if (useCanvasGridRows.value) {
      scrollCanvasRowIntoView(target, "start");
      return;
    }
    scrollDomRowIntoView(target, "start");
    requestAnimationFrame(() => {
      const rowEl = gridRef.value?.querySelector<HTMLElement>(`[data-row-index="${target}"]`);
      rowEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  });
}

function selectedTransposeRowIndex(): number | null {
  const position = currentSelectedCellPosition();
  if (position) return position.rowIndex;
  const lastSelectedRowIndex = selection.lastClickedRowIndex.value;
  if (lastSelectedRowIndex !== null) {
    const item = displayItemAt(lastSelectedRowIndex);
    if (item && selectedRowIds.value.has(item.id)) return lastSelectedRowIndex;
  }
  let first: number | null = null;
  for (const id of selectedRowIds.value) {
    const index = displayRowIndexById(id);
    if (index >= 0 && (first === null || index < first)) first = index;
  }
  return first;
}

function currentTransposeRequestedRowIndex(): number {
  const selectedRowIndex = selectedTransposeRowIndex();
  if (selectedRowIndex !== null) return selectedRowIndex;
  if (transposeRowIndex.value !== null) return transposeRowIndex.value;
  return 0;
}

function toggleKeyboardTranspose(): boolean {
  if (displayRowCount.value === 0) return false;
  const requestedRowIndex = currentTransposeRequestedRowIndex();
  const next = nextKeyboardTransposeState({
    showTranspose: showTranspose.value,
    transposeRowIndex: transposeRowIndex.value,
    requestedRowIndex,
    rowIds: displayRowModel.value.ids(),
    selectedRowIds: selectedRowIds.value,
    selectedRange: selectedRange.value,
  });
  if (next.showTranspose) {
    gridScrollTopBeforeKeyboardTranspose = gridScrollerElement()?.scrollTop ?? null;
  } else if (gridScrollTopBeforeKeyboardTranspose !== null) {
    restoreGridScrollTopAfterTranspose = true;
  }
  showTranspose.value = next.showTranspose;
  transposeRowIndex.value = next.transposeRowIndex;
  rememberResultTranspose(next.showTranspose);
  if (next.showTranspose) {
    closeCellDetails();
    nextTick(updateTransposeViewport);
    if (next.transposeRowIndex !== null) scrollTransposeRecordIntoView(next.transposeRowIndex, "start");
  } else if (!restoreGridScrollTopAfterTranspose) {
    scrollGridRowIntoView(requestedRowIndex);
  }
  return true;
}

const transposeToolbarCapability = computed<DataGridToolbarActionCapability>(() => ({
  visible: props.context === "results",
  disabled: displayRowCount.value === 0,
  active: isTransposeMode.value,
  label: t("grid.transpose"),
  tooltip: t("settings.shortcutToggleTranspose"),
  onTrigger: () => {
    toggleKeyboardTranspose();
  },
}));

function rememberResultTranspose(enabled: boolean) {
  if (props.context === "results") emit("update:resultTransposeEnabled", enabled);
}

// Shared path that selects or extends to nextPosition and scrolls it into view.
// Used by both moveSelectedCell (relative steps) and navigateSelectedCell (absolute/page jumps).
function applyCellNavigation(nextPosition: CellPosition, extend = false, block: DataGridScrollAlignment = "nearest", previousPageRowIndex?: number): boolean {
  invalidateContextMenuTarget();
  if (extend && isTransposeMode.value && !multiRowTranspose.value && transposeSelectedRowIds.value && selectionAnchor.value) {
    const anchor = selectionAnchor.value;
    const keys = new Set<string>();
    for (const row of transposeScopeRecordIndexes.value) {
      if (row < Math.min(anchor.rowIndex, nextPosition.rowIndex) || row > Math.max(anchor.rowIndex, nextPosition.rowIndex)) continue;
      for (let col = Math.min(anchor.colIndex, nextPosition.colIndex); col <= Math.max(anchor.colIndex, nextPosition.colIndex); col++) keys.add(`${row}:${col}`);
    }
    restoreCellSelectionState({ anchor, focus: nextPosition, cellKeys: keys });
  } else if (extend) extendCellSelectionTo(nextPosition.rowIndex, nextPosition.colIndex);
  else selectSingleCell(nextPosition.rowIndex, nextPosition.colIndex);
  clearRowSelection();
  if (showTranspose.value) transposeRowIndex.value = nextPosition.rowIndex;
  scrollCellIntoView(nextPosition.rowIndex, nextPosition.colIndex, block, previousPageRowIndex);
  return true;
}

function moveSelectedCell(rowDelta: number, colDelta: number, extend = false): boolean {
  const position = dataGridNavigationOrigin(currentSelectedCellPosition(), selectionFocus.value, extend);
  if (!position || editingCell.value || displayRowCount.value === 0 || visibleColumnIndexes.value.length === 0) return false;
  const indexes = isTransposeMode.value ? transposeScopeRecordIndexes.value : null;
  const origin = indexes ? { ...position, rowIndex: indexes.indexOf(position.rowIndex) } : position;
  if (origin.rowIndex < 0) return false;
  const nextPosition = moveDataGridCell(origin, rowDelta, colDelta, {
    rowCount: indexes?.length ?? displayRowCount.value,
    visibleColumnCount: visibleColumnIndexes.value.length,
  });
  if (!nextPosition) return false;
  if (indexes) nextPosition.rowIndex = indexes[nextPosition.rowIndex];
  return applyCellNavigation(nextPosition, extend);
}

// Rows moved by a single PageUp/PageDown, i.e. one viewport worth of rows.
function gridPageRowCount(): number {
  const canvasMode = useCanvasGridRows.value;
  const scroller = canvasMode ? canvasScrollerElement() : gridScrollerElement();
  if (!scroller) return 1;
  const rowHeight = gridRowHeight.value;
  if (rowHeight <= 0) return 1;
  return Math.max(1, Math.floor(scroller.clientHeight / rowHeight));
}

// Direction-based absolute movement for Home/End/PageUp/PageDown, including their Ctrl combinations.
// Transpose mode is handled by a dedicated branch in onGridKeydown, so this always assumes the normal grid.
// When extend is true (Shift combinations) the anchor stays put and only the focus moves, growing the range.
function navigateSelectedCell(direction: DataGridNavigationDirection, extend = false): boolean {
  // While extending, move from the focus end of the range; fall back to the range start for a single selection.
  const position = dataGridNavigationOrigin(currentSelectedCellPosition(), selectionFocus.value, extend);
  if (!position || editingCell.value || displayRowCount.value === 0 || visibleColumnIndexes.value.length === 0) return false;
  const nextPosition = navigateDataGridCell(position, direction, {
    rowCount: displayRowCount.value,
    visibleColumnCount: visibleColumnIndexes.value.length,
    pageRowCount: gridPageRowCount(),
  });
  if (!nextPosition) return false;
  // docHome/docEnd must reach the very start/end of the grid even if the target row is already visible, so "nearest" is not used.
  const block: DataGridScrollAlignment = direction === "docHome" ? "start" : direction === "docEnd" ? "end" : "nearest";
  const previousPageRowIndex = direction === "pageUp" || direction === "pageDown" ? position.rowIndex : undefined;
  return applyCellNavigation(nextPosition, extend, block, previousPageRowIndex);
}

function editSelectedCell(initialValue?: string): boolean {
  const position = currentSelectedCellPosition();
  if (!position || editingCell.value) return false;
  const item = displayItemAt(position.rowIndex);
  const actualColIndex = actualColumnIndex(position.colIndex);
  if (!item || !canEditCellItem(item, actualColIndex)) return false;
  void startCellEdit(item.id, actualColIndex, false, initialValue);
  return true;
}

function selectedOrCurrentRowIds(): number[] {
  const affected = affectedRowIds();
  if (affected.length > 0) return affected;
  const position = currentSelectedCellPosition();
  if (!position) return [];
  const item = displayItemAt(position.rowIndex);
  return item ? [item.id] : [];
}

function fillFromFirstSelectedCell(): boolean {
  if (hasRowSelection.value || hasColumnSelection.value || selectedCellCount.value < 2 || !effectiveEditable.value) return false;
  // A cell selection must never fall through to cloning its rows.
  if (isSelectingAll.value || isSaving.value || isTransposeMode.value) return true;

  const source = firstSelectedCellPosition();
  if (!source) return true;
  const item = displayItemAt(source.rowIndex);
  const columnIndex = actualColumnIndex(source.colIndex);
  if (!item || item.isDraft || item.isDeleted || isLargeValuePreview(item, columnIndex) || isPendingDecode(item, columnIndex)) return true;

  const value = item.data[columnIndex];
  if (value === undefined) return true;
  const isNull = gridDetailIsNullValue(value);
  if (!isNull && isBinaryCellColumnType(allColumnTypes.value[columnIndex])) return true;
  fillSelectionWithValue(isNull ? null : gridDetailRawValue(value), { preserveEmptyString: true, skipCell: source });
  return true;
}

function copyCurrentRow(): boolean {
  if (!canInsertRows.value) return false;
  const rowIds = selectedOrCurrentRowIds().filter((rowId) => !getRowItem(rowId)?.isDraft);
  if (rowIds.length === 0) return false;
  if (rowIds.length === 1) {
    void cloneRow(rowIds[0]);
    return true;
  }
  void cloneRows(rowIds);
  return true;
}

function deleteCurrentRow(): boolean {
  const rowIds = selectedOrCurrentRowIds();
  if (rowIds.length === 0) return false;

  const targetRowIds = deletableRowIds(rowIds);
  if (targetRowIds.length === 0) return false;
  if (targetRowIds.length === 1) {
    requestDeleteRow(targetRowIds[0]);
    return true;
  }
  requestDeleteRows(targetRowIds);
  return true;
}

function currentIoTDBTimestampEditValue(): CellValue | undefined {
  const cell = editingCell.value;
  if (!cell || !isIoTDBTimestampColumn(cell.col)) return undefined;
  const columnType = props.result.column_types?.[cell.col] ?? tableColumnForGridColumn(cell.col)?.data_type;
  return parseIoTDBTimestampEditorValue(editValue.value, resolvedDatabaseType.value, columnType, resolvedConnectionConfig.value?.url_params);
}

function commitGridEdit(value?: CellValue) {
  if (value === undefined) value = currentIoTDBTimestampEditValue();
  if (commitInlineBulkEdit(value)) return;
  void commitEditAndMaybeAutoSave(value === undefined ? undefined : { explicitValue: value }).finally(() =>
    nextTick(() => {
      // A click outside the grid (SQL editor, WHERE bar, toolbar) already moved focus on
      // purpose. Only pull it back when the grid still owns it, otherwise the element the
      // user just clicked loses the caret and swallows the following keystroke (#9383).
      if (shouldRestoreDataGridFocusAfterEditCommit(gridRef.value, document.activeElement)) gridRef.value?.focus({ preventScroll: true });
    }),
  );
}

function commitInlineBulkEdit(value?: CellValue): boolean {
  if (!inlineBulkEditActive.value) return false;
  inlineBulkEditActive.value = false;
  const nextValue = value === undefined ? editValue.value : value === null ? null : String(value);
  cancelEdit();
  fillSelectionWithValue(nextValue, { emptyStringAsNull: true });
  nextTick(() => {
    if (shouldRestoreDataGridFocusAfterEditCommit(gridRef.value, document.activeElement)) gridRef.value?.focus({ preventScroll: true });
  });
  return true;
}

function commitBooleanGridEdit(value?: string | null) {
  if (value === undefined) {
    commitGridEdit();
    return;
  }
  const parsedValue = parseBooleanCellEditorValue(value);
  if (parsedValue === undefined) {
    commitGridEdit();
    return;
  }
  commitGridEdit(parsedValue);
}

async function commitEditFromCellBlur() {
  const timestamp = currentIoTDBTimestampEditValue();
  if (commitInlineBulkEdit(timestamp)) return;
  const target = pendingQuickEntryDraftCellFocus.value;
  pendingQuickEntryDraftCellFocus.value = null;
  const timestampOptions = timestamp === undefined ? {} : { explicitValue: timestamp };
  if (target && editingCell.value?.rowId === quickEntryDraftRowId && target.rowId === quickEntryDraftRowId) {
    await commitEditFromBlur({ ...timestampOptions, promoteDraft: false });
    nextTick(() => {
      const item = getRowItem(target.rowId);
      if (item && canEditCellItem(item, target.col)) void startCellEdit(target.rowId, target.col, false);
    });
    return;
  }
  await commitEditFromBlur(timestampOptions);
}

function onRowNumberMouseDown(item: RowItem, event: MouseEvent) {
  beginRowSelection(item.displayIndex, item.id, event);
  batchAppendPasteRowId.value = item.isNew || item.isDraft ? item.id : null;
}

function prepareDataCellMouseDown(item: RowItem, actualColIdx: number) {
  batchAppendPasteRowId.value = null;
  const editing = editingCell.value;
  if (editing?.rowId === quickEntryDraftRowId && item.isDraft && item.id === quickEntryDraftRowId && editing.col !== actualColIdx) {
    pendingQuickEntryDraftCellFocus.value = {
      rowId: item.id,
      col: actualColIdx,
    };
  } else {
    pendingQuickEntryDraftCellFocus.value = null;
    if (editing && (editing.rowId !== item.id || editing.col !== actualColIdx)) {
      void commitEditFromCellBlur();
    }
  }
}

function prepareTransposeCellMouseDown(rowIndex: number, actualColIdx: number) {
  const item = displayItemAt(rowIndex);
  if (item) prepareDataCellMouseDown(item, actualColIdx);
}

function canSaveGridChangesFromShortcut() {
  return saveToolbarState.value.showActions && !saveToolbarState.value.actionsDisabled;
}

async function saveGridChangesFromShortcut() {
  if (!canSaveGridChangesFromShortcut()) return false;
  await onToolbarCommit();
  return true;
}

/// datetime/date/time 单元格编辑器会吃掉自身按键，保存快捷键由它转发成 save 事件后在这里补上保存（#10515）。
async function onTemporalCellEditorSave() {
  await nextTick();
  if (await saveGridChangesFromShortcut()) {
    gridRef.value?.focus({ preventScroll: true });
  }
}

const cellEditCompositionActive = ref(false);

async function onCellEditKeydown(event: KeyboardEvent) {
  // The composition guard must also cover the save-shortcut and inline bulk
  // edit branches below: they run before the delegation to onEditKeydown and
  // reuse the same cell edit input, so an IME Enter would otherwise commit
  // the bulk fill (#12470).
  if (isAiPromptImeCompositionEvent(event, cellEditCompositionActive.value)) return;
  if (isSaveShortcut(event, settingsStore.editorSettings.shortcuts)) {
    event.preventDefault();
    event.stopPropagation();
    if (!commitInlineBulkEdit(currentIoTDBTimestampEditValue())) commitEdit();
    await nextTick();
    if (await saveGridChangesFromShortcut()) {
      gridRef.value?.focus({ preventScroll: true });
    }
    return;
  }
  if (inlineBulkEditActive.value) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitInlineBulkEdit(currentIoTDBTimestampEditValue());
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      inlineBulkEditActive.value = false;
      cancelEdit();
    }
    return;
  }
  if (handleTextInputCaseShortcut(event, settingsStore.editorSettings.shortcuts)) return;
  onEditKeydown(event, cellEditCompositionActive.value);
}

function undoGridChange(): boolean {
  if (editingCell.value || !canUndoPendingChange.value) return false;
  undoPendingChange();
  return true;
}

function redoGridChange(): boolean {
  if (editingCell.value || !canRedoPendingChange.value) return false;
  redoPendingChange();
  return true;
}

function openCellDetailSearch(): boolean {
  return getDetailEditor()?.openSearch() || cellDetailPanelRef.value?.openSearch() || false;
}

// #11634：光标停在当前显示的最后一行时，再按一次下键 = 「新增行」（固定追加到结果末尾，
// 不跟随工具栏的插入位置设置）。只有「本来就会被 clamp 成空操作」的那次下键会走到这里，
// 所以已有的移动语义（含 Shift 扩展、转置、多格选区）完全不受影响。
function addRowFromArrowDown(): boolean {
  // gridClipboardActive 与 insertRows → prepareGridRows 的准入条件保持一致：网格非活动（KeepAlive 隐藏）
  // 时不消费按键，避免出现「吃掉了下键却没有新增」的情况。
  if (!canInsertRows.value || isSaving.value || isConditionalUpdateActive.value || rowPreparationController || !gridClipboardActive) return false;
  if (isTransposeMode.value || editingCell.value) return false;
  if (hasRowSelection.value || hasColumnSelection.value || selectedCellCount.value !== 1) return false;
  const position = currentSelectedCellPosition();
  if (!position || position.rowIndex !== displayRowCount.value - 1) return false;
  // 快速录入的草稿行本身就在末尾，它已经是「待录入行」；再加一行会凭空多出第二个空行。
  // 注意：草稿行不进 selectedCellCount（useDataGridSelection 的计数语义会跳过 draft 行），
  // 所以上面「单格选中」的条件通常已经拦住了它；这里保留一次显式判定作为第二道保险，
  // 避免将来放宽选择语义后下键突然在草稿行上追加 pending 行。
  if (displayItemAt(position.rowIndex)?.isDraft) return false;
  void insertRows(1, "end");
  return true;
}

// #11634：网格焦点下的 Esc（单元格编辑器内的 Esc 由 cancelEdit 处理，两段式）。
// 顺序对齐 DBeaver 的 ESC = Reset cell changes：先撤掉「刚新增且从未写入」的整行，
// 再把单格的待保存改动回退为原值。多格 / 整行 / 整列选区不参与：一次 Esc 不应抹掉一整片改动。
function cancelPendingRowOrRestoreCell(): boolean {
  if (isTransposeMode.value || editingCell.value || !effectiveEditable.value) return false;
  // 保存进行中不得改动待提交状态：这一轮保存的快照已经捕获了当前值，此刻回退只会让用户以为
  // 改动被撤销，数据库仍会写入（同层的 stageCellReplacements / rowPreparationIsCurrent 都做了
  // 同样的 !isSaving 门槛）。
  if (isSaving.value) return false;
  if (hasRowSelection.value || hasColumnSelection.value || selectedCellCount.value !== 1) return false;
  const position = currentSelectedCellPosition();
  if (!position) return false;
  const item = displayItemAt(position.rowIndex);
  if (!item || item.isDeleted) return false;
  if (cancelUntouchedPendingRow(item.id)) return true;
  return restoreCellValue(item.id, actualColumnIndex(position.colIndex));
}

function handleGridDetailShortcut(event: KeyboardEvent): boolean {
  if (event.target !== gridRef.value || event.isComposing || event.repeat || editingCell.value || hasColumnSelection.value) return false;

  const shortcuts = settingsStore.editorSettings.shortcuts;
  const position = currentSelectedCellPosition();
  if (matchesShortcut(event, shortcuts.openCellDetails)) {
    if (!position || selectedCellCount.value !== 1 || hasRowSelection.value) return false;
    const columnIndex = actualColumnIndex(position.colIndex);
    if (!displayItemAt(position.rowIndex) || props.result.columns[columnIndex] === undefined) return false;
    openPreferredCellDetails(position.rowIndex, columnIndex);
  } else if (matchesShortcut(event, shortcuts.openRowDetails)) {
    let row: RowItem | undefined;
    if (hasRowSelection.value) {
      if (selectedRowIds.value.size !== 1) return false;
      const rowId = selectedRowIds.value.values().next().value;
      if (rowId !== undefined) row = getRowItem(rowId);
    } else if (position && selectedCellCount.value === 1) {
      row = displayItemAt(position.rowIndex);
    }
    if (!row) return false;
    openRowDetailDialog(row.id);
  } else {
    return false;
  }

  event.preventDefault();
  event.stopPropagation();
  return true;
}

function onGridKeydown(event: KeyboardEvent) {
  clearResultCellHoverPreview();
  // Grid actions claim their key synchronously, including those that continue asynchronously.
  const action = handleGridActionKeydown(event);
  handleGridFindShortcut(event);
  return action;
}

async function handleGridActionKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented) return;

  if (pendingPasteAsNewRows.value) {
    if (event.key === "Escape" || (!event.ctrlKey && !event.metaKey && !["Shift", "Alt"].includes(event.key))) {
      pendingPasteAsNewRows.value = null;
    }
  }

  const target = event.target;
  if (event.key === "Escape" && !event.isComposing && cellDetailPanelActive.value && target instanceof Element && (target === gridRef.value || target.closest("[data-cell-detail-panel]"))) {
    if (escapeCellDetails(target === gridRef.value)) {
      event.preventDefault();
      event.stopPropagation();
    }
    return;
  }

  if (isFocusWhereShortcut(event, settingsStore.editorSettings.shortcuts) && focusWhere()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  const targetAllowsNativeClipboard = eventTargetAllowsNativeClipboard(event);
  if (!targetAllowsNativeClipboard && props.context === "table-data" && isEditTableStructureShortcut(event, settingsStore.editorSettings.shortcuts) && openTableStructureEditor("columns")) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!targetAllowsNativeClipboard && isGoToColumnShortcut(event, settingsStore.editorSettings.shortcuts) && openGoToColumn()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!targetAllowsNativeClipboard && handleGridPaginationShortcut(event)) return;
  if (isModRShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    await onToolbarRefresh();
    return;
  }
  if (targetAllowsNativeClipboard || (event.target instanceof Element && Boolean(event.target.closest("[data-grid-filter-workbench], [data-grid-text-filter-workbench]")))) return;
  if (handleGridDetailShortcut(event)) return;
  if (target === gridRef.value && props.context === "table-data" && !editingCell.value && !isTransposeMode.value) {
    const shortcuts = settingsStore.editorSettings.shortcuts;
    const direction = matchesShortcut(event, shortcuts.selectNextGridColumn) ? 1 : matchesShortcut(event, shortcuts.selectPreviousGridColumn) ? -1 : 0;
    if (direction) {
      if (selectAdjacentGridColumn(direction)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
    const handled = event.shiftKey ? redoGridChange() : undoGridChange();
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
    return;
  }
  if (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "y") {
    if (redoGridChange()) {
      event.preventDefault();
      event.stopPropagation();
    }
    return;
  }
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "n") {
    if (effectiveEditable.value && hasDataGridInsertTarget.value && canInsertRows.value) {
      event.preventDefault();
      event.stopPropagation();
      addRow();
    }
    return;
  }
  if (isSaveShortcut(event, settingsStore.editorSettings.shortcuts)) {
    if (canSaveGridChangesFromShortcut()) {
      event.preventDefault();
      event.stopPropagation();
      await saveGridChangesFromShortcut();
    }
    return;
  }
  if (isCopyCurrentRowShortcut(event, settingsStore.editorSettings.shortcuts) && (fillFromFirstSelectedCell() || copyCurrentRow())) {
    event.preventDefault();
    return;
  }
  const isBareDelete = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key === "Delete" || event.key === "Backspace");
  if (isBareDelete) {
    if (hasRowSelection.value && selectedRowCount.value > 0) {
      if (deleteCurrentRow()) {
        event.preventDefault();
      }
      return;
    }
    if (hasCellSelection.value || hasColumnSelection.value || !!selectedRange.value || selectedCellCount.value > 0 || !!currentSelectedCellPosition()) {
      event.preventDefault();
      setSelectionNull();
      return;
    }
  } else if (isDeleteCurrentRowShortcut(event, settingsStore.editorSettings.shortcuts)) {
    if (deleteCurrentRow()) {
      event.preventDefault();
      return;
    }
  }
  if (isToggleTransposeShortcut(event, settingsStore.editorSettings.shortcuts) && toggleKeyboardTranspose()) {
    event.preventDefault();
    return;
  }
  if (isTransposeMode.value) {
    if (transposeCanBrowseSingleRecord.value && !editingCell.value && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      transposeNav(event.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (event.key === "ArrowUp" && moveSelectedCell(0, -1, event.shiftKey)) {
      event.preventDefault();
      return;
    }
    if (event.key === "ArrowDown" && moveSelectedCell(0, 1, event.shiftKey)) {
      event.preventDefault();
      return;
    }
    if (event.key === "ArrowLeft" && (moveSelectedCell(-1, 0, event.shiftKey) || moveTransposeRecordSelection(-1))) {
      event.preventDefault();
      return;
    }
    if (event.key === "ArrowRight" && (moveSelectedCell(1, 0, event.shiftKey) || moveTransposeRecordSelection(1))) {
      event.preventDefault();
      return;
    }
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
      event.preventDefault();
      return;
    }
  }
  // 两者都只在该按键本来是空操作/无绑定时才消费（下键在最后一行被 clamp；Esc 在网格上原本无绑定），
  // 因此不会与上面的可配置快捷键、转置分支以及下面的常规移动产生竞争。
  if (event.key === "ArrowDown" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && addRowFromArrowDown()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key === "Escape" && cancelPendingRowOrRestoreCell()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key === "ArrowUp" && moveSelectedCell(-1, 0, event.shiftKey)) {
    event.preventDefault();
    return;
  }
  if (event.key === "ArrowDown" && moveSelectedCell(1, 0, event.shiftKey)) {
    event.preventDefault();
    return;
  }
  if (event.key === "ArrowLeft" && moveSelectedCell(0, -1, event.shiftKey)) {
    event.preventDefault();
    return;
  }
  if (event.key === "ArrowRight" && moveSelectedCell(0, 1, event.shiftKey)) {
    event.preventDefault();
    return;
  }
  // Home / End / Ctrl+Home / Ctrl+End: transpose mode is served by the dedicated branch above,
  // so these only apply to the normal grid.
  if (!isTransposeMode.value && (event.key === "Home" || event.key === "End")) {
    const docJump = event.metaKey || event.ctrlKey;
    const direction: DataGridNavigationDirection = event.key === "Home" ? (docJump ? "docHome" : "home") : docJump ? "docEnd" : "end";
    if (navigateSelectedCell(direction, event.shiftKey)) {
      event.preventDefault();
      return;
    }
  }
  if (!isTransposeMode.value && event.key === "PageUp" && navigateSelectedCell("pageUp", event.shiftKey)) {
    event.preventDefault();
    return;
  }
  if (!isTransposeMode.value && event.key === "PageDown" && navigateSelectedCell("pageDown", event.shiftKey)) {
    event.preventDefault();
    return;
  }
  const inlineBulkEditValue = dataGridInlineBulkEditValue(event, selectedCellCount.value);
  if (inlineBulkEditValue !== undefined && beginInlineBulkEdit(inlineBulkEditValue)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const directCellEditValue = dataGridDirectCellEditValue(event);
  if (directCellEditValue !== undefined && editSelectedCell(directCellEditValue)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const editCellShortcut = event.keyCode !== 229 && isEditCellShortcut(event, settingsStore.editorSettings.shortcuts);
  if ((editCellShortcut || isDataGridPlainEditEnter(event)) && editSelectedCell()) {
    event.preventDefault();
    return;
  }
  if (clipboardShortcut(event, "c")) {
    if (!hasCellSelection.value && !hasRowSelection.value) return;
    event.preventDefault();
    await copyWithPreference(selectedCopyPreference.value, undefined, currentGridClipboardGuard());
    return;
  }
  if (clipboardShortcut(event, "a")) {
    const intent = claimDataGridSelectAll(event, gridSurfaceBusy.value, hasData.value);
    if (intent !== "select") return;
    selectAllCells();
    return;
  }
  if (clipboardShortcut(event, "x")) {
    if (!effectiveEditable.value || !selectedRange.value) return;
    event.preventDefault();
    await cutSelection();
    return;
  }
  if (clipboardShortcut(event, "v")) {
    // While the grid waits for a real paste (runtimes without the Web Clipboard
    // API, issue #15158), leave the shortcut alone so the browser performs the
    // default paste and the `paste` event reaches onGridPaste.
    if (pendingPasteAsNewRows.value) return;
    const intent = claimDataGridPaste(event, effectiveEditable.value, !!selectedRange.value || hasColumnSelection.value || canAppendPastedRows());
    if (intent === "native") return;
    // A focused grid owns the shortcut even when read-only; otherwise the webview may paste into the previously focused SQL editor.
    if (intent === "block") return;
    pasteClipboardIntoSelection().catch((e) => toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000));
    return;
  }
}

function releaseGridKeyboardOwnership() {
  gridOwnsKeyboardAfterSelection = false;
  gridPassiveFocusTarget = null;
  gridKeyboardNavigationPending = false;
}

function releaseGridKeyboardOwnershipOnOutsideMouseDown(event: MouseEvent) {
  const root = gridRef.value;
  if (!root || !(event.target instanceof Node) || !root.contains(event.target)) releaseGridKeyboardOwnership();
}

function releaseGridKeyboardOwnershipOnOutsideFocusIn(event: FocusEvent) {
  const root = gridRef.value;
  if (root && event.target instanceof Node && root.contains(event.target)) {
    gridKeyboardNavigationPending = false;
    return;
  }
  if (!gridOwnsKeyboardAfterSelection) return;
  if (gridKeyboardNavigationPending || event.target !== gridPassiveFocusTarget) releaseGridKeyboardOwnership();
}

function forwardSelectedGridKeyboardInput(event: KeyboardEvent) {
  if (gridOwnsKeyboardAfterSelection && dataGridDirectCellEditValue(event) === undefined) gridKeyboardNavigationPending = true;
  const root = gridRef.value;
  if (!gridOwnsKeyboardAfterSelection || event.defaultPrevented || !dataGridIsActive || !root || !currentSelectedCellPosition()) return;
  if (event.target instanceof Node && root.contains(event.target)) return;
  if (dataGridDirectCellEditValue(event) === undefined) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  root.focus({ preventScroll: true });
  const forwarded = new KeyboardEvent("keydown", {
    key: event.key,
    code: event.code,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    repeat: event.repeat,
    isComposing: event.isComposing,
    bubbles: true,
    cancelable: true,
  });
  root.dispatchEvent(forwarded);
}

function preventDuplicateSqlTextInput(event: InputEvent) {
  const root = gridRef.value;
  if (!gridOwnsKeyboardAfterSelection || event.inputType !== "insertText" || !root || !currentSelectedCellPosition()) return;
  if (event.target instanceof Node && root.contains(event.target)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

if (typeof document !== "undefined") {
  document.addEventListener("mousedown", releaseGridKeyboardOwnershipOnOutsideMouseDown, true);
  document.addEventListener("focusin", releaseGridKeyboardOwnershipOnOutsideFocusIn, true);
  document.addEventListener("keydown", forwardSelectedGridKeyboardInput, true);
  document.addEventListener("beforeinput", preventDuplicateSqlTextInput, true);
  dataGridRuntimeScope.addCleanup(() => {
    releaseGridKeyboardOwnership();
    document.removeEventListener("mousedown", releaseGridKeyboardOwnershipOnOutsideMouseDown, true);
    document.removeEventListener("focusin", releaseGridKeyboardOwnershipOnOutsideFocusIn, true);
    document.removeEventListener("keydown", forwardSelectedGridKeyboardInput, true);
    document.removeEventListener("beforeinput", preventDuplicateSqlTextInput, true);
  });
}

function detailClipboardText(detail: DataGridCellDetail): string {
  if (usesMongoDocumentGridValues.value) {
    const documentGridText = mongoDocumentGridClipboardText(detail.value);
    if (documentGridText !== undefined) return documentGridText;
  }
  if (detail.value === null) return "";
  const binaryText = binaryCellClipboardText(detail.value, detail.type, resolvedDatabaseType.value);
  if (binaryText !== null) return binaryText;
  if (isBinaryCellTextEditable(detail.type, resolvedDatabaseType.value)) return binaryCellUtf8Text(detail.value, detail.type, resolvedDatabaseType.value) ?? displayCellValue(detail.value);
  return displayCellValue(detail.value);
}

// Row/column detail copy payloads must carry external values: the collection
// grid's BSON null marker is restored to a real null instead of leaking the
// internal sentinel into clipboard JSON/TSV.
function gridDetailExternalValue(value: CellValue): CellValue {
  return usesMongoDocumentGridValues.value ? mongoDocumentGridExternalValue(value) : value;
}

async function copyDetailValue() {
  const initialDetail = activeCellDetail.value;
  if (!initialDetail || !(await hydrateLargeValueCell(initialDetail.rowId, initialDetail.colIndex))) return;
  const detail = activeCellDetail.value;
  if (!detail) return;
  copyText(detailClipboardText(detail));
}

async function copyDetailFormattedJson() {
  const initialDetail = activeCellDetail.value;
  if (!initialDetail || !(await hydrateLargeValueCell(initialDetail.rowId, initialDetail.colIndex))) return;
  const detail = activeCellDetail.value;
  if (!detail?.formattedJson) return;
  copyText(detail.formattedJson);
}

async function copyDetailCurrentValue() {
  if (sideDetailJsonView.value && activeCellDetail.value?.formattedJson) {
    await copyDetailFormattedJson();
  } else {
    await copyDetailValue();
  }
}

function copyDetailColumnName() {
  if (!activeCellDetail.value) return;
  copyText(activeCellDetail.value.column);
}

function canDownloadDetailBinaryValue(detail: DataGridCellDetail | null): boolean {
  if (!detail) return false;
  const item = getRowItem(detail.rowId);
  return (resolvedDatabaseType.value !== "tdengine" && isLargeValuePreview(item, detail.colIndex) && isBinaryCellColumnType(detail.type)) || canDownloadBinaryCellValue(detail.value, detail.type, resolvedDatabaseType.value);
}

function canImportDetailBinaryValue(detail: DataGridCellDetail | null): boolean {
  return !!detail?.isEditable && canImportBinaryCellFile(resolvedDatabaseType.value, detail.type);
}

async function importDetailBinaryValue(detail: DataGridCellDetail | null) {
  if (!detail || !canImportDetailBinaryValue(detail)) return;
  try {
    const bytes = await openBinaryCellFile();
    if (!bytes || !(await hydrateLargeValueCell(detail.rowId, detail.colIndex))) return;
    const value = binaryCellBytesToHexValue(bytes);
    applyCellValue(detail.rowId, detail.colIndex, value, { binaryFileImport: true });
    if (activeCellDetail.value?.rowId === detail.rowId && activeCellDetail.value.colIndex === detail.colIndex) {
      detailEditValue.value = value;
      detailEditOriginalValue.value = value;
      syncEditorFromDetailEdit();
      detailCell.value = detailCell.value ? { ...detailCell.value } : null;
    }
    toast(t("grid.binaryImportApplied", { count: bytes.length }));
  } catch (e: any) {
    if (e instanceof BinaryCellImportTooLargeError) {
      toast(
        t("grid.binaryImportTooLarge", {
          size: formatBinaryCellByteSize(e.bytes),
          limit: formatBinaryCellByteSize(e.limit),
        }),
        5000,
      );
      return;
    }
    toast(t("grid.binaryImportFailed", { message: e?.message || String(e) }), 5000);
  }
}

function canQuickDownloadCellValue(rowIndex: number, columnIndex: number): boolean {
  return canDownloadDetailBinaryValue(cellDetailFor(rowIndex, columnIndex));
}

function cellExternalUrlFor(rowIndex: number, columnIndex: number): string | null {
  return cellExternalUrl(displayItemAt(rowIndex)?.data[columnIndex]);
}

function canOpenCellExternalUrl(rowIndex: number, columnIndex: number): boolean {
  return cellExternalUrlFor(rowIndex, columnIndex) !== null;
}

async function openCellExternalUrl(rowIndex: number, columnIndex: number) {
  const url = cellExternalUrlFor(rowIndex, columnIndex);
  if (!url) return;
  try {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function downloadCellBinaryValue(rowIndex: number, columnIndex: number, mode: BinaryCellDownloadMode) {
  void downloadDetailBinaryValue(cellDetailFor(rowIndex, columnIndex), mode);
}

async function downloadDetailBinaryValue(detail: DataGridCellDetail | null, mode: BinaryCellDownloadMode, snapshotTarget?: LargeValueSnapshotDownloadTarget) {
  if (snapshotTarget && !largeValueRuntimeInstance.isSnapshotDownloadTargetCurrent(snapshotTarget)) return;
  if (!detail || !canDownloadDetailBinaryValue(detail)) return;
  try {
    const sourceResult = props.result;
    if (snapshotTarget || largeValueRuntimeInstance.snapshotReference(getRowItem(detail.rowId), detail.colIndex)) {
      const target = snapshotTarget ?? largeValueRuntimeInstance.captureSnapshotDownloadTarget(detail.rowId, detail.colIndex);
      if (!target) throw new Error("LOB snapshot is unavailable");
      if (!largeValueRuntimeInstance.isSnapshotDownloadTargetCurrent(target)) return;
      const extension = mode === "binary" ? binaryCellDownloadPayload(detail.value, mode, detail.type, resolvedDatabaseType.value).extension : "txt";
      const fileName = binaryCellDownloadFileName({ column: detail.column, rowNumber: detail.rowNumber, mode, extension });
      const path = isTauriRuntime() ? await promptExportSavePath({ defaultFileName: fileName, filters: [{ name: "LOB", extensions: [extension] }] }) : fileName;
      if (!path || !largeValueRuntimeInstance.isSnapshotDownloadTargetCurrent(target)) return;
      await largeValueRuntimeInstance.downloadSnapshotTarget(target, path, mode);
      toast(isTauriRuntime() ? t("grid.downloadSaved", { path }) : t("grid.downloadStarted", { fileName }));
      return;
    }
    if (!(await hydrateLargeValueCell(detail.rowId, detail.colIndex))) return;
    if (props.result !== sourceResult) return;
    const resolvedDetail = cellDetailFor(displayRowIndexById(detail.rowId), detail.colIndex);
    if (!resolvedDetail) return;
    const payload = binaryCellDownloadPayload(resolvedDetail.value, mode, resolvedDetail.type, resolvedDatabaseType.value);
    const fileName = binaryCellDownloadFileName({
      column: resolvedDetail.column,
      rowNumber: resolvedDetail.rowNumber,
      mode,
      extension: payload.extension,
    });
    const result = await downloadBinaryCellPayload(payload, fileName);
    if (result.kind === "saved" && result.path) {
      toast(t("grid.downloadSaved", { path: result.path }));
    } else if (result.kind === "browser-download") {
      toast(t("grid.downloadStarted", { fileName: result.fileName ?? fileName }));
    }
  } catch (e: any) {
    toast(t("grid.exportFailed", { message: e?.message || String(e) }), 5000);
  }
}

function binaryTextPreviewItem(detail: DataGridCellDetail | null): CellMenuItem | null {
  if (!detail || (detail.isNull ?? detail.value === null) || !isBinaryCellColumnType(detail.type)) return null;
  const sourceResult = props.result;
  return {
    cellMenuActionId: "binaryText",
    label: t("grid.binaryTextPreview"),
    icon: Code2,
    action: () => {
      if (props.result === sourceResult) binaryTextPreviewDetail.value = detail;
    },
  };
}

function binaryDownloadSubmenu(detail: DataGridCellDetail | null): CellMenuItem | null {
  const sourceResult = props.result;
  const snapshotTarget = detail ? largeValueRuntimeInstance.captureSnapshotDownloadTarget(detail.rowId, detail.colIndex) : undefined;
  if (detail && largeValueRuntimeInstance.snapshotReference(getRowItem(detail.rowId), detail.colIndex) && !isBinaryCellColumnType(detail.type)) {
    return {
      cellMenuActionId: "downloadSnapshot",
      label: t("grid.downloadSnapshotValue"),
      icon: Download,
      action: async () => {
        if (!snapshotTarget || !largeValueRuntimeInstance.isSnapshotDownloadTargetCurrent(snapshotTarget)) return;
        const defaultFileName = `lob-row-${detail.rowNumber}.txt`;
        const path = isTauriRuntime() ? await promptExportSavePath({ defaultFileName, filters: [{ name: "Text", extensions: ["txt"] }] }) : defaultFileName;
        if (!path || !largeValueRuntimeInstance.isSnapshotDownloadTargetCurrent(snapshotTarget)) return;
        try {
          await largeValueRuntimeInstance.downloadSnapshotTarget(snapshotTarget, path);
          toast(isTauriRuntime() ? t("grid.downloadSaved", { path }) : t("grid.downloadStarted", { fileName: defaultFileName }));
        } catch (error) {
          reportLargeValueLoadError(error);
        }
      },
    };
  }
  if (!canDownloadDetailBinaryValue(detail)) return null;
  return {
    cellMenuActionId: "downloadValue",
    label: t("grid.downloadBinaryValue"),
    icon: Download,
    children: BINARY_CELL_DOWNLOAD_MODES.map((mode) => ({
      label: t(`grid.binaryDownload.${mode}`),
      action: () => {
        if (props.result !== sourceResult) return;
        return downloadDetailBinaryValue(detail, mode, snapshotTarget);
      },
    })),
  };
}

// Shown only while a SQL value codec plugin is installed; nothing reaches a plugin until the user decodes in the dialog.
function pluginDecodeItem(detail: DataGridCellDetail | null): CellMenuItem | null {
  const cell = contextCell.value;
  if (!detail || !cell || cell.col < 0 || sqlPluginCodecs.value.length === 0) return null;
  const isNull = detail.isNull ?? detail.value === null;
  return {
    cellMenuActionId: "pluginDecode",
    label: t("grid.pluginDecode"),
    icon: LockOpen,
    // Numeric columns cannot hold a ciphertext; drivers may deliver them as strings, so check the column type too.
    disabled: isNull || typeof detail.value === "number" || typeof detail.value === "boolean" || isNumericColumnType(detail.type),
    action: () => {
      openCellDetailDialog(cell.rowIndex, cell.col);
      cellDetailPluginDecodeRequest.value = { id: ++cellDetailPluginDecodeRequestId, identity: `${detail.rowId}:${detail.colIndex}` };
    },
  };
}

function binaryImportItem(detail: DataGridCellDetail | null): CellMenuItem | null {
  if (!canImportDetailBinaryValue(detail)) return null;
  return {
    cellMenuActionId: "binaryImport",
    label: t("grid.importBinaryValue"),
    icon: FileUp,
    action: () => {
      void importDetailBinaryValue(detail);
    },
  };
}

async function copyDetailSqlCondition() {
  if (!canCopyPreparedDetailSqlCondition()) return;
  copyText(detailSqlConditionCopy.value.text);
}

async function openDialogCellInSidePanel() {
  const detail = dialogCellDetail.value;
  if (!detail) return;
  showCellDetails(detail.rowNumber - 1, detail.colIndex, "details");
  cellDetailDialogOpen.value = false;
  await nextTick();
  if (detail.isEditable) await startDetailEdit();
}

async function resolvedRowDetailForCopy() {
  if (rowDetailDialogRowId.value === null) return null;
  const item = getRowItem(rowDetailDialogRowId.value);
  if (!item) return null;
  const resolved = await resolveLargeValueCells([item.id], visibleColumnIndexes.value);
  const data = [...item.data];
  for (const [columnIndex, value] of resolved.get(item.id) ?? []) data[columnIndex] = value;
  return buildDataGridRowDetail({
    rowIndex: item.displayIndex,
    rowId: item.id,
    row: data,
    columns: props.result.columns,
    columnIndexes: visibleColumnIndexes.value,
    typeByColumn: columnTypeMap.value,
    resultColumnTypes: props.result.column_types,
    commentByColumn: columnCommentMap.value,
    displayValue: (value, index) => formatCellCached(value, index),
    isEditableColumn: (columnIndex) => canEditGridCellDetail({ canEditCell: canEditCellItem(item, columnIndex), isDraft: !!item.isDraft }),
  });
}

async function resolvedColumnDetailForCopy() {
  if (columnDetailDialogColumnIndex.value === null) return null;
  const columnIndex = columnDetailDialogColumnIndex.value;
  const items = displayItems.value.filter((item) => !item.isDraft);
  const resolved = await resolveLargeValueCells(
    items.map((item) => item.id),
    [columnIndex],
  );
  return buildDataGridColumnDetail({
    rows: items.map((item) => {
      const row = [...item.data];
      if (resolved.get(item.id)?.has(columnIndex)) row[columnIndex] = resolved.get(item.id)!.get(columnIndex) ?? null;
      return {
        rowIndex: item.displayIndex,
        rowId: item.id,
        row,
        isEditable: canEditGridCellDetail({ canEditCell: canEditCellItem(item, columnIndex), isDraft: !!item.isDraft }),
      };
    }),
    columns: props.result.columns,
    columnIndex,
    typeByColumn: columnTypeMap.value,
    resultColumnTypes: props.result.column_types,
    commentByColumn: columnCommentMap.value,
    displayValue: (value, index) => formatCellCached(value, index),
  });
}

async function copyRowDetailJson() {
  try {
    const detail = await resolvedRowDetailForCopy();
    if (!detail) return;
    copyText(dataGridRowDetailJson(detail, undefined, resolvedDatabaseType.value, gridDetailExternalValue));
  } catch (error) {
    reportLargeValueLoadError(error);
  }
}

async function copyRowDetailTsv() {
  try {
    const detail = await resolvedRowDetailForCopy();
    if (!detail) return;
    copyText(dataGridRowDetailTsv(detail, resolvedDatabaseType.value, gridDetailExternalValue));
  } catch (error) {
    reportLargeValueLoadError(error);
  }
}

async function copyRowDetailFieldValue(field: DataGridCellDetail) {
  if (!(await hydrateLargeValueCell(field.rowId, field.colIndex))) return;
  const rowIndex = displayRowIndexById(field.rowId);
  const resolved = rowIndex >= 0 ? cellDetailFor(rowIndex, field.colIndex) : null;
  if (resolved) copyText(detailClipboardText(resolved));
}

async function copyColumnDetailJson() {
  try {
    const detail = await resolvedColumnDetailForCopy();
    if (!detail) return;
    copyText(dataGridColumnDetailJson(detail, resolvedDatabaseType.value, gridDetailExternalValue));
  } catch (error) {
    reportLargeValueLoadError(error);
  }
}

async function copyColumnDetailTsv() {
  try {
    const detail = await resolvedColumnDetailForCopy();
    if (!detail) return;
    copyText(dataGridColumnDetailTsv(detail, resolvedDatabaseType.value, gridDetailExternalValue));
  } catch (error) {
    reportLargeValueLoadError(error);
  }
}

function copyColumnDetailColumnName() {
  const detail = columnDetail.value;
  if (!detail) return;
  copyText(detail.column);
}

async function copyColumnDetailFieldValue(field: DataGridCellDetail) {
  if (!(await hydrateLargeValueCell(field.rowId, field.colIndex))) return;
  const rowIndex = displayRowIndexById(field.rowId);
  const resolved = rowIndex >= 0 ? cellDetailFor(rowIndex, field.colIndex) : null;
  if (resolved) copyText(detailClipboardText(resolved));
}

function captureTransposeSelection() {
  const ids = new Set<number>();
  const addIndex = (index: number) => {
    const row = displayRowModel.value.at(index);
    if (row) ids.add(row.id);
  };
  if (hasRowSelection.value) {
    for (const id of selectedRowIds.value) {
      if (displayRowIndexById(id) >= 0) ids.add(id);
    }
  } else if (hasColumnSelection.value || isSelectingAll.value) {
    // A column selection covers every displayed record.
    transposeSelectedRowIds.value = null;
    return;
  } else if (selectedCellKeys.value.size) {
    for (const key of selectedCellKeys.value) addIndex(Number(key.split(":")[0]));
  } else if (selectedRange.value) {
    for (let index = selectedRange.value.startRow; index <= selectedRange.value.endRow; index++) addIndex(index);
  }
  transposeSelectedRowIds.value = ids.size ? ids : null;
}

function transposeIncludesRow(rowId: number): boolean {
  return !showTranspose.value || multiRowTranspose.value || !transposeSelectedRowIds.value || transposeSelectedRowIds.value.has(rowId);
}

watch(
  showTranspose,
  (open) => {
    if (open) captureTransposeSelection();
    else transposeSelectedRowIds.value = null;
  },
  { flush: "sync" },
);

// Layout positions are dense, while cell operations retain original display indexes.
const transposeScopeRecordIndexes = computed(() => {
  if (!showTranspose.value) return [];
  if (multiRowTranspose.value || !transposeSelectedRowIds.value) return Array.from({ length: displayRowCount.value }, (_, index) => index);
  return selectedRowIdsAsDisplayIndexes(transposeSelectedRowIds.value).sort((a, b) => a - b);
});
const transposeActivePosition = computed(() => transposeScopeRecordIndexes.value.indexOf(transposeRowIndex.value ?? -1));
const transposeCanBrowseSingleRecord = computed(() => !multiRowTranspose.value && transposeSelectedRowIds.value?.size === 1);
const transposeNavigation = computed(() => {
  if (transposeCanBrowseSingleRecord.value) return { index: transposeScopeRecordIndexes.value[0] ?? -1, count: displayRowCount.value };
  return { index: transposeActivePosition.value, count: transposeScopeRecordIndexes.value.length };
});

watch(transposeScopeRecordIndexes, (indexes) => {
  if (!showTranspose.value) return;
  if (!indexes.length) {
    closeTranspose(false);
    return;
  }
  if (!indexes.includes(transposeRowIndex.value ?? -1)) transposeRowIndex.value = indexes[0];
  scrollTransposeRecordIntoView(transposeRowIndex.value!, "nearest");
});

const transposeRecordWidths = ref<number[]>([]);
const transposeManualRecordWidthIndexes = ref(new Set<number>());
const transposeRecordOffsets = computed(() => {
  const offsets = [0];
  for (const index of transposeScopeRecordIndexes.value) {
    offsets.push(offsets[offsets.length - 1] + getTransposeRecordWidth(index));
  }
  return offsets;
});

function calcTransposeRecordWidth(recordIndex: number): number {
  const item = displayItemAt(recordIndex);
  if (!item) return defaultTransposeRecordWidth(columnWidthDensity.value);
  return calculateTransposeRecordWidth(item.data, columnWidthDensity.value);
}

function getTransposeRecordWidth(recordIndex: number): number {
  return transposeRecordWidths.value[recordIndex] ?? defaultTransposeRecordWidth(columnWidthDensity.value);
}

function ensureTransposeRecordWidths(count: number, refresh = false) {
  if (!refresh && transposeRecordWidths.value.length === count) return;
  transposeManualRecordWidthIndexes.value = new Set([...transposeManualRecordWidthIndexes.value].filter((index) => index < count));
  transposeRecordWidths.value = transposeRecordWidthsForDensity({
    records: { length: count, read: (index) => displayItemAt(index)?.data ?? [] },
    density: columnWidthDensity.value,
    previousWidths: transposeRecordWidths.value,
    manualWidthIndexes: transposeManualRecordWidthIndexes.value,
  });
}

const estimatedTransposeRecordWidth = computed(() => averageTransposeRecordWidth(transposeRecordWidths.value, columnWidthDensity.value));

watch([showTranspose, displayRowCount, columnWidthDensity], ([active, count, density], [wasActive, , previousDensity]) => {
  if (!active) return;
  // Auto-sizing reads cell contents. Ordinary grids must never do this work.
  // Manual widths remain in force across density changes.
  ensureTransposeRecordWidths(count, !wasActive || density !== previousDensity);
  nextTick(updateTransposeViewport);
});
const transposePinnedWidthOverride = ref<number | null>(null);
const transposePinnedWidth = computed(
  () =>
    transposePinnedWidthOverride.value ??
    transposeFieldWidth(visibleColumns.value, {
      density: columnWidthDensity.value,
    }),
);
const transposeEndSpacerWidth = computed(() => {
  if (transposeMetadataInInfoColumn.value) return 0;
  if (!transposeScopeRecordIndexes.value.length) return 0;
  return transposeEndAlignmentSpacerWidth({
    viewportWidth: transposeViewportWidth.value,
    pinnedWidth: transposePinnedWidth.value,
    recordsWidth: transposeRecordOffsets.value[transposeRecordOffsets.value.length - 1],
    lastRecordWidth: getTransposeRecordWidth(transposeScopeRecordIndexes.value[transposeScopeRecordIndexes.value.length - 1]),
  });
});

const transposeRecordWindow = computed(() =>
  visibleTransposeRecordWindow({
    totalRecords: transposeScopeRecordIndexes.value.length,
    scrollLeft: transposeScrollLeft.value,
    viewportWidth: transposeViewportWidth.value,
    pinnedWidth: transposePinnedWidth.value,
    recordWidth: estimatedTransposeRecordWidth.value,
    recordOffsets: transposeRecordOffsets.value,
    overscan: 2,
  }),
);
const activeTransposeRecordIndexes = computed(() => {
  const window = transposeRecordWindow.value;
  return transposeScopeRecordIndexes.value.slice(window.start, window.end);
});
const transposeBeforeSpacerWidth = computed(() => transposeRecordWindow.value.beforeWidth);
const transposeAfterSpacerWidth = computed(() => transposeRecordWindow.value.afterWidth + transposeEndSpacerWidth.value);
const transposeColumnSortDirection = ref<"asc" | "desc" | null>(null);
const activeTransposeItems = computed(() => {
  const items = new Map<number, RowItem>();
  for (const index of activeTransposeRecordIndexes.value) {
    const item = displayItemAt(index);
    if (item) items.set(index, item);
  }
  return items;
});
const transposeRows = computed(() => {
  const rows = buildVisibleTransposeRows({
    columns: visibleColumns.value,
    records: (index) => activeTransposeItems.value.get(index)?.data,
    recordIndexes: activeTransposeRecordIndexes.value,
    valueIndexes: visibleColumnIndexes.value,
    types: visibleColumnTypes.value.map((type) => (type ? shortTypeName(compactHeaderColumnType(type)) : "")),
    comments: visibleColumnComments.value,
    displayValue: (value, _column, index) => formatCellCached(value, visibleColumnIndexes.value[index]),
  }).map((row, index) => ({ ...row, columnIndex: visibleColumnIndexes.value[index] }));
  if (!transposeColumnSortDirection.value) return rows;
  return [...rows].sort((left, right) => {
    const result = left.column.localeCompare(right.column, undefined, { sensitivity: "base" });
    return transposeColumnSortDirection.value === "asc" ? result : -result;
  });
});
const transposeReserveTypeLine = computed(() => showTransposeFieldMetadata.value && showColumnTypesInHeader.value && transposeRows.value.some((row) => row.type));
const transposeReserveCommentLine = computed(() => showTransposeFieldMetadata.value && showTransposeColumnComments.value && transposeRows.value.some((row) => row.comment));
const transposeRowHeight = computed(() => gridRowHeight.value + 4 + (transposeReserveTypeLine.value ? 14 : 0) + (transposeReserveCommentLine.value ? 14 : 0));
const isTransposeMode = computed(() => showTranspose.value && transposeRows.value.length > 0);
const transposeInfoWidthOverride = ref<number | null>(null);
const transposeInfoWidth = computed(() => (transposeMetadataInInfoColumn.value ? (transposeInfoWidthOverride.value ?? defaultTransposeInfoWidth(columnWidthDensity.value)) : 0));
const transposeTotalWidth = computed(() => transposePinnedWidth.value + transposeRecordOffsets.value[transposeRecordOffsets.value.length - 1] + transposeEndSpacerWidth.value + transposeInfoWidth.value);

function transposeScrollElement(): HTMLElement | undefined {
  const raw = transposeScrollRef.value;
  if (!raw) return undefined;
  return raw instanceof HTMLElement ? raw : raw.$el;
}

function transposeFieldTitle(item: { column: string; type: string; comment?: string }): string {
  const details = [item.column];
  if (showColumnTypesInHeader.value && item.type) details.push(`${t("grid.columnType")}: ${item.type}`);
  if (showTransposeColumnComments.value && item.comment) details.push(`${t("grid.columnComment")}: ${item.comment}`);
  return details.join("\n");
}

function toggleTransposeFieldMetadata() {
  settingsStore.updateEditorSettings({
    dataGridShowTransposeFieldMetadata: !settingsStore.editorSettings.dataGridShowTransposeFieldMetadata,
  });
}

function toggleTransposeColumnSort() {
  if (transposeColumnSortDirection.value === null) {
    transposeColumnSortDirection.value = "asc";
  } else if (transposeColumnSortDirection.value === "asc") {
    transposeColumnSortDirection.value = "desc";
  } else {
    transposeColumnSortDirection.value = null;
  }
}

function transposeColumnIndexKind(column: string): ColumnIndexKind | undefined {
  if (!showIndexIndicatorsInHeader.value) return undefined;
  const kind = columnIndexMap.value.get(columnIndexNameKey(column));
  return kind && kind !== "none" ? kind : undefined;
}

function transposeColumnIndexText(kind: ColumnIndexKind): string {
  if (kind === "primary") return t("grid.columnPrimaryIndex");
  if (kind === "unique") return t("grid.columnUniqueIndex");
  if (kind === "index") return t("grid.columnRegularIndex");
  return "";
}

function updateTransposeViewport() {
  const el = transposeScrollElement();
  if (!el) return;
  transposeScrollLeft.value = el.scrollLeft;
  transposeViewportWidth.value = el.clientWidth;
}

function disconnectTransposeViewportObserver() {
  transposeViewportResizeObserver?.disconnect();
  transposeViewportResizeObserver = null;
}

// Attach a ResizeObserver on the transpose scroller so clientWidth is re-measured
// when the container resizes (window resize, sidebar drag). RecycleScroller's own
// @resize event does not fire outside pageMode, so this is the only reliable hook.
function observeTransposeViewport() {
  disconnectTransposeViewportObserver();
  if (typeof ResizeObserver === "undefined") return;
  const el = transposeScrollElement();
  if (!el) return;
  updateTransposeViewport();
  transposeViewportResizeObserver = new ResizeObserver(updateTransposeViewport);
  transposeViewportResizeObserver.observe(el);
}

function onTransposeScroll() {
  updateTransposeViewport();
  const el = transposeScrollElement();
  recordScrollPosition(el ? { top: el.scrollTop, left: el.scrollLeft } : undefined);
  markGridScrolling();
}

function scrollTransposeRecordIntoView(rowIndex: number, alignment: TransposeScrollAlignment = "nearest") {
  nextTick(() => {
    const el = transposeScrollElement();
    if (!el) return;
    updateTransposeViewport();
    // The measured viewport determines the end spacer. Wait for that width to
    // render before assigning scrollLeft, otherwise the browser clamps against
    // the pre-spacer scrollWidth and the final record cannot align at the start.
    nextTick(() => {
      const measuredEl = transposeScrollElement();
      if (!measuredEl || displayRowCount.value <= 0) return;
      const recordPosition = transposeScopeRecordIndexes.value.indexOf(rowIndex);
      if (recordPosition < 0) return;
      measuredEl.scrollLeft = transposeScrollLeftForRecord({
        recordIndex: recordPosition,
        totalRecords: transposeScopeRecordIndexes.value.length,
        viewportWidth: measuredEl.clientWidth,
        pinnedWidth: transposePinnedWidth.value,
        recordWidth: estimatedTransposeRecordWidth.value,
        recordOffsets: transposeRecordOffsets.value,
        currentScrollLeft: measuredEl.scrollLeft,
        alignment,
        endSpacerWidth: transposeEndSpacerWidth.value,
      });
      updateTransposeViewport();
    });
  });
}

function setMultiRowTranspose(value: boolean) {
  if (multiRowTranspose.value === value) return;
  if (!value && showTranspose.value) captureTransposeSelection();
  settingsStore.updateEditorSettings({ dataGridMultiRowTranspose: value });
  if (!showTranspose.value) return;
  nextTick(updateTransposeViewport);
  if (value && transposeRowIndex.value !== null) {
    scrollTransposeRecordIntoView(transposeRowIndex.value, "start");
  } else {
    nextTick(() => {
      const el = transposeScrollElement();
      if (!el) return;
      el.scrollLeft = 0;
      updateTransposeViewport();
    });
  }
}

function toggleMultiRowTranspose() {
  setMultiRowTranspose(!multiRowTranspose.value);
}

function applyTransposeState(next: { showTranspose: boolean; transposeRowIndex: number | null }, alignment: TransposeScrollAlignment = "nearest") {
  showTranspose.value = next.showTranspose;
  transposeRowIndex.value = next.transposeRowIndex;
  if (next.showTranspose) {
    nextTick(updateTransposeViewport);
    if (next.transposeRowIndex !== null) scrollTransposeRecordIntoView(next.transposeRowIndex, alignment);
  }
}

function focusInsertedTransposeRecord(rowId: number) {
  if (!showTranspose.value) return;
  nextTick(() => {
    const displayIndex = displayRowIndexById(rowId);
    if (displayIndex >= 0) {
      if (transposeSelectedRowIds.value) transposeSelectedRowIds.value = new Set([...transposeSelectedRowIds.value, rowId]);
      applyTransposeState(nextTransposeStateForRecordCount(true, displayIndex, displayRowCount.value));
    }
  });
}

function onTransposePinnedResizeStart(event: MouseEvent) {
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = transposePinnedWidth.value;
  const onMove = (e: MouseEvent) => {
    transposePinnedWidthOverride.value = Math.max(minTransposeFieldWidth(columnWidthDensity.value), startWidth + e.clientX - startX);
    updateTransposeViewport();
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function onTransposeRecordResizeStart(recordIndex: number, event: MouseEvent) {
  event.preventDefault();
  ensureTransposeRecordWidths(displayRowCount.value);
  const startX = event.clientX;
  const startWidth = getTransposeRecordWidth(recordIndex);
  const onMove = (e: MouseEvent) => {
    const next = [...transposeRecordWidths.value];
    next[recordIndex] = Math.max(minTransposeRecordWidth(columnWidthDensity.value), startWidth + e.clientX - startX);
    transposeRecordWidths.value = next;
    transposeManualRecordWidthIndexes.value = new Set(transposeManualRecordWidthIndexes.value).add(recordIndex);
    updateTransposeViewport();
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function autoFitTransposeRecord(recordIndex: number) {
  ensureTransposeRecordWidths(displayRowCount.value);
  const manualIndexes = new Set(transposeManualRecordWidthIndexes.value);
  manualIndexes.delete(recordIndex);
  transposeManualRecordWidthIndexes.value = manualIndexes;
  const next = [...transposeRecordWidths.value];
  next[recordIndex] = calcTransposeRecordWidth(recordIndex);
  transposeRecordWidths.value = next;
}

function onTransposeInfoResizeStart(event: MouseEvent) {
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = transposeInfoWidth.value;
  const onMove = (e: MouseEvent) => {
    transposeInfoWidthOverride.value = Math.max(minTransposeInfoWidth(columnWidthDensity.value), startWidth + e.clientX - startX);
    updateTransposeViewport();
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function autoFitTransposeInfo() {
  const texts = visibleColumnIndexes.value.map((columnIndex) => columnInfoText(columnIndex, false));
  transposeInfoWidthOverride.value = calculateTransposeInfoWidth(texts, { density: columnWidthDensity.value });
  updateTransposeViewport();
}

function currentTransposeViewportRowIndex(): number {
  if (displayRowCount.value === 0) return 0;
  const rowIndex = transposeRowIndex.value ?? transposeScopeRecordIndexes.value[transposeRecordWindow.value.start] ?? 0;
  return Math.max(0, Math.min(displayRowCount.value - 1, rowIndex));
}

function closeTranspose(scrollToCurrentRecord = true) {
  const rowIndex = currentTransposeViewportRowIndex();
  showTranspose.value = false;
  transposeRowIndex.value = null;
  if (scrollToCurrentRecord) {
    rememberResultTranspose(false);
    scrollGridRowIntoView(rowIndex);
  }
}

function openContextTranspose() {
  if (showTranspose.value) {
    closeTranspose();
    return;
  }
  if (!contextCell.value) return;
  const selectedRowIndex = selectedTransposeRowIndex();
  const requestedRowIndex = selectedRowIds.value.size === 1 && selectedRowIndex !== null ? selectedRowIndex : contextCell.value.rowIndex;
  const next = nextContextTransposeState({
    showTranspose: showTranspose.value,
    transposeRowIndex: transposeRowIndex.value,
    requestedRowIndex,
    rowIds: displayRowModel.value.ids(),
    selectedRowIds: selectedRowIds.value,
    selectedRange: selectedRange.value,
  });
  transposeRowIndex.value = next.transposeRowIndex;
  showTranspose.value = next.showTranspose;
  rememberResultTranspose(next.showTranspose);
  if (next.showTranspose) {
    closeCellDetails();
    nextTick(updateTransposeViewport);
    if (next.transposeRowIndex !== null) scrollTransposeRecordIntoView(next.transposeRowIndex, "start");
  }
}

function toggleTranspose(rowIndex: number) {
  const wasTransposeOpen = showTranspose.value;
  const next = nextTransposeState(showTranspose.value, transposeRowIndex.value, rowIndex);
  transposeRowIndex.value = next.transposeRowIndex;
  showTranspose.value = next.showTranspose;
  rememberResultTranspose(next.showTranspose);
  if (next.showTranspose) {
    closeCellDetails();
    nextTick(updateTransposeViewport);
    if (next.transposeRowIndex !== null) scrollTransposeRecordIntoView(next.transposeRowIndex, wasTransposeOpen ? "nearest" : "start");
  } else {
    scrollGridRowIntoView(rowIndex);
  }
}

function selectTransposeRecord(rowIndex: number, event?: MouseEvent) {
  if (rowIndex < 0 || rowIndex >= displayRowCount.value) return;
  transposeRowIndex.value = rowIndex;
  contextHeaderColumn.value = null;
  contextHeaderColumnIndex.value = null;
  contextHeaderVisibleColIdx.value = null;
  const item = displayItemAt(rowIndex);
  if (item) {
    if (event) {
      handleRowClick(rowIndex, item.id, event);
      if (!multiRowTranspose.value && transposeSelectedRowIds.value) {
        selectedRowIds.value = new Set([...selectedRowIds.value].filter((id) => transposeIncludesRow(id)));
      }
    } else {
      selectedRowIds.value = new Set([item.id]);
      selection.lastClickedRowIndex.value = rowIndex;
      selectRow(rowIndex);
    }
    contextCell.value = { rowId: item.id, rowIndex, col: -1 };
  }
  gridRef.value?.focus({ preventScroll: true });
}

function onTransposeRecordContext(rowIndex: number) {
  const item = displayItemAt(rowIndex);
  if (!item) return;
  transposeRowIndex.value = rowIndex;
  onRowContext(item.id, rowIndex);
  gridRef.value?.focus({ preventScroll: true });
}

function transposeRecordIsSelected(rowIndex: number): boolean {
  const item = displayItemAt(rowIndex);
  return !!item && isRowSelected(item.id);
}

function transposeRecordUsesSelectionVisual(rowIndex: number): boolean {
  return hasRowSelection.value && transposeRecordIsSelected(rowIndex);
}

function transposeRecordUsesActiveHighlight(rowIndex: number): boolean {
  return transposeRowIndex.value === rowIndex;
}

function transposeRecordUsesFramedHeader(rowIndex: number): boolean {
  return hasRowSelection.value && transposeRecordIsSelected(rowIndex) && !hasCellSelection.value;
}

function moveTransposeRecordSelection(delta: number): boolean {
  if (!isTransposeMode.value || displayRowCount.value === 0) return false;
  const indexes = transposeScopeRecordIndexes.value;
  const current = Math.max(0, transposeActivePosition.value);
  const next = indexes[Math.max(0, Math.min(indexes.length - 1, current + delta))];
  if (next === undefined) return false;
  transposeRowIndex.value = next;
  scrollTransposeRecordIntoView(next);
  return true;
}

function transposeNav(delta: DataGridDetailNavigationDelta) {
  if (!transposeCanBrowseSingleRecord.value) {
    moveTransposeRecordSelection(delta);
    return;
  }

  const { index, count } = transposeNavigation.value;
  const next = adjacentDataGridDetailIndex(index, delta, count);
  const row = next === null ? undefined : displayItemAt(next);
  if (next === null || !row) return;

  // Move the selection with the visible record so row actions cannot target a hidden record.
  transposeSelectedRowIds.value = new Set([row.id]);
  transposeRowIndex.value = next;
  invalidateContextMenuTarget();
  selectRow(next);
}

watch(isTransposeMode, (active) => {
  if (active) {
    gridScrollLeftBeforeTranspose = gridScrollerElement()?.scrollLeft ?? gridHorizontalScrollLeft.value;
    nextTick(() => {
      updateTransposeViewport();
      observeTransposeViewport();
    });
    return;
  }

  // The transpose scroller is v-if-removed by isTransposeMode; drop the observer
  // before the element unmounts so it never observes a detached node.
  disconnectTransposeViewportObserver();
  const scrollTopBeforeTranspose = restoreGridScrollTopAfterTranspose ? (gridScrollTopBeforeKeyboardTranspose ?? undefined) : undefined;
  restoreGridScrollTopAfterTranspose = false;
  gridScrollTopBeforeKeyboardTranspose = null;
  nextTick(() => {
    restoreDataGridAfterTranspose({
      scroller: gridScrollerElement(),
      scrollLeftBeforeTranspose: gridScrollLeftBeforeTranspose,
      scrollTopBeforeTranspose,
      attachCanvasResizeObserver,
      refreshGridScrollerMetrics,
    });
  });
});

watch(
  () => props.result,
  (result, previousResult) => {
    const selectionSnapshot = preservedSelectionOnNextResult?.selection;
    // The four preserved markers are armed together by prepareFullReload (toolbar
    // refresh / rollback / row-save reload). Any of them being pending means the
    // incoming result is an in-place refresh that must keep the viewport, so the
    // check has to run before the markers are consumed below.
    const inPlaceRefreshPending = preservedSelectionOnNextResult !== null || preservedViewportAnchorOnNextResult !== null || preservedDetailsOnNextResult !== null || preserveTransposeOnNextResult.value;
    preservedSelectionOnNextResult = null;
    const transposeRecordSnapshot = preservedTransposeRecordOnNextResult?.selection;
    preservedTransposeRecordOnNextResult = null;
    const viewportAnchorSnapshot = preservedViewportAnchorOnNextResult?.anchor;
    preservedViewportAnchorOnNextResult = null;
    const detailsSnapshot = preservedDetailsOnNextResult;
    preservedDetailsOnNextResult = null;
    const shouldPreserveTranspose = preserveTransposeOnNextResult.value;
    const transposeScopeSnapshot = preservedTransposeScopeOnNextResult;
    preservedTransposeScopeOnNextResult = null;
    preserveTransposeOnNextResult.value = false;
    const appendRequestedOffset = infiniteScrollRequestedOffset;
    const appendRequestedLimit = infiniteScrollRequestedLimit;
    const appendCompletion = dataGridInfiniteScrollAppendCompletion(previousResult, result, {
      pageSize: pageSize.value,
      maxRows: infiniteScrollMaxRows.value,
      // While a "load all" run is active the per-request row cap must not be
      // read as the end of data — only the requested-vs-appended count and an
      // exact known total end the run (#10752).
      ...(loadAllRowsLoopActive && appendRequestedLimit ? { loadAll: { requestedLimit: appendRequestedLimit, totalRowCount: !loadsSqlPages.value && totalRowCountIsExact.value ? (paginationTotalRowCount.value ?? displayedTotalRowCount.value) : undefined } } : {}),
    });
    if (appendCompletion) {
      if (infiniteScrollEnabled.value || loadAllRowsLoopActive) {
        currentPage.value = appendCompletion.loadedPage;
        lastInfiniteScrollPage = Math.max(0, appendCompletion.loadedPage - 1);
        infiniteScrollAllLoaded = appendCompletion.allLoaded || result.page_has_more === false;
        infiniteScrollRequestedOffset = undefined;
        infiniteScrollRequestedLimit = undefined;
        infiniteScrollLoading.value = false;
        isInfiniteScrollPaginating.value = false;
      }
      // The append completion above already reset `infiniteScrollLoading`, so the
      // post-flush loading watcher cannot observe this append; a "load all" run
      // must still continue or reveal its last row from here after the current
      // post-flush cycle finishes, so dispatching the next chunk does not arm
      // `infiniteScrollLoading` while the post-flush watcher is evaluating this result.
      if (infiniteScrollLoadAllPending) {
        infiniteScrollLoadAllPending = false;
        nextTick(() => {
          if (!loadAllRowsLoopActive) return;
          if (!finishOrContinueLoadAllRun(appendRequestedOffset, appendRequestedLimit)) {
            selectAndRevealLastLoadedRow();
          }
        });
      }
      return;
    }
    // A prefix append keeps the original records. Replacing them invalidates actions bound to their row indexes.
    gridClipboardLifecycle++;
    gridContextMenuRef.value?.close();
    showDeleteRowConfirm.value = false;
    transposeSelectedRowIds.value = null;
    resetDistinctValueCache();
    filterValueSuggestionLoader.reset({ clearCache: true });
    // A non-append result replaces the whole data set, so a running "load all" is over.
    const reloadedFromFirstRow = loadAllRowsReloadPending;
    const reloadLimit = loadAllRowsReloadLimit ?? infiniteScrollMaxRows.value;
    loadAllRowsReloadPending = false;
    loadAllRowsReloadLimit = undefined;
    loadAllRowsActive.value = false;
    loadAllRowsLoopActive = false;
    if (reloadedFromFirstRow) {
      if (sqlLoadAllCapped.value) {
        selectAndRevealLastLoadedRow();
      } else if (props.result.page_has_more === true || (props.result.has_more === true && !props.result.truncated)) {
        loadAllRowsActive.value = true;
        loadAllRowsLoopActive = true;
        nextTick(() => {
          if (loadAllRowsLoopActive && !finishOrContinueLoadAllRun(0, reloadLimit)) selectAndRevealLastLoadedRow();
        });
      } else {
        if (!props.result.truncated && props.result.has_more !== true && (props.result.has_more === false || props.result.rows.length < reloadLimit)) {
          infiniteScrollAllLoaded = true;
          loadAllRowsActive.value = true;
        }
        selectAndRevealLastLoadedRow();
      }
    } else {
      infiniteScrollAllLoaded = false;
    }
    // A load-all replacement already schedules a scroll to the last row.
    // A second scroll on the same animation frame would send it back to the top.
    if (reloadedFromFirstRow) {
      clearResetScrollAfterResult();
    } else if (getResetScrollAfterResult()) {
      clearResetScrollAfterResult();
      resetGridVerticalScroll();
    } else if (!inPlaceRefreshPending) {
      // A result replaced without an internal grid action (e.g. SQL re-executed
      // from the editor or a grid-embedded run button) is a brand-new dataset:
      // start from the first row instead of stranding the viewport at the old
      // scroll offset (#7341). In-place refreshes opt out via prepareFullReload.
      resetGridVerticalScroll();
    }
    closeReadonlyCellTextSelection();
    clearCellSelection();
    clearRowSelection();
    invalidateContextMenuTarget();
    // Don't discard an unsaved value-editor draft just because the result set
    // refreshed underneath it; leave the panel/editor state as-is and let
    // restoreDetailsAfterRefresh() below skip re-opening it from fresh data.
    if (!detailsSnapshot?.sideCellHasPendingDraft) closeCellDetails();
    closeDetailDialogs();
    if (shouldPreserveTranspose) {
      applyTransposeState(nextTransposeStateForRecordCount(showTranspose.value, transposeRowIndex.value, displayRowCount.value));
    } else {
      closeTranspose(false);
    }
    exitTransaction();
    if (selectionSnapshot) restoreSelectionAfterRefresh(selectionSnapshot);
    if (shouldPreserveTranspose) restoreTransposeScopeAfterRefresh(transposeScopeSnapshot);
    if (transposeRecordSnapshot) restoreTransposeRecordAfterRefresh(transposeRecordSnapshot);
    if (detailsSnapshot) restoreDetailsAfterRefresh(detailsSnapshot);
    if (viewportAnchorSnapshot) restoreViewportAnchorAfterRefresh(viewportAnchorSnapshot);
  },
);

// --- Context menu handlers ---
function onHeaderContext(col: string, columnIndex: number) {
  invalidateContextMenuTarget();
  const visibleColIdx = visibleColumnIndexes.value.indexOf(columnIndex);
  if (visibleColIdx >= 0 && !columnIsExclusivelySelected(visibleColIdx)) {
    selectColumn(visibleColIdx);
  }
  contextHeaderColumn.value = col;
  contextHeaderColumnIndex.value = columnIndex;
  contextHeaderVisibleColIdx.value = visibleColIdx >= 0 ? visibleColIdx : null;
}
async function copyHeaderColumn() {
  if (!contextHeaderColumn.value) return;
  await copyText(contextHeaderColumn.value);
}

// 显式多选的列名（按显示顺序）；仅用于表头「复制选中列名」
const selectedColumnNamesForCopy = computed(() => {
  return [...selectedColumnIndexes.value]
    .sort((a, b) => a - b)
    .map((index) => visibleColumns.value[index])
    .filter((name): name is string => name !== undefined);
});

function openCopyColumnNamesDialog(names: string[]) {
  if (names.length === 0) return;
  copyColumnNamesDialogColumns.value = names;
  copyColumnNamesDialogOpen.value = true;
}

function openCopyAllColumnNamesDialog() {
  openCopyColumnNamesDialog(columnNamesForCopy({ allColumnNames: props.result.columns, displayableIndexes: displayableColumnIndexes.value, visibleColumnNames: visibleColumns.value, scope: "all" }));
}

// One-click variants of the "copy column names" dialog's two most-used formats, so
// building a field list or an IN (...) literal does not need the dialog each time (#14495).
function copyAllColumnNamesAs(separator: ColumnNameCopySeparator, quoteStyle?: ColumnNameCopyQuoteStyle) {
  const names = columnNamesForCopy({ allColumnNames: props.result.columns, displayableIndexes: displayableColumnIndexes.value, visibleColumnNames: visibleColumns.value, scope: "all" });
  if (names.length === 0) return;
  void copyText(formatColumnNamesForCopy(names, { separator, quote: !!quoteStyle, quoteStyle, databaseType: resolvedDatabaseType.value }));
}

function copyHeaderColumnOrSelected() {
  if (selectedColumnNamesForCopy.value.length > 1) {
    openCopyColumnNamesDialog(selectedColumnNamesForCopy.value);
    return;
  }
  void copyHeaderColumn();
}

function copyContextColumnMetadata() {
  const visibleIndexes =
    contextHeaderVisibleColIdx.value !== null && selectedColumnIndexes.value.has(contextHeaderVisibleColIdx.value) && selectedColumnIndexes.value.size > 1 ? [...selectedColumnIndexes.value].sort((a, b) => a - b) : contextHeaderVisibleColIdx.value !== null ? [contextHeaderVisibleColIdx.value] : [];
  const rows = visibleIndexes
    .map((visibleIndex) => {
      const actualIndex = visibleColumnIndexes.value[visibleIndex];
      const name = visibleColumns.value[visibleIndex];
      if (actualIndex === undefined || name === undefined) return undefined;
      const info = tableColumnForGridColumn(actualIndex);
      const sourceName = props.sourceColumns?.[actualIndex] ?? info?.name;
      return {
        name,
        type: allColumnTypes.value[actualIndex],
        source: sourceName,
        nullable: info ? info.is_nullable : undefined,
        comment: resolvedColumnComment(name, actualIndex) || undefined,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== undefined);
  if (rows.length === 0) return;
  void copyText(formatDataGridColumnMetadataForCopy(rows));
}

// 「复制列注释」的目标列：显式多选时按选中列，否则用右键命中的那列。
function contextCommentActualColumnIndexes(): number[] {
  if (contextHeaderColumnIndex.value === null) return [];
  const visibleIdx = contextHeaderVisibleColIdx.value;
  if (visibleIdx !== null && selectedColumnIndexes.value.has(visibleIdx) && selectedColumnIndexes.value.size > 1) {
    return [...selectedColumnIndexes.value].map(actualColumnIndex);
  }
  return [contextHeaderColumnIndex.value];
}

// 只有解析到非空注释才提供入口：无元数据或聚合/别名列的注释为空，给一个永远复制空的菜单项只会误导。
const contextCopyableColumnComments = computed(() =>
  contextCommentActualColumnIndexes()
    .map((actualIdx) => resolvedColumnComment(props.result.columns[actualIdx] ?? "", actualIdx))
    .filter((comment): comment is string => !!comment),
);

async function copyContextColumnComment() {
  const comments = contextCopyableColumnComments.value;
  if (comments.length === 0) return;
  await copyText(comments.join("\n"));
}

async function copyColumnHeaderComment(column: string, actualIdx: number) {
  const comment = resolvedColumnComment(column, actualIdx);
  if (!comment) return;
  await copyText(comment);
}

const contextAlterTargetColumns = computed(() => {
  return resolveDataGridAlterTargetColumns({
    contextHeaderColumn: contextHeaderColumn.value,
    contextHeaderColumnIndex: contextHeaderColumnIndex.value,
    contextHeaderVisibleColIdx: contextHeaderVisibleColIdx.value,
    selectedVisibleColumnIndexes: selectedColumnIndexes.value,
    visibleColumnIndexes: visibleColumnIndexes.value,
    resultColumns: props.result.columns,
    sourceColumns: props.sourceColumns,
    tableColumns: props.tableMeta?.columns,
  });
});

const canCopyAlterColumnSql = computed(() => tableStructureCapabilities.value.alterStrategy === "direct" && contextAlterTargetColumns.value.length > 0);
const canCopyAddColumnSql = computed(() => isResultsContext.value && tableStructureCapabilities.value.addColumn && contextAlterTargetColumns.value.length > 0);

async function copyAlterColumnSql(operation: "alter" | "add") {
  if (!(operation === "add" ? canCopyAddColumnSql.value : canCopyAlterColumnSql.value) || !props.tableMeta) return;
  const targetColumns = contextAlterTargetColumns.value;

  const tableMeta = props.tableMeta;
  const databaseType = resolvedDatabaseType.value;
  const driverProfile = resolvedConnectionConfig.value?.driver_profile;
  const connectionId = props.connectionId;
  const database = tableMeta.database ?? props.database;

  const sqlPromise = (async () => {
    const identifierQuote = connectionId ? (databaseType === "kingbase" ? ((await connectionStore.ensureConnectionIdentifierQuote?.(connectionId, database)) ?? connectionStore.connectionIdentifierQuote?.(connectionId)) : connectionStore.connectionIdentifierQuote?.(connectionId)) : undefined;
    return buildDataGridMultiColumnAlterSql({
      operation,
      columns: targetColumns,
      databaseType,
      driverProfile,
      ...(identifierQuote !== undefined ? { identifierQuote } : {}),
      schema: tableMeta.schema,
      tableName: tableMeta.tableName,
      buildSingleColumnAlterSql: api.buildSingleColumnAlterSql,
      emptySqlErrorMessage: t("grid.noAlterSqlAvailable"),
    });
  })();

  try {
    let copied = false;
    if (typeof ClipboardItem === "function" && typeof navigator !== "undefined" && typeof navigator.clipboard?.write === "function") {
      try {
        const item = new ClipboardItem({
          "text/plain": sqlPromise.then(({ sql }) => new Blob([clipboardLineEndings(sql)], { type: "text/plain" })),
        });
        await navigator.clipboard.write([item]);
        copied = true;
      } catch {
        const { sql } = await sqlPromise;
        await copyToClipboard(sql);
        copied = true;
      }
    }
    const { sql, warnings } = await sqlPromise;
    if (!copied) {
      await copyToClipboard(sql);
    }
    if (warnings.length > 0) {
      toast(t("grid.alterSqlCopiedWithWarnings", { count: warnings.length }), 3000);
    } else {
      toast(t("grid.alterSqlCopied"), 2000);
    }
  } catch (e: any) {
    toast(t("grid.copyAlterSqlFailed", { message: e?.message || String(e) }), 5000);
  }
}
function clearNativeTextSelection() {
  window.getSelection()?.removeAllRanges();
}

function onCellContext(rowId: number, rowIndex: number, colIdx: number, visibleColIdx: number, event?: MouseEvent) {
  event?.preventDefault();
  clearNativeTextSelection();
  invalidateContextMenuTarget();
  contextCell.value = { rowId, rowIndex, col: colIdx };
  if (hasRowSelection.value && isRowSelected(rowId)) {
    contextSelectionIsSynthetic.value = false;
    return;
  }
  clearRowSelection();
  if (!cellIsSelected(rowIndex, visibleColIdx)) {
    clearCellSelection();
    selectSingleCell(rowIndex, visibleColIdx);
    contextSelectionIsSynthetic.value = true;
  } else {
    contextSelectionIsSynthetic.value = false;
  }
}

function onCellEditTextareaInput(event: Event) {
  resetCellEditTextareaScrollOnResize = false;
  const input = event.currentTarget as HTMLInputElement | HTMLTextAreaElement | null;
  if (input instanceof HTMLTextAreaElement) {
    resizeCellEditTextareaElement(input);
    scheduleCellEditTextareaResize(input);
  }
}

function onCellEditTextareaPaste(event: ClipboardEvent) {
  const input = event.currentTarget as HTMLInputElement | HTMLTextAreaElement | null;
  if (input instanceof HTMLTextAreaElement) scheduleCellEditTextareaResize(input);
}

function resizeCellEditTextareaElement(textarea: HTMLTextAreaElement | null) {
  if (!textarea) return;
  // The result grid is a scroll container, so an absolutely positioned editor
  // cannot escape its bottom clipping edge. Use the cell's viewport rect as the
  // anchor and position the editor itself in the viewport instead.
  const anchorRect = textarea.parentElement?.getBoundingClientRect();
  if (!anchorRect) return;
  const visibleBottom = cellEditVisibleBottom(textarea);
  const visibleTop = cellEditVisibleTop(textarea);
  const metrics = cellEditTextMetrics(textarea);
  const maxVisibleHeight = Math.ceil(metrics.lineHeight * 9.5 + metrics.verticalChrome);
  const naturalHeight = cellEditNaturalHeight(textarea, metrics);
  const targetMinHeight = Math.max(64, Math.min(naturalHeight, 120));
  const preferredHeight = Math.min(maxVisibleHeight, Math.max(targetMinHeight, naturalHeight));
  const spaceBelow = Math.max(0, Math.floor(visibleBottom - anchorRect.top - 10));
  const spaceAbove = Math.max(0, Math.floor(anchorRect.bottom - visibleTop - 10));
  const placeAbove = spaceBelow < preferredHeight && spaceAbove > spaceBelow;
  const availableHeight = placeAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.min(maxVisibleHeight, Math.max(36, availableHeight));
  const minHeight = Math.min(targetMinHeight, maxHeight);
  const height = Math.max(minHeight, Math.min(textarea.scrollHeight, maxHeight));
  const top = placeAbove ? Math.max(visibleTop, Math.min(anchorRect.top, visibleBottom - height)) : anchorRect.top;
  const horizontalInset = 7;
  const desiredWidth = Math.max(0, anchorRect.width - horizontalInset * 2);
  const maxViewportWidth = Math.max(0, window.innerWidth - horizontalInset * 2);
  const width = Math.min(desiredWidth, maxViewportWidth);
  const left = Math.min(Math.max(horizontalInset, anchorRect.left + horizontalInset), Math.max(horizontalInset, window.innerWidth - width - horizontalInset));
  textarea.style.setProperty("--cell-edit-min-height", `${minHeight}px`);
  textarea.style.setProperty("--cell-edit-max-height", `${maxHeight}px`);
  textarea.style.left = `${left}px`;
  textarea.style.width = `${width}px`;
  textarea.style.height = "auto";
  textarea.style.height = `${height}px`;
  textarea.style.top = `${top}px`;
  // Virtualized and contained scrollers can establish a fixed-position
  // containing block in either viewport or scrolled-content coordinates. Use
  // the rendered rect to correct that implementation detail back to viewport
  // coordinates instead of guessing from the ancestor tree.
  const positionedRect = textarea.getBoundingClientRect();
  textarea.style.left = `${left + (left - positionedRect.left)}px`;
  textarea.style.top = `${top + (top - positionedRect.top)}px`;
  if (resetCellEditTextareaScrollOnResize) {
    textarea.scrollTop = 0;
    textarea.setSelectionRange?.(0, 0);
  }
}

function cellEditTextMetrics(textarea: HTMLTextAreaElement): {
  lineHeight: number;
  verticalChrome: number;
} {
  const computedStyle = window.getComputedStyle(textarea);
  const lineHeight = Number.parseFloat(computedStyle.lineHeight) || 18;
  const paddingTop = Number.parseFloat(computedStyle.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(computedStyle.paddingBottom) || 0;
  const borderTop = Number.parseFloat(computedStyle.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(computedStyle.borderBottomWidth) || 0;
  return {
    lineHeight,
    verticalChrome: paddingTop + paddingBottom + borderTop + borderBottom,
  };
}

function cellEditNaturalHeight(textarea: HTMLTextAreaElement, metrics = cellEditTextMetrics(textarea)): number {
  const lines = Math.max(1, textarea.value.split(/\r\n|\r|\n/).length);
  return Math.ceil(lines * metrics.lineHeight + metrics.verticalChrome);
}

function cellEditScrollerElement(textarea: HTMLTextAreaElement): HTMLElement | null {
  return textarea.closest(".data-grid-scroller, .transpose-grid-scroller") as HTMLElement | null;
}

function cellEditVisibleBottom(textarea: HTMLTextAreaElement): number {
  const bottoms: number[] = [];
  const scroller = cellEditScrollerElement(textarea);
  const root = gridRef.value;
  if (scroller) bottoms.push(scroller.getBoundingClientRect().bottom);
  if (root) bottoms.push(root.getBoundingClientRect().bottom);
  if (typeof window !== "undefined") bottoms.push(window.innerHeight);

  if (cellDetailPanelIsBottom.value && showCellDetail.value) {
    const detailPanel = root?.querySelector<HTMLElement>("[data-cell-detail-panel]");
    if (detailPanel) bottoms.push(detailPanel.getBoundingClientRect().top);
  }

  return Math.min(...bottoms.filter((bottom) => Number.isFinite(bottom)));
}

function cellEditVisibleTop(textarea: HTMLTextAreaElement): number {
  const tops: number[] = [];
  const scroller = cellEditScrollerElement(textarea);
  const root = gridRef.value;
  if (scroller) tops.push(scroller.getBoundingClientRect().top);
  if (root) tops.push(root.getBoundingClientRect().top);
  if (typeof window !== "undefined") tops.push(0);
  return Math.max(...tops.filter((top) => Number.isFinite(top)));
}

function scheduleCellEditTextareaResize(textarea: HTMLTextAreaElement | null) {
  if (!textarea || typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    resizeCellEditTextareaElement(textarea);
    requestAnimationFrame(() => resizeCellEditTextareaElement(textarea));
  });
}

function resizeActiveCellEditTextarea() {
  const textarea = gridRef.value?.querySelector<HTMLTextAreaElement>(".cell-edit-input--expanded");
  resizeCellEditTextareaElement(textarea ?? null);
}

function disconnectCellEditResizeObserver() {
  cellEditResizeObserver?.disconnect();
  cellEditResizeObserver = null;
}

function observeCellEditResizeBounds() {
  disconnectCellEditResizeObserver();
  if (!editingCell.value || typeof ResizeObserver === "undefined") return;
  const textarea = gridRef.value?.querySelector<HTMLTextAreaElement>(".cell-edit-input--expanded");
  const scroller = textarea ? cellEditScrollerElement(textarea) : null;
  if (!textarea || !scroller) return;
  cellEditResizeObserver = new ResizeObserver(scheduleActiveCellEditTextareaResize);
  cellEditResizeObserver.observe(scroller);
  cellEditResizeObserver.observe(textarea);
  if (gridRef.value) cellEditResizeObserver.observe(gridRef.value);
}

function scheduleActiveCellEditTextareaResize() {
  nextTick(() => {
    resizeActiveCellEditTextarea();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        resizeActiveCellEditTextarea();
        requestAnimationFrame(resizeActiveCellEditTextarea);
      });
    }
  });
}

watch(editingCell, (cell) => {
  resetCellEditTextareaScrollOnResize = !!cell;
  scheduleActiveCellEditTextareaResize();
  if (cell) nextTick(observeCellEditResizeBounds);
  else {
    inlineBulkEditActive.value = false;
    cellEditUsesSelectionStyle.value = false;
    resetCellEditTextareaScrollOnResize = false;
    expandedCellEditor.value = null;
    disconnectCellEditResizeObserver();
  }
});
watch(editValue, () => {
  scheduleActiveCellEditTextareaResize();
  if (inlineBulkEditActive.value) scheduleCanvasDraw();
});

function onRowContext(rowId: number, rowIndex: number) {
  batchAppendPasteRowId.value = null;
  invalidateContextMenuTarget();
  contextCell.value = { rowId, rowIndex, col: -1 };
  if (!isRowSelected(rowId)) {
    clearCellSelection();
    selectedRowIds.value = new Set([rowId]);
    selection.lastClickedRowIndex.value = rowIndex;
  }
}

const sqlOneLiner = computed(() => userFacingSql.value.replace(/\s+/g, " ").trim());

function viewStatusSql() {
  if (props.context !== "table-data") {
    void copyUserFacingSql();
    return;
  }
  emit("viewSql", {
    sql: userFacingSql.value,
    actualSql: actualExecutionSql.value,
    isCurrentPage: !!props.result.sqlPage,
    probeLimit: props.result.sqlPage?.probe ? props.result.sqlPage.executedLimit : undefined,
  });
}

async function copyUserFacingSql() {
  if (userFacingSql.value) await copyText(userFacingSql.value);
}

async function copyUserFacingSqlWithoutComments() {
  if (!userFacingSql.value) return;
  await copyText(sqlWithoutCommentsForCopy(userFacingSql.value, resolvedDatabaseType.value));
}

const statusSqlContextMenuItems = computed<ContextMenuItem[]>(() => [
  { label: t(props.result.sqlPage ? "grid.copyCurrentPageSql" : "grid.copyQuerySql"), icon: Copy, action: () => void copyUserFacingSql() },
  { label: t("grid.copyExecutableSql"), icon: Copy, action: () => void copyUserFacingSqlWithoutComments() },
  ...(actualExecutionSql.value ? [{ label: t("grid.copyActualExecutionSql"), icon: Copy, action: () => void copyText(actualExecutionSql.value) }] : []),
]);

type TableInfoTabItem = {
  id: TableInfoTab;
  label: string;
  icon: Component;
  count?: number;
};

const TABLE_INFO_DRAWER_MIN_WIDTH = 240;
const CELL_DETAIL_PANEL_MIN_HEIGHT = 180;
const CELL_DETAIL_PANEL_MIN_WIDTH = 260;
const CELL_DETAIL_PANEL_MAX_HEIGHT = 520;
const CELL_DETAIL_TABLE_HEADER_HEIGHT = 28;
const CELL_DETAIL_TABLE_MIN_VISIBLE_ROWS = 1.5;
const CELL_DETAIL_TABLE_HORIZONTAL_SCROLLBAR_HEIGHT = 10;
const cellDetailTableMinVisibleHeight = computed(() => Math.ceil(CELL_DETAIL_TABLE_HEADER_HEIGHT + gridRowHeight.value * CELL_DETAIL_TABLE_MIN_VISIBLE_ROWS + CELL_DETAIL_TABLE_HORIZONTAL_SCROLLBAR_HEIGHT));
const DRAWER_MAX_WIDTH = 900;
const MONGO_JSON_PREVIEW_DEFAULT_WIDTH = 420;
function clampCellDetailPanelSize(value: number, layout = cellDetailPanelLayout.value): number {
  const min = layout === "bottom" ? CELL_DETAIL_PANEL_MIN_HEIGHT : CELL_DETAIL_PANEL_MIN_WIDTH;
  const max = layout === "bottom" ? CELL_DETAIL_PANEL_MAX_HEIGHT : DRAWER_MAX_WIDTH;
  return Math.min(Math.max(value, min), max);
}
const tableInfoState = useTabUiState<{ open?: boolean; tab?: TableInfoTab; ddlPreferences?: DdlTextPreferences }>({}, "tableInfoDrawer");
const restoreTableInfo = props.context === "table-data" && tableInfoState.initialState.open === true;
const showTableInfo = ref(restoreTableInfo);
const { tableInfoHeaderRef, tableInfoActionLabelsCompact, observeTableInfoHeader, disconnectTableInfoHeader } = useTableInfoHeaderLayout();
void tableInfoHeaderRef;
const activeTableInfoTab = ref<TableInfoTab>((restoreTableInfo ? tableInfoState.initialState.tab : undefined) ?? settingsStore.editorSettings.tableInfoActiveTab);
const canPinTableInfo = computed(() => props.context === "table-data");
const tableInfoDrawerPinned = computed(() => settingsStore.editorSettings.tableInfoDrawerPinned);
const rawDdlContent = ref("");
// #16698: the table-info DDL page owns its switches; the editor settings only seed them.
// The grid is remounted when the user leaves the tab, so the choice rides along in
// the drawer's own UI state instead of the shared editor settings.
const ddlPreferences = ref<DdlTextPreferences>(tableInfoState.initialState.ddlPreferences ?? ddlTextPreferencesFrom(settingsStore.editorSettings));
if (props.context === "table-data") {
  tableInfoState.track(() => ({ open: showTableInfo.value, tab: showTableInfo.value ? activeTableInfoTab.value : undefined, ddlPreferences: ddlPreferences.value }));
}
const ddlContent = computed(() => applyTableDdlPreviewPreferences(rawDdlContent.value, resolvedDatabaseType.value, ddlPreferences.value));
const tableInfoColumns = ref<ColumnInfo[]>(props.tableMeta?.columns ?? []);
const tableInfoColumnsLoading = ref(false);
const tableInfoColumnsRequestGeneration = ref(0);
const ddlPreRef = ref<HTMLPreElement | null>(null);
const ddlSearchMatchCount = ref(0);
const ddlSearchMatchIndex = ref(0);
const tableOwner = ref<string | null>(null);
const tableOwnerLoading = ref(false);
const tableOwnerError = ref("");
const tableOwnerRequestGeneration = ref(0);
// Overview tab state: row/size statistics plus the table comment, loaded lazily
// when the tab is first selected.
const tableOverviewStats = ref<ObjectStatistics | null>(null);
const tableOverviewComment = ref<string | null>(null);
const tableOverviewLoading = ref(false);
const tableOverviewLoaded = ref(false);
const tableOverviewRequestGeneration = ref(0);
const canShowTableOwner = computed(() => resolvedDatabaseType.value === "postgres" && !!props.connectionId && !!props.database && !!props.tableMeta?.schema && !!props.tableMeta?.tableName);

function scrollDdlSearchMatchIntoView(match: HTMLElement) {
  const pre = ddlPreRef.value;
  if (!pre) return;

  const preRect = pre.getBoundingClientRect();
  const matchRect = match.getBoundingClientRect();
  pre.scrollTop += matchRect.top - preRect.top - (pre.clientHeight - matchRect.height) / 2;
  pre.scrollLeft += matchRect.left - preRect.left - (pre.clientWidth - matchRect.width) / 2;
}

function syncDdlSearchMatches(scrollToActive = false) {
  const pre = ddlPreRef.value;
  if (!pre || activeTableInfoTab.value !== "ddl" || !searchQuery.value) {
    ddlSearchMatchCount.value = 0;
    ddlSearchMatchIndex.value = 0;
    return;
  }

  const matches = Array.from(pre.querySelectorAll<HTMLElement>("mark.ddl-search-match"));
  ddlSearchMatchCount.value = matches.length;
  if (matches.length === 0) {
    ddlSearchMatchIndex.value = 0;
    return;
  }

  ddlSearchMatchIndex.value = Math.min(ddlSearchMatchIndex.value, matches.length - 1);
  matches.forEach((match, index) => match.classList.toggle("ddl-search-match-active", index === ddlSearchMatchIndex.value));
  const activeMatch = matches[ddlSearchMatchIndex.value];
  if (scrollToActive && activeMatch) scrollDdlSearchMatchIntoView(activeMatch);
}

function navigateDdlSearch(delta: -1 | 1) {
  const count = ddlSearchMatchCount.value;
  if (count === 0) return;
  ddlSearchMatchIndex.value = (ddlSearchMatchIndex.value + delta + count) % count;
  syncDdlSearchMatches(true);
}

function onTableInfoSearchKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    searchQuery.value = "";
    return;
  }
  if (e.key !== "Enter" || activeTableInfoTab.value !== "ddl") return;
  e.preventDefault();
  navigateDdlSearch(e.shiftKey ? -1 : 1);
}

function onDdlKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === "a") {
    e.preventDefault();
    const el = ddlPreRef.value;
    if (!el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }
}
const ddlLoading = ref(false);
const ddlWidth = ref(settingsStore.editorSettings.tableInfoDrawerWidth);
const detailPanelHeight = ref(settingsStore.editorSettings.cellDetailDrawerWidth);
const mongoJsonPreviewWidth = ref(MONGO_JSON_PREVIEW_DEFAULT_WIDTH);
const isResizingDdl = ref(false);
const isResizingMongoJsonPreview = ref(false);
let ddlResizeStartX = 0;
let ddlResizeStartWidth = 0;
let detailResizeStartY = 0;
let detailResizeStartHeight = 0;
let mongoJsonPreviewResizeStartX = 0;
let mongoJsonPreviewResizeStartWidth = 0;
const indexesRequestGeneration = ref(0);
const showDropMongoIndexConfirm = ref(false);
const dropMongoIndexLoading = ref(false);
const pendingDropMongoIndex = ref<IndexInfo | null>(null);
const showDropAllMongoIndexesConfirm = ref(false);
const dropAllMongoIndexesLoading = ref(false);
const foreignKeys = ref<ForeignKeyInfo[]>([]);
const foreignKeysLoaded = ref(false);
const foreignKeysLoading = ref(false);
const foreignKeysError = ref("");
const foreignKeysRequestGeneration = ref(0);
const triggers = ref<TriggerInfo[]>([]);
const triggersLoaded = ref(false);
const triggersLoading = ref(false);
const triggersError = ref("");
const constraints = ref<ConstraintInfo[]>([]);
const constraintsLoaded = ref(false);
const constraintsLoading = ref(false);
const constraintsError = ref("");
const constraintsRequestGeneration = ref(0);
const partitioning = ref<PgTablePartitioning | null>(null);
const partitioningLoaded = ref(false);
const partitioningLoading = ref(false);
const partitioningError = ref("");
const partitioningRequestGeneration = ref(0);
const dorisLayout = ref<DorisTableLayout | null>(null);
const dorisLayoutLoading = ref(false);
const dorisLayoutLoaded = ref(false);
const dorisLayoutError = ref("");
const dorisLayoutRequestGeneration = ref(0);
// The Partitions tab is only offered for tables that actually are partitioned
// (a partitioned parent or a member partition). Probed lazily with the cheap
// partition-status query, not the full tree.
const isPartitionedTable = ref(false);
const partitionStatusResolved = ref(false);
// The Constraints tab hides foreign keys when a dedicated Foreign Keys tab is
// also shown (each constraint appears once; FK navigation stays in that tab).
const constraintsForTab = computed(() => constraintsForConstraintsTab(constraints.value, tableMetadataCapabilities.value.foreignKeys));
const searchQuery = ref("");
const activeTableInfoLoading = computed(() => {
  if (activeTableInfoTab.value === "info") return tableOverviewLoading.value;
  if (activeTableInfoTab.value === "ddl") return ddlLoading.value;
  if (activeTableInfoTab.value === "columns") return tableInfoColumnsLoading.value;
  if (activeTableInfoTab.value === "indexes") return indexesLoading.value;
  if (activeTableInfoTab.value === "foreignKeys") return foreignKeysLoading.value;
  if (activeTableInfoTab.value === "constraints") return constraintsLoading.value;
  if (activeTableInfoTab.value === "partitions") return partitioningLoading.value;
  if (activeTableInfoTab.value === "layout") return dorisLayoutLoading.value;
  return activeTableInfoTab.value === "triggers" && triggersLoading.value;
});
const cellDetailPanelLayout = computed(() => settingsStore.editorSettings.cellDetailPanelLayout);
const cellDetailPanelIsBottom = computed(() => cellDetailPanelLayout.value === "bottom");

watch([showCellDetail, showTableInfo], () => {
  if (useCanvasGridRows.value) nextTick(syncCanvasViewport);
});

watch(activeTableInfoTab, () => {
  searchQuery.value = "";
});

watch(
  () => [showTableInfo.value, activeTableInfoTab.value, props.tableMeta?.tableName],
  async ([shown]) => {
    if (!shown) {
      disconnectTableInfoHeader();
      return;
    }
    await nextTick();
    observeTableInfoHeader();
  },
  { immediate: true, flush: "post" },
);

watch([activeTableInfoTab, ddlLoading], ([tab, loading]) => {
  if (tab !== "ddl") return;
  if (loading) {
    ddlSearchMatchCount.value = 0;
    ddlSearchMatchIndex.value = 0;
    return;
  }
  void nextTick(() => {
    ddlPreRef.value?.focus();
    applyDdlSearchMarks(ddlPreRef.value, searchQuery.value);
    syncDdlSearchMatches(true);
  });
});

watch(
  () => settingsStore.editorSettings.tableInfoDrawerWidth,
  (width) => {
    if (!isResizingDdl.value) ddlWidth.value = width;
  },
);

watch(
  () => settingsStore.editorSettings.cellDetailDrawerWidth,
  (height) => {
    if (!isResizingDetail.value) detailPanelHeight.value = clampCellDetailPanelSize(height);
    scheduleActiveCellEditTextareaResize();
  },
);

watch(cellDetailPanelLayout, (layout) => {
  if (!isResizingDetail.value) detailPanelHeight.value = clampCellDetailPanelSize(detailPanelHeight.value, layout);
  scheduleActiveCellEditTextareaResize();
});

watch([cellDetailPanelActive, activeCellDetail, cellDetailPanelIsBottom, detailPanelHeight], scheduleActiveCellEditTextareaResize);

const ddlDrawerStyle = computed(() => ({
  width: `min(${ddlWidth.value}px, 100%)`,
  maxWidth: "100%",
}));

const detailPanelStyle = computed(() =>
  cellDetailPanelIsBottom.value
    ? {
        height: "100%",
      }
    : { width: `${detailPanelHeight.value}px` },
);

const mongoJsonPreviewStyle = computed(() => ({
  width: `${mongoJsonPreviewWidth.value}px`,
}));

const contentGridStyle = computed(() => {
  const hasRightCellDetail = !cellDetailPanelIsBottom.value && cellDetailPanelActive.value && (cellDetailPanelPinned.value || !!activeCellDetail.value);
  const rightPanelWidth = hasRightCellDetail ? detailPanelHeight.value : mongoJsonPreviewOpen.value ? mongoJsonPreviewWidth.value : 0;
  const hasRightPanel = hasRightCellDetail || mongoJsonPreviewOpen.value;
  // Keep this track explicit. WebKit can resolve a nested min() track sizing
  // function to zero when sibling tracks are currently collapsed, which
  // leaves the panel rendered but compresses its contents to a narrow strip.
  const columnLookupWidthPx = goToColumnOpen.value ? GO_TO_COLUMN_PANEL_WIDTH : 0;
  const columnLookupTrack = goToColumnOpen.value ? `${columnLookupWidthPx}px` : "0px";
  const tableInfoAvailableWidth = `max(0px, calc(100% - ${rightPanelWidth + columnLookupWidthPx}px))`;
  const tableInfoTrack = showTableInfo.value ? `minmax(0, min(${ddlWidth.value}px, ${tableInfoAvailableWidth}))` : "0px";
  const detailTrack = hasRightPanel ? `minmax(0, min(${rightPanelWidth}px, 100%))` : "0px";

  if (cellDetailPanelIsBottom.value && showCellDetail.value && activeCellDetail.value) {
    return {
      gridTemplateColumns: `minmax(0, 1fr) ${columnLookupTrack} ${tableInfoTrack}`,
      gridTemplateRows: `minmax(${cellDetailTableMinVisibleHeight.value}px, 1fr) minmax(0, min(${detailPanelHeight.value}px, 70vh, ${CELL_DETAIL_PANEL_MAX_HEIGHT}px, calc(100% - ${cellDetailTableMinVisibleHeight.value}px)))`,
    };
  }

  return {
    gridTemplateColumns: `minmax(0, 1fr) ${columnLookupTrack} ${tableInfoTrack} ${detailTrack}`,
    gridTemplateRows: "minmax(0, 1fr)",
  };
});

function toggleCellDetailPanelLayout() {
  if (cellDetailPanelPinned.value) showCellDetail.value = !!activeCellDetail.value;
  setCellDetailPanelLayout(cellDetailPanelIsBottom.value ? "right" : "bottom");
}

function togglePinnedCellDetailPanel() {
  if (cellDetailPanelPinned.value) showCellDetail.value = !!activeCellDetail.value;
  setCellDetailPanelLayout(cellDetailPanelPinned.value ? "right" : "right-pinned");
}

function setCellDetailPanelLayout(nextLayout: typeof cellDetailPanelLayout.value) {
  const nextSize = clampCellDetailPanelSize(detailPanelHeight.value, nextLayout);
  detailPanelHeight.value = nextSize;
  settingsStore.updateEditorSettings({
    ...(nextLayout !== "bottom" ? { cellDetailDrawerWidth: nextSize } : {}),
    cellDetailPanelLayout: nextLayout,
  });
}

const tableMetadataCapabilities = computed(() => getTableMetadataCapabilities(resolvedDatabaseType.value));
const tableStructureDatabase = computed(() => props.tableMeta?.database ?? props.database);
const canOpenTableStructureEditor = computed(() => !!props.connectionId && hasTableStructureDatabaseContext(resolvedDatabaseType.value, tableStructureDatabase.value, props.tableMeta?.schema) && !!props.tableMeta?.tableName && supportsTableStructureEditing(resolvedDatabaseType.value));
const tableInfoToolbarCapability = computed<DataGridToolbarActionCapability>(() => ({
  label: "DDL",
  tooltip: t("contextMenu.viewDdl"),
  visible: props.context === "results" && !props.queryMultiSource && !!props.connectionId && hasTableStructureDatabaseContext(resolvedDatabaseType.value, tableStructureDatabase.value, props.tableMeta?.schema) && !!props.tableMeta?.tableName && tableMetadataCapabilities.value.ddl,
  active: showTableInfo.value && activeTableInfoTab.value === "ddl",
  onTrigger: () => toggleTableInfo("ddl"),
}));
const goToColumnToolbarCapability = computed<DataGridToolbarActionCapability>(() => ({
  label: t("grid.goToColumn"),
  tooltip: goToColumnTooltip.value,
  visible: props.result.columns.length > 0,
  active: goToColumnOpen.value,
  onTrigger: () => {
    toggleGoToColumn();
  },
}));
const mongoConnectionConfig = resolvedConnectionConfig;
const canManageMongoIndexes = computed(() => resolvedDatabaseType.value === "mongodb" && !!props.connectionId && !!props.database && !!props.tableMeta?.tableName && supportsMongoIndexMutations(mongoConnectionConfig.value, props.tableMeta?.tableType));
const canShowTableIndexes = computed(() => tableMetadataCapabilities.value.indexes && (resolvedDatabaseType.value !== "mongodb" || mongoCollectionSupportsIndexes(props.tableMeta?.tableType)));

async function probeTablePartitionStatus() {
  const connectionId = props.connectionId;
  const database = props.database;
  const schema = props.tableMeta?.schema || props.schema || (isSchemaAware(resolvedDatabaseType.value) ? "" : props.database) || "";
  const tableName = props.tableMeta?.tableName;
  const identity = currentIndexTableIdentity.value;
  if (!tableMetadataCapabilities.value.partitions || !connectionId || !database || !tableName || !identity) {
    isPartitionedTable.value = false;
    partitionStatusResolved.value = true;
    return;
  }
  try {
    const status = await api.getTablePartitionStatus(connectionId, database, schema, tableName);
    if (identity !== currentIndexTableIdentity.value) return;
    isPartitionedTable.value = status.isPartitionedParent || status.isPartition;
  } catch {
    // Fail closed: hide the tab rather than offering one that cannot load.
    if (identity !== currentIndexTableIdentity.value) return;
    isPartitionedTable.value = false;
  } finally {
    if (identity === currentIndexTableIdentity.value) partitionStatusResolved.value = true;
  }
}

const metadataLoaders = useDataGridTableMetadataLoaders({
  props,
  ddlPreferences,
  state: {
    ddlContent: rawDdlContent,
    ddlLoading,
    tableInfoColumns,
    tableInfoColumnsLoading,
    tableOwner,
    tableOwnerLoading,
    tableOwnerError,
    indexes,
    indexesLoaded,
    indexesLoading,
    indexesError,
    foreignKeys,
    foreignKeysLoaded,
    foreignKeysLoading,
    foreignKeysError,
    triggers,
    triggersLoaded,
    triggersLoading,
    triggersError,
    constraints,
    constraintsLoaded,
    constraintsLoading,
    constraintsError,
    partitioning,
    partitioningLoaded,
    partitioningLoading,
    partitioningError,
    partitioningRequestGeneration,
    tableInfoColumnsRequestGeneration,
    tableOwnerRequestGeneration,
    indexesRequestGeneration,
    foreignKeysRequestGeneration,
    constraintsRequestGeneration,
  },
  settingsStore,
  connectionStore,
  resolvedDatabaseType,
  canShowTableIndexes,
  showTableInfo,
  toast,
  formatBackendError: (error) => translateBackendError(t, error),
  toastMongoIndexRefreshError: (message) => toast(t("contextMenu.mongoIndexRefreshFailed", { message }), 5000),
});

const { ddlError, fetchDdl, fetchTableInfoColumns, fetchTableOwner, currentIndexTableIdentity, fetchIndexes, refreshMongoIndexMetadataAfterMutation, currentForeignKeyTableIdentity, fetchForeignKeys: fetchForeignKeysMetadata, fetchTriggers, fetchConstraints, fetchPartitions } = metadataLoaders;

watch(
  () => ddlPreferences.value.separateDdlIndexes,
  () => {
    if ((resolvedDatabaseType.value === "oracle" || resolvedDatabaseType.value === "oceanbase-oracle") && showTableInfo.value && activeTableInfoTab.value === "ddl") void fetchDdl(false);
  },
);

async function fetchTableOverview(force = false) {
  const connectionId = props.connectionId;
  const database = props.database;
  const schema = props.tableMeta?.schema;
  const tableName = props.tableMeta?.tableName;
  if (!connectionId || !database || !tableName) return;
  if (!force && tableOverviewLoaded.value) return;
  const generation = ++tableOverviewRequestGeneration.value;
  tableOverviewLoading.value = true;
  try {
    // Both lookups are best-effort: drivers without statistics support simply
    // leave the corresponding rows hidden in the overview tab.
    const [stats, comment] = await Promise.all([
      api.listObjectStatistics(connectionId, database, schema ?? "").catch((error) => {
        console.debug("table overview statistics unavailable", error);
        return [] as ObjectStatistics[];
      }),
      api.getTableComment(connectionId, database, schema ?? "", tableName, props.tableMeta?.catalog).catch((error) => {
        console.debug("table overview comment unavailable", error);
        return null;
      }),
    ]);
    if (generation !== tableOverviewRequestGeneration.value) return;
    tableOverviewStats.value = findTableStatistics(stats, tableName, schema) ?? null;
    tableOverviewComment.value = comment || null;
    tableOverviewLoaded.value = true;
  } finally {
    if (generation === tableOverviewRequestGeneration.value) tableOverviewLoading.value = false;
  }
}
tableMetadataLoaderFetchForeignKeys = fetchForeignKeysMetadata;
const tableInfoTabs = computed(() => {
  const tabs: TableInfoTabItem[] = [];
  tabs.push({ id: "info", label: t("grid.tableInfoOverview"), icon: Info });
  if (tableMetadataCapabilities.value.ddl) {
    tabs.push({ id: "ddl", label: "DDL", icon: Code2 });
  }
  if (tableMetadataCapabilities.value.columns) {
    tabs.push({
      id: "columns",
      label: t("grid.tableInfoColumns"),
      icon: ListTree,
      count: tableInfoColumns.value.length,
    });
  }
  if (canShowTableIndexes.value) {
    tabs.push({
      id: "indexes",
      label: t("grid.tableInfoIndexes"),
      icon: KeyRound,
      count: indexes.value.length,
    });
  }
  if (tableMetadataCapabilities.value.foreignKeys) {
    tabs.push({
      id: "foreignKeys",
      label: t("grid.tableInfoForeignKeys"),
      icon: Link2,
      count: foreignKeys.value.length,
    });
  }
  if (tableMetadataCapabilities.value.constraints) {
    tabs.push({
      id: "constraints",
      label: t("grid.tableInfoConstraints"),
      icon: ShieldCheck,
      count: constraintsForTab.value.length,
    });
  }
  if (tableMetadataCapabilities.value.triggers) {
    tabs.push({
      id: "triggers",
      label: t("grid.tableInfoTriggers"),
      icon: RotateCcw,
      count: triggers.value.length,
    });
  }
  if (tableMetadataCapabilities.value.partitions && isPartitionedTable.value) {
    tabs.push({
      id: "partitions",
      label: t("structureEditor.partitions"),
      icon: Network,
      count: partitioning.value?.partitions.length,
    });
  }
  if (tableMetadataCapabilities.value.layout && !isDataGridViewTable(props.tableMeta?.tableType)) {
    tabs.push({
      id: "layout",
      label: t("dorisLayout.tab"),
      icon: Network,
      count: dorisLayout.value?.partitions.length,
    });
  }
  if (tableDependencyTarget.value) tabs.push({ id: "relations", label: t("objectRelations.title"), icon: Network });
  return tabs;
});
const tableInfoTabListStyle = computed(() => ({
  gridTemplateColumns: `repeat(${tableInfoTabs.value.length}, minmax(0, 1fr))`,
}));

async function toggleTableInfo(tab?: TableInfoTab) {
  // Kept-alive grids retain local state, so only a closed drawer should refresh
  // from the shared preference; an open drawer keeps its current working tab.
  const nextTab = tableInfoTabForDrawerToggle(showTableInfo.value, activeTableInfoTab.value, settingsStore.editorSettings.tableInfoActiveTab, tab);
  if (showTableInfo.value && activeTableInfoTab.value === nextTab) {
    showTableInfo.value = false;
    return;
  }
  showTableInfo.value = true;
  await selectTableInfoTab(nextTab);
}

function toggleTableInfoDrawerPinned() {
  settingsStore.updateEditorSettings({ tableInfoDrawerPinned: !tableInfoDrawerPinned.value });
}

async function selectTableInfoTab(tab: TableInfoTab, options: { restore?: boolean } = {}) {
  // The drawer is often opened after the table was already selected, so the
  // partition status may never have been probed; do it here (once) before the
  // tab list is consulted, or the Partitions tab would be missing entirely.
  if (tab !== "relations" && !partitionStatusResolved.value) await probeTablePartitionStatus();
  const tabSupported = tableInfoTabs.value.some((item) => item.id === tab);
  const nextTab = tabSupported ? tab : tableInfoTabs.value[0]?.id;
  if (!nextTab) return;
  activeTableInfoTab.value = nextTab;
  if (tabSupported && !options.restore) settingsStore.updateEditorSettings({ tableInfoActiveTab: tab });
  if (nextTab === "info") await fetchTableOverview();
  else if (nextTab === "ddl") await fetchDdl(!options.restore);
  else if (nextTab === "indexes") await fetchIndexes();
  else if (nextTab === "foreignKeys") await fetchForeignKeys();
  else if (nextTab === "constraints") await fetchConstraints();
  else if (nextTab === "triggers") await fetchTriggers();
  else if (nextTab === "partitions") await fetchPartitions();
  else if (nextTab === "layout") await fetchDorisLayout();
}

async function fetchDorisLayout(force = false) {
  if (!tableMetadataCapabilities.value.layout || !props.connectionId || !props.tableMeta?.tableName) return;
  if (dorisLayoutLoaded.value && !force) return;
  const generation = ++dorisLayoutRequestGeneration.value;
  dorisLayoutLoading.value = true;
  dorisLayoutError.value = "";
  try {
    const value = await loadDorisTableLayout({
      connectionId: props.connectionId,
      database: props.database ?? props.tableMeta.database ?? "",
      schema: props.tableMeta.schema || props.tableMeta.database || props.database || "",
      tableName: props.tableMeta.tableName,
      catalog: props.tableMeta.catalog,
      queryTimeoutSecs: connectionStore.getConfig(props.connectionId)?.query_timeout_secs,
      forceDdl: force,
    });
    if (generation !== dorisLayoutRequestGeneration.value) return;
    dorisLayout.value = value;
    dorisLayoutLoaded.value = true;
  } catch (error) {
    if (generation !== dorisLayoutRequestGeneration.value) return;
    dorisLayout.value = null;
    dorisLayoutError.value = String((error as Error)?.message ?? error);
  } finally {
    if (generation === dorisLayoutRequestGeneration.value) dorisLayoutLoading.value = false;
  }
}

watch(
  () => [props.tableInfoTab, props.connectionId, props.database, props.tableMeta?.database, props.tableMeta?.catalog, props.tableMeta?.schema, props.tableMeta?.tableName] as const,
  ([tab]) => {
    if (tab) void selectTableInfoTab(tab);
  },
  { immediate: true },
);

watch(
  () => props.autoShowTableInfo,
  (shouldShow) => {
    if (!shouldShow || !props.tableMeta) return;
    showTableInfo.value = true;
    void selectTableInfoTab(activeTableInfoTab.value);
  },
  { immediate: !restoreTableInfo },
);

async function refreshActiveTableInfo() {
  if (!showTableInfo.value || !props.tableMeta) return;
  if (canShowTableOwner.value) void fetchTableOwner(true);

  if (activeTableInfoTab.value === "info") {
    tableOverviewLoaded.value = false;
    await fetchTableOverview();
  } else if (activeTableInfoTab.value === "ddl") await fetchDdl(true);
  else if (activeTableInfoTab.value === "columns") await fetchTableInfoColumns(true);
  else if (activeTableInfoTab.value === "indexes") {
    indexesLoaded.value = false;
    await fetchIndexes();
  } else if (activeTableInfoTab.value === "foreignKeys") {
    foreignKeysLoaded.value = false;
    await fetchForeignKeys();
  } else if (activeTableInfoTab.value === "constraints") {
    constraintsLoaded.value = false;
    await fetchConstraints();
  } else if (activeTableInfoTab.value === "triggers") {
    triggersLoaded.value = false;
    await fetchTriggers();
  } else if (activeTableInfoTab.value === "partitions") {
    partitioningLoaded.value = false;
    await fetchPartitions(true);
  } else if (activeTableInfoTab.value === "layout") {
    dorisLayoutLoaded.value = false;
    await fetchDorisLayout(true);
  }
}

// 手动刷新会重新发布 tableMeta（例如 catalog/database 从 undefined 变成具体值），
// 但表身份没有变化。此时清空 indexes 会让表头索引标识闪断（#12093），所以同表刷新
// 只把缓存标记为过期、保留当前标识直到新结果返回，只有真正切换表才清空。
let lastMetadataIndexTableIdentity = currentIndexTableIdentity.value;
watch(
  () => [props.connectionId, props.database, props.tableMeta?.database, props.tableMeta?.catalog, props.tableMeta?.schema, props.tableMeta?.tableName],
  () => {
    tableInfoColumns.value = props.tableMeta?.columns ?? [];
    tableInfoColumnsLoading.value = false;
    tableInfoColumnsRequestGeneration.value += 1;
    tableOwner.value = null;
    tableOwnerLoading.value = false;
    tableOwnerError.value = "";
    tableOwnerRequestGeneration.value += 1;
    tableOverviewStats.value = null;
    tableOverviewComment.value = null;
    tableOverviewLoading.value = false;
    tableOverviewLoaded.value = false;
    tableOverviewRequestGeneration.value += 1;
    rawDdlContent.value = "";
    const indexTableIdentity = currentIndexTableIdentity.value;
    const indexCacheAction = columnIndexCacheAction(lastMetadataIndexTableIdentity, indexTableIdentity, indexesLoaded.value);
    lastMetadataIndexTableIdentity = indexTableIdentity;
    if (indexCacheAction === "reset") {
      indexes.value = [];
      indexesLoaded.value = false;
      indexesLoading.value = false;
      indexesError.value = "";
      indexesRequestGeneration.value += 1;
    } else if (indexCacheAction === "keep-refresh") {
      indexesLoaded.value = false;
    }
    foreignKeys.value = [];
    foreignKeysLoaded.value = false;
    foreignKeysLoading.value = false;
    foreignKeysError.value = "";
    foreignKeysRequestGeneration.value += 1;
    triggers.value = [];
    triggersLoaded.value = false;
    triggersError.value = "";
    constraints.value = [];
    constraintsLoaded.value = false;
    constraintsLoading.value = false;
    constraintsError.value = "";
    constraintsRequestGeneration.value += 1;
    partitioning.value = null;
    partitioningLoaded.value = false;
    partitioningLoading.value = false;
    partitioningError.value = "";
    partitioningRequestGeneration.value += 1;
    dorisLayout.value = null;
    dorisLayoutLoaded.value = false;
    dorisLayoutLoading.value = false;
    dorisLayoutError.value = "";
    dorisLayoutRequestGeneration.value += 1;
    isPartitionedTable.value = false;
    partitionStatusResolved.value = false;
    // 表身份变更后，主动触发索引加载，确保索引指示器在切换表后立即可见
    if (showIndexIndicatorsInHeader.value && canShowTableIndexes.value && currentIndexTableIdentity.value) {
      void fetchIndexes();
    }
    if (props.autoShowTableInfo && props.tableMeta) showTableInfo.value = true;
    if (showTableInfo.value) selectTableInfoTab(activeTableInfoTab.value);
    if (showTableInfo.value) void fetchTableOwner();
  },
);

watch(
  () => props.tableMeta?.columns,
  (columns) => {
    if (!tableInfoColumnsLoading.value) tableInfoColumns.value = columns ?? [];
  },
);

watch([showTableInfo, canShowTableOwner], ([shown, supported]) => {
  if (shown && supported && !tableOwnerLoading.value && tableOwner.value === null && !tableOwnerError.value) void fetchTableOwner();
});

watch(
  () => [showIndexIndicatorsInHeader.value, canShowTableIndexes.value, currentIndexTableIdentity.value] as const,
  ([showIndicators, canShowIndexes, tableIdentity]) => {
    if (showIndicators && canShowIndexes && tableIdentity) void fetchIndexes();
  },
  { immediate: true },
);

// ---- 外键单元格跳转 ----
const columnForeignKeyMap = computed(() => buildColumnForeignKeyMap(foreignKeys.value));
const foreignKeyNavigationEnabled = computed(() => !!props.connectionId && !!props.tableMeta?.tableName && tableMetadataCapabilities.value.foreignKeys);
const resolvedForeignKeySourceColumns = computed(() =>
  foreignKeyNavigationSourceColumns({
    sourceColumns: props.sourceColumns,
    displaySourceColumns: props.queryDisplaySourceColumns,
    resultColumnCount: props.result.columns.length,
    tableMeta: props.tableMeta,
  }),
);

function cellForeignKeyAssociation(actualColIdx: number): ForeignKeyAssociation | null {
  if (!foreignKeyNavigationEnabled.value) return null;
  const columnName = foreignKeySourceColumnName({
    context: props.context,
    resultColumns: props.result.columns,
    sourceColumns: resolvedForeignKeySourceColumns.value,
    columnIndex: actualColIdx,
  });
  if (!columnName) return null;
  return columnForeignKeyMap.value.get(columnName.toLowerCase()) ?? null;
}

function formatterForeignKeyForColumn(columnIndex: number): ForeignKeyInfo | undefined {
  return singleColumnForeignKey(cellForeignKeyAssociation(columnIndex));
}

function savedForeignKeyDisplayConfig(columnIndex: number): ForeignKeyDisplayConfig | undefined {
  const formatter = savedColumnFormatter(columnIndex);
  if (formatter?.kind !== "foreign-key-display") return undefined;
  const foreignKey = formatterForeignKeyForColumn(columnIndex);
  return foreignKeyDisplayConfigIsUsable(formatter, foreignKey, props.tableMeta?.schema || props.schema) ? formatter : undefined;
}

async function loadForeignKeyDisplayLabels() {
  const requestGeneration = foreignKeyDisplayRequests.beginGeneration();
  foreignKeyDisplayLabels.value = new Map();
  clearCellFormatCache();
  scheduleCanvasDraw();
  if (!props.connectionId || !props.tableMeta) return;

  const configuredColumns = props.result.columns.flatMap((_, columnIndex) => (savedForeignKeyDisplayConfig(columnIndex) ? [columnIndex] : []));
  await Promise.all(
    configuredColumns.map(async (columnIndex) => {
      const config = savedForeignKeyDisplayConfig(columnIndex);
      if (!config) return;
      const schema = config.refSchema || props.tableMeta?.schema || props.schema || (isSchemaAware(resolvedDatabaseType.value) ? "" : props.database) || "";
      try {
        const columns = await foreignKeyDisplayRequests.request(requestGeneration, JSON.stringify(["columns", props.connectionId, props.database || "", props.tableMeta?.catalog || "", schema, config.refTable]), () =>
          api.getColumns(props.connectionId!, props.database || "", schema, config.refTable, props.tableMeta?.catalog),
        );
        if (!columns || !foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
        const refColumnInfo = columns.find((column) => column.name === config.refColumn);
        if (!refColumnInfo) return;
        if (config.referenceMode === "manual") {
          const referenceKeys = await foreignKeyDisplayRequests.request(requestGeneration, JSON.stringify(["reference-keys", props.connectionId, props.database || "", props.tableMeta?.catalog || "", schema, config.refTable]), () =>
            api.listReferenceKeys(props.connectionId!, props.database || "", schema, config.refTable, props.tableMeta?.catalog),
          );
          if (!referenceKeys || !foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
          if (!manualReferenceKeyColumnIsUnique(columns, referenceKeys, config.refColumn, config.filter)) {
            appendDebugLog("warn", "[DBX][DataGrid:foreign-key-display:unsafe-manual-reference]", {
              column: props.result.columns[columnIndex],
              reference: `${schema}.${config.refTable}.${config.refColumn}`,
            });
            return;
          }
        }
        const keyDataType = refColumnInfo.data_type;
        const values = collectForeignKeyDisplayValues(props.result.rows, columnIndex, keyDataType);
        if (!values.length) return;
        const labels = new Map<string, string>();
        for (const batch of splitForeignKeyDisplayValues(values)) {
          if (!foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
          const whereInput = await buildColumnValuesFilterCondition({
            databaseType: resolvedDatabaseType.value,
            identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
            compatibilityMode: gridCompatibilityMode.value,
            columnName: config.refColumn,
            columnInfo: refColumnInfo,
            values: batch,
          });
          if (!whereInput) continue;
          let lookupWhereInput = whereInput;
          if (config.filter) {
            const filter = config.filter;
            const filterColumnInfo = columns.find((column) => column.name === filter.column);
            const filterCondition = await buildDataGridContextFilterCondition({
              databaseType: resolvedDatabaseType.value,
              identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
              compatibilityMode: gridCompatibilityMode.value,
              columnName: filter.column,
              mode: filter.mode,
              value: !filterModeNeedsValue(filter.mode) || filterModeUsesList(filter.mode) ? null : parseFilterValue(filter.value ?? "", filterColumnInfo, resolvedDatabaseType.value),
              values: filterModeUsesList(filter.mode) ? parseFilterValues(filter.value ?? "", filterColumnInfo, resolvedDatabaseType.value) : undefined,
              endValue: filterModeUsesRange(filter.mode) ? parseFilterValue(filter.endValue ?? "", filterColumnInfo, resolvedDatabaseType.value) : undefined,
              columnInfo: filterColumnInfo,
            });
            lookupWhereInput = combineWhereInputs(whereInput, filterCondition) ?? whereInput;
          }
          const sql = await buildTableSelectSql({
            databaseType: resolvedDatabaseType.value,
            driverProfile: connectionStore.getConfig(props.connectionId!)?.driver_profile,
            serverVersion: connectionStore.getConfig(props.connectionId!)?.database_info?.productVersion,
            identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
            catalog: props.tableMeta?.catalog,
            database: props.database,
            schema,
            tableName: config.refTable,
            columns: [config.refColumn, config.displayColumn],
            includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
            whereInput: lookupWhereInput,
            limit: batch.length,
          });
          if (!foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
          const requestKey = foreignKeyDisplayLookupRequestKey({
            connectionId: props.connectionId!,
            database: props.executionDatabase ?? props.database ?? "",
            catalog: props.tableMeta?.catalog,
            schema,
            table: config.refTable,
            refColumn: config.refColumn,
            displayColumn: config.displayColumn,
            keyDataType,
            filter: config.filter,
            values: batch,
          });
          const result = await foreignKeyDisplayRequests.request(requestGeneration, requestKey, () =>
            api.executeQuery(props.connectionId!, props.executionDatabase ?? props.database ?? "", sql, schema, undefined, {
              maxRows: batch.length,
              fetchSize: batch.length,
              pageSize: batch.length,
            }),
          );
          if (!result || !foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
          for (const [key, label] of foreignKeyDisplayMapFromResult(result, config.refColumn, config.displayColumn, keyDataType)) if (!labels.has(key)) labels.set(key, label);
        }
        if (!foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
        const next = new Map(foreignKeyDisplayLabels.value);
        next.set(columnIndex, { keyDataType, labels });
        foreignKeyDisplayLabels.value = next;
      } catch (error: any) {
        if (!foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
        appendDebugLog("warn", "[DBX][DataGrid:foreign-key-display:error]", {
          column: props.result.columns[columnIndex],
          message: String(error?.message || error),
        });
      }
    }),
  );
  if (!foreignKeyDisplayRequests.isCurrent(requestGeneration)) return;
  clearCellFormatCache();
  scheduleCanvasDraw();
}

watch(
  () => [props.result, currentForeignKeyTableIdentity.value, foreignKeysLoaded.value, JSON.stringify(settingsStore.editorSettings.columnFormatters)] as const,
  () => {
    void loadForeignKeyDisplayLabels();
  },
  { immediate: true },
);

function canvasCellForeignKey(rowIndex: number, actualColIdx: number): ForeignKeyInfo | null {
  const association = cellForeignKeyAssociation(actualColIdx);
  if (!association) return null;
  const item = displayItemAt(rowIndex);
  if (!item) return null;
  const cells = foreignKeyAssociationCells({
    association,
    context: props.context,
    resultColumns: props.result.columns,
    sourceColumns: resolvedForeignKeySourceColumns.value,
    row: item.data,
  });
  return cells ? association.foreignKey : null;
}

// 外键跳转按钮需要 FK 元数据：表身份就绪即后台加载（fetchForeignKeys 自带去重，
// 上方 reset watch 先清旧表状态）
watch(
  () => [props.connectionId, props.database, props.tableMeta?.catalog, props.tableMeta?.schema, props.tableMeta?.tableName],
  () => {
    if (foreignKeyNavigationEnabled.value) void fetchForeignKeys();
  },
  { immediate: true },
);

/** Referenced table and the WHERE condition that selects the row a foreign-key cell points to. */
async function foreignKeyReferenceTarget(rowIndex: number, actualColIdx: number) {
  const association = cellForeignKeyAssociation(actualColIdx);
  const item = displayItemAt(rowIndex);
  if (!association || !item || !props.connectionId) return null;
  let cells = foreignKeyAssociationCells({
    association,
    context: props.context,
    resultColumns: props.result.columns,
    sourceColumns: resolvedForeignKeySourceColumns.value,
    row: item.data,
  });
  if (!cells) return null;
  const resolved = await resolveLargeValueCells(
    [item.id],
    cells.map((cell) => cell.columnIndex),
  );
  const resolvedRow = resolved.get(item.id);
  if (resolvedRow) {
    cells = cells.map((cell) => (resolvedRow.has(cell.columnIndex) ? { ...cell, value: resolvedRow.get(cell.columnIndex) ?? null } : cell));
    if (cells.some((cell) => cell.value === null)) throw new Error(t("grid.largeValueRowUnavailable"));
  }
  const conditions = await Promise.all(
    cells.map(({ foreignKey, value }) =>
      buildColumnValueFilterCondition({
        databaseType: resolvedDatabaseType.value,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connectionId),
        compatibilityMode: gridCompatibilityMode.value,
        columnName: foreignKey.ref_column,
        columnInfo: props.tableMeta?.columns.find((column) => column.name.toLowerCase() === foreignKey.column.toLowerCase()),
        rawValue: String(value),
      }),
    ),
  );
  const condition = combineForeignKeyConditions(conditions);
  if (!condition) return null;
  return foreignKeyNavigationTarget({
    connectionId: props.connectionId,
    database: props.database || props.tableMeta?.database || "",
    currentSchema: props.tableMeta?.schema || props.schema,
    fk: association.foreignKey,
    whereInput: condition,
    connection: connectionStore.getConfig(props.connectionId),
    databaseType: resolvedDatabaseType.value,
  });
}

async function navigateToForeignKeyCell(rowIndex: number, actualColIdx: number) {
  try {
    const target = await foreignKeyReferenceTarget(rowIndex, actualColIdx);
    if (target) await openTableTarget(target);
  } catch (e: any) {
    toast(String(e?.message || e), 5000);
  }
}

// ---- 单元格详情面板的“引用行”标签：就地预览外键指向的那一行 ----
const idleForeignKeyRowPreview = (): ForeignKeyRowPreviewState => ({ status: "idle", table: "", columns: [], row: [], message: "" });
const foreignKeyRowPreview = ref<ForeignKeyRowPreviewState>(idleForeignKeyRowPreview());
let foreignKeyRowPreviewGeneration = 0;

async function loadForeignKeyRowPreview() {
  const generation = ++foreignKeyRowPreviewGeneration;
  const cell = detailCell.value;
  const connectionId = props.connectionId;
  const isCurrent = () => generation === foreignKeyRowPreviewGeneration && props.connectionId === connectionId;
  if (!cell || !connectionId) {
    foreignKeyRowPreview.value = idleForeignKeyRowPreview();
    return;
  }
  foreignKeyRowPreview.value = { ...idleForeignKeyRowPreview(), status: "loading" };
  let table = "";
  try {
    const target = await foreignKeyReferenceTarget(cell.rowIndex, cell.col);
    if (!isCurrent()) return;
    if (!target) {
      foreignKeyRowPreview.value = idleForeignKeyRowPreview();
      return;
    }
    table = [target.schema, target.tableName].filter(Boolean).join(".");
    const connection = connectionStore.getConfig(connectionId);
    const sql = await buildTableSelectSql({
      databaseType: resolvedDatabaseType.value,
      driverProfile: connection?.driver_profile,
      serverVersion: connection?.database_info?.productVersion,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(connectionId),
      catalog: props.tableMeta?.catalog,
      database: target.database,
      schema: target.schema,
      tableName: target.tableName,
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      whereInput: target.whereInput,
      limit: 1,
    });
    if (!isCurrent()) return;
    const result = await api.executeQuery(connectionId, target.database ?? props.executionDatabase ?? props.database ?? "", sql, target.schema, undefined, { maxRows: 1, fetchSize: 1, pageSize: 1 });
    if (!isCurrent()) return;
    foreignKeyRowPreview.value = result.rows.length > 0 ? { status: "ready", table, columns: result.columns, row: result.rows[0], message: "" } : { ...idleForeignKeyRowPreview(), status: "empty", table };
  } catch (error: any) {
    if (!isCurrent()) return;
    foreignKeyRowPreview.value = { ...idleForeignKeyRowPreview(), status: "error", table, message: String(error?.message || error) };
  }
}

watch(
  () => [activeCellDetailTab.value, detailCell.value?.rowIndex, detailCell.value?.col, props.result, props.connectionId] as const,
  ([tab]) => {
    if (tab === "foreignKey") void loadForeignKeyRowPreview();
    else foreignKeyRowPreviewGeneration += 1;
  },
);

function contextForeignKeyMenuItem(): CellMenuItem | null {
  const cell = contextCell.value;
  if (!cell || cell.col < 0) return null;
  const association = cellForeignKeyAssociation(cell.col);
  const item = contextRowItem.value;
  if (
    !association ||
    !item ||
    !foreignKeyAssociationCells({
      association,
      context: props.context,
      resultColumns: props.result.columns,
      sourceColumns: props.sourceColumns,
      row: item.data,
    })
  )
    return null;
  const fk = association.foreignKey;
  return {
    cellMenuActionId: "foreignKey",
    label: t("grid.foreignKeyNavigate", { table: fk.ref_table }),
    icon: ArrowUpRight,
    action: () => {
      void navigateToForeignKeyCell(cell.rowIndex, cell.col);
    },
  };
}

if (showTableInfo.value && props.tableMeta && props.connectionId) {
  void selectTableInfoTab(activeTableInfoTab.value, { restore: restoreTableInfo });
}

function copyDdl() {
  if (ddlLoading.value || ddlError.value || !ddlContent.value) return;
  copyText(ddlContent.value);
}

function openTableStructureEditor(initialTab: TableInfoTab = "columns"): boolean {
  const database = tableStructureDatabase.value;
  if (!props.connectionId || database == null || !props.tableMeta?.tableName || !canOpenTableStructureEditor.value) return false;
  const metaTableType = (props.tableMeta.tableType || "").toUpperCase();
  const tableType = metaTableType === "MATERIALIZED_VIEW" ? "materialized_view" : metaTableType === "VIEW" ? "view" : "table";
  queryStore.openTableStructure(props.connectionId, database, props.tableMeta.schema, props.tableMeta.tableName, initialTab === "relations" ? "columns" : initialTab, undefined, props.tableMeta.catalog, tableType);
  return true;
}

function toggleDdlWrap() {
  settingsStore.updateEditorSettings({
    tableDdlWordWrap: !settingsStore.editorSettings.tableDdlWordWrap,
  });
}

function onDataGridTopbarFixedActionWheel(event: WheelEvent) {
  if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
  event.preventDefault();
  event.stopPropagation();
}

function onDdlResizeStart(event: MouseEvent) {
  isResizingDdl.value = true;
  ddlResizeStartX = event.clientX;
  ddlResizeStartWidth = ddlWidth.value;
  document.body.classList.add("select-none", "cursor-col-resize");
  window.addEventListener("mousemove", onDdlResizeMove);
  window.addEventListener("mouseup", onDdlResizeEnd);
}

function onDdlResizeMove(event: MouseEvent) {
  if (!isResizingDdl.value) return;
  const nextWidth = ddlResizeStartWidth + ddlResizeStartX - event.clientX;
  ddlWidth.value = Math.min(Math.max(nextWidth, TABLE_INFO_DRAWER_MIN_WIDTH), DRAWER_MAX_WIDTH);
}

function onDdlResizeEnd() {
  if (isResizingDdl.value) {
    settingsStore.updateEditorSettings({
      tableInfoDrawerWidth: ddlWidth.value,
    });
  }
  isResizingDdl.value = false;
  document.body.classList.remove("select-none", "cursor-col-resize");
  window.removeEventListener("mousemove", onDdlResizeMove);
  window.removeEventListener("mouseup", onDdlResizeEnd);
}

function onDetailResizeStart(event: MouseEvent) {
  isResizingDetail.value = true;
  // 底部布局拖顶部边缘(垂直/clientY),右侧布局拖左边缘(水平/clientX)
  detailResizeStartY = cellDetailPanelIsBottom.value ? event.clientY : event.clientX;
  detailResizeStartHeight = detailPanelHeight.value;
  document.body.classList.add("select-none", cellDetailPanelIsBottom.value ? "cursor-row-resize" : "cursor-col-resize");
  window.addEventListener("mousemove", onDetailResizeMove);
  window.addEventListener("mouseup", onDetailResizeEnd);
}

function onDetailResizeMove(event: MouseEvent) {
  if (!isResizingDetail.value) return;
  const pos = cellDetailPanelIsBottom.value ? event.clientY : event.clientX;
  const nextSize = detailResizeStartHeight + detailResizeStartY - pos;
  detailPanelHeight.value = clampCellDetailPanelSize(nextSize);
}

function onDetailResizeEnd() {
  if (isResizingDetail.value) {
    settingsStore.updateEditorSettings({
      cellDetailDrawerWidth: detailPanelHeight.value,
    });
  }
  isResizingDetail.value = false;
  document.body.classList.remove("select-none", "cursor-row-resize", "cursor-col-resize");
  window.removeEventListener("mousemove", onDetailResizeMove);
  window.removeEventListener("mouseup", onDetailResizeEnd);
}

function onMongoJsonPreviewResizeStart(event: MouseEvent) {
  isResizingMongoJsonPreview.value = true;
  mongoJsonPreviewResizeStartX = event.clientX;
  mongoJsonPreviewResizeStartWidth = mongoJsonPreviewWidth.value;
  document.body.classList.add("select-none", "cursor-col-resize");
  window.addEventListener("mousemove", onMongoJsonPreviewResizeMove);
  window.addEventListener("mouseup", onMongoJsonPreviewResizeEnd);
}

function onMongoJsonPreviewResizeMove(event: MouseEvent) {
  if (!isResizingMongoJsonPreview.value) return;
  mongoJsonPreviewWidth.value = clampCellDetailPanelSize(mongoJsonPreviewResizeStartWidth + mongoJsonPreviewResizeStartX - event.clientX, "right");
}

function onMongoJsonPreviewResizeEnd() {
  isResizingMongoJsonPreview.value = false;
  document.body.classList.remove("select-none", "cursor-col-resize");
  window.removeEventListener("mousemove", onMongoJsonPreviewResizeMove);
  window.removeEventListener("mouseup", onMongoJsonPreviewResizeEnd);
}

const loadingElapsed = ref(0);
let _loadingFrame: number | undefined;
let _loadingStart = 0;

function stopLoadingElapsedTimer() {
  if (_loadingFrame !== undefined) {
    window.cancelAnimationFrame(_loadingFrame);
    _loadingFrame = undefined;
  }
}

function startLoadingElapsedTimer(reset = false) {
  stopLoadingElapsedTimer();
  if (!dataGridIsActive || !gridSurfaceBusy.value) {
    if (!gridSurfaceBusy.value) {
      _loadingStart = 0;
      loadingElapsed.value = 0;
    }
    return;
  }
  if (reset || !_loadingStart) {
    _loadingStart = resolveDataGridBusyStartedAt({ now: Date.now(), reset, currentStartedAt: _loadingStart, executionStartedAt: props.busyStartedAt });
    loadingElapsed.value = Math.max(0, Date.now() - _loadingStart);
  } else {
    loadingElapsed.value = Date.now() - _loadingStart;
  }
  const updateOnNextFrame = () => {
    if (!dataGridIsActive || !gridSurfaceBusy.value) return;
    loadingElapsed.value = Date.now() - _loadingStart;
    _loadingFrame = window.requestAnimationFrame(updateOnNextFrame);
  };
  _loadingFrame = window.requestAnimationFrame(updateOnNextFrame);
}

watch(gridSurfaceBusy, (isLoading) => {
  stopLoadingElapsedTimer();
  if (isDebugLoggingEnabled()) {
    logDataGridTiming(isLoading ? "[DBX][DataGrid:loading:start]" : "[DBX][DataGrid:loading:stop]", {
      traceId: dataGridTraceId,
      cacheKey: props.cacheKey,
      elapsedSinceSetup: dataGridElapsed(),
    });
  }
  if (isLoading) {
    startLoadingElapsedTimer(true);
  } else if (isDebugLoggingEnabled()) {
    nextTick(() => {
      requestAnimationFrame(() => {
        logDataGridTiming("[DBX][DataGrid:loading:stop:first-frame]", {
          traceId: dataGridTraceId,
          cacheKey: props.cacheKey,
          elapsedSinceSetup: dataGridElapsed(),
        });
      });
    });
  }
});

// A second execution can start while the surface is already busy (a refresh, or
// a remount that lands after the query started). Re-base the pill on the new
// execution start instead of keeping the previous baseline.
watch(
  () => props.busyStartedAt,
  () => {
    if (gridSurfaceBusy.value) startLoadingElapsedTimer(true);
  },
);

onActivated(() => {
  gridClipboardActive = true;
  autoRefresh.start();
});
onDeactivated(() => {
  resultStatisticsOpen.value = false;
  if (sqlPreviewMode.value === "dialog") closeSqlPreview();
  gridClipboardActive = false;
  binaryTextPreviewDetail.value = null;
  pendingColumnOrder.value = null;
  pendingPasteAsNewRows.value = null;
  gridClipboardLifecycle++;
  rowPreparationController?.abort();
  autoRefresh.stop();
});

onUnmounted(() => {
  gridClipboardActive = false;
  pendingPasteAsNewRows.value = null;
  gridClipboardLifecycle++;
  rowPreparationController?.abort();
  syncPendingDataEditorDraft(false);
  cleanupFrames();
  autoRefresh.stop();
  onDdlResizeEnd();
  onDetailResizeEnd();
  onMongoJsonPreviewResizeEnd();
  onSqlPreviewResizeEnd();
  finishCellSelection();
  loadAllRowsLoopActive = false;
  loadAllRowsReloadPending = false;
  loadAllRowsReloadLimit = undefined;
  clearTimeout(highlightedColumnTimer);
  stopLoadingElapsedTimer();
});

const filteredColumns = computed(() => filterObjectBrowserTableColumns(tableInfoColumns.value, searchQuery.value));

const filteredIndexes = computed(() => {
  if (!searchQuery.value) return indexes.value;
  const q = searchQuery.value.toLowerCase();
  return indexes.value.filter((i) => i.name.toLowerCase().includes(q) || i.columns.some((c) => c.toLowerCase().includes(q)));
});

const droppableMongoIndexes = computed(() => indexes.value.filter((index) => !isProtectedMongoIndex(index)));

const dropMongoIndexConfirmMessage = computed(() =>
  pendingDropMongoIndex.value
    ? t("contextMenu.confirmDropMongoIndexMessage", {
        name: pendingDropMongoIndex.value.name,
        collection: props.tableMeta?.tableName || "",
      })
    : "",
);
const dropMongoIndexPreview = computed(() => (pendingDropMongoIndex.value ? mongoDropIndexPreview(props.database || "", props.tableMeta?.tableName || "", pendingDropMongoIndex.value.name) : ""));
const dropAllMongoIndexesConfirmMessage = computed(() =>
  t("contextMenu.confirmDropMongoAllIndexesMessage", {
    name: props.tableMeta?.tableName || "",
  }),
);
const dropAllMongoIndexesConfirmDetails = computed(() => t("contextMenu.confirmDropMongoAllIndexesDetails"));
const dropAllMongoIndexesPreview = computed(() => mongoDropAllIndexesPreview(props.database || "", props.tableMeta?.tableName || ""));

function requestDropMongoIndex(index: IndexInfo) {
  if (!canManageMongoIndexes.value || isProtectedMongoIndex(index)) return;
  pendingDropMongoIndex.value = index;
  showDropMongoIndexConfirm.value = true;
}

function requestDropAllMongoIndexes() {
  if (!canManageMongoIndexes.value || droppableMongoIndexes.value.length === 0) return;
  showDropAllMongoIndexesConfirm.value = true;
}

async function confirmDropMongoIndex() {
  const index = pendingDropMongoIndex.value;
  const connectionId = props.connectionId;
  const database = props.database;
  const tableName = props.tableMeta?.tableName;
  if (!connectionId || !database || !tableName || !index || !canManageMongoIndexes.value || isProtectedMongoIndex(index) || dropMongoIndexLoading.value) return;
  await runMongoMutation({
    connection: connectionStore.getConfig(connectionId),
    database,
    reviewText: dropMongoIndexPreview.value,
    source: t("production.sourceDataGrid"),
    loading: dropMongoIndexLoading,
    beforeExecute: () => connectionStore.ensureConnected(connectionId),
    execute: async () => {
      try {
        return await api.mongoDropIndexes(connectionId, database, tableName, JSON.stringify(index.name), true);
      } finally {
        await refreshMongoIndexMetadataAfterMutation();
      }
    },
    onSuccess: (result) => {
      const failed = mongoDropIndexFailureCount(result);
      if (failed > 0) {
        toast(
          t("contextMenu.dropIndexesPartialFailure", {
            success: result.dropped_names.length,
            failed,
          }),
          5000,
        );
      } else {
        toast(t("contextMenu.dropTableChildObjectSuccess", { name: index.name }), 3000);
      }
      showDropMongoIndexConfirm.value = false;
      pendingDropMongoIndex.value = null;
    },
    onError: (e: any) =>
      toast(
        t("contextMenu.tableOperationFailed", {
          message: e?.message || String(e),
        }),
        5000,
      ),
  });
}

async function confirmDropAllMongoIndexes() {
  const connectionId = props.connectionId;
  const database = props.database;
  const tableName = props.tableMeta?.tableName;
  if (!connectionId || !database || !tableName || !canManageMongoIndexes.value || dropAllMongoIndexesLoading.value) return;
  await runMongoMutation({
    connection: connectionStore.getConfig(connectionId),
    database,
    reviewText: dropAllMongoIndexesPreview.value,
    source: t("production.sourceDataGrid"),
    loading: dropAllMongoIndexesLoading,
    beforeExecute: () => connectionStore.ensureConnected(connectionId),
    execute: async () => {
      try {
        return await api.mongoDropIndexes(connectionId, database, tableName, undefined, false);
      } finally {
        await refreshMongoIndexMetadataAfterMutation();
      }
    },
    onSuccess: (result) => {
      const failed = mongoDropIndexFailureCount(result);
      if (failed > 0) {
        toast(
          t("contextMenu.dropIndexesPartialFailure", {
            success: result.dropped_names.length,
            failed,
          }),
          5000,
        );
      } else {
        toast(
          t("contextMenu.dropAllIndexesSuccess", {
            count: result.dropped_names.length,
            name: tableName,
          }),
          3000,
        );
      }
      showDropAllMongoIndexesConfirm.value = false;
    },
    onError: (e: any) =>
      toast(
        t("contextMenu.tableOperationFailed", {
          message: e?.message || String(e),
        }),
        5000,
      ),
  });
}

const filteredForeignKeys = computed(() => {
  if (!searchQuery.value) return foreignKeys.value;
  const q = searchQuery.value.toLowerCase();
  return foreignKeys.value.filter((fk) => fk.name.toLowerCase().includes(q) || fk.column.toLowerCase().includes(q) || fk.ref_table.toLowerCase().includes(q) || fk.ref_column.toLowerCase().includes(q));
});

const filteredTriggers = computed(() => {
  if (!searchQuery.value) return triggers.value;
  const q = searchQuery.value.toLowerCase();
  return triggers.value.filter((t) => t.name.toLowerCase().includes(q));
});

const filteredConstraints = computed(() => {
  const base = constraintsForTab.value;
  if (!searchQuery.value) return base;
  const q = searchQuery.value.toLowerCase();
  return base.filter((c) => c.name.toLowerCase().includes(q) || c.constraint_type.toLowerCase().includes(q) || c.columns.some((col) => col.toLowerCase().includes(q)) || c.definition.toLowerCase().includes(q));
});

// The highlighted DDL only changes when the statement itself changes: the
// search marks are applied to the rendered DOM instead, so typing in the DDL
// search box no longer re-highlights (or re-parses) the whole document (#9212).
const highlightedDdlContent = computed(() => (ddlContent.value ? highlight(ddlContent.value) : ""));

watch(
  highlightedDdlContent,
  async () => {
    await nextTick();
    applyDdlSearchMarks(ddlPreRef.value, searchQuery.value);
    syncDdlSearchMatches(true);
  },
  { flush: "post" },
);

watch(
  searchQuery,
  async () => {
    ddlSearchMatchIndex.value = 0;
    await nextTick();
    applyDdlSearchMarks(ddlPreRef.value, searchQuery.value);
    syncDdlSearchMatches(true);
  },
  { flush: "post" },
);

function focusGrid(): boolean {
  if (!gridRef.value || visibleColumns.value.length === 0) return false;
  if (displayRowCount.value > 0 && !hasCellSelection.value && !hasRowSelection.value && !hasColumnSelection.value) {
    selectSingleCell(0, 0);
    scrollCellIntoView(0, 0);
  }
  gridRef.value.focus({ preventScroll: true });
  return true;
}

defineExpose({
  visibleSourceIndexes: () => displayRowRefs.value.flatMap((row) => ("sourceIndex" in row ? [row.sourceIndex] : [])),
  focusGrid,
  copyActiveResult,
  exportMenuItems,
  exportWarning,
  exportAllResultsHint,
  selectExportMenuItem,
  loadAllToolbarState,
  loadAllRowsAndGoToLast,
  tableInfoToolbarCapability,
  goToColumnToolbarCapability,
  useTransaction,
  transactionActive,
  isSaving,
  onToolbarRefresh,
  onToolbarCommit,
  onToolbarRollback,
  prepareFullReload,
  resetInfiniteScrollState,
  showDdl: showTableInfo,
  toggleDdl: toggleTableInfo,
  showTableInfo,
  toggleTableInfo,
  canOpenTableStructureEditor,
  openTableStructureEditor,
  multiRowTranspose,
  setMultiRowTranspose,
  toggleMultiRowTranspose,
  focusSearch,
  focusWhere,
  editSelectedCell,
  selectSingleCell,
  selectRow,
  selectedStoredRowIndex,
  hasRowSelection,
  displayItems,
  hasPendingChanges,
  hasPendingDataEditorDraft,
  showDeleteRowConfirm,
  pendingDeleteRowIds,
  openGoToColumn,
  visibleColumnCount,
  displayableColumnCount,
  hiddenColumnCount,
  orderedColumnLayoutOptions,
  filteredColumnLayoutOptions,
  isColumnVisible,
  toggleColumnVisibility,
  hideColumns,
  showColumns,
  showAllColumns,
  showOnlyColumns,
  invertColumnVisibility,
  hasCustomColumnOrder,
  moveDisplayableColumn,
  hasTemporaryColumnOrder,
  confirmColumnHeaderReorder,
  setConfirmColumnHeaderReorder,
  savePreviewColumnOrder,
  resetColumnOrder,
  autoFitAllColumns,
  selectedActualColumnIndexes: computed(() => selectedVisibleColumnIndexes().map(actualColumnIndex)),
  setColumnWidths,
  resetColumnWidths,
  hasUserSizedColumns,
  nullColumnsHidden,
  allNullColumnCount,
  canToggleAllNullColumns,
  toggleAllNullColumns,
  openCellDetailSearch,
  allEmptyColumnCount,
  exportCsv,
  exportJson,
  exportSql,
  exportXlsx,
  exportResultSheetsXlsx,
  openXlsx,
  exportTxt,
  defaultCopyPreference: selectedCopyPreference,
  defaultCopyPreferenceLabel,
  copyPreferenceMenuItems,
  setDefaultCopyPreference,
  openExtractorConfiguration,
});

// ---- CustomContextMenu ----

function rowActionLabels() {
  return {
    clone: isMultiRow.value ? t("grid.cloneRows", { count: multiRowCount.value }) : t("grid.cloneRow"),
    restore: isMultiRow.value ? t("grid.restoreRows", { count: multiRowCount.value }) : t("grid.restoreRow"),
    delete: isMultiRow.value ? t("grid.deleteRows", { count: multiRowCount.value }) : t("grid.deleteRow"),
  };
}

function filterSubmenu(): ContextMenuItem {
  const submenu = createDataGridFilterSubmenu({
    label: t("grid.filter"),
    icon: Filter,
    labels: {
      equals: t("grid.filterByValue"),
      notEquals: t("grid.filterExcludeValue"),
      like: t("grid.filterLike"),
      notLike: t("grid.filterNotLike"),
      lessThan: t("grid.filterLessThan"),
      greaterThan: t("grid.filterGreaterThan"),
      custom: t("grid.filterCustom"),
      isNull: t("grid.filterIsNull"),
      isNotNull: t("grid.filterIsNotNull"),
      clear: t("grid.clearFilter"),
    },
    apply: applyContextFilter,
    applyCustom: openContextCustomFilter,
    clear: clearContextFilter,
    hideCustom: canClientFilterResult.value,
  });
  const column = contextCell.value ? props.result.columns[contextCell.value.col] : undefined;
  if (clickHouseFilterSource.value && !props.loading && column && props.result.columns.filter((name) => name === column).length === 1) {
    submenu.children?.push({ label: "", separator: true }, { label: t("grid.filterValueOnServer"), icon: Database, action: filterClickHouseResultOnServer });
  }
  return submenu;
}

function targetHighlightColumnIndexes(): number[] {
  if (contextHeaderColumnIndex.value !== null) {
    const visibleIdx = contextHeaderVisibleColIdx.value;
    if (visibleIdx !== null && selectedColumnIndexes.value.has(visibleIdx) && selectedColumnIndexes.value.size > 1) {
      return [...selectedColumnIndexes.value].map(actualColumnIndex);
    }
    return [contextHeaderColumnIndex.value];
  }
  if (contextCell.value && contextCell.value.col >= 0) {
    const visibleIdx = visibleColumnIndexes.value.indexOf(contextCell.value.col);
    if (visibleIdx >= 0 && selectedColumnIndexes.value.has(visibleIdx) && selectedColumnIndexes.value.size > 1) {
      return [...selectedColumnIndexes.value].map(actualColumnIndex);
    }
    return [contextCell.value.col];
  }
  return [];
}

function toggleTargetColumnDuplicateHighlight() {
  const indexes = targetHighlightColumnIndexes();
  if (indexes.length === 0) return;
  const anyActive = indexes.some((idx) => isColumnDuplicateHighlightActive(columnHighlightRules.value, idx));
  const newRules = new Map(columnHighlightRules.value);
  for (const idx of indexes) {
    setColumnDuplicateHighlight(newRules, idx, !anyActive);
  }
  columnHighlightRules.value = newRules;
  if (!anyActive) {
    // Count only the toggled columns so a toast does not report matches that
    // belong to other columns' active highlight rules.
    const targetRules = new Map<number, ColumnHighlightRule>();
    for (const idx of indexes) {
      const rule = newRules.get(idx);
      if (rule) targetRules.set(idx, rule);
    }
    const count = columnHighlightMatchesFor(targetRules).duplicateKeys.size;
    if (count > 0) {
      toast(t("grid.highlightDuplicatesFound", { count }));
    } else {
      toast(t("grid.highlightDuplicatesNoneFound"));
    }
  }
}

function toggleTargetColumnNullHighlight() {
  const indexes = targetHighlightColumnIndexes();
  if (indexes.length === 0) return;
  const anyActive = indexes.some((idx) => isColumnNullHighlightActive(columnHighlightRules.value, idx));
  const newRules = new Map(columnHighlightRules.value);
  for (const idx of indexes) {
    setColumnNullHighlight(newRules, idx, !anyActive);
  }
  columnHighlightRules.value = newRules;
  if (!anyActive) {
    // Scope the toast count to the toggled columns, mirroring the duplicates toast.
    const targetRules = new Map<number, ColumnHighlightRule>();
    for (const idx of indexes) {
      const rule = newRules.get(idx);
      if (rule) targetRules.set(idx, rule);
    }
    const count = columnHighlightMatchesFor(targetRules).nullKeys.size;
    if (count > 0) {
      toast(t("grid.highlightNullsFound", { count }));
    } else {
      toast(t("grid.highlightNullsNoneFound"));
    }
  }
}

function clearTargetColumnHighlight() {
  const indexes = targetHighlightColumnIndexes();
  if (indexes.length === 0) return;
  const newRules = new Map(columnHighlightRules.value);
  for (const idx of indexes) {
    clearColumnHighlight(newRules, idx);
  }
  columnHighlightRules.value = newRules;
}

function highlightSubmenu(): ContextMenuItem {
  const indexes = targetHighlightColumnIndexes();
  const hasDup = indexes.some((idx) => isColumnDuplicateHighlightActive(columnHighlightRules.value, idx));
  const hasNull = indexes.some((idx) => isColumnNullHighlightActive(columnHighlightRules.value, idx));
  return createDataGridHighlightSubmenu({
    label: t("grid.highlight"),
    icon: Highlighter,
    labels: {
      duplicates: t("grid.highlightDuplicates"),
      nulls: t("grid.highlightNulls"),
      clear: t("grid.clearHighlight"),
    },
    hasDuplicatesActive: hasDup,
    hasNullsActive: hasNull,
    canClear: hasDup || hasNull,
    toggleDuplicates: toggleTargetColumnDuplicateHighlight,
    toggleNulls: toggleTargetColumnNullHighlight,
    clear: clearTargetColumnHighlight,
  });
}

function columnFormatterContextMenuItem(): ContextMenuItem | undefined {
  const columnIndex = contextHeaderColumnIndex.value;
  if (columnIndex === null || !formatterKeyForColumn(columnIndex)) return undefined;
  const active = columnFormatter(columnIndex);
  return createDataGridColumnFormatterSubmenu({
    label: t("grid.columnFormatter"),
    icon: Code2,
    clearIcon: Eraser,
    activeKind: active?.kind,
    canClear: !!active,
    binaryFormats: canFormatBinaryColumn(columnIndex)
      ? BINARY_COLUMN_FORMATS.map((kind) => ({
          kind,
          label: t(`grid.binaryColumnFormats.${kind}`),
          action: () => applyQuickColumnFormatter(columnIndex, { kind }),
        }))
      : undefined,
    openFormatterLabel: `${t("grid.columnFormatter")}...`,
    clearLabel: t("grid.clearFormatter"),
    openFormatter: () => openCompactColumnFormatter(columnIndex),
    clear: () => clearColumnFormatter(columnIndex),
  });
}

function buildExtractorContextItems(destination: "copy" | "export" = "copy"): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];
  let separatorPending = false;
  for (const extractor of DATA_GRID_COPY_EXTRACTOR_IDS) {
    if (destination === "copy" && !settingsStore.editorSettings.dataGridVisibleCopyExtractors.includes(extractor)) continue;
    if (compatibilityReadOnly.value && (destination === "export" ? !["csv", "csv-with-headers", "json"].includes(extractor) : extractor.startsWith("sql-") || extractor === "where-clause")) continue;
    if (extractor === "raw" && !canCopyWithExtractor(extractor)) continue;
    const descriptor = DATA_GRID_COPY_EXTRACTOR_DESCRIPTORS[extractor];
    if (descriptor.separatorBefore) {
      separatorPending = items.length > 0;
    }
    // The Copy menu presents the IN-list action beside the cell and row actions.
    if (destination === "copy" && extractor === "sql-in-list") continue;
    const selected = extractor === selectedCopyPreference.value;
    const extractorItems: ContextMenuItem[] = [];
    if (extractor === "sql-inserts") {
      for (const primaryKeyMode of ["include", "exclude-generated", "exclude-all"] as const) {
        if (destination === "copy" && selected && settingsStore.editorSettings.dataGridExtractorOptions.sql.primaryKeyMode === primaryKeyMode) continue;
        const options = sqlInsertExtractorOptions(primaryKeyMode);
        extractorItems.push({
          label: sqlInsertModeLabel(primaryKeyMode),
          action: () => void (destination === "copy" ? copyWithExtractor(extractor, options, currentGridClipboardGuard()) : exportWithExtractor(extractor, options)),
          disabled: !canCopyWithExtractor(extractor, options),
        });
      }
    } else if (destination === "export" || !selected) {
      extractorItems.push({
        label: copyExtractorLabel(extractor),
        action: () => {
          // One-off use of the chosen format; do NOT persist it as the default —
          // the saved default stays controlled by the toolbar/settings dialog.
          const wholeQueryResult = extractor === "sql-updates" && isResultsContext.value && props.databaseType === "mysql" && props.fullExportResult && !hasCompleteLocalResult.value && isSelectingAll.value && selectedCellCount.value === displayRowCount.value * visibleColumns.value.length;
          const scope = wholeQueryResult ? "result" : "selection";
          const fieldOrder = destination === "export" && extractor === "markdown" && isTransposeMode.value ? transposeRows.value.map((row) => row.columnIndex) : undefined;
          void (destination === "copy" ? copyWithExtractor(extractor, undefined, currentGridClipboardGuard()) : exportWithExtractor(extractor, undefined, scope, fieldOrder));
        },
        disabled: !canCopyWithExtractor(extractor),
      });
    }
    if (extractorItems.length === 0) continue;
    if (separatorPending) {
      items.push({ label: "", separator: true });
      separatorPending = false;
    }
    items.push(...extractorItems);
  }
  return items;
}

function defaultCopyPreferenceContextItem(): ContextMenuItem {
  const preference = selectedCopyPreference.value;
  const extractorOptions = preference === "sql-inserts" ? sqlInsertExtractorOptions(settingsStore.editorSettings.dataGridExtractorOptions.sql.primaryKeyMode) : undefined;
  return {
    label: preference === "sql-in-list" ? t("grid.copySelectedValuesInList") : defaultCopyPreferenceLabel.value,
    action: () => copyWithPreference(preference, extractorOptions, currentGridClipboardGuard()),
    disabled: !canCopySelectionWithPreference(preference),
    checked: true,
  };
}

function copySubmenu(): CellMenuItem {
  const items: ContextMenuItem[] = [
    defaultCopyPreferenceContextItem(),
    {
      label: t("grid.copyExtractorConfigure"),
      icon: Settings2,
      action: openExtractorConfiguration,
    },
    {
      label: t("grid.copyExtractorAdvancedCopy"),
      icon: Copy,
      action: openAdvancedCopy,
      disabled: !copyPreferenceMenuItems.value.some((item) => !item.disabled && canCopySelectionWithPreference(item.value)),
    },
    { label: "", separator: true },
  ];
  if (contextColumn.value) {
    items.push({ label: t("grid.copyCell"), action: copyCell });
  }
  items.push({
    label: copyRowCount.value > 1 ? t("grid.copyRows", { count: copyRowCount.value }) : t("grid.copyRow"),
    action: copyRow,
    disabled: () => !canCopyRow.value,
  });
  if (!compatibilityReadOnly.value && selectedCopyPreference.value !== "sql-in-list" && settingsStore.editorSettings.dataGridVisibleCopyExtractors.includes("sql-in-list")) {
    items.push({
      label: t("grid.copySelectedValuesInList"),
      action: () => copyWithExtractor("sql-in-list", undefined, currentGridClipboardGuard()),
      disabled: !canCopyWithExtractor("sql-in-list"),
    });
  }
  items.push({ label: "", separator: true });
  items.push(...buildExtractorContextItems());
  items.push({ label: "", separator: true });
  items.push({ label: t("grid.copyAll"), action: copyAll });
  items.push({
    label: t("grid.copyColumnNames"),
    action: openCopyAllColumnNamesDialog,
  });
  items.push({
    label: t("grid.copyColumnNamesComma"),
    action: () => copyAllColumnNamesAs("comma"),
  });
  items.push({
    label: t("grid.copyColumnNamesQuotedComma"),
    action: () => copyAllColumnNamesAs("comma", "single"),
  });
  return { cellMenuActionId: "copy", label: t("grid.copy"), icon: Copy, children: items, executeFirstChild: true };
}

function exportDisplayedTransposedTabular(format: DataGridTabularExportFormat, options: { includeSqlSheet?: boolean; openAfterExport?: boolean; rowIds?: number[] } = {}) {
  const selected = options.rowIds ? new Set(options.rowIds) : undefined;
  const recordLabels = new Map<number, string>();
  for (const index of transposeScopeRecordIndexes.value) {
    const item = displayItemAt(index);
    if (item && !item.isDraft && (!selected || selected.has(item.id))) recordLabels.set(item.id, rowNumberText(item));
  }
  const visibleIndexBySource = new Map(visibleColumnIndexes.value.map((sourceIndex, index) => [sourceIndex, index]));
  const columnIndexes = transposeRows.value.flatMap(({ columnIndex }) => {
    const index = visibleIndexBySource.get(columnIndex);
    return index === undefined ? [] : [index];
  });
  return exportTransposedTabular(format, { recordLabels, columnIndexes }, options);
}

function exportSubmenu(): CellMenuItem {
  if (compatibilityReadOnly.value) {
    return {
      cellMenuActionId: "export",
      label: t("grid.export"),
      icon: Upload,
      children: [
        { label: t("grid.exportCsv"), action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("csv") : exportCsv },
        { label: t("grid.exportXlsx"), action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("xlsx") : exportXlsx },
        { label: t("grid.exportJson"), action: exportJson },
      ],
    };
  }
  const items: ContextMenuItem[] = [
    ...(props.context === "results" && props.transferQueryResult ? [{ label: t("grid.exportDatabase"), action: props.transferQueryResult }] : []),
    { label: t("grid.exportCsv"), action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("csv") : exportCsv },
    { label: t("grid.exportXlsx"), action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("xlsx") : exportXlsx },
    { label: t("grid.exportJson"), action: exportJson },
    { label: t("grid.exportMarkdown"), action: () => exportDisplayedMarkdown() },
    { label: t("grid.exportHtml"), action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("html") : exportHtml },
    { label: t("grid.exportSql"), action: exportSql },
    { label: t("grid.exportTxt"), action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("txt") : exportTxt },
  ];
  if (props.context === "results" && !!(props.exportSql || props.sql)?.trim()) {
    items.splice(2, 0, {
      label: t("grid.exportXlsxWithSql"),
      action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("xlsx", { includeSqlSheet: true }) : exportXlsxWithSql,
    });
  }
  if (hasSelectedRows.value) {
    items.push(
      { label: "", separator: true },
      { label: t("grid.exportSelectedRowsCsv"), action: exportSelectedRowsCsv },
      {
        label: t("grid.exportSelectedRowsXlsx"),
        action: exportSelectedRowsXlsx,
      },
      ...(props.context === "results" && !!(props.exportSql || props.sql)?.trim()
        ? [
            {
              label: t("grid.exportSelectedRowsXlsxWithSql"),
              action: exportSelectedRowsXlsxWithSql,
            },
          ]
        : []),
      {
        label: t("grid.exportSelectedRowsJson"),
        action: exportSelectedRowsJson,
      },
      {
        label: t("grid.exportSelectedRowsMarkdown"),
        action: exportSelectedRowsMarkdown,
      },
      {
        label: t("grid.exportSelectedRowsHtml"),
        action: exportSelectedRowsHtml,
      },
      { label: t("grid.exportSelectedRowsSql"), action: exportSelectedRowsSql },
      { label: t("grid.exportSelectedRowsTxt"), action: exportSelectedRowsTxt },
    );
  }
  if (hasSelectedColumns.value) {
    items.unshift(
      { label: t("grid.exportSelectedColumnsCsv"), action: exportSelectedColumnsCsv },
      {
        label: t("grid.exportSelectedColumnsXlsx"),
        action: exportSelectedColumnsXlsx,
      },
      ...(props.context === "results" && !!(props.exportSql || props.sql)?.trim()
        ? [
            {
              label: t("grid.exportSelectedColumnsXlsxWithSql"),
              action: exportSelectedColumnsXlsxWithSql,
            },
          ]
        : []),
      {
        label: t("grid.exportSelectedColumnsJson"),
        action: exportSelectedColumnsJson,
      },
      {
        label: t("grid.exportSelectedColumnsMarkdown"),
        action: exportSelectedColumnsMarkdown,
      },
      {
        label: t("grid.exportSelectedColumnsHtml"),
        action: exportSelectedColumnsHtml,
      },
      { label: t("grid.exportSelectedColumnsSql"), action: exportSelectedColumnsSql },
      ...(showSelectedColumnsUpdateExport.value ? [{ label: t("grid.exportSelectedColumnsSqlUpdates"), action: exportSelectedColumnsUpdateSql, disabled: !canCopyWithExtractor("sql-updates") }] : []),
      { label: t("grid.exportSelectedColumnsTxt"), action: exportSelectedColumnsTxt },
      { label: "", separator: true },
    );
  }
  if (hasSelectedCells.value) {
    items.push(
      { label: "", separator: true },
      { label: t("grid.exportSelectedCellsCsv"), action: exportSelectedCellsCsv },
      {
        label: t("grid.exportSelectedCellsXlsx"),
        action: exportSelectedCellsXlsx,
      },
      ...(props.context === "results" && !!(props.exportSql || props.sql)?.trim()
        ? [
            {
              label: t("grid.exportSelectedCellsXlsxWithSql"),
              action: exportSelectedCellsXlsxWithSql,
            },
          ]
        : []),
      {
        label: t("grid.exportSelectedCellsJson"),
        action: exportSelectedCellsJson,
      },
      {
        label: t("grid.exportSelectedCellsMarkdown"),
        action: exportSelectedCellsMarkdown,
      },
      {
        label: t("grid.exportSelectedCellsHtml"),
        action: exportSelectedCellsHtml,
      },
      { label: t("grid.exportSelectedCellsSql"), action: exportSelectedCellsSql },
      { label: t("grid.exportSelectedCellsTxt"), action: exportSelectedCellsTxt },
    );
  }
  const extractorItems = buildExtractorContextItems("export");
  if (extractorItems.length > 0) {
    items.push({ label: "", separator: true }, ...extractorItems);
  }
  return { cellMenuActionId: "export", label: t("grid.export"), icon: Upload, children: items };
}

const gridContextMenuItems = computed<CellMenuItem[]>(() => {
  const row = contextRowItem.value;
  const cellColumn = contextCell.value?.col ?? -1;
  const rowLabels = rowActionLabels();
  const rowIdsForDelete = isMultiRow.value ? affectedRowIds() : row ? [row.id] : [];
  const deletableContextRowIds = deletableRowIds(rowIdsForDelete);
  const revertibleCells = revertibleSelectionCells();
  const revertibleContextRowIds = revertibleRowIds(rowIdsForDelete);
  const canEscapeRevertSingleCell = revertibleCells.length === 1 && !isTransposeMode.value && !hasRowSelection.value && !hasColumnSelection.value && selectedCellCount.value === 1;
  const revertDisabled = isSaving.value || isConditionalUpdateActive.value;
  const hasEditableSelection = selectionHasEditableCells();
  const selectedColumnCount = selectedVisibleColumnIndexes().length;
  const canShowContextDeleteColumn = !!contextHeaderColumn.value && deleteColumnToolbarCapability.value.visible;
  const gridSnapshotContext = contextHeaderColumn.value && hasColumnSelection.value ? "columns" : contextCell.value?.col === -1 && affectedRowIds().length > 0 ? "rows" : contextCell.value && hasCellSelection.value && selectedCellMatrix.value ? "cells" : null;
  const previewItems: CellMenuItem[] = [];
  if (!contextHeaderColumn.value && contextCell.value) {
    const colIdx = contextCell.value.col;
    const colType = props.result.column_types?.[colIdx];
    const isSpatial = props.result.spatial_columns?.some((sc) => sc.column_index === colIdx);
    const item = contextCell.value.rowId !== undefined ? getRowItem(contextCell.value.rowId) : undefined;
    const rawVal = item && colIdx >= 0 ? item.data[colIdx] : undefined;
    const isWkt = typeof rawVal === "string" && !isHexGeometry(rawVal) && looksLikeWkt(rawVal) && !!parseWktGeometry(rawVal);
    if ((colType && isGeometryColumnType(colType)) || isSpatial || isWkt) {
      const actions = previewActions.value;
      if (actions.length > 0) {
        previewItems.push({ label: "", separator: true });
        for (const action of actions) {
          previewItems.push({
            cellMenuActionId: "layerPreview",
            label: t("grid.layerPreview"),
            action: () => executePreviewAction(action),
            icon: action.icon,
          });
        }
      }
    }
  }

  const comparisonRows = getComparisonRows();
  const identicalColumnIndexes = identicalValueColumnIndexes(comparisonRows, visibleColumnIndexes.value);
  const canHideIdenticalColumns = identicalColumnIndexes.length > 0;
  const identicalColumnCount = identicalColumnIndexes.length;

  const headerStartPosition = contextHeaderVisibleColIdx.value;
  const headerColumnIndex = contextHeaderColumnIndex.value;
  const pasteFromHeader: ContextMenuItem[] =
    canInsertRows.value && headerStartPosition !== null && headerColumnIndex !== null && canEditColumn(headerColumnIndex) && !clonedColumnClearPredicate()(headerColumnIndex)
      ? [
          {
            label: t("grid.pasteNewRowsFromColumn"),
            icon: ClipboardPaste,
            disabled: isSaving.value,
            action: () => {
              gridRef.value?.focus({ preventScroll: true });
              void pasteClipboardAsNewRows(headerStartPosition);
            },
          },
        ]
      : [];

  return createDataGridContextMenuItems(
    pasteFromHeader,
    createDataGridColumnContextMenuItems({
      headerColumn: !!contextHeaderColumn.value,
      contextColumn: !!contextColumn.value,
      canCopyAlterSql: canCopyAlterColumnSql.value,
      copyAddColumnItem: canCopyAddColumnSql.value ? { label: t("grid.copyAddColumnSql"), action: () => copyAlterColumnSql("add"), icon: CopyPlus } : undefined,
      canCopyMetadata: true,
      canCopyComment: contextCopyableColumnComments.value.length > 0,
      canFilter: canUseWhereSearch.value || canClientFilterResult.value,
      hasSort: !!sortCol.value,
      sortMode: localSortMode.value,
      databaseSortEnabled: canSortOnDatabase.value,
      frozenColumnCount: frozenColumnCount.value,
      contextVisibleColIdx: contextHeaderVisibleColIdx.value ?? undefined,
      hasColumnSelection: hasColumnSelection.value,
      hasUserSizedColumns: hasUserSizedColumns.value,
      selectedColumnCount,
      visibleColumnCount: visibleColumnCount.value,
      hiddenColumnCount: hiddenColumnCount.value,
      canHideIdenticalColumns,
      labels: {
        copyName:
          selectedColumnNamesForCopy.value.length > 1
            ? t("grid.copyColumnNamesSelected", {
                count: selectedColumnNamesForCopy.value.length,
              })
            : t("grid.copyColumnName"),
        copyMetadata: t("grid.copyColumnMetadata"),
        copyComment: t("grid.copyColumnComment"),
        copyNames: t("grid.copyColumnNames"),
        details: t("grid.openColumnDetailsDialog"),
        copyAlterSql: t("grid.copyAlterColumnSql"),
        databaseAscending: t("grid.sortDatabaseAscending"),
        databaseDescending: t("grid.sortDatabaseDescending"),
        localAscending: t("grid.sortCurrentPageAscending"),
        localDescending: t("grid.sortCurrentPageDescending"),
        clearSort: t("grid.clearSort"),
        freezeToColumn: t("grid.freezeToColumn"),
        freezeSelectedColumns: t("grid.freezeSelectedColumns", { count: selectedColumnCount }),
        freezeCurrentColumn: t("grid.freezeCurrentColumn"),
        unfreezeCurrentColumn: t("grid.unfreezeCurrentColumn") + (settingsStore.editorSettings.dataGridFreezeFirstColumn ? ` (${t("grid.globalFirstColumnRemainsFrozen")})` : ""),
        unfreezeColumns: t("grid.unfreezeColumns", { count: frozenColumnCount.value }) + (settingsStore.editorSettings.dataGridFreezeFirstColumn ? ` (${t("grid.globalFirstColumnRemainsFrozen")})` : ""),
        hideColumn: t("grid.hideColumn"),
        hideSelectedColumns: t("grid.hideSelectedColumns", { count: selectedColumnCount }),
        hideIdenticalColumns: identicalColumnCount > 0 ? t("grid.hideIdenticalColumnsCount", { count: identicalColumnCount }) : t("grid.hideIdenticalColumns"),
        showAllColumnsMenu: t("grid.showAllColumnsMenu"),
        clearRememberedColumnWidths: t("grid.clearRememberedColumnWidths"),
        deleteColumn: dropColumnCandidatesNow().length > 1 ? t("grid.deleteColumns", { count: dropColumnCandidatesNow().length }) : t("grid.deleteColumn"),
      },
      icons: {
        copy: Copy,
        columnDetails: TableProperties,
        database: Database,
        ascending: ArrowUp,
        descending: ArrowDown,
        clearSort: Eraser,
        clearRememberedColumnWidths: RotateCcw,
        deleteColumn: Columns3,
      },
      actions: {
        copyName: copyHeaderColumnOrSelected,
        copyComment: copyContextColumnComment,
        copyNames: openCopyAllColumnNamesDialog,
        details: openContextColumnDetailDialog,
        copyAlterSql: () => copyAlterColumnSql("alter"),
        copyMetadata: copyContextColumnMetadata,
        sort: applyContextSort,
        clearRememberedColumnWidths: () => {
          resetColumnWidths();
          clearCellSelection();
        },
        freezeToColumn: () => {
          const idx = contextHeaderVisibleColIdx.value;
          if (idx !== null && idx >= 0) {
            freezeToColumn(idx);
            clearCellSelection();
          }
        },
        freezeSelectedColumns: () => {
          freezeSelectedColumns(selectedVisibleColumnIndexes());
          clearCellSelection();
        },
        freezeCurrentColumn: () => {
          const indexes = selectedVisibleColumnIndexes();
          const idx = contextHeaderVisibleColIdx.value;
          freezeCurrentOrSelectedColumns(indexes.length > 1 ? indexes : idx === null ? [] : [idx]);
          clearCellSelection();
        },
        unfreezeCurrentColumn: () => {
          const indexes = selectedVisibleColumnIndexes();
          const idx = contextHeaderVisibleColIdx.value;
          unfreezeCurrentOrSelectedColumns(indexes.length > 1 ? indexes : idx === null ? [] : [idx]);
          clearCellSelection();
        },
        unfreezeColumns: () => {
          unfreezeAllColumns();
          clearCellSelection();
        },
        hideColumn: hideContextColumn,
        hideSelectedColumns,
        hideIdenticalColumns,
        showAllColumnsMenu: showAllColumns,
        deleteColumn: () => {
          void requestDropColumns();
        },
      },
      canDeleteColumn: canShowContextDeleteColumn ? !deleteColumnToolbarCapability.value.disabled : undefined,
      deferDeleteToDangerousMenu: true,
      filterSubmenu: filterSubmenu(),
      formatterSubmenu: columnFormatterContextMenuItem(),
      highlightSubmenu: highlightSubmenu(),
    }),
    createDataGridCellContextMenuItems({
      hasCell: !!contextCell.value,
      hasColumn: !!contextColumn.value,
      headerColumn: !!contextHeaderColumn.value,
      editable: effectiveEditable.value,
      hasCellSelection: hasCellSelection.value,
      hasEditableSelection,
      hasSelection: hasCellSelection.value,
      labels: {
        cellDetails: t("grid.openCellDetailsDialog"),
        columnDetails: t("grid.openColumnDetailsDialog"),
        rowDetails: t("grid.openRowDetailsDialog"),
        setNull: t("grid.setNull"),
        bulkEdit: t("grid.bulkEditSelection"),
        transpose: t("grid.transpose"),
      },
      icons: {
        cellDetails: Maximize2,
        columnDetails: TableProperties,
        rowDetails: ListTree,
        setNull: X,
        bulkEdit: Pencil,
        transpose: Rows3,
      },
      actions: {
        cellDetails: openContextCellDetailDialog,
        columnDetails: openContextColumnDetailDialog,
        rowDetails: openContextRowDetailDialog,
        setNull: setSelectionNull,
        bulkEdit: openBulkEditDialog,
        transpose: openContextTranspose,
      },
      shortcuts: {
        cellDetails: settingsStore.editorSettings.shortcuts.openCellDetails,
        rowDetails: settingsStore.editorSettings.shortcuts.openRowDetails,
      },
      binaryTextPreviewItem: binaryTextPreviewItem(contextCellDetail.value),
      pluginDecodeItem: pluginDecodeItem(contextCellDetail.value),
      importItem: binaryImportItem(contextCellDetail.value),
      downloadItem: binaryDownloadSubmenu(contextCellDetail.value),
      foreignKeyItem: contextForeignKeyMenuItem(),
      copySubmenu: copySubmenu(),
      pasteCellItem:
        !contextHeaderColumn.value && row && cellColumn >= 0 && canEditCellItem(row, cellColumn)
          ? {
              label: t("grid.pasteCellText"),
              cellMenuActionId: "paste",
              icon: ClipboardPaste,
              action: () => void pasteClipboardTextIntoCell(row.id, cellColumn),
              disabled: isSaving.value || !!rowPreparationProgress.value,
            }
          : null,
      revertCellItem:
        revertibleCells.length > 0
          ? {
              label: revertibleCells.length > 1 ? t("grid.revertSelectedCells", { count: revertibleCells.length }) : t("grid.revertCell"),
              icon: RotateCcw,
              shortcut: canEscapeRevertSingleCell ? "Escape" : undefined,
              disabled: revertDisabled,
              action: () => revertCells(revertibleCells),
            }
          : null,
      clearSelectionItem: {
        cellMenuActionId: "clearSelection",
        label: t("grid.clearSelection"),
        action: clearCellSelection,
        icon: SquareDashed,
      },
      generateSubmenu: {
        cellMenuActionId: "generate",
        label: t("grid.generateValue"),
        icon: WandSparkles,
        disabled: !hasEditableSelection,
        children: generateSelectionMenuItems(!hasEditableSelection),
      },
    }),
    [
      { label: "", separator: true, visible: gridSnapshotContext !== null },
      {
        label: t(gridSnapshotContext === "rows" ? "gridSnapshot.openRows" : gridSnapshotContext === "columns" ? "gridSnapshot.openColumns" : "gridSnapshot.open"),
        cellMenuActionId: "snapshot",
        action: openGridSnapshot,
        icon: Camera,
        visible: gridSnapshotContext !== null,
      },
    ],
    createDataGridRowContextMenuItems({
      editable: effectiveEditable.value,
      hasRow: !!row,
      canClone: !!row && canInsertRows.value && !row.isDraft,
      deleted: !!row?.isDeleted,
      canDelete: deletableContextRowIds.length > 0,
      revertRowItem:
        revertibleContextRowIds.length > 0
          ? {
              label: revertibleContextRowIds.length > 1 ? t("grid.revertRowsChanges", { count: revertibleContextRowIds.length }) : t("grid.revertRowChanges"),
              icon: RotateCcw,
              disabled: revertDisabled,
              action: () => revertDirtyRows(revertibleContextRowIds),
            }
          : null,
      labels: rowLabels,
      icons: { clone: CopyPlus, restore: Undo2, delete: Trash2 },
      actions: {
        clone: () => void (isMultiRow.value ? cloneRows(affectedRowIds()) : row && cloneRow(row.id)),
        restore: () => (isMultiRow.value ? restoreRows(affectedRowIds()) : row && restoreRow(row.id)),
        delete: () => {
          if (deletableContextRowIds.length > 0) requestDeleteRows(deletableContextRowIds);
        },
      },
      deferDeleteToDangerousMenu: true,
    }),
    [
      {
        label: t("common.delete"),
        cellMenuActionId: "destructive",
        icon: AlertTriangle,
        variant: "destructive",
        visible: !!(canShowContextDeleteColumn || (row && !row.isDeleted && deletableContextRowIds.length > 0)),
        children: [
          ...(canShowContextDeleteColumn
            ? [
                {
                  label: dropColumnCandidatesNow().length > 1 ? t("grid.deleteColumns", { count: dropColumnCandidatesNow().length }) : t("grid.deleteColumn"),
                  action: () => void requestDropColumns(),
                  disabled: deleteColumnToolbarCapability.value.disabled,
                  variant: "destructive" as const,
                  icon: Columns3,
                },
              ]
            : []),
          ...(canShowContextDeleteColumn && row && !row.isDeleted && deletableContextRowIds.length > 0 ? [{ label: "", separator: true }] : []),
          ...(row && !row.isDeleted && deletableContextRowIds.length > 0
            ? [
                {
                  label: rowLabels.delete,
                  action: () => requestDeleteRows(deletableContextRowIds),
                  variant: "destructive" as const,
                  icon: Trash2,
                },
              ]
            : []),
        ],
      },
    ],
    [
      exportSubmenu(),
      ...(isTauriRuntime()
        ? [
            {
              label: t("tableToolbox.openWith"),
              cellMenuActionId: "openWith" as const,
              icon: ExternalLink,
              children: [
                { label: t("tableToolbox.openXlsx"), icon: FileSpreadsheet, action: isTransposeMode.value ? () => exportDisplayedTransposedTabular("xlsx", { openAfterExport: true }) : openSelectedRowsXlsx },
                { label: t("tableToolbox.browserFiltered"), icon: Globe2, action: () => (isTransposeMode.value ? exportDisplayedTransposedTabular("html", { openAfterExport: true }) : openBrowser(undefined)) },
                { label: t("tableToolbox.browserSelected"), icon: Globe2, disabled: !hasRowSelection.value, action: () => (isTransposeMode.value ? exportDisplayedTransposedTabular("html", { openAfterExport: true, rowIds: affectedRowIds() }) : openBrowser(affectedRowIds())) },
              ],
            },
          ]
        : []),
    ],
    previewItems,
    // 右键刷新：与工具栏刷新按钮/Mod+R 走同一个 onToolbarRefresh，方便
    // 习惯 Navicat 等工具在数据页右键刷新的用户（#7273）。
    [
      { label: "", separator: true },
      {
        label: t("grid.refresh"),
        cellMenuActionId: "refresh",
        action: () => void onToolbarRefresh(),
        icon: RefreshCw,
        shortcut: "Mod+R",
        disabled: () => isSaving.value || !!props.databaseActionsDisabled,
      },
    ],
  );
});

function currentGridContextMenuItems(): ContextMenuItem[] {
  const items = buildResultGridMenu(gridContextMenuItems.value, settingsStore.editorSettings.cellMenuPreferences, { label: t("common.more"), icon: MoreHorizontal });
  if (items.length) items.push({ label: "", separator: true });
  items.push({ sidebarActionId: "menu.customize", label: t("menuCustomization.customize"), icon: Blocks, action: () => (cellMenuPreferencesOpen.value = true) });
  return items;
}

function openGridSurfaceContextMenu(event: MouseEvent, openContextMenu: (event: MouseEvent, itemsOverride?: ContextMenuItem[]) => void) {
  const target = event.target;
  const blankTableArea = props.context === "table-data" && !contextCell.value && !contextHeaderColumn.value && target instanceof Element && !!target.closest(".data-grid-scroller, .transpose-grid-scroller");
  if (blankTableArea && canInsertRows.value) {
    openContextMenu(event, [{ label: t("grid.addRow"), icon: Plus, disabled: isSaving.value, action: addRow }, { label: "", separator: true }, ...currentGridContextMenuItems()]);
    return;
  }
  openContextMenu(event);
}

function gridSnapshotVisibleColumnIndexes(): number[] {
  if (selectedCellMatrix.value) return selectedCellMatrix.value.columnIndexes.slice();
  if (selectedCellKeys.value.size > 0) {
    return [...new Set([...selectedCellKeys.value].map((key) => Number(key.split(":")[1])).filter((index) => Number.isInteger(index) && index >= 0))].sort((a, b) => a - b);
  }
  if (hasColumnSelection.value) return [...selectedColumnIndexes.value].sort((a, b) => a - b);
  const range = selectedRange.value;
  return range ? Array.from({ length: range.endCol - range.startCol + 1 }, (_, index) => range.startCol + index) : [];
}

function openGridSnapshot() {
  const rowSelection = contextCell.value?.col === -1 && hasRowSelection.value;
  const selectedRows = rowSelection ? new Set(affectedRowIds()) : null;
  const selection = rowSelection
    ? {
        columns: visibleColumns.value,
        rows: displayRowRefs.value.filter((ref) => selectedRows!.has(ref.id)).map((ref) => visibleRowData(rowItemFromDisplayRef(ref).data)),
      }
    : (selectedCellMatrix.value ?? selectedCells.value);
  if (!selection.columns.length || !selection.rows.length) return;
  const columnIndexes = rowSelection ? visibleColumns.value.map((_, index) => index) : gridSnapshotVisibleColumnIndexes();
  gridSnapshotSource.value = {
    columns: selection.columns.slice(),
    columnTypes: columnIndexes.map((index) => {
      const type = visibleColumnTypes.value[index];
      return type ? shortTypeName(compactHeaderColumnType(type)) : undefined;
    }),
    columnDetails: columnIndexes.map((index) => visibleColumnComments.value[index]),
    rows: selection.rows.map((row) =>
      row.map((val, cellIdx) => {
        if (val === null || val === undefined) return null;
        const visibleColIdx = columnIndexes[cellIdx];
        const actualColIdx = visibleColIdx !== undefined ? visibleColumnIndexes.value[visibleColIdx] : undefined;
        return formatCellCached(val, actualColIdx);
      }),
    ),
    title: props.exportFileBaseName || props.result.sourceLabel || undefined,
  };
  gridSnapshotOpen.value = true;
}
useUpdateBlocker(() => (hasPendingChanges.value || hasPendingDataEditorDraft.value || isSaving.value ? t("updates.preparationDrafts") : undefined));
</script>

<template>
  <div
    ref="gridRef"
    data-grid-root
    data-grid-active="true"
    :data-cell-edit-selection-style="cellEditUsesSelectionStyle || undefined"
    class="relative h-full flex flex-col overflow-hidden outline-none"
    :class="{
      'data-grid--editing-cell': !!editingCell,
      'data-grid--dark': isDark,
      'data-grid--has-save-error': !!saveError,
    }"
    :style="[gridStyle, { '--data-grid-cell-edit-text-align': cellEditTextAlign() }]"
    tabindex="0"
    @keydown="onGridKeydown"
    @pointerdown.capture="clearResultCellHoverPreview"
    @paste="onGridPaste"
    @focusin="onGridFocusIn"
    @focusout="onGridFocusOut"
  >
    <p v-if="compatibilityReadOnly" class="shrink-0 border-b px-3 py-1 text-xs text-muted-foreground" :title="t('connection.mysqlDataCharsetReadOnly')">{{ t("connection.mysqlDataCharsetExportHint") }}</p>
    <div v-if="bulkSaveStatus" class="flex shrink-0 items-center gap-3 border-b bg-muted/20 px-3 py-1.5 text-xs">
      <span role="status">{{ bulkSaveStatus }}</span>
      <div role="progressbar" :aria-label="bulkSaveStatus" class="h-1.5 min-w-12 max-w-44 flex-1 overflow-hidden rounded-full bg-muted">
        <div class="data-grid-bulk-save-bar h-full w-2/5 rounded-full bg-primary" />
      </div>
    </div>
    <CustomContextMenu ref="gridContextMenuRef" :items="currentGridContextMenuItems" @open="onGridContextMenuOpen" @close="onGridContextMenuClose" v-slot="{ onContextMenu }">
      <div v-if="hasData || canShowWhereSearch" class="flex-1 flex flex-col overflow-hidden" @mousedown="gridScrollbarsRuntime.startRightDrag($event, isTransposeMode ? transposeScrollElement() : undefined)" @contextmenu="openGridSurfaceContextMenu($event, onContextMenu)">
        <!-- Search bar -->
        <!-- Leave real vertical space around the 28px controls instead of fitting them against the border. -->
        <div
          ref="dataGridTopbarRef"
          v-if="showDataGridTopbar"
          :data-grid-toolbar-layout="settingsStore.editorSettings.dataGridToolbarLayout"
          class="data-grid-topbar-shell min-w-0 shrink-0 border-b bg-muted/20"
          :class="[splitDataGridToolbar ? 'grid grid-cols-[auto_minmax(0,1fr)]' : 'flex items-center', splitDataGridToolbar ? (hasSearchBarSlot ? 'grid-rows-[2rem_auto] min-h-16' : 'h-16 grid-rows-2') : hasSearchBarSlot ? 'min-h-8' : 'h-8']"
        >
          <div v-if="hasResultToolbarLeadingSlot" data-grid-topbar-row="actions" class="flex shrink-0 items-center border-r" :class="splitDataGridToolbar ? 'col-start-1 row-start-1' : ''">
            <slot name="result-toolbar-leading" :compact="compactDataGridToolbarLeading" />
          </div>
          <!-- Clip both axes instead of creating a hidden scroll container around the toolbar controls. -->
          <div data-grid-topbar-row="filters" class="data-grid-topbar-scroll min-w-0 overflow-clip" :class="splitDataGridToolbar ? 'data-grid-topbar-scroll--row-divider col-span-2 row-start-2' : 'flex-1'">
            <div class="data-grid-topbar flex items-stretch relative" :class="{ 'data-grid-topbar--compact': compactDataGridToolbar }">
              <div v-if="useTransaction && effectiveEditable && hasDataGridSaveTarget" class="flex items-center px-2 py-0.5 border-r shrink-0">
                <Select :model-value="rowStatusFilter" @update:model-value="(value: any) => setRowStatusFilter(String(value))">
                  <SelectTrigger class="h-5 max-w-28 border-0 bg-transparent px-0 py-0 text-xs font-medium text-foreground/70 shadow-none focus-visible:ring-0 data-[state=open]:text-foreground dark:bg-transparent dark:hover:bg-transparent [&_svg]:size-3">
                    <SelectValue :placeholder="t('grid.filterRows')" />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    <SelectItem value="all">{{ t("grid.filterAllRows") }}</SelectItem>
                    <SelectItem value="changed">{{ t("grid.filterChangedRows") }}</SelectItem>
                    <SelectItem value="edited">{{ t("grid.statusEdited") }}</SelectItem>
                    <SelectItem value="new">{{ t("grid.statusNew") }}</SelectItem>
                    <SelectItem value="deleted">{{ t("grid.statusDeleted") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <template v-if="hasLocalColumnFilters && !canShowWhereSearch && !hasSearchBarSlot">
                <div class="flex items-center gap-1 px-2 py-0.5 min-w-0">
                  <button type="button" class="flex shrink-0 items-center gap-1 rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/15" :title="t('grid.clearLocalFilters')" @click="clearLocalFilter()">
                    <Filter class="h-3 w-3" />
                    {{ localFilterCount }}
                    <X class="h-3 w-3" />
                  </button>
                </div>
              </template>
              <template v-if="canShowWhereSearch">
                <DataGridQueryControls
                  ref="queryControlsRef"
                  :where-input="displayedWhereInput"
                  @update:where-input="updateTypedWhereInput"
                  v-model:order-by-input="displayedOrderByInput"
                  v-model:filter-builder-open="filterBuilderOpen"
                  :sort-builder-open="sortBuilderOpen"
                  :filter-editor-view="filterEditorView"
                  :show-order-by="dataGridOrderByVisible"
                  :where-pane-ratio="dataGridWhereRatio"
                  :columns="whereFilterColumns"
                  :quick-builder-columns="quickBuilderColumns"
                  :date-time-columns="filterDateTimeColumns"
                  :comment-by-column="columnCommentMap"
                  :condition-columns="conditionColumns"
                  :identifier-quote="conditionIdentifierQuote"
                  :database-type="resolvedDatabaseType"
                  :history-scope="conditionHistoryScope"
                  :can-use-where-search="canUseWhereSearch"
                  :compact="compactDataGridToolbar"
                  :leading-border="!!(useTransaction && effectiveEditable && hasDataGridSaveTarget)"
                  :filter-button-active="filterButtonActive"
                  :has-filter-conditions="hasFilterConditions"
                  :filter-button-count="filterButtonCount"
                  :sort-button-active="sortButtonActive"
                  :sort-button-count="sortButtonCount"
                  :sort-rules="structuredSortRules"
                  :sort-builder-busy="isApplyingWhere"
                  :sort-apply-only-busy="applyingOnlyStructuredSort"
                  :has-local-column-filters="hasLocalColumnFilters"
                  :local-filter-count="localFilterCount"
                  :local-filter-summaries="localFilterSummaries"
                  :rules="filterEditorRules"
                  :filtered-columns="filteredFilterBuilderColumnOptions"
                  :mode-options="filterModeOptions"
                  :column-search="filterBuilderColumnSearch"
                  :value-suggestions="canUseWhereSearch ? filterValueSuggestionState : undefined"
                  :apply-where="applyTypedWhereFilter"
                  :apply-order-by="applyOrderBySearch"
                  :clear-order-by="clearOrderByInput"
                  @update:sort-builder-open="setSortBuilderOpen"
                  @add-sort-rule="sortBuilder.addRule"
                  @remove-sort-rule="sortBuilder.removeRule"
                  @move-sort-rule="sortBuilder.moveRule"
                  @update-sort-rule="sortBuilder.updateRule"
                  @apply-only-sort-rule="applyOnlyStructuredSortRule"
                  @reset-sort-rules="sortBuilder.reset"
                  @clear-sort-rules="clearStructuredSortRules"
                  @apply-sort-rules="applyStructuredSortRules"
                  @update:column-search="filterBuilderColumnSearch = $event"
                  @ensure-rule="ensureStructuredFilterRule"
                  @add-rule="addStructuredFilterRule"
                  @apply-filters="applyStructuredFilters"
                  :apply-only-busy="applyingOnlyStructuredFilter || isApplyingWhere"
                  @apply-only="applyOnlyStructuredFilter"
                  @reset-filters="resetStructuredFilterDraft"
                  @clear-filters="clearAllFilters"
                  @remove-rule="removeStructuredFilterRule"
                  @move-rule="moveStructuredFilterRule"
                  @update-rule="updateStructuredFilterRule"
                  @clear-local-filter="clearLocalFilter"
                  @open-value-suggestions="openFilterValueSuggestions"
                  @close-value-suggestions="closeFilterValueSuggestions"
                  @update-value-suggestion-search="updateFilterValueSuggestionSearch"
                  @update-value-suggestion-source="updateFilterValueSuggestionSource"
                  @select-value-suggestion="selectFilterValueSuggestion"
                  @toggle-value-suggestion="toggleFilterValueSuggestion"
                  @toggle-all-value-suggestions="toggleAllFilterValueSuggestions"
                  @apply-value-suggestions="applyFilterValueSuggestions"
                  @custom-mode-order="openFilterModeOrderDialog"
                >
                  <template #filter-group-controls><DataGridFilterGroupControls v-bind="filterGroupControlBindings" /></template>
                </DataGridQueryControls>
                <div class="flex shrink-0 items-center border-r px-1">
                  <Tooltip>
                    <TooltipTrigger as-child>
                      <Button data-grid-copy-query-sql type="button" variant="ghost" size="icon" class="h-5 w-5" :disabled="!canUseWhereSearch || !canCopyQuickQuerySql" :aria-label="t('grid.copyQuerySql')" @click="copyQuickQuerySql">
                        <Copy class="h-3 w-3" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{{ t("grid.copyQuerySql") }}</TooltipContent>
                  </Tooltip>
                  <DropdownMenu v-if="tableQueryDefaultsScope && canUseWhereSearch" @update:open="(open) => open && refreshTableQueryDefaults()">
                    <DropdownMenuTrigger as-child>
                      <Button type="button" variant="ghost" size="icon" class="h-5 w-5" :class="{ 'text-primary': hasSavedTableQueryDefaults }" :title="t('grid.tableQueryDefaults')" :aria-label="t('grid.tableQueryDefaults')">
                        <Bookmark class="h-3 w-3" :class="{ 'fill-current': hasSavedTableQueryDefaults }" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" class="min-w-52">
                      <DropdownMenuItem :disabled="!canSaveTableQueryDefaults" @select="saveCurrentTableQueryDefaults">{{ t("grid.tableQueryDefaultsSave") }}</DropdownMenuItem>
                      <DropdownMenuItem :disabled="!hasSavedTableQueryDefaults" @select="clearSavedTableQueryDefaults">{{ t("grid.tableQueryDefaultsClear") }}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </template>

              <slot name="search-bar" :local-filter-count="localFilterCount + serverColumnFilterCount" :has-local-column-filters="hasLocalColumnFilters || hasServerColumnFilters" :local-filter-summaries="localFilterSummaries" :clear-local-filter="clearLocalFilter" />
            </div>
          </div>

          <DataGridToolbar
            data-grid-topbar-row="actions"
            :class="splitDataGridToolbar ? 'col-start-2 row-start-1' : 'ml-auto'"
            :compact-action-count="compactDataGridToolbarActionCount"
            :compact="settingsStore.editorSettings.dataGridHideToolbarLabels"
            :refresh="refreshToolbarCapability"
            :auto-refresh="autoRefreshToolbarCapability"
            :add-row="addRowToolbarCapability"
            :delete-row="deleteRowToolbarCapability"
            :transpose="transposeToolbarCapability"
            :layer-preview="layerPreviewToolbarCapability"
            :preview="previewToolbarCapability"
            :save="saveToolbarCapability"
            :rollback="rollbackToolbarCapability"
            @wheel="onDataGridTopbarFixedActionWheel"
          >
            <template #leading>
              <!-- Once the banner is silenced for good, the full-text entry moves
                   into the existing action row rather than keeping an empty
                   banner line of its own. -->
              <Tooltip v-if="tableDataPreviewTruncated && tableDataPreviewNoticeHidden && !tableDataFullTextMode">
                <TooltipTrigger as-child>
                  <Button
                    variant="ghost"
                    size="sm"
                    :disabled="tableDataFullTextLoading"
                    :aria-label="t('grid.tableDataPreviewLoadPageShortTitle')"
                    class="data-grid-topbar-action-button h-5 shrink-0 text-xs px-1.5"
                    :class="{ 'data-grid-topbar-action-button--compact': compactDataGridToolbarActions }"
                    @click="loadCurrentPageFullText"
                  >
                    <Info class="data-grid-topbar-action-icon w-3 h-3 text-amber-600 dark:text-amber-400" />
                    <span class="data-grid-topbar-action-label" :class="{ 'data-grid-topbar-action-label--compact': compactDataGridToolbarActions }">{{ t("grid.tableDataPreviewLoadPageShort") }}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" class="max-w-none">
                  <p class="whitespace-nowrap">{{ t("grid.tableDataPreviewLoadPageShortTitle") }}</p>
                </TooltipContent>
              </Tooltip>
              <LightTooltip v-if="canShowResultStatistics" :text="t('grid.resultStatistics')" side="bottom" :disabled="!compactDataGridToolbarActions" nowrap>
                <Button variant="ghost" size="sm" class="data-grid-topbar-action-button h-5 shrink-0 px-1.5 text-xs" :class="{ 'data-grid-topbar-action-button--compact': compactDataGridToolbarActions }" :aria-label="t('grid.resultStatistics')" @click="resultStatisticsOpen = true">
                  <ChartColumn class="data-grid-topbar-action-icon h-3 w-3" />
                  <span class="data-grid-topbar-action-label" :class="{ 'data-grid-topbar-action-label--compact': compactDataGridToolbarActions }">{{ t("grid.resultStatistics") }}</span>
                </Button>
              </LightTooltip>
              <slot v-if="hasResultToolbarActionsSlot" name="result-toolbar-actions" :compact="compactDataGridToolbarActions" />
              <DataGridVirtualRowIdentifier
                v-if="showVirtualRowIdentifierControl"
                :columns="props.tableMeta!.columns"
                :selected-columns="virtualRowIdentifierColumns"
                :compact="compactDataGridToolbarActions"
                :disabled="virtualRowIdentifierDisabled"
                @apply="applyVirtualRowIdentifier"
                @clear="clearVirtualRowIdentifier"
              />
              <Tooltip v-if="showQueryEditReadOnlyBadge">
                <TooltipTrigger as-child>
                  <div class="flex h-5 items-center gap-1 rounded border border-muted-foreground/30 bg-muted/60 px-1.5 text-xs font-medium text-muted-foreground">
                    {{ t("grid.queryEditReadOnly") }}
                  </div>
                </TooltipTrigger>
                <TooltipContent side="bottom" class="max-w-sm">
                  {{ queryEditReadOnlyReason }}
                </TooltipContent>
              </Tooltip>
              <Tooltip v-if="showKeylessEditWarning">
                <TooltipTrigger as-child>
                  <div class="flex h-5 items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                    <KeyRound class="h-3 w-3" />
                    {{ t("grid.keylessEditWarning") }}
                  </div>
                </TooltipTrigger>
                <TooltipContent side="bottom" class="max-w-sm">
                  {{ t("grid.keylessEditWarningHint") }}
                </TooltipContent>
              </Tooltip>
              <Tooltip v-if="canShowMongoJsonPreview">
                <TooltipTrigger as-child>
                  <Button
                    variant="ghost"
                    size="sm"
                    :class="['data-grid-topbar-action-button h-5 shrink-0 text-xs px-1.5', compactDataGridToolbarActions ? 'data-grid-topbar-action-button--compact' : '', mongoJsonPreviewOpen ? 'text-primary bg-primary/10 hover:bg-primary/15' : '']"
                    :aria-pressed="mongoJsonPreviewOpen"
                    :aria-label="t('grid.mongoJsonPreview')"
                    @click="toggleMongoJsonPreview"
                  >
                    <Code2 class="data-grid-topbar-action-icon w-3 h-3" />
                    <span
                      class="data-grid-topbar-action-label"
                      :class="{
                        'data-grid-topbar-action-label--compact': compactDataGridToolbarActions,
                      }"
                      >{{ t("grid.mongoJsonPreview") }}</span
                    >
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{{ t("grid.mongoJsonPreview") }}</TooltipContent>
              </Tooltip>
            </template>
          </DataGridToolbar>
        </div>
        <slot name="query-workbenches" />
        <DataGridFilterWorkbench
          v-if="canUseWhereSearch && filterEditorView === 'conditions' && filterBuilderOpen"
          ref="filterWorkbenchRef"
          :sql-preview="filterSqlPreview"
          :rules="structuredFilterRules"
          :columns="filterBuilderColumnOptions"
          :filtered-columns="filteredFilterBuilderColumnOptions"
          :date-time-columns="filterDateTimeColumns"
          :comment-by-column="columnCommentMap"
          :mode-options="filterModeOptions"
          :column-search="filterBuilderColumnSearch"
          :has-local-column-filters="hasLocalColumnFilters"
          :local-filter-count="localFilterCount"
          :local-filter-summaries="localFilterSummaries"
          :disabled="!canUseWhereSearch"
          @clear-local-filter="clearLocalFilter"
          @update:column-search="filterBuilderColumnSearch = $event"
          @ensure-rule="ensureStructuredFilterRule"
          @add-rule="addStructuredFilterRule"
          @apply="applyStructuredFilters"
          :apply-only-busy="applyingOnlyStructuredFilter || isApplyingWhere"
          :value-suggestions="canUseWhereSearch ? filterValueSuggestionState : undefined"
          @apply-only="applyOnlyStructuredFilter"
          @reset="resetStructuredFilterDraft"
          @clear="clearAllFilters"
          @copy-sql="copyFilterSqlPreview"
          @remove-rule="removeStructuredFilterRule"
          @move-rule="moveStructuredFilterRule"
          @update-rule="updateStructuredFilterRule"
          @open-value-suggestions="openFilterValueSuggestions"
          @close-value-suggestions="closeFilterValueSuggestions"
          @update-value-suggestion-search="updateFilterValueSuggestionSearch"
          @update-value-suggestion-source="updateFilterValueSuggestionSource"
          @select-value-suggestion="selectFilterValueSuggestion"
          @toggle-value-suggestion="toggleFilterValueSuggestion"
          @toggle-all-value-suggestions="toggleAllFilterValueSuggestions"
          @apply-value-suggestions="applyFilterValueSuggestions"
          @custom-mode-order="openFilterModeOrderDialog"
        >
          <template #filter-group-controls><DataGridFilterGroupControls v-bind="filterGroupControlBindings" /></template>
        </DataGridFilterWorkbench>
        <DataGridTextFilterWorkbench
          v-if="canUseWhereSearch && filterEditorView === 'text' && filterBuilderOpen"
          :height="settingsStore.editorSettings.dataGridTextFilterPanelHeight"
          :sql-preview="filterSqlPreview"
          :rules="structuredFilterRules"
          :columns="filterBuilderColumnOptions"
          :filtered-columns="filteredFilterBuilderColumnOptions"
          :date-time-columns="filterDateTimeColumns"
          :comment-by-column="columnCommentMap"
          :mode-options="filterModeOptions"
          :column-search="filterBuilderColumnSearch"
          :has-local-column-filters="hasLocalColumnFilters"
          :local-filter-count="localFilterCount"
          :local-filter-summaries="localFilterSummaries"
          :disabled="!canUseWhereSearch"
          :value-suggestions="canUseWhereSearch ? filterValueSuggestionState : undefined"
          @update:height="updateTextFilterPanelHeight"
          @clear-local-filter="clearLocalFilter"
          @update:column-search="filterBuilderColumnSearch = $event"
          @ensure-rule="ensureStructuredFilterRule"
          @add-rule="addStructuredFilterRule"
          @apply="applyStructuredFilters"
          :apply-only-busy="applyingOnlyStructuredFilter || isApplyingWhere"
          @apply-only="applyOnlyStructuredFilter"
          @reset="resetStructuredFilterDraft"
          @clear="clearAllFilters"
          @copy-sql="copyFilterSqlPreview"
          @remove-rule="removeStructuredFilterRule"
          @move-rule="moveStructuredFilterRule"
          @update-rule="updateStructuredFilterRule"
          @open-value-suggestions="openFilterValueSuggestions"
          @close-value-suggestions="closeFilterValueSuggestions"
          @update-value-suggestion-search="updateFilterValueSuggestionSearch"
          @update-value-suggestion-source="updateFilterValueSuggestionSource"
          @select-value-suggestion="selectFilterValueSuggestion"
          @toggle-value-suggestion="toggleFilterValueSuggestion"
          @toggle-all-value-suggestions="toggleAllFilterValueSuggestions"
          @apply-value-suggestions="applyFilterValueSuggestions"
          @custom-mode-order="openFilterModeOrderDialog"
        >
          <template #filter-group-controls><DataGridFilterGroupControls v-bind="filterGroupControlBindings" /></template>
        </DataGridTextFilterWorkbench>
        <DataGridSortWorkbench
          v-if="canUseWhereSearch && dataGridOrderByVisible && filterEditorView === 'conditions' && sortBuilderOpen"
          :sql-preview="sortSqlPreview"
          :rules="structuredSortRules"
          :columns="filterBuilderColumnOptions"
          :comment-by-column="columnCommentMap"
          :busy="isApplyingWhere"
          :apply-only-busy="applyingOnlyStructuredSort"
          @add-rule="sortBuilder.addRule"
          @remove-rule="sortBuilder.removeRule"
          @move-rule="sortBuilder.moveRule"
          @update-rule="sortBuilder.updateRule"
          @apply-only="applyOnlyStructuredSortRule"
          @reset="sortBuilder.reset"
          @clear="clearStructuredSortRules"
          @copy-sql="copySortSqlPreview"
          @apply="applyStructuredSortRules"
        />
        <DataGridTextSortWorkbench
          v-if="canUseWhereSearch && dataGridOrderByVisible && filterEditorView === 'text' && sortBuilderOpen"
          :height="settingsStore.editorSettings.dataGridTextFilterPanelHeight"
          :sql-preview="sortSqlPreview"
          :rules="structuredSortRules"
          :columns="filterBuilderColumnOptions"
          :comment-by-column="columnCommentMap"
          :busy="isApplyingWhere"
          :apply-only-busy="applyingOnlyStructuredSort"
          @update:height="updateTextFilterPanelHeight"
          @add-rule="sortBuilder.addRule"
          @remove-rule="sortBuilder.removeRule"
          @move-rule="sortBuilder.moveRule"
          @update-rule="sortBuilder.updateRule"
          @apply-only="applyOnlyStructuredSortRule"
          @reset="sortBuilder.reset"
          @clear="clearStructuredSortRules"
          @copy-sql="copySortSqlPreview"
          @apply="applyStructuredSortRules"
        />
        <!-- Large table preview notice: explicit opt-in instead of guessing from column width (#12289).
             Once "don't show again" is used the banner disappears and the full-text entry moves into the
             toolbar action row, so no extra line is kept just for an icon (#12906). -->
        <div v-if="showTableDataPreviewNotice" data-grid-preview-notice class="shrink-0 px-3 py-1.5 bg-amber-500/10 border-b border-amber-500/20 text-xs text-amber-700 dark:text-amber-300 flex flex-wrap items-center gap-x-2 gap-y-1">
          <Info class="h-3.5 w-3.5 shrink-0" />
          <span>{{ t("grid.tableDataPreviewNotice") }}</span>
          <button type="button" class="font-medium underline underline-offset-2 decoration-dotted hover:text-amber-900 disabled:opacity-50 dark:hover:text-amber-100" :disabled="tableDataFullTextLoading" @click="loadCurrentPageFullText">
            {{ tableDataFullTextLoading ? t("grid.tableDataPreviewLoading") : t("grid.tableDataPreviewLoadPage") }}
          </button>
          <div class="ml-auto flex shrink-0 items-center gap-1.5">
            <button type="button" class="font-medium underline underline-offset-2 decoration-dotted hover:text-amber-900 dark:hover:text-amber-100" @click="hideTableDataPreviewNoticeForGood">
              {{ t("grid.tableDataPreviewDontShowAgain") }}
            </button>
            <span class="h-3 w-px shrink-0 bg-amber-500/30 dark:bg-amber-400/30" aria-hidden="true" />
            <button
              type="button"
              class="shrink-0 rounded p-0.5 text-amber-600/70 hover:bg-amber-500/10 hover:text-amber-800 dark:text-amber-400/70 dark:hover:text-amber-200"
              :title="t('grid.tableDataPreviewDismiss')"
              :aria-label="t('grid.tableDataPreviewDismiss')"
              @click="dismissTableDataPreviewNotice"
            >
              <X class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div v-if="duplicateColumnMappings && !duplicateWarningDismissed" role="status" class="flex flex-wrap shrink-0 items-center gap-x-2 gap-y-1 border-b border-amber-500/25 bg-amber-500/10 px-3 py-1 text-xs text-amber-800 dark:text-amber-300">
          <div class="flex min-w-0 grow basis-64 items-center gap-2">
            <AlertTriangle class="size-3.5 shrink-0" aria-hidden="true" />
            <span class="shrink-0 font-medium">{{ t("grid.duplicateColumnTitle") }}</span>
            <code class="truncate rounded bg-amber-500/10 px-1.5 py-0.5" :title="duplicateColumnMappings">{{ duplicateColumnMappings }}</code>
            <span class="shrink-0 text-muted-foreground">{{ t("grid.duplicateColumnDisplay") }}</span>
          </div>
          <div class="ml-auto flex shrink-0 items-center gap-1.5">
            <button type="button" class="font-medium underline underline-offset-2 decoration-dotted hover:text-amber-900 dark:hover:text-amber-100" @click="hideDuplicateWarningToday">
              {{ t("grid.duplicateColumnHideToday") }}
            </button>
            <button type="button" class="shrink-0 rounded p-0.5 hover:bg-amber-500/15" :aria-label="t('grid.dismiss')" @click="duplicateWarningDismissed = true">
              <X class="size-3.5" />
            </button>
          </div>
        </div>
        <!-- Truncation warning banner -->
        <div v-if="showTruncationWarning" class="shrink-0 px-3 py-1 bg-amber-500/10 border-b border-amber-500/20 text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
          <span>{{ t(truncationHintKey, { count: result.rows.length }) }}</span>
        </div>
        <!-- Content area: table + side/bottom detail panes -->
        <div class="relative flex-1 grid min-h-0 overflow-hidden" :style="contentGridStyle">
          <div class="col-start-1 row-start-1 flex flex-col min-w-0 overflow-hidden relative">
            <!-- Search overlay (Ctrl+F) -->
            <DataGridSearchBar
              ref="searchBarRef"
              v-model:text="searchText"
              v-model:search-target="searchTarget"
              v-model:replace-open="replaceOpen"
              v-model:replacement-text="replacementText"
              v-model:replace-scope="replaceScope"
              v-model:case-sensitive="replaceCaseSensitive"
              v-model:replace-column="replaceColumn"
              :replace-available="replaceAvailable"
              :replace-busy="replaceBusy"
              :replace-match-count="replacementMatches.length"
              :can-replace-current="canReplaceCurrent"
              :columns="props.result.columns"
              :open="searchOverlayVisible"
              :suggestions="searchSuggestions"
              :suggestion-index="suggestionIndex"
              :match-count="searchMatchCount"
              :current-match-index="currentMatchIndex"
              :has-deferred-search-text="!!deferredClientSearchText"
              @keydown="onSearchKeydown"
              @navigate="navigateMatch"
              @replace-current="replaceGridMatches(true)"
              @replace-all="replaceGridMatches()"
              :switch-to-sql="sqlSearchPeer ? switchSearchToSql : undefined"
              @close="closeSearch"
              @accept-suggestion="
                suggestionIndex = $event;
                acceptSuggestion();
              "
              @hover-suggestion="suggestionIndex = $event"
            />
            <ErrorBanner v-if="isErrorResult" variant="centered" :message="errorMessage" :hint="errorHint">
              <template #actions>
                <slot name="error-actions" :error-message="errorMessage" />
              </template>
            </ErrorBanner>
            <div v-else-if="isTransposeMode" class="flex-1 flex flex-col min-h-0 overflow-hidden">
              <div class="h-8 flex items-center gap-2 px-3 border-y shrink-0 bg-muted/20">
                <Rows3 class="w-3.5 h-3.5 text-muted-foreground" />
                <span class="text-xs font-medium">{{ t("grid.transpose") }}</span>
                <span class="text-xs text-muted-foreground"> {{ t("grid.rowNumber") }} {{ (transposeRowIndex ?? 0) + 1 }} </span>
                <span class="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {{ multiRowTranspose ? t("grid.transposeMultiRow") : t("grid.transposeSingleRow") }}
                </span>
                <span class="flex-1" />
                <Button
                  data-grid-transpose-toggle-metadata
                  variant="ghost"
                  size="icon"
                  class="h-5 w-5"
                  :class="{ 'bg-muted text-foreground': showTransposeFieldMetadata }"
                  :disabled="transposeMetadataInInfoColumn"
                  :title="t('settings.dataGridShowTransposeFieldMetadata')"
                  :aria-label="t('settings.dataGridShowTransposeFieldMetadata')"
                  @click="toggleTransposeFieldMetadata"
                >
                  <TableProperties class="w-3 h-3" />
                </Button>
                <Button variant="ghost" size="icon" class="h-5 w-5" :disabled="transposeNavigation.index <= 0" @click="transposeNav(-1)">
                  <ChevronLeft class="w-3 h-3" />
                </Button>
                <Button variant="ghost" size="icon" class="h-5 w-5" :disabled="transposeNavigation.index < 0 || transposeNavigation.index >= transposeNavigation.count - 1" @click="transposeNav(1)">
                  <ChevronRight class="w-3 h-3" />
                </Button>
                <Button variant="ghost" size="icon" class="h-5 w-5" @click="closeTranspose">
                  <X class="w-3 h-3" />
                </Button>
              </div>
              <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                <ConnectionWatermark v-if="watermark" v-bind="watermark" />
                <div data-grid-transpose-header class="data-grid-transpose-header data-grid-header-shell relative z-20 h-7 w-full shrink-0 overflow-hidden border-b border-border font-semibold text-muted-foreground">
                  <div class="absolute left-0 top-0 z-30 h-full" :style="{ width: `${transposePinnedWidth}px` }">
                    <div class="data-grid-header-cell relative flex h-full w-full shrink-0 items-center border-r border-border px-3 py-1.5 truncate">
                      <span class="min-w-0 flex-1 truncate">{{ t("grid.columnName") }}</span>
                      <button
                        data-grid-transpose-column-sort
                        type="button"
                        class="ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                        :title="columnHeaderLabels.sort"
                        :aria-label="t('grid.sort')"
                        @mousedown.stop
                        @click.stop="toggleTransposeColumnSort"
                      >
                        <ArrowUp v-if="transposeColumnSortDirection === 'asc'" class="h-3 w-3" />
                        <ArrowDown v-else-if="transposeColumnSortDirection === 'desc'" class="h-3 w-3" />
                        <ArrowUpDown v-else class="h-3 w-3" />
                      </button>
                      <div class="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-primary/30" @mousedown.stop="onTransposePinnedResizeStart" />
                    </div>
                  </div>
                  <div
                    class="absolute top-0 flex h-full"
                    :style="{
                      left: `${transposePinnedWidth}px`,
                      width: `${transposeTotalWidth - transposePinnedWidth}px`,
                      transform: `translateX(-${transposeScrollLeft}px)`,
                    }"
                  >
                    <div class="shrink-0" :style="{ width: `${transposeBeforeSpacerWidth}px` }" />
                    <div
                      v-for="recordIndex in activeTransposeRecordIndexes"
                      :key="`transpose-head-${recordIndex}`"
                      data-grid-transpose-record-header
                      :data-grid-transpose-record-index="recordIndex"
                      class="shrink-0 border-r border-border px-2 py-1.5 text-left tabular-nums relative"
                      :class="{
                        'transpose-record-header-selected text-primary font-semibold': transposeRecordUsesFramedHeader(recordIndex),
                        'transpose-record-header-active text-primary': transposeRecordUsesActiveHighlight(recordIndex) && !transposeRecordUsesFramedHeader(recordIndex),
                        'data-grid-header-cell': !transposeRecordUsesActiveHighlight(recordIndex) && !transposeRecordUsesFramedHeader(recordIndex),
                        'crosshair-column': !!crosshairTarget?.rowCrosshair && crosshairTarget.rowIndex === recordIndex && !transposeRecordUsesFramedHeader(recordIndex) && !transposeRecordUsesActiveHighlight(recordIndex),
                      }"
                      :style="{
                        width: `${getTransposeRecordWidth(recordIndex)}px`,
                      }"
                      @click="selectTransposeRecord(recordIndex, $event)"
                      @contextmenu="onTransposeRecordContext(recordIndex)"
                    >
                      {{ rowNumberText(activeTransposeItems.get(recordIndex)!) }}
                      <div data-grid-transpose-record-resize-handle class="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-primary/30" @mousedown.stop="onTransposeRecordResizeStart(recordIndex, $event)" @dblclick.stop="autoFitTransposeRecord(recordIndex)" />
                    </div>
                    <div class="shrink-0" :style="{ width: `${transposeAfterSpacerWidth}px` }" />
                    <div v-if="transposeMetadataInInfoColumn" class="data-grid-header-cell relative flex shrink-0 items-center border-r border-border px-3 py-1.5 truncate" :style="{ width: `${transposeInfoWidth}px` }">
                      <span class="min-w-0 flex-1 truncate">{{ t("grid.columnInfo") }}</span>
                      <div data-grid-transpose-info-resize-handle class="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-primary/30" @mousedown.stop="onTransposeInfoResizeStart" @dblclick.stop="autoFitTransposeInfo" />
                    </div>
                  </div>
                </div>
                <RecycleScroller
                  ref="transposeScrollRef"
                  class="transpose-grid-scroller min-h-0 flex-1 overflow-auto overscroll-none bg-background"
                  :class="{ 'is-scrolling': isScrolling }"
                  :style="{
                    '--transpose-total-w': `${transposeTotalWidth}px`,
                    '--transpose-field-w': `${transposePinnedWidth}px`,
                  }"
                  :items="transposeRows"
                  :item-size="transposeRowHeight"
                  :buffer="400"
                  key-field="id"
                  @scroll="onTransposeScroll"
                  @resize="updateTransposeViewport"
                >
                  <template #default="{ item }">
                    <div
                      class="data-grid-transpose-row flex border-b border-border/60"
                      :style="{
                        height: `${transposeRowHeight}px`,
                        width: `${transposeTotalWidth}px`,
                      }"
                    >
                      <LightTooltip :text="transposeFieldTitle(item)" side="right" :side-offset="6" :delay="250" :open-on-focus="false" surface="popover">
                        <div
                          data-native-clipboard
                          :data-grid-transpose-column-index="item.columnIndex"
                          class="sticky left-0 z-10 flex shrink-0 flex-col items-start justify-center overflow-hidden border-r border-border bg-background px-3 py-0"
                          :class="{
                            'ring-2 ring-inset ring-primary': highlightedColumnIndex === item.columnIndex,
                            'bg-yellow-200/60 dark:bg-yellow-500/20': transposeHeaderIsSearchMatch(item.columnIndex),
                            'ring-2 ring-inset ring-yellow-500 bg-yellow-300/60 dark:bg-yellow-500/40': transposeHeaderIsCurrentMatch(item.columnIndex),
                          }"
                          :style="{ width: `${transposePinnedWidth}px` }"
                        >
                          <span class="flex w-full min-w-0 items-center gap-1 overflow-hidden pr-5">
                            <KeyRound v-if="transposeColumnIndexKind(item.column) === 'primary'" data-grid-transpose-index-indicator class="h-3 w-3 shrink-0" :class="columnIndexColorClass('primary')" :title="transposeColumnIndexText('primary')" />
                            <Hash v-else-if="transposeColumnIndexKind(item.column)" data-grid-transpose-index-indicator class="h-3 w-3 shrink-0" :class="columnIndexColorClass(transposeColumnIndexKind(item.column)!)" :title="transposeColumnIndexText(transposeColumnIndexKind(item.column)!)" />
                            <span data-grid-transpose-field-name class="min-w-0 flex-1 truncate font-medium leading-4">{{ item.column }}</span>
                          </span>
                          <template v-if="showTransposeFieldMetadata && showColumnTypesInHeader && item.type">
                            <span data-grid-transpose-type-line class="h-3 min-w-0 truncate text-[10px] font-normal leading-3 select-none" :class="typeColorClass(item.type)" :title="item.type">
                              {{ item.type }}
                            </span>
                          </template>
                          <template v-if="showTransposeFieldMetadata && showTransposeColumnComments && item.comment">
                            <span data-grid-transpose-comment-line class="h-3 min-w-0 truncate text-[10px] font-normal leading-3 text-muted-foreground select-none" :title="item.comment">
                              {{ item.comment }}
                            </span>
                          </template>
                        </div>
                        <template #content>
                          <div
                            data-grid-transpose-field-tooltip
                            class="grid max-h-[min(20rem,calc(100vh-1rem))] w-[min(24rem,calc(100vw-1rem))] grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 overflow-auto rounded-md border border-border bg-popover px-3 py-2 text-left text-popover-foreground shadow-md"
                          >
                            <span class="text-muted-foreground">{{ t("grid.columnName") }}</span>
                            <span class="min-w-0 break-all font-mono select-text">{{ item.column }}</span>
                            <template v-if="showColumnTypesInHeader && item.type">
                              <span class="text-muted-foreground">{{ t("grid.columnType") }}</span>
                              <span class="min-w-0 break-all font-mono select-text" :class="typeColorClass(item.type)">{{ item.type }}</span>
                            </template>
                            <template v-if="showTransposeColumnComments && item.comment">
                              <span class="text-muted-foreground">{{ t("grid.columnComment") }}</span>
                              <span class="min-w-0 whitespace-pre-wrap break-words select-text">{{ item.comment }}</span>
                            </template>
                          </div>
                        </template>
                      </LightTooltip>
                      <div class="shrink-0" :style="{ width: `${transposeBeforeSpacerWidth}px` }" />
                      <div
                        v-for="cell in item.values"
                        :key="`${item.id}:${cell.recordIndex}`"
                        data-grid-transpose-cell
                        :data-grid-transpose-record-index="cell.recordIndex"
                        class="relative flex shrink-0 items-center border-r border-border/70 px-2 py-0"
                        :class="[
                          transposeCellTextColorClass(cell.recordIndex, cell.valueIndex),
                          {
                            'overflow-visible z-20 border-r-transparent': transposeCellEditorActive(cell.recordIndex, cell.valueIndex),
                            'overflow-hidden text-ellipsis whitespace-nowrap': !transposeCellEditorActive(cell.recordIndex, cell.valueIndex),
                            'cell-selected': transposeCellIsSelected(cell.recordIndex, cell.valueIndex) && !activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex],
                            'cell-selected-dirty': transposeCellIsSelected(cell.recordIndex, cell.valueIndex) && activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex],
                            'cell-selected--sparse': transposeCellIsSelected(cell.recordIndex, cell.valueIndex) && !activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex],
                            'cell-selected-dirty--sparse': transposeCellIsSelected(cell.recordIndex, cell.valueIndex) && activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex],
                            'row-cell-selected': transposeRecordUsesSelectionVisual(cell.recordIndex) && !transposeCellIsSelected(cell.recordIndex, cell.valueIndex) && !activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex],
                            'row-cell-selected-dirty': transposeRecordUsesSelectionVisual(cell.recordIndex) && !transposeCellIsSelected(cell.recordIndex, cell.valueIndex) && activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex],
                            'crosshair-row':
                              !!crosshairTarget?.columnCrosshair &&
                              cell.valueIndex === crosshairTarget.actualColIdx &&
                              !transposeRecordUsesSelectionVisual(cell.recordIndex) &&
                              !activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex] &&
                              !transposeCellIsSelected(cell.recordIndex, cell.valueIndex),
                            'bg-primary/15': transposeRecordUsesActiveHighlight(cell.recordIndex) && !transposeRecordUsesSelectionVisual(cell.recordIndex) && !activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex] && !transposeCellIsSelected(cell.recordIndex, cell.valueIndex),
                            'bg-yellow-500/10 cell-dirty': activeTransposeItems.get(cell.recordIndex)?.isDirtyCol[cell.valueIndex],
                            'bg-amber-200/60 dark:bg-amber-500/25': cellIsDuplicateHighlight(cell.recordIndex, cell.valueIndex),
                            'bg-sky-200/60 dark:bg-sky-500/25': cellIsNullHighlight(cell.recordIndex, cell.valueIndex),
                            'bg-yellow-200/60 dark:bg-yellow-500/20': cellIsSearchMatch(cell.recordIndex, cell.valueIndex),
                            'ring-2 ring-inset ring-yellow-500 bg-yellow-300/60 dark:bg-yellow-500/40': cellIsCurrentMatch(cell.recordIndex, cell.valueIndex),
                            'cursor-text': !isScrolling,
                            'hover:bg-gray-200 hover:text-foreground dark:hover:bg-gray-800':
                              !isScrolling && canEditCellItem(activeTransposeItems.get(cell.recordIndex), cell.valueIndex) && !transposeRecordUsesSelectionVisual(cell.recordIndex) && !transposeRecordUsesActiveHighlight(cell.recordIndex) && !transposeCellIsSelected(cell.recordIndex, cell.valueIndex),
                          },
                        ]"
                        :style="{
                          width: `${getTransposeRecordWidth(cell.recordIndex)}px`,
                        }"
                        :title="cell.display"
                        @mousedown="prepareTransposeCellMouseDown(cell.recordIndex, cell.valueIndex)"
                        @click="selectTransposeCell(cell.recordIndex, cell.valueIndex, $event)"
                        @mouseenter="onTransposeCellMouseenter(cell.recordIndex, cell.valueIndex)"
                        @mouseleave="onCellMouseleave(cell.recordIndex, cell.valueIndex)"
                        @contextmenu="onTransposeCellContext(cell.recordIndex, cell.valueIndex, $event)"
                        @dblclick.stop="onTransposeCellDblClick(cell.recordIndex, cell.valueIndex, cell.display, $event)"
                      >
                        <template v-if="readonlyTextCellMatches(activeTransposeItems.get(cell.recordIndex)?.id, cell.valueIndex)">
                          <DataGridReadonlyTextSelection :value="readonlyTextCell!.value" :expanded="readonlyTextCell!.expanded" @close="closeReadonlyCellTextSelection" @escape="escapeReadonlyCellTextSelection" />
                        </template>
                        <template v-else-if="editingCell?.rowId === activeTransposeItems.get(cell.recordIndex)?.id && editingCell?.col === cell.valueIndex">
                          <TemporalCellEditor
                            v-if="temporalEditorConfigForColumn(cell.valueIndex)"
                            v-model="editValue"
                            :kind="temporalEditorConfigForColumn(cell.valueIndex)!.kind"
                            :fraction-precision="temporalEditorConfigForColumn(cell.valueIndex)!.fractionPrecision"
                            :normalize-value="(value) => normalizeTemporalCellEditorValue(value, cell.valueIndex)"
                            cell-layout="transpose"
                            @cancel="cancelEdit"
                            @commit="commitGridEdit"
                            @save="onTemporalCellEditorSave"
                          />
                          <EnumCellEditor
                            v-else-if="isBooleanGridCell(activeTransposeItems.get(cell.recordIndex), cell.valueIndex)"
                            v-model="booleanEditorModelValue"
                            :values="BOOLEAN_CELL_EDITOR_VALUES"
                            :display-values="booleanEditorDisplayValues"
                            :nullable="isBooleanGridColumnNullable(cell.valueIndex)"
                            :initial-null="isGridCellInitialNull(activeTransposeItems.get(cell.recordIndex)?.id, cell.valueIndex)"
                            cell-layout="transpose"
                            @cancel="cancelEdit"
                            @commit="commitBooleanGridEdit"
                          />
                          <EnumCellEditor
                            v-else-if="isEnumGridColumn(cell.valueIndex)"
                            v-model="editValue"
                            :values="enumValuesForGridColumn(cell.valueIndex)"
                            :nullable="isEnumGridColumnNullable(cell.valueIndex)"
                            :initial-null="isGridCellInitialNull(activeTransposeItems.get(cell.recordIndex)?.id, cell.valueIndex)"
                            cell-layout="transpose"
                            @cancel="cancelEdit"
                            @commit="commitGridEdit"
                          />
                          <textarea
                            v-else-if="cellUsesExpandedEditor(activeTransposeItems.get(cell.recordIndex)?.id, cell.valueIndex)"
                            v-model="editValue"
                            data-expanded-cell-editor="true"
                            rows="1"
                            :inputmode="cellEditInputModeForColumn(cell.valueIndex)"
                            autocapitalize="off"
                            autocorrect="off"
                            spellcheck="false"
                            class="cell-edit-input cell-edit-input--expanded absolute left-0 top-0 min-h-full bg-background px-1.5 py-1 leading-[18px] outline-none z-10"
                            @blur="commitEditFromCellBlur"
                            @click.stop
                            @focus="onCellEditTextareaInput"
                            @input="onCellEditTextareaInput"
                            @compositionstart="cellEditCompositionActive = true"
                            @compositionend="cellEditCompositionActive = false"
                            @keydown.stop="onCellEditKeydown"
                            @paste.stop="onCellEditTextareaPaste"
                            @wheel.stop
                          />
                          <input
                            v-else
                            v-model="editValue"
                            :inputmode="cellEditInputModeForColumn(cell.valueIndex)"
                            autocapitalize="off"
                            autocorrect="off"
                            spellcheck="false"
                            class="cell-edit-input absolute inset-0 bg-background border-2 border-primary px-1.5 py-0 leading-(--dbx-table-row-height) outline-none z-10"
                            @blur="commitEditFromCellBlur"
                            @click.stop
                            @input="onCellEditTextareaInput"
                            @compositionstart="cellEditCompositionActive = true"
                            @compositionend="cellEditCompositionActive = false"
                            @keydown.stop="onCellEditKeydown"
                            @paste.stop="onCellEditTextareaPaste"
                          />
                        </template>
                        <template v-else>
                          <template v-if="newRowCellPlaceholder(activeTransposeItems.get(cell.recordIndex), cell.valueIndex)">
                            <span class="text-muted-foreground/70 italic">{{ firstLineCellDisplayValue(newRowCellPlaceholder(activeTransposeItems.get(cell.recordIndex), cell.valueIndex) ?? "", flatteningMultiLineEnabled) }}</span>
                          </template>
                          <template v-else>{{ gridCellDisplayValue(cell.display, flatteningMultiLineEnabled, showWhitespaceEnabled) }}</template>
                          <div v-if="cellDetailButtonVisible(cell.recordIndex, cell.valueIndex)" class="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1">
                            <LightDropdownMenu
                              v-if="canQuickDownloadCellValue(cell.recordIndex, cell.valueIndex)"
                              :items="binaryCellDownloadMenuItems"
                              :open="quickDownloadMenuOpenFor(cell.recordIndex, cell.valueIndex)"
                              align="end"
                              content-class="w-44"
                              :match-trigger-width="false"
                              @update:open="(value: boolean) => handleQuickDownloadMenuOpenChange(value, cell.recordIndex, cell.valueIndex)"
                              @select="(mode: string) => downloadCellBinaryValue(cell.recordIndex, cell.valueIndex, mode as BinaryCellDownloadMode)"
                            >
                              <template #trigger="{ open, toggle }">
                                <button class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground" :title="t('grid.downloadBinaryValue')" :aria-expanded="open" @mousedown.stop @click.stop="toggle">
                                  <Download class="h-3 w-3" />
                                </button>
                              </template>
                            </LightDropdownMenu>
                            <button
                              v-if="canOpenCellExternalUrl(cell.recordIndex, cell.valueIndex)"
                              class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
                              :title="t('grid.openUrl')"
                              :aria-label="t('grid.openUrl')"
                              @mousedown.stop
                              @click.stop="openCellExternalUrl(cell.recordIndex, cell.valueIndex)"
                            >
                              <ExternalLink class="h-3 w-3" />
                            </button>
                            <button
                              v-if="cellDetailButtonEnabled"
                              class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
                              :title="t('grid.cellDetails')"
                              @mousedown.stop
                              @click.stop="showTransposeCellDetails(cell.recordIndex, cell.valueIndex)"
                            >
                              <Info class="h-3 w-3" />
                            </button>
                          </div>
                        </template>
                      </div>
                      <div class="shrink-0" :style="{ width: `${transposeAfterSpacerWidth}px` }" />
                      <div v-if="transposeMetadataInInfoColumn" data-grid-transpose-column-info class="flex shrink-0 items-center overflow-hidden border-r border-border/70 px-3 text-muted-foreground" :style="{ width: `${transposeInfoWidth}px` }" :title="columnInfoText(item.columnIndex, false)">
                        <span class="min-w-0 truncate select-text">{{ columnInfoText(item.columnIndex, false) }}</span>
                      </div>
                    </div>
                  </template>
                </RecycleScroller>
              </div>
            </div>
            <template v-else>
              <!-- Sticky header -->
              <div ref="headerRef" class="data-grid-header-shell shrink-0 z-10 w-full border-y border-border overflow-hidden" :class="{ 'has-vertical-scrollbar': hasGridVerticalOverflow }">
                <div class="data-grid-header-row flex w-(--header-total-w) font-semibold text-foreground">
                  <div
                    class="data-grid-header-cell shrink-0 px-2 py-1.5 border-r w-(--row-num-w) border-border text-center text-muted-foreground select-none cursor-default hover:bg-gray-200 dark:hover:bg-gray-800 sticky left-0 z-20"
                    @click="selectAllCells"
                    @contextmenu="invalidateContextMenuTarget"
                  >
                    #
                  </div>
                  <div class="shrink-0" :style="{ width: `${horizontalColumnWindowBeforeWidth}px` }" />
                  <DataGridColumnHeader
                    v-for="col in renderedGridColumns"
                    :key="`${col.name}-${col.actualColIdx}`"
                    :name="displayColumnNames[col.actualColIdx] ?? col.name"
                    :actual-column-index="col.actualColIdx"
                    :visible-column-index="col.visibleColIdx"
                    :class="{ 'crosshair-column': !!crosshairTarget?.columnCrosshair && crosshairTarget.visibleColIdx === col.visibleColIdx }"
                    :selected="highlightedColumnIndex === col.actualColIdx || columnIsSelected(col.visibleColIdx)"
                    :search-match="columnHeaderIsSearchMatch(col.actualColIdx)"
                    :search-current-match="columnHeaderIsCurrentMatch(col.actualColIdx)"
                    :dark="isDark"
                    :frozen="col.visibleColIdx < frozenColumnCount"
                    :frozen-separator="frozenColumnCount > 0 && col.visibleColIdx === frozenColumnCount - 1"
                    :tooltip-disabled="columnHeaderTooltipsDisabled || !showColumnHeaderTooltips"
                    :column-type="headerColumnType(col.name, col.actualColIdx)"
                    :column-comment="headerColumnComment(col.name, col.actualColIdx)"
                    :show-type-line="reserveColumnTypeLine"
                    :show-comment-line="reserveColumnCommentLine"
                    :tooltip-column-type="columnTypeMap.get(col.name)"
                    :tooltip-column-comment="resolvedColumnComment(col.name, col.actualColIdx)"
                    :tooltip-column-source="columnSourceText(col.actualColIdx)"
                    :column-nullability="headerColumnNullability(col.actualColIdx)"
                    :type-class="typeColorClass(headerColumnType(col.name, col.actualColIdx))"
                    :drag-class="columnHeaderDragClass(col.visibleColIdx)"
                    :column-style="columnHeaderStyle(col.visibleColIdx)"
                    :copy-column-name-label="columnHeaderLabels.copyColumnName"
                    :copy-column-comment-label="columnHeaderLabels.copyColumnComment"
                    :column-name-label="columnHeaderLabels.columnName"
                    :column-source-label="columnHeaderLabels.columnSource"
                    :column-type-label="columnHeaderLabels.columnType"
                    :column-comment-label="columnHeaderLabels.columnComment"
                    :nullable-label="columnHeaderLabels.nullable"
                    :yes-label="columnHeaderLabels.yes"
                    :no-label="columnHeaderLabels.no"
                    :column-index-label="columnHeaderLabels.columnIndex"
                    :column-primary-index-label="columnHeaderLabels.primaryIndex"
                    :column-unique-index-label="columnHeaderLabels.uniqueIndex"
                    :column-regular-index-label="columnHeaderLabels.regularIndex"
                    :column-index-kind="showIndexIndicatorsInHeader ? columnIndexMap.get(columnIndexNameKey(col.name)) : undefined"
                    :formatter-active="columnHasFormatter(col.actualColIdx)"
                    :formatter-label="columnHeaderLabels.formatterActive"
                    :highlight-active="columnHasHighlight(col.actualColIdx)"
                    :highlight-label="columnHeaderLabels.highlightActive"
                    :column-color="headerColumnColorFor(col.actualColIdx)"
                    :filter-active="columnHasStructuredFilter(col.name)"
                    :filter-label="columnHeaderLabels.filterActive"
                    @pointerdown="startColumnHeaderDrag(col.visibleColIdx, $event)"
                    @click-capture="onHeaderClickCapture"
                    @click="onHeaderClick(col.visibleColIdx, $event)"
                    @contextmenu="onHeaderContext(col.name, col.actualColIdx)"
                    @resize-start="startColumnHeaderResize(col.visibleColIdx, $event)"
                    @auto-fit="autoFitColumn(col.visibleColIdx)"
                    @copy-name="copyText(col.name)"
                    @copy-comment="copyColumnHeaderComment(col.name, col.actualColIdx)"
                  >
                    <template #actions>
                      <span
                        class="flex shrink-0 items-center gap-1"
                        :class="{
                          'flex-col !gap-0': columnWidthDensity === 'compact',
                        }"
                      >
                        <LightDropdownMenu
                          v-if="headerColumnSortable(col.actualColIdx)"
                          :items="sortMenuItems(col.name, col.actualColIdx)"
                          :open="headerSortMenuOpenColumn === col.actualColIdx"
                          :selected-value="selectedSortMenuValue(col.name, col.actualColIdx)"
                          check-position="none"
                          align="end"
                          content-class="w-max min-w-28 p-0.5"
                          item-class="gap-1 rounded-none px-1.5 py-0.5 text-xs"
                          item-icon-class="h-3 w-3"
                          :match-trigger-width="false"
                          @update:open="(value: boolean) => (headerSortMenuOpenColumn = value ? col.actualColIdx : null)"
                          @select="(value: string) => selectHeaderSort(value, col.name, col.actualColIdx)"
                        >
                          <template #trigger="{ open, toggle }">
                            <button
                              type="button"
                              class="flex h-4 w-4 shrink-0 items-center justify-center rounded"
                              :class="columnIsSorted(col.name, col.actualColIdx) ? 'bg-primary text-primary-foreground opacity-100 shadow-sm hover:bg-primary/90' : 'text-muted-foreground opacity-80 hover:bg-accent hover:text-foreground'"
                              :title="t('grid.sortOptions')"
                              :aria-label="`${t('grid.sort')}: ${col.name}${columnIsSorted(col.name, col.actualColIdx) ? ` ${sortDir.toUpperCase()}` : ''}`"
                              aria-haspopup="menu"
                              :aria-expanded="open"
                              @mousedown.stop
                              @click.stop="$event.shiftKey ? toggleHeaderSort(col.name, col.actualColIdx) : toggle()"
                              @contextmenu.prevent.stop="toggle"
                              @keydown.shift.f10.prevent.stop="toggle"
                            >
                              <ArrowUp v-if="columnIsSorted(col.name, col.actualColIdx) && sortDir === 'asc'" class="h-3 w-3 shrink-0" />
                              <ArrowDown v-else-if="columnIsSorted(col.name, col.actualColIdx) && sortDir === 'desc'" class="h-3 w-3 shrink-0" />
                              <ArrowUpDown v-else class="h-3 w-3 shrink-0" />
                            </button>
                          </template>
                        </LightDropdownMenu>
                        <LightDropdownMenu
                          v-if="compactColumnHeaderActions"
                          :items="compactColumnActionMenuItems(col.actualColIdx)"
                          :open="headerActionMenuOpenColumn === col.actualColIdx"
                          check-position="none"
                          align="end"
                          content-class="w-max min-w-28 max-w-48 p-0.5"
                          item-class="gap-1 px-1.5 py-0.5 text-xs"
                          item-icon-class="h-3 w-3"
                          :match-trigger-width="false"
                          @update:open="(value: boolean) => (headerActionMenuOpenColumn = value ? col.actualColIdx : null)"
                          @select="(value: string) => selectCompactColumnAction(value, col.actualColIdx)"
                        >
                          <template #trigger="{ open, toggle }">
                            <button
                              type="button"
                              class="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-gray-200 dark:hover:bg-gray-800 hover:text-foreground"
                              :class="columnHasFormatter(col.actualColIdx) || localFilterActive(col.actualColIdx) ? 'text-primary opacity-90' : 'opacity-80'"
                              :title="columnHeaderLabels.columnActions"
                              :aria-expanded="open"
                              @click.stop="toggle"
                            >
                              <ChevronDown class="h-3 w-3" />
                            </button>
                          </template>
                        </LightDropdownMenu>
                        <Popover :open="formatterOpenColumn === col.actualColIdx" @update:open="(value: boolean) => handleColumnFormatterOpenChange(value, col.actualColIdx)">
                          <PopoverAnchor v-if="compactColumnHeaderActions" as-child>
                            <span class="pointer-events-none absolute right-3 top-1/2 h-px w-px -translate-y-1/2" />
                          </PopoverAnchor>
                          <PopoverTrigger v-else as-child>
                            <button
                              type="button"
                              class="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-gray-200 dark:hover:bg-gray-800 hover:text-foreground"
                              :class="columnHasFormatter(col.actualColIdx) ? 'text-primary opacity-100' : 'opacity-80'"
                              :disabled="!formatterKeyForColumn(col.actualColIdx)"
                              :title="t('grid.columnFormatter')"
                              @click.stop
                            >
                              <Code2 class="h-3.5 w-3.5" />
                            </button>
                          </PopoverTrigger>
                          <PopoverContent
                            align="start"
                            side="bottom"
                            :collision-padding="8"
                            class="flex max-h-[var(--reka-popover-content-available-height)] w-[520px] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden rounded-md border bg-popover p-0 text-popover-foreground shadow-xl"
                            @click.stop
                            @keydown.stop
                          >
                            <div class="shrink-0 border-b bg-muted/40 px-3 py-2">
                              <div class="text-sm font-semibold">
                                {{
                                  t("grid.columnFormatterFor", {
                                    column: col.name,
                                  })
                                }}
                              </div>
                              <div class="mt-0.5 text-[11px] text-muted-foreground">
                                {{ t("grid.columnFormatterHint") }}
                              </div>
                            </div>
                            <div class="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
                              <div class="space-y-1.5">
                                <div class="text-xs font-medium text-muted-foreground">
                                  {{ t("grid.formatterType") }}
                                </div>
                                <Select :model-value="formatterKind" @update:model-value="(value: any) => selectFormatterKind(value, col.actualColIdx)">
                                  <SelectTrigger class="h-8 text-xs">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="datetime">{{ t("grid.formatterDatetime") }}</SelectItem>
                                    <SelectItem value="json-path">{{ t("grid.formatterJsonPath") }}</SelectItem>
                                    <SelectItem value="mask">{{ t("grid.formatterMask") }}</SelectItem>
                                    <SelectItem value="number">{{ t("grid.formatterNumber") }}</SelectItem>
                                    <SelectItem value="enum-mapping">{{ t("grid.formatterEnumMapping") }}</SelectItem>
                                    <template v-if="canFormatBinaryColumn(col.actualColIdx)">
                                      <SelectItem v-for="kind in BINARY_COLUMN_FORMATS" :key="kind" :value="kind">{{ t(`grid.binaryColumnFormats.${kind}`) }}</SelectItem>
                                    </template>
                                    <SelectItem value="foreign-key-display">{{ t("grid.formatterForeignKeyDisplay") }}</SelectItem>
                                    <SelectItem value="custom-template">{{ t("grid.formatterCustomTemplate") }}</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>

                              <div v-if="formatterKind === 'datetime'" class="flex min-w-0 gap-2">
                                <div class="shrink-0 space-y-1.5">
                                  <div class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterTimestampUnit") }}
                                  </div>
                                  <Select :model-value="formatterDateUnit" @update:model-value="(value: any) => (formatterDateUnit = value)">
                                    <SelectTrigger class="h-8 text-xs">
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectItem value="auto">{{ t("grid.formatterUnitAuto") }}</SelectItem>
                                      <SelectItem value="seconds">{{ t("grid.formatterUnitSeconds") }}</SelectItem>
                                      <SelectItem value="milliseconds">{{ t("grid.formatterUnitMilliseconds") }}</SelectItem>
                                    </SelectContent>
                                  </Select>
                                </div>
                                <div class="min-w-0 flex-1 space-y-1.5">
                                  <div class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterDatetimePattern") }}
                                  </div>
                                  <SearchableSelect
                                    :model-value="formatterDatetimePattern"
                                    :options="DataGridDateTimePatterns"
                                    :placeholder="t('grid.formatterDatetimePatternPlaceholder')"
                                    :search-placeholder="t('grid.formatterDatetimePatternPlaceholder')"
                                    :empty-text="t('grid.formatterDatetimePatternEmpty')"
                                    :loading-text="t('common.loading')"
                                    :allow-custom="true"
                                    :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                    content-class="w-72"
                                    item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                    @update:model-value="(value: any) => (formatterDatetimePattern = value)"
                                  />
                                </div>
                                <div class="min-w-0 flex-1 space-y-1.5">
                                  <div class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterDatetimeTimezone") }}
                                  </div>
                                  <SearchableSelect
                                    :model-value="formatterDateTimezone"
                                    :options="timezoneOptions"
                                    :display-name="displayTimeZoneOption"
                                    :placeholder="t('grid.formatterDatetimeTimezonePlaceholder')"
                                    :search-placeholder="t('grid.formatterDatetimeTimezonePlaceholder')"
                                    :empty-text="t('grid.formatterDatetimeTimezonePlaceholder')"
                                    :loading-text="t('common.loading')"
                                    :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                    item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                    @update:model-value="(value: any) => (formatterDateTimezone = value)"
                                  />
                                </div>
                              </div>

                              <div v-else-if="formatterKind === 'number'" class="space-y-3">
                                <label class="flex items-center justify-between gap-3 text-xs font-medium">
                                  <span>{{ t("grid.formatterNumberGrouping") }}</span>
                                  <Switch v-model="formatterNumberGrouping" size="sm" />
                                </label>
                                <label class="block space-y-1.5">
                                  <span class="text-xs font-medium text-muted-foreground">{{ t("grid.formatterNumberDecimalPlaces") }}</span>
                                  <input v-model.number="formatterNumberDecimalPlaces" type="number" min="0" max="20" step="1" :placeholder="t('grid.formatterNumberAutomatic')" class="h-8 w-full rounded border bg-background px-2 text-xs outline-none focus:border-primary" />
                                </label>
                                <div class="text-[11px] leading-4 text-muted-foreground">{{ t("grid.formatterNumberHint") }}</div>
                              </div>

                              <div v-else-if="formatterKind === 'enum-mapping'" class="space-y-1.5">
                                <label class="block space-y-1.5">
                                  <span class="text-xs font-medium text-muted-foreground">{{ t("grid.formatterEnumMapping") }}</span>
                                  <textarea
                                    v-model="formatterEnumMappingJson"
                                    rows="4"
                                    class="w-full resize-y rounded border bg-background px-2 py-1.5 font-mono text-xs outline-none focus:border-primary"
                                    :placeholder="`{&quot;0&quot;:&quot;Pending&quot;,&quot;1&quot;:&quot;Paid&quot;}`"
                                    :aria-invalid="Boolean(formatterEnumMappingJson.trim()) && !formatterEnumMappingDraft"
                                    autocapitalize="off"
                                    spellcheck="false"
                                  ></textarea>
                                </label>
                                <div v-if="formatterEnumMappingJson.trim() && !formatterEnumMappingDraft" class="text-[11px] text-destructive">{{ t("grid.formatterEnumMappingInvalid") }}</div>
                              </div>

                              <div v-else-if="formatterKind === 'json-path'" class="space-y-1.5">
                                <div class="text-xs font-medium text-muted-foreground">
                                  {{ t("grid.formatterJsonPathInput") }}
                                </div>
                                <input v-model="formatterJsonPath" autocapitalize="off" autocorrect="off" spellcheck="false" class="h-8 w-full rounded border bg-background px-2 font-mono text-xs outline-none focus:border-primary" placeholder="$.user.name" />
                              </div>

                              <div v-else-if="formatterKind === 'mask'" class="grid grid-cols-2 gap-2">
                                <label class="space-y-1.5">
                                  <span class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterMaskPrefix") }}
                                  </span>
                                  <input v-model.number="formatterMaskPrefix" type="number" min="0" class="h-8 w-full rounded border bg-background px-2 text-xs outline-none focus:border-primary" />
                                </label>
                                <label class="space-y-1.5">
                                  <span class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterMaskSuffix") }}
                                  </span>
                                  <input v-model.number="formatterMaskSuffix" type="number" min="0" class="h-8 w-full rounded border bg-background px-2 text-xs outline-none focus:border-primary" />
                                </label>
                              </div>

                              <div v-else-if="formatterKind === 'foreign-key-display'" class="space-y-3">
                                <template v-if="!formatterForeignKeyManual">
                                  <div class="rounded border bg-muted/30 px-2.5 py-2 text-xs">
                                    <div class="text-[11px] text-muted-foreground">{{ t("grid.formatterForeignKeyTarget") }}</div>
                                    <div class="mt-0.5 truncate font-mono" :title="`${formatterForeignKeyRefSchema ? `${formatterForeignKeyRefSchema}.` : ''}${formatterForeignKeyRefTable}.${formatterForeignKeyRefColumn}`">
                                      {{ formatterForeignKeyRefSchema ? `${formatterForeignKeyRefSchema}.` : "" }}{{ formatterForeignKeyRefTable }}.{{ formatterForeignKeyRefColumn }}
                                    </div>
                                  </div>
                                  <div class="space-y-1.5">
                                    <div class="text-xs font-medium text-muted-foreground">{{ t("grid.formatterForeignKeyDisplayColumn") }}</div>
                                    <SearchableSelect
                                      :model-value="formatterForeignKeyDisplayColumn"
                                      :options="formatterForeignKeyColumns.map((column) => column.name)"
                                      :placeholder="formatterForeignKeyColumnsLoading ? t('common.loading') : t('grid.formatterForeignKeyDisplayColumnPlaceholder')"
                                      :search-placeholder="t('grid.searchColumn')"
                                      :empty-text="formatterForeignKeyColumnsError || t('grid.noColumnsFound')"
                                      :loading-text="t('common.loading')"
                                      :loading="formatterForeignKeyColumnsLoading"
                                      :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                      item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                      @update:model-value="(value: any) => (formatterForeignKeyDisplayColumn = value)"
                                    />
                                  </div>
                                </template>

                                <template v-else>
                                  <div class="text-[11px] leading-4 text-muted-foreground">{{ t("grid.formatterForeignKeyManualHint") }}</div>
                                  <div v-if="formatterForeignKeyTargetError" class="rounded border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[11px] text-destructive">{{ formatterForeignKeyTargetError }}</div>
                                  <div class="grid grid-cols-2 gap-2">
                                    <div class="min-w-0 space-y-1.5">
                                      <div class="text-xs font-medium text-muted-foreground">{{ t("grid.formatterForeignKeySchema") }}</div>
                                      <SearchableSelect
                                        :model-value="formatterForeignKeyRefSchema"
                                        :options="formatterForeignKeySchemas"
                                        :placeholder="formatterForeignKeySchemasLoading ? t('common.loading') : t('grid.formatterForeignKeySchemaPlaceholder')"
                                        :search-placeholder="t('grid.formatterForeignKeySearchSchema')"
                                        :empty-text="t('grid.formatterForeignKeyNoSchemas')"
                                        :loading-text="t('common.loading')"
                                        :loading="formatterForeignKeySchemasLoading"
                                        :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                        item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                        @update:model-value="(value: any) => selectFormatterForeignKeySchema(String(value), col.actualColIdx)"
                                      />
                                    </div>
                                    <div class="min-w-0 space-y-1.5">
                                      <div class="text-xs font-medium text-muted-foreground">{{ t("grid.formatterForeignKeyTable") }}</div>
                                      <SearchableSelect
                                        :model-value="formatterForeignKeyRefTable"
                                        :options="formatterForeignKeyTables"
                                        :placeholder="formatterForeignKeyTablesLoading ? t('common.loading') : t('grid.formatterForeignKeyTablePlaceholder')"
                                        :search-placeholder="t('grid.formatterForeignKeySearchTable')"
                                        :empty-text="formatterForeignKeyTargetError || t('grid.formatterForeignKeyNoTables')"
                                        :loading-text="t('common.loading')"
                                        :loading="formatterForeignKeyTablesLoading"
                                        :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                        item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                        @update:model-value="(value: any) => selectFormatterForeignKeyTable(String(value), col.actualColIdx)"
                                      />
                                    </div>
                                  </div>
                                  <div class="grid grid-cols-2 gap-2">
                                    <div class="min-w-0 space-y-1.5">
                                      <div class="text-xs font-medium text-muted-foreground">{{ t("grid.formatterForeignKeyReferenceColumn") }}</div>
                                      <SearchableSelect
                                        :model-value="formatterForeignKeyRefColumn"
                                        :options="formatterForeignKeyReferenceColumns.map((column) => column.name)"
                                        :placeholder="formatterForeignKeyColumnsLoading ? t('common.loading') : t('grid.formatterForeignKeyReferenceColumnPlaceholder')"
                                        :search-placeholder="t('grid.searchColumn')"
                                        :empty-text="formatterForeignKeyColumnsError || t('grid.noColumnsFound')"
                                        :loading-text="t('common.loading')"
                                        :loading="formatterForeignKeyColumnsLoading"
                                        :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                        item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                        @update:model-value="(value: any) => (formatterForeignKeyRefColumn = String(value))"
                                      />
                                      <div v-if="formatterForeignKeyReferenceValidation === 'unavailable'" class="text-[11px] leading-4 text-destructive">
                                        {{ t("grid.formatterForeignKeyReferenceMetadataUnavailable", { error: formatterForeignKeyReferenceMetadataError }) }}
                                      </div>
                                      <div v-else-if="formatterForeignKeyReferenceValidation === 'invalid' && formatterForeignKeyRefColumn" class="text-[11px] leading-4 text-destructive">
                                        {{ t("grid.formatterForeignKeyReferenceInvalid") }}
                                      </div>
                                      <div v-else-if="formatterForeignKeyReferenceMetadataStatus === 'available' && formatterForeignKeyRefTable && !formatterForeignKeyReferenceColumns.length" class="text-[11px] leading-4 text-destructive">
                                        {{ t("grid.formatterForeignKeyReferenceUnavailable") }}
                                      </div>
                                    </div>
                                    <div class="min-w-0 space-y-1.5">
                                      <div class="text-xs font-medium text-muted-foreground">{{ t("grid.formatterForeignKeyDisplayColumn") }}</div>
                                      <SearchableSelect
                                        :model-value="formatterForeignKeyDisplayColumn"
                                        :options="formatterForeignKeyColumns.map((column) => column.name)"
                                        :placeholder="formatterForeignKeyColumnsLoading ? t('common.loading') : t('grid.formatterForeignKeyDisplayColumnPlaceholder')"
                                        :search-placeholder="t('grid.searchColumn')"
                                        :empty-text="formatterForeignKeyColumnsError || t('grid.noColumnsFound')"
                                        :loading-text="t('common.loading')"
                                        :loading="formatterForeignKeyColumnsLoading"
                                        :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                        item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                        @update:model-value="(value: any) => (formatterForeignKeyDisplayColumn = String(value))"
                                      />
                                    </div>
                                  </div>
                                  <div class="space-y-2 border-t pt-2.5">
                                    <label class="flex items-center justify-between gap-3 text-xs font-medium">
                                      <span>{{ t("grid.formatterForeignKeyFilter") }}</span>
                                      <Switch v-model="formatterForeignKeyFilterEnabled" size="sm" />
                                    </label>
                                    <div v-if="formatterForeignKeyFilterEnabled" class="grid grid-cols-2 gap-2">
                                      <SearchableSelect
                                        :model-value="formatterForeignKeyFilterColumn"
                                        :options="formatterForeignKeyColumns.map((column) => column.name)"
                                        :placeholder="t('grid.formatterForeignKeyFilterColumnPlaceholder')"
                                        :search-placeholder="t('grid.searchColumn')"
                                        :empty-text="formatterForeignKeyColumnsError || t('grid.noColumnsFound')"
                                        :loading-text="t('common.loading')"
                                        :loading="formatterForeignKeyColumnsLoading"
                                        :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                                        item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                                        @update:model-value="(value: any) => (formatterForeignKeyFilterColumn = String(value))"
                                      />
                                      <Select :model-value="formatterForeignKeyFilterMode" @update:model-value="(value: any) => selectFormatterForeignKeyFilterMode(value)">
                                        <SelectTrigger class="h-8 text-xs"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                          <SelectItem v-for="option in filterModeOptions" :key="option.value" :value="option.value">{{ t(option.labelKey) }}</SelectItem>
                                        </SelectContent>
                                      </Select>
                                      <template v-if="filterModeNeedsValue(formatterForeignKeyFilterMode)">
                                        <Input
                                          v-model="formatterForeignKeyFilterValue"
                                          class="h-8 text-xs"
                                          :class="filterModeUsesRange(formatterForeignKeyFilterMode) ? '' : 'col-span-2'"
                                          :placeholder="filterModeUsesList(formatterForeignKeyFilterMode) ? t('grid.filterBuilderValues') : filterModeUsesRange(formatterForeignKeyFilterMode) ? t('grid.filterBuilderRangeStart') : t('grid.filterBuilderValue')"
                                        />
                                        <Input v-if="filterModeUsesRange(formatterForeignKeyFilterMode)" v-model="formatterForeignKeyFilterEndValue" class="h-8 text-xs" :placeholder="t('grid.filterBuilderRangeEnd')" />
                                      </template>
                                    </div>
                                  </div>
                                </template>
                                <div class="text-[11px] leading-4 text-muted-foreground">{{ t("grid.formatterForeignKeyHint") }}</div>
                              </div>

                              <div v-else-if="formatterKind === 'custom-template'" class="space-y-2">
                                <div v-if="savedCustomFormatters.length" class="space-y-1.5">
                                  <div class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterSavedCustom") }}
                                  </div>
                                  <div class="flex items-center gap-1">
                                    <Select :model-value="formatterCustomId" @update:model-value="(value: any) => selectCustomFormatter(String(value))">
                                      <SelectTrigger class="h-8 min-w-0 flex-1 text-xs">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem :value="CUSTOM_FORMATTER_NEW">{{ t("grid.formatterNewCustom") }}</SelectItem>
                                        <SelectItem v-for="formatter in savedCustomFormatters" :key="formatter.id" :value="formatter.id">
                                          {{ formatter.name }}
                                        </SelectItem>
                                      </SelectContent>
                                    </Select>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon"
                                      class="h-8 w-8 shrink-0 text-destructive hover:text-destructive"
                                      :disabled="formatterCustomId === CUSTOM_FORMATTER_NEW"
                                      :title="t('grid.formatterDeleteCustom')"
                                      :aria-label="t('grid.formatterDeleteCustom')"
                                      @click.stop="requestDeleteCustomFormatter"
                                    >
                                      <Trash2 class="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                </div>
                                <label class="block space-y-1.5">
                                  <span class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterCustomName") }}
                                  </span>
                                  <input v-model="formatterCustomName" class="h-8 w-full rounded border bg-background px-2 text-xs outline-none focus:border-primary" :placeholder="t('grid.formatterCustomNamePlaceholder')" />
                                </label>
                                <label class="block space-y-1.5">
                                  <span class="text-xs font-medium text-muted-foreground">
                                    {{ t("grid.formatterCustomTemplateInput") }}
                                  </span>
                                  <input v-model="formatterCustomTemplate" autocapitalize="off" autocorrect="off" spellcheck="false" class="h-8 w-full rounded border bg-background px-2 font-mono text-xs outline-none focus:border-primary" placeholder="ID-${value}" />
                                </label>
                                <div class="text-[11px] leading-4 text-muted-foreground">
                                  {{ t("grid.formatterCustomTemplateHint") }}
                                </div>
                              </div>

                              <div class="space-y-1.5">
                                <div class="text-xs font-medium text-muted-foreground">
                                  {{ t("grid.formatterPreview") }}
                                </div>
                                <div class="max-h-40 overflow-auto rounded border bg-muted/20">
                                  <div v-for="row in formatterPreviewRows(col.actualColIdx)" :key="row.index" class="grid grid-cols-[2rem_minmax(0,1fr)_minmax(0,1fr)] gap-2 border-b px-2 py-1.5 text-[11px] last:border-b-0">
                                    <span class="text-muted-foreground">{{ row.index }}</span>
                                    <span class="truncate font-mono text-muted-foreground">{{ row.raw }}</span>
                                    <span class="truncate font-mono">{{ row.formatted }}</span>
                                  </div>
                                </div>
                              </div>
                            </div>

                            <div class="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/30 px-3 py-2">
                              <Button variant="ghost" size="sm" class="h-7 px-2 text-xs" :disabled="!columnHasFormatter(col.actualColIdx)" @click="clearColumnFormatter(col.actualColIdx)">
                                {{ t("grid.clearFormatter") }}
                              </Button>
                              <div class="flex items-center gap-2">
                                <Button variant="outline" size="sm" class="h-7 px-2 text-xs" @click="closeColumnFormatter">
                                  {{ t("dangerDialog.cancel") }}
                                </Button>
                                <Button size="sm" class="h-7 px-2 text-xs" :disabled="!formatterDraftIsSavable()" @click="saveColumnFormatter(col.actualColIdx)">
                                  {{ t("grid.saveFormatter") }}
                                </Button>
                              </div>
                            </div>
                          </PopoverContent>
                        </Popover>
                        <DataGridColumnFilterPopover
                          :open="localFilterOpenColumn === col.actualColIdx"
                          :compact-header-actions="compactColumnHeaderActions"
                          :can-use-server-filter="canUseServerColumnFilter"
                          :active="localFilterActive(col.actualColIdx)"
                          :server-mode-active="localFilterOpenColumn === col.actualColIdx && localFilterDraft?.mode === 'server'"
                          :panel-title="columnFilterPanelTitle(col.name)"
                          :search="localFilterSearch"
                          :popover-width="localFilterPopoverWidth"
                          :popover-offset-x="localFilterPopoverOffsetX"
                          :draft-mode="localFilterDraft?.mode"
                          :draft-values="localFilterDraft?.values"
                          :options="localFilterOptions"
                          :sort="localFilterSort"
                          @sort="toggleLocalFilterSort"
                          :all-options-count="localFilterAllOptions.length"
                          :can-apply-typed-value="canApplyTypedLocalFilterValue"
                          :typed-value="localFilterTypedValue"
                          :server-loading="serverFilterLoading"
                          :server-error="serverFilterError"
                          :server-limited="serverFilterLimited"
                          :server-value-limit="DATA_GRID_SERVER_COLUMN_FILTER_LIMIT"
                          @update:open="(value) => handleLocalFilterOpenChange(value, col.actualColIdx)"
                          @update:search="localFilterSearch = $event"
                          @resize-start="onLocalFilterResizeStart"
                          @toggle-all="toggleAllLocalFilterOptions"
                          @toggle-value="toggleLocalFilterValue"
                          @apply-typed-value="applyTypedLocalFilterValue"
                          @clear="() => clearLocalFilter(col.actualColIdx)"
                          @close="closeLocalFilter"
                          @apply="applyLocalFilter"
                          @open-server-filter="openLocalFilter(col.actualColIdx, 'server')"
                        />
                      </span>
                    </template>
                  </DataGridColumnHeader>
                  <div class="shrink-0" :style="{ width: `${horizontalColumnWindow.afterWidth}px` }" />
                  <div v-if="gridScrollbarGutter > 0" class="shrink-0 border-l border-border w-(--grid-scrollbar-gutter)" />
                </div>
              </div>

              <!-- Body wrapper: gives the vertical/horizontal scrollbars (absolutely
                   positioned) their own stacking context below the header, so their
                   `top`/`inset` offsets are measured from the body instead of from the
                   grid's outer relative container (which starts at the header row). -->
              <div class="data-grid-scroll-body relative min-h-0 flex-1 flex flex-col overflow-hidden" :class="{ 'has-vertical-scrollbar': hasGridVerticalOverflow }">
                <ConnectionWatermark v-if="watermark" v-bind="watermark" />
                <div v-if="!hasVisibleRows" class="relative min-h-0 flex-1">
                  <div class="data-grid-scroller h-full overflow-x-auto overflow-y-hidden overscroll-none" :class="{ 'is-scrolling': isScrolling }" @scroll="onScrollerScroll" @wheel="onDomGridWheel">
                    <div class="h-full min-h-[220px]" :style="{ width: 'max(100%, var(--total-w))' }" />
                  </div>
                  <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
                    <component :is="hasActiveFilter ? SearchX : Inbox" class="h-8 w-8 text-muted-foreground/50" aria-hidden="true" />
                    <div class="space-y-1">
                      <div class="text-sm font-medium text-foreground">
                        {{ emptyTitle }}
                      </div>
                      <div class="text-xs">{{ emptyDescription }}</div>
                    </div>
                  </div>
                </div>

                <div
                  v-else-if="useCanvasGridRows"
                  ref="scrollerRef"
                  class="data-grid-scroller canvas-grid-scroller flex-1 overflow-auto overscroll-none relative"
                  :class="{
                    'is-scrolling': isScrolling,
                    'has-horizontal-scrollbar': hasGridHorizontalOverflow,
                  }"
                  @scroll="onCanvasScroll"
                  @wheel="onCanvasWheel"
                >
                  <div
                    class="relative"
                    :style="{
                      width: `${totalWidth}px`,
                      height: `${canvasContentHeight}px`,
                    }"
                    @dblclick="onCanvasDblClick"
                  >
                    <canvas
                      ref="canvasRef"
                      class="canvas-grid-surface dbx-data-grid-font-family sticky left-0 top-0 z-0 block font-normal"
                      :style="{
                        width: `${canvasSurfaceWidth}px`,
                        height: `${canvasViewportHeight}px`,
                        display: canvasUsingBackSurface ? 'none' : '',
                      }"
                      @mousemove="onCanvasMouseMove"
                      @mouseleave="onCanvasMouseLeave"
                      @mousedown="onCanvasMouseDown"
                      @contextmenu="onCanvasContext"
                    />
                    <canvas
                      ref="canvasBackRef"
                      class="canvas-grid-surface dbx-data-grid-font-family sticky left-0 top-0 z-0 block font-normal"
                      :style="{
                        width: `${canvasSurfaceWidth}px`,
                        height: `${canvasViewportHeight}px`,
                        display: canvasUsingBackSurface ? '' : 'none',
                      }"
                      @mousemove="onCanvasMouseMove"
                      @mouseleave="onCanvasMouseLeave"
                      @mousedown="onCanvasMouseDown"
                      @contextmenu="onCanvasContext"
                    />
                    <div ref="canvasOverlayRef" class="canvas-grid-overlay dbx-data-grid-font-family sticky left-0 top-0 z-10 overflow-visible" :style="canvasOverlayStyle" @dblclick.stop>
                      <div v-if="canvasReadonlyTextCell" class="absolute pointer-events-auto z-20 tabular-nums" :style="canvasReadonlyTextCellStyle" @mousedown.stop @click.stop>
                        <DataGridReadonlyTextSelection :value="canvasReadonlyTextCell.value" :expanded="canvasReadonlyTextCell.expanded" @close="closeReadonlyCellTextSelection" @escape="escapeReadonlyCellTextSelection" />
                      </div>
                      <div v-if="canvasEditingCell" class="absolute pointer-events-auto z-20 tabular-nums" :style="canvasEditingCellStyle" @mousedown.stop @click.stop>
                        <TemporalCellEditor
                          v-if="temporalEditorConfigForColumn(canvasEditingCell.actualColIdx)"
                          v-model="editValue"
                          :kind="temporalEditorConfigForColumn(canvasEditingCell.actualColIdx)!.kind"
                          :fraction-precision="temporalEditorConfigForColumn(canvasEditingCell.actualColIdx)!.fractionPrecision"
                          :normalize-value="(value) => normalizeTemporalCellEditorValue(value, canvasEditingCell!.actualColIdx)"
                          @cancel="cancelEdit"
                          @commit="commitGridEdit"
                          @save="onTemporalCellEditorSave"
                        />
                        <EnumCellEditor
                          v-else-if="isBooleanGridCell(getRowItem(canvasEditingCell.rowId), canvasEditingCell.actualColIdx)"
                          v-model="booleanEditorModelValue"
                          :values="BOOLEAN_CELL_EDITOR_VALUES"
                          :display-values="booleanEditorDisplayValues"
                          :nullable="isBooleanGridColumnNullable(canvasEditingCell.actualColIdx)"
                          :initial-null="isGridCellInitialNull(canvasEditingCell.rowId, canvasEditingCell.actualColIdx)"
                          @cancel="cancelEdit"
                          @commit="commitBooleanGridEdit"
                        />
                        <EnumCellEditor
                          v-else-if="isEnumGridColumn(canvasEditingCell.actualColIdx)"
                          v-model="editValue"
                          :values="enumValuesForGridColumn(canvasEditingCell.actualColIdx)"
                          :nullable="isEnumGridColumnNullable(canvasEditingCell.actualColIdx)"
                          :initial-null="isGridCellInitialNull(canvasEditingCell.rowId, canvasEditingCell.actualColIdx)"
                          @cancel="cancelEdit"
                          @commit="commitGridEdit"
                        />
                        <textarea
                          v-else-if="cellUsesExpandedEditor(canvasEditingCell.rowId, canvasEditingCell.actualColIdx)"
                          v-model="editValue"
                          data-expanded-cell-editor="true"
                          rows="1"
                          :inputmode="cellEditInputModeForColumn(canvasEditingCell.actualColIdx)"
                          autocapitalize="off"
                          autocorrect="off"
                          spellcheck="false"
                          class="cell-edit-input cell-edit-input--expanded absolute left-0 top-0 min-h-full bg-background px-2.5 py-1 leading-[18px] outline-none z-10"
                          @blur="commitEditFromCellBlur"
                          @click.stop
                          @focus="onCellEditTextareaInput"
                          @input="onCellEditTextareaInput"
                          @compositionstart="cellEditCompositionActive = true"
                          @compositionend="cellEditCompositionActive = false"
                          @keydown.stop="onCellEditKeydown"
                          @paste.stop="onCellEditTextareaPaste"
                          @wheel.stop
                        />
                        <input
                          v-else
                          v-model="editValue"
                          :inputmode="cellEditInputModeForColumn(canvasEditingCell.actualColIdx)"
                          autocapitalize="off"
                          autocorrect="off"
                          spellcheck="false"
                          class="cell-edit-input absolute inset-0 bg-background border-2 border-primary px-2.5 py-0 leading-[calc(var(--dbx-table-row-height)-4px)] outline-none z-10"
                          @blur="commitEditFromCellBlur"
                          @click.stop
                          @input="onCellEditTextareaInput"
                          @compositionstart="cellEditCompositionActive = true"
                          @compositionend="cellEditCompositionActive = false"
                          @keydown.stop="onCellEditKeydown"
                          @paste.stop="onCellEditTextareaPaste"
                        />
                      </div>
                      <div v-if="canvasDetailButtonCell" class="canvas-grid-actions absolute pointer-events-auto z-20 flex -translate-y-1/2 items-center gap-1" :style="canvasDetailButtonStyle" @mouseenter="keepCanvasDetailHover" @mouseleave="clearCanvasDetailHover">
                        <LightDropdownMenu
                          v-if="canvasDetailButtonCell.canQuickDownload"
                          :items="binaryCellDownloadMenuItems"
                          :open="quickDownloadMenuOpenFor(canvasDetailButtonCell.rowIndex, canvasDetailButtonCell.actualColIdx)"
                          align="end"
                          content-class="w-44"
                          :match-trigger-width="false"
                          @update:open="(value: boolean) => handleQuickDownloadMenuOpenChange(value, canvasDetailButtonCell!.rowIndex, canvasDetailButtonCell!.actualColIdx)"
                          @select="(mode: string) => downloadCellBinaryValue(canvasDetailButtonCell!.rowIndex, canvasDetailButtonCell!.actualColIdx, mode as BinaryCellDownloadMode)"
                        >
                          <template #trigger="{ open, toggle }">
                            <button class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground" :title="t('grid.downloadBinaryValue')" :aria-expanded="open" @mousedown.stop @click.stop="toggle">
                              <Download class="h-3 w-3" />
                            </button>
                          </template>
                        </LightDropdownMenu>
                        <button
                          v-if="canvasDetailButtonCell.externalUrl"
                          class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
                          :title="t('grid.openUrl')"
                          :aria-label="t('grid.openUrl')"
                          @mousedown.stop
                          @click.stop="openCellExternalUrl(canvasDetailButtonCell.rowIndex, canvasDetailButtonCell.actualColIdx)"
                        >
                          <ExternalLink class="h-3 w-3" />
                        </button>
                        <button
                          v-if="canvasDetailButtonCell.foreignKey"
                          class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
                          :title="
                            t('grid.foreignKeyNavigate', {
                              table: canvasDetailButtonCell.foreignKey.ref_table,
                            })
                          "
                          @mousedown.stop
                          @click.stop="navigateToForeignKeyCell(canvasDetailButtonCell.rowIndex, canvasDetailButtonCell.actualColIdx)"
                        >
                          <ArrowUpRight class="h-3 w-3" />
                        </button>
                        <button
                          v-if="cellDetailButtonEnabled"
                          class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
                          :title="t('grid.cellDetails')"
                          @mousedown.stop
                          @click.stop="showCellDetailsForVisibleCell(canvasDetailButtonCell.rowIndex, canvasDetailButtonCell.visibleColIdx, canvasDetailButtonCell.actualColIdx)"
                        >
                          <Info class="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  </div>
                  <!-- Infinite scroll loading indicator for Canvas -->
                  <div v-if="infiniteScrollEnabled && infiniteScrollLoading" class="absolute bottom-0 left-0 right-0 flex items-center justify-center py-2 text-xs text-muted-foreground bg-background/80 backdrop-blur-sm z-10">
                    <Loader2 class="w-3 h-3 animate-spin mr-1" />
                    {{ t("grid.loadingMore") }}
                  </div>
                </div>

                <!-- Virtual scrolled rows -->
                <div v-else-if="hasVisibleRows" class="relative min-h-0 flex-1">
                  <RecycleScroller
                    ref="scrollerRef"
                    class="data-grid-scroller dbx-data-grid-font-family h-full overflow-x-auto overscroll-none"
                    :class="{
                      'data-grid-scroller--custom-row-padding': settingsStore.editorSettings.dataGridRowPadding !== 'auto',
                      'is-scrolling': isScrolling,
                      'has-horizontal-scrollbar': hasGridHorizontalOverflow,
                    }"
                    :items="domRowIds"
                    :item-size="gridRowHeight"
                    :buffer="600"
                    :skip-hover="true"
                    @scroll="onScrollerScroll"
                    @wheel="onDomGridWheel"
                  >
                    <template #default="{ item: rowId, index }">
                      <div
                        v-for="item in domRowAt(index, rowId)"
                        :key="item.id"
                        class="data-grid-row flex border-b border-border h-(--dbx-table-row-height) w-(--total-w)"
                        :class="{
                          'data-grid-row--deleted opacity-70': item.isDeleted,
                          'data-grid-row--new': item.isNew && !isRowActive(item.displayIndex),
                          'data-grid-row--draft': item.isDraft && !isRowActive(item.displayIndex),
                          'data-grid-row--striped': dataGridStripedRows && !item.isNew && !item.isDraft && !item.isDeleted && !isRowActive(item.displayIndex) && item.displayIndex % 2 === 1,
                          'active-row': isRowActive(item.displayIndex) && !item.isDeleted,
                          'crosshair-row': !!crosshairTarget?.rowCrosshair && crosshairTarget.rowIndex === item.displayIndex && !item.isDeleted,
                          'relative z-20 overflow-visible': editingCell?.rowId === item.id || readonlyTextCell?.rowId === item.id,
                        }"
                        :style="dataGridRowStyle(item)"
                        :data-row-index="item.displayIndex"
                      >
                        <div
                          class="data-grid-row-number w-(--row-num-w) shrink-0 px-2 py-1 border-r text-center select-none cursor-default sticky left-0 z-10"
                          :class="[
                            rowNumberStatusClass(item),
                            {
                              'data-grid-row-number--selected': isRowSelected(item.id),
                              'data-grid-row-number--in-selection': rowNumberShowsSelectionTint(item),
                            },
                          ]"
                          @mousedown="onRowNumberMouseDown(item, $event)"
                          @dblclick.stop="toggleTranspose(item.displayIndex)"
                          @contextmenu="onRowContext(item.id, item.displayIndex)"
                          :title="item.isNew && item.status === 'clean' ? t('grid.uncommittedBlankRow') : undefined"
                        >
                          {{ rowNumberText(item) }}
                        </div>
                        <div
                          class="shrink-0"
                          :style="{
                            width: `${horizontalColumnWindowBeforeWidth}px`,
                          }"
                        />
                        <div
                          v-for="col in renderedGridColumns"
                          :key="col.actualColIdx"
                          class="data-grid-cell group/cell shrink-0 px-3 py-1 border-r border-border whitespace-nowrap overflow-hidden text-ellipsis relative select-none inline-block items-center tabular-nums"
                          :style="[renderedColumnStyle(col.visibleColIdx), domCellColumnColorStyle(item, col.actualColIdx, col.visibleColIdx)]"
                          :class="[
                            gridCellTextColorClass(item, col.actualColIdx, col.visibleColIdx),
                            selectionFrameEdgeClass(item.displayIndex, col.visibleColIdx),
                            {
                              'data-grid-cell--frozen': col.visibleColIdx < frozenColumnCount,
                              'data-grid-cell--frozen-separator': frozenColumnCount > 0 && col.visibleColIdx === frozenColumnCount - 1,
                              'text-right': columnAligns[col.visibleColIdx] === 'right',
                              'bg-yellow-500/10 cell-dirty': item.isDirtyCol[col.actualColIdx],
                              'cell-selected': cellIsSelected(item.displayIndex, col.visibleColIdx) && !item.isDirtyCol[col.actualColIdx],
                              'cell-selected-dirty': cellIsSelected(item.displayIndex, col.visibleColIdx) && item.isDirtyCol[col.actualColIdx],
                              'cell-selected--single': !selectionUsesOuterFrame && selectionFrameKindForCell(item.displayIndex, col.visibleColIdx) === 'single' && cellIsSelected(item.displayIndex, col.visibleColIdx) && !item.isDirtyCol[col.actualColIdx],
                              'cell-selected--sparse': selectionFramesData.sparse && cellIsSelected(item.displayIndex, col.visibleColIdx) && !item.isDirtyCol[col.actualColIdx],
                              'cell-selected-dirty--sparse': selectionFramesData.sparse && cellIsSelected(item.displayIndex, col.visibleColIdx) && item.isDirtyCol[col.actualColIdx],
                              'row-cell-selected': rowCellsUseSelectionVisual(item.id) && !cellIsSelected(item.displayIndex, col.visibleColIdx) && !item.isDirtyCol[col.actualColIdx],
                              'row-cell-selected-dirty': rowCellsUseSelectionVisual(item.id) && !cellIsSelected(item.displayIndex, col.visibleColIdx) && item.isDirtyCol[col.actualColIdx],
                              'crosshair-column': !!crosshairTarget?.columnCrosshair && crosshairTarget.visibleColIdx === col.visibleColIdx && !item.isDeleted,
                              'cell-search-match': cellIsSearchMatch(item.displayIndex, col.actualColIdx),
                              'cell-current-search-match': cellIsCurrentMatch(item.displayIndex, col.actualColIdx),
                              'bg-amber-200/60 dark:bg-amber-500/25': cellIsDuplicateHighlight(item.displayIndex, col.actualColIdx),
                              'bg-sky-200/60 dark:bg-sky-500/25': cellIsNullHighlight(item.displayIndex, col.actualColIdx),
                              'bg-yellow-200/60 dark:bg-yellow-500/20': cellIsSearchMatch(item.displayIndex, col.actualColIdx),
                              'ring-2 ring-inset ring-yellow-500 bg-yellow-300/60 dark:bg-yellow-500/40': cellIsCurrentMatch(item.displayIndex, col.actualColIdx),
                              'tabular-nums': typeof item.data[col.actualColIdx] === 'number',
                              'cursor-text': !isScrolling && !canEditCellItem(item, col.actualColIdx),
                              'cursor-text hover:bg-gray-200 hover:text-foreground dark:hover:bg-gray-800': !isScrolling && canEditCellItem(item, col.actualColIdx) && !(booleanCellsUseCheckbox && isBooleanGridCell(item, col.actualColIdx) && item.data[col.actualColIdx] !== null),
                              'cursor-pointer hover:bg-gray-200 dark:hover:bg-gray-800': !isScrolling && booleanCellsUseCheckbox && isBooleanGridCell(item, col.actualColIdx) && item.data[col.actualColIdx] !== null && canEditCellItem(item, col.actualColIdx),
                              'line-through': item.isDeleted,
                              'overflow-visible z-20 border-r-transparent': (editingCell?.rowId === item.id && editingCell?.col === col.actualColIdx) || readonlyTextCellMatches(item.id, col.actualColIdx),
                              'overflow-hidden': !((editingCell?.rowId === item.id && editingCell?.col === col.actualColIdx) || readonlyTextCellMatches(item.id, col.actualColIdx)),
                            },
                          ]"
                          @mousedown="
                            prepareDataCellMouseDown(item, col.actualColIdx);
                            handleDataCellMousedown(item.displayIndex, col.visibleColIdx, item.id, $event);
                          "
                          @mouseenter="onCellMouseenter(item.displayIndex, col.visibleColIdx, col.actualColIdx, $event)"
                          @mouseleave="onCellMouseleave(item.displayIndex, col.actualColIdx)"
                          @dblclick="onDomCellDblClick(item, col.actualColIdx, $event)"
                          :data-visible-col-index="col.visibleColIdx"
                          @contextmenu="onCellContext(item.id, item.displayIndex, col.actualColIdx, col.visibleColIdx, $event)"
                        >
                          <template v-if="readonlyTextCellMatches(item.id, col.actualColIdx)">
                            <DataGridReadonlyTextSelection :value="readonlyTextCell!.value" :expanded="readonlyTextCell!.expanded" @close="closeReadonlyCellTextSelection" @escape="escapeReadonlyCellTextSelection" />
                          </template>
                          <template v-else-if="editingCell?.rowId === item.id && editingCell?.col === col.actualColIdx">
                            <TemporalCellEditor
                              v-if="temporalEditorConfigForColumn(col.actualColIdx)"
                              v-model="editValue"
                              :kind="temporalEditorConfigForColumn(col.actualColIdx)!.kind"
                              :fraction-precision="temporalEditorConfigForColumn(col.actualColIdx)!.fractionPrecision"
                              :normalize-value="(value) => normalizeTemporalCellEditorValue(value, col.actualColIdx)"
                              @cancel="cancelEdit"
                              @commit="commitGridEdit"
                              @save="onTemporalCellEditorSave"
                            />
                            <EnumCellEditor
                              v-else-if="isBooleanGridCell(item, col.actualColIdx)"
                              v-model="booleanEditorModelValue"
                              :values="BOOLEAN_CELL_EDITOR_VALUES"
                              :display-values="booleanEditorDisplayValues"
                              :nullable="isBooleanGridColumnNullable(col.actualColIdx)"
                              :initial-null="isGridCellInitialNull(item.id, col.actualColIdx)"
                              @cancel="cancelEdit"
                              @commit="commitBooleanGridEdit"
                            />
                            <EnumCellEditor
                              v-else-if="isEnumGridColumn(col.actualColIdx)"
                              v-model="editValue"
                              :values="enumValuesForGridColumn(col.actualColIdx)"
                              :nullable="isEnumGridColumnNullable(col.actualColIdx)"
                              :initial-null="isGridCellInitialNull(item.id, col.actualColIdx)"
                              @cancel="cancelEdit"
                              @commit="commitGridEdit"
                            />
                            <textarea
                              v-else-if="cellUsesExpandedEditor(item.id, col.actualColIdx)"
                              v-model="editValue"
                              data-expanded-cell-editor="true"
                              rows="1"
                              :inputmode="cellEditInputModeForColumn(col.actualColIdx)"
                              autocapitalize="off"
                              autocorrect="off"
                              spellcheck="false"
                              class="cell-edit-input cell-edit-input--expanded absolute left-0 top-0 min-h-full bg-background px-2.5 py-1 leading-[18px] outline-none z-10"
                              @blur="commitEditFromCellBlur"
                              @click.stop
                              @focus="onCellEditTextareaInput"
                              @input="onCellEditTextareaInput"
                              @compositionstart="cellEditCompositionActive = true"
                              @compositionend="cellEditCompositionActive = false"
                              @keydown.stop="onCellEditKeydown"
                              @paste.stop="onCellEditTextareaPaste"
                              @wheel.stop
                            />
                            <input
                              v-else
                              v-model="editValue"
                              :inputmode="cellEditInputModeForColumn(col.actualColIdx)"
                              autocapitalize="off"
                              autocorrect="off"
                              spellcheck="false"
                              class="cell-edit-input absolute inset-0 bg-background border-2 border-primary px-2.5 py-0 leading-[calc(var(--dbx-table-row-height)-4px)] outline-none z-10"
                              @blur="commitEditFromCellBlur"
                              @click.stop
                              @input="onCellEditTextareaInput"
                              @compositionstart="cellEditCompositionActive = true"
                              @compositionend="cellEditCompositionActive = false"
                              @keydown.stop="onCellEditKeydown"
                              @paste.stop="onCellEditTextareaPaste"
                            />
                          </template>
                          <template v-else-if="booleanCellsUseCheckbox && isBooleanGridCell(item, col.actualColIdx) && item.data[col.actualColIdx] !== null && canEditCellItem(item, col.actualColIdx)">
                            <div class="flex h-full items-center justify-center">
                              <input
                                type="checkbox"
                                class="h-3.5 w-3.5 rounded border-border/70 bg-background text-primary focus:ring-0"
                                :checked="booleanCellChecked(item.data[col.actualColIdx])"
                                :disabled="!canEditCellItem(item, col.actualColIdx)"
                                @mousedown.stop
                                @click.stop="cycleBooleanGridCell(item, col.actualColIdx, $event)"
                              />
                            </div>
                          </template>
                          <template v-else-if="booleanCellsUseCheckbox && isBooleanGridCell(item, col.actualColIdx) && item.data[col.actualColIdx] === null && canEditCellItem(item, col.actualColIdx)">
                            <span class="italic text-muted-foreground cursor-pointer select-none" @click.stop="cycleBooleanGridCell(item, col.actualColIdx, $event)">{{
                              firstLineCellDisplayValue(newRowCellPlaceholder(item, col.actualColIdx) ?? formatCellCached(item.data[col.actualColIdx], col.actualColIdx), flatteningMultiLineEnabled)
                            }}</span>
                          </template>
                          <template v-else>
                            <template v-if="newRowCellPlaceholder(item, col.actualColIdx)">
                              <span class="text-muted-foreground/70 italic">{{ firstLineCellDisplayValue(newRowCellPlaceholder(item, col.actualColIdx) ?? "", flatteningMultiLineEnabled) }}</span>
                            </template>
                            <template v-else>{{ gridCellDisplayValue(formatGridItemCell(item, col.actualColIdx), flatteningMultiLineEnabled, showWhitespaceEnabled) }}</template>
                            <div v-if="cellDetailButtonVisible(item.displayIndex, col.actualColIdx)" class="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1">
                              <LightDropdownMenu
                                v-if="canQuickDownloadCellValue(item.displayIndex, col.actualColIdx)"
                                :items="binaryCellDownloadMenuItems"
                                :open="quickDownloadMenuOpenFor(item.displayIndex, col.actualColIdx)"
                                align="end"
                                content-class="w-44"
                                :match-trigger-width="false"
                                @update:open="(value: boolean) => handleQuickDownloadMenuOpenChange(value, item.displayIndex, col.actualColIdx)"
                                @select="(mode: string) => downloadCellBinaryValue(item.displayIndex, col.actualColIdx, mode as BinaryCellDownloadMode)"
                              >
                                <template #trigger="{ open, toggle }">
                                  <button class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground" :title="t('grid.downloadBinaryValue')" :aria-expanded="open" @mousedown.stop @click.stop="toggle">
                                    <Download class="h-3 w-3" />
                                  </button>
                                </template>
                              </LightDropdownMenu>
                              <button
                                v-if="canOpenCellExternalUrl(item.displayIndex, col.actualColIdx)"
                                class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
                                :title="t('grid.openUrl')"
                                :aria-label="t('grid.openUrl')"
                                @mousedown.stop
                                @click.stop="openCellExternalUrl(item.displayIndex, col.actualColIdx)"
                              >
                                <ExternalLink class="h-3 w-3" />
                              </button>
                              <button
                                v-if="cellDetailButtonEnabled"
                                class="flex h-5 w-5 items-center justify-center rounded bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground"
                                :title="t('grid.cellDetails')"
                                @mousedown.stop
                                @click.stop="showCellDetailsForVisibleCell(item.displayIndex, col.visibleColIdx, col.actualColIdx)"
                              >
                                <Info class="h-3 w-3" />
                              </button>
                            </div>
                          </template>
                        </div>
                        <div
                          class="shrink-0"
                          :style="{
                            width: `${horizontalColumnWindow.afterWidth}px`,
                          }"
                        />
                      </div>
                    </template>
                  </RecycleScroller>
                  <div v-if="domSelectionDragOverlayStyle" class="data-grid-selection-drag-overlay pointer-events-none absolute z-20" :style="domSelectionDragOverlayStyle" />
                </div>
                <!-- Infinite scroll loading indicator for RecycleScroller -->
                <div v-if="infiniteScrollEnabled && infiniteScrollLoading && !gridSurfaceBusy" class="flex items-center justify-center py-2 text-xs text-muted-foreground">
                  <Loader2 class="w-3 h-3 animate-spin mr-1" />
                  {{ t("grid.loadingMore") }}
                </div>
                <div v-if="hasGridHorizontalOverflow" ref="gridHorizontalScrollbarTrackRef" class="data-grid-horizontal-scrollbar" @pointerdown="startGridHorizontalScrollbarDrag">
                  <div ref="gridHorizontalScrollbarThumbRef" class="data-grid-horizontal-scrollbar__thumb" />
                </div>
                <div v-if="hasGridVerticalOverflow" ref="gridVerticalScrollbarTrackRef" class="data-grid-vertical-scrollbar" @pointerdown="startGridVerticalScrollbarDrag">
                  <div ref="gridVerticalScrollbarThumbRef" class="data-grid-vertical-scrollbar__thumb" />
                </div>
                <div v-if="gridSurfaceBusy && !rowPreparationProgress" class="absolute inset-0 z-20 flex items-center justify-center" :class="pageJumpProgress ? 'bg-background/35 backdrop-blur-[1px]' : 'bg-background/50'">
                  <DataGridBusyOverlay :elapsed-ms="loadingElapsed" :page-jump-progress="pageJumpProgress" :show-cancel="showCancel" :cancelling="cancelling" :cancel-disabled="cancelDisabled" @cancel="emit('cancel')" />
                </div>
              </div>
            </template>
          </div>
          <!-- Column lookup panel -->
          <div v-if="goToColumnOpen" data-column-lookup-panel class="column-lookup-panel relative col-start-2 row-start-1 z-30 flex min-w-0 max-w-full flex-col overflow-hidden border-l bg-background shadow-lg" :class="{ 'row-span-2': cellDetailPanelIsBottom }" @keydown="onGoToColumnKeydown">
            <div class="flex items-center gap-2 px-3 py-1.5 border-b shrink-0 bg-muted/20 h-9">
              <Columns3 class="w-3.5 h-3.5 text-muted-foreground" />
              <span class="text-xs font-medium flex-1 truncate">{{ t("grid.goToColumn") }}</span>
              <Button variant="ghost" size="icon" class="h-5 w-5" :class="{ 'bg-accent text-primary': goToColumnPanelPinned }" :title="goToColumnPanelPinned ? t('grid.unpinGoToColumn') : t('grid.pinGoToColumn')" @click="toggleGoToColumnPanelPinned">
                <Pin class="w-3 h-3" :class="{ 'fill-current': goToColumnPanelPinned }" />
              </Button>
              <Button variant="ghost" size="icon" class="h-5 w-5" :title="t('common.close')" @click="goToColumnOpen = false">
                <X class="w-3 h-3" />
              </Button>
            </div>
            <div class="relative m-2 shrink-0">
              <Search class="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                ref="goToColumnSearchInput"
                v-model="goToColumnSearch"
                data-column-lookup-search
                @compositionstart="goToColumnComposition = 'composing'"
                @compositionend="finishGoToColumnComposition"
                @blur="finishGoToColumnComposition()"
                @keydown="onGoToColumnInputKeydown"
                @keyup="goToColumnCommit = undefined"
                :placeholder="t('grid.searchColumn')"
                :aria-label="t('grid.searchColumn')"
                class="h-8 w-full rounded-md border bg-transparent pl-7 pr-28 text-xs outline-none focus-visible:border-ring/50 focus-visible:ring-1 focus-visible:ring-ring/25"
              />
              <DropdownMenu>
                <DropdownMenuTrigger as-child>
                  <button
                    type="button"
                    class="absolute right-7 top-1/2 inline-flex -translate-y-1/2 items-center gap-0.5 rounded px-1 text-[10px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                    :title="goToColumnMatchMode === 'exact' ? t('grid.useFuzzyColumnSearch') : t('grid.useExactColumnSearch')"
                    :aria-label="goToColumnMatchMode === 'exact' ? t('grid.useFuzzyColumnSearch') : t('grid.useExactColumnSearch')"
                    @keydown.capture="handleGridFindShortcut"
                    @keydown.stop
                  >
                    {{ goToColumnMatchMode === "exact" ? t("grid.exactColumnSearch") : t("grid.fuzzyColumnSearch") }}
                    <ChevronDown class="h-3 w-3" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" class="!w-auto !min-w-0 whitespace-nowrap">
                  <DropdownMenuItem class="justify-between gap-2 text-xs" @select="goToColumnMatchMode = 'fuzzy'">
                    {{ t("grid.fuzzyColumnSearch") }}
                    <Check v-if="goToColumnMatchMode === 'fuzzy'" class="h-3 w-3" />
                  </DropdownMenuItem>
                  <DropdownMenuItem class="justify-between gap-2 text-xs" @select="goToColumnMatchMode = 'exact'">
                    {{ t("grid.exactColumnSearch") }}
                    <Check v-if="goToColumnMatchMode === 'exact'" class="h-3 w-3" />
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <button v-if="goToColumnSearch" type="button" class="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" @click="goToColumnSearch = ''">
                <X class="h-3.5 w-3.5" />
              </button>
            </div>
            <div ref="goToColumnListRef" class="mx-2 mb-2 min-h-0 flex-1 overflow-auto rounded border">
              <button
                v-for="(column, index) in filteredGoToColumns"
                :key="column.index"
                type="button"
                :class="[
                  'grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none',
                  index === goToColumnSelectedIndex ? 'bg-accent text-accent-foreground' : '',
                ]"
                @pointerenter="goToColumnSelectedIndex = index"
                @click="scrollToColumn(column.index)"
                @contextmenu="onContextMenu($event, [{ label: t('grid.copyColumnName'), action: () => void copyText(column.name), icon: Copy }])"
              >
                <span class="min-w-0 truncate">{{ column.name }}</span>
                <span class="shrink-0 font-mono text-[10px] text-muted-foreground">#{{ column.index + 1 }}</span>
                <span v-if="column.comment" class="col-span-2 min-w-0 truncate text-[11px] leading-4 text-muted-foreground" :title="column.comment">{{ column.comment }}</span>
              </button>
              <div v-if="!filteredGoToColumns.length" class="px-2 py-3 text-center text-xs text-muted-foreground">{{ t("grid.noColumnsFound") }}</div>
            </div>
          </div>
          <!-- Table Info Drawer -->
          <div
            v-if="showTableInfo"
            data-native-clipboard
            data-table-info-drawer
            class="table-info-drawer relative row-start-1 border-l flex flex-col bg-background min-w-0 max-w-full"
            :class="['col-start-3', { 'row-span-2': cellDetailPanelIsBottom }, { 'ddl-drawer-resizing': isResizingDdl }]"
            :style="ddlDrawerStyle"
            @contextmenu="onDrawerContextMenu"
          >
            <div class="absolute left-0 top-0 bottom-0 z-20 w-1.5 -translate-x-1/2 cursor-col-resize" @mousedown.prevent="onDdlResizeStart" />
            <div ref="tableInfoHeaderRef" class="table-info-header flex min-w-0 items-center gap-2 px-3 py-1.5 border-b shrink-0 bg-muted/20 h-9 overflow-hidden" :class="{ 'table-info-header--compact': tableInfoActionLabelsCompact }">
              <TableProperties class="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
              <span class="table-info-title min-w-0 flex-1 truncate text-xs font-medium">{{ tableMeta?.tableName }}</span>
              <div v-if="activeTableInfoTab === 'ddl'" class="table-info-actions flex min-w-0 shrink-0 items-center gap-1">
                <Button variant="ghost" size="sm" class="table-info-action-button h-6 px-2 text-xs" :disabled="ddlLoading || !!ddlError || !ddlContent" :title="t('grid.copyDdl')" :aria-label="t('grid.copyDdl')" @click="copyDdl">
                  <Copy class="w-3 h-3" />
                  <span class="table-info-action-label">{{ t("grid.copyDdl") }}</span>
                </Button>
                <Button variant="ghost" size="sm" class="table-info-action-button h-6 px-2 text-xs" :class="{ 'bg-accent': settingsStore.editorSettings.tableDdlWordWrap }" :title="t('settings.wordWrap')" :aria-label="t('settings.wordWrap')" @click="toggleDdlWrap">
                  <WrapText class="w-3 h-3" />
                  <span class="table-info-action-label">{{ t("settings.wordWrap") }}</span>
                </Button>
              </div>
              <div v-else-if="activeTableInfoTab === 'indexes' && canManageMongoIndexes" class="table-info-actions flex min-w-0 shrink-0 items-center gap-1">
                <Button variant="ghost" size="sm" class="table-info-action-button h-6 px-2 text-xs text-destructive hover:text-destructive" :disabled="indexesLoading || dropAllMongoIndexesLoading || droppableMongoIndexes.length === 0" @click="requestDropAllMongoIndexes">
                  <Trash2 class="w-3 h-3" />
                  <span class="table-info-action-label">{{ t("contextMenu.dropAllIndexes") }}</span>
                </Button>
              </div>
              <Button v-if="canOpenTableStructureEditor" variant="ghost" size="sm" class="table-info-action-button h-6 px-2 text-xs" :title="t('contextMenu.editStructure')" :aria-label="t('contextMenu.editStructure')" @click="openTableStructureEditor(activeTableInfoTab)">
                <PencilRuler class="w-3 h-3" />
                <span class="table-info-action-label">{{ t("contextMenu.editStructure") }}</span>
              </Button>
              <Button
                v-if="canPinTableInfo"
                variant="ghost"
                size="icon"
                class="h-5 w-5"
                :class="{ 'bg-accent text-primary': tableInfoDrawerPinned }"
                :title="tableInfoDrawerPinned ? t('grid.unpinTableInfo') : t('grid.pinTableInfo')"
                :aria-label="tableInfoDrawerPinned ? t('grid.unpinTableInfo') : t('grid.pinTableInfo')"
                :aria-pressed="tableInfoDrawerPinned"
                @click="toggleTableInfoDrawerPinned"
              >
                <Pin class="w-3 h-3" :class="{ 'fill-current': tableInfoDrawerPinned }" />
              </Button>
              <Button variant="ghost" size="icon" class="h-5 w-5" @click="showTableInfo = false">
                <X class="w-3 h-3" />
              </Button>
            </div>
            <div v-if="canShowTableOwner" class="flex h-7 min-w-0 shrink-0 items-center gap-1.5 border-b bg-background px-3 text-[11px] text-muted-foreground">
              <Loader2 v-if="tableOwnerLoading" class="h-3 w-3 shrink-0 animate-spin" />
              <UserRound v-else class="h-3 w-3 shrink-0" />
              <span class="shrink-0">{{ t("grid.tableOwner") }}</span>
              <span v-if="tableOwner" class="min-w-0 truncate font-mono text-foreground" :title="tableOwner">{{ tableOwner }}</span>
              <span v-else-if="tableOwnerError" class="min-w-0 truncate text-destructive" :title="tableOwnerError">{{ t("grid.tableOwnerUnavailable") }}</span>
              <span v-else class="text-muted-foreground">-</span>
            </div>
            <div class="grid border-b bg-background shrink-0" :style="tableInfoTabListStyle">
              <button
                v-for="tab in tableInfoTabs"
                :key="tab.id"
                class="h-9 min-w-0 px-1.5 text-[11px] border-b-2 transition-colors"
                :class="activeTableInfoTab === tab.id ? 'border-primary bg-gray-300/80 text-foreground dark:bg-gray-700/80' : 'border-transparent text-muted-foreground hover:bg-gray-200 hover:text-foreground dark:hover:bg-gray-800/50'"
                :title="tab.label"
                @click="selectTableInfoTab(tab.id)"
              >
                <component :is="tab.icon" class="mx-auto h-3.5 w-3.5" />
                <span class="block truncate">{{ tab.label }}</span>
              </button>
            </div>

            <div v-if="activeTableInfoTab !== 'relations'" class="px-2 py-1.5 border-b shrink-0 bg-background">
              <div class="flex min-w-0 items-center gap-1">
                <div class="relative min-w-0 flex-1">
                  <Search class="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                  <input v-model="searchQuery" data-table-info-search :placeholder="t('grid.tableInfoSearch')" class="w-full h-7 pl-7 pr-6 text-xs bg-muted/50 rounded border border-border focus:outline-none focus:border-primary/50" @keydown="onTableInfoSearchKeydown" />
                  <button v-if="searchQuery" type="button" class="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" @click="searchQuery = ''">
                    <X class="w-3 h-3" />
                  </button>
                </div>
                <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0" :disabled="activeTableInfoLoading" :title="t('structureEditor.refresh')" :aria-label="t('structureEditor.refresh')" @click="refreshActiveTableInfo">
                  <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': activeTableInfoLoading }" />
                </Button>
                <template v-if="activeTableInfoTab === 'ddl'">
                  <span class="w-9 shrink-0 text-center text-[11px] tabular-nums text-muted-foreground">
                    {{ searchQuery ? (ddlSearchMatchCount > 0 ? `${ddlSearchMatchIndex + 1}/${ddlSearchMatchCount}` : "0") : "" }}
                  </span>
                  <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0" :title="t('editor.search.prevMatch')" :aria-label="t('editor.search.prevMatch')" :disabled="ddlSearchMatchCount === 0" @click="navigateDdlSearch(-1)">
                    <ChevronUp class="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0" :title="t('editor.search.nextMatch')" :aria-label="t('editor.search.nextMatch')" :disabled="ddlSearchMatchCount === 0" @click="navigateDdlSearch(1)">
                    <ChevronDown class="h-3.5 w-3.5" />
                  </Button>
                </template>
              </div>
            </div>

            <ObjectDependenciesPanel v-if="activeTableInfoTab === 'relations'" :target="tableDependencyTarget" v-model:section="tableRelationsSection" :include-source="false" @view-sql="viewRelationSql" @open-object="(context, target) => emit('openDependencyObject', context, target)" />
            <DataGridTableInfoPanels
              v-else-if="activeTableInfoTab !== 'ddl'"
              :active-tab="activeTableInfoTab"
              :search-query="searchQuery"
              :table-name="props.tableMeta?.tableName ?? ''"
              :table-schema="props.tableMeta?.schema ?? ''"
              :database="props.database ?? ''"
              :table-owner="tableOwner"
              :overview-stats="tableOverviewStats"
              :overview-comment="tableOverviewComment"
              :overview-loading="tableOverviewLoading"
              :columns="filteredColumns"
              :columns-loading="tableInfoColumnsLoading"
              :indexes="filteredIndexes"
              :indexes-loading="indexesLoading"
              :indexes-error="indexesError"
              :can-manage-mongo-indexes="canManageMongoIndexes"
              :foreign-keys="filteredForeignKeys"
              :foreign-keys-loading="foreignKeysLoading"
              :foreign-keys-error="foreignKeysError"
              :triggers="filteredTriggers"
              :triggers-loading="triggersLoading"
              :triggers-error="triggersError"
              :constraints="filteredConstraints"
              :constraints-loading="constraintsLoading"
              :constraints-error="constraintsError"
              :partitioning="partitioning"
              :partitions-loading="partitioningLoading"
              :partitions-error="partitioningError"
              :layout="dorisLayout"
              :layout-loading="dorisLayoutLoading"
              :layout-error="dorisLayoutError"
              :is-protected-mongo-index="isProtectedMongoIndex"
              :format-column-type="tableInfoColumnType"
              @table-info-column-click="onTableInfoColumnClick"
              @scroll-to-table-info-column="scrollToTableInfoColumn"
              @request-drop-mongo-index="requestDropMongoIndex"
            />

            <template v-else-if="activeTableInfoTab === 'ddl' && !ddlLoading">
              <DdlStorageToggle :database-type="resolvedDatabaseType" class="border-b px-3 py-2" :preferences="ddlPreferences" @update:preferences="ddlPreferences = $event" />
              <pre
                ref="ddlPreRef"
                data-native-clipboard
                tabindex="0"
                class="flex-1 min-w-0 text-xs dbx-editor-font-family p-3 overflow-auto ddl-code leading-5 select-text outline-none"
                :class="settingsStore.editorSettings.tableDdlWordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'"
                v-html="highlightedDdlContent"
                @keydown="onDdlKeydown"
              ></pre>
            </template>
            <div v-else class="flex-1 flex items-center justify-center">
              <Loader2 class="w-4 h-4 animate-spin text-muted-foreground" />
            </div>
          </div>
          <!-- Cell Detail Drawer -->
          <div
            v-if="cellDetailPanelActive && (cellDetailPanelPinned || activeCellDetail)"
            data-cell-detail-panel
            class="relative flex flex-col bg-background min-w-0"
            :class="[cellDetailPanelIsBottom ? 'col-start-1 row-start-2 border-t' : 'col-start-4 row-start-1 border-l', { 'detail-drawer-resizing': isResizingDetail }]"
            :style="detailPanelStyle"
            @contextmenu="onDrawerContextMenu"
          >
            <div v-if="!cellDetailPanelIsBottom" class="absolute left-0 top-0 bottom-0 z-20 w-1.5 -translate-x-1/2 cursor-col-resize hover:bg-primary/30" @mousedown.prevent="onDetailResizeStart" />
            <div v-else class="data-grid-detail-resize-handle data-grid-detail-resize-handle--bottom absolute left-0 right-0 top-0 z-20 h-2 -translate-y-1/2 cursor-row-resize" @mousedown.prevent="onDetailResizeStart" />
            <Tabs v-model="activeCellDetailTab" class="min-w-0 flex-1 min-h-0 gap-0">
              <DataGridCellDetailHeader
                :metadata-collapsed="cellDetailMetadataCollapsed"
                :panel-is-bottom="cellDetailPanelIsBottom"
                :panel-pinned="cellDetailPanelPinned"
                :no-active-cell="!activeCellDetail"
                :active-tabs="activeCellDetailTabs"
                @toggle-metadata="toggleCellDetailMetadataCollapsed"
                @toggle-layout="toggleCellDetailPanelLayout"
                @toggle-pin="togglePinnedCellDetailPanel"
                @open-cell-details="openActiveCellDetailDialog"
                @open-row-details="openActiveRowDetailDialog"
                @open-column-details="openActiveColumnDetailDialog"
                @close="dismissCellDetailPanel"
              />

              <DataGridCellDetailPanel
                v-if="activeCellDetail"
                ref="cellDetailPanelRef"
                v-model:value="detailEditValue"
                :detail="activeCellDetail"
                :panel-pinned="cellDetailPanelPinned"
                :panel-is-bottom="cellDetailPanelIsBottom"
                :metadata-collapsed="cellDetailMetadataCollapsed"
                :value-fills-height="sideDetailValueFillsHeight"
                :editing="isEditingDetail"
                :editor-style="sideDetailEditorStyle"
                :temporal-editor-config="detailTemporalEditorConfig"
                :side-json-view="sideDetailJsonView"
                :show-compact-json="showCompactDetailJson"
                :can-compact-json="canCompactDetailJson"
                :show-compare-json="showDetailJsonCompare"
                :can-compare-json="canCompareDetailJson"
                :type-color-class="typeColorClass"
                :can-download-binary-value="canDownloadDetailBinaryValue"
                :download-binary-value="downloadDetailBinaryValue"
                :can-import-binary-value="canImportDetailBinaryValue"
                :import-binary-value="importDetailBinaryValue"
                :open-image-preview="openImagePreview"
                :can-copy-sql-condition="canCopyPreparedDetailSqlCondition"
                :can-revert="activeCellDetailCanRevert"
                :revert-disabled="isSaving || isConditionalUpdateActive"
                :database-type="resolvedDatabaseType"
                @start-edit="startDetailEdit"
                @format-json="formatDetailJsonDraft"
                @compact-json="compactDetailJson"
                @compare-json="openDetailJsonCompare"
                @toggle-formatted="toggleCellDetailJsonFormatted"
                @copy-value="copyDetailCurrentValue"
                @commit="commitDetailEdit"
                @cancel="cancelDetailEdit"
                @close="escapeCellDetails"
                @save="onTemporalCellEditorSave"
                @set-null="setDetailNull"
                @revert-cell="restoreDetailOriginalValue"
                @copy-column-name="copyDetailColumnName"
                @copy-sql-condition="copyDetailSqlCondition"
              />
              <p v-else class="p-3 text-xs text-muted-foreground">{{ t("grid.cellDetailSelectCell") }}</p>
              <DataGridCellDetailHexViewer v-if="activeCellDetailTabs.includes('hexViewer')" :rows="activeBinaryHexRows" :byte-count="activeBinaryHexByteCount" />
              <DataGridCellDetailForeignKey v-if="activeCellDetailTabs.includes('foreignKey') && detailCell" :preview="foreignKeyRowPreview" @open="navigateToForeignKeyCell(detailCell.rowIndex, detailCell.col)" />

              <TabsContent v-if="activeCellDetailTabs.includes('valueEditor')" value="valueEditor" class="m-0 min-h-0 min-w-0 flex-1 flex flex-col p-3 text-xs">
                <div :style="detailTransformOpen ? { display: 'none' } : null" class="min-w-0 flex min-h-0 flex-1 flex-col">
                  <TemporalCellEditor
                    v-if="detailTemporalEditorConfig"
                    v-model="detailEditValue"
                    :kind="detailTemporalEditorConfig.kind"
                    :fraction-precision="detailTemporalEditorConfig.fractionPrecision"
                    variant="inline"
                    @cancel="cancelValueEditorEdit"
                    @commit="commitValueEditorEdit"
                    @save="onTemporalCellEditorSave"
                  />
                  <div v-else ref="valueEditorContainer" data-cell-detail-editor-root class="min-h-0 min-w-0 flex-1 w-full rounded border overflow-auto" />
                </div>
                <div class="min-w-0 flex flex-wrap gap-1 mt-2 shrink-0">
                  <DataGridValueTransform
                    v-if="activeCellDetail && !isBinaryCellColumnType(activeCellDetail.type)"
                    v-model:open="detailTransformOpen"
                    :source="isEditingDetail && !((activeCellDetail.isNull ?? activeCellDetail.value === null) && detailEditValue === detailEditOriginalValue) ? detailEditValue : null"
                    :identity="`${activeCellDetail.rowId}:${activeCellDetail.colIndex}:${activeCellDetailTab}`"
                    :incomplete="activeCellDetail.isSourceTruncated"
                    :unsafe-number="typeof activeCellDetail.value === 'number' && Number.isInteger(activeCellDetail.value) && !Number.isSafeInteger(activeCellDetail.value) && detailEditValue === activeCellDetail.rawValue"
                    :column="activeCellDetail.column"
                    :row-number="activeCellDetail.rowNumber"
                  />
                  <DropdownMenu v-if="activeCellDetail?.isEditable">
                    <DropdownMenuTrigger as-child>
                      <Button variant="outline" size="sm" class="h-6 gap-1 text-xs" @mousedown.prevent>
                        <WandSparkles class="h-3 w-3" />
                        {{ t("grid.generateValue") }}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" class="w-auto min-w-44 whitespace-nowrap">
                      <DropdownMenuItem @click="applyGeneratedDetailValue('empty')">{{ t("grid.generateEmptyString") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('null')">{{ t("grid.generateNull") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('datetime')">{{ t("grid.generateCurrentDatetime") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('datetime-ms')">{{ t("grid.generateCurrentDatetimeMilliseconds") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('date')">{{ t("grid.generateCurrentDate") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('timestamp-seconds')">{{ t("grid.generateCurrentTimestampSeconds") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('timestamp-ms')">{{ t("grid.generateCurrentTimestampMilliseconds") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('uuid')">{{ t("grid.generateUuidV4") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('uuid-v7')">{{ t("grid.generateUuidV7") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('uuid-compact')">{{ t("grid.generateUuidV4Compact") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('uuid-v7-compact')">{{ t("grid.generateUuidV7Compact") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="applyGeneratedDetailValue('snowflake')">{{ t("grid.generateSnowflakeId") }}</DropdownMenuItem>
                      <DropdownMenuItem @click="openGenerateIncrementDialog('detail')">{{ t("grid.generateIncrementId") }}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Button v-if="activeValueEditorActions.includes('formatJson')" variant="outline" size="sm" class="h-6 text-xs" @mousedown.prevent @click="formatValueEditorJson">
                    {{ t("grid.formatJson") }}
                  </Button>
                  <Button v-if="activeValueEditorActions.includes('compactJson')" variant="outline" size="sm" class="h-6 text-xs" @mousedown.prevent @click="compactDetailJson">
                    {{ t("grid.compactJson") }}
                  </Button>
                  <Button v-if="showDetailJsonCompare" variant="outline" size="sm" class="h-6 text-xs" :disabled="!canCompareDetailJson" @mousedown.prevent @click="openDetailJsonCompare">
                    {{ t("grid.compareJson") }}
                  </Button>
                  <Button v-if="activeValueEditorActions.includes('setNull')" variant="outline" size="sm" class="h-6 text-xs" @mousedown.prevent @click="setValueEditorNull">
                    {{ t("grid.setNull") }}
                  </Button>
                  <Button v-if="activeValueEditorActions.includes('restoreOriginal')" variant="outline" size="sm" class="h-6 text-xs" @mousedown.prevent @click="restoreDetailOriginalValue">
                    {{ t("grid.restoreOriginalValue") }}
                  </Button>
                </div>
              </TabsContent>
            </Tabs>
          </div>
          <DataGridMongoJsonPreview
            v-if="mongoJsonPreviewOpen"
            v-model:scope="mongoJsonPreviewScope"
            :text="mongoJsonPreviewText"
            :uses-code-editor="mongoJsonPreviewUsesCodeEditor"
            :panel-style="mongoJsonPreviewStyle"
            :resizing="isResizingMongoJsonPreview"
            @copy="copyMongoJsonPreview"
            @close="closeMongoJsonPreview"
            @resize-start="onMongoJsonPreviewResizeStart"
            @context-menu="onDrawerContextMenu"
          />
        </div>
      </div>
    </CustomContextMenu>
    <MenuPreferencesDialog
      v-if="cellMenuPreferencesOpen"
      v-model:open="cellMenuPreferencesOpen"
      :title="t('menuCustomization.gridTitle')"
      :description="t('menuCustomization.gridDescription')"
      :model="cellMenuPreferenceModel"
      :preferences="settingsStore.editorSettings.cellMenuPreferences"
      :group-label="t('common.more')"
      :save-preferences="saveCellMenuPreferences"
    />
    <QueryLoadingState v-if="!hasData && loading" class="flex-1 min-h-0" />
    <div v-else-if="!hasData" class="flex-1 flex items-center justify-center text-muted-foreground text-sm">
      {{ t("grid.querySuccess") }}
    </div>

    <!-- Error bar -->
    <div role="status" aria-atomic="true" class="shrink-0">
      <ErrorBanner v-if="paginationErrorMessage" :message="paginationErrorMessage" />
    </div>
    <ErrorBanner v-if="queryControlError" variant="card" :title="t('grid.queryError')" :message="queryControlError" copy-mode="label" dismissible @dismiss="queryControlError = ''" />
    <ErrorBanner v-if="saveError" variant="card" :title="t('grid.saveErrorTitle')" :message="saveError" copy-mode="label" dismissible @dismiss="saveError = ''" />

    <!-- Bottom status bar -->
    <div v-if="!isErrorResult" data-grid-status-bar class="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t bg-muted/30 px-3 py-1 text-xs text-muted-foreground" :class="{ 'relative max-sm:pt-7': selectedColumnInfo }">
      <div class="flex min-w-max shrink-0 items-center gap-2">
        <span v-if="hasData" class="shrink-0">
          {{
            t(showTruncationWarning ? "grid.loadedRows" : "grid.totalRows", {
              count: result.rows.length,
            })
          }}
          <button
            v-if="showRerunTotalCountAction && !(totalRowCountBusy && !manualTotalRowCountLoading)"
            type="button"
            class="text-muted-foreground/70 underline underline-offset-2 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
            :disabled="manualTotalRowCountLoading"
            :aria-busy="manualTotalRowCountLoading ? 'true' : undefined"
            :title="manualTotalRowCountLoading ? t('grid.totalRowCountLoading') : t('grid.calculateTotalRows')"
            @click="calculateTotalRowCount"
          >
            {{ t(totalRowCountLabelKey, { count: displayedTotalRowCount }) }}
          </button>
          <span v-else-if="typeof displayedTotalRowCount === 'number' && displayedTotalRowCount >= 0" class="text-muted-foreground/70">{{ t(totalRowCountLabelKey, { count: displayedTotalRowCount }) }}</span>
          <span v-if="totalRowCountBusy && !(showRerunTotalCountAction && manualTotalRowCountLoading)" class="text-muted-foreground/70">
            {{ t("grid.totalRowCountLoading") }}
          </span>
          <button v-else-if="showExactTotalCountAction" type="button" class="text-muted-foreground/70 underline underline-offset-2 hover:text-foreground disabled:pointer-events-none" :disabled="manualTotalRowCountLoading" @click="calculateTotalRowCount">
            {{ t("grid.calculateTotalRowsInline") }}
          </button>
        </span>
        <span v-if="hasData" data-grid-column-count class="shrink-0">{{ t("grid.columnsCount", { count: result.columns.length }) }}</span>
        <span v-if="showTruncationWarning" class="shrink-0 text-amber-500 text-xs">(truncated)</span>
        <span v-if="!hasData" class="shrink-0">{{ t("grid.rowsAffected", { count: result.affected_rows }) }}</span>
        <QueryTimingDetails v-if="isResultsContext" :result="result" :render-ms="resultViewUpdateMs" />
        <span v-else class="shrink-0">{{ formatQueryDuration(result.execution_time_ms) }}</span>

        <template v-if="effectiveEditable && hasDataGridSaveTarget">
          <span v-if="hasPendingChanges" class="shrink-0 text-foreground">
            {{ t("grid.pendingChanges", { count: pendingChangeCount }) }}
          </span>
        </template>
      </div>

      <div class="min-w-0 flex-1">
        <div v-if="selectedColumnInfo" data-grid-column-info class="min-w-0 max-w-full truncate select-text max-sm:absolute max-sm:left-3 max-sm:right-3 max-sm:top-1" :title="selectedColumnInfo">
          {{ selectedColumnInfo }}
        </div>
        <div v-else-if="settingsStore.editorSettings.showDataGridStatusSql && sqlOneLiner" class="flex min-w-0 max-w-full items-center gap-1 overflow-hidden">
          <CustomContextMenu :items="statusSqlContextMenuItems" v-slot="{ onContextMenu }">
            <Tooltip :open="statusSqlTooltipOpen" @update:open="updateStatusSqlTooltipOpen">
              <TooltipTrigger as-child>
                <button type="button" class="block min-w-0 max-w-full truncate text-left cursor-pointer hover:text-foreground" data-result-sql :aria-label="t(context === 'table-data' ? 'grid.viewQuerySql' : 'grid.copyQuerySql')" @click="viewStatusSql" @contextmenu="onContextMenu">
                  <span v-if="result.sqlPage">{{ t("grid.currentPageSql") }}: </span>
                  {{ sqlOneLiner }}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" class="max-w-md">
                <div v-if="result.sqlPage" class="mb-1 font-medium">{{ t("grid.currentPageSql") }}</div>
                <pre class="text-xs font-mono whitespace-pre-wrap">{{ userFacingSql }}</pre>
                <p v-if="result.sqlPage?.probe" class="mt-2 text-xs">{{ t("grid.pageProbeDescription", { count: result.sqlPage.executedLimit }) }}</p>
                <template v-if="actualExecutionSql && actualExecutionSql.trim() !== userFacingSql.trim()">
                  <div class="mt-3 mb-1 font-medium">{{ t("grid.actualExecutionSql") }}</div>
                  <pre class="max-h-48 overflow-auto text-xs font-mono whitespace-pre-wrap">{{ actualExecutionSql }}</pre>
                </template>
              </TooltipContent>
            </Tooltip>
          </CustomContextMenu>
          <Button v-if="context === 'table-data'" variant="ghost" size="icon" class="h-6 w-6 shrink-0" :aria-label="t('grid.copyQuerySql')" :title="t('grid.copyQuerySql')" @click="copyUserFacingSql"><Copy class="h-3 w-3" /></Button>
        </div>
      </div>
      <DataGridPagination
        v-model:custom-page-size-input="customPageSizeInput"
        class="ml-auto max-w-full shrink-0 flex-wrap"
        :pagination-enabled="paginationEnabled && !paginationBlocked"
        :selection-summary="selectionSummary"
        :selection-summary-sum-text="selectionSummarySumText"
        :selection-summary-average-text="selectionSummaryAverageText"
        :selection-summary-median-text="selectionSummaryMedianText"
        :selection-summary-min-text="selectionSummaryMinText"
        :selection-summary-max-text="selectionSummaryMaxText"
        :selection-summary-count="selectionSummary?.numericCount ?? 0"
        :selection-summary-distinct-count="selectionSummary?.distinctCount ?? 0"
        :selection-summary-pending="isSelectingCells"
        :loading="gridPaginationBusy || infiniteScrollLoading"
        :infinite-scroll-enabled="infiniteScrollEnabled"
        :infinite-scroll-all-loaded="infiniteScrollAllLoaded"
        :load-all-rows-active="loadAllRowsActive"
        :load-all-rows-enabled="loadAllRowsEnabled && !(context === 'results' && hasResultToolbarActionsSlot && settingsStore.editorSettings.dataGridLoadAllInToolbar)"
        :can-load-all-rows="result.rows.length > 0 && !loadAllWouldDiscardEdits"
        :can-export="result.columns.length > 0 && !(context === 'results' && hasResultToolbarActionsSlot && settingsStore.editorSettings.dataGridExportInToolbar)"
        :page-size="pageSize"
        :effective-page-size="effectivePageSize"
        :query-result-max-rows="resultsQueryResultMaxRows"
        :active-query-result-max-rows="resultsActiveQueryResultMaxRows"
        :default-page-size="defaultPageSize"
        :allow-table-page-size-default="!!tablePageSizeScope"
        :has-table-page-size-default="tableDefaultPageSize !== undefined"
        :page-size-menu-items="pageSizeMenuItems"
        :export-menu-items="exportMenuItems"
        :export-warning="exportWarning"
        :export-all-results-hint="exportAllResultsHint"
        :current-page="currentPage"
        :max-page="maximumPage"
        :can-go-next-page="infiniteScrollEnabled ? canAppendNextPage : canGoNextPage"
        :can-jump-last-page="canJumpLastPage"
        @select-page-size="selectPageSizeMenuItem"
        @apply-custom-page-size="applyCustomPageSize"
        @apply-custom-page-size-and-set-default="applyCustomPageSizeAndSetDefault"
        @apply-custom-page-size-and-save-for-table="applyCustomPageSizeAndSaveForTable"
        @reset-table-page-size-default="resetTableDefaultPageSize"
        @first-page="firstPage"
        @previous-page="prevPage"
        @next-page="infiniteScrollEnabled ? infiniteScrollNextPage() : nextPage()"
        @jump-page="jumpPage"
        @last-page="lastPage"
        @load-all-rows="loadAllRowsAndGoToLast"
        @select-export="selectExportMenuItem"
        @copy-selection-summary="copyText"
      />
    </div>

    <DataGridCellDetailDialog
      v-if="cellDetailDialogMounted"
      v-model:open="cellDetailDialogOpen"
      :detail="dialogCellDetail"
      :type-color-class="typeColorClass"
      :open-image-preview="openImagePreview"
      :copy-text="copyText"
      :can-download-binary-value="canDownloadDetailBinaryValue"
      :download-binary-value="downloadDetailBinaryValue"
      :can-import-binary-value="canImportDetailBinaryValue"
      :import-binary-value="importDetailBinaryValue"
      :database-type="resolvedDatabaseType"
      :plugin-decode-request="cellDetailPluginDecodeRequest"
      @edit="openDialogCellInSidePanel"
    />

    <DataGridCellDetailTextPreview
      v-if="binaryTextPreviewDetail"
      :open="true"
      hide-trigger
      :identity="`${binaryTextPreviewDetail.rowId}:${binaryTextPreviewDetail.colIndex}`"
      :value="binaryTextPreviewDetail.value"
      :column-type="binaryTextPreviewDetail.type"
      :database-type="resolvedDatabaseType"
      :incomplete="binaryTextPreviewDetail.isSourceTruncated"
      @update:open="!$event && (binaryTextPreviewDetail = null)"
    />

    <DataGridValueDiffDialog v-if="detailValueDiffSnapshot" v-model:open="detailValueDiffOpen" :snapshot="detailValueDiffSnapshot" />

    <DataGridDetailDialogs
      v-if="detailDialogsMounted"
      v-model:row-open="rowDetailDialogOpen"
      v-model:column-open="columnDetailDialogOpen"
      :row-detail="rowDetail"
      :column-detail="columnDetail"
      :can-preview-row-json="context === 'table-data' && !usesMongoDocumentGridValues"
      :database-type="resolvedDatabaseType"
      :type-color-class="typeColorClass"
      @navigate-row="navigateRowDetail"
      @navigate-column="navigateColumnDetail"
      :open-image-preview="openImagePreview"
      :copy-row-detail-field-value="copyRowDetailFieldValue"
      :copy-column-detail-field-value="copyColumnDetailFieldValue"
      :copy-row-detail-json="copyRowDetailJson"
      :copy-row-detail-tsv="copyRowDetailTsv"
      :copy-column-detail-json="copyColumnDetailJson"
      :copy-column-detail-tsv="copyColumnDetailTsv"
      :copy-column-detail-column-name="copyColumnDetailColumnName"
    />

    <DataGridBulkEditDialog
      v-if="bulkEditDialogMounted"
      v-model:open="bulkEditDialogOpen"
      v-model:value="bulkEditValue"
      v-model:scope="bulkEditScope"
      v-model:condition-source="conditionalBulkEditConditionSource"
      v-model:where-input="conditionalBulkEditWhereInput"
      :selected-cell-count="selectedCellCount"
      :conditional-available="!!conditionalBulkEditTarget"
      :conditional-column="conditionalBulkEditTarget?.columnName"
      :current-where="conditionalBulkEditCurrentWhereInput"
      :conditional-count="conditionalBulkEditMatchCount"
      :conditional-count-loading="conditionalBulkEditMatchCountLoading"
      :conditional-count-error="conditionalBulkEditMatchCountError"
      :conditional-count-stale="conditionalBulkEditMatchCountStale"
      @apply="applyBulkEditValue"
      @preview-count="previewConditionalBulkEditMatchCount"
    >
      <template #condition-builder>
        <div class="space-y-2">
          <DataGridFilterBuilder
            :rules="conditionalBulkEditRules"
            :columns="filterBuilderColumnOptions"
            :filtered-columns="filteredConditionalBulkEditColumns"
            :mode-options="filterModeOptions"
            :column-search="conditionalBulkEditColumnSearch"
            :show-header="false"
            :show-footer="false"
            layout="panel"
            @add="addConditionalBulkEditRule"
            @remove="conditionalBulkEditFilterBuilder.removeRule($event)"
            @move="(id, targetIndex) => conditionalBulkEditFilterBuilder.moveRule(id, targetIndex)"
            @update-rule="(id, patch) => conditionalBulkEditFilterBuilder.updateRule(id, patch)"
            @update:column-search="conditionalBulkEditColumnSearch = $event"
            @custom-mode-order="openFilterModeOrderDialog"
          />
          <Button variant="outline" size="sm" :disabled="!filterBuilderColumnOptions.length" @click="addConditionalBulkEditRule">{{ t("grid.filterBuilderAddRule") }}</Button>
        </div>
      </template>
    </DataGridBulkEditDialog>
    <DataGridResultStatisticsDialog v-if="resultStatisticsOpen && canShowResultStatistics" v-model:open="resultStatisticsOpen" :result="props.result" :column-indexes="statisticsColumnIndexes" :column-types="allColumnTypes" :column-kinds="allColumnTypeVisualKinds" />
    <DataGridInsertRowsDialog v-if="insertRowsDialogMounted" v-model:open="insertRowsDialogOpen" :can-place-at-selection="canPlaceInsertAtSelection" :initial-position="insertPosition" :max-rows="availableInsertRows" @insert="insertRows" />
    <Dialog :open="rowPreparationProgress !== null" @update:open="onRowPreparationOpenChange">
      <DialogContent data-grid-row-preparation class="sm:max-w-[420px]" :show-close-button="false" @interact-outside.prevent>
        <DialogHeader>
          <DialogTitle>{{ t(rowPreparationProgress?.phase === "parsing" ? "grid.insertRowsParsing" : "grid.insertRowsPreparing") }}</DialogTitle>
        </DialogHeader>
        <div v-if="rowPreparationProgress" class="space-y-2">
          <p class="text-sm tabular-nums" aria-live="polite">
            {{ rowPreparationProgress.phase === "parsing" ? `${Math.floor((rowPreparationProgress.completed / Math.max(1, rowPreparationProgress.total)) * 100)}%` : t("grid.insertRowsProgress", { current: rowPreparationProgress.completed, total: rowPreparationProgress.total }) }}
          </p>
          <div
            class="h-1.5 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            :aria-label="t(rowPreparationProgress.phase === 'parsing' ? 'grid.insertRowsParsing' : 'grid.insertRowsPreparing')"
            :aria-valuemin="0"
            :aria-valuemax="rowPreparationProgress.total"
            :aria-valuenow="rowPreparationProgress.completed"
          >
            <div class="h-full bg-primary" :style="{ width: `${(rowPreparationProgress.completed / rowPreparationProgress.total) * 100}%` }" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="cancelRowPreparation"><X class="h-4 w-4" />{{ t("dangerDialog.cancel") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <DataGridExtractorDialog
      v-model:open="extractorConfigOpen"
      mode="configure"
      :preference="selectedCopyPreference"
      :single-column-format="settingsStore.editorSettings.dataGridSmartSingleColumnFormat"
      :multi-column-format="settingsStore.editorSettings.dataGridSmartMultiColumnFormat"
      :source-table-name="props.tableMeta?.tableName"
      :database-type="props.databaseType"
      :visible-copy-extractors="settingsStore.editorSettings.dataGridVisibleCopyExtractors"
      :options="settingsStore.editorSettings.dataGridExtractorOptions"
      :items="copyPreferenceMenuItems"
      :visible-items="visibleCopyExtractorItems"
      :preview="previewWithPreference"
      @save="saveExtractorConfiguration"
    />
    <DataGridExtractorDialog
      v-model:open="advancedCopyOpen"
      mode="copy"
      :preference="selectedCopyPreference"
      :source-table-name="props.tableMeta?.tableName"
      :database-type="props.databaseType"
      :visible-copy-extractors="settingsStore.editorSettings.dataGridVisibleCopyExtractors"
      :options="settingsStore.editorSettings.dataGridExtractorOptions"
      :items="copyPreferenceMenuItems"
      :visible-items="visibleCopyExtractorItems"
      :preview="previewAdvancedCopy"
      :preview-session-key="advancedCopyGeneration"
      :can-copy="canCopySelectionWithPreference"
      :copy="copyAdvancedFormat"
    />
    <DataGridCopyColumnNamesDialog v-if="copyColumnNamesDialogMounted" v-model:open="copyColumnNamesDialogOpen" :column-names="copyColumnNamesDialogColumns" :database-type="resolvedDatabaseType" :column-comments="columnCommentMap" @copy="copyText" />
    <GridSnapshotDialog v-model:open="gridSnapshotOpen" :source="gridSnapshotSource" />
    <DataGridFilterModeOrderDialog v-model:open="filterModeOrderDialogOpen" :database-type="resolvedDatabaseType" :options="supportedFilterModeOptions" />

    <Dialog v-model:open="confirmColumnOrderOpen">
      <DialogContent class="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{{ t("grid.confirmColumnOrderTitle") }}</DialogTitle>
          <DialogDescription>{{ t("grid.confirmColumnOrderDescription") }}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" @click="confirmColumnOrderOpen = false">{{ t("common.cancel") }}</Button>
          <Button @click="confirmColumnOrder">{{ t("common.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="esDeepPageJumpConfirmOpen">
      <DialogContent class="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle class="flex items-center gap-2 text-amber-600 dark:text-amber-400">
            <AlertTriangle class="h-5 w-5" />
            {{ t("grid.esDeepPageJumpConfirmTitle") }}
          </DialogTitle>
        </DialogHeader>
        <p class="py-3 text-sm leading-6 text-muted-foreground">
          {{
            t("grid.esDeepPageJumpConfirmMessage", {
              page: pendingEsDeepPageJump?.targetPage,
              requests: pendingEsDeepPageJump?.requestCount,
            })
          }}
        </p>
        <DialogFooter>
          <Button variant="outline" @click="esDeepPageJumpConfirmOpen = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button @click="confirmEsDeepPageJump">{{ t("grid.esDeepPageJumpContinue") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="loadAllRowsConfirmOpen">
      <DialogContent class="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle class="flex items-center gap-2 text-amber-600 dark:text-amber-400">
            <AlertTriangle class="h-5 w-5" />
            {{ t("grid.loadAllRowsConfirmTitle") }}
          </DialogTitle>
        </DialogHeader>
        <p class="py-3 text-sm leading-6 text-muted-foreground">
          {{ t("grid.loadAllRowsConfirmMessage", { count: pendingLoadAllRows?.remaining ?? 0 }) }}
        </p>
        <DialogFooter>
          <Button variant="outline" @click="loadAllRowsConfirmOpen = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button @click="confirmLoadAllRows">{{ t("grid.loadAllRowsContinue") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="generateIncrementDialogOpen">
      <DialogContent class="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{{ t("grid.generateIncrementId") }}</DialogTitle>
        </DialogHeader>
        <div class="space-y-3">
          <p class="text-sm text-muted-foreground">
            {{
              t("grid.generateSequenceDescription", {
                count: generateIncrementTarget === "detail" ? 1 : editableSelectionCells().length,
              })
            }}
          </p>
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-foreground">{{ t("grid.generateStartValue") }}</label>
            <Input v-model="generateIncrementStartValue" inputmode="numeric" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="1" @keydown.enter.prevent="applyGenerateIncrementValue" />
          </div>
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-foreground">{{ t("grid.generatePadLength") }}</label>
            <Input v-model="generateIncrementPadLength" inputmode="numeric" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" :placeholder="t('grid.generatePadLengthPlaceholder')" @keydown.enter.prevent="applyGenerateIncrementValue" />
          </div>
          <div class="grid grid-cols-2 gap-2">
            <div class="space-y-1.5">
              <label class="text-xs font-medium text-foreground">{{ t("grid.generatePrefix") }}</label>
              <Input v-model="generateIncrementPrefix" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" :placeholder="t('grid.generatePrefixPlaceholder')" @keydown.enter.prevent="applyGenerateIncrementValue" />
            </div>
            <div class="space-y-1.5">
              <label class="text-xs font-medium text-foreground">{{ t("grid.generateSuffix") }}</label>
              <Input v-model="generateIncrementSuffix" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" :placeholder="t('grid.generateSuffixPlaceholder')" @keydown.enter.prevent="applyGenerateIncrementValue" />
            </div>
          </div>
          <div v-if="generateIncrementPreview" class="rounded-md border bg-muted/50 p-2.5 text-xs">
            <span class="font-medium text-muted-foreground">{{ t("grid.generatePreview") }}: </span>
            <span class="font-mono select-all">{{ generateIncrementPreview }}</span>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="generateIncrementDialogOpen = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button @click="applyGenerateIncrementValue">{{ t("grid.applyBulkEdit") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- SQL Preview panel for pending data changes -->
    <Dialog v-if="sqlPreviewMode === 'dialog'" open @update:open="(open) => !open && closeSqlPreview()">
      <DialogContent tabindex="-1" class="h-[75vh] max-w-5xl grid-rows-[minmax(0,1fr)] gap-0 p-0" :show-close-button="false" @open-auto-focus.prevent="($event.target as HTMLElement | null)?.focus()">
        <DialogTitle class="sr-only">{{ t(previewLabelKey) }}</DialogTitle>
        <SqlPreviewPanel v-bind="sqlPreviewPanelProps" />
      </DialogContent>
    </Dialog>
    <div v-else-if="sqlPreviewMode === 'panel'" class="relative shrink-0 border-t" :style="{ height: `${sqlPreviewHeight}px` }">
      <div
        class="absolute inset-x-0 top-0 z-10 h-2 -translate-y-1/2 cursor-row-resize touch-none hover:bg-primary/30 active:bg-primary/50"
        role="separator"
        aria-orientation="horizontal"
        :aria-label="t('grid.resizeSqlPreview')"
        :title="t('grid.resizeSqlPreview')"
        @pointerdown.prevent="onSqlPreviewResizeStart"
      />
      <SqlPreviewPanel v-bind="sqlPreviewPanelProps" />
    </div>

    <DangerConfirmDialog
      v-model:open="formatterCustomDeleteOpen"
      :title="t('grid.formatterDeleteCustom')"
      :message="t('grid.formatterDeleteCustomMessage', { name: formatterCustomDeleteName })"
      :confirm-label="t('grid.formatterDeleteCustom')"
      :loading="formatterCustomDeleteLoading"
      :close-on-confirm="false"
      @confirm="confirmDeleteCustomFormatter"
    />
    <DangerConfirmDialog
      v-model:open="conditionalBulkEditConfirmOpen"
      :title="t('grid.conditionalBulkEditConfirmTitle')"
      :message="t('grid.conditionalBulkEditConfirmMessage')"
      :sql="conditionalBulkEditStatement"
      :confirm-label="t('grid.conditionalBulkEditConfirm')"
      :close-on-confirm="false"
      @confirm="confirmConditionalBulkEdit"
    />
    <div v-if="isConditionalUpdateActive" class="absolute inset-0 z-50 flex items-center justify-center bg-background/75 backdrop-blur-[1px]">
      <QueryLoadingState class="p-6" :show-cancel="true" :cancelling="conditionalUpdateExecution?.cancelling" @cancel="cancelRunningConditionalBulkEdit" />
    </div>
    <DangerConfirmDialog
      v-model:open="showDropColumnConfirm"
      :title="pendingDropColumnNames.length > 1 ? t('grid.deleteColumns', { count: pendingDropColumnNames.length }) : t('grid.deleteColumn')"
      :message="dropColumnConfirmMessage"
      :sql="dropColumnPreviewSql"
      :confirm-label="pendingDropColumnNames.length > 1 ? t('grid.deleteColumns', { count: pendingDropColumnNames.length }) : t('grid.deleteColumn')"
      :confirm-disabled="pendingDropColumnStatements.length === 0"
      :loading="dropColumnLoading"
      :close-on-confirm="false"
      @confirm="confirmDropColumns"
    />
    <DangerConfirmDialog
      v-model:open="showDeleteRowConfirm"
      :message="
        pendingDeleteRowIds.length > 1
          ? t('dangerDialog.deleteRowsMessage', {
              count: pendingDeleteRowIds.length,
            })
          : t('dangerDialog.deleteRowMessage')
      "
      :details="deleteRowDetails"
      :confirm-label="pendingDeleteRowIds.length > 1 ? t('grid.deleteRows', { count: pendingDeleteRowIds.length }) : t('grid.deleteRow')"
      :close-on-confirm="false"
      @confirm="confirmDeleteRow"
    />
    <DangerConfirmDialog
      v-model:open="showDropMongoIndexConfirm"
      :title="t('contextMenu.confirmDropIndexTitle')"
      :message="dropMongoIndexConfirmMessage"
      :details="dropMongoIndexPreview"
      :confirm-label="t('contextMenu.dropIndex')"
      :loading="dropMongoIndexLoading"
      :close-on-confirm="false"
      @confirm="confirmDropMongoIndex"
    />
    <DangerConfirmDialog
      v-model:open="showDropAllMongoIndexesConfirm"
      :title="t('contextMenu.dropAllIndexes')"
      :message="dropAllMongoIndexesConfirmMessage"
      :details-text="dropAllMongoIndexesConfirmDetails"
      :sql="dropAllMongoIndexesPreview"
      :confirm-label="t('contextMenu.dropAllIndexes')"
      :loading="dropAllMongoIndexesLoading"
      :close-on-confirm="false"
      @confirm="confirmDropAllMongoIndexes"
    />
    <!-- Specialized non-transactional saves are reviewed here first. Cancel (or closing)
         denies the request and keeps the pending rows staged. -->
    <DangerConfirmDialog v-model:open="saveConfirmOpen" :title="saveConfirmTitle" :message="saveConfirmMessage" :details-text="saveConfirmDetails" :sql="saveConfirmSql" :confirm-label="saveConfirmLabel" :close-on-confirm="false" @confirm="confirmDataGridSave" />
    <ImagePreviewDialog v-if="imagePreviewMounted" v-model:open="imagePreviewOpen" :src="imagePreviewSrc" :title="imagePreviewTitle" />
    <component v-if="previewDialogOpen && previewDialogConfig" :is="previewDialogConfig.component" v-model:open="previewDialogOpen" v-bind="previewDialogConfig.props" />
    <ExportProgressDialog
      v-if="exportProgressDialogMounted"
      v-model:open="exportProgressDialog"
      v-bind="exportProgressState"
      :connection-id="connectionId"
      :disable-cancel="!exportCancelHandler"
      :can-minimize="exportCanMinimize"
      @cancel="cancelActiveExport"
      @minimize="exportProgressDialog = false"
      @change-query-timeout="changeExportQueryTimeout"
    />
    <Teleport to="body">
      <div
        v-if="resultCellHoverPreview"
        data-result-cell-hover-preview
        role="tooltip"
        class="pointer-events-none fixed z-[70] w-max max-w-[min(20rem,calc(100vw-16px))] max-h-[min(12rem,calc(50vh-24px))] overflow-hidden rounded-md border bg-popover px-3 py-2 text-xs whitespace-pre-wrap break-all text-popover-foreground shadow-md"
        :style="resultCellHoverPreview.style"
      >
        {{ resultCellHoverPreview.text }}
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .data-grid-bulk-save-bar {
    animation: data-grid-bulk-save-slide 1.15s ease-in-out infinite;
  }
}

@keyframes data-grid-bulk-save-slide {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(250%);
  }
}

@reference "../../styles/globals.css";

[data-grid-root] {
  --data-grid-background: var(--background-solid, var(--background));
  --data-grid-row-muted-bg: rgb(240, 240, 240);
  --data-grid-row-new-bg: rgb(231, 248, 242);
  --data-grid-row-deleted-bg: rgb(255, 244, 244);
  --data-grid-cell-active-bg: rgb(219, 234, 254);
  --data-grid-cell-crosshair-row-bg: rgb(174, 195, 224);
  --data-grid-cell-crosshair-col-bg: rgb(142, 170, 210);
  --data-grid-cell-dirty-bg: rgb(255, 248, 230);
  --data-grid-cell-selected-bg: rgb(179, 208, 254);
  --data-grid-cell-selected-single-bg: rgb(191, 219, 254);
  --data-grid-cell-selected-dirty-bg: rgb(235, 224, 184);
  --data-grid-cell-selected-border: rgb(37, 99, 235);
  --data-grid-cell-hover-bg: rgb(245, 245, 245);
  --data-grid-cell-search-bg: rgb(253, 245, 184);
  --data-grid-cell-current-search-bg: rgba(253, 224, 71, 0.52);
  --data-grid-cell-current-search-border: rgba(234, 179, 8, 0.82);
  --data-grid-row-number-default-bg: rgb(255, 255, 255);
  --data-grid-row-number-new-bg: rgb(219, 244, 233);
  --data-grid-row-number-edited-bg: rgb(253, 241, 219);
  --data-grid-row-number-deleted-bg: rgb(255, 244, 244);
  --data-grid-row-number-active-bg: rgb(219, 234, 254);
  --data-grid-row-number-selected-bg: rgb(191, 219, 254);
  --data-grid-vertical-scrollbar-width: var(--dbx-workspace-scrollbar-size);
  background-color: var(--data-grid-background);
}

[data-grid-root].data-grid--has-save-error {
  --data-grid-cell-dirty-bg: rgb(250, 212, 216) !important;
  --data-grid-cell-selected-dirty-bg: rgb(240, 192, 198) !important;
}

[data-grid-root].data-grid--dark,
:global(.dark) [data-grid-root] {
  --data-grid-row-muted-bg: rgb(40, 40, 43);
  --data-grid-row-new-bg: rgb(19, 37, 33);
  --data-grid-row-deleted-bg: rgb(55, 31, 32);
  --data-grid-cell-active-bg: rgb(27, 46, 70);
  --data-grid-cell-crosshair-row-bg: rgb(75, 84, 98);
  --data-grid-cell-crosshair-col-bg: rgb(98, 111, 130);
  --data-grid-cell-dirty-bg: rgb(94, 75, 26);
  --data-grid-cell-selected-bg: rgb(30, 64, 100);
  --data-grid-cell-selected-single-bg: rgb(30, 64, 96);
  --data-grid-cell-selected-dirty-bg: rgb(76, 66, 38);
  --data-grid-cell-selected-border: rgb(96, 165, 250);
  --data-grid-cell-hover-bg: rgb(46, 47, 51);
  --data-grid-cell-search-bg: rgb(72, 57, 8);
  --data-grid-cell-current-search-bg: rgb(116, 87, 0);
  --data-grid-cell-current-search-border: rgb(239, 177, 0);
  --data-grid-row-number-default-bg: rgb(35, 37, 42);
  --data-grid-row-number-new-bg: rgb(33, 45, 40);
  --data-grid-row-number-edited-bg: rgb(48, 41, 28);
  --data-grid-row-number-deleted-bg: rgb(55, 31, 32);
  --data-grid-row-number-active-bg: rgb(27, 46, 70);
  --data-grid-row-number-selected-bg: rgb(30, 64, 96);
  background-color: var(--data-grid-background);
}

[data-grid-root].data-grid--dark.data-grid--has-save-error,
:global(.dark) [data-grid-root].data-grid--has-save-error {
  --data-grid-cell-dirty-bg: rgb(94, 56, 57) !important;
  --data-grid-cell-selected-dirty-bg: rgb(114, 66, 67) !important;
}

@supports (background: color-mix(in oklab, white 50%, transparent)) {
  [data-grid-root] {
    --data-grid-row-muted-bg: color-mix(in oklab, var(--muted) 99%, var(--foreground));
    --data-grid-row-new-bg: color-mix(in oklab, rgb(16 185 129) 10%, var(--background));
    --data-grid-row-deleted-bg: color-mix(in oklab, var(--destructive) 5%, transparent);
    --data-grid-cell-dirty-bg: color-mix(in oklab, rgb(240 177 0) 10%, transparent);
    --data-grid-cell-crosshair-row-bg: color-mix(in srgb, var(--primary) 34%, var(--background));
    --data-grid-cell-crosshair-col-bg: color-mix(in srgb, var(--primary) 50%, var(--background));
    --data-grid-cell-selected-bg: color-mix(in oklab, rgb(59 130 246) 28%, var(--background));
    --data-grid-cell-selected-single-bg: color-mix(in oklab, rgb(59 130 246) 30%, var(--background));
    --data-grid-cell-selected-dirty-bg: color-mix(in oklab, rgb(234 181 50) 30%, color-mix(in oklab, rgb(59 130 246) 18%, var(--background)));
    --data-grid-cell-selected-border: color-mix(in oklab, rgb(37 99 235) 75%, transparent);
    --data-grid-cell-hover-bg: color-mix(in oklab, var(--accent) 50%, transparent);
    --data-grid-row-number-new-bg: color-mix(in oklab, rgb(16 185 129) 15%, var(--background));
    --data-grid-row-number-edited-bg: color-mix(in oklab, rgb(245 158 11) 15%, var(--background));
    --data-grid-row-number-deleted-bg: color-mix(in oklab, var(--destructive) 15%, var(--background));
    --data-grid-row-number-selected-bg: color-mix(in oklab, rgb(59 130 246) 30%, var(--background));
  }
  [data-grid-root].data-grid--dark,
  :global(.dark) [data-grid-root] {
    --data-grid-cell-crosshair-row-bg: color-mix(in srgb, var(--primary) 34%, var(--background));
    --data-grid-cell-crosshair-col-bg: color-mix(in srgb, var(--primary) 50%, var(--background));
  }
  [data-grid-root].data-grid--has-save-error {
    --data-grid-cell-dirty-bg: rgb(250, 212, 216) !important;
    --data-grid-cell-selected-dirty-bg: rgb(240, 192, 198) !important;
  }
  [data-grid-root].data-grid--dark.data-grid--has-save-error,
  :global(.dark) [data-grid-root].data-grid--has-save-error {
    --data-grid-cell-dirty-bg: rgb(94, 56, 57) !important;
    --data-grid-cell-selected-dirty-bg: rgb(114, 66, 67) !important;
  }
}

.data-grid-header-shell {
  /* Keep unused horizontal space continuous with the result background;
     only real column headers should use the header fill. */
  background-color: var(--background);
}

.data-grid-header-cell {
  background-color: var(--data-grid-connection-header-bg, rgb(239, 239, 239));
}

[data-grid-root].data-grid--dark .data-grid-header-cell,
:global(.dark) [data-grid-root] .data-grid-header-cell {
  background-color: var(--data-grid-connection-header-bg, rgb(32, 32, 34)) !important;
}

[data-grid-root].data-grid--dark .data-grid-header-row,
:global(.dark) [data-grid-root] .data-grid-header-row {
  color: rgb(215, 215, 219);
}

[data-grid-root].data-grid--dark .data-grid-header-cell:hover,
:global(.dark) [data-grid-root] .data-grid-header-cell:hover {
  background-color: var(--data-grid-connection-header-hover-bg, rgb(46, 47, 51)) !important;
}

.data-grid-header-cell--selected {
  background-color: var(--data-grid-cell-selected-single-bg) !important;
}

:global(.dark) [data-grid-root] {
  --data-grid-cell-selected-bg: rgb(30, 64, 100);
  --data-grid-cell-selected-single-bg: rgb(30, 64, 96);
  --data-grid-cell-selected-dirty-bg: rgb(76, 66, 38);
  --data-grid-cell-selected-border: rgb(96, 165, 250);
  --data-grid-row-number-selected-bg: rgb(30, 64, 96);
}

[data-grid-root].data-grid--dark .data-grid-header-cell--selected,
[data-grid-root].data-grid--dark .transpose-record-header-selected,
[data-grid-root].data-grid--dark .transpose-record-header-active,
:global(.dark) [data-grid-root] .data-grid-header-cell--selected,
:global(.dark) [data-grid-root] .transpose-record-header-selected,
:global(.dark) [data-grid-root] .transpose-record-header-active {
  background-color: var(--data-grid-cell-selected-single-bg) !important;
  color: rgb(244, 244, 245) !important;
}

.data-grid-row {
  line-height: 1.2;
  background-color: var(--data-grid-cell-bg);
}

.data-grid-scroller--custom-row-padding :is(.data-grid-cell, .data-grid-row-number) {
  padding-block: 0;
  align-content: center;
}

/* 行列十字高亮：覆盖基础单元格变量而非只涂父行，避免不透明 data-grid-cell /
 * frozen cell 遮住行高亮。选中、脏数据和搜索状态仍用各自的显式背景覆盖它。 */
.crosshair-row {
  --data-grid-cell-bg: var(--data-grid-cell-crosshair-row-bg) !important;
  background-color: var(--data-grid-cell-crosshair-row-bg);
}

.crosshair-column {
  --data-grid-cell-bg: var(--data-grid-cell-crosshair-col-bg) !important;
  background-color: var(--data-grid-cell-crosshair-col-bg);
}

.data-grid-cell {
  background-color: var(--data-grid-cell-bg);
}

/* Structural column colors (DOM mode): a layer above the row background, like the
 * canvas renderer. The script drops the variable while selection, pending edits,
 * search hits, highlights or the crosshair own the cell; hover still wins here. */
.data-grid-cell[style*="--data-grid-column-color"] {
  background-image: linear-gradient(var(--data-grid-column-color), var(--data-grid-column-color));
}

.data-grid-cell[style*="--data-grid-column-color"][class*="hover:bg-"]:hover {
  background-image: none;
}

/* 冻结列：不透明背景遮挡滚动的非冻结列；状态 class 的 !important 会覆盖此项 */
.data-grid-cell--frozen {
  background-color: var(--data-grid-cell-bg, var(--data-grid-background)) !important;
}

/* 冻结列分隔线：与 Canvas 模式和列头一致（2px 深色右边框） */
.data-grid-cell--frozen-separator {
  border-right: 2px solid rgb(100, 116, 139) !important;
}

.data-grid-row-number {
  background-color: var(--data-grid-row-number-bg);
}

.data-grid-row--striped {
  background-color: var(--data-grid-cell-bg);
}

.data-grid-row--draft,
.data-grid-row--new {
  background-color: var(--data-grid-cell-bg);
}

.data-grid-row--deleted {
  background-color: var(--data-grid-cell-bg);
}

:global(.dark) [data-grid-root] .data-grid-row {
  background-color: var(--data-grid-cell-bg) !important;
}

:global(.dark) [data-grid-root] .data-grid-row--striped {
  background-color: var(--data-grid-cell-bg) !important;
}

:global(.dark) [data-grid-root] .data-grid-row--draft,
:global(.dark) [data-grid-root] .data-grid-row--new {
  background-color: var(--data-grid-cell-bg) !important;
}

:global(.dark) [data-grid-root] .data-grid-row--deleted {
  background-color: var(--data-grid-cell-bg) !important;
}

.data-grid-topbar {
  --data-grid-topbar-transition-duration: 340ms;
  --data-grid-topbar-transition-easing: cubic-bezier(0.22, 1, 0.36, 1);
  width: 100%;
  min-width: 0;
  transition: min-width var(--data-grid-topbar-transition-duration) var(--data-grid-topbar-transition-easing);
}

.data-grid-topbar-shell {
  background-color: color-mix(in oklab, var(--muted) 20%, transparent);
}

[data-grid-root].data-grid--dark .data-grid-topbar-shell {
  background-color: rgb(24, 24, 27) !important;
}

[data-grid-root].data-grid--dark .data-grid-topbar,
[data-grid-root].data-grid--dark .data-grid-topbar-scroll {
  background-color: rgb(24, 24, 27) !important;
}

[data-grid-root].data-grid--dark .data-grid-topbar [class*="bg-muted/"],
[data-grid-root].data-grid--dark .data-grid-topbar [class*="bg-background/"] {
  background-color: rgb(31, 31, 35) !important;
}

[data-grid-root].data-grid--dark .data-grid-topbar [class*="hover:bg-accent"]:hover {
  background-color: rgb(46, 47, 51) !important;
}

.data-grid-topbar--compact {
  min-width: 0;
}

.data-grid-scroller,
.data-grid-header-row,
.data-grid-transpose-header,
.data-grid-transpose-row {
  font-family: var(--dbx-data-grid-font-family);
  font-size: var(--dbx-table-font-size, 13px);
}

.data-grid-topbar-scroll {
  scrollbar-width: none;
  scrollbar-gutter: auto;
}

.data-grid-topbar-scroll--row-divider {
  position: relative;
}

.data-grid-topbar-scroll--row-divider::before {
  position: absolute;
  inset: 0 0 auto;
  z-index: 1;
  height: 1px;
  background-color: var(--border);
  content: "";
  pointer-events: none;
}

.data-grid-topbar-scroll::-webkit-scrollbar {
  display: none;
}

.data-grid-scroller {
  overflow-anchor: none;
  overscroll-behavior: none;
  overscroll-behavior-x: none;
  overscroll-behavior-y: none;
  scrollbar-gutter: stable;
  will-change: scroll-position;
  contain: layout style paint;
  scrollbar-width: none;
}

.data-grid-scroller::-webkit-scrollbar {
  display: none;
}

.canvas-grid-scroller.has-horizontal-scrollbar {
  margin-bottom: 10px;
  box-shadow: 0 10px 0 0 var(--data-grid-background);
}

.canvas-grid-scroller {
  background-color: var(--data-grid-background);
}

[data-grid-root].data-grid--dark .canvas-grid-scroller,
:global(.dark) [data-grid-root] .canvas-grid-scroller {
  background-color: var(--data-grid-background) !important;
}

[data-grid-root].data-grid--dark .canvas-grid-scroller.has-horizontal-scrollbar,
:global(.dark) [data-grid-root] .canvas-grid-scroller.has-horizontal-scrollbar {
  box-shadow: 0 10px 0 0 var(--data-grid-background);
}

.data-grid-scroller.has-horizontal-scrollbar:not(.canvas-grid-scroller) {
  padding-bottom: 10px;
}

.data-grid-scroller:not(.canvas-grid-scroller) {
  background-color: var(--data-grid-background);
}

[data-grid-root].data-grid--dark .data-grid-scroller:not(.canvas-grid-scroller),
:global(.dark) [data-grid-root] .data-grid-scroller:not(.canvas-grid-scroller) {
  background-color: var(--data-grid-background) !important;
}

.data-grid-scroller:not(.canvas-grid-scroller) :deep(.vue-recycle-scroller__item-wrapper),
.data-grid-scroller:not(.canvas-grid-scroller) :deep(.vue-recycle-scroller__item-view) {
  background-color: var(--data-grid-background);
}

[data-grid-root].data-grid--dark .data-grid-scroller:not(.canvas-grid-scroller) :deep(.vue-recycle-scroller__item-wrapper),
[data-grid-root].data-grid--dark .data-grid-scroller:not(.canvas-grid-scroller) :deep(.vue-recycle-scroller__item-view),
:global(.dark) [data-grid-root] .data-grid-scroller:not(.canvas-grid-scroller) :deep(.vue-recycle-scroller__item-wrapper),
:global(.dark) [data-grid-root] .data-grid-scroller:not(.canvas-grid-scroller) :deep(.vue-recycle-scroller__item-view) {
  background-color: var(--data-grid-background) !important;
}

.data-grid-scroller :deep(.vue-recycle-scroller__item-wrapper) {
  min-width: var(--total-w);
  overflow: visible;
}

[data-grid-root].data-grid--dark .data-grid-scroller :deep(.vue-recycle-scroller__item-wrapper),
[data-grid-root].data-grid--dark .data-grid-scroller :deep(.vue-recycle-scroller__item-view) {
  background-color: var(--data-grid-background) !important;
}

.data-grid-scroller :deep(.vue-recycle-scroller__item-view) {
  contain: layout style paint;
}

[data-grid-root].data-grid--editing-cell .data-grid-scroller :deep(.vue-recycle-scroller__item-view),
[data-grid-root].data-grid--editing-cell .transpose-grid-scroller :deep(.vue-recycle-scroller__item-view) {
  contain: layout style;
  overflow: visible;
}

/* Read-only selections can extend beyond a virtual row just like editors. */
[data-grid-root] .data-grid-scroller :deep(.vue-recycle-scroller__item-view:has(.cell-edit-input--expanded, textarea[data-readonly-cell-selection])),
[data-grid-root] .transpose-grid-scroller :deep(.vue-recycle-scroller__item-view:has(.cell-edit-input--expanded, textarea[data-readonly-cell-selection])) {
  contain: layout style;
  z-index: 80 !important;
  overflow: visible;
}

.data-grid-scroller.is-scrolling :deep(.vue-recycle-scroller__item-view) {
  pointer-events: none;
}

.data-grid-horizontal-scrollbar {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  z-index: 30;
  height: var(--dbx-workspace-scrollbar-size);
  cursor: pointer;
  touch-action: none;
  background-color: var(--data-grid-background);
}

[data-grid-root].data-grid--dark .data-grid-horizontal-scrollbar,
:global(.dark) [data-grid-root] .data-grid-horizontal-scrollbar {
  background-color: var(--data-grid-background) !important;
}

.data-grid-horizontal-scrollbar__thumb {
  position: absolute;
  inset-block: 0;
  min-width: 24px;
  border-block: var(--dbx-workspace-scrollbar-inset) solid transparent;
}

.data-grid-horizontal-scrollbar__thumb,
.data-grid-vertical-scrollbar__thumb {
  border-radius: 999px;
  background: var(--dbx-workspace-scrollbar-thumb);
  background-clip: padding-box;
  transition:
    border-width 120ms ease,
    background-color 120ms ease;
}

.data-grid-horizontal-scrollbar:hover .data-grid-horizontal-scrollbar__thumb,
.data-grid-horizontal-scrollbar--dragging .data-grid-horizontal-scrollbar__thumb,
.data-grid-vertical-scrollbar:hover .data-grid-vertical-scrollbar__thumb,
.data-grid-vertical-scrollbar--dragging .data-grid-vertical-scrollbar__thumb {
  border-width: 0;
  background-color: var(--dbx-workspace-scrollbar-thumb-active);
}

.data-grid-detail-resize-handle--bottom {
  background: transparent;
}

.data-grid-detail-resize-handle--bottom::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 50%;
  width: 42px;
  height: 2px;
  border-radius: 999px;
  background: var(--dbx-workspace-scrollbar-thumb-active);
  opacity: 0;
  pointer-events: none;
  transform: translate(-50%, -50%);
  transition: opacity 120ms ease;
}

.detail-drawer-resizing > .data-grid-detail-resize-handle--bottom::after {
  opacity: 0.7;
}

/* Keep header and body viewports aligned while reserving a separate drag track. */
.data-grid-header-shell.has-vertical-scrollbar {
  width: calc(100% - var(--data-grid-vertical-scrollbar-width));
}

.data-grid-scroll-body.has-vertical-scrollbar {
  padding-inline-end: var(--data-grid-vertical-scrollbar-width);
}

.data-grid-scroll-body.has-vertical-scrollbar .data-grid-horizontal-scrollbar {
  inset-inline-end: var(--data-grid-vertical-scrollbar-width);
}

.data-grid-vertical-scrollbar {
  position: absolute;
  top: 10px;
  inset-inline-end: 0;
  bottom: 14px;
  z-index: 30;
  width: var(--data-grid-vertical-scrollbar-width);
  cursor: pointer;
  touch-action: none;
  background: transparent;
}

.data-grid-vertical-scrollbar__thumb {
  position: absolute;
  inset-inline: 0;
  min-height: 24px;
  border-inline: var(--dbx-workspace-scrollbar-inset) solid transparent;
}

.canvas-grid-surface {
  cursor: cell;
  font-family: var(--dbx-data-grid-font-family);
  font-size: var(--dbx-table-font-size, 13px);
  font-weight: 400;
  line-height: 1rem;
  outline: none;
}

.cell-edit-input {
  font-family: inherit;
  font-size: var(--dbx-table-font-size, 13px);
  text-align: var(--data-grid-cell-edit-text-align, left);
}

[data-grid-root][data-cell-edit-selection-style] .cell-edit-input {
  background-color: transparent;
  border-color: transparent;
  box-shadow: none;
  caret-color: transparent;
}

.cell-edit-input--expanded {
  position: fixed;
  left: 7px;
  width: calc(100% - 14px);
  min-height: var(--cell-edit-min-height, 54px);
  max-height: var(--cell-edit-max-height, calc(9.5lh + 10px));
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in oklab, var(--foreground) 24%, transparent) transparent;
  resize: none;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background-color: var(--background);
  background-color: color-mix(in oklab, var(--background) 96%, var(--primary) 4%);
  border: 1px solid color-mix(in oklab, var(--primary) 62%, var(--border));
  border-radius: var(--dbx-radius-fixed-6);
  z-index: 90;
  box-shadow:
    0 28px 72px rgb(0 0 0 / 34%),
    0 12px 30px rgb(0 0 0 / 24%),
    0 3px 10px rgb(0 0 0 / 18%),
    0 0 0 1px var(--background),
    inset 0 0 0 1px color-mix(in oklab, var(--background) 70%, transparent);
}

:global(.dark) .cell-edit-input--expanded {
  box-shadow:
    0 0 0 1px color-mix(in oklab, var(--foreground) 26%, transparent),
    0 0 34px color-mix(in oklab, var(--foreground) 24%, transparent),
    0 0 70px color-mix(in oklab, var(--foreground) 14%, transparent),
    0 24px 64px rgb(0 0 0 / 42%),
    inset 0 0 0 1px color-mix(in oklab, var(--background) 58%, transparent);
}

.cell-edit-input--expanded::-webkit-scrollbar {
  width: 4px;
}

.cell-edit-input--expanded::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: color-mix(in oklab, var(--foreground) 24%, transparent);
}

.cell-edit-input--expanded:hover::-webkit-scrollbar-thumb,
.cell-edit-input--expanded:focus::-webkit-scrollbar-thumb {
  background: color-mix(in oklab, var(--foreground) 42%, transparent);
}

.cell-edit-input--expanded:hover::-webkit-scrollbar,
.cell-edit-input--expanded:focus::-webkit-scrollbar {
  width: 6px;
}

.canvas-grid-overlay {
  pointer-events: none;
}

.canvas-grid-actions button {
  max-height: calc(var(--dbx-table-row-height) - 2px);
}

.transpose-grid-scroller {
  overflow-anchor: none;
  scrollbar-gutter: stable;
  will-change: scroll-position;
}

.transpose-grid-scroller :deep(.vue-recycle-scroller__item-wrapper) {
  min-width: var(--transpose-total-w);
  overflow: visible;
}

.transpose-grid-scroller :deep(.vue-recycle-scroller__item-view) {
  contain: layout style paint;
}

.transpose-grid-scroller.is-scrolling :deep(.vue-recycle-scroller__item-view) {
  pointer-events: none;
}

.ddl-drawer-resizing {
  transition: none;
}

.table-info-action-button {
  gap: 0.25rem;
  max-width: 8rem;
  overflow: hidden;
  transition:
    max-width 180ms ease,
    padding-inline 180ms ease;
}

.table-info-action-label {
  min-width: 0;
  max-width: 6rem;
  overflow: hidden;
  white-space: nowrap;
  opacity: 1;
  transition:
    max-width 180ms ease,
    opacity 120ms ease;
}

.table-info-header--compact .table-info-action-button {
  width: 1.5rem;
  max-width: 1.5rem;
  padding-inline: 0;
}

.table-info-header--compact .table-info-action-label {
  max-width: 0;
  opacity: 0;
}

.detail-drawer-resizing {
  transition: none;
}

.row-cell-selected {
  background-color: var(--data-grid-cell-selected-bg) !important;
}

.cell-dirty {
  background-color: var(--data-grid-cell-dirty-bg) !important;
}

.cell-dirty::after {
  content: "";
  position: absolute;
  top: 0;
  right: 0;
  border-style: solid;
  border-width: 0 5px 5px 0;
  border-color: transparent #f59e0b transparent transparent;
  pointer-events: none;
}

.cell-search-match {
  background-color: var(--data-grid-cell-search-bg) !important;
}

.cell-current-search-match {
  background-color: var(--data-grid-cell-current-search-bg) !important;
  box-shadow: inset 0 0 0 2px var(--data-grid-cell-current-search-border);
}

.transpose-record-header-selected {
  background-color: var(--data-grid-row-number-selected-bg);
  outline: 1px solid var(--data-grid-cell-selected-border);
  outline-offset: -1px;
}

.transpose-record-header-active {
  background-color: var(--data-grid-row-number-selected-bg);
}

.cell-selected-dirty {
  background-color: var(--data-grid-cell-selected-dirty-bg) !important;
}

.row-cell-selected-dirty {
  background-color: var(--data-grid-cell-selected-dirty-bg) !important;
}

.data-grid-row-number.bg-emerald-500\/15 {
  background-color: var(--data-grid-row-number-new-bg);
}

.data-grid-row-number.bg-amber-500\/15 {
  background-color: var(--data-grid-row-number-edited-bg);
}

.data-grid-row-number.bg-destructive\/15 {
  background-color: var(--data-grid-row-number-deleted-bg);
}

.active-row > .data-grid-row-number {
  background-color: var(--data-grid-row-number-active-bg) !important;
}

/* 选区覆盖指示：选中单元格/范围时，覆盖到的行号淡色高亮（Navicat 风格）。
 * 不用 !important：行选中（--selected）和活动行规则天然优先 */
.data-grid-row-number--in-selection {
  background-color: var(--data-grid-cell-selected-bg);
}

.data-grid-row-number--selected {
  background-color: var(--data-grid-row-number-selected-bg) !important;
  color: var(--foreground) !important;
  box-shadow: inset 3px 0 0 var(--data-grid-cell-selected-border);
}

/* 选中优先级高于活动行（与 canvas 的 resolveCanvasDataGridRowFill 一致），
 * 否则选中且活动的行号在 DOM 里显示为更浅的活动行底色 */
.active-row > .data-grid-row-number--selected {
  background-color: var(--data-grid-row-number-selected-bg) !important;
}

.cell-selected {
  color: var(--foreground);
  background-color: var(--data-grid-cell-selected-single-bg) !important;
}

/* 单个单元格：细边框（跟随主题色，与 canvas 一致） */
.cell-selected--single {
  outline: 1px solid var(--data-grid-cell-selected-single-border, var(--primary));
  outline-offset: -1px;
}

/* 离散点选（Ctrl 多选、transpose 视图）无法矩形化，退回逐格描边 */
.cell-selected--sparse,
.cell-selected-dirty--sparse {
  outline: 1px solid var(--data-grid-cell-selected-single-border, var(--primary));
  outline-offset: -1px;
}

/* DOM 框选拖拽外框：与 canvas 一样只描 1.5px 外框；填充仍由格子上的 cell-selected 负责（文字在底色之上） */
.data-grid-selection-drag-overlay {
  background-color: transparent;
  box-shadow: inset 0 0 0 1.5px var(--data-grid-cell-selected-single-border, var(--primary));
}

/* 多格选区外框：bitmask class（top=1,right=2,bottom=4,left=8），避免框选时写 inline box-shadow */
.cell-sel-frame-1 {
  box-shadow: inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-2 {
  box-shadow: inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-3 {
  box-shadow:
    inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-4 {
  box-shadow: inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-5 {
  box-shadow:
    inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-6 {
  box-shadow:
    inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-7 {
  box-shadow:
    inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-8 {
  box-shadow: inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-9 {
  box-shadow:
    inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-10 {
  box-shadow:
    inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-11 {
  box-shadow:
    inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-12 {
  box-shadow:
    inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-13 {
  box-shadow:
    inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-14 {
  box-shadow:
    inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}
.cell-sel-frame-15 {
  box-shadow:
    inset 0 1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset -1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 0 -1.5px 0 0 var(--data-grid-cell-selected-single-border, var(--primary)),
    inset 1.5px 0 0 0 var(--data-grid-cell-selected-single-border, var(--primary));
}

.ddl-code :deep(.ddl-kw) {
  color: rgb(39 132 213);
  color: oklch(0.6 0.15 250);
  font-weight: 600;
}

.ddl-code :deep(.ddl-ident) {
  color: rgb(58 168 91);
  color: oklch(0.65 0.15 150);
}

.ddl-code :deep(.ddl-str) {
  color: rgb(213 111 44);
  color: oklch(0.65 0.15 50);
}

.ddl-code :deep(.ddl-search-match) {
  border-radius: 2px;
  background: var(--data-grid-cell-search-bg);
  color: inherit;
  padding: 0;
}

.ddl-code :deep(.ddl-search-match-active) {
  background: var(--data-grid-cell-current-search-bg);
  outline: 1px solid var(--data-grid-cell-current-search-border);
}
</style>
