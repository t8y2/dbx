import { normalizeWindowDragThreshold } from "@/lib/settings/windowDragThreshold";
import { normalizeMainWindowTitle } from "./mainWindowTitle";
import { normalizeHoverTooltipDelayMs, normalizeSidebarHoverDelay } from "@/lib/sidebar/sidebarHoverSettings";
import { normalizeCompletionAutoActivationDelay, normalizeConnectionTabTitleFormat, normalizeDuplicateTabTitleMode, normalizeTabDoubleClickAction, type EditorSettings } from "@/stores/settingsStore";
import { normalizeBackgroundImageSettings } from "@/lib/app/appBackgroundImage";
import { normalizeResultPageSize } from "@/lib/dataGrid/paginationPageSize";
import { normalizeQueryResultMaxRows } from "@/lib/dataGrid/queryResultRowLimit";
import { normalizeExternalSqlEditorMaxMb } from "@/lib/sql/sqlFileOpen";
import { normalizeCompletionTriggerMode } from "@/lib/sql/sqlCompletionTriggerPolicy";
import { normalizeCompletionMatchMode } from "@/lib/sql/sqlCompletionMatchMode";
import { normalizeExcludedCompletionItems } from "@/lib/editor/excludedCompletions";
import { normalizeSqlTableCompletionSchemaQualification } from "@/lib/sql/sqlCompletionSchemaQualification";
import { normalizeTableHoverLookupMode } from "@/lib/editor/hoverTableLookup";
import { normalizeRedisKeyTemplates } from "@/lib/redis/redisKeyTemplates";
import { normalizeCsvNullMode } from "@/lib/export/csvNullMode";
import { normalizeAiSqlApplyTargetMode } from "@/lib/ai/aiSqlTargetTab";
import { normalizeConnectTimeoutSecs, normalizeIdleDisconnectSecs, normalizeKeepaliveIntervalSecs, normalizeQueryTimeoutSecs, normalizeWriteTimeoutSecs } from "@/lib/connection/timeoutLimits";
import { normalizeDdlDisplayMode } from "@/lib/sql/ddlTextPreferences";

export const EDITOR_SETTINGS_DRAFT_KEYS = [
  "fontFamily",
  "fontSize",
  "sqlLineHeight",
  "tableFontFamily",
  "uiFontFamily",
  "uiScale",
  "fontSmoothing",
  "theme",
  "backgroundImage",
  "customThemes",
  "activeCustomThemeId",
  "executeMode",
  "executeAllOnBlankLine",
  "showExecutionTargetPicker",
  "showStatementRunButtons",
  "locateCursorOnGutterExecute",
  "notifySlowQueryCompletion",
  "showLineNumbers",
  "showStatementEndFoldMarkers",
  "showCurrentStatementFrame",
  "showInsertValueHints",
  "showConnectionGroupPath",
  "autoAliasTables",
  "preferredTableAlias",
  "qualifyColumnCompletions",
  "batchColumnSelectionIncludeComments",
  "batchColumnSelectionEnabled",
  "tableCompletionSchemaQualification",
  "insertSpaceAfterCompletion",
  "snippetCompletionSingleLine",
  "sqlServerSpaceConfirmsCompletion",
  "functionCompletionIncludeParams",
  "sequenceCompletionEnabled",
  "snippetTriggerKey",
  "sortCompletionColumnsAlphabetically",
  "selectFirstCompletionOnOpen",
  "completionAutoActivationDelayMs",
  "wordWrap",
  "showWhitespace",
  "ddlOpenMode",
  "ddlDisplayMode",
  "vimModeEnabled",
  "caretBrowsingEnabled",
  "doubleClickStringSelectionMode",
  "autoCloseBrackets",
  "restoreSqlFromSourcePasteEnabled",
  "sqlSemanticDiagnosticsMode",
  "confirmDangerousSqlExecution",
  "blockDdlExecution",
  "confirmUnsavedSqlClose",
  "appCloseUnsavedTabsMode",
  "disconnectConnectionsOnExit",
  "savedSqlOpenTargetMode",
  "aiSqlApplyTargetMode",
  "welcomePageMode",
  "appLayout",
  "crossWindowTabDragPreviewEnabled",
  "webLogoPosition",
  "windowDragThreshold",
  "windowControlsStyle",
  "tabLayout",
  "tabWrapMaxRows",
  "tabPlacement",
  "queryResultsOnRight",
  "colorizeConnectionSidebar",
  "colorizeConnectionTabs",
  "colorizeConnectionTabsScope",
  "tabGroupMode",
  "tabSortMode",
  "tabMaxWidth",
  "tabDoubleClickAction",
  "tabGroupRows",
  "mainWindowTitle",
  "tabGroupFollowsSidebar",
  "allowSmallMainWindow",
  "showColumnCommentsInHeader",
  "dataGridColumnCommentsInInfoArea",
  "showColumnTypesInHeader",
  "showColumnHeaderTooltips",
  "showResultSourceDatabase",
  "resultTabNamingMode",
  "resultTabPreferComments",
  "dataGridShowTransposeFieldMetadata",
  "dataGridTransposeMetadataInInfoColumn",
  "colorizeDataGridCellTypes",
  "dataGridTypeColorSchemes",
  "activeDataGridTypeColorSchemeId",
  "dataGridThemeTypeColorSchemeIds",
  "showIndexIndicatorsInHeader",
  "compactColumnHeaderActions",
  "queryResultHeaderClickOpensFilter",
  "hideColumnHeaderActions",
  "dataGridQuickEntry",
  "dataGridFilterEditorView",
  "dataGridToolbarLayout",
  "dataGridKeepFilterEditorExpanded",
  "dataGridTextFilterPanelHeight",
  "dataGridOrderByVisible",
  "dataGridWhereRatio",
  "defaultAutoKeepResults",
  "pinResultTabOnClick",
  "nonTabularOutput",
  "multiStatementDefaultView",
  "defaultExplainView",
  "dataGridAutoTransposeSingleRow",
  "dataGridAutoLoadTableText",
  "dataGridCellDetailButtonVisible",
  "dataGridCellDetailDialogDefault",
  "dataGridSqlPreviewDialogDefault",
  "dataGridCrosshairHighlight",
  "dataGridCrosshairRowBg",
  "dataGridCrosshairColBg",
  "dataGridRowPadding",
  "dataGridConnectionColors",
  "dataGridStripedRows",
  "dataGridZebraRowBg",
  "dataGridResultBackground",
  "dataGridPrimaryKeyColumnColorEnabled",
  "dataGridPrimaryKeyColumnColor",
  "dataGridNotNullColumnColorEnabled",
  "dataGridNotNullColumnColor",
  "pageSize",
  "tableOpenPageSize",
  "tableOpenSortMode",
  "tableDatabaseSortDirection",
  "tableLocalSortDirection",
  "queryResultMaxRowsEnabled",
  "queryResultMaxRows",
  "externalSqlEditorMaxMb",
  "infiniteScroll",
  "regexMaxMatchCount",
  "autoCalculateTotalRows",
  "flatteningMultiLineText",
  "dataGridShowWhitespace",
  "modelGenerationTemplates",
  "hideCommonColumns",
  "hiddenCommonColumnNames",
  "tableColumnTemplateFields",
  "shortcuts",
  "sqlFormatter",
  "sidebarActivation",
  "sidebarColumnDoubleClickAction",
  "sidebarObjectDisplay",
  "sidebarSimpleHideIndexes",
  "routineSourceOpenMode",
  "sidebarTableSearchEnabled",
  "sidebarSearchOpenedDatabasesOnly",
  "searchHistoryEnabled",
  "autoSelectActiveSidebarNode",
  "sidebarPinDefaultDatabase",
  "sidebarBrowseObjectsOnDatabaseActivation",
  "sidebarAutoExpandOnDatabaseActivation",
  "sidebarPreloadSqlServerLinkedServers",
  "sidebarTableDoubleClickAction",
  "openTabsRestoreMode",
  "autoReloadRestoredDataTabsOnOpen",
  "disconnectTabHandlingMode",
  "deleteConnectionTabHandlingMode",
  "rememberConnectionDatabaseOnDelete",
  "deepLinkConnectionConfirmMode",
  "duplicateTabTitleMode",
  "connectionTabTitleFormat",
  "dataTabReuseMode",
  "openDataTabsNextToActive",
  "openTablesInDetachedWindow",
  "prefillNewQueryWithSelect",
  "openQueryOnConnectionOpen",
  "generateSqlIncludeDatabaseName",
  "generateSqlQuoteIdentifiers",
  "formatSqlOnSqlFileSave",
  "showTableDdlHoverPreview",
  "tableHoverLookupMode",
  "updateNotificationsEnabled",
  "autoDownloadUpdates",
  "autoUpdateApp",
  "driverUpdateNotificationsEnabled",
  "autoUpdateDrivers",
  "autoUpdateJdbc",
  "autoUpdateMcp",
  "autoUpdatePlugins",
  "sidebarObjectInfoMode",
  "sidebarAllowHorizontalScroll",
  "sidebarShowConnectionEndpoints",
  "sidebarShowGroupConnectionCounts",
  "sidebarEmacsNavigation",
  "sidebarShowPinnedObjects",
  "sidebarHoverEnabled",
  "sidebarHoverDelay",
  "hoverTooltipDelayMs",
  "sidebarShowTooltips",
  "sidebarIndent",
  "sidebarFontSize",
  "sidebarDensity",
  "sidebarConnectionIconStyle",
  "sidebarHiddenTablePrefixes",
  "sidebarCopyTableNameSeparator",
  "sidebarCopyTableNameIncludeSchema",
  "redisKeyTemplates",
  "redisDatabaseDisplayLimit",
  "exportBatchSize",
  "preferredExportPath",
  "damengClientBinDir",
  "autoOpenExportFolder",
  "applyColumnFormattersOnExport",
  "csvWithoutBom",
  "csvLongIntegerAsText",
  "csvQuoteMode",
  "csvNullMode",
  "queryResultExportFileNameSource",
  "exportRowLimitEnabled",
  "exportRowLimit",
  "queryExportKeysetOptimizationEnabled",
  "globalNumberGrouping",
  "globalDateTimeDisplayFormat",
  "globalDateTimeExportFormat",
  "globalDateTimeImportFormat",
  "updateDownloadSource",
  "updateChannel",
  "toolbarItems",
  "toolbarItemOrder",
  "snippets",
  "sqlShortcuts",
  "sqlVariableSubstitutionEnabled",
  "sqlVariableSyntaxOverrides",
  "continueOnErrorOnBatch",
  "clickTableNavigationTarget",
  "objectBrowserAutoOpenDetailPanel",
  "completionTriggerMode",
  "completionMatchMode",
  "excludedCompletionItems",
  "defaultTransactionMode",
  "keepExplicitTransactionInAutoCommit",
  "globalConnectTimeoutSecs",
  "globalQueryTimeoutSecs",
  "globalWriteTimeoutSecs",
  "globalIdleDisconnectSecs",
  "globalKeepaliveIntervalSecs",
] as const satisfies readonly (keyof EditorSettings)[];

export type EditorSettingsDraftKey = (typeof EDITOR_SETTINGS_DRAFT_KEYS)[number];
export type EditorSettingsDraft = Pick<EditorSettings, EditorSettingsDraftKey>;

/**
 * Settings imported from a transfer file may contain a partial toolbar object:
 * older files predate some toolbar switches, and Web files intentionally omit
 * desktop-only entries. Those missing nested keys must stay untouched in the
 * current draft instead of being filled with defaults during import.
 */
export type EditorSettingsImportPatch = Omit<Partial<EditorSettings>, "toolbarItems" | "toolbarItemOrder"> & {
  toolbarItems?: Partial<EditorSettings["toolbarItems"]>;
  toolbarItemOrder?: EditorSettings["toolbarItemOrder"];
};

function cloneDraftValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function normalizeTableOpenPageSizeDraft(value: unknown): number {
  // Match persistence so legacy, invalid, and fractional values cannot leave the dialog dirty after apply.
  return normalizeResultPageSize(value);
}

export function normalizeQueryResultMaxRowsDraft(value: unknown): number {
  return normalizeQueryResultMaxRows(value);
}

export function normalizeCompletionAutoActivationDelayDraft(value: unknown): number {
  return normalizeCompletionAutoActivationDelay(typeof value === "string" && value.trim() ? Number(value) : value);
}

function normalizedDraftValue(key: EditorSettingsDraftKey, value: unknown): unknown {
  if (key === "mainWindowTitle") return normalizeMainWindowTitle(value);
  if (key === "sidebarHoverDelay") return normalizeSidebarHoverDelay(value);
  if (key === "hoverTooltipDelayMs") return normalizeHoverTooltipDelayMs(value);
  if (key === "completionAutoActivationDelayMs") return normalizeCompletionAutoActivationDelayDraft(value);
  if (key === "pageSize" || key === "tableOpenPageSize") return normalizeTableOpenPageSizeDraft(value);
  if (key === "queryResultMaxRows") return normalizeQueryResultMaxRowsDraft(value);
  if (key === "externalSqlEditorMaxMb") return normalizeExternalSqlEditorMaxMb(value);
  if (key === "completionTriggerMode") return normalizeCompletionTriggerMode(value);
  if (key === "completionMatchMode") return normalizeCompletionMatchMode(value);
  if (key === "excludedCompletionItems") return normalizeExcludedCompletionItems(value);
  if (key === "tableCompletionSchemaQualification") return normalizeSqlTableCompletionSchemaQualification(value);
  if (key === "tableHoverLookupMode") return normalizeTableHoverLookupMode(value);
  if (key === "redisKeyTemplates") return normalizeRedisKeyTemplates(value);
  if (key === "csvNullMode") return normalizeCsvNullMode(value);
  if (key === "backgroundImage") return normalizeBackgroundImageSettings(value);
  if (key === "snippetTriggerKey") return value === "space" || value === "both" ? value : "tab";
  if (key === "tabDoubleClickAction") return normalizeTabDoubleClickAction(value);
  if (key === "duplicateTabTitleMode") return normalizeDuplicateTabTitleMode(value);
  if (key === "connectionTabTitleFormat") return normalizeConnectionTabTitleFormat(value);
  if (key === "webLogoPosition") return value === "right" || value === "hidden" ? value : "left";
  if (key === "windowDragThreshold") return normalizeWindowDragThreshold(value);
  if (key === "windowControlsStyle") return value === "traffic-lights" ? "traffic-lights" : "native";
  if (key === "aiSqlApplyTargetMode") return normalizeAiSqlApplyTargetMode(value);
  if (key === "colorizeConnectionTabsScope") return value === "active" ? "active" : "all";
  if (key === "ddlDisplayMode") return normalizeDdlDisplayMode(value);
  // 全局连接/查询超时与连接编辑对话框「全局」档共用同一落盘口径（1~300 / 0~3600，0=不限），
  // 草稿比较与回填都走同一 normalize，避免输入框残留越界值导致面板卡在“未保存”。
  if (key === "globalConnectTimeoutSecs") return normalizeConnectTimeoutSecs(value);
  if (key === "globalQueryTimeoutSecs") return normalizeQueryTimeoutSecs(value);
  if (key === "globalWriteTimeoutSecs") return normalizeWriteTimeoutSecs(value);
  if (key === "globalIdleDisconnectSecs") return normalizeIdleDisconnectSecs(value);
  if (key === "globalKeepaliveIntervalSecs") return normalizeKeepaliveIntervalSecs(value);
  return value;
}

function draftValueChanged(key: EditorSettingsDraftKey, a: unknown, b: unknown): boolean {
  return JSON.stringify(normalizedDraftValue(key, a)) !== JSON.stringify(normalizedDraftValue(key, b));
}

export function editorSettingsDraftFromSettings(settings: EditorSettings): EditorSettingsDraft {
  const draft = {} as EditorSettingsDraft;
  for (const key of EDITOR_SETTINGS_DRAFT_KEYS) {
    draft[key] = cloneDraftValue(normalizedDraftValue(key, settings[key])) as never;
  }
  return draft;
}

/**
 * Draft-shaped, per-key-normalized values for exactly the keys present in
 * `settings`. Used for partial updates (e.g. settings import) where keys the
 * input does not contain must leave the target state untouched.
 */
export function editorSettingsDraftPatchFromSettings(settings: EditorSettingsImportPatch): Partial<EditorSettingsDraft> {
  const patch: Partial<EditorSettingsDraft> = {};
  for (const key of EDITOR_SETTINGS_DRAFT_KEYS) {
    if (!(key in settings)) continue;
    (patch as Record<string, unknown>)[key] = cloneDraftValue(normalizedDraftValue(key, settings[key])) as never;
  }
  return patch;
}

export function editorSettingsPatchFromDraft(draft: EditorSettingsDraft, base: EditorSettingsDraft): Partial<EditorSettings> {
  const patch: Partial<EditorSettings> = {};
  for (const key of EDITOR_SETTINGS_DRAFT_KEYS) {
    if (draftValueChanged(key, draft[key], base[key])) {
      patch[key] = cloneDraftValue(normalizedDraftValue(key, draft[key])) as never;
    }
  }
  return patch;
}

export function editorSettingsDraftChanged(draft: EditorSettingsDraft, base: EditorSettingsDraft): boolean {
  return EDITOR_SETTINGS_DRAFT_KEYS.some((key) => draftValueChanged(key, draft[key], base[key]));
}

// Closing the settings dialog (Escape, clicking outside, the X button, or the
// "Close" footer button) must never silently drop an unapplied draft — the
// dialog only persists shortcuts/sidebarActivation/etc. to the store on an
// explicit Apply. Route every close attempt through this check so an unsaved
// draft always surfaces a confirmation instead of vanishing.
export function shouldConfirmEditorSettingsDialogClose(nextOpen: boolean, hasUnsavedChanges: boolean): boolean {
  return nextOpen === false && hasUnsavedChanges;
}
