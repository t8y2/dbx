<script setup lang="ts">
import { blockingDesktopAiRunsForUpdate } from "@/lib/ai/desktopAiRunRegistry";
import { setupUpdatePreparation, prepareUpdateWithDraftRecovery, isUpdatePreparationActive, UpdatePreparationError } from "@/lib/app/updatePreparation";
import { describeConfigUpdateBlock, type UpdateBlockingConfigState, type UpdateConfigTranslator } from "@/lib/app/updatePreparationSurfaces";
import { allowsNativeContextMenu } from "@/lib/app/nativeContextMenu";
import { ref, computed, watch, onMounted, onUnmounted, nextTick, defineAsyncComponent, provide } from "vue";
import { MCP_CALL_HISTORY_OPEN_EVENT, type McpCallHistoryRequest } from "@/lib/mcp/mcpCallHistory";
import "vue-virtual-scroller/dist/vue-virtual-scroller.css";
import { checkStartupAuthentication, logoutWeb, type StartupAuthentication } from "@/lib/startup/startupAuthentication";
import { handleTextInputCaseShortcut } from "@/lib/editor/textInputCaseShortcut";
import { markStartupPhase } from "@/lib/startup/startupTiming";
import { clearStartupPreloadRetry } from "@/lib/startup/startupPreloadRecovery";
import { useI18n } from "vue-i18n";
import { FileText, FolderPlus } from "@lucide/vue";
import { TooltipProvider } from "@/components/ui/tooltip";
import AppToolbar from "@/components/layout/AppToolbar.vue";
import NavicatHeaderShell from "@/components/layout/navicat/NavicatHeaderShell.vue";
import NavicatRightInspector from "@/components/layout/navicat/NavicatRightInspector.vue";
import NavicatStatusBar from "@/components/layout/navicat/NavicatStatusBar.vue";
import LinuxResizeHandles from "@/components/layout/LinuxResizeHandles.vue";
import AppTabBar from "@/components/layout/AppTabBar.vue";
import { createGroupTabBarPortal, GROUP_TAB_BAR_PORTAL } from "@/components/layout/groupTabBarPortal";
import PluginShortcutBar from "@/components/plugins/PluginShortcutBar.vue";
import SidebarDangerDialogHost from "@/components/sidebar/SidebarDangerDialogHost.vue";
import AppSidebar from "@/components/layout/AppSidebar.vue";
import SidebarReveal from "@/components/layout/SidebarReveal.vue";
import SqlEditorWorkspace from "@/components/layout/SqlEditorWorkspace.vue";
import { EDITOR_TOOLBAR_ACTIONS } from "@/components/layout/editorToolbarActions";
import AppDialogs from "@/components/layout/AppDialogs.vue";
import McpSqlApprovalDialog from "@/components/mcp/McpSqlApprovalDialog.vue";
import DetachedTabHeader from "@/components/layout/DetachedTabHeader.vue";
import WelcomeScreen from "@/components/layout/WelcomeScreen.vue";
import type { ConfigTab } from "@/components/connection/ConnectionDialog.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useTableCopyTaskStore } from "@/stores/tableCopyTaskStore";
import { usePlDebugStore } from "@/stores/plDebugStore";
import { dispatchPlDebugStepShortcut } from "@/lib/editor/plDebugStepShortcut";
import { useNavigationStore } from "@/stores/navigationStore";
import { useSqlExecutionDangerStore } from "@/stores/sqlExecutionDangerStore";
import type { MultiDbExecutionContext } from "@/composables/useMultiDbExecution";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { enforceRightSidebarPanelExclusivity, RIGHT_SIDEBAR_PANEL_IDS, transitionRightSidebarPanels, useSettingsStore, type RightSidebarPanelId, type RightSidebarPanelState } from "@/stores/settingsStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { usePromptTemplateStore } from "@/stores/promptTemplateStore";
import { useToast } from "@/composables/useToast";
import { formatSqlFormatErrorToast, type SqlFormatErrorDetail } from "@/lib/sql/sqlFormatError";
import ToastHost from "@/components/common/ToastHost.vue";
import { useTheme } from "@/composables/useTheme";
import { useUiShell } from "@/composables/useUiShell";
import { useEditorFontFamilyStyle } from "@/composables/useEditorFontFamilyStyle";
import { canDownloadAndInstallUpdate, useAppUpdater } from "@/composables/useAppUpdater";
import { useMcpUpdateBadge } from "@/composables/useMcpUpdateBadge";
import { useComponentUpdates, type ComponentUpdateCategory } from "@/composables/useComponentUpdates";
import type { PluginUpdateBlock } from "@/composables/useComponentUpdates";
import { COMPONENT_UPDATES_CHANGED_EVENT, notifyComponentDriverUpdatesChanged, notifyComponentPluginsUpdated, notifyComponentUpdatesChanged } from "@/lib/updates/componentUpdateEvents";
import { driverStoreUpdateBadgeCount, showMcpUpdateBadge, showToolbarUpdateAction } from "@/lib/updates/updateBadges";
import {
  continuePreparedAppUpdate,
  hasPendingComponentUpdatesAfterAppRestart,
  markPendingComponentUpdatesAfterAppUpdate,
  resolveUpdateAllAction,
  runPendingComponentUpdatesBeforePluginReconnect,
  runPendingComponentUpdatePlan,
  shouldCloseUpdateCenterAfterComponentUpdate,
  takePendingComponentUpdatesAfterAppRestart,
  updateBlockerLabels,
  type PendingComponentUpdatePlan,
} from "@/lib/updates/componentUpdateOrchestration";
import { isUpdatePreviewMockEnabled } from "@/lib/updates/updatePreviewMock";
import { restoreExportTasksFromStorage, useExportTracker } from "@/composables/useExportTracker";
import { useFileDrop } from "@/composables/useFileDrop";
import { useSqlFilePicker } from "@/composables/useSqlFilePicker";
import { usePanelResize } from "@/composables/usePanelResize";
import { loadUiTuning } from "@/lib/app/uiTuning";
import { useDatabaseOptions } from "@/composables/useDatabaseOptions";
import { useSqlExecution } from "@/composables/useSqlExecution";
import { useMountedOnce } from "@/composables/useMountedOnce";
import { useDialogSources } from "@/composables/useDialogSources";
import { useNavigationTargets } from "@/composables/useNavigationTargets";
import { useDataGridActions } from "@/composables/useDataGridActions";
import type { DataGridSortMode } from "@/lib/dataGrid/dataGridSort";
import { useTauriEvents } from "@/composables/useTauriEvents";
import { useCloseActionPrompt, type AppCloseAction, type AppCloseRequestOptions } from "@/composables/useCloseActionPrompt";
import { disposeAllSqlServerActivityTraces } from "@/lib/sqlserver/sqlServerActivityTraceRuntime";
import { useVisibilityChange } from "@/composables/useVisibilityChange";
import { useExternalSqlFileChanges } from "@/composables/useExternalSqlFileChanges";
import { useWebDavAutoUpload } from "@/composables/useWebDavAutoUpload";
import { useS3AutoUpload } from "@/composables/useS3AutoUpload";
import { useSnippetAutoUpload } from "@/composables/useSnippetAutoUpload";
import { readSyncMethod, readWebDavAutoUploadConfig, readWebDavBackupSelection, recordWebDavSyncSuccess, writeWebDavLastUploadAt, webDavSyncTarget } from "@/lib/webdav/webdavAutoUploadConfig";
import { readS3AutoUploadConfig, readS3BackupSelection, recordS3SyncSuccess, s3SyncTarget, writeS3LastUploadAt } from "@/lib/s3/s3AutoUploadConfig";
import { useScheduledDatabaseBackups } from "@/composables/useScheduledDatabaseBackups";
import { appShellMinSizeStyleForScale, shouldDrawDesktopWindowFrame, shouldDrawLinuxFloatingFrame, useWindowControls } from "@/composables/useWindowControls";
import { shouldApplyWorkspaceMinimums, workspaceEditorClasses, workspacePanelClasses } from "@/lib/layout/workspaceMinimums";
import { createOpenTabsRestorationBarrier, initializeDesktopOpenTabs, initializeOpenTabs, type OpenTabsRestorationBarrier } from "@/lib/app/openTabsStartup";
import { useSaveSqlFolderSelection } from "@/composables/useSaveSqlFolderSelection";
import "@/i18n";
import { translateBackendError } from "@/i18n/backend-errors";
import { appendConnectionErrorHints } from "@/lib/connection/connectionErrorHints";
import * as api from "@/lib/backend/api";
import { connectionRedactedNameLabel } from "@/lib/connection/connectionPresentation";
import { quickConnectionOpenTarget } from "@/lib/connection/connectionOpenTarget";
import { OBJECT_BROWSER_SEARCH_FOCUS_EVENT, objectBrowserSearchFocusTabId } from "@/lib/tabs/objectBrowserSearchFocus";
import { parseRecentConnectionIds, rankRecentConnections, RECENT_CONNECTION_IDS_STORAGE_KEY, recordRecentConnection } from "@/lib/connection/recentConnections";
import { resolveDefaultDatabase } from "@/lib/database/defaultDatabase";
import { normalizeSqliteNamespace } from "@/lib/database/sqliteNamespace";
import { findTreeNodeById, resolveNewQueryTarget, resolveNewQueryInitialSql, type NewQueryContextSource } from "@/lib/sql/newQueryContext";
import {
  isSqlObjectNavigationRoutineType,
  normalizeOracleNavigationTarget,
  sqlObjectNavigationContextTarget,
  sqlObjectNavigationPackageMember,
  sqlObjectNavigationSourceKind,
  sqlObjectNavigationSourceName,
  sqlObjectNavigationSourceSchema,
  type SqlObjectNavigationContext,
  type SqlObjectNavigationTarget,
} from "@/lib/sql/sqlNavigation";
import { resolveTableClickAction } from "@/lib/sql/tableClickNavigation";
import { isObjectDependencySection, type ObjectDependencyTarget } from "@/lib/database/objectDependencyDetails";
import { buildEditableObjectSource } from "@/lib/table/objectSourceEditor";
import { isOracleFamilyTypeSource } from "@/lib/database/databaseObjectCapabilities";
import { oracleTypeManagementRequest } from "@/lib/table/oracleTypeManagementRequest";
import { saveObjectSourceTab } from "@/lib/table/objectSourceTabSave";
import { captureObjectSourceSavePreview, shouldConfirmObjectSourceSave } from "@/lib/editor/objectSourceDiff";
import ObjectSourceSaveConfirmDialog from "@/components/objects/ObjectSourceSaveConfirmDialog.vue";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { buildMysqlRoutineReplacementSql, buildReplayableObjectSourceSql, objectSourceExportFileName, resolveObjectSourceTabTarget, saveObjectSourceToLocalFile, type ObjectSourceSavePayload } from "@/lib/table/objectSourceExport";
import { saveRoutineDefinitionToDatabase } from "@/lib/table/routineDefinitionSave";
import { loadEditableObjectSourceForEditor } from "@/lib/table/objectSourceLoad";
import { schemaAfterConnectionSwitch } from "@/lib/schema/connectionSchemaInitialization";
import { canReuseTabForHistoryRestore, resolveHistorySqlRestoreTarget } from "@/lib/history/historyRestoreTarget";
import { executionDeadlineOverride, resolveExecutableSql, resolveExecutableSqlWithBackend, type SqlExecutionOverride, type SqlExecutionSnapshot } from "@/lib/sql/sqlExecutionTarget";
import { uuid } from "@/lib/common/utils";
import { followMainWindowTitle } from "@/lib/settings/mainWindowTitle";
import { getPlatform, isMacOS, isWindows } from "@/lib/backend/platform";
import { followWindowLimit } from "@/lib/settings/mainWindowSize";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { openQueryResultArchiveFile } from "@/lib/query/queryResultArchiveFile";
import { rememberExternalSqlFileTarget, resolveExternalSqlFileTarget, resolveExternalSqlFileTargetForActiveTab, unassociatedExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import { localSqlSaveFileName } from "@/lib/sql/localSqlSaveFileName";
import { externalSqlFileOpenErrorMessage, externalSqlEditorMaxBytes, isSqlFilePath, isSqlOrScriptFilePath, queryTabExternalFilePath, sqlFileTitleFromPath } from "@/lib/sql/sqlFileOpen";

import type { ConnectionConfig, DatabaseType, ObjectBrowserFilter, ObjectSourceKind, PackageMemberFocus, QueryTab, TableInfoTab, TabOutputView, TreeNode } from "@/types/database";
import { OPEN_PLUGIN_SETTINGS, type PluginCenterFocus } from "@/lib/plugins/pluginCenterNavigation";
import { parsePluginInstallDeepLink } from "@/lib/plugins/pluginInstallDeepLink";
import { createFrontendPluginRegistry, pluginConnectionProviderDefaultPort } from "@/lib/plugins/frontendPlugin";
import { parseConnectionDeepLink, parseConnectionDeepLinkUpdate, type ConnectionDeepLinkDraft, type ConnectionDeepLinkPluginProvider } from "@/lib/connection/connectionDeepLink";
import { resolveSavedConnectionForEdit } from "@/lib/connection/connectionDeepLinkUpdate";
import { resolveConnectionEditPrefill, type ConnectionEditPrefill } from "@/lib/connection/connectionEditPrefill";
import { PLUGIN_CONNECTION_EDITOR, pluginConnectionEditFields } from "@/lib/connection/pluginConnectionEdit";
import { parseAiConfigDeepLink, type AiConfigDeepLinkDraft } from "@/lib/ai/aiConfigDeepLink";
import { activeDesktopAiRuns, blockingDesktopAiRunsForQuit } from "@/lib/ai/desktopAiRunRegistry";
import type { GlobalNavigationEntry, GlobalNavigationKind, GlobalNavigationSurface } from "@/lib/navigation/navigationEntry";
import { navigationEntryKey } from "@/lib/navigation/navigationEntry";
import { canRestoreQueryNavigationEntry, captureSourceNavigationIdentity, matchesNavigationDataTab, navigationSourceTarget, navigationTableTarget, type SourceNavigationIdentity } from "@/lib/navigation/navigationRestoreTargets";
import { restoreGlobalNavigationEntry } from "@/lib/navigation/globalNavigationExecutor";

import {
  isBrowserReloadShortcut,
  isBrowserTaskManagerShortcut,
  isCaretBrowsingShortcut,
  shouldBlockCaretBrowsing,
  isCloseAllTabsShortcut,
  isSaveAllTabsShortcut,
  isCloseOtherTabsShortcut,
  isCloseTabShortcut,
  isReopenClosedTabShortcut,
  isOpenRecentTabsShortcut,
  isOpenRecentTablesShortcut,
  isCloseWindowShortcut,
  isCommitTransactionShortcut,
  isDisconnectAllActiveConnectionsShortcut,
  isEditTableStructureShortcut,
  isExecuteSqlInNewResultTabShortcut,
  isExecuteAllSqlShortcut,
  isExecuteSqlShortcut,
  isDefaultQueryShortcutTarget,
  isFocusSearchShortcut,
  isFocusWhereShortcut,
  isGoToColumnShortcut,
  isModRShortcut,
  handleTabHistoryNavigationShortcut,
  isNewQueryShortcut,
  isObjectSourceSaveShortcutTarget,
  isOpenConnectionPickerShortcut,
  isOpenDatabasePickerShortcut,
  isOpenPluginCenterShortcut,
  isOpenSchemaPickerShortcut,
  isOpenSettingsShortcut,
  isQuickOpenShortcut,
  isGlobalSearchShortcut,
  isResetZoomShortcut,
  isRefreshDataShortcut,
  isSaveShortcut,
  isSendSelectionToAiShortcut,
  isSidebarFocusedTarget,
  isSwitchToNextTabShortcut,
  isSwitchToPreviousTabShortcut,
  isToggleResultsPaneShortcut,
  isFocusResultGridShortcut,
  isFocusSqlEditorShortcut,
  isToggleAiPanelShortcut,
  isToggleSidebarShortcut,
  isToggleZenModeShortcut,
  isZoomInShortcut,
  isZoomOutShortcut,
  copyResultColumnIndexFromShortcut,
  saveShortcutSurface,
  switchToTabIndexFromShortcut,
  tabSwitcherDirectionFromShortcut,
  tabSwitcherReverseShortcut,
} from "@/lib/editor/keyboardShortcuts";
import { normalizeShortcutSettings } from "@/lib/editor/shortcutRegistry";
import { DBX_VIM_ACTION_EVENT, type DbxVimActionEvent } from "@/lib/editor/vimDbxActions";
import { canSaveSqlTab } from "@/lib/tabs/sqlTabSaveTarget";
import { initialTabSwitcherSelection, moveTabSwitcherSelection, tabSwitcherOrder } from "@/lib/tabs/tabSwitcher";
import { createModifierDoubleTapShortcutController, isModifierDoubleTapShortcut, matchesModifierDoubleTapShortcut } from "@/lib/editor/modifierDoubleTapShortcut";
import { createTabSwitcherKeyboardController } from "@/lib/tabs/tabSwitcherKeyboard";
import { formatShortcutDisplay } from "@/lib/editor/shortcutDisplay";
import { isShortcutEditingKeydown, isShortcutEditingTarget } from "@/lib/editor/shortcutRecorder";
import { connectionIsDorisFamilyCatalogCapable, supportsSqlFileExecution } from "@/lib/database/databaseCapabilities";
import { registerCopyActiveResultShortcut } from "@/lib/editor/queryActiveResultShortcut";
import { classifyAiSqlExecution } from "@/lib/ai/aiSqlExecutionPolicy";
import { aiSqlActionFeedback, type AiSqlActionOutcome, type AiSqlActionReport } from "@/lib/ai/aiSqlActionFeedback";
import type { SqlExecutionOutcome } from "@/lib/sql/sqlExecutionOutcome";
import { tabDisplayTitle } from "@/lib/tabs/tabPresentation";
import { buildAppendedEditorSql, buildDeduplicatedAppendedEditorSql } from "@/lib/ai/aiSqlAppend";
import { resolveAiSqlTargetTabId, type AiSqlApplyTargetMode } from "@/lib/ai/aiSqlTargetTab";
import { assessProductionSql } from "@/lib/database/productionSafety";
import { normalizeSqlExecutionTarget, sqlExecutionTargetCapabilities } from "@/lib/database/sqlExecutionTargetCapabilities";
import { buildHistoryAiAnalysisPrompt } from "@/lib/history/historyAiAnalysis";
import { countAvailableAgentDriverUpdates } from "@/lib/connection/agentDriverUpdateBadge";
import type { DriverStoreFocus, DriverStoreTab } from "@/lib/connection/agentDriverInstallHint";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { webPath } from "@/lib/common/webPath";
import { eventTargetAllowsNativeClipboard, shouldBlockAppNativeSelectAll } from "@/lib/common/clipboard";
import { APP_FONT_SANS_CSS_VAR, DATA_GRID_FONT_FAMILY_CSS_VAR, DEFAULT_DATA_GRID_FONT_FAMILY, DEFAULT_MONO_FONT_FAMILY, DEFAULT_UI_FONT_FAMILY, EDITOR_FONT_FAMILY_CSS_VAR, FONT_MONO_CSS_VAR } from "@/lib/app/appFonts";
import { DATA_GRID_TYPE_COLOR_KEYS, dataGridTypeColorCssVar, resolveActiveDataGridTypeColors } from "@/lib/dataGrid/dataGridTypeColorScheme";
import { rankSavedSqlHistory } from "@/lib/savedSql/savedSqlHistory";
import { getSqlFileDefaultSaveDirectory } from "@/lib/sqlFile/sqlFileUiState";
import { useUiFontFamilyPreview } from "@/composables/useUiFontFamilyPreview";
import { createUiScaleApplyQueue } from "@/lib/app/uiScaleApplyQueue";
import { savedSqlErrorMessage } from "@/lib/savedSql/savedSqlErrors";
import { savedSqlExportFileName } from "@/lib/savedSql/savedSqlExport";
import { subscribeSavedSqlLibraryChanges } from "@/lib/savedSql/savedSqlLibraryEvents";
import { savedSqlDefaultTargetForWrite } from "@/lib/savedSql/savedSqlExecutionTarget";
import { countActiveUpdateBlockingTasks } from "@/lib/app/appUpdateTaskGuard";
import { initSavedSqlEditorPositions, refreshSavedSqlEditorPositions } from "@/lib/app/savedSqlEditorPosition";
import { consumeDetachedTabTransfer, markTabWindowTransferAccepted, tabWindowTransferEntries } from "@/lib/tabs/tabWindowTransfer";
import { TAB_WINDOW_TRANSFER, useTabWindowTransfer } from "@/composables/useTabWindowTransfer";
import { restoreWorkspaceWindows } from "@/lib/app/workspaceWindows";
import { useWindowSettingsSync } from "@/composables/useWindowSettingsSync";
import { useWindowConnectionSync } from "@/composables/useWindowConnectionSync";
import { dismissOpenModalSurface } from "@/lib/ui/modalSurface";
import { hasTreeNodeDatabaseContext } from "@/lib/sidebar/treeNodeContext";
import { objectBrowserTablesToAiTreeNodes } from "@/lib/ai/objectBrowserToAiTargets";
import { aiTargetFromTab, type AiConversationBinding } from "@/lib/ai/aiConversationBinding";
import { queryErrorSelection, type AiExternalContextRequest } from "@/lib/ai/aiExternalContext";
import { isSchemaAware, isSingleDatabase, supportsConnectionQueryActions } from "@/lib/database/databaseFeatureSupport";
import { editorTableImportFailureMessage, runQueryTabTableImport, type SqlImportTableOriginContext } from "@/lib/import/verifyEditorTableImportTarget";
import { codeMirrorSqlDialect, codeMirrorSqlDialectForConnection, connectionObjectTreeNodeSchema, connectionUsesTreeSchemaMode, effectiveDatabaseTypeForConnection, kingbaseSqlDatabaseType, quoteFoldingDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { detectBlockedDdl, isInteractiveDdlBlockingEnabled } from "@/lib/sql/ddlExecutionGuard";
import type { CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { canFormatSqlForDatabaseType, formatSqlForEditing, sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { formatSqlSnapshotForSave } from "@/lib/sql/sqlFormatOnSave";
import { detectAndFormatStructured } from "@/lib/sql/autoFormat";
import { formatMongoShellText } from "@/lib/mongo/mongoFormatter";
import { detectAndFormatElasticsearchRequests } from "@/lib/elasticsearch/elasticsearchFormatter";
import { detectDatabaseFileType } from "@/lib/database/databaseFileDetection";
import { ensureJdbcxRuntimeDrivers } from "@/lib/database/jdbcxBuiltinDriver";
import { ensureRegisteredJdbcProductRuntimeDrivers } from "@/lib/database/jdbcProductProfiles";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import type { HistoryEntry } from "@/lib/backend/tauri";
import { resolveDefaultAiSchema, type AiAction } from "@/lib/ai/ai";
import { useBackgroundImage } from "@/composables/useBackgroundImage";
import ExternalSqlFileChangeDialog from "@/components/editor/ExternalSqlFileChangeDialog.vue";
import { loadStartupSshForwardIds, startupSshForwardPort } from "@/lib/connection/sshStartupForwarding";
import { resolveWindowContext } from "@/lib/app/windowContext";
import { openDetachedTabWindow } from "@/lib/app/detachedTabWindow";
import { DETACH_TAB_REQUEST_EVENT, type DetachTabRequestDetail } from "@/lib/tabs/detachedTableOpen";
import { FLOATING_OPEN_FILESYSTEM_EVENT, FLOATING_OPEN_WORKBENCH_EVENT, type FloatingOpenFilesystemPayload, type FloatingOpenWorkbenchPayload } from "@/lib/plugins/pluginFloatingWindow";
import { OPEN_PLUGIN_AI_CONVERSATION, type AiPluginConversationRequest } from "@/lib/ai/aiPluginConversation";
import type { PluginAiRecommendationHostUpdate } from "@/lib/plugins/pluginHostBridge";

const MultiDbExecuteDialog = defineAsyncComponent(() => import("@/components/editor/MultiDbExecuteDialog.vue"));
const AiAssistant = defineAsyncComponent(() => import("@/components/editor/AiAssistant.vue"));
const PluginWorkbenchTab = defineAsyncComponent(() => import("@/components/plugins/PluginWorkbenchTab.vue"));
const QueryHistory = defineAsyncComponent(() => import("@/components/editor/QueryHistory.vue"));
const RecentClosedTabsDialog = defineAsyncComponent(() => import("@/components/tabs/RecentClosedTabsDialog.vue"));
const SqlLibraryPanel = defineAsyncComponent(() => import("@/components/layout/SqlLibraryPanel.vue"));
const SqlFilesBookmarksDock = defineAsyncComponent(() => import("@/components/layout/SqlFilesBookmarksDock.vue"));
const DriverStorePage = defineAsyncComponent(() => import("@/components/config/DriverStoreDialog.vue"));
const PluginCenterPage = defineAsyncComponent(() => import("@/components/plugins/PluginContributionsPanel.vue"));
const PluginBottomDock = defineAsyncComponent(() => import("@/components/plugins/PluginBottomDock.vue"));
const EditorSettingsPage = defineAsyncComponent(() => import("@/components/editor/EditorSettingsDialog.vue"));
const TableCopyProgressDialog = defineAsyncComponent(() => import("@/components/objects/TableCopyProgressDialog.vue"));
const UpdateDialog = defineAsyncComponent(() => import("@/components/layout/UpdateDialog.vue"));
const CloseActionPromptDialog = defineAsyncComponent(() => import("@/components/layout/CloseActionPromptDialog.vue"));
const AiRunsClosePromptDialog = defineAsyncComponent(() => import("@/components/layout/AiRunsClosePromptDialog.vue"));
const BackgroundTasksClosePromptDialog = defineAsyncComponent(() => import("@/components/layout/BackgroundTasksClosePromptDialog.vue"));
const DraftPersistFailureDialog = defineAsyncComponent(() => import("@/components/layout/DraftPersistFailureDialog.vue"));
const LoginPage = defineAsyncComponent(() => import("@/components/auth/LoginPage.vue"));
const QuickOpenDialog = defineAsyncComponent(() => import("@/components/quick-open/QuickOpenDialog.vue"));
const TabSwitcherDialog = defineAsyncComponent(() => import("@/components/tabs/TabSwitcherDialog.vue"));
const QueryEditorDdlViewDialog = defineAsyncComponent(() => import("@/components/objects/DdlViewDialog.vue"));
const QueryEditorObjectSourceDialog = defineAsyncComponent(() => import("@/components/objects/ObjectSourceDialog.vue"));
const OracleTypeManagementDialog = defineAsyncComponent(() => import("@/components/objects/OracleTypeManagementDialog.vue"));

type AiAssistantHandle = {
  openPluginConversation: (request: AiPluginConversationRequest) => void;
  /** Single entry point for AI triggers outside the panel (#10058 R1/R3). */
  openExternalContext: (request: AiExternalContextRequest) => void;
  triggerAction: (action: AiAction, instruction?: string) => void;
  clearContextReferences: () => void;
  focusSearch: () => boolean;
  /** Opens a conversation by id (used by the background-run toast, §9). */
  selectConversationById: (conversationId: string) => void;
  /**
   * Settlement of an AI-initiated SQL action (#11962). The panel shows the
   * outcome inside the SQL block that started it, because the target editor tab
   * may not be on screen (#9902 keeps AI actions from moving the workspace).
   */
  reportAiSqlAction: (report: AiSqlActionReport) => void;
  prepareForWindowClose: () => Promise<void>;
};

type AuxiliarySearchSurface = "ai" | "history" | "sqlLibrary" | null;

const { t, locale: appLocale } = useI18n();
const startupProps = defineProps<{ startupAuthentication?: StartupAuthentication }>();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const tabWindowTransfer = useTabWindowTransfer({ canCloseEmptyWindow: () => !settingsPageTabOpen.value && !pluginCenterTabOpen.value && !driverStoreTabOpen.value });
provide(TAB_WINDOW_TRANSFER, tabWindowTransfer);
const navigationStore = useNavigationStore();
const settingsStore = useSettingsStore();
useWindowSettingsSync();
useWindowConnectionSync();
const { active: appBackgroundActive, backgroundObjectUrl: appBackgroundObjectUrl, backgroundImageStyle: appBackgroundImageStyle } = useBackgroundImage(settingsStore);
const editorFontFamilyStyle = useEditorFontFamilyStyle();
const { uiFontFamilyPreview } = useUiFontFamilyPreview();
const savedSqlStore = useSavedSqlStore();
const promptTemplateStore = usePromptTemplateStore();
let pluginTitleLocaleGeneration = 0;
watch(appLocale, async (locale) => {
  const generation = ++pluginTitleLocaleGeneration;
  try {
    const registry = createFrontendPluginRegistry(await api.listPlugins(), locale);
    if (generation !== pluginTitleLocaleGeneration) return;
    queryStore.localizePluginTabTitles((pluginId, contributionId, surface) =>
      surface === "filesystem" ? registry.listFilesystemProviders().find((entry) => entry.plugin.manifest.id === pluginId && entry.contribution.id === contributionId)?.contribution.label : registry.findUiContribution(pluginId, contributionId)?.contribution.label,
    );
  } catch (error) {
    console.warn("Failed to refresh localized plugin tab titles", error);
  }
});
const recentConnectionIds = ref<readonly string[]>(parseRecentConnectionIds(safeLocalStorageGet(RECENT_CONNECTION_IDS_STORAGE_KEY)));
connectionStore.setBeforeConnectHandler(async (config) => {
  const jdbcxRuntime = await ensureJdbcxRuntimeDrivers(config, api);
  const jdbcProductRuntimeBefore = JSON.stringify({
    connectionString: config.connection_string ?? null,
    driverClass: config.jdbc_driver_class ?? null,
    driverPaths: config.jdbc_driver_paths ?? [],
  });
  const jdbcProductRuntime = await ensureRegisteredJdbcProductRuntimeDrivers(config, api);
  if (jdbcxRuntime || jdbcProductRuntime) notifyComponentUpdatesChanged();
  const jdbcProductRuntimeAfter = JSON.stringify({
    connectionString: config.connection_string ?? null,
    driverClass: config.jdbc_driver_class ?? null,
    driverPaths: config.jdbc_driver_paths ?? [],
  });
  if (jdbcProductRuntime && jdbcProductRuntimeBefore !== jdbcProductRuntimeAfter && connectionStore.getConfig(config.id)) {
    await connectionStore.updateConnection(config);
  }
});
const { toast, dismissToast } = useToast();

function handleSqlFormatError(tabId: string, detail?: SqlFormatErrorDetail) {
  const message = detail ? formatSqlFormatErrorToast(detail, t) : t("toolbar.formatSqlFailed");
  const duration = detail ? 5000 : 3000;
  const action =
    detail?.line !== undefined
      ? {
          label: t("toolbar.formatSqlErrorLocate"),
          onClick: () => {
            dismissToast();
            if (!queryStore.activateTab(tabId)) return;
            queryStore.revealEditorPosition(tabId, { line: detail.line!, column: detail.column ?? 1 });
          },
        }
      : undefined;
  toast(message, duration, action);
}
const { isDark, themeMode, applyTheme, setThemeMode, writeRootToken } = useTheme();
const { isNavicatShell, menuBarCollapsed, setUiShell, toggleMenuBarCollapsed } = useUiShell();
const { activeCount: activeBackgroundTaskCount, tasks: backgroundTasks, cancelTask: cancelBackgroundTask } = useExportTracker();
const tableCopyTasks = useTableCopyTaskStore();
const trackedUpdateTaskCount = computed(() => countActiveUpdateBlockingTasks(activeBackgroundTaskCount.value, queryStore.tabs));
const {
  initialize: initializeUpdater,
  dispose: disposeUpdater,
  isPreparingUpdate,
  checkingUpdates,
  updateInfo,
  visibleUpdateInfo,
  updateCheckMessage,
  updateCheckFailed,
  showUpdateDialog,
  isDownloadingUpdate,
  downloadProgress,
  downloadRoute,
  downloadVersion,
  updateDownloaded,
  updateDownloadedVersion,
  isInstallingUpdate,
  updateReady,
  isIgnoringUpdate,
  activeTaskCount: activeUpdateTaskCount,
  hasUpdateAvailable,
  openUrl,
  checkUpdates,
  openLatestRelease,
  changeUpdateDownloadSource,
  ignoreCurrentVersion,
  restoreIgnoredVersion,
  ignoredReleaseVersion,
  downloadUpdateInBackground,
  cancelDownload,
  installDownloadedUpdate,
  restartApp,
} = useAppUpdater({
  getActiveTaskCount: () => trackedUpdateTaskCount.value,
  prepareForUpdate: async () => {
    if (!updatePreparation) throw new Error(t("updates.preparationNotReady"));
    return prepareUpdateWithDraftRecovery(() => updatePreparation!.prepare());
  },
});
const { setupFileDrop } = useFileDrop();
const { openSqlFile } = useSqlFilePicker();

const isDesktop = isTauriRuntime();
const componentUpdates = useComponentUpdates({ isDesktop: isDesktop || isUpdatePreviewMockEnabled() });
const windowContext = resolveWindowContext();
followMainWindowTitle(
  isDesktop && windowContext.kind === "main",
  () => settingsStore.editorSettings.mainWindowTitle,
  async (title) => (await import("@tauri-apps/api/window")).getCurrentWindow().setTitle(title),
);
const isDetachedWindowContext = windowContext.kind === "detached-tab";
if (isDesktop && windowContext.kind === "main") {
  followWindowLimit(
    () => settingsStore.editorSettings.allowSmallMainWindow,
    async (size) => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const { LogicalSize } = await import("@tauri-apps/api/dpi");
      await getCurrentWindow().setMinSize(size ? new LogicalSize(...size) : null);
    },
  );
}
const detachedContextTabId = windowContext.kind === "detached-tab" ? windowContext.tabId : undefined;
let updateWindowReady = false;
let updatePreparation: Awaited<ReturnType<typeof setupUpdatePreparation>> | undefined;
const translateUpdateSurface: UpdateConfigTranslator = (key, named) => (named ? t(key, named) : t(key));
/** Snapshot of every surface that must be closed before the installer may run. */
function updateBlockingConfigState(): UpdateBlockingConfigState {
  return {
    pendingAppClose: pendingAppCloseAction.value !== null,
    saveCloseConfirm: queryStore.showCloseConfirm && queryStore.isConfirmingAppClose,
    exitCloseConfirm: showCloseActionPrompt.value || showAiRunsClosePrompt.value || showBackgroundTasksClosePrompt.value || !!draftPersistFailure.value,
    connectionDialog: showConnectionDialog.value,
    saveSqlDialog: showSaveSqlDialog.value,
    ddlDialog: showQueryEditorDdlDialog.value,
    objectSourceDialog: showQueryEditorObjectSourceDialog.value,
    sqlParameterDialog: showSqlParameterDialog.value,
    dangerDialog: showDangerDialog.value || showResultChangesDialog.value,
    multiDbExecuteDialog: showMultiDbExecuteDialog.value,
    transferDialog: dialogs.showTransferDialog.value,
    sqlFileDialog: dialogs.showSqlFileDialog.value,
    tableImportDialog: dialogs.showTableImportDialog.value,
    mongoImportDialog: dialogs.showMongoImportDialog.value,
    dataGenerateDialog: dialogs.showTableDataGenerateDialog.value,
    databaseExportDialog: dialogs.showDatabaseExportDialog.value,
    schemaDiffDialog: dialogs.showSchemaDiffDialog.value,
    dataCompareDialog: dialogs.showDataCompareDialog.value,
    configPassphraseDialog: dialogs.showConfigPassphraseDialog.value,
    configPassphraseExportMode: dialogs.configPassphraseMode.value === "export",
    configConnectionSelectDialog: dialogs.showConfigConnectionSelectDialog.value,
    configConnectionSelectExportMode: dialogs.configConnectionSelectMode.value === "export",
    configUnencryptedExportConfirm: dialogs.showConfigUnencryptedExportConfirm.value,
    importLayoutConfirm: dialogs.showImportLayoutConfirm.value,
    configExportBusy: dialogs.configExportBusy.value,
    importApplying: dialogs.applyingImportSelection.value,
  };
}
async function initializeUpdatePreparation() {
  if (!isDesktop || updatePreparation) return;
  updatePreparation = await setupUpdatePreparation({
    translate: (key) => t(key),
    assertSafe() {
      if (!updateWindowReady) throw new UpdatePreparationError(t("updates.preparationNotReady"), "not_ready");
      if (trackedUpdateTaskCount.value > 0 || blockingDesktopAiRunsForUpdate().length > 0 || queryStore.tabs.some((tab) => tab.isCancelling || tab.isExplaining || tab.txnSessionId)) {
        throw new UpdatePreparationError(t("updates.preparationTasks"), "tasks");
      }
      if (queryStore.tabs.some((tab) => (tab.pendingDataChangeCount ?? 0) > 0 || tab.hasPendingDataEditorDraft)) {
        throw new UpdatePreparationError(t("updates.preparationDrafts"), "drafts");
      }
      const configBlock = describeConfigUpdateBlock(updateBlockingConfigState(), translateUpdateSurface);
      if (configBlock) throw new UpdatePreparationError(configBlock.message, configBlock.code);
    },
    async persist() {
      await nextTick();
      await queryStore.flushPendingPersist();
    },
  });
}

const activeAiRunCount = computed(() => (isDesktop ? activeDesktopAiRuns().length : 0));
/** Runs waiting for a write confirmation — the panel-entry badge shows these
 *  with a higher-priority indicator (parent PRD §4 line 71 / §9). */
const awaitingAiRunCount = computed(() => (isDesktop ? activeDesktopAiRuns().filter((run) => run.status === "awaiting_write_confirmation").length : 0));
const { mcpUpdateAvailable, refreshMcpUpdateStatus, handleMcpStatusChanged, applyMcpStatus, invalidateMcpUpdateStatus } = useMcpUpdateBadge({
  isDesktop,
  // Update availability remains visible when every auto-update switch is off;
  // the switches control installation, not whether the user can be reminded.
  updateNotificationsEnabled: () => true,
  shouldDeferRefresh: () => componentUpdates.updating.value,
});
const drawDesktopWindowFrame = shouldDrawDesktopWindowFrame(isMacOS(), isDesktop, isWindows());
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
let updateCheckTimer: ReturnType<typeof setInterval> | undefined;
const needsAuth = ref(!isDesktop && (startupProps.startupAuthentication?.required ?? true));
const authenticated = ref(isDesktop || (startupProps.startupAuthentication?.authenticated ?? false));
const setupRequired = ref(!isDesktop && (startupProps.startupAuthentication?.setup_required ?? false));
const loginBranding = ref(startupProps.startupAuthentication?.login_branding);
const { isMaximized: windowMaximized, isFullscreen: windowFullscreen } = useWindowControls();
// The Rust side injects this flag into the main window only when a compositing manager is
// running (see create_linux_main_window); detached-tab and plugin windows never get it.
const linuxCompositing = (window as unknown as { __DBX_LINUX_FLOATING__?: boolean }).__DBX_LINUX_FLOATING__ === true;
const drawLinuxFloatingFrame = computed(() =>
  shouldDrawLinuxFloatingFrame({
    isLinux: getPlatform() === "linux",
    isDesktop,
    isMainWindow: windowContext.kind === "main",
    compositing: linuxCompositing,
    showingAuthPage: setupRequired.value || (needsAuth.value && !authenticated.value),
    isMaximized: windowMaximized.value,
    isFullscreen: windowFullscreen.value,
  }),
);
watch(drawLinuxFloatingFrame, (enabled) => document.documentElement.classList.toggle("dbx-linux-floating", enabled), { immediate: true });
watch(
  () => settingsStore.editorSettings.fontSmoothing,
  (enabled) => document.documentElement.classList.toggle("dbx-font-smoothing", enabled),
  { immediate: true },
);
// Mirrors the template gate above the app shell. The backend liveness stream is registered
// against it so the web runtime only opens an authenticated subscription.
const appReady = computed(() => !setupRequired.value && (!needsAuth.value || authenticated.value));

const showConnectionDialog = ref(false);
const connectionDialogPrefill = ref<ConnectionDeepLinkDraft | null>(null);
const connectionDialogUpdate = ref<ConnectionEditPrefill | null>(null);
const connectionDialogInitialTab = ref<ConfigTab | undefined>(undefined);
if (isTauriRuntime() && !isDetachedWindowContext) {
  provide(PLUGIN_CONNECTION_EDITOR, {
    getFields: (connectionId) => pluginConnectionEditFields(resolveSavedConnectionForEdit(connectionId, connectionStore.connections)),
    openEdit: ({ connectionId, fields = {} }) => openConnectionUpdate({ source: "plugin", connectionId, patch: fields }),
  });
}
const settingsPageTabOpen = ref(false);
const settingsInitialTab = ref("appearance");
const settingsInitialSection = ref<string | undefined>(undefined);
const settingsNavigationRequestId = ref(0);
const settingsAiConfigDraft = ref<AiConfigDeepLinkDraft | null>(null);
const settingsAiConfigRequestId = ref(0);
const showQueryEditorDdlDialog = ref(false);
const showQueryEditorObjectSourceDialog = ref(false);
const driverStoreTabOpen = ref(false);
const driverStoreActive = ref(false);
const driverStoreActiveTab = ref<"agent" | "jdbc" | "storage" | "runtime">("agent");
const pluginCenterTabOpen = ref(false);
const pluginCenterActive = ref(false);
const pluginCenterFocus = ref<PluginCenterFocus | null>(null);
const connectionPluginProvider = ref<PluginCenterFocus | null>(null);
const settingsReturnSurface = ref<"query" | "driverStore" | "pluginCenter" | "welcome">("welcome");
const immediateSyncing = ref(false);
const showDriverStore = computed(() => driverStoreTabOpen.value && driverStoreActive.value);
const showPluginCenter = computed(() => pluginCenterTabOpen.value && pluginCenterActive.value);
const showSettingsPage = computed(() => Boolean(settingsPageTabOpen.value && settingsStore.settingsPageActive));
const isSpecialPageActive = computed(() => !isDetachedWindowContext && (driverStoreActive.value || pluginCenterActive.value || settingsStore.settingsPageActive));
const showQuickOpen = ref(false);
const quickOpenForceContent = ref(false);
const showTabSwitcher = ref(false);
const recentNavigationMode = ref<"tabs" | "tables">();
const recentNavigationOpen = ref(false);
function openRecentNavigation(mode: "tabs" | "tables") {
  recentNavigationMode.value = mode;
  recentNavigationOpen.value = true;
}

async function focusRecentTab(tabId: string) {
  await nextTick();
  if (!recentNavigationOpen.value && queryStore.activeTabId === tabId) {
    contentAreaRef.value?.focusActiveTabSurface(tabId);
  }
}
const tabSwitcherIndex = ref(0);
const agentDriverUpdateCount = ref(0);
const showHistory = ref(false);
const mcpHistoryRequest = ref<McpCallHistoryRequest | null>(null);

/** Settings → MCP asks for the call history: open the panel on its MCP view. */
function openMcpCallHistory(event?: Event) {
  // Keep the request across the async component's first load; nextTick alone
  // does not wait for QueryHistory to mount and receive an event.
  mcpHistoryRequest.value = { resource: event instanceof CustomEvent ? event.detail : undefined };
  openRightSidebarPanel("history");
}

watch(
  showHistory,
  (open) => {
    if (!open) mcpHistoryRequest.value = null;
  },
  // Also cancel a close/reopen in the same tick before the lazy panel mounts.
  { flush: "sync" },
);
const showAiPanel = ref(!isDetachedWindowContext && safeLocalStorageGet("dbx-ai-panel-open") === "true");
const isAiPanelMaximized = ref(false);
const isHistoryPanelMaximized = ref(false);
const isZenMode = ref(false);
const showSqlLibraryPanel = ref(safeLocalStorageGet("dbx-sql-library-open") === "true");
const sqlLibraryLocateRequest = ref<{ id: number; fileId: string } | null>(null);
let sqlLibraryLocateRequestId = 0;
watch(
  showSqlLibraryPanel,
  (open) => {
    if (!open) sqlLibraryLocateRequest.value = null;
  },
  { flush: "sync" },
);
const sqlFileLocateRequest = ref<{ id: number; path: string } | null>(null);
let sqlFileLocateRequestId = 0;
const showSqlFilePanel = ref(safeLocalStorageGet("dbx-sql-file-panel-open") === "true");
const sqlFilesDockOnLeft = ref(safeLocalStorageGet("dbx-sql-files-dock-side") === "left");
const showLeftSqlFilesDock = ref(sqlFilesDockOnLeft.value && showSqlFilePanel.value);
if (sqlFilesDockOnLeft.value) showSqlFilePanel.value = false;
const sqlFilesDockOpen = computed(() => showSqlFilePanel.value || showLeftSqlFilesDock.value);
const leftSqlFilesDockTarget = ref<HTMLDivElement | null>(null);
const rightSqlFilesDockTarget = ref<HTMLDivElement | null>(null);
const sqlFilesDockTarget = computed(() => (sqlFilesDockOnLeft.value ? leftSqlFilesDockTarget.value : rightSqlFilesDockTarget.value));
const sqlFilesDockTab = ref<"files" | "bookmarks">(safeLocalStorageGet("dbx-sql-files-dock-tab") === "bookmarks" ? "bookmarks" : "files");
watch(sqlFilesDockTab, (tab) => safeLocalStorageSet("dbx-sql-files-dock-tab", tab));
function setSqlFilesDockOpen(open: boolean) {
  if (!sqlFilesDockOnLeft.value) {
    setRightSidebarPanelOpen("sqlFile", open);
    return;
  }
  if (open) {
    if (isSpecialPageActive.value) activateQuerySurface();
    if (!sidebarOpen.value) setSidebarOpen(true);
  }
  showLeftSqlFilesDock.value = open;
}
function moveSqlFilesDock() {
  sqlFilesDockOnLeft.value = !sqlFilesDockOnLeft.value;
  safeLocalStorageSet("dbx-sql-files-dock-side", sqlFilesDockOnLeft.value ? "left" : "right");
  setSqlFilesDockOpen(true);
  if (sqlFilesDockOnLeft.value) closeRightSidebarPanel("sqlFile");
  else showLeftSqlFilesDock.value = false;
}
function openBookmarksPanel() {
  sqlFilesDockTab.value = "bookmarks";
  isZenMode.value = false;
  setSqlFilesDockOpen(true);
}
function toggleSqlFilesPanel() {
  const visible = sqlFilesDockOpen.value && (!sqlFilesDockOnLeft.value || sidebarOpen.value);
  const wasViewingBookmarks = sqlFilesDockTab.value === "bookmarks";
  sqlFilesDockTab.value = "files";
  setSqlFilesDockOpen(!visible || wasViewingBookmarks);
}
watch(
  sqlFilesDockOpen,
  (open) => {
    if (!isDetachedWindowContext) safeLocalStorageSet("dbx-sql-file-panel-open", String(open));
    if (!open) sqlFileLocateRequest.value = null;
  },
  { flush: "sync" },
);
const rightSidebarPanelRefs: Record<RightSidebarPanelId, typeof showAiPanel> = {
  ai: showAiPanel,
  history: showHistory,
  sqlLibrary: showSqlLibraryPanel,
  sqlFile: showSqlFilePanel,
};
const rightSidebarPanelStorageKeys: Partial<Record<RightSidebarPanelId, string>> = {
  ai: "dbx-ai-panel-open",
  sqlLibrary: "dbx-sql-library-open",
};
let lastOpenedRightSidebarPanel = RIGHT_SIDEBAR_PANEL_IDS.find((panelId) => rightSidebarPanelRefs[panelId].value);
const narrowWebViewport = isDesktop ? undefined : window.matchMedia?.("(width < 760px)");
const narrowWebLayout = ref(narrowWebViewport?.matches ?? false);
const wideSidebarOpen = ref(safeLocalStorageGet("dbx-sidebar-open") !== "false");
const narrowSidebarOpen = ref(false);
const sidebarOpen = computed(() => (narrowWebLayout.value ? narrowSidebarOpen.value : wideSidebarOpen.value));
const showWebSidebarOverlay = computed(() => narrowWebLayout.value && narrowSidebarOpen.value && !isZenMode.value);

function updateNarrowWebLayout(event: MediaQueryListEvent) {
  narrowWebLayout.value = event.matches;
  narrowSidebarOpen.value = false;
}

// Width budget of the workspace row (sidebar | editor | right panels), measured
// from the row itself so padding and window chrome are already excluded. The
// 200/320/240px minimums are the desktop 760px floor, so they stay off in the
// Web build and whenever the visible panels cannot fit them; the row then keeps
// its original shrink layout instead of overflowing (see lib/layout/workspaceMinimums).
const workspaceLayoutRef = ref<HTMLDivElement | null>(null);
const workspaceLayoutWidth = ref(0);
const workspaceColumnGap = ref(0);
const workspaceShortcutWidths = ref<number[]>([]);
let workspaceLayoutResizeObserver: ResizeObserver | undefined;
let workspaceLayoutChildObserver: MutationObserver | undefined;
const workspaceRightPanelCount = computed(() => {
  if (isZenMode.value || isSpecialPageActive.value) return 0;
  // A maximized right panel takes the whole row and hides the editor.
  if (isAiPanelMaximized.value || isHistoryPanelMaximized.value) return 0;
  // The AI panel also exists in detached windows; the SQL panels do not.
  const panels = [showAiPanel.value, !isDetachedWindowContext && showHistory.value, !isDetachedWindowContext && showSqlLibraryPanel.value, !isDetachedWindowContext && showSqlFilePanel.value];
  return panels.filter(Boolean).length;
});
const workspaceMinimumsActive = computed(() =>
  shouldApplyWorkspaceMinimums({
    availableWidth: workspaceLayoutWidth.value,
    // Detached windows never render the sidebar in the row.
    sidebarInFlow: !isDetachedWindowContext && sidebarOpen.value && !narrowWebLayout.value && !isZenMode.value,
    rightPanelCount: workspaceRightPanelCount.value,
    columnGap: workspaceColumnGap.value,
    fixedColumnWidths: workspaceShortcutWidths.value,
    desktop: isDesktop,
  }),
);

function observeWorkspaceLayout() {
  const element = workspaceLayoutRef.value;
  if (!isDesktop || !element || typeof ResizeObserver === "undefined") return;
  const measureRowOverhead = () => {
    workspaceColumnGap.value = Number.parseFloat(getComputedStyle(element).columnGap) || 0;
    workspaceShortcutWidths.value = Array.from(element.querySelectorAll<HTMLElement>(":scope > nav[data-plugin-shortcut-position]"), (bar) => bar.getBoundingClientRect().width);
  };
  // `contentRect` already excludes the row's own padding, so the measurement is
  // the space the panels actually share. ResizeObserver callbacks run before
  // paint, so the row never paints the wrong variant after 0 has been measured.
  workspaceLayoutResizeObserver = new ResizeObserver(([entry]) => {
    workspaceLayoutWidth.value = entry?.contentRect.width ?? 0;
    measureRowOverhead();
  });
  workspaceLayoutResizeObserver.observe(element);
  // The shortcut rail can mount after plugins load without resizing the row.
  workspaceLayoutChildObserver = new MutationObserver(measureRowOverhead);
  workspaceLayoutChildObserver.observe(element, { childList: true });
}
const aiPanelReady = ref(false);
void loadUiTuning();
const { sidebarWidth, aiPanelWidth, historyWidth, sqlLibraryWidth, sqlFilePanelWidth, tabBarWidth, tabBarCollapsed, startSidebarResize, startAiPanelResize, startHistoryResize, startSqlLibraryResize, startSqlFilePanelResize, startLeftTabBarResize, startRightTabBarResize, setTabBarCollapsed } =
  usePanelResize();
const aiAssistantRef = ref<AiAssistantHandle | null>(null);
provide(OPEN_PLUGIN_AI_CONVERSATION, (request) => {
  openAiPanel();
  return new Promise<void>((resolve) => {
    invokeWhenAiReady((handle) => {
      handle.openPluginConversation(request);
      resolve();
    });
  });
});
const appSidebarRef = ref<InstanceType<typeof AppSidebar> | null>(null);
const sidebarRevealRef = ref<InstanceType<typeof SidebarReveal> | null>(null);
const appTabBarRef = ref<InstanceType<typeof AppTabBar> | null>(null);
const settingsPageRef = ref<InstanceType<typeof EditorSettingsPage> | null>(null);
const contentAreaRef = ref<InstanceType<typeof SqlEditorWorkspace> | null>(null);
const lastFocusedAuxiliarySurface = ref<AuxiliarySearchSurface>(null);
const lastFocusedSidebarSurface = ref(false);

const selectedSql = ref("");
const cursorPos = ref(0);
const previewChangesAvailable = ref(false);
const formatSqlRequest = ref<{ id: number; tabId: string } | null>(null);
const compressSqlRequest = ref<{ id: number; tabId: string } | null>(null);
/** Toolbar `a`/`A`: keyword-only re-case for the acting editor (issue #11828). */
const keywordCaseRequest = ref<{ id: number; tabId: string; mode: "upper" | "lower" } | null>(null);
const activeOutputView = computed<TabOutputView>({
  get: () => activeTab.value?.uiState?.activeOutputView ?? "result",
  set: (view) => {
    const tab = activeTab.value;
    if (tab) queryStore.updateTabUiState(tab.id, { activeOutputView: view });
  },
});
const queryEditorDdlTarget = ref<{ connectionId: string; database: string; catalog?: string; schema?: string; tableName: string; objectType?: ObjectSourceKind; column?: SqlObjectNavigationTarget["ddlColumn"] } | null>(null);
const queryEditorObjectSourceTarget = ref<{
  connectionId: string;
  database: string;
  catalog?: string;
  schema?: string;
  name: string;
  objectType: ObjectSourceKind;
  initialEditing: boolean;
  signature?: string;
  relationName?: string;
  focusMember?: PackageMemberFocus;
} | null>(null);
const showSaveSqlDialog = ref(false);
const saveSqlDialogTabId = ref<string | null>(null);
const saveSqlObjectSourcePayload = ref<ObjectSourceSavePayload | null>(null);
const sqlLibrarySaveFeedbackId = ref(0);
const saveSqlConfirmButtonRef = ref<HTMLElement | { $el?: HTMLElement } | null>(null);
const sqlLibraryFlyAnimation = ref<{
  id: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
} | null>(null);
let sqlLibraryFlyAnimationTimer = 0;
const showMultiDbExecuteDialog = ref(false);
// Keep the execution owner alive when an active batch is minimized.
const multiDbExecuteMounted = useMountedOnce(() => showMultiDbExecuteDialog.value);
const multiDbExecuteDialogRef = ref<InstanceType<typeof MultiDbExecuteDialog>>();
const multiExecuteSourceValid = ref<() => boolean>();
const multiExecuteSql = ref("");
const multiExecuteSourceTabId = ref("");
const saveSqlName = ref("");
// The name we suggested from the tab title. Only a name that is still
// untouched can be auto-adjusted on a conflict — a name the user typed is
// never quietly saved under a different one.
const autoGeneratedSaveSqlName = ref<string | null>(null);
const ROOT_SAVED_SQL_FOLDER = "__root__";
const DATABASE_SAVED_SQL_FOLDER = "__database__";
const {
  selection: saveSqlFolderId,
  pending: saveSqlFolderCreationPending,
  isCreating: isCreatingSaveSqlFolder,
  newFolderName: saveSqlNewFolderName,
  startCreating: startCreatingSaveSqlFolder,
  cancelCreating: cancelCreateSaveSqlFolder,
  confirmCreating: confirmCreateSaveSqlFolder,
  reset: resetSaveSqlFolderSelection,
  invalidate: invalidateSaveSqlFolderSelection,
  select: selectSaveSqlFolder,
} = useSaveSqlFolderSelection(ROOT_SAVED_SQL_FOLDER);
const saveSqlNewFolderInputRef = ref<InstanceType<typeof Input> | null>(null);
const pendingSaveAndCloseTabId = ref<string | null>(null);
const pendingPrevActiveTabId = ref<string | null>(null);
const pendingSaveShouldCloseTab = ref(true);
let pendingRoutineClosePlan: ReturnType<typeof queryStore.captureRoutineWorkspaceClose> | undefined;
const pendingCloseActionChoice = ref(false);
const showAiRunsClosePrompt = ref(false);
// 后台任务运行中退出的确认框（#13281）：仅 quit 需要确认，hide（最小化到托盘）不中断任务。
const showBackgroundTasksClosePrompt = ref(false);
let backgroundTasksQuitConfirmed = false;
const blockingAiRunCount = computed(() => (isDesktop ? blockingDesktopAiRunsForQuit().length : 0));
let aiRunsQuitConfirmed = false;

const activeTab = computed(() => queryStore.tabs.find((t) => t.id === queryStore.activeTabId));
const pluginAiRecommendationsByTab = ref<Record<string, PluginAiRecommendationHostUpdate>>({});
const activePluginAiRecommendations = computed(() => {
  const tab = activeTab.value;
  if (!tab || tab.mode !== "plugin-workbench" || !tab.pluginWorkbench) return undefined;
  return pluginAiRecommendationsByTab.value[tab.id];
});

function updatePluginAiRecommendations(tabId: string, update: PluginAiRecommendationHostUpdate): void {
  const tab = queryStore.tabs.find((candidate) => candidate.id === tabId);
  if (!tab?.pluginWorkbench || tab.pluginWorkbench.pluginId !== update.pluginId || tab.pluginWorkbench.contributionId !== update.contributionId) return;
  const expectedWorkbenchId = typeof tab.pluginWorkbench.context?.workbenchId === "string" ? tab.pluginWorkbench.context.workbenchId : undefined;
  if (expectedWorkbenchId && update.workbenchId && expectedWorkbenchId !== update.workbenchId) return;
  pluginAiRecommendationsByTab.value = { ...pluginAiRecommendationsByTab.value, [tabId]: update };
}
// Plugin workbench tabs stay mounted once opened (hidden via v-show): an
// iframe moved out of the DOM reloads from scratch, so KeepAlive/ContentArea
// remounts flash the whole webview and drop its live session state.
const mountedPluginWorkbenchTabs = computed(() => queryStore.tabs.filter((tab) => tab.mode === "plugin-workbench" && tab.pluginWorkbench));
type PluginWorkbenchTabHandle = { refresh: () => Promise<unknown> };
const pluginWorkbenchTabRefs = new Map<string, PluginWorkbenchTabHandle>();
let detachedEventUnlisteners: Array<() => void> = [];
let floatingEventUnlisteners: Array<() => void> = [];
let detachedCloseInProgress = false;
const detachedDropTargetTabId = ref<string | null>(null);
const showDetachedClosePrompt = ref(false);

function isDetachableTab(tab: QueryTab | undefined): tab is QueryTab {
  return !!tab && (tab.mode === "query" || tab.mode === "data");
}

async function emitDetachedEvent(event: string, payload: unknown) {
  if (!isDesktop) return;
  const { emit } = await import("@tauri-apps/api/event");
  await emit(event, payload);
}

async function isPointOverMainTabBar(position: { x: number; y: number }): Promise<boolean> {
  if (isDetachedWindowContext) return false;
  // In the split workspace every pane's strip (and the special-surfaces bar)
  // carries the anchor; a point over any of them is a return-to-main drop.
  const tabBars = Array.from(document.querySelectorAll<HTMLElement>("[data-main-tab-bar]"));
  if (tabBars.length === 0) return false;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const currentWindow = getCurrentWindow();
    const [innerPosition, scaleFactor] = await Promise.all([currentWindow.innerPosition(), currentWindow.scaleFactor()]);
    const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    return tabBars.some((tabBar) => {
      const rect = tabBar.getBoundingClientRect();
      const left = innerPosition.x + rect.left * safeScale;
      const top = innerPosition.y + rect.top * safeScale;
      const right = innerPosition.x + rect.right * safeScale;
      const bottom = innerPosition.y + rect.bottom * safeScale;
      return position.x >= left && position.x <= right && position.y >= top && position.y <= bottom;
    });
  } catch {
    return false;
  }
}

async function handleDetachedTabDragging(payload: unknown) {
  if (isDetachedWindowContext) return;
  const data = payload as { tabId?: unknown; x?: unknown; y?: unknown } | null;
  if (typeof data?.tabId !== "string" || typeof data.x !== "number" || typeof data.y !== "number") return;
  detachedDropTargetTabId.value = (await isPointOverMainTabBar({ x: data.x, y: data.y })) ? data.tabId : null;
}

async function handleDetachedTabDropped(payload: unknown) {
  if (isDetachedWindowContext) return;
  const data = payload as { tabId?: unknown; x?: unknown; y?: unknown } | null;
  const pointerIsOverTabBar = typeof data?.x === "number" && typeof data.y === "number" ? await isPointOverMainTabBar({ x: data.x, y: data.y }) : false;
  const shouldReturn = typeof data?.tabId === "string" && (detachedDropTargetTabId.value === data.tabId || pointerIsOverTabBar);
  detachedDropTargetTabId.value = null;
  if (!shouldReturn) return;
  await handleDetachedReturnRequested(payload);
}

async function finishDetachedWindowClose() {
  if (!isDetachedWindowContext) return;
  detachedCloseInProgress = true;
  await aiAssistantRef.value?.prepareForWindowClose();
  await api.approveDetachedWindowClose().catch(() => {});
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow()
    .close()
    .catch(() => {});
}

async function requestDetachedReturn(reason: "return" | "close" = "return") {
  if (!isDetachedWindowContext || !detachedContextTabId || detachedCloseInProgress) return;
  const tab = activeTab.value;
  if (!tab) {
    if (reason === "close") await closeDetachedTabAndWindow();
    return;
  }
  if (reason === "close" && queryStore.isTabDirty(tab)) {
    showDetachedClosePrompt.value = true;
    return;
  }
  if (reason === "close") {
    await closeDetachedTabAndWindow();
    return;
  }
  await persistDetachedReturnRequest(reason);
}

async function closeDetachedTabAndWindow() {
  if (!detachedContextTabId) return;
  try {
    // X means explicitly discard this detached tab. Delete the durable
    // handoff before closing so a subsequent startup/lost-window recovery
    // cannot resurrect a tab the user chose to remove.
    await api.deleteDetachedTabHandoff(detachedContextTabId);
    showDetachedClosePrompt.value = false;
    await finishDetachedWindowClose();
  } catch (error: any) {
    detachedCloseInProgress = false;
    toast(error?.message || String(error), 5000);
  }
}

async function persistDetachedReturnRequest(reason: "return" | "close") {
  if (!detachedContextTabId) return;
  try {
    const handoff = await queryStore.prepareDetachedTab(detachedContextTabId, { activeOutputView: activeOutputView.value });
    await api.saveDetachedTabHandoff(detachedContextTabId, handoff);
    detachedCloseInProgress = true;
    await emitDetachedEvent("dbx:detached-tab-return-requested", { tabId: detachedContextTabId, revision: handoff.revision, reason });
  } catch (error: any) {
    detachedCloseInProgress = false;
    toast(error?.message || String(error), 5000);
  }
}

async function saveDetachedTabBeforeClose() {
  if (!detachedContextTabId) return;
  const tab = activeTab.value;
  if (!tab) return;
  const saved = await saveTabForCloseAll(detachedContextTabId);
  if (!saved || queryStore.isTabDirty(tab)) return;
  showDetachedClosePrompt.value = false;
  await closeDetachedTabAndWindow();
}

async function discardDetachedTabBeforeClose() {
  if (!detachedContextTabId) return;
  queryStore.discardTabChanges(detachedContextTabId);
  showDetachedClosePrompt.value = false;
  await closeDetachedTabAndWindow();
}

function cancelDetachedTabClose() {
  showDetachedClosePrompt.value = false;
}

async function handleDetachedHeaderDragStart(position: { x: number; y: number }) {
  if (!detachedContextTabId) return;
  await emitDetachedEvent("dbx:detached-tab-dragging", { tabId: detachedContextTabId, x: position.x, y: position.y });
}

async function handleDetachedHeaderDragging(position: { x: number; y: number }) {
  if (!detachedContextTabId) return;
  await emitDetachedEvent("dbx:detached-tab-dragging", { tabId: detachedContextTabId, x: position.x, y: position.y });
}

async function handleDetachedHeaderDragEnd(position: { x: number; y: number }) {
  if (!detachedContextTabId) return;
  try {
    const handoff = await queryStore.prepareDetachedTab(detachedContextTabId, { activeOutputView: activeOutputView.value });
    await api.saveDetachedTabHandoff(detachedContextTabId, handoff);
    await emitDetachedEvent("dbx:detached-tab-dropped", { tabId: detachedContextTabId, revision: handoff.revision, x: position.x, y: position.y });
  } catch (error: any) {
    toast(error?.message || String(error), 5000);
  }
}

async function handleDetachedCloseRequested(payload: unknown) {
  const tabId = (payload as { tabId?: unknown } | null)?.tabId;
  if (typeof tabId !== "string" || tabId !== detachedContextTabId) return;
  await requestDetachedReturn("close");
}

async function handleDetachedReturnComplete(payload: unknown) {
  const tabId = (payload as { tabId?: unknown } | null)?.tabId;
  if (!isDetachedWindowContext || tabId !== detachedContextTabId) return;
  await finishDetachedWindowClose();
}

async function handleDetachedTabReady(payload: unknown) {
  if (isDetachedWindowContext) return;
  const data = payload as { tabId?: unknown; revision?: unknown } | null;
  if (typeof data?.tabId !== "string") return;
  const handoff = await api.loadDetachedTabHandoff(data.tabId).catch(() => null);
  if (!handoff || handoff.tabId !== data.tabId) return;
  if (typeof data.revision === "number" && handoff.revision !== data.revision) return;
  queryStore.removeTabAfterDetachedReady(data.tabId);
  await queryStore.flushPendingPersist();
}

async function handleDetachedTabLost(payload: unknown) {
  if (isDetachedWindowContext) return;
  const tabId = (payload as { tabId?: unknown } | null)?.tabId;
  if (typeof tabId !== "string") return;
  const handoff = await api.loadDetachedTabHandoff(tabId).catch(() => null);
  if (!handoff || handoff.tabId !== tabId) return;
  try {
    await queryStore.adoptDetachedTab(handoff);
    // Persist the adopted tab before dropping the durable handoff so an
    // interrupted shutdown cannot lose it from both stores.
    await queryStore.flushPendingPersist();
    await api.deleteDetachedTabHandoff(tabId);
  } catch (error) {
    console.warn("[DBX][detached-tab:lost-restore:error]", error);
  }
}

async function handleDetachedReturnRequested(payload: unknown) {
  if (isDetachedWindowContext) return;
  const data = payload as { tabId?: unknown; revision?: unknown } | null;
  if (typeof data?.tabId !== "string") return;
  const handoff = await api.loadDetachedTabHandoff(data.tabId).catch(() => null);
  if (!handoff || handoff.tabId !== data.tabId) return;
  if (typeof data.revision === "number" && handoff.revision !== data.revision) return;
  try {
    await queryStore.adoptDetachedTab(handoff);
    // Persist before deleting the handoff so the returned tab exists in at
    // least one durable store at every point of the flow.
    await queryStore.flushPendingPersist();
    await api.deleteDetachedTabHandoff(data.tabId);
    await emitDetachedEvent("dbx:detached-tab-return-complete", { tabId: data.tabId });
  } catch (error: any) {
    toast(error?.message || String(error), 5000);
  }
}

async function initDetachedWindow() {
  if (!isDetachedWindowContext || !detachedContextTabId) return;
  await settingsStore.initEditorSettings();
  await Promise.all([settingsStore.initDesktopSettings(), connectionStore.initFromDisk(), initSavedSqlEditorPositions(), savedSqlStore.initFromStorage(), settingsStore.initAiConfigs().catch((error) => console.error("[STARTUP] settingsStore.initAiConfigs failed", error))]);
  const handoff = await api.loadDetachedTabHandoff(detachedContextTabId);
  if (!handoff) {
    toast(t("tabs.detachedTabUnavailable"), 5000);
    await finishDetachedWindowClose();
    return;
  }
  await queryStore.adoptDetachedTab(handoff);
  await queryStore.hydrateSavedSqlTabs();
  if (handoff.runtime.activeOutputView) activeOutputView.value = handoff.runtime.activeOutputView;
  const { emit } = await import("@tauri-apps/api/event");
  await emit("dbx:detached-tab-ready", { tabId: detachedContextTabId, revision: handoff.revision });
}

async function setupDetachedWindowEvents() {
  if (!isDesktop) return;
  try {
    detachedEventUnlisteners.push(await subscribeSavedSqlLibraryChanges(() => savedSqlStore.refreshFromStorage()));
  } catch (error) {
    console.warn("[DBX][saved-sql:subscribe:error]", error);
  }
  const { listen } = await import("@tauri-apps/api/event");
  const events: Array<[string, (payload: unknown) => Promise<void>]> = isDetachedWindowContext
    ? [
        ["dbx:detached-tab-close-requested", handleDetachedCloseRequested],
        ["dbx:detached-tab-return-complete", handleDetachedReturnComplete],
      ]
    : [
        ["dbx:detached-tab-ready", handleDetachedTabReady],
        ["dbx:detached-tab-return-requested", handleDetachedReturnRequested],
        ["dbx:detached-tab-dragging", handleDetachedTabDragging],
        ["dbx:detached-tab-dropped", handleDetachedTabDropped],
        ["dbx:detached-tab-lost", handleDetachedTabLost],
        [
          "dbx:open-ai-settings",
          async () => {
            openSettings("ai");
            await raiseMainWindow();
          },
        ],
      ];
  for (const [event, handler] of events) {
    detachedEventUnlisteners.push(await listen(event, (message) => void (handler as (payload: unknown) => Promise<void>)(message.payload)));
  }
}

// A floating plugin window hosts a single widget and has no shell of its own, so
// its shell-bound navigation is forwarded here (emitTo "main"): raise this window
// and open the tab the widget asked for. Payloads are validated field by field —
// they cross a window boundary, and a malformed one must not open a half-titled tab.
async function raiseMainWindow() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const currentWindow = getCurrentWindow();
  await currentWindow.show().catch(() => undefined);
  await currentWindow.unminimize().catch(() => undefined);
  await currentWindow.setFocus().catch(() => undefined);
}

async function handleFloatingOpenWorkbench(payload: unknown) {
  const data = payload as Partial<FloatingOpenWorkbenchPayload> | null;
  if (typeof data?.pluginId !== "string" || typeof data.contributionId !== "string") return;
  const context = data.context && typeof data.context === "object" ? data.context : undefined;
  await raiseMainWindow();
  queryStore.openPluginWorkbench(data.pluginId, data.contributionId, {
    ...(typeof data.title === "string" && data.title ? { title: data.title } : {}),
    ...(context ? { context } : {}),
    forceNew: data.forceNew === true,
  });
}

async function handleFloatingOpenFilesystem(payload: unknown) {
  const data = payload as Partial<FloatingOpenFilesystemPayload> | null;
  if (typeof data?.pluginId !== "string" || typeof data.providerId !== "string") return;
  const context = data.context && typeof data.context === "object" ? data.context : undefined;
  await raiseMainWindow();
  queryStore.openPluginFilesystem(data.pluginId, data.providerId, {
    ...(typeof data.title === "string" && data.title ? { title: data.title } : {}),
    ...(typeof data.rootUri === "string" && data.rootUri ? { rootUri: data.rootUri } : {}),
    ...(typeof context?.connectionId === "string" ? { connectionId: context.connectionId } : {}),
    ...(typeof context?.uri === "string" ? { currentUri: context.uri } : {}),
  });
}

async function setupFloatingWindowEvents() {
  if (!isDesktop || isDetachedWindowContext) return;
  const { listen } = await import("@tauri-apps/api/event");
  floatingEventUnlisteners.push(await listen(FLOATING_OPEN_WORKBENCH_EVENT, (message) => void handleFloatingOpenWorkbench(message.payload)));
  floatingEventUnlisteners.push(await listen(FLOATING_OPEN_FILESYSTEM_EVENT, (message) => void handleFloatingOpenFilesystem(message.payload)));
  // A floating window whose renderer dies cannot dismiss itself (frameless, and
  // nothing inside it runs), so the main window reaps silent ones.
  const { startFloatingWindowReaper } = await import("@/lib/plugins/pluginFloatingWindow");
  floatingEventUnlisteners.push(startFloatingWindowReaper());
}

async function detachTab(tab: QueryTab, position?: { x: number; y: number }) {
  if (isDetachedWindowContext || !isDetachableTab(tab)) return;
  try {
    const handoff = await queryStore.prepareDetachedTab(tab.id, { activeOutputView: tab.id === queryStore.activeTabId ? activeOutputView.value : (tab.uiState?.activeOutputView ?? "result") });
    await api.saveDetachedTabHandoff(tab.id, handoff);
    const result = await openDetachedTabWindow(tab.id, tab.title, position);
    if (!result.opened) {
      await api.deleteDetachedTabHandoff(tab.id);
      toast(result.error ? `${t("tabs.openInNewWindowFailed")} ${result.error}` : t("tabs.openInNewWindowFailed"), 7000);
    }
  } catch (error: any) {
    await api.deleteDetachedTabHandoff(tab.id).catch(() => {});
    toast(error?.message || String(error), 5000);
  }
}

// #13308: table tabs opened while "open tables in a detached window" is on ask
// to be detached once their first load settles.
function handleDetachTabRequest(event: Event) {
  const detail = (event as CustomEvent<DetachTabRequestDetail>).detail;
  if (!detail?.tabId) return;
  const tab = queryStore.tabs.find((entry) => entry.id === detail.tabId);
  if (tab) void detachTab(tab);
}

watch(
  () => activeTab.value?.mode,
  (mode) => {
    if (!supportsZenMode(mode)) isZenMode.value = false;
  },
);

function supportsZenMode(mode: QueryTab["mode"] | undefined) {
  return mode === "data" || mode === "nacos";
}

watch(activeOutputView, (view) => {
  if (isDetachedWindowContext && detachedContextTabId) {
    void queryStore.flushDetachedTabPersistence(detachedContextTabId, { activeOutputView: view }).catch(() => {});
  }
});

function toggleZenMode() {
  if (!supportsZenMode(activeTab.value?.mode)) return;
  isZenMode.value = !isZenMode.value;
}

const externalSqlFileChanges = useExternalSqlFileChanges({
  activeTab,
  recreateFile: async (tab) => {
    const result = await writeExternalSqlTab(tab, { expectedMissing: true });
    if (result === "retry") toast(t("externalSqlFile.changedAgain"), 5000);
    return result === "saved";
  },
  saveAsFile: (tab) => saveExternalSqlTabAs(tab),
  closeTab: (tab) => queryStore.closeTab(tab.id),
  reportError: (message) => toast(message, 5000),
});
const externalSqlFilePrompt = externalSqlFileChanges.pendingPrompt;

const activeConnection = computed(() => {
  const tab = activeTab.value;
  return tab ? connectionStore.getConfig(tab.connectionId) : undefined;
});

function supportsGenericNewQuery(connection: ConnectionConfig | undefined): boolean {
  if (!connection) return false;
  // Some specialized connections use the same entry to open their dedicated
  // workbench (for example MQ or Nacos), so those remain valid actions even
  // though they do not support a generic SQL editor.
  if (quickConnectionOpenTarget(connection).kind !== "query") return true;
  return supportsConnectionQueryActions(effectiveDatabaseTypeForConnection(connection) ?? connection.db_type);
}

const canCreateNewQuery = computed(() => connectionStore.connections.some((connection) => supportsGenericNewQuery(connection)));

// Oracle manual-mode indicator derived from the RESOLVED database type (an
// Oracle connection uses the agent runtime but reports db_type "oracle"), so
// the toolbar's Commit/Rollback visibility can apply the Oracle dirty-state rule
// without inferring Oracle from the raw transport type.

function updateAgentDriverUpdateCount(count: number) {
  agentDriverUpdateCount.value = count;
}

async function refreshAgentDriverUpdateCount() {
  if (!isDesktop) return;
  try {
    const drivers = await api.listInstalledAgents();
    updateAgentDriverUpdateCount(countAvailableAgentDriverUpdates(drivers));
  } catch {
    // Driver update availability is only a badge hint; keep the existing count if the registry cannot be reached.
  }
}

function restoreHistorySql(sql: string, entry: HistoryEntry) {
  const target = resolveHistorySqlRestoreTarget({
    entry,
    activeTab: activeTab.value,
    firstConnectionId: connectionStore.connections[0]?.id,
    connections: connectionStore.connections,
    getConfig: (connectionId) => connectionStore.getConfig(connectionId),
  });
  if (!target) return;

  const tab = activeTab.value;
  if (tab && canReuseTabForHistoryRestore(tab, target)) {
    queryStore.updateSql(tab.id, sql);
  } else {
    queryStore.createTab(target.connectionId, target.database, undefined, "query", target.schema, sql, undefined, { forceNew: true });
  }

  if (target.connectionId) {
    connectionStore.activeConnectionId = target.connectionId;
    connectionStore.ensureConnected(target.connectionId).catch(() => {});
  }
}

const executableSql = computed(() => {
  const tab = activeTab.value;
  return tab
    ? resolveExecutableSql(tab.sql, selectedSql.value, {
        mode: settingsStore.editorSettings.executeMode,
        cursorPos: cursorPos.value,
      })
    : "";
});

// Descendants only need to know whether there is anything to run. Handing them the SQL text itself
// would re-render the whole editor shell on every keystroke.
// `/\S/` stops at the first character that is not whitespace; `trim()` copied the whole script per keystroke.
const hasExecutableSql = computed(() => /\S/.test(executableSql.value));

async function resolveActiveExecutableSql(snapshot?: SqlExecutionSnapshot, executionTab?: QueryTab) {
  const tab = executionTab ?? activeTab.value;
  if (!tab) return "";
  const connection = connectionStore.getConfig(tab.connectionId) ?? activeConnection.value;
  const selection = tab.editorSelection;
  const fallbackSelectedSql = tab.id === activeTab.value?.id ? selectedSql.value : selection && selection.anchor !== selection.head ? tab.sql.slice(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head)) : "";
  return await resolveExecutableSqlWithBackend(snapshot?.fullSql ?? tab.sql, snapshot?.selectedSql ?? fallbackSelectedSql, {
    mode: settingsStore.editorSettings.executeMode,
    cursorPos: snapshot?.cursorPos ?? (tab.id === activeTab.value?.id ? cursorPos.value : (selection?.head ?? 0)),
    databaseType: connection?.db_type,
    syntaxDialect: snapshot?.syntaxDialect ?? (connection?.db_type === "jdbc" ? codeMirrorSqlDialectForConnection(connection) : undefined),
    mongoQueryLanguage: tab.mongoQueryLanguage,
  });
}

const blockDangerousRedisCommands = computed({
  get: () => settingsStore.editorSettings.blockDangerousRedisCommands,
  set: (value: boolean) => settingsStore.updateEditorSettings({ blockDangerousRedisCommands: value }),
});
const databaseRequiredSignal = ref(0);
const databaseRequiredTabId = ref<string | null>(null);
const connectionRequiredSignal = ref(0);
const connectionRequiredTabId = ref<string | null>(null);
const pendingToolbarExecutionSnapshot = ref<SqlExecutionSnapshot & { tabId?: string }>();
const sqlExecutionDangerStore = useSqlExecutionDangerStore();
const productionSafetyStore = useProductionSafetyStore();

function promptActiveDatabaseSelection(tabId?: string) {
  const tab = tabId ? queryStore.tabs.find((candidate) => candidate.id === tabId) : activeTab.value;
  if (!tab) return;
  databaseRequiredTabId.value = tab.id;
  databaseRequiredSignal.value += 1;
  toast(t("editor.selectDatabaseRequired"), 2500);
}

function promptActiveConnectionSelection(tabId?: string) {
  const tab = tabId ? queryStore.tabs.find((candidate) => candidate.id === tabId) : activeTab.value;
  if (!tab) return;
  connectionRequiredTabId.value = tab.id;
  connectionRequiredSignal.value += 1;
  toast(t("editor.selectConnectionRequired"), 2500);
}

const {
  dangerSql,
  pendingDangerKind,
  dangerDialogMode,
  dangerBlockedOperations,
  showResultChangesDialog,
  onResultChangesConfirm,
  confirmReplaceResultGroupChanges,
  confirmRepeatedStatement,
  showDangerDialog,
  suppressDangerConfirm,
  tryExecute,
  tryExecuteInNewResultTab,
  doExecute,
  cancelActiveExecution,
  requestDangerConfirmation,
  openDdlBlockedDialog,
  tryExplain,
  onDangerConfirm,
  showSqlParameterDialog,
  sqlParameterSourceSql,
  sqlParameterNames,
  sqlParameterDatabaseType,
  sqlParameterEnabledSyntaxes,
  onSqlParametersConfirm,
  prepareMultiExecute,
  executeTargetSql,
  explainMode,
} = useSqlExecution({
  activeTab,
  activeConnection,
  executableSql,
  resolveExecutableSql: resolveActiveExecutableSql,
  activeOutputView,
  blockDangerousRedisCommands,
  onMissingDatabase: promptActiveDatabaseSelection,
  onMissingConnection: promptActiveConnectionSelection,
  requestDangerConfirmation: (request) => sqlExecutionDangerStore.requestConfirmation(request),
  onExecutionStarted: (editorViewportRequestId) => contentAreaRef.value?.acceptQueryEditorExecutionViewport(editorViewportRequestId),
  onExecutionCancelled: (editorViewportRequestId) => contentAreaRef.value?.cancelQueryEditorExecutionViewport(editorViewportRequestId),
  // A dialog-parked execution reports its real outcome here, not from tryExecute
  // (#11962): that call returned as soon as the dialog opened.
  onDeferredExecutionSettled: (outcome) => settleDeferredAiSqlAction(outcome),
});

function captureActiveEditorExecutionSnapshot(tabId: string) {
  const snapshot = contentAreaRef.value?.captureQueryEditorExecutionSnapshot?.(tabId);
  pendingToolbarExecutionSnapshot.value = snapshot ? { ...snapshot, tabId } : undefined;
}

function requestActiveEditorExecute(source?: "pointer" | "keyboard", tabId?: string) {
  const snapshot = pendingToolbarExecutionSnapshot.value;
  pendingToolbarExecutionSnapshot.value = undefined;
  const targetTabId = tabId ?? (source === "pointer" ? snapshot?.tabId : undefined);
  if (source === "pointer" && snapshot && snapshot.tabId === targetTabId) {
    void tryExecute(snapshot, { tabId: targetTabId });
    return;
  }
  if (contentAreaRef.value?.requestQueryEditorExecute?.(targetTabId)) return;
  void tryExecute(undefined, targetTabId ? { tabId: targetTabId } : undefined);
}

// A pointer press can move focus and collapse the selection before the click
// lands, so reuse the snapshot the toolbar captured on pointerdown — the same
// path 「执行」and 「在新结果页执行」already take (#17415).
function requestActiveEditorExecuteAll(source?: "pointer" | "keyboard", tabId?: string) {
  const snapshot = pendingToolbarExecutionSnapshot.value;
  pendingToolbarExecutionSnapshot.value = undefined;
  const targetTabId = tabId ?? (source === "pointer" ? snapshot?.tabId : undefined) ?? activeTab.value?.id;
  if (source === "pointer" && snapshot && snapshot.tabId === targetTabId) {
    void tryExecute(snapshot, { tabId: targetTabId });
    return;
  }
  if (contentAreaRef.value?.requestQueryEditorExecuteAll?.(targetTabId)) return;
  const tab = targetTabId ? queryStore.tabs.find((t) => t.id === targetTabId) : activeTab.value;
  void tryExecute(tab?.sql ?? undefined, targetTabId ? { tabId: targetTabId } : undefined);
}

/**
 * Executes the editor request. A snapshot may ask for a run without the
 * client-side deadline (long PL/SQL scripts); the toast only shows once the run
 * really started, because it can still be refused or parked on a dialog.
 */
function runEditorExecution(tabId: string | undefined, override?: SqlExecutionOverride) {
  const deadlineOverride = executionDeadlineOverride(override);
  void tryExecute(override, { tabId, ...(deadlineOverride === undefined ? {} : { timeoutSecsOverride: deadlineOverride }) }).then((outcome) => {
    if (deadlineOverride === 0 && outcome.status === "started") toast(t("editor.scriptExecutionNoTimeout"));
  });
}

const pendingRoutineSaves = new Set<string>();
async function saveRoutineToDatabase(tabId: string) {
  const tab = queryStore.tabs.find((item) => item.id === tabId);
  const connection = tab && connectionStore.getConfig(tab.connectionId);
  if (!tab || !connection || pendingRoutineSaves.has(tabId)) return;
  const sql = contentAreaRef.value?.captureQueryEditorExecutionSnapshot?.(tabId)?.fullSql ?? tab.sql;
  pendingRoutineSaves.add(tabId);
  try {
    const result = await saveRoutineDefinitionToDatabase(tab, sql, { connection, tabs: queryStore.tabs, execute: tryExecute, isCurrent: () => queryStore.tabs.includes(tab) && connectionStore.getConfig(tab.connectionId) === connection });
    if (result?.status === "started" && result.ok) toast(t("objects.sourceSaved"), 2000);
  } catch (error: unknown) {
    toast(t("objects.sourceSaveFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    pendingRoutineSaves.delete(tabId);
  }
}

function requestActiveEditorExecuteInNewResultTab(source?: "pointer" | "keyboard", tabId?: string) {
  const snapshot = pendingToolbarExecutionSnapshot.value;
  pendingToolbarExecutionSnapshot.value = undefined;
  const targetTabId = tabId ?? (source === "pointer" ? snapshot?.tabId : undefined);
  if (source === "pointer" && snapshot && snapshot.tabId === targetTabId) {
    void tryExecuteInNewResultTab(snapshot, { tabId: targetTabId });
    return;
  }
  if (contentAreaRef.value?.requestQueryEditorExecuteInNewResultTab?.(targetTabId)) return;
  void tryExecuteInNewResultTab(undefined, targetTabId ? { tabId: targetTabId } : undefined);
}

const toolbarAgentDriverUpdateCount = computed(() => Math.max(agentDriverUpdateCount.value, componentUpdates.driverUpdateCount.value));
const toolbarDriverUpdateCount = computed(() => toolbarAgentDriverUpdateCount.value);
const toolbarJdbcUpdateAvailable = computed(() => componentUpdates.jdbcUpdateAvailable.value);
const toolbarMcpUpdateAvailable = computed(() => mcpUpdateAvailable.value || componentUpdates.mcpUpdateAvailable.value);
const toolbarHasUpdateAvailable = computed(() =>
  showToolbarUpdateAction({
    appUpdateAvailable: hasUpdateAvailable.value,
    driverUpdateCount: toolbarDriverUpdateCount.value,
    jdbcUpdateAvailable: toolbarJdbcUpdateAvailable.value,
    mcpUpdateAvailable: toolbarMcpUpdateAvailable.value,
    pluginUpdateCount: componentUpdates.pluginUpdateCount.value,
    driverUpdateNotificationsEnabled: settingsStore.editorSettings.driverUpdateNotificationsEnabled,
    componentUpdatesRunning: componentUpdates.updating.value,
  }),
);
const showDriverStoreUpdateBadge = computed(() =>
  driverStoreUpdateBadgeCount(settingsStore.editorSettings.autoUpdateDrivers, settingsStore.editorSettings.autoUpdateJdbc, toolbarDriverUpdateCount.value, toolbarJdbcUpdateAvailable.value, settingsStore.editorSettings.driverUpdateNotificationsEnabled),
);
const showMcpSettingsUpdateBadge = computed(() => showMcpUpdateBadge(settingsStore.editorSettings.autoUpdateMcp, toolbarMcpUpdateAvailable.value));
const manualCheckingAllUpdates = ref(false);
const checkingAllUpdates = computed(() => manualCheckingAllUpdates.value || checkingUpdates.value || componentUpdates.loading.value);
const updatingAllUpdates = ref(false);

// Per-group editor toolbars call back into this App-owned orchestration. The
// group focuses itself on pointerdown/focusin before any toolbar event, so the
// acting tab is passed explicitly instead of relying on the focused group.
// Declared above the provide: the object references the variable itself, while
// the lazy getter safely reads later-declared update-count refs at render time.
const specialPageTabs = computed(() => ({
  settingsOpen: settingsPageTabOpen.value,
  settingsActive: settingsStore.settingsPageActive,
  pluginCenterOpen: pluginCenterTabOpen.value,
  pluginCenterActive: pluginCenterActive.value,
  driverStoreOpen: driverStoreTabOpen.value,
  driverStoreActive: driverStoreActive.value,
  driverUpdateCount: showDriverStoreUpdateBadge.value,
}));
provide(GROUP_TAB_BAR_PORTAL, createGroupTabBarPortal(isSpecialPageActive));
provide(EDITOR_TOOLBAR_ACTIONS, {
  canNewQuery: canCreateNewQuery,
  newQuery: (groupId: string) => {
    lastFocusedSidebarSurface.value = false;
    queryStore.focusGroup(groupId);
    void newQuery({ preferredSource: "tab" });
  },
  explainMode,
  blockDangerousRedisCommands,
  databaseRequiredSignalFor: (tabId: string) => (databaseRequiredTabId.value === tabId ? databaseRequiredSignal.value : 0),
  connectionRequiredSignalFor: (tabId: string) => (connectionRequiredTabId.value === tabId ? connectionRequiredSignal.value : 0),
  captureExecutionSnapshot: captureActiveEditorExecutionSnapshot,
  toolbarExecute: requestActiveEditorExecute,
  toolbarExecuteAll: requestActiveEditorExecuteAll,
  toolbarExecuteInNewResultTab: requestActiveEditorExecuteInNewResultTab,
  cancelExecution: (tabId: string) => cancelActiveExecution(tabId),
  explain: (tabId: string) => tryExplain(undefined, { tabId }),
  formatSql: formatActiveSql,
  compressSql: compressActiveSql,
  toggleSqlKeywordCase,
  saveSql: (tabId: string) => void openSaveSqlDialog(tabId),
  ...(isDesktop
    ? {
        saveSqlAsLocalFile: (tabId: string) => {
          const tab = queryStore.tabs.find((item) => item.id === tabId);
          if (tab?.savedSqlId) void saveExternalSqlTabAs(tab, tab.title);
        },
      }
    : {}),
  saveObjectSourceLocal: (tabId: string, replaceRoutine?: boolean) => void saveObjectSourceTabToLocal(tabId, replaceRoutine),
  saveObjectSourceToLibrary: (tabId: string) => openObjectSourceSaveToLibraryDialogForTab(tabId),
  saveObjectSourcePayloadToLibrary: (payload: ObjectSourceSavePayload) => openObjectSourceSaveToLibraryDialog(payload),
  saveRoutineToDatabase: (tabId: string) => void saveRoutineToDatabase(tabId),
  saveAllTabs: (tabIds?: string[]) => void handleSaveAllTabs(tabIds),
  openRecentTabs: () => openRecentNavigation("tabs"),
  openRecentTables: () => openRecentNavigation("tables"),
  openSqlFile,
  importResultArchive,
  pasteSqlInCondition: pasteClipboardAsSqlInCondition,
  multiExecute: requestMultiDbExecute,
  previewChanges: requestActiveEditorPreviewChanges,
  changeConnection: changeActiveConnection,
  changeCatalog: changeActiveCatalog,
  changeDatabase: changeActiveDatabase,
  changeSchema: changeActiveSchema,
  setDefaultDatabase: setActiveDatabaseAsDefault,
  clearDefaultDatabase: clearActiveDefaultDatabase,
  specialPageTabs,
  activateSettingsPage,
  closeSettingsPage,
  activatePluginCenter: () => openPluginCenterPage(pluginCenterFocus.value),
  closePluginCenter: closePluginCenterPage,
  activateDriverStore: () => openDriverStorePage(),
  closeDriverStore: closeDriverStorePage,
});

// Upstream "preview changes" entry: dormant until the group toolbar wires the
// preview-changes button into the workspace routing (see merge notes).
function requestActiveEditorPreviewChanges() {
  void contentAreaRef.value?.requestQueryEditorPreviewChanges?.();
}

const multiExecuteDatabaseType = ref<DatabaseType>();
const multiExecuteInitialTargets = ref<Array<{ connectionId: string; catalog?: string; database: string; schema?: string }>>([]);
const multiExecuteLaunchId = ref(0);
const multiExecuteManualTransaction = ref(false);
// Launch-time input only. MultiDbExecuteDialog copies this into its immutable
// batch context before the first target starts; execution never reads this ref.
const multiExecuteSourceOffset = ref<number>();
const multiExecuteSyntaxDialect = ref<CodeMirrorSqlDialectName>();

function multiExecuteTargetLabel(target: { connectionId: string; catalog?: string; database: string; schema?: string }): string {
  const connection = connectionStore.getConfig(target.connectionId);
  return [connection?.name || target.connectionId, target.catalog, target.database, target.schema].filter((value) => value !== undefined && value !== "").join(" / ");
}

async function executeMultiDbTarget(input: { target: MultiDbExecutionTarget; sourceTabId: string; sql: string; scopeId: string; context: Readonly<MultiDbExecutionContext>; isCancellationRequested: () => boolean }) {
  const tab = queryStore.tabs.find((candidate) => candidate.id === input.sourceTabId);
  const connection = connectionStore.getConfig(input.target.connectionId);
  if (!tab || !connection) return { status: "failed" as const, errorMessage: t("multiDbExecute.targetMissingConnection") };
  return executeTargetSql({
    tab,
    connection,
    sql: input.sql,
    executionTarget: input.target,
    resultRun: {
      batchId: input.context.batchId,
      title: multiExecuteTargetLabel(input.target),
      target: input.target,
    },
    sourceOffset: input.context.sourceOffset,
    syntaxDialect: codeMirrorSqlDialectForConnection(connection),
    manualTransaction: input.context.manualTransaction,
    connectionScript: input.context.connectionScript,
    blockDangerousRedisCommands: blockDangerousRedisCommands.value,
    targetLabel: multiExecuteTargetLabel(input.target),
    // The confirmation must list the whole fan-out, not just this target.
    batchTargetLabels: input.context.targets.map(multiExecuteTargetLabel),
    scopeId: input.scopeId,
    isCancellationRequested: input.isCancellationRequested,
    scriptSourceValid: multiExecuteSourceValid.value,
    targetContext: sqlExecutionTargetCapabilities(connection)?.provider.toExecutionContext(input.target, connection),
  });
}

async function cancelMultiDbTarget(_sourceTabId: string, scopeId?: string): Promise<void> {
  if (scopeId) await queryStore.cancelMultiDbExecutionScope(scopeId);
}

function cancelPendingMultiDbTarget(scopeId: string): void {
  sqlExecutionDangerStore.cancelScope(scopeId);
  productionSafetyStore.cancelScope(scopeId);
}

async function requestMultiDbExecute() {
  const tab = activeTab.value;
  if (showMultiDbExecuteDialog.value || multiDbExecuteDialogRef.value?.reopenIfRunning()) return;
  if (!tab || !activeConnection.value || tab.txnSessionId) return;
  const sourceTabId = tab.id;
  const sourceConnection = connectionStore.getConfig(tab.connectionId) ?? activeConnection.value;
  const sourceTarget = normalizeSqlExecutionTarget(sourceConnection, {
    connectionId: tab.connectionId,
    ...(tab.catalog ? { catalog: tab.catalog } : {}),
    database: tab.database,
    ...(tab.schema ? { schema: tab.schema } : {}),
  });
  await prepareMultiExecute(async (sql, sourceOffset, sourceValid) => {
    // A parameter dialog can outlive another launch.
    if (showMultiDbExecuteDialog.value || multiDbExecuteDialogRef.value?.reopenIfRunning()) return;
    multiExecuteSourceValid.value = sourceValid;
    multiExecuteSql.value = sql;
    multiExecuteSourceOffset.value = sourceOffset;
    multiExecuteSyntaxDialect.value = codeMirrorSqlDialectForConnection(sourceConnection);
    multiExecuteLaunchId.value += 1;
    multiExecuteSourceTabId.value = sourceTabId;
    multiExecuteManualTransaction.value = tab.autoCommit === false;
    multiExecuteDatabaseType.value = effectiveDatabaseTypeForConnection(sourceConnection);
    multiExecuteInitialTargets.value = [sourceTarget];
    showMultiDbExecuteDialog.value = true;
  });
}

const dialogs = useDialogSources();
const { getDatabaseOptions } = useDatabaseOptions({ activate: false });
const { openLineageTarget, openDatabaseSearchTarget, openDiagramTarget, openObjectBrowserTableTarget, onStructureEditorSaved, openTableTarget } = useNavigationTargets(dialogs);
const { onExecuteSql, onReloadData, onPaginate, onSort } = useDataGridActions(activeTab, {
  confirmReplacePendingResultChanges: confirmReplaceResultGroupChanges,
  confirmRepeatedStatement,
});
const { setupTauriListeners, cleanupTauriListeners } = useTauriEvents({
  openTableTarget,
  openSqlFilePath,
  openDbFilePath,
  openConnectionDeepLink,
  closeActiveSurface,
  openAiConfigDeepLink,
  openPluginInstallDeepLink,
  refreshPluginWorkbenches,
});
const {
  showCloseActionPrompt,
  pendingAppCloseAction,
  isQuitPrepared,
  draftPersistFailure,
  finishCloseWithRequiredPersist,
  discardDraftsAndClose,
  cancelPendingAppClose,
  cancelAppQuit,
  chooseQuit,
  chooseMinimize,
  cancelCloseActionPrompt,
  performCloseAction,
  setupCloseActionPromptListener,
  cleanupCloseActionPromptListener,
} = useCloseActionPrompt({
  requestClose: requestAppClose,
  onQuitCancelled: () => queryStore.cancelClosePendingTab(),
  persist: () => queryStore.flushPendingPersist(),
  settleWorkspaces: isDesktop ? settlePendingRoutines : undefined,
  canClose: isDesktop ? canCloseRoutineWorkspaces : undefined,
  beforeQuit: disposeRuntimeBeforeQuit,
  quitConnections: () => ({
    enabled: settingsStore.editorSettings.disconnectConnectionsOnExit,
    connectionIds: connectionStore.connectedIds,
    disconnect: (connectionId) => connectionStore.disconnect(connectionId, { skipTabHandling: true, markClosedByUser: true }),
  }),
  onReset: resetPendingAppClose,
  onCloseError: (error) => toast(String(error), 8000),
});
useVisibilityChange();
useWebDavAutoUpload();
useS3AutoUpload();
useSnippetAutoUpload();
const { cancelQueuedBackups } = useScheduledDatabaseBackups({ scheduler: true });

const appVersion = ref("");
const isClassicLayout = computed(() => settingsStore.editorSettings.appLayout === "classic" || isNavicatShell.value);
const workspaceEditorClass = computed(() => workspaceEditorClasses({ minimumsActive: workspaceMinimumsActive.value, classic: isClassicLayout.value, detached: isDetachedWindowContext }));
const workspacePanelClass = computed(() => workspacePanelClasses({ minimumsActive: workspaceMinimumsActive.value }));
const isVerticalTabPlacement = computed(() => settingsStore.editorSettings.tabPlacement === "left" || settingsStore.editorSettings.tabPlacement === "right");

// Every pane's vertical strip writes back to this shared width/collapse state.
function startTabBarResize(event: PointerEvent) {
  if (settingsStore.editorSettings.tabPlacement === "right") {
    startRightTabBarResize(event);
    return;
  }
  startLeftTabBarResize(event);
}

function toggleTabBarCollapsed() {
  setTabBarCollapsed(!tabBarCollapsed.value);
}

function openSettings(initialTab = "appearance", initialSection?: string) {
  settingsInitialTab.value = initialTab;
  settingsInitialSection.value = initialSection;
  settingsNavigationRequestId.value += 1;
  if (!settingsStore.settingsPageActive) {
    settingsReturnSurface.value = showDriverStore.value ? "driverStore" : showPluginCenter.value ? "pluginCenter" : activeTab.value ? "query" : "welcome";
  }
  activateSettingsPage();
}

async function runImmediateFileSnapshotUpload(upload: (includeSecrets: boolean) => Promise<string>) {
  if (immediateSyncing.value) return;
  immediateSyncing.value = true;
  await nextTick();

  try {
    const secretsStatus = await api.webdavSyncSecretsStatus();
    toast(await upload(secretsStatus.enabled && secretsStatus.hasSavedPassphrase), 3000);
  } catch (error: any) {
    toast(error?.message || String(error), 5000);
  } finally {
    immediateSyncing.value = false;
  }
}

async function openImmediateSync() {
  const syncMethod = readSyncMethod();
  if (syncMethod === "snippet" || syncMethod === "local") {
    openSettings("sync", syncMethod === "snippet" ? "sync-snippet" : "sync-local");
    return;
  }
  if (syncMethod === "s3") {
    const s3Config = readS3AutoUploadConfig().s3Config;
    if (!s3Config) {
      openSettings("sync", "sync-s3");
      return;
    }
    await runImmediateFileSnapshotUpload(async (secretsAvailable) => {
      const selection = readS3BackupSelection();
      const includeSecrets = Boolean((selection?.includeSecrets ?? secretsAvailable) && secretsAvailable);
      const summary = await api.s3SyncUpload(s3Config, settingsStore.editorSettings, undefined, includeSecrets, selection);
      recordS3SyncSuccess(s3Config);
      const currentConfig = readS3AutoUploadConfig();
      const isCurrent = Boolean(currentConfig.enabled && currentConfig.s3Config && s3SyncTarget(currentConfig.s3Config) === s3SyncTarget(s3Config));
      writeS3LastUploadAt(s3Config, Date.now(), isCurrent);
      return t("settings.syncS3UploadSuccess", { bytes: summary.bytes, bucket: summary.bucket, key: summary.objectKey });
    });
    return;
  }
  const webDavConfig = readWebDavAutoUploadConfig().webDavConfig;
  if (!webDavConfig) {
    openSettings("sync", "sync-webdav");
    return;
  }
  await runImmediateFileSnapshotUpload(async (secretsAvailable) => {
    const selection = readWebDavBackupSelection();
    const includeSecrets = Boolean((selection?.includeSecrets ?? secretsAvailable) && secretsAvailable);
    const summary = await api.webdavSyncUpload(webDavConfig, settingsStore.editorSettings, undefined, includeSecrets, selection);
    recordWebDavSyncSuccess(webDavConfig);
    const currentConfig = readWebDavAutoUploadConfig();
    const isCurrent = Boolean(currentConfig.enabled && currentConfig.webDavConfig && webDavSyncTarget(currentConfig.webDavConfig) === webDavSyncTarget(webDavConfig));
    writeWebDavLastUploadAt(webDavConfig, Date.now(), isCurrent);
    return t("settings.syncUploadSuccess", { bytes: summary.bytes, path: summary.remotePath });
  });
}

type MainContentSurface = "query" | "settings" | "driverStore" | "pluginCenter";

function activateMainContentSurface(surface: MainContentSurface) {
  if (showWebSidebarOverlay.value) setSidebarOpen(false);
  settingsStore.settingsPageActive = surface === "settings";
  driverStoreActive.value = surface === "driverStore";
  pluginCenterActive.value = surface === "pluginCenter";
  lastFocusedSidebarSurface.value = false;
}

watch(
  () => settingsStore.settingsNavigationRequest,
  (request) => {
    if (!request) return;
    openSettings(request.tab, request.section);
    settingsStore.clearSettingsNavigationRequest(request.id);
  },
);

function activateSettingsPage() {
  settingsPageTabOpen.value = true;
  activateMainContentSurface("settings");
}

function activateQuerySurface() {
  activateMainContentSurface("query");
}

async function focusRequestedObjectBrowserSearch(event: Event) {
  const tabId = objectBrowserSearchFocusTabId(event);
  if (!tabId) return;
  await nextTick();
  let remainingFrames = 8;
  const focusWhenReady = () => {
    if (queryStore.activeTabId !== tabId || contentAreaRef.value?.focusSearch()) return;
    remainingFrames -= 1;
    if (remainingFrames > 0) window.requestAnimationFrame(focusWhenReady);
  };
  focusWhenReady();
}

function activateOpenSpecialPageFallback() {
  if (settingsPageTabOpen.value) {
    activateMainContentSurface("settings");
    return;
  }
  if (driverStoreTabOpen.value) {
    activateMainContentSurface("driverStore");
    return;
  }
  if (pluginCenterTabOpen.value) {
    activateMainContentSurface("pluginCenter");
  }
}

function closeSettingsPage() {
  if (settingsPageRef.value) {
    activateSettingsPage();
    settingsPageRef.value.requestClose();
    return;
  }
  // An async settings page that has not mounted cannot have an edited draft.
  finishCloseSettingsPage();
}

function finishCloseSettingsPage() {
  settingsPageTabOpen.value = false;
  if (settingsReturnSurface.value === "driverStore" && driverStoreTabOpen.value) {
    activateMainContentSurface("driverStore");
    return;
  }
  if (settingsReturnSurface.value === "pluginCenter" && pluginCenterTabOpen.value) {
    activateMainContentSurface("pluginCenter");
    return;
  }
  if (driverStoreTabOpen.value) {
    activateMainContentSurface("driverStore");
    return;
  }
  if (pluginCenterTabOpen.value) {
    activateMainContentSurface("pluginCenter");
    return;
  }
  activateMainContentSurface("query");
}

const driverStoreFocus = ref<DriverStoreFocus | null>(null);

function openDriverStorePage(target?: DriverStoreTab | DriverStoreFocus | null) {
  if (typeof target === "string") {
    driverStoreActiveTab.value = target;
    driverStoreFocus.value = null;
  } else if (target && target.target === "tab") {
    driverStoreActiveTab.value = target.tab;
    driverStoreFocus.value = null;
  } else {
    driverStoreFocus.value = target ?? null;
  }
  driverStoreTabOpen.value = true;
  activateMainContentSurface("driverStore");
  pluginCenterActive.value = false;
}

function closeDriverStorePage() {
  driverStoreTabOpen.value = false;
  // Keep another open special page visible when closing the active one. The
  // previous implementation always switched to the query surface, which
  // cleared pluginCenterActive and made an already-open Plugin Center tab
  // disappear together with Driver Manager.
  if (pluginCenterTabOpen.value) {
    activateMainContentSurface("pluginCenter");
  } else if (settingsPageTabOpen.value) {
    activateMainContentSurface("settings");
  } else {
    activateMainContentSurface("query");
  }
  driverStoreActiveTab.value = "agent";
  driverStoreFocus.value = null;
}

function openPluginCenterPage(focus?: PluginCenterFocus | null) {
  pluginCenterFocus.value = focus ?? null;
  pluginCenterTabOpen.value = true;
  activateMainContentSurface("pluginCenter");
}

provide(OPEN_PLUGIN_SETTINGS, () => openPluginCenterPage({ section: "settings" }));

function closePluginCenterPage() {
  pluginCenterTabOpen.value = false;
  pluginCenterFocus.value = null;
  if (driverStoreTabOpen.value) {
    activateMainContentSurface("driverStore");
  } else if (settingsPageTabOpen.value) {
    activateMainContentSurface("settings");
  } else {
    activateMainContentSurface("query");
  }
}

function openPluginConnectionDialog(pluginId: string, providerId: string) {
  connectionPluginProvider.value = { pluginId, providerId };
  showConnectionDialog.value = true;
}
async function checkAllUpdates() {
  if (manualCheckingAllUpdates.value || componentUpdates.updating.value) return;
  manualCheckingAllUpdates.value = true;
  const startedAt = Date.now();
  try {
    // A user-triggered check must replace any in-flight background snapshot that may predate the update,
    // and must keep running even when the toolbar update entry is hidden (without forcing the modal open).
    const [, componentRefresh] = await Promise.allSettled([checkUpdates({ openDialog: false }), componentUpdates.refresh({ force: true })]);
    if (componentRefresh.status === "fulfilled" && componentRefresh.value) syncToolbarComponentUpdateState();
    const remaining = 500 - (Date.now() - startedAt);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  } finally {
    manualCheckingAllUpdates.value = false;
  }
}

function openDriverStoreFromUpdate(target?: DriverStoreTab) {
  finishCloseSettingsPage();
  openDriverStorePage(target);
}

function handleToolbarUpdateClick() {
  showUpdateDialog.value = true;
  void checkAllUpdates();
}

function syncToolbarComponentUpdateState() {
  agentDriverUpdateCount.value = componentUpdates.driverUpdateCount.value;
  applyMcpStatus(componentUpdates.mcpUpdateAvailable.value);
  // 组件更新是权威来源；丢弃轮询期间发出的旧快照，避免其晚返回后重新点亮更新入口。
  invalidateMcpUpdateStatus();
}

function handleComponentUpdatesChanged() {
  void componentUpdates.refresh({ force: true }).then((refreshed) => {
    if (refreshed) syncToolbarComponentUpdateState();
  });
}

function pluginUpdateBlockMessage(block: PluginUpdateBlock): string {
  if (block.reason === "connections") return `${block.pluginName}: ${t("pluginPlatform.updateBlockedByConnections", { labels: block.connections })}`;
  const key = block.reason === "operations" ? "pluginPlatform.updateBlockedByOperations" : "pluginPlatform.updateInProgress";
  return `${block.pluginName}: ${t(key)}`;
}

function reportComponentUpdateResult(result: Awaited<ReturnType<typeof componentUpdates.installCategory>>) {
  const updatedComponents = [result.drivers > 0 ? t("settings.updateDrivers") : "", result.jdbc ? t("settings.updateJdbc") : "", result.mcp ? t("settings.updateMcp") : "", result.plugins > 0 ? t("settings.updatePlugins") : ""].filter(Boolean);
  // Only a clean refresh is authoritative; a failed registry check must not clear stale toolbar state.
  if (result.failed.length === 0) syncToolbarComponentUpdateState();
  if (result.plugins > 0) notifyComponentPluginsUpdated();
  if (result.drivers > 0 || result.jdbc) notifyComponentDriverUpdatesChanged();
  if (updatedComponents.length) toast(t("updates.componentsAutoUpdated", { components: updatedComponents.join(t("updates.componentListSeparator")) }));
  if (result.blockedDrivers.length) {
    toast(t("driverStore.driverUpdateBlocked", { labels: updateBlockerLabels(result.blockedDrivers).join(", ") }), 8000);
  } else if (result.skippedDrivers > 0) toast(t("updates.componentsAutoUpdateSkipped"), 6000);
  const otherFailureCount = result.failed.length - result.blockedPlugins.length;
  const failureMessages = [result.blockedPlugins.map(pluginUpdateBlockMessage).join("\n"), otherFailureCount > 0 ? t("updates.componentsAutoUpdateFailed", { count: otherFailureCount }) : ""].filter(Boolean);
  if (failureMessages.length) toast(failureMessages.join("\n"), 8000);

  if (
    shouldCloseUpdateCenterAfterComponentUpdate({
      failedCount: result.failed.length,
      skippedDriverCount: result.skippedDrivers,
      hasAppUpdate: hasUpdateAvailable.value,
      remainingComponentUpdateCount: componentUpdates.totalUpdateCount.value,
    })
  ) {
    showUpdateDialog.value = false;
  }
}

async function rememberComponentUpdatesForRestartedApp(plan: PendingComponentUpdatePlan = { kind: "auto" }) {
  const fromVersion = appVersion.value || updateInfo.value?.current_version || (await api.getAppVersion().catch(() => ""));
  return markPendingComponentUpdatesAfterAppUpdate(fromVersion, updateInfo.value?.latest_version || "", plan);
}

async function consumePendingComponentUpdatesAfterRestart() {
  const currentVersion = await api.getAppVersion().catch(() => "");
  if (currentVersion && !appVersion.value) appVersion.value = currentVersion;
  const pending = takePendingComponentUpdatesAfterAppRestart(currentVersion);
  if (!pending) return;
  // 丢弃重启过程中发出的后台 MCP 轮询：它们可能读到升级前快照，晚返回后会覆盖权威结果。
  invalidateMcpUpdateStatus();
  reportComponentUpdateResult(await runPendingComponentUpdatePlan(pending, componentUpdates));
}

async function installDownloadedUpdateWithComponentUpdates() {
  await rememberComponentUpdatesForRestartedApp();
  await installDownloadedUpdate();
}

async function restartAppWithComponentUpdates() {
  await rememberComponentUpdatesForRestartedApp();
  await restartApp();
}

function installComponentUpdates(category: ComponentUpdateCategory) {
  return componentUpdates.installCategory(category).then(reportComponentUpdateResult);
}

function availableComponentUpdateCategories(): ComponentUpdateCategory[] {
  const categories: ComponentUpdateCategory[] = [];
  if (toolbarDriverUpdateCount.value > 0) categories.push("drivers");
  if (toolbarJdbcUpdateAvailable.value) categories.push("jdbc");
  if (toolbarMcpUpdateAvailable.value) categories.push("mcp");
  if (componentUpdates.pluginUpdateCount.value > 0) categories.push("plugins");
  return categories;
}

function continueAppUpdateWithComponents(categories: ComponentUpdateCategory[]) {
  return continuePreparedAppUpdate({
    hasComponentUpdates: categories.length > 0,
    restartOnly: updateReady.value,
    rememberComponentUpdates: () => rememberComponentUpdatesForRestartedApp({ kind: "manual", categories }),
    installComponents: async () => {
      reportComponentUpdateResult(await componentUpdates.installCategories(categories));
    },
    installDownloadedUpdate,
    restartApp,
  });
}

async function updateAllAvailable() {
  if (updatingAllUpdates.value) return;
  updatingAllUpdates.value = true;
  showUpdateDialog.value = true;
  try {
    const categories = availableComponentUpdateCategories();
    const action = resolveUpdateAllAction({
      hasAppUpdate: hasUpdateAvailable.value && isDesktop,
      appUpdateCanInstall: canDownloadAndInstallUpdate(updateInfo.value, isDesktop),
      appUpdatePrepared: updateDownloaded.value || updateReady.value,
      hasComponentUpdates: categories.length > 0,
    });
    if (action === "none") return;
    if (action === "update-components") {
      reportComponentUpdateResult(await componentUpdates.installCategories(categories));
      return;
    }
    if (action === "install-app") return continueAppUpdateWithComponents(categories);
    if (action === "download-app") await downloadUpdateInBackground();
    if (updateDownloaded.value || updateReady.value) await continueAppUpdateWithComponents(categories);
  } finally {
    updatingAllUpdates.value = false;
  }
}
const hasSqlFileConnections = computed(() => connectionStore.connections.some((c) => supportsSqlFileExecution(c.db_type)));
const welcomePageMode = computed(() => (settingsStore.isEditorSettingsLoaded ? settingsStore.editorSettings.welcomePageMode : "workspace"));
const queryEditorDdlDatabaseType = computed(() => {
  if (!queryEditorDdlTarget.value?.connectionId) return undefined;
  return effectiveDatabaseTypeForConnection(connectionStore.getConfig(queryEditorDdlTarget.value.connectionId));
});
const queryEditorDdlDialect = computed(() => {
  return codeMirrorSqlDialect(queryEditorDdlDatabaseType.value);
});
const queryEditorObjectSourceDatabaseType = computed(() => {
  if (!queryEditorObjectSourceTarget.value?.connectionId) return undefined;
  return effectiveDatabaseTypeForConnection(connectionStore.getConfig(queryEditorObjectSourceTarget.value.connectionId));
});
const queryEditorObjectSourceDialect = computed(() => codeMirrorSqlDialect(queryEditorObjectSourceDatabaseType.value));
const queryEditorObjectSourceFormatDialect = computed(() => sqlFormatDialectForDbType(queryEditorObjectSourceDatabaseType.value));
const connectionStats = computed(() => ({
  total: welcomePageMode.value === "workspace" ? connectionStore.connections.length : 0,
  connected: welcomePageMode.value === "workspace" ? connectionStore.connectedIds.size : 0,
  types: welcomePageMode.value === "workspace" ? new Set(connectionStore.connections.map((c) => c.driver_profile || c.db_type)).size : 0,
}));
const recentConnections = computed(() => (welcomePageMode.value === "workspace" ? rankRecentConnections(connectionStore.connections, recentConnectionIds.value) : []));

function rememberRecentConnection(connectionId: string | null) {
  if (!connectionId) return;
  const nextIds = recordRecentConnection(recentConnectionIds.value, connectionId);
  if (nextIds === recentConnectionIds.value) return;
  recentConnectionIds.value = nextIds;
  safeLocalStorageSet(RECENT_CONNECTION_IDS_STORAGE_KEY, JSON.stringify(nextIds));
}

watch(() => connectionStore.activeConnectionId, rememberRecentConnection);

const savedSqlHistoryItems = computed(() => {
  if (welcomePageMode.value !== "workspace") return [];
  const folderById = new Map(savedSqlStore.allFolders.map((folder) => [folder.id, folder]));
  const folderPath = (folderId?: string): string | undefined => {
    if (!folderId) return undefined;
    const parts: string[] = [];
    const seen = new Set<string>();
    let folder = folderById.get(folderId);
    while (folder && !seen.has(folder.id)) {
      seen.add(folder.id);
      parts.unshift(folder.name);
      folder = folder.parentFolderId ? folderById.get(folder.parentFolderId) : undefined;
    }
    return parts.join("/");
  };
  return rankSavedSqlHistory(savedSqlStore.allFiles, { limit: 6 }).map((file) => {
    const connection = connectionStore.getConfig(file.connectionId);
    return {
      id: file.id,
      name: file.name,
      connectionName: connection ? connectionRedactedNameLabel(connection) : t("welcome.unknownConnection"),
      database: file.database,
      folderName: folderPath(file.folderId),
      openCount: file.openCount ?? 0,
    };
  });
});
const saveSqlFolders = computed(() => {
  const folderById = new Map(savedSqlStore.allFolders.map((folder) => [folder.id, folder]));
  const pathForFolder = (folderId: string) => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let folder = folderById.get(folderId);
    while (folder && !seen.has(folder.id)) {
      seen.add(folder.id);
      parts.unshift(folder.name);
      folder = folder.parentFolderId ? folderById.get(folder.parentFolderId) : undefined;
    }
    return parts.join(" / ");
  };
  return savedSqlStore.allFoldersTreeOrder.map((folder) => ({
    ...folder,
    displayName: pathForFolder(folder.id) || folder.name,
  }));
});
const newSaveSqlFolderName = computed(() => {
  const context = saveSqlDialogFolderContext();
  if (!context) return undefined;
  const database = defaultSaveSqlFolderNameForContext(context);
  if (!database || savedSqlStore.listFolders(context.connectionId).some((folder) => folder.name === database)) return undefined;
  return database;
});

/** 最近一次实际应用到 webview 的界面缩放（setZoom IPC 成功后才更新）。 */
const appliedUiScale = ref(1);

const uiScaleApplyQueue = createUiScaleApplyQueue(
  async (scale) => {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().setZoom(scale);
  },
  (scale) => {
    // webview 缩放是重排式的（pageZoom / ZoomFactor）：倍率越大，CSS 视口越小。
    // 记录实际倍率供应用外壳的最小尺寸换算，保证下限永远不超出视口。
    appliedUiScale.value = scale;
    window.dispatchEvent(new CustomEvent("dbx:ui-scale-applied", { detail: { scale } }));
  },
  (scale, error) => {
    console.warn("[DBX] Failed to apply UI scale", { scale, error });
  },
);

function applyUiScale(scale: number) {
  if (isDesktop) uiScaleApplyQueue.request(scale);
}

function setGlobalUiScale(scale: number) {
  settingsStore.updateEditorSettings({ uiScale: scale });
}

function showUiScaleToast() {
  toast(`${Math.round(settingsStore.editorSettings.uiScale * 100)}%`, 1500);
}

function zoomInUi() {
  setGlobalUiScale(settingsStore.editorSettings.uiScale + 0.1);
  showUiScaleToast();
}

function zoomOutUi() {
  setGlobalUiScale(settingsStore.editorSettings.uiScale - 0.1);
  showUiScaleToast();
}

function resetUiZoom() {
  setGlobalUiScale(1);
  showUiScaleToast();
}

function applyUiFontFamily(fontFamily: string, options?: { debouncePluginBumpMs?: number }) {
  if (typeof document === "undefined") return;
  const next = fontFamily || DEFAULT_UI_FONT_FAMILY;
  // Override Tailwind's shared sans variable so app chrome and existing UI classes stay in sync.
  // The plugin-facing bump is debounced while the preview slider/keystrokes fire.
  writeRootToken(APP_FONT_SANS_CSS_VAR, next, options?.debouncePluginBumpMs ? { debounceMs: options.debouncePluginBumpMs } : undefined);
  document.body.style.fontFamily = `var(${APP_FONT_SANS_CSS_VAR}, ${DEFAULT_UI_FONT_FAMILY})`;
}

// Mirrors the editor font onto the global mono token so host mono surfaces and
// plugin sandboxes (via the plugin bridge's token push) follow the same setting.
function applyMonoFontFamily(fontFamily: string) {
  const value = fontFamily || DEFAULT_MONO_FONT_FAMILY;
  writeRootToken(FONT_MONO_CSS_VAR, value);
  writeRootToken(EDITOR_FONT_FAMILY_CSS_VAR, value);
}

function applyDataGridFontFamily(fontFamily: string) {
  writeRootToken(DATA_GRID_FONT_FAMILY_CSS_VAR, fontFamily || DEFAULT_DATA_GRID_FONT_FAMILY);
}

// Both grid renderers read these variables, so overriding them here recolors the
// DOM classes and the canvas paint theme at once. Clearing them hands control
// back to the light/dark blocks in globals.css.
function applyDataGridTypeColors() {
  if (typeof document === "undefined") return;
  const style = document.documentElement.style;
  const settings = settingsStore.editorSettings;
  const colors = resolveActiveDataGridTypeColors(settings.dataGridTypeColorSchemes, settings.activeDataGridTypeColorSchemeId, settings.dataGridThemeTypeColorSchemeIds[isDark.value ? "dark" : "light"]);
  for (const key of DATA_GRID_TYPE_COLOR_KEYS) {
    const varName = dataGridTypeColorCssVar(key);
    if (colors) style.setProperty(varName, colors[key]);
    else style.removeProperty(varName);
  }
}

const appUiFontFamilyStyle = computed<Record<string, string>>(() => {
  const fontFamily = uiFontFamilyPreview.value || settingsStore.editorSettings.uiFontFamily || DEFAULT_UI_FONT_FAMILY;
  return {
    [APP_FONT_SANS_CSS_VAR]: fontFamily,
    fontFamily: `var(${APP_FONT_SANS_CSS_VAR}, ${DEFAULT_UI_FONT_FAMILY})`,
  };
});

const appShellMinSizeStyle = computed(() => (isDesktop ? appShellMinSizeStyleForScale(appliedUiScale.value) : undefined));

function isGlobalUiZoomTarget(target: EventTarget | null): target is Element {
  if (!(target instanceof Element)) return false;
  if (target.closest("[data-query-editor-root], [data-cell-detail-editor-root], [data-object-source-editor]")) {
    return true;
  }
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)) {
    return false;
  }
  return !target.closest("[contenteditable='true']");
}

watch(
  () => queryStore.activeTabId,
  (id, previousId) => {
    if (previousId && previousId !== id && typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("dbx:before-tab-switch", {
          detail: { tabId: id, fromTabId: previousId },
        }),
      );
    }
    if (id) activateQuerySurface();
    else if (previousId) activateOpenSpecialPageFallback();
    if (id && pluginCenterActive.value) pluginCenterActive.value = false;
    const tab = id ? queryStore.tabs.find((candidate) => candidate.id === id) : undefined;
    const selection = tab?.editorSelection;
    selectedSql.value = tab && selection && selection.anchor !== selection.head ? tab.sql.slice(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head)) : "";
    cursorPos.value = selection?.head ?? 0;
    if (id) queryStore.reloadEvictedTab(id);
  },
);

const sourceNavigationIdentity = new Map<string, SourceNavigationIdentity>();

function currentGlobalNavigationEntry(): GlobalNavigationEntry | null {
  let surface: GlobalNavigationSurface | null = null;
  if (showSettingsPage.value) surface = "settings";
  else if (showDriverStore.value) surface = "driverStore";
  else if (showPluginCenter.value) surface = "pluginCenter";
  else if (queryStore.activeTabId) surface = "query";
  if (!surface) return null;
  const tab = surface === "query" ? activeTab.value : undefined;
  if (surface === "query" && !tab) return null;
  // Keep the request identity for read-only sources, which never receive objectSource.
  for (const id of sourceNavigationIdentity.keys()) {
    if (!queryStore.tabs.some((item) => item.id === id)) sourceNavigationIdentity.delete(id);
  }
  const sourceIdentity = tab ? captureSourceNavigationIdentity(tab, sourceNavigationIdentity.get(tab.id)) : undefined;
  if (tab && sourceIdentity) sourceNavigationIdentity.set(tab.id, sourceIdentity);
  if (tab?.sourceView && !tab.ddlViewer && !sourceIdentity) return null;
  const kind: GlobalNavigationKind =
    surface !== "query"
      ? "special"
      : tab?.ddlViewer
        ? "ddl"
        : tab?.sourceView || (tab?.objectSource && !tab.objectSource.draft)
          ? "objectSource"
          : tab?.mode === "data" || (tab?.mode === "mongo" && tab.tableMeta?.tableName && connectionStore.getConfig(tab.connectionId)?.db_type === "mongodb")
            ? "data"
            : tab?.mode === "structure"
              ? "structure"
              : "query";
  const entry: GlobalNavigationEntry = {
    id: "",
    surface,
    kind,
    tabId: tab?.id,
    title: tab?.title,
    mode: tab?.mode,
    tableInfoTab: tab?.tableInfoTab,
    sourceView: tab?.sourceView,
    initialEditing: sourceIdentity?.initialEditing,
    connectionId: tab?.connectionId,
    database: tab?.tableMeta?.database ?? tab?.database,
    catalog: tab?.tableMeta?.catalog ?? tab?.catalog,
    schema: tab?.objectSource?.schema ?? tab?.tableMeta?.schema ?? tab?.schema,
    tableName: tab?.tableMeta?.tableName ?? tab?.structureTableName ?? tab?.ddlViewer?.tableName,
    tableType: tab?.tableMeta?.tableType,
    objectName: sourceIdentity?.name ?? tab?.ddlViewer?.tableName,
    objectType: sourceIdentity?.objectType ?? tab?.ddlViewer?.objectType,
    objectSignature: sourceIdentity?.signature,
  };
  entry.id = navigationEntryKey(entry);
  return entry;
}

watch(
  () =>
    [
      queryStore.activeTabId,
      showSettingsPage.value,
      showDriverStore.value,
      showPluginCenter.value,
      activeTab.value?.mode,
      activeTab.value?.tableInfoTab,
      activeTab.value?.sourceView,
      activeTab.value?.connectionId,
      activeTab.value?.database,
      activeTab.value?.catalog,
      activeTab.value?.schema,
      activeTab.value?.sourceLoad,
      activeTab.value?.sourceLoad?.initialEditing,
      activeTab.value?.objectSource?.name,
      activeTab.value?.objectSource?.objectType,
      activeTab.value?.objectSource?.signature,
      activeTab.value?.ddlViewer?.tableName,
      activeTab.value?.structureTableName,
      activeTab.value?.tableMeta?.schema,
      activeTab.value?.tableMeta?.catalog,
      activeTab.value?.tableMeta?.database,
      activeTab.value?.tableMeta?.tableName,
      activeTab.value?.tableMeta?.tableType,
    ] as const,
  () => {
    const entry = currentGlobalNavigationEntry();
    navigationStore.record(entry);
  },
  { immediate: true },
);

watch(
  () => settingsStore.editorSettings.uiScale,
  (scale) => {
    void applyUiScale(scale);
  },
  { immediate: true },
);

watch(
  [() => settingsStore.editorSettings.uiFontFamily, uiFontFamilyPreview],
  ([fontFamily, preview]) => {
    // Preview keystrokes write immediately (host feels instant) but coalesce
    // the plugin-bridge bump; committed changes bump right away.
    applyUiFontFamily(preview || fontFamily, preview ? { debouncePluginBumpMs: 150 } : undefined);
  },
  { immediate: true },
);

watch(
  () => settingsStore.editorSettings.fontFamily,
  (fontFamily) => {
    applyMonoFontFamily(fontFamily);
  },
  { immediate: true },
);

watch(
  () => settingsStore.editorSettings.tableFontFamily,
  (fontFamily) => {
    applyDataGridFontFamily(fontFamily);
  },
  { immediate: true },
);

watch(
  [() => settingsStore.editorSettings.activeDataGridTypeColorSchemeId, () => settingsStore.editorSettings.dataGridTypeColorSchemes, () => settingsStore.editorSettings.dataGridThemeTypeColorSchemeIds, isDark],
  () => {
    applyDataGridTypeColors();
  },
  { immediate: true, deep: true },
);

watch(
  [() => settingsStore.isEditorSettingsLoaded, () => settingsStore.editorSettings.toolbarItems.exclusiveRightSidebarPanels],
  ([loaded, exclusive]) => {
    if (!loaded || !exclusive) return;
    // Compatibility: old persisted panel flags may contain multiple open panels.
    applyRightSidebarPanelState(enforceRightSidebarPanelExclusivity(currentRightSidebarPanelState(), lastOpenedRightSidebarPanel));
  },
  { immediate: true },
);

function currentRightSidebarPanelState(): RightSidebarPanelState {
  return Object.fromEntries(RIGHT_SIDEBAR_PANEL_IDS.map((panelId) => [panelId, rightSidebarPanelRefs[panelId].value])) as RightSidebarPanelState;
}

function applyRightSidebarPanelState(next: RightSidebarPanelState) {
  for (const panelId of RIGHT_SIDEBAR_PANEL_IDS) {
    const panelRef = rightSidebarPanelRefs[panelId];
    if (panelRef.value === next[panelId]) continue;
    panelRef.value = next[panelId];
    const storageKey = rightSidebarPanelStorageKeys[panelId];
    if (storageKey && !isDetachedWindowContext) safeLocalStorageSet(storageKey, String(next[panelId]));
  }
}

function setRightSidebarPanelOpen(panelId: RightSidebarPanelId, open: boolean) {
  if (open && isSpecialPageActive.value) {
    activateQuerySurface();
  }
  if ((panelId === "history" && !open) || (panelId !== "history" && open)) isHistoryPanelMaximized.value = false;
  if (panelId === "ai" && !open) {
    if (isDetachedWindowContext) void aiAssistantRef.value?.prepareForWindowClose();
    isAiPanelMaximized.value = false;
  } else if (open && panelId !== "ai" && isAiPanelMaximized.value) {
    // Opening another right-side panel should make the hidden panel visible again
    // instead of leaving it behind the maximized AI surface.
    isAiPanelMaximized.value = false;
  }
  const exclusive = settingsStore.isEditorSettingsLoaded && settingsStore.editorSettings.toolbarItems.exclusiveRightSidebarPanels;
  applyRightSidebarPanelState(transitionRightSidebarPanels(currentRightSidebarPanelState(), panelId, open, exclusive));
  if (open) {
    lastOpenedRightSidebarPanel = panelId;
    if (panelId === "ai" || panelId === "history" || panelId === "sqlLibrary") {
      lastFocusedAuxiliarySurface.value = panelId;
      lastFocusedSidebarSurface.value = false;
    }
  } else if (lastOpenedRightSidebarPanel === panelId) {
    lastOpenedRightSidebarPanel = RIGHT_SIDEBAR_PANEL_IDS.find((candidate) => rightSidebarPanelRefs[candidate].value);
  }
}

function toggleRightSidebarPanel(panelId: RightSidebarPanelId) {
  setRightSidebarPanelOpen(panelId, !rightSidebarPanelRefs[panelId].value);
}

function openRightSidebarPanel(panelId: RightSidebarPanelId) {
  setRightSidebarPanelOpen(panelId, true);
}

function closeRightSidebarPanel(panelId: RightSidebarPanelId) {
  setRightSidebarPanelOpen(panelId, false);
}

function toggleAiPanelMaximized() {
  if (!showAiPanel.value) return;
  isAiPanelMaximized.value = !isAiPanelMaximized.value;
}

function invokeWhenAiReady(invoke: (handle: AiAssistantHandle) => void) {
  if (aiAssistantRef.value) {
    invoke(aiAssistantRef.value);
    return;
  }
  // AiAssistant 是异步组件，首次打开面板时单个 nextTick 不足以等待挂载完成，
  // 因此监听 ref，待其从 null 变为组件实例后再调用。
  const stop = watch(aiAssistantRef, (handle) => {
    if (handle) {
      stop();
      invoke(handle);
    }
  });
}

/**
 * Namespace an editor-triggered AI request must bind to (#10058 R1).
 *
 * Resolved from the tab the gesture came from — not from the tab that happens to
 * be active — so a right-click in a background SQL editor still lands on its own
 * connection. `null` when the tab's connection is gone (a SQL tab survives its
 * connection being deleted): the panel then degrades to an unbound chat and says
 * so instead of reusing whatever the current conversation was bound to (R6).
 */
function editorAiTarget(tabId?: string): AiConversationBinding | null {
  // An explicit tabId that no longer resolves must NOT fall back to the active
  // tab: the gesture belongs to a closed editor, and binding it to whatever is
  // open now would attribute the request to the wrong namespace.
  const tab = tabId ? queryStore.tabs.find((candidate) => candidate.id === tabId) : activeTab.value;
  return aiTargetFromTab(tab, (connectionId) => !!connectionStore.getConfig(connectionId));
}

function fixWithAi(tabId: string, errorMessage: string) {
  const tab = queryStore.tabs.find((candidate) => candidate.id === tabId);
  const selection = queryErrorSelection(tab);
  const target = aiTargetFromTab(queryStore.activeResultExecutionTarget(tabId) ?? tab, (connectionId) => !!connectionStore.getConfig(connectionId));
  openRightSidebarPanel("ai");
  invokeWhenAiReady((handle) =>
    handle.openExternalContext({
      target,
      selections: selection ? [selection] : [],
      action: "fix",
      instruction: errorMessage,
      unresolvedKey: "ai.externalTargetUnavailable",
    }),
  );
}

/**
 * "Send to AI" from the SQL editor (#10058).
 *
 * The selected SQL becomes composer *context* — a removable chip — and the input
 * box stays empty for the user's own request. It used to be pasted into the
 * composer as prompt text, which made data look like an instruction and left it
 * unbounded.
 */
function sendSelectionToAi(tabId: string, sql: string) {
  const tab = queryStore.tabs.find((candidate) => candidate.id === tabId);
  openRightSidebarPanel("ai");
  invokeWhenAiReady((handle) => {
    handle.openExternalContext({
      target: editorAiTarget(tabId),
      selections: [{ source: "editor", label: tab?.title, content: sql }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
  });
}

let addToAiRequestId = 0;

async function addToAi(nodesInput: TreeNode | TreeNode[]) {
  const nodes = Array.isArray(nodesInput) ? nodesInput : [nodesInput];
  const node = nodes[0];
  if (!node || (node.type !== "connection" && node.type !== "database" && node.type !== "table") || !node.connectionId) return;
  const connection = connectionStore.getConfig(node.connectionId);
  if (!connection) return;
  const requestId = ++addToAiRequestId;

  try {
    await connectionStore.ensureConnected(node.connectionId);
    if (requestId !== addToAiRequestId) return;

    let target: { database: string; schema?: string; catalog?: string } | null = null;
    if (node.type === "connection") {
      const options = await getDatabaseOptions(node.connectionId);
      if (requestId !== addToAiRequestId) return;
      target =
        connection.db_type === "dameng"
          ? {
              database: resolveDefaultDatabase(connection, []),
              schema: resolveDefaultAiSchema(connection, options),
            }
          : {
              database: resolveDefaultDatabase(connection, options),
              schema: connection.default_schema,
            };
    } else if (hasTreeNodeDatabaseContext(node)) {
      target = { database: node.database, schema: node.schema, catalog: node.catalog };
    }
    if (!target) return;

    // The *conversation* is retargeted, not the editor: asking about a table must
    // not move the workspace's active connection or steal/create a tab (#9902).
    // Which conversation is decided by the same rule the editor entry uses
    // (#10058 R3): same namespace reuses the shown chat (no-op), another
    // namespace opens a new chat bound to this one instead of rewriting it.
    const binding: AiConversationBinding = { connectionId: node.connectionId, database: target.database, schema: target.schema };
    const tableMentions = nodes.filter((entry) => entry.type === "table" && !!entry.label).map((entry) => ({ schema: entry.schema, table: entry.label }));

    openRightSidebarPanel("ai");
    invokeWhenAiReady((handle) => {
      // Mentions and target travel together: "Ask AI" on a *connection* or
      // *database* node carries a target but adds no mention, and it still has
      // to move the chat (#9902).
      handle.openExternalContext({ target: binding, tableMentions });
    });
  } catch (e: any) {
    toast(t("connection.connectFailed", { message: connectFailureMessage(e, node.connectionId) }), 5000);
  }
}

/**
 * A connection failure message that also states how the connection was routed,
 * so a dead tunnel is distinguishable from one that never carried the traffic
 * (#16101). Takes the id because that is what every call site already holds;
 * an id with no saved connection behind it yields the plain backend message.
 */
function connectFailureMessage(error: unknown, connectionId?: string): string {
  const config = connectionId ? connectionStore.getConfig(connectionId) : undefined;
  return appendConnectionErrorHints(config, translateBackendError(t, error), t);
}

function openAiPanel() {
  openRightSidebarPanel("ai");
}

async function openAiSettings() {
  if (!isDetachedWindowContext) {
    openSettings("ai");
    return;
  }
  const { emitTo } = await import("@tauri-apps/api/event");
  await emitTo("main", "dbx:open-ai-settings");
}

function refreshDetachedAiConfigs() {
  if (isDetachedWindowContext) void settingsStore.reloadAiConfigs().catch((error) => console.error("[DBX] reload detached AI configs failed", error));
}

/** A background AI run reached a terminal/confirmation state while the panel
 *  was closed. Opens the panel and selects the run's conversation (parent PRD
 *  §4 line 71 / §9 clickable toast). */
function handleAiRunNotify(event: Event) {
  const conversationId = (event as CustomEvent).detail?.conversationId as string | undefined;
  if (!conversationId) return;
  openRightSidebarPanel("ai");
  invokeWhenAiReady((handle) => handle.selectConversationById(conversationId));
}

function analyzeHistoryWithAi(entry: HistoryEntry) {
  const connectionId = entry.connection_id || activeTab.value?.connectionId;
  if (!connectionId) {
    toast(t("history.aiAnalyzeNoConnection"), 5000);
    return;
  }

  const config = connectionStore.getConfig(connectionId);
  if (!config) {
    toast(t("history.aiAnalyzeNoConnection"), 5000);
    return;
  }

  openAiPanel();
  const storedDatabase = entry.database || activeTab.value?.database || resolveDefaultDatabase(config, []);
  const database = config.db_type === "sqlite" ? normalizeSqliteNamespace(storedDatabase, config) : storedDatabase;
  const title = t("history.aiAnalysisTab");
  const tabId = queryStore.createTab(connectionId, database || "", title, "query");
  queryStore.updateSql(tabId, entry.sql);
  invokeWhenAiReady((handle) => handle.triggerAction("explain", buildHistoryAiAnalysisPrompt(entry)));
}

function resolveToolbarTab(tabId?: string) {
  return tabId ? queryStore.tabs.find((candidate) => candidate.id === tabId) : activeTab.value;
}

function formatActiveSql(tabId?: string) {
  const tab = resolveToolbarTab(tabId);
  if (!tab || tab.mode !== "query" || !tab.sql.trim()) return;
  const connection = connectionStore.getConfig(tab.connectionId);
  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
  if (!canFormatSqlForDatabaseType(databaseType)) return;
  formatSqlRequest.value = {
    id: (formatSqlRequest.value?.id ?? 0) + 1,
    tabId: tab.id,
  };
}

function compressActiveSql(tabId?: string) {
  const tab = resolveToolbarTab(tabId);
  if (!tab || tab.mode !== "query" || !tab.sql.trim()) return;
  compressSqlRequest.value = {
    id: (compressSqlRequest.value?.id ?? 0) + 1,
    tabId: tab.id,
  };
}

function toggleSqlKeywordCase(tabId: string) {
  const sqlFormatter = settingsStore.editorSettings.sqlFormatter;
  const keywordCase = sqlFormatter.keywordCase === "lower" ? "upper" : "lower";
  // Clicking the button and formatting must agree, so the preference flips and
  // the editor re-cases the current document (or selection) to match — the
  // button is labeled "使用大写/小写 SQL 关键字", and issue #11828 reported it as
  // doing nothing because only the preference moved.
  settingsStore.updateEditorSettings({
    sqlFormatter: {
      ...sqlFormatter,
      keywordCase,
    },
  });

  const tab = resolveToolbarTab(tabId);
  if (!tab || tab.mode !== "query") return;
  const connection = connectionStore.getConfig(tab.connectionId);
  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
  if (!canFormatSqlForDatabaseType(databaseType)) return;
  keywordCaseRequest.value = {
    id: (keywordCaseRequest.value?.id ?? 0) + 1,
    tabId: tab.id,
    mode: keywordCase,
  };
}

function defaultSavedSqlName(title: string) {
  const trimmed = title.trim() || "query";
  const normalized = trimmed.replace(/\s+/g, "_");
  return normalized.endsWith(".sql") ? normalized : `${normalized}.sql`;
}

function suggestedSavedSqlName(tab: QueryTab): string {
  const name = defaultSavedSqlName(tab.title);
  if (tab.customTitle || !/^query_\d+\.sql$/i.test(name)) return name;
  const connectionName = connectionStore.getConfig(tab.connectionId)?.name.trim();
  return connectionName ? savedSqlExportFileName(defaultSavedSqlName(`${connectionName}_${name}`)) : name;
}

function selectedSaveSqlFolderId(): string | undefined {
  return saveSqlFolderId.value === ROOT_SAVED_SQL_FOLDER ? undefined : saveSqlFolderId.value;
}

function setAutoSaveSqlName(tab: QueryTab) {
  const name = suggestedSavedSqlName(tab);
  saveSqlName.value = name;
  autoGeneratedSaveSqlName.value = name;
}

function saveSqlDialogTab(): QueryTab | undefined {
  return saveSqlDialogTabId.value ? queryStore.tabs.find((candidate) => candidate.id === saveSqlDialogTabId.value) : activeTab.value;
}

function saveSqlDialogFolderContext(): { connectionId: string; database: string; catalog?: string; schema?: string } | undefined {
  if (saveSqlObjectSourcePayload.value) return saveSqlObjectSourcePayload.value;
  const tab = saveSqlDialogTab();
  return tab?.mode === "query" ? tab : undefined;
}

function notifySqlLibrarySaved() {
  sqlLibrarySaveFeedbackId.value += 1;
  toast(t("savedSql.saved"), 2000);
}

function elementCenter(element: HTMLElement | null): { x: number; y: number } | null {
  if (!element || element.getClientRects().length === 0) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function saveSqlConfirmButtonElement(): HTMLElement | null {
  const button = saveSqlConfirmButtonRef.value;
  if (button instanceof HTMLElement) return button;
  return button?.$el instanceof HTMLElement ? button.$el : null;
}

async function notifyNewSqlLibrarySaved(origin: { x: number; y: number } | null) {
  toast(t("savedSql.saved"), 2000);
  if (showSqlLibraryPanel.value) {
    sqlLibrarySaveFeedbackId.value += 1;
    return;
  }
  await nextTick();

  const target = document.querySelector<HTMLElement>("[data-sql-library-trigger]");
  const destination = elementCenter(target);
  if (!origin || !destination || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    sqlLibrarySaveFeedbackId.value += 1;
    return;
  }

  window.clearTimeout(sqlLibraryFlyAnimationTimer);
  const animationId = Date.now();
  sqlLibraryFlyAnimation.value = {
    id: animationId,
    fromX: origin.x,
    fromY: origin.y,
    toX: destination.x,
    toY: destination.y,
  };
  sqlLibraryFlyAnimationTimer = window.setTimeout(() => finishSqlLibraryFlyAnimation(animationId), 1000);
}

function finishSqlLibraryFlyAnimation(animationId: number) {
  if (sqlLibraryFlyAnimation.value?.id !== animationId) return;
  window.clearTimeout(sqlLibraryFlyAnimationTimer);
  sqlLibraryFlyAnimation.value = null;
  sqlLibrarySaveFeedbackId.value += 1;
}

function closePendingSavedTab() {
  if (!pendingSaveAndCloseTabId.value) return;
  const closeId = pendingSaveAndCloseTabId.value;
  pendingSaveAndCloseTabId.value = null;
  saveSqlDialogTabId.value = null;
  if (pendingPrevActiveTabId.value) queryStore.activateTab(pendingPrevActiveTabId.value);
  pendingPrevActiveTabId.value = null;
  const shouldCloseTab = pendingSaveShouldCloseTab.value;
  pendingSaveShouldCloseTab.value = true;
  if (shouldCloseTab) {
    queryStore.closeTab(closeId, { force: true });
    return;
  }
  // 关闭工作区时，标签会保留到保存完成；保存后继续完成挂起的窗口关闭。
  completePendingTabSave(closeId);
}

function cancelPendingSaveAndClose() {
  invalidateSaveSqlFolderSelection();
  showSaveSqlDialog.value = false;
  saveSqlDialogTabId.value = null;
  saveSqlObjectSourcePayload.value = null;
  pendingSaveAndCloseTabId.value = null;
  pendingPrevActiveTabId.value = null;
  pendingSaveShouldCloseTab.value = true;
  cancelPendingAppClose();
}

function settlePendingRoutines(isCurrent: () => boolean) {
  const plan = pendingRoutineClosePlan;
  pendingRoutineClosePlan = undefined;
  return queryStore.settleRoutineWorkspaceClose(isCurrent, plan ?? []);
}

function canCloseRoutineWorkspaces() {
  if (!queryStore.hasRoutineWorkspaces()) return true;
  toast(t("routineExecution.transactionBusy"), 5000);
  return false;
}

function disposeRuntimeBeforeQuit() {
  return disposeAllSqlServerActivityTraces().catch(() => undefined);
}

function resetPendingAppClose() {
  pendingRoutineClosePlan = undefined;
  pendingCloseActionChoice.value = false;
  showAiRunsClosePrompt.value = false;
  aiRunsQuitConfirmed = false;
  showBackgroundTasksClosePrompt.value = false;
  backgroundTasksQuitConfirmed = false;
  pendingSaveShouldCloseTab.value = true;
}

async function finishPendingAppClose(action: AppCloseAction) {
  if (isUpdatePreparationActive()) return;
  if (action === "quit" && !aiRunsQuitConfirmed && blockingAiRunCount.value > 0) {
    pendingAppCloseAction.value = action;
    showAiRunsClosePrompt.value = true;
    return;
  }
  // 后台任务（传输/导出等）运行中：退出会硬切断任务且无法恢复，先确认（#13281）。
  // 两个确认都通过后再重置标志，否则确认完后台任务会再次弹出 AI 运行确认。
  if (action === "quit" && !backgroundTasksQuitConfirmed && activeBackgroundTaskCount.value > 0) {
    pendingAppCloseAction.value = action;
    showBackgroundTasksClosePrompt.value = true;
    return;
  }
  aiRunsQuitConfirmed = false;
  backgroundTasksQuitConfirmed = false;
  if (pendingCloseActionChoice.value) {
    pendingCloseActionChoice.value = false;
    showCloseActionPrompt.value = true;
    return;
  }
  pendingSaveShouldCloseTab.value = true;
  if (isDesktop || queryStore.requiresAppCloseDraftPersist) {
    await finishCloseWithRequiredPersist(action);
    return;
  }
  pendingAppCloseAction.value = null;
  if (action === "quit") {
    isQuitPrepared.value = true;
    await disposeRuntimeBeforeQuit();
  }
  await queryStore.flushPendingPersist().catch(() => undefined);
  await performCloseAction(action);
}

function confirmQuitWithActiveAiRuns() {
  const action = pendingAppCloseAction.value ?? "quit";
  showAiRunsClosePrompt.value = false;
  aiRunsQuitConfirmed = true;
  void finishPendingAppClose(action);
}

async function confirmQuitWithActiveBackgroundTasks() {
  const action = pendingAppCloseAction.value ?? "quit";
  showBackgroundTasksClosePrompt.value = false;
  // 排队的备份会跨进程保留，取消失败时保留窗口让用户重试
  try {
    await cancelQueuedBackups();
  } catch (error) {
    cancelPendingAppClose();
    toast(translateBackendError(t, error), 8000);
    return;
  }
  if (pendingAppCloseAction.value !== action) return;
  backgroundTasksQuitConfirmed = true;
  // 对已运行的任务仍然尽力通知，不等待导出清理完成
  for (const task of backgroundTasks.value) {
    if (task.status === "Running" || task.status === "Writing" || (task.kind === "table-copy" && task.canCancel)) void cancelBackgroundTask(task.exportId);
  }
  void finishPendingAppClose(action);
}

// Web 版：后台任务运行中时关闭标签页/刷新前弹浏览器原生确认（文案不可自定义，
// 但能阻止误关闭导致任务静默中断）。
function handleWebBeforeUnload(event: BeforeUnloadEvent) {
  if (activeBackgroundTaskCount.value <= 0) return;
  event.preventDefault();
  event.returnValue = "";
}

function requestUnsavedTabsCloseConfirmation(action: AppCloseAction): boolean {
  return action === "quit" ? queryStore.requestAppCloseConfirmation() : queryStore.requestWindowCloseConfirmation();
}

function continuePendingAppCloseAfterSave() {
  const action = pendingAppCloseAction.value;
  if (!action) return;
  if (queryStore.hasUnsavedWindowTabs) {
    pendingSaveShouldCloseTab.value = false;
    if (requestUnsavedTabsCloseConfirmation(action)) return;
  }
  finishPendingAppClose(action);
}

function requestAppClose(action: AppCloseAction, options: AppCloseRequestOptions = {}) {
  if (pendingAppCloseAction.value || isQuitPrepared.value || isUpdatePreparationActive()) return;
  if (isDesktop && !isDetachedWindowContext && !queryStore.isOpenTabsLoaded) {
    if (action === "quit") cancelAppQuit();
    return;
  }
  pendingRoutineClosePlan = isDesktop && action !== "hide" ? queryStore.captureRoutineWorkspaceClose() : undefined;
  pendingCloseActionChoice.value = !!options.requireCloseActionChoice;
  if (action !== "hide" && queryStore.hasUnsavedWindowTabs) {
    pendingAppCloseAction.value = action;
    pendingSaveShouldCloseTab.value = false;
    if (requestUnsavedTabsCloseConfirmation(action)) return;
  }
  finishPendingAppClose(action);
}

function completePendingTabSave(tabId: string) {
  if (pendingAppCloseAction.value) {
    continuePendingAppCloseAfterSave();
    return;
  }
  queryStore.closeTab(tabId, { force: true });
}

function handleDiscardPendingTabClose() {
  if (!pendingAppCloseAction.value) return;
  continuePendingAppCloseAfterSave();
}

function handleDiscardAllPendingTabClose() {
  if (!pendingAppCloseAction.value) return;
  continuePendingAppCloseAfterSave();
}

function handleCloseActionPromptOpenChange(open: boolean) {
  showCloseActionPrompt.value = open;
  if (!open) {
    cancelCloseActionPrompt();
    cancelPendingAppClose();
  }
}

async function writeExternalSqlTab(tab: QueryTab, options: { closeAfterSave?: boolean; expectedContentHash?: string; expectedMissing?: boolean } = {}): Promise<"saved" | "retry" | "failed"> {
  if (!tab.externalSqlPath || !isTauriRuntime()) return "failed";
  try {
    if (tab.externalSqlFolderEntry?.blocked) {
      throw new Error("The granted folder target is no longer available. Use Save As to choose a new file.");
    }
    const content = await formattedSqlForSave(tab);
    const result = tab.externalSqlFolderEntry
      ? await api.writePluginLocalFolderEditorEntry(tab.externalSqlFolderEntry.pluginId, tab.externalSqlFolderEntry.folderHandleId, tab.externalSqlFolderEntry.relativePath, content, tab.externalSqlEncoding ?? "auto", {
          expectedContentHash: options.expectedContentHash,
          expectedMissing: options.expectedMissing,
        })
      : await api.writeExternalSqlFile(tab.externalSqlPath, content, {
          expectedContentHash: options.expectedContentHash,
          expectedMissing: options.expectedMissing,
          // "auto" tells the backend to keep the file's current encoding (#17041).
          encoding: tab.externalSqlEncoding ?? "auto",
        });
    if (result.kind !== "written") return "retry";
    rememberExternalSqlFileTarget(tab.externalSqlPath, { connectionId: tab.connectionId, database: tab.database, catalog: tab.catalog, schema: tab.schema });
    queryStore.markExternalSqlFileSaved(tab.id, result.version);
    toast(t("savedSql.saved"), 2000);
    if (options.closeAfterSave) queryStore.closeTab(tab.id, { force: true });
    return "saved";
  } catch (e: any) {
    toast(t("toolbar.sqlSaveFailed", { message: e?.message || String(e) }), 5000);
    return "failed";
  }
}

async function saveExternalSqlPath(tab: QueryTab, options: { closeAfterSave?: boolean } = {}): Promise<boolean> {
  if (!tab.externalSqlPath || !isTauriRuntime()) return false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const preparation = await externalSqlFileChanges.prepareSave(tab);
    if (!preparation.proceed) {
      if (options.closeAfterSave && queryStore.tabs.some((candidate) => candidate.id === tab.id) && !queryStore.isTabDirty(tab)) {
        queryStore.closeTab(tab.id, { force: true });
      }
      return true;
    }
    const result = await writeExternalSqlTab(tab, {
      closeAfterSave: options.closeAfterSave,
      expectedContentHash: preparation.expectedContentHash,
      expectedMissing: preparation.expectedMissing,
    });
    if (result !== "retry") return true;
  }
  toast(t("externalSqlFile.checkFailed", { message: t("externalSqlFile.changedAgain") }), 5000);
  return true;
}

function savedSqlTargetForSave(tab: QueryTab) {
  return savedSqlDefaultTargetForWrite({
    connectionId: tab.connectionId,
    database: tab.database,
    schema: tab.schema,
    catalog: tab.catalog,
  });
}

function defaultSaveSqlFolderNameForContext(context: { connectionId: string; database: string } | undefined): string | undefined {
  return context && context.database.trim() && connectionStore.getConfig(context.connectionId) ? context.database : undefined;
}

function defaultSaveSqlFolderName(tab: QueryTab): string | undefined {
  return tab.mode === "query" ? defaultSaveSqlFolderNameForContext(tab) : undefined;
}

function resetSaveSqlFolderForContext(context: { connectionId: string; database: string }) {
  const database = defaultSaveSqlFolderNameForContext(context);
  const folder = database ? savedSqlStore.listFolders(context.connectionId).find((candidate) => candidate.name === database) : undefined;
  resetSaveSqlFolderSelection(folder?.id ?? (database ? DATABASE_SAVED_SQL_FOLDER : ROOT_SAVED_SQL_FOLDER));
}

function resetSaveSqlFolderForTab(tab: QueryTab) {
  if (tab.mode !== "query") {
    resetSaveSqlFolderSelection(ROOT_SAVED_SQL_FOLDER);
    return;
  }
  resetSaveSqlFolderForContext(tab);
}

/**
 * Applies the "format SQL when saving SQL files" editor setting: returns the
 * formatted SQL that should be written to disk / the SQL library, mirroring the
 * editor's own formatting logic (Mongo shell, Elasticsearch, structured JSON/XML
 * and SQL) so a save never corrupts non-SQL content. When formatting changes the
 * SQL, the tab content is also updated so the editor reflects exactly what was
 * saved and stays clean if `markTabClean` runs afterwards.
 */
async function formattedSqlForSave(tab: QueryTab): Promise<string> {
  if (!settingsStore.editorSettings.formatSqlOnSqlFileSave) return tab.sql;
  const connection = connectionStore.getConfig(tab.connectionId);
  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
  if (tab.externalSqlPath && !isSqlFilePath(tab.externalSqlPath) && !(databaseType === "mongodb" && /\.js$/i.test(tab.externalSqlPath))) return tab.sql;
  const sqlSnapshot = tab.sql;
  if (!sqlSnapshot.trim()) return sqlSnapshot;
  if (!canFormatSqlForDatabaseType(databaseType)) return sqlSnapshot;
  try {
    return await formatSqlSnapshotForSave(
      sqlSnapshot,
      () => tab.sql,
      async (sql) => {
        if (databaseType === "mongodb") return formatMongoShellText(sql, settingsStore.editorSettings.sqlFormatter);
        const esRequest = detectAndFormatElasticsearchRequests(sql, databaseType, settingsStore.editorSettings.sqlFormatter.tabWidth);
        if (esRequest.kind === "elasticsearch") return esRequest.formatted;
        if (esRequest.kind === "unsupported") return sql;
        const structured = detectAndFormatStructured(sql, {
          indentSize: settingsStore.editorSettings.sqlFormatter.tabWidth,
          useTabs: settingsStore.editorSettings.sqlFormatter.useTabs,
        });
        if (structured.kind === "json" || structured.kind === "xml") return structured.formatted;
        if (structured.kind === "unsupported") return sql;
        return formatSqlForEditing(sql, sqlFormatDialectForDbType(databaseType), settingsStore.editorSettings.sqlFormatter);
      },
      (formatted) => queryStore.updateSql(tab.id, formatted),
    );
  } catch {
    return tab.sql;
  }
}

async function saveTabForCloseAll(tabId: string): Promise<boolean> {
  const tab = queryStore.tabs.find((t) => t.id === tabId);
  if (!tab) return true;
  queryStore.activateTab(tabId);

  if (tab.mode === "structure") {
    await nextTick();
    return (await contentAreaRef.value?.applyTableStructureChanges?.()) === true;
  }
  if (!canSaveSqlTab(tab)) return true;

  if (tab.objectSource) return saveActiveObjectSource(tab);

  if (await saveExternalSqlPath(tab)) return !queryStore.isTabDirty(tab);

  const existing = tab.savedSqlId ? savedSqlStore.getFile(tab.savedSqlId) : undefined;
  const target = savedSqlTargetForSave(tab);
  let saveName = existing?.name || suggestedSavedSqlName(tab);
  for (let attempt = 0; attempt < SAVE_SQL_NAME_ATTEMPTS; attempt++) {
    try {
      const saved = await savedSqlStore.saveFile({
        id: existing?.id,
        connectionId: target.connectionId,
        folderId: existing ? existing.folderId : await savedSqlStore.ensureDatabaseFolder(target.connectionId, defaultSaveSqlFolderName(tab)),
        name: saveName,
        database: target.database,
        catalog: target.catalog,
        schema: target.schema,
        sql: await formattedSqlForSave(tab),
      });
      queryStore.linkSavedSql(tab.id, saved.id, saved.name);
      queryStore.markTabClean(tab);
      return true;
    } catch (e: any) {
      const conflict = e as { code?: unknown; suggestedName?: unknown } | null;
      if (conflict?.code === "SAVED_SQL_NAME_CONFLICT" && typeof conflict.suggestedName === "string" && conflict.suggestedName !== saveName && attempt < SAVE_SQL_NAME_ATTEMPTS - 1) {
        saveName = conflict.suggestedName;
        continue;
      }
      toast(t("savedSql.saveFailed", { message: savedSqlErrorMessage(e, t) }), 5000);
      return false;
    }
  }
  return false;
}

async function handleSaveAllPendingTabClose() {
  const ids = [...queryStore.closeConfirmDirtyTabIds];
  if (!ids.length) return;
  queryStore.suspendCloseConfirm();

  for (const id of ids) {
    const saved = await saveTabForCloseAll(id);
    if (!saved) break;
  }

  if (queryStore.closeConfirmDirtyTabIds.length > 0) {
    queryStore.resumeCloseConfirm();
    return;
  }

  const result = queryStore.completePendingCloseAfterSaveAll();
  if (result === "app") continuePendingAppCloseAfterSave();
}

async function handleSaveAllTabs(targetTabIds?: string[]) {
  await queryStore.flushDefaultQueries();
  const pool = targetTabIds ? queryStore.tabs.filter((t) => targetTabIds.includes(t.id)) : queryStore.tabs;
  const dirtyTabs = pool.filter((t) => queryStore.isTabDirty(t));
  if (!dirtyTabs.length) return;

  const previousActiveTabId = queryStore.activeTabId;
  let savedCount = 0;

  for (const tab of dirtyTabs) {
    const saved = await saveTabForCloseAll(tab.id);
    if (!saved) break;
    savedCount += 1;
  }

  if (previousActiveTabId && queryStore.tabs.some((t) => t.id === previousActiveTabId)) {
    queryStore.activateTab(previousActiveTabId);
  }

  const hadLibrarySaves = dirtyTabs.some((t) => !t.externalSqlPath && !t.objectSource && t.mode !== "structure");
  if (hadLibrarySaves && savedCount > 0) {
    notifySqlLibrarySaved();
  }
}

async function handleSaveTab(tabId: string) {
  const tab = queryStore.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  if (tab.mode === "structure") {
    queryStore.activateTab(tabId);
    await nextTick();
    if (await contentAreaRef.value?.applyTableStructureChanges?.()) {
      completePendingTabSave(tabId);
    } else {
      queryStore.resumeCloseConfirm();
    }
    return;
  }
  if (!canSaveSqlTab(tab)) return;
  const closeAfterSave = pendingAppCloseAction.value === null;
  pendingSaveShouldCloseTab.value = closeAfterSave;
  if (tab.objectSource) {
    const saved = await saveActiveObjectSource(tab);
    if (saved) completePendingTabSave(tabId);
    else if (pendingAppCloseAction.value) cancelPendingAppClose();
    return;
  }
  if (await saveExternalSqlPath(tab, { closeAfterSave })) {
    if (!closeAfterSave) continuePendingAppCloseAfterSave();
    return;
  }
  const existing = tab.savedSqlId ? savedSqlStore.getFile(tab.savedSqlId) : undefined;
  if (existing) {
    try {
      const target = savedSqlTargetForSave(tab);
      const updated = await savedSqlStore.saveFile({
        id: existing.id,
        connectionId: target.connectionId,
        folderId: existing.folderId,
        name: existing.name,
        database: target.database,
        catalog: target.catalog,
        schema: target.schema,
        sql: await formattedSqlForSave(tab),
      });
      queryStore.linkSavedSql(tab.id, updated.id, updated.name);
      queryStore.markTabClean(tab);
      notifySqlLibrarySaved();
      completePendingTabSave(tabId);
    } catch (error) {
      toast(t("savedSql.saveFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
      queryStore.resumeCloseConfirm();
    }
    return;
  }
  // No existing saved SQL — open save dialog, then close after save
  const prevActive = queryStore.activeTabId;
  queryStore.activateTab(tabId);
  saveSqlObjectSourcePayload.value = null;
  saveSqlDialogTabId.value = tabId;
  resetSaveSqlFolderForTab(tab);
  setAutoSaveSqlName(tab);
  pendingSaveAndCloseTabId.value = tabId;
  pendingPrevActiveTabId.value = prevActive;
  showSaveSqlDialog.value = true;
}

async function openSaveSqlDialog(tabId?: string) {
  const tab = tabId ? queryStore.tabs.find((candidate) => candidate.id === tabId) : activeTab.value;
  if (!tab || !canSaveSqlTab(tab) || isObjectDependencySection(tab)) return;
  saveSqlObjectSourcePayload.value = null;
  saveSqlDialogTabId.value = tab.id;
  if (tab.objectSource) {
    if (connectionIsEffectivelyReadOnly(connectionStore.getConfig(tab.connectionId))) {
      openObjectSourceSaveToLibraryDialogForTab(tab.id);
      return;
    }
    await saveActiveObjectSource(tab);
    return;
  }
  if (resolveObjectSourceTabTarget(tab)) {
    openObjectSourceSaveToLibraryDialogForTab(tab.id);
    return;
  }
  if (await saveExternalSqlPath(tab)) return;
  const existing = tab.savedSqlId ? savedSqlStore.getFile(tab.savedSqlId) : undefined;
  if (existing) {
    try {
      const target = savedSqlTargetForSave(tab);
      const updated = await savedSqlStore.saveFile({
        id: existing.id,
        connectionId: target.connectionId,
        folderId: existing.folderId,
        name: existing.name,
        database: target.database,
        catalog: target.catalog,
        schema: target.schema,
        sql: await formattedSqlForSave(tab),
      });
      queryStore.linkSavedSql(tab.id, updated.id, updated.name);
      queryStore.markTabClean(tab);
      notifySqlLibrarySaved();
    } catch (error) {
      toast(t("savedSql.saveFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
    }
    return;
  }

  resetSaveSqlFolderForTab(tab);
  setAutoSaveSqlName(tab);
  showSaveSqlDialog.value = true;
}

function resolveObjectSourceSavePayloadForTab(tab: QueryTab | undefined): ObjectSourceSavePayload | undefined {
  if (!tab || !tab.sql.trim() || (tab.sourceLoad && !tab.sourceLoad.error)) return undefined;
  const target = resolveObjectSourceTabTarget(tab);
  if (!target) return undefined;
  const connection = connectionStore.getConfig(tab.connectionId);
  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
  return {
    connectionId: tab.connectionId,
    database: tab.database,
    catalog: tab.catalog,
    schema: target.schema || tab.schema || tab.database,
    name: target.name,
    objectType: target.objectType,
    signature: target.signature,
    sql: tab.sql,
    databaseType,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(tab.connectionId),
  };
}

async function saveObjectSourcePayloadToLocal(payload: ObjectSourceSavePayload, preferredFileName?: string, replaceRoutine = false): Promise<boolean> {
  const buildSql = replaceRoutine ? buildMysqlRoutineReplacementSql : buildReplayableObjectSourceSql;
  const replayableSql = buildSql({
    databaseType: payload.databaseType,
    objectType: payload.objectType,
    schema: payload.schema,
    name: payload.name,
    source: payload.sql,
    identifierQuote: payload.identifierQuote,
  });
  if (!replayableSql.trim()) {
    if (replaceRoutine) toast(t("savedSql.mysqlReplacementInvalidSource"), 5000);
    return false;
  }
  const defaultName = objectSourceExportFileName(replaceRoutine ? `${payload.name}-replace` : payload.name, payload.objectType);
  const fileName = preferredFileName?.trim() ? savedSqlExportFileName(preferredFileName.trim()) : defaultName;
  try {
    const result = await saveObjectSourceToLocalFile({
      connectionId: payload.connectionId,
      fileName,
      sql: replayableSql,
    });
    if (result === "cancelled") return false;
    toast(t("savedSql.saved"), 2000);
    return true;
  } catch (error: unknown) {
    const message = error && typeof error === "object" && "message" in error ? (error as { message?: unknown }).message : undefined;
    toast(t("toolbar.sqlSaveFailed", { message: message || String(error) }), 5000);
    return false;
  }
}

async function saveObjectSourceTabToLocal(tabId?: string, replaceRoutine = false): Promise<boolean> {
  const tab = tabId ? queryStore.tabs.find((candidate) => candidate.id === tabId) : activeTab.value;
  const payload = resolveObjectSourceSavePayloadForTab(tab);
  if (!payload || (replaceRoutine && (!tab?.objectSource || tab.objectSource.draft || connectionIsEffectivelyReadOnly(connectionStore.getConfig(tab.connectionId))))) return false;
  return saveObjectSourcePayloadToLocal(payload, undefined, replaceRoutine);
}

function openObjectSourceSaveToLibraryDialog(payload: ObjectSourceSavePayload) {
  if (!payload.sql.trim()) return;
  saveSqlDialogTabId.value = null;
  saveSqlObjectSourcePayload.value = payload;
  resetSaveSqlFolderForContext(payload);
  const suggested = objectSourceExportFileName(payload.name, payload.objectType);
  saveSqlName.value = suggested;
  autoGeneratedSaveSqlName.value = suggested;
  showSaveSqlDialog.value = true;
}

function openObjectSourceSaveToLibraryDialogForTab(tabId?: string) {
  const tab = tabId ? queryStore.tabs.find((candidate) => candidate.id === tabId) : activeTab.value;
  const payload = resolveObjectSourceSavePayloadForTab(tab);
  if (!payload) return;
  openObjectSourceSaveToLibraryDialog(payload);
}

interface ObjectSourceSaveConfirmState {
  open: boolean;
  objectLabel: string;
  objectType: string;
  beforeText: string;
  afterText: string;
  resolve?: (confirmed: boolean) => void;
}

const objectSourceSaveConfirm = ref<ObjectSourceSaveConfirmState>({
  open: false,
  objectLabel: "",
  objectType: "",
  beforeText: "",
  afterText: "",
});

function resolveObjectSourceSaveConfirm(confirmed: boolean) {
  const resolver = objectSourceSaveConfirm.value.resolve;
  objectSourceSaveConfirm.value = {
    open: false,
    objectLabel: "",
    objectType: "",
    beforeText: "",
    afterText: "",
  };
  resolver?.(confirmed);
}

function requestObjectSourceSaveConfirm(tab: QueryTab): Promise<boolean> {
  const source = tab.objectSource;
  if (!source) return Promise.resolve(true);
  const schema = source.schema || tab.schema || tab.database;
  const objectLabel = schema ? `${schema}.${source.name}` : source.name;
  return new Promise<boolean>((resolve) => {
    if (objectSourceSaveConfirm.value.resolve) {
      objectSourceSaveConfirm.value.resolve(false);
    }
    objectSourceSaveConfirm.value = {
      open: true,
      objectLabel,
      objectType: source.objectType,
      beforeText: tab.originalSql ?? "",
      afterText: tab.sql,
      resolve,
    };
  });
}

async function saveActiveObjectSource(tab: QueryTab): Promise<boolean> {
  const connection = connectionStore.getConfig(tab.connectionId);
  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
  const skipConfirmForManagedType = !!tab.objectSource && isOracleFamilyTypeSource(databaseType, tab.objectSource.objectType);
  if (!skipConfirmForManagedType && shouldConfirmObjectSourceSave(tab)) {
    if (!connection) return false;
    const previewIsCurrent = captureObjectSourceSavePreview(tab, connection);
    if (!(await requestObjectSourceSaveConfirm(tab))) return false;
    if (!queryStore.tabs.includes(tab) || !previewIsCurrent(connectionStore.getConfig(tab.connectionId))) {
      toast(t("objects.sourceIdentityChanged"), 5000);
      return false;
    }
  }
  return saveObjectSourceTab(tab, { connection, queryStore, t, toast, identifierQuote: connectionStore.connectionIdentifierQuote?.(tab.connectionId) });
}

function saveSqlFolderDisplayName(id: string) {
  if (id === ROOT_SAVED_SQL_FOLDER) return t("savedSql.rootFolder");
  if (id === DATABASE_SAVED_SQL_FOLDER) {
    const context = saveSqlDialogFolderContext();
    return context ? (defaultSaveSqlFolderNameForContext(context) ?? t("savedSql.rootFolder")) : t("savedSql.rootFolder");
  }
  const folder = saveSqlFolders.value.find((f) => f.id === id);
  return folder?.displayName ?? id;
}

function saveSqlFolderNormalizeCustom(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  const folder = saveSqlFolders.value.find((f) => f.displayName === trimmed);
  return folder ? folder.id : trimmed;
}

async function handleSaveSqlFolderSelect(value: string) {
  const isExisting = value === ROOT_SAVED_SQL_FOLDER || value === DATABASE_SAVED_SQL_FOLDER || saveSqlFolders.value.some((f) => f.id === value);
  if (isExisting) {
    await selectSaveSqlFolder(value);
    return;
  }
  const context = saveSqlDialogFolderContext();
  if (!context) return;
  const target = savedSqlDefaultTargetForWrite(context);
  await selectSaveSqlFolder(
    value,
    async () => (await savedSqlStore.createFolder(target.connectionId, value)).id,
    (error: any) => toast(t("savedSql.createFolderFailed", { message: error?.message || String(error) }), 5000),
  );
}

async function handleStartCreatingSaveSqlFolder() {
  startCreatingSaveSqlFolder();
  await nextTick();
  const raw = saveSqlNewFolderInputRef.value?.$el;
  const inputEl = (raw instanceof HTMLInputElement ? raw : raw?.querySelector?.("input")) as HTMLInputElement | undefined;
  inputEl?.focus();
}

async function handleSaveSqlNewFolderConfirm(): Promise<boolean> {
  const name = saveSqlNewFolderName.value.trim();
  if (!name || saveSqlFolderCreationPending.value) return false;
  const context = saveSqlDialogFolderContext();
  if (!context) return false;

  const existingFolder = saveSqlFolders.value.find((f) => f.displayName === name || f.name === name);
  if (existingFolder) {
    await selectSaveSqlFolder(existingFolder.id);
    cancelCreateSaveSqlFolder();
    return true;
  }

  const target = savedSqlDefaultTargetForWrite(context);
  return await confirmCreateSaveSqlFolder(
    async (folderName) => {
      const created = await savedSqlStore.createFolder(target.connectionId, folderName);
      return created.id;
    },
    (error: any) => toast(t("savedSql.createFolderFailed", { message: error?.message || String(error) }), 5000),
  );
}

// Tab titles are a per-session counter (`query_<n>`), so a generated name can
// already be taken in the target folder. Following the store's suggestion is
// bounded: a concurrent save can claim the suggested name too.
const SAVE_SQL_NAME_ATTEMPTS = 3;

/** The free name a name conflict points at, or undefined when the caller picked the name. */
function autoAdjustedSaveName(error: unknown, attemptedName: string): string | undefined {
  if (autoGeneratedSaveSqlName.value === null || saveSqlName.value !== autoGeneratedSaveSqlName.value) return undefined;
  const conflict = error as { code?: unknown; suggestedName?: unknown } | null;
  if (conflict?.code !== "SAVED_SQL_NAME_CONFLICT" || typeof conflict.suggestedName !== "string") return undefined;
  if (conflict.suggestedName === attemptedName) return undefined;
  return conflict.suggestedName;
}

async function confirmSaveSqlToLibrary() {
  if (saveSqlFolderCreationPending.value) return;
  if (isCreatingSaveSqlFolder.value) {
    if (saveSqlNewFolderName.value.trim()) {
      const created = await handleSaveSqlNewFolderConfirm();
      if (!created || saveSqlFolderCreationPending.value) return;
    } else {
      cancelCreateSaveSqlFolder();
    }
  }
  const objectPayload = saveSqlObjectSourcePayload.value;
  const tab = objectPayload ? undefined : saveSqlDialogTab();
  const name = saveSqlName.value.trim();
  if ((!objectPayload && (!tab || !tab.sql.trim())) || (objectPayload && !objectPayload.sql.trim()) || !name) return;
  const folderContext = objectPayload ?? tab!;
  if (saveSqlFolderId.value === DATABASE_SAVED_SQL_FOLDER) {
    const selected = await selectSaveSqlFolder(
      DATABASE_SAVED_SQL_FOLDER,
      async () => (await savedSqlStore.ensureDatabaseFolder(folderContext.connectionId, defaultSaveSqlFolderNameForContext(folderContext))) ?? ROOT_SAVED_SQL_FOLDER,
      (error: unknown) => toast(t("savedSql.createFolderFailed", { message: savedSqlErrorMessage(error, t) }), 5000),
    );
    if (!selected) return;
  }
  const flyOrigin = elementCenter(saveSqlConfirmButtonElement());
  const target = objectPayload ? savedSqlDefaultTargetForWrite(objectPayload) : savedSqlTargetForSave(tab!);
  const sql = objectPayload
    ? buildReplayableObjectSourceSql({
        databaseType: objectPayload.databaseType,
        objectType: objectPayload.objectType,
        schema: objectPayload.schema,
        name: objectPayload.name,
        source: objectPayload.sql,
        identifierQuote: objectPayload.identifierQuote,
      })
    : await formattedSqlForSave(tab!);
  if (!sql.trim()) return;
  let saveName = defaultSavedSqlName(name);
  let adjusted = false;
  for (let attempt = 0; ; attempt++) {
    try {
      const saved = await savedSqlStore.saveFile({
        id: objectPayload ? undefined : tab!.savedSqlId,
        connectionId: target.connectionId,
        folderId: selectedSaveSqlFolderId(),
        name: saveName,
        database: target.database,
        catalog: target.catalog,
        schema: target.schema,
        sql,
      });
      if (!objectPayload && tab) {
        queryStore.linkSavedSql(tab.id, saved.id, saved.name);
        queryStore.markTabClean(tab);
      }
      showSaveSqlDialog.value = false;
      saveSqlDialogTabId.value = null;
      saveSqlObjectSourcePayload.value = null;
      closePendingSavedTab();
      if (!adjusted) void notifyNewSqlLibrarySaved(flyOrigin);
      else {
        toast(t("savedSql.nameAdjusted", { name: saved.name }), 3000);
        sqlLibrarySaveFeedbackId.value += 1;
      }
      return;
    } catch (e: any) {
      const retryName = attempt < SAVE_SQL_NAME_ATTEMPTS - 1 ? autoAdjustedSaveName(e, saveName) : undefined;
      if (!retryName) {
        toast(t("savedSql.saveFailed", { message: savedSqlErrorMessage(e, t) }), 5000);
        return;
      }
      adjusted = true;
      saveName = retryName;
      saveSqlName.value = retryName;
      autoGeneratedSaveSqlName.value = retryName;
    }
  }
}

async function saveExternalSqlTabAs(tab: QueryTab, preferredFileName?: string, saveInDefaultDirectory = false): Promise<boolean> {
  if (!canSaveSqlTab(tab) || !isTauriRuntime()) return false;
  try {
    // Non-SQL external tabs (custom-filtered text files) keep their own file
    // name and extension when saving a copy instead of being forced to .sql.
    const currentFileName = tab.externalSqlPath?.split(/[\\/]/).pop()?.trim() ?? "";
    const connection = connectionStore.getConfig(tab.connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
    const isMongo = databaseType === "mongodb";
    const filterExtension = currentFileName.includes(".") ? currentFileName.split(".").pop()?.toLowerCase() : isMongo ? "js" : undefined;
    const defaultName = localSqlSaveFileName({ typedName: preferredFileName, currentFileName, tabTitle: tab.title, databaseType });
    const defaultDirectory = getSqlFileDefaultSaveDirectory(tab.connectionId);
    // "auto" keeps an overwritten file's encoding and falls back to UTF-8 for a new one (#17041).
    const saved = await api.saveExternalSqlFile(defaultName, await formattedSqlForSave(tab), filterExtension, tab.externalSqlEncoding ?? "auto", defaultDirectory, saveInDefaultDirectory || undefined);
    if (!saved) return false;
    queryStore.linkExternalSqlPath(tab.id, saved.path, sqlFileTitleFromPath(saved.path), saved.version, tab.externalSqlEncoding);
    rememberExternalSqlFileTarget(saved.path, { connectionId: tab.connectionId, database: tab.database, catalog: tab.catalog, schema: tab.schema });
    invalidateSaveSqlFolderSelection();
    showSaveSqlDialog.value = false;
    closePendingSavedTab();
    toast(t("savedSql.saved"), 2000);
    return true;
  } catch (e: any) {
    toast(t("toolbar.sqlSaveFailed", { message: e?.message || String(e) }), 5000);
    return false;
  }
}

const defaultSqlSaveDirectory = computed(() => getSqlFileDefaultSaveDirectory(saveSqlDialogTab()?.connectionId));

async function saveActiveSqlAsLocalFile(saveInDefaultDirectory = false) {
  if (saveSqlObjectSourcePayload.value) {
    const saved = await saveObjectSourcePayloadToLocal(saveSqlObjectSourcePayload.value, saveSqlName.value);
    if (saved) {
      invalidateSaveSqlFolderSelection();
      showSaveSqlDialog.value = false;
      saveSqlObjectSourcePayload.value = null;
    }
    return;
  }
  const tab = saveSqlDialogTab();
  if (tab) await saveExternalSqlTabAs(tab, saveSqlName.value, saveInDefaultDirectory);
}

async function importResultArchive() {
  try {
    const bytes = await openQueryResultArchiveFile();
    if (!bytes) return;
    const tabId = await queryStore.importResultArchive(bytes);
    if (!tabId) {
      toast(t("tabs.resultArchiveImportInvalid"), 5000);
      return;
    }
    activeOutputView.value = "result";
    toast(t("tabs.resultArchiveImported"), 2500);
  } catch (e: any) {
    toast(t("tabs.resultArchiveImportFailed", { message: e?.message || String(e) }), 5000);
  }
}

function pasteClipboardAsSqlInCondition() {
  void contentAreaRef.value?.pasteClipboardAsSqlInCondition?.();
}

// Cold-start file arguments can arrive while persisted tabs are still being
// restored. Keep external SQL tabs behind that phase only, so unrelated
// initialization cannot permanently block files opened from the OS.
let desktopOpenTabsRestorationBarrier: OpenTabsRestorationBarrier | null = null;

async function openSqlFilePath(path: string) {
  if (!isTauriRuntime()) return;
  if (!isSqlOrScriptFilePath(path)) {
    try {
      await api.openPathWithDefaultApp(path);
    } catch {
      /* ignore background startup open error */
    }
    return;
  }
  try {
    await desktopOpenTabsRestorationBarrier?.settled;
    const snapshot = await api.readExternalSqlFileSnapshot(path, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb), "auto");
    // Startup and OS-open events have no initiating editor tab. Keep new files
    // unassociated even if persisted tab restoration has since selected one.
    const target = resolveExternalSqlFileTarget(path, (savedConnectionId) => !!connectionStore.getConfig(savedConnectionId), unassociatedExternalSqlFileTarget());
    queryStore.openExternalSqlFile(target.connectionId, target.database, path, snapshot.content, snapshot.version, target.catalog, target.schema, undefined, snapshot.encoding);
  } catch (e: any) {
    toast(t("toolbar.sqlOpenFailed", { message: externalSqlFileOpenErrorMessage(e, (key, params) => t(key, params)) }), 5000);
  }
}

async function openPendingSqlFiles() {
  if (!isTauriRuntime()) return;
  try {
    const paths = await api.pendingOpenSqlFiles();
    for (const path of paths) {
      await openSqlFilePath(path);
    }
  } catch {
    /* ignore startup file-open probing errors */
  }
}

async function openDbFilePath(path: string) {
  if (!isTauriRuntime()) return;
  await connectionStore.initFromDisk();
  try {
    const name = path.split("/").pop()?.split("\\").pop() || path;
    const dbType = await detectDatabaseFileType(path);
    if (!dbType) return;

    // Check for existing connection with the same file path
    const existing = connectionStore.connections.find((c) => c.host === path);
    if (existing) {
      const { ask } = await import("@tauri-apps/plugin-dialog");
      const switchTo = await ask(`A connection to "${path}" already exists. Switch to it?`, {
        title: "Database Already Open",
        kind: "info",
      });
      if (switchTo) {
        connectionStore.activeConnectionId = existing.id;
        connectionStore.ensureConnected(existing.id).catch(() => {});
        const node = connectionStore.treeNodes.find((n) => n.id === existing.id);
        if (node && !node.isExpanded) {
          connectionStore.loadDatabases(existing.id);
        }
      }
      return;
    }

    const config: ConnectionConfig = {
      id: uuid(),
      name,
      db_type: dbType,
      driver_profile: dbType,
      driver_label: dbType === "duckdb" ? "DuckDB" : "SQLite",
      url_params: "",
      host: path,
      port: 0,
      username: "",
      password: "",
    };
    await connectionStore.addConnection(config);
    await connectionStore.connect(config);
    toast(t("welcome.fileOpened", { name }));
  } catch (e: any) {
    toast(t("toolbar.sqlOpenFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function openPendingDbFiles() {
  if (!isTauriRuntime()) return;
  try {
    const paths = await api.pendingOpenDbFiles();
    for (const path of paths) {
      await openDbFilePath(path);
    }
  } catch {
    /* ignore startup file-open probing errors */
  }
}

/**
 * 深链里 `type=` 可寻址的插件连接提供者（例如 SSH 插件注册的 `ssh`）。
 *
 * 插件在运行时注册，深链解析器又必须是纯函数，所以由这里把已安装提供者投影成
 * 只读描述表传进去；插件加载失败只是让 `type=` 退回内置数据库类型，不影响打开弹窗。
 */
async function deepLinkPluginConnectionProviders(): Promise<ConnectionDeepLinkPluginProvider[]> {
  try {
    const registry = createFrontendPluginRegistry(await api.listPlugins(), appLocale.value);
    return registry.listConnectionProviders().map((entry) => ({
      pluginId: entry.plugin.manifest.id,
      providerId: entry.contribution.id,
      label: entry.contribution.label,
      databaseType: entry.contribution.database_type,
      defaultPort: pluginConnectionProviderDefaultPort(entry.contribution),
    }));
  } catch {
    return [];
  }
}

function openConnectionUpdate(update: ConnectionEditPrefill) {
  const config = resolveConnectionEditPrefill(update, connectionStore.connections, showConnectionDialog.value || !!connectionStore.editingConnectionId);
  connectionDialogPrefill.value = null;
  connectionDialogUpdate.value = update;
  connectionPluginProvider.value = null;
  connectionDialogInitialTab.value = "connection";
  connectionStore.stopCreatingConnectionInGroup();
  connectionStore.startEditing(config.id);
  showConnectionDialog.value = true;
}

async function openConnectionDeepLink(url: string) {
  await connectionStore.initFromDisk();
  try {
    const update = parseConnectionDeepLinkUpdate(url);
    if (update) {
      openConnectionUpdate(update);
      return;
    }
    const draft = parseConnectionDeepLink(url, { pluginProviders: await deepLinkPluginConnectionProviders() });
    if (!draft) return;
    // Do not let another external URL replace an unconfirmed update draft.
    if (connectionDialogUpdate.value && showConnectionDialog.value) throw new Error("Close the current connection dialog before opening another connection link.");
    connectionDialogUpdate.value = null;
    connectionStore.stopEditing();
    connectionStore.stopCreatingConnectionInGroup();
    connectionPluginProvider.value = null;
    connectionDialogPrefill.value = draft;
    showConnectionDialog.value = true;
  } catch (e: any) {
    toast(
      t("connection.parseConnectionUrlFailed", {
        message: e?.message || String(e),
      }),
      5000,
    );
  }
}

async function openPendingConnectionLinks() {
  if (!isTauriRuntime()) return;
  try {
    const links = await api.pendingOpenConnectionLinks();
    for (const link of links) {
      await openConnectionDeepLink(link);
    }
  } catch {
    /* ignore startup deep-link probing errors */
  }
}

async function openAiConfigDeepLink(url: string) {
  try {
    const draft = parseAiConfigDeepLink(url);
    if (!draft) return;
    settingsAiConfigDraft.value = draft;
    settingsAiConfigRequestId.value += 1;
    openSettings("ai");
  } catch (e: any) {
    toast(
      t("ai.deepLinkInvalid", {
        message: e?.message || String(e),
      }),
      5000,
    );
  }
}

async function openPendingAiConfigLinks() {
  if (!isTauriRuntime()) return;
  try {
    const links = await api.pendingOpenAiConfigLinks();
    for (const link of links) {
      await openAiConfigDeepLink(link);
    }
  } catch {
    /* ignore startup deep-link probing errors */
  }
}

const pluginCenterInstallRequest = ref<{ id: number; url: string } | null>(null);
let pluginInstallDeepLinkId = 0;

async function openPluginInstallDeepLink(url: string) {
  try {
    const draft = parsePluginInstallDeepLink(url);
    if (!draft) return;
    pluginCenterInstallRequest.value = { id: ++pluginInstallDeepLinkId, url: draft.url };
    openPluginCenterPage();
  } catch (e: any) {
    toast(
      t("pluginPlatform.deepLinkInvalid", {
        message: e?.message || String(e),
      }),
      5000,
    );
  }
}

async function openPendingPluginInstallLinks() {
  if (!isTauriRuntime()) return;
  try {
    const links = await api.pendingOpenPluginInstallLinks();
    for (const link of links) {
      await openPluginInstallDeepLink(link);
    }
  } catch {
    /* ignore startup deep-link probing errors */
  }
}

function setConnectionDialogOpen(value: boolean, options?: { restoreFocus?: boolean }) {
  showConnectionDialog.value = value;
  if (!value) {
    connectionDialogPrefill.value = null;
    connectionDialogUpdate.value = null;
    connectionPluginProvider.value = null;
    connectionDialogInitialTab.value = undefined;
    // Handlers that immediately open another surface (driver store page,
    // settings, or a reopened connection dialog) opt out: the delayed tree
    // refocus would steal focus back from the new surface's autofocus.
    if (options?.restoreFocus !== false) void appSidebarRef.value?.focusSelectedNode();
  }
}

function openConnectionSettings(connectionId: string, initialTab: ConfigTab = "connection") {
  if (!connectionStore.getConfig(connectionId)) return;
  connectionDialogUpdate.value = null;
  connectionDialogPrefill.value = null;
  connectionPluginProvider.value = null;
  connectionDialogInitialTab.value = initialTab;
  connectionStore.startEditing(connectionId);
  showConnectionDialog.value = true;
}

interface NewQueryOptions {
  preferredSource?: NewQueryContextSource;
  openDefault?: boolean;
}

async function newQuery(options: NewQueryOptions = {}) {
  const sqlConnections = connectionStore.connections.filter((connection) => quickConnectionOpenTarget(connection).kind === "query" && supportsGenericNewQuery(connection));
  const connectedSqlConnectionIds = new Set(sqlConnections.filter((connection) => connectionStore.connectedIds.has(connection.id)).map((connection) => connection.id));
  let target = resolveNewQueryTarget({
    activeTab: activeTab.value,
    selectedTreeNode: findTreeNodeById(connectionStore.treeNodes, connectionStore.selectedTreeNodeId),
    activeConnectionId: connectionStore.activeConnectionId,
    connections: connectionStore.connections,
    connectedSqlConnectionIds,
    preferredSource: options.preferredSource,
  });
  if (!target) {
    // No active editor/sidebar choice and no unique online SQL connection:
    // leave the connection unset so the user can choose in the editor toolbar.
    if (sqlConnections.length > 0) queryStore.createTab("", "", undefined, "query");
    return;
  }
  let conn = connectionStore.getConfig(target.connectionId);
  if (!conn) return;

  // Specialized stores such as Meilisearch expose their own workspaces and
  // must not receive a generic query tab. If the current context is such a
  // store, fall back to the first connection with a supported query/workbench
  // action.
  if (!supportsGenericNewQuery(conn)) {
    const fallbackConnection = connectionStore.connections.find((connection) => supportsGenericNewQuery(connection));
    if (!fallbackConnection) return;
    target = resolveNewQueryTarget({
      activeConnectionId: fallbackConnection.id,
      connections: connectionStore.connections,
    });
    if (!target) return;
    conn = connectionStore.getConfig(target.connectionId);
    if (!conn) return;
  }
  connectionStore.activeConnectionId = target.connectionId;
  const connectionTarget = quickConnectionOpenTarget(conn);
  // Capture before ensureConnected: focusing another tab while connecting must
  // not borrow that tab's plugin workspace as the source of this New Query.
  const sourceTab = activeTab.value;
  const sourceWorkbenchId = sourceTab?.mode === "plugin-workbench" && sourceTab.connectionId === target.connectionId ? sourceTab.pluginWorkbench?.context?.workbenchId : undefined;
  if (connectionTarget.kind !== "query") {
    try {
      await connectionStore.ensureConnected(target.connectionId);
      if (connectionTarget.kind === "mq-admin") {
        queryStore.openMqAdmin(target.connectionId);
      } else if (connectionTarget.kind === "nacos-admin") {
        await connectionStore.loadNacosNamespaces(target.connectionId);
        queryStore.openNacosAdmin(target.connectionId);
      } else if (connectionTarget.kind === "plugin-workbench") {
        await queryStore.openPluginConnection(target.connectionId, { forceNew: true, sourceWorkbenchId: typeof sourceWorkbenchId === "string" ? sourceWorkbenchId : undefined });
      } else {
        queryStore.createTab(target.connectionId, "", `${conn.name}:keys`, connectionTarget.kind);
      }
    } catch (e: any) {
      toast(
        t("connection.connectFailed", {
          message: connectFailureMessage(e, target.connectionId),
        }),
        5000,
      );
    }
    return;
  }
  if (options.openDefault) {
    try {
      await connectionStore.ensureConnected(target.connectionId);
      let database = target.database;
      if (target.shouldRefreshDefaultDatabase || !database) {
        const databaseOptions = await getDatabaseOptions(target.connectionId);
        database = resolveDefaultDatabase(conn, databaseOptions);
      }
      await queryStore.openDefaultQuery({ connectionId: target.connectionId, database, catalog: target.catalog });
    } catch (e: any) {
      toast(
        t("connection.connectFailed", {
          message: connectFailureMessage(e, target.connectionId),
        }),
        5000,
      );
    }
    return;
  }
  // Prefill the editor with `SELECT * FROM <focused table>` when enabled and a
  // table context (active data/structure tab or selected table node) is available.
  // Built before createTab so the tab opens with the content directly (no flash).
  const initialSql = resolveNewQueryInitialSql({
    activeTab: activeTab.value,
    selectedTreeNode: findTreeNodeById(connectionStore.treeNodes, connectionStore.selectedTreeNodeId),
    preferredSource: options.preferredSource,
    prefillEnabled: settingsStore.editorSettings.prefillNewQueryWithSelect,
    targetConnectionId: target.connectionId,
    targetDatabase: target.database,
    databaseType: effectiveDatabaseTypeForConnection(conn),
    driverProfile: conn.driver_profile,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(target.connectionId),
    includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
    quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
    quoteFoldingDatabaseType: quoteFoldingDatabaseTypeForConnection(conn),
    keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
  });
  const tabId = queryStore.createTab(conn.id, target.database, undefined, "query", target.schema, initialSql, target.catalog, { schemaQualifiesSql: target.schemaQualifiesSql === true });
  if (initialSql) {
    const prefilledTab = queryStore.tabs.find((t) => t.id === tabId);
    if (prefilledTab) {
      prefilledTab.editorSelection = { anchor: initialSql.length, head: initialSql.length };
    }
  }
  try {
    await connectionStore.ensureConnected(target.connectionId);
    if (target.shouldRefreshDefaultDatabase) {
      const options = await getDatabaseOptions(target.connectionId);
      const nextDb = resolveDefaultDatabase(conn, options);
      if (nextDb !== target.database) {
        queryStore.updateDatabase(tabId, nextDb);
        if (target.schema) {
          queryStore.updateSchema(tabId, target.schema);
        }
      }
      if (!target.schema && (conn.db_type === "oracle" || conn.db_type === "oceanbase-oracle")) {
        try {
          const orderedSchemas = await api.listSchemas(target.connectionId, nextDb);
          const schema = schemaAfterConnectionSwitch(conn.db_type, orderedSchemas, conn.default_schema);
          const latestTab = queryStore.tabs.find((candidate) => candidate.id === tabId);
          if (schema && latestTab && latestTab.connectionId === target.connectionId) {
            queryStore.updateSchema(tabId, schema);
          }
        } catch {
          // Schema metadata failure must not turn a successful connection into an error.
        }
      }
    }
  } catch (e: any) {
    toast(
      t("connection.connectFailed", {
        message: connectFailureMessage(e, target.connectionId),
      }),
      5000,
    );
  }
}

async function openConnectionQuery(connectionId: string) {
  const connection = connectionStore.getConfig(connectionId);
  if (!connection) return;
  rememberRecentConnection(connectionId);
  connectionStore.activeConnectionId = connectionId;
  const initialTarget = quickConnectionOpenTarget(connection);
  if (initialTarget.kind === "mq-admin") {
    queryStore.openMqAdmin(connectionId);
    return;
  }
  if (initialTarget.kind === "nacos-admin") {
    try {
      await connectionStore.ensureConnected(connectionId);
      await connectionStore.loadNacosNamespaces(connectionId);
    } catch (e: any) {
      toast(
        t("connection.connectFailed", {
          message: connectFailureMessage(e, connectionId),
        }),
        5000,
      );
    }
    return;
  }
  if (initialTarget.kind === "plugin-workbench") {
    try {
      await queryStore.openPluginConnection(connectionId);
    } catch (e: any) {
      toast(
        t("connection.connectFailed", {
          message: connectFailureMessage(e, connectionId),
        }),
        5000,
      );
    }
    return;
  }
  if (initialTarget.kind === "etcd" || initialTarget.kind === "zookeeper" || initialTarget.kind === "consul") {
    try {
      await connectionStore.ensureConnected(connectionId);
      queryStore.createTab(connectionId, "", `${connection.name}:keys`, initialTarget.kind);
    } catch (e: any) {
      toast(
        t("connection.connectFailed", {
          message: connectFailureMessage(e, connectionId),
        }),
        5000,
      );
    }
    return;
  }
  const initialSchema = initialTarget.kind === "query" ? initialTarget.schema : undefined;
  const tabId = queryStore.createTab(connectionId, initialTarget.database, undefined, "query", initialSchema);
  try {
    await connectionStore.ensureConnected(connectionId);
    const options = await getDatabaseOptions(connectionId);
    const target = quickConnectionOpenTarget(connection, options);
    if (target.kind === "query") {
      queryStore.updateDatabase(tabId, target.database);
      if (connection.default_schema || connection.db_type === "oracle" || connection.db_type === "oceanbase-oracle") {
        try {
          const orderedSchemas = connection.default_schema ? [] : await api.listSchemas(connectionId, target.database);
          const schema = schemaAfterConnectionSwitch(connection.db_type, orderedSchemas, connection.default_schema);
          const latestTab = queryStore.tabs.find((candidate) => candidate.id === tabId);
          if (schema && latestTab && latestTab.connectionId === connectionId) {
            queryStore.updateSchema(tabId, schema);
          }
        } catch {
          // Schema metadata failure must not turn a successful connection into an error.
        }
      }
    }
  } catch (e: any) {
    toast(
      t("connection.connectFailed", {
        message: connectFailureMessage(e, connectionId),
      }),
      5000,
    );
  }
}

async function openSavedSqlFromWelcome(fileId: string) {
  const file = await savedSqlStore.ensureFileContent(fileId);
  if (!file) return;
  await refreshSavedSqlEditorPositions();
  const tabId = queryStore.openSavedSql(file);
  const openedConnectionId = queryStore.tabs.find((tab) => tab.id === tabId)?.connectionId ?? file.connectionId;
  if (openedConnectionId) connectionStore.activeConnectionId = openedConnectionId;
  void savedSqlStore.recordFileUsage(file.id);
  toast(t("welcome.fileOpened", { name: file.name }), 2000);
}

function tableTargetFromActiveTab(table: string | SqlObjectNavigationTarget, context?: SqlObjectNavigationContext) {
  const tab = context ?? activeTab.value;
  if (!tab) return null;
  const connectionId = tab.connectionId;
  const catalog = tab.tableMeta?.catalog || tab.catalog;
  if (typeof table !== "string") {
    // Structured targets already separate qualifiers; reparsing would corrupt quoted object names that contain dots.
    return sqlObjectNavigationContextTarget(table, tab);
  }

  let database = tab.database;
  let schema = tab.schema;
  const tableName = table;

  const parts = tableName.split(".").filter(Boolean);
  const rawTableName = parts[parts.length - 1] || tableName;
  if (parts.length >= 3) {
    database = parts[parts.length - 3] || database;
    schema = parts[parts.length - 2];
  } else if (parts.length === 2) {
    const dbType = connectionStore.getConfig(connectionId)?.db_type;
    if (dbType && !isSchemaAware(dbType) && !isSingleDatabase(dbType)) {
      database = parts[0] || database;
      schema = undefined;
    } else {
      schema = parts[0];
    }
  }

  return { connectionId, database, catalog, schema, tableName: rawTableName, tableType: undefined };
}

async function onClickTable(table: SqlObjectNavigationTarget, context?: SqlObjectNavigationContext) {
  if (table.type === "index") {
    const origin = context ?? activeTab.value;
    if (!origin || !table.parentName || !table.parentSchema || !table.schema) return;
    queryStore.openObjectProperties({ connectionId: origin.connectionId, database: origin.database, catalog: origin.catalog, schema: table.parentSchema, name: table.parentName, objectType: "TABLE", initialTab: "indexes", focusObject: { owner: table.schema, name: table.name, type: "INDEX" } });
    return;
  }
  // Procedures/functions/packages open source (same as sidebar view-source), not table data/DDL.
  if (isSqlObjectNavigationRoutineType(table.type)) {
    await onOpenObjectSource(table, false, context);
    return;
  }
  const target = tableTargetFromActiveTab(table, context);
  if (!target) return;
  const sourceKind = sqlObjectNavigationSourceKind(table);
  const navigationTarget = settingsStore.editorSettings.clickTableNavigationTarget;
  if (navigationTarget === "sidebar" && !sourceKind && !context && !isDetachedWindowContext && activeTab.value) {
    isZenMode.value = false;
    await locateTabInSidebar({
      id: activeTab.value.id,
      title: target.tableName,
      connectionId: target.connectionId,
      database: target.database,
      catalog: target.catalog,
      schema: target.schema,
      mode: "data",
      sql: "",
      isExecuting: false,
    });
    return;
  }
  const action = resolveTableClickAction(sourceKind, navigationTarget === "sidebar" ? "data" : navigationTarget);
  if (action.kind === "dialog") {
    // Views and materialized views open their definition for both "structure" and "ddl".
    queryEditorDdlTarget.value = { ...target, objectType: action.objectType };
    showQueryEditorDdlDialog.value = true;
    return;
  }
  if (navigationTarget === "structure") {
    queryStore.openTableStructure(target.connectionId, target.database, target.schema, target.tableName, "columns", undefined, target.catalog);
    return;
  }
  if (navigationTarget === "ddl") {
    queryStore.openTableStructure(target.connectionId, target.database, target.schema, target.tableName, "ddl", undefined, target.catalog);
    return;
  }
  try {
    await openObjectBrowserTableTarget(target);
  } catch (e: any) {
    toast(t("connection.connectFailed", { message: connectFailureMessage(e, target.connectionId) }), 5000);
  }
}

async function onViewTableData(table: SqlObjectNavigationTarget) {
  const target = tableTargetFromActiveTab(table);
  if (!target) return;
  try {
    await openObjectBrowserTableTarget(target);
  } catch (e: any) {
    toast(t("connection.connectFailed", { message: connectFailureMessage(e, target.connectionId) }), 5000);
  }
}

function onViewTableDdl(table: SqlObjectNavigationTarget) {
  const target = tableTargetFromActiveTab(table);
  if (!target) return;
  queryEditorDdlTarget.value = { ...target, objectType: sqlObjectNavigationSourceKind(table), column: table.ddlColumn };
  showQueryEditorDdlDialog.value = true;
}

function onEditTableStructure(table: SqlObjectNavigationTarget) {
  const target = tableTargetFromActiveTab(table);
  // Keep view-like objects out of the table editor even if a stale menu dispatches this event.
  if (!target || sqlObjectNavigationSourceKind(table)) return;
  queryStore.openTableStructure(target.connectionId, target.database, target.schema, target.tableName, undefined, undefined, target.catalog);
}

let importTableDataRequestSeq = 0;

async function onImportTableData(table: SqlObjectNavigationTarget, tabId?: string, origin?: SqlImportTableOriginContext) {
  const requestId = ++importTableDataRequestSeq;
  await runQueryTabTableImport({
    table,
    tabId,
    origin,
    findTab: (candidateTabId) => queryStore.tabs.find((candidate) => candidate.id === candidateTabId),
    getConnection: (connectionId) => connectionStore.getConfig(connectionId),
    ensureConnected: (connectionId) => connectionStore.ensureConnected(connectionId),
    listTables: (connectionId, database, schema, filter, catalog) => (catalog ? api.listTables(connectionId, database, schema, filter, undefined, undefined, undefined, catalog) : api.listTables(connectionId, database, schema, filter)),
    isCurrentRequest: () => requestId === importTableDataRequestSeq,
    onVerified: (verifiedTarget) => {
      connectionStore.tableImportSource = verifiedTarget;
    },
    onRejected: (failure) => {
      toast(editorTableImportFailureMessage(failure, t, table.name), 4000);
    },
  });
}

function onOpenDependencyObject(context: ObjectDependencyTarget, target: SqlObjectNavigationTarget) {
  return onClickTable(target, context);
}

function objectSourceTabTitle(name: string, objectType: ObjectSourceKind, signature?: string): string {
  const title = `Source - ${name}`;
  return objectType === "PROCEDURE" && signature ? `${title}(${signature})` : title;
}

function onOpenObjectSource(table: SqlObjectNavigationTarget, initialEditing: boolean, context?: SqlObjectNavigationContext) {
  const provisionalTarget = tableTargetFromActiveTab(table, context);
  if (!provisionalTarget) return;
  const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(provisionalTarget.connectionId));
  // Oracle-family: unquoted → UPPER; quoted mixed-case keeps written case for ALL_SOURCE lookup.
  const navigation = databaseType === "oracle" || databaseType === "dameng" || databaseType === "oceanbase-oracle" || databaseType === "yashandb" || databaseType === "oscar" ? normalizeOracleNavigationTarget(table) : table;
  const target = tableTargetFromActiveTab(navigation, context);
  const objectType = sqlObjectNavigationSourceKind(navigation);
  if (!target || !objectType) return;
  const sourceName = sqlObjectNavigationSourceName(navigation);
  const sourceSchema = sqlObjectNavigationSourceSchema(navigation, target.schema || target.database);
  // `PKG.MEMBER` 打开的是整个包体，成员身份只用来定位光标：它不属于包体的取源
  // 身份，混进去会让后端按重载去匹配一个不存在的独立子程序。
  const focusMember = sqlObjectNavigationPackageMember(navigation);
  const sourceSignature = focusMember ? undefined : navigation.signature;
  try {
    // Keep the editor navigation path aligned with the sidebar: create a visible
    // pending tab first, then let the store own connection/source loading.
    if (settingsStore.editorSettings.routineSourceOpenMode === "query-tab") {
      queryStore.openObjectSourceTabPending({
        connectionId: target.connectionId,
        database: target.database,
        title: objectSourceTabTitle(sourceName, objectType, sourceSignature),
        schema: sourceSchema || target.database,
        catalog: target.catalog,
        initialEditing,
        request: { name: sourceName, objectType, signature: sourceSignature },
        ...(focusMember ? { focusMember } : {}),
      });
      return;
    }

    // The dialog owns ensureConnected so its existing loading/error/retry UI is
    // mounted before a slow connection health check or Oracle metadata query.
    queryEditorObjectSourceTarget.value = {
      connectionId: target.connectionId,
      database: target.database,
      catalog: target.catalog,
      schema: sourceSchema,
      name: sourceName,
      objectType,
      initialEditing,
      signature: sourceSignature,
      ...(focusMember ? { focusMember } : {}),
    };
    showQueryEditorObjectSourceDialog.value = true;
  } catch (e: any) {
    toast(t("connection.connectFailed", { message: connectFailureMessage(e, target.connectionId) }), 5000);
  }
}

function onQueryEditorObjectSourceSaved() {
  const target = queryEditorObjectSourceTarget.value;
  if (!target) return;
  connectionStore.invalidateMetadataCache(target.connectionId, target.database, target.schema, target.name);
  connectionStore.invalidateCompletionCache(target.connectionId, target.database);
  contentAreaRef.value?.refreshQueryEditorCompletionCache();
}

async function changeActiveConnection(tabId: string, connectionId: string) {
  const tab = resolveToolbarTab(tabId);
  if (!tab) return;
  const connection = connectionStore.getConfig(connectionId);
  if (!connection) return;
  if (connectionRequiredTabId.value === tab.id) {
    connectionRequiredTabId.value = null;
  }
  const previousDatabase = tab.database;
  const hasConfiguredDatabase = !!connection.database?.trim();
  const usesOracleSessionSchema = connection.db_type === "oracle" || connection.db_type === "oceanbase-oracle";
  const initialDatabase = resolveDefaultDatabase(connection, []);
  queryStore.updateConnection(tab.id, connectionId, initialDatabase);
  let resultGeneration = tab.resultViewGeneration;
  let isCurrentTarget = queryStore.createExecutionTargetGuard(tab.id);
  // Asynchronous database and schema defaults must not change a target after
  // SQL or EXPLAIN has already used it, even if the request has finished.
  const canApplyLoadedTarget = () => isCurrentTarget() && !tab.isExecuting && !tab.isExplaining && !tab.lastExplainedSql && tab.resultViewGeneration === resultGeneration;
  if (tab.externalSqlPath) rememberExternalSqlFileTarget(tab.externalSqlPath, { connectionId, database: initialDatabase, catalog: undefined, schema: undefined });
  connectionStore.activeConnectionId = connectionId;
  try {
    await connectionStore.ensureConnected(connectionId, { activate: false });
    if (!canApplyLoadedTarget()) return;
    let databaseOptions: string[] = [];
    if (!hasConfiguredDatabase) {
      databaseOptions = await getDatabaseOptions(connectionId, { databasesOnly: true });
    } else if (previousDatabase && previousDatabase !== initialDatabase && !usesOracleSessionSchema) {
      // A configured database is still usable if listing alternate databases fails.
      databaseOptions = await getDatabaseOptions(connectionId, { databasesOnly: true }).catch(() => []);
    }
    if (!canApplyLoadedTarget()) return;
    const keepPreviousDatabase = previousDatabase && databaseOptions.includes(previousDatabase);
    const database = keepPreviousDatabase ? previousDatabase : resolveDefaultDatabase(connection, databaseOptions);
    queryStore.updateDatabase(tab.id, database);
    resultGeneration = tab.resultViewGeneration;
    isCurrentTarget = queryStore.createExecutionTargetGuard(tab.id);
    if (tab.externalSqlPath) rememberExternalSqlFileTarget(tab.externalSqlPath, { connectionId, database, catalog: undefined, schema: undefined });
    if (connection.default_schema || usesOracleSessionSchema) {
      try {
        // A configured default wins. Otherwise Oracle/OB returns the session's current schema first.
        const orderedSchemas = connection.default_schema ? [] : await api.listSchemas(connectionId, database);
        if (!canApplyLoadedTarget()) return;
        const schema = schemaAfterConnectionSwitch(connection.db_type, orderedSchemas, connection.default_schema);
        const latestTab = queryStore.tabs.find((candidate) => candidate.id === tab.id);
        if (schema && latestTab && latestTab.connectionId === connectionId) {
          queryStore.updateSchema(tab.id, schema);
          if (tab.externalSqlPath) rememberExternalSqlFileTarget(tab.externalSqlPath, { connectionId, database, catalog: undefined, schema });
        }
      } catch {
        // Schema metadata failure must not turn a successful connection switch into a connection error.
      }
    }
  } catch (e: any) {
    if (!canApplyLoadedTarget()) return;
    toast(
      t("connection.connectFailed", {
        message: connectFailureMessage(e, connectionId),
      }),
      5000,
    );
  }
}

function changeActiveDatabase(tabId: string, database: string) {
  const tab = resolveToolbarTab(tabId);
  if (tab) {
    queryStore.updateDatabase(tab.id, database);
    if (tab.externalSqlPath) rememberExternalSqlFileTarget(tab.externalSqlPath, { connectionId: tab.connectionId, database, catalog: tab.catalog, schema: tab.schema });
    if (databaseRequiredTabId.value === tab.id && database) {
      databaseRequiredTabId.value = null;
    }
  }
}

function changeActiveCatalog(tabId: string, catalog: string | undefined, database: string) {
  const tab = resolveToolbarTab(tabId);
  if (tab) {
    queryStore.updateCatalog(tab.id, catalog, database);
    if (tab.externalSqlPath) rememberExternalSqlFileTarget(tab.externalSqlPath, { connectionId: tab.connectionId, database, catalog, schema: tab.schema });
  }
}

async function setActiveDatabaseAsDefault(tabId?: string) {
  const tab = resolveToolbarTab(tabId);
  if (!tab || !tab.connectionId || !tab.database || tab.catalog) return;
  await connectionStore.setDefaultDatabase(tab.connectionId, tab.database);
}

async function clearActiveDefaultDatabase(tabId?: string) {
  const tab = resolveToolbarTab(tabId);
  if (!tab || !tab.connectionId) return;
  await connectionStore.clearDefaultDatabase(tab.connectionId);
}

function changeActiveSchema(tabId: string, schema: string | undefined) {
  const tab = resolveToolbarTab(tabId);
  if (!tab) return;
  // 工具栏选择是显式执行作用域：SQL Server 未限定表名会按它改写（#8951）。
  queryStore.updateSchema(tab.id, schema, { schemaQualifiesSql: true });
  if (tab.externalSqlPath) rememberExternalSqlFileTarget(tab.externalSqlPath, { connectionId: tab.connectionId, database: tab.database, catalog: tab.catalog, schema });
}

function openGitHub() {
  openUrl("https://github.com/t8y2/dbx");
}
function openMcpGuide() {
  openUrl("https://dbxio.com/cn/docs/mcp");
}
function openDbxWebsite() {
  openUrl("https://dbxio.com");
}

function setSidebarOpen(open: boolean) {
  sidebarRevealRef.value?.dismiss();
  if (narrowWebLayout.value) {
    narrowSidebarOpen.value = open;
    return;
  }
  wideSidebarOpen.value = open;
  safeLocalStorageSet("dbx-sidebar-open", open ? "true" : "false");
}

function locateSqlFile(tab: QueryTab) {
  const path = queryTabExternalFilePath(tab);
  if (!path || isDetachedWindowContext) return;
  isZenMode.value = false;
  setSqlFilesDockOpen(true);
  sqlFileLocateRequest.value = { id: ++sqlFileLocateRequestId, path };
  sqlFilesDockTab.value = "files";
}

function finishSqlFileLocate(requestId: number) {
  if (sqlFileLocateRequest.value?.id === requestId) sqlFileLocateRequest.value = null;
}

function locateSqlLibraryFile(tab: QueryTab) {
  if (!tab.savedSqlId || isDetachedWindowContext) return;
  isZenMode.value = false;
  openRightSidebarPanel("sqlLibrary");
  sqlLibraryLocateRequest.value = { id: ++sqlLibraryLocateRequestId, fileId: tab.savedSqlId };
}

function finishSqlLibraryLocate(requestId: number) {
  if (sqlLibraryLocateRequest.value?.id === requestId) sqlLibraryLocateRequest.value = null;
}

async function locateTabInSidebar(tab: QueryTab) {
  setSidebarOpen(true);
  await nextTick();
  await appSidebarRef.value?.locateTabInSidebar(tab);
}

/**
 * Query tab an AI-initiated action must run in: the one belonging to the
 * *requested* connection, resolved according to `aiSqlApplyTargetMode` (#12438).
 *
 * Deliberately not `ensureQueryTab()` — that returns whichever query tab happens
 * to be active, which is how a conversation bound to one database appended its
 * SQL to, and executed it on, another connection's editor (#9902). Focus is left
 * alone (`activate: false`), so running a conversation never yanks the user's
 * editor away.
 */
function ensureQueryTabForConnection(target: AiConversationBinding, options: { mode?: AiSqlApplyTargetMode } = {}): string {
  if (!target.connectionId) return "";
  const database = target.database || "";
  const schema = target.schema || undefined;
  // A detached window hands back only its original tab. Never create a hidden
  // AI output tab that would be lost when this window returns to the main host.
  if (isDetachedWindowContext) {
    return (
      resolveAiSqlTargetTabId(
        queryStore.tabs.filter((tab) => tab.id === detachedContextTabId),
        detachedContextTabId,
        target,
        "current",
      ) ?? ""
    );
  }
  const mode = options.mode ?? settingsStore.editorSettings.aiSqlApplyTargetMode;
  const resolvedId = resolveAiSqlTargetTabId(queryStore.tabs, queryStore.activeTabId, target, mode);
  if (resolvedId !== null) return resolvedId;
  return queryStore.createTab(target.connectionId, database, undefined, "query", schema, undefined, undefined, { activate: false });
}

/** Bounded wait for a newly selected Redis console to mount. */
const REDIS_CONSOLE_READY_TIMEOUT_MS = 2000;
const REDIS_CONSOLE_READY_POLL_MS = 50;

function routeAiRedisCommand(command: string, execute: boolean, target: AiConversationBinding): boolean {
  const connection = target.connectionId ? connectionStore.getConfig(target.connectionId) : undefined;
  if (connection?.db_type !== "redis") return false;

  // Redis has no headless command path — the console *is* the execution vehicle,
  // and it renders only for the active tab. We deliberately do NOT switch to the
  // bound connection's console: "an AI action never moves the workspace" is the
  // whole point of #9902, and an exception here would reintroduce exactly the
  // behaviour it removes. The user opens that console and retries instead.
  void deliverRedisAiCommand(command, execute, target);
  return true;
}

/**
 * Delivers to the bound connection's console when it is already on screen, and
 * otherwise refuses with a visible reason.
 *
 * The bounded wait covers the one benign case — the user just switched to that
 * console and it is still mounting. Readiness is polled through a side-effect-free
 * probe rather than re-issuing the command: a command that ran but reported
 * `false` (e.g. a dangerous command awaiting confirmation) must not execute twice.
 */
async function deliverRedisAiCommand(command: string, execute: boolean, target: AiConversationBinding): Promise<void> {
  const deadline = performance.now() + REDIS_CONSOLE_READY_TIMEOUT_MS;
  while (!contentAreaRef.value?.isRedisConsoleReady(target)) {
    if (performance.now() >= deadline) {
      // A console.warn is invisible in a desktop app, and the command the user
      // asked for is simply not going to run — say so, and say what to do.
      console.warn("[DBX] Redis AI command could not reach the bound Redis console");
      toast(t("ai.redisConsoleUnreachable"), 5000);
      return;
    }
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, REDIS_CONSOLE_READY_POLL_MS));
  }
  const routed = execute ? contentAreaRef.value?.executeRedisCommand(command, target) : contentAreaRef.value?.insertRedisCommand(command, target);
  const handled = await routed;
  if (!handled) {
    console.warn("[DBX] Redis AI command was not accepted by the bound Redis console");
    toast(t("ai.redisConsoleUnreachable"), 5000);
  }
}

/** Current editor text of the tab an AI action targets. */
function aiTargetTabSql(tabId: string): string {
  return queryStore.tabs.find((tab) => tab.id === tabId)?.sql ?? "";
}

/**
 * Whether an AI action's feedback has to come from the panel instead of the tab.
 *
 * Deliberately *conservative* against the `v-show` on the editor content
 * (`isSpecialPageActive || (!isAiPanelMaximized && !isHistoryPanelMaximized) ||
 * isZenMode`): any state that hides the workspace counts as not rendered. Zen
 * mode is the one divergence — it renders the workspace while `isAiPanelMaximized`
 * can still be latched, and the AI panel itself is hidden in zen, so reporting the
 * toast there is the right call rather than a spare one. This can only ever
 * produce an extra notice; it never hides one.
 */
function workspaceRendered(): boolean {
  return !isAiPanelMaximized.value && !isHistoryPanelMaximized.value && !isSpecialPageActive.value;
}

/**
 * Whether an AI action's target tab is actually on screen (#11962).
 *
 * "On screen" means the workspace renders *and* the tab is the active tab of
 * some editor group. Every group renders (SqlEditorWorkspace.vue), so a
 * non-focused split group's active tab counts — same idiom as
 * `SqlEditorWorkspace.editorGroupForTab`.
 */
function aiTargetTabOnScreen(tabId: string): boolean {
  return workspaceRendered() && queryStore.groups.some((group) => group.activeTabId === tabId);
}

function aiTargetTabTitle(tabId: string): string {
  const tab = queryStore.tabs.find((candidate) => candidate.id === tabId);
  return tab ? tabDisplayTitle(tab, t) : tabId;
}

/** Rows returned or affected by the target tab's current result, for the panel summary. */
function aiTargetResultCounts(tabId: string): { rows?: number; affectedRows?: number } {
  const result = queryStore.tabs.find((tab) => tab.id === tabId)?.result;
  if (!result || result.execution_error === true) return {};
  return {
    ...(result.rows.length ? { rows: result.rows.length } : {}),
    ...(result.affected_rows ? { affectedRows: result.affected_rows } : {}),
  };
}

/**
 * Outcome reasons that mean the user was already shown something (a danger or
 * production dialog, the SQL-parameter dialog, the read-only unlock prompt, the
 * blocked-Redis toast, the "select a database" toast) and dismissed it. The
 * panel then only stops its "running" state — no second report.
 */
const DISMISSED_OUTCOME_REASONS = new Set(["cancelled", "parameters", "blocked", "missing-database"]);

/**
 * AI actions waiting for a dialog-parked execution (#11962).
 *
 * Keyed by tab because the resumed execution identifies itself by tab only, and
 * the parameter / danger dialogs are modal, so one pending entry per tab is
 * enough; a second click on the same tab simply takes over the entry.
 */
const deferredAiSqlActions = new Map<string, number>();

function rememberDeferredAiSqlAction(tabId: string, requestId: number | undefined): void {
  if (requestId !== undefined) deferredAiSqlActions.set(tabId, requestId);
}

/**
 * Settlement of a dialog-parked execution. Executions started from the editor
 * reach this too — they have no entry, and the editor owns its own feedback — so
 * an unknown tab is deliberately ignored.
 */
function settleDeferredAiSqlAction(outcome: SqlExecutionOutcome): void {
  const tabId = outcome.tabId;
  const requestId = tabId ? deferredAiSqlActions.get(tabId) : undefined;
  if (tabId) deferredAiSqlActions.delete(tabId);
  if (requestId === undefined) return;
  settleAiSqlAction(requestId, outcome);
}

/**
 * Reports an AI action's settlement to the panel and, when the target tab is not
 * on screen, raises the toast plus `[查看]` action that gets the user there.
 *
 * Feedback lives here because the editor cannot deliver it: the target tab is
 * created without activation (#9902) and may be hidden behind another tab, a
 * maximized panel, or a settings page. Never activates the tab itself — only the
 * `[查看]` click does.
 */
function settleAiSqlAction(requestId: number | undefined, outcome: AiSqlActionOutcome): void {
  const tabId = outcome.tabId;
  if (outcome.status === "deferred") {
    // Parked on a parameter / danger / Redis dialog. The block keeps its "running"
    // state — the click still shows something — and nothing is reported yet: the
    // execution has not run, so the resumed one settles it through
    // `onDeferredExecutionSettled`.
    rememberDeferredAiSqlAction(outcome.tabId, requestId);
    return;
  }
  const targetOnScreen = !!tabId && aiTargetTabOnScreen(tabId);
  const feedback = aiSqlActionFeedback(outcome, { targetOnScreen, tabTitle: tabId ? aiTargetTabTitle(tabId) : undefined });
  const feedbackText = feedback.level === "none" ? undefined : t(feedback.messageKey, feedback.params);

  if (requestId !== undefined && aiAssistantRef.value) {
    const report: AiSqlActionReport = (() => {
      if (outcome.status === "applied") return { requestId, status: "applied" };
      if (outcome.status === "not-started") {
        // A dismissal (dialog answered) has nothing to say; anything else keeps the
        // reason in the block, where it outlives the toast.
        return DISMISSED_OUTCOME_REASONS.has(outcome.reason) ? { requestId, status: "dismissed" as const } : { requestId, status: "unavailable" as const, ...(feedbackText ? { message: feedbackText } : {}) };
      }
      return {
        requestId,
        status: outcome.ok ? ("succeeded" as const) : ("failed" as const),
        ...(outcome.ok ? aiTargetResultCounts(outcome.tabId) : { message: outcome.errorMessage }),
      };
    })();
    aiAssistantRef.value.reportAiSqlAction(report);
  }

  if (feedback.level === "none" || feedbackText === undefined) return;
  const revealTabId = feedback.revealTabId;
  // `[查看]` is the only path that moves the workspace (#9902): the AI action
  // itself never activates, selects, or creates anything the user did not ask for.
  const reveal = revealTabId ? { label: t("ai.sqlActionViewTab"), onClick: () => activateQueryTab(revealTabId) } : undefined;
  toast(feedbackText, 5000, reveal);
}

function onNavicatInsertSnippet(sql: string) {
  const tab = activeTab.value;
  if (!tab || tab.mode !== "query") return;
  const currentSql = tab.sql ?? "";
  const trimmedCurrent = currentSql.trimEnd();
  const nextSql = trimmedCurrent ? `${trimmedCurrent}\n\n${sql}` : sql;
  queryStore.updateSql(tab.id, nextSql);
}

function onAiAppendSql(sql: string, target: AiConversationBinding, requestId?: number) {
  if (routeAiRedisCommand(sql, false, target)) {
    // Redis keeps its own feedback (`ai.redisConsoleUnreachable`); this only
    // stops the block's "running" state, which no editor tab can settle.
    settleAiSqlAction(requestId, { status: "not-started", reason: "blocked" });
    return;
  }
  const tabId = ensureQueryTabForConnection(target);
  if (!tabId) {
    settleAiSqlAction(requestId, { status: "not-started", reason: "no-connection" });
    return;
  }
  const currentSql = aiTargetTabSql(tabId);
  const appendedSql = buildDeduplicatedAppendedEditorSql(currentSql, sql);
  if (appendedSql !== currentSql) queryStore.updateSql(tabId, appendedSql);
  settleAiSqlAction(requestId, { status: "applied", tabId });
}

function runAiGeneratedSql(sql: string, tabId: string, requestId?: number): Promise<void> {
  if (!tabId) {
    settleAiSqlAction(requestId, { status: "not-started", reason: "no-connection" });
    return Promise.resolve();
  }
  selectedSql.value = "";
  return nextTick(async () => {
    try {
      settleAiSqlAction(requestId, await tryExecute(sql, { tabId }));
    } catch (error) {
      // Execution threw before it could report. Settle as a failure anyway: a
      // request that never comes back must not leave the block spinning.
      settleAiSqlAction(requestId, { status: "started", ok: false, errorMessage: translateBackendError(t, error), tabId });
    }
  });
}

function onAiExecuteSql(sql: string, target: AiConversationBinding, requestId?: number) {
  if (routeAiRedisCommand(sql, true, target)) {
    settleAiSqlAction(requestId, { status: "not-started", reason: "blocked" });
    return;
  }
  const tabId = ensureQueryTabForConnection(target);
  if (!tabId) {
    settleAiSqlAction(requestId, { status: "not-started", reason: "no-connection" });
    return;
  }
  const currentSql = aiTargetTabSql(tabId);
  const appendedSql = buildDeduplicatedAppendedEditorSql(currentSql, sql);
  if (appendedSql !== currentSql) queryStore.updateSql(tabId, appendedSql);
  void runAiGeneratedSql(sql, tabId, requestId);
}

function onAiTempRunSql(sql: string, target: AiConversationBinding, requestId?: number) {
  if (routeAiRedisCommand(sql, true, target)) {
    settleAiSqlAction(requestId, { status: "not-started", reason: "blocked" });
    return;
  }
  void runAiGeneratedSql(sql, ensureQueryTabForConnection(target), requestId);
}

function onAiRequestAutoExecuteSql(sql: string, target: AiConversationBinding) {
  if (routeAiRedisCommand(sql, true, target)) return;
  const tabId = ensureQueryTabForConnection(target);
  if (!tabId) return;
  // The production gate and the danger classifier must judge the connection the
  // SQL will actually run on, not whichever tab is visible (#9902).
  const connection = target.connectionId ? connectionStore.getConfig(target.connectionId) : undefined;
  queryStore.updateSql(tabId, buildAppendedEditorSql(aiTargetTabSql(tabId), sql));
  selectedSql.value = "";

  if (isInteractiveDdlBlockingEnabled(settingsStore.editorSettings.confirmDangerousSqlExecution, settingsStore.editorSettings.blockDdlExecution)) {
    const ddlAssessment = detectBlockedDdl(sql, kingbaseSqlDatabaseType(connection) ?? effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type);
    if (ddlAssessment.blocked) {
      openDdlBlockedDialog(sql, ddlAssessment.operations);
      return;
    }
  }

  const productionAssessment = assessProductionSql(sql, connection, target.database);
  if (productionAssessment.active && productionAssessment.isMutation) {
    toast(t("production.aiReviewRequired"), 5000);
    return;
  }

  const decision = classifyAiSqlExecution(sql, connection);
  if (decision.action === "block") {
    toast(t("ai.autoSqlBlocked"), 5000);
    return;
  }

  nextTick(() => {
    if (decision.action === "auto_execute") {
      void doExecute(sql, undefined, { tabId });
      return;
    }
    requestDangerConfirmation(sql, tabId);
  });
}

function onAiOpenExplainPlan(sql: string, target: AiConversationBinding) {
  const tabId = ensureQueryTabForConnection(target);
  if (!tabId) return;
  queryStore.updateSql(tabId, buildAppendedEditorSql(aiTargetTabSql(tabId), sql));
  selectedSql.value = "";
  nextTick(() => {
    void tryExplain(sql, { tabId });
  });
}

async function handleQuickOpenSelect(item: any) {
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();

  // Handle SQL file types first — they don't require a database connection
  if (item.type === "content_match" && item.filePath) {
    try {
      const snapshot = await api.readExternalSqlFileSnapshot(item.filePath, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb));
      const target = resolveExternalSqlFileTargetForActiveTab(item.filePath, queryStore.tabs, queryStore.activeTabId, (connectionId) => connectionStore.getConfig(connectionId));
      queryStore.openExternalSqlFile(target.connectionId, target.database, item.filePath, snapshot.content, snapshot.version, target.catalog, target.schema, { line: item.line ?? 1, column: item.column }, snapshot.encoding);
    } catch (e: any) {
      toast(
        externalSqlFileOpenErrorMessage(e, (key, params) => t(key, params)),
        5000,
      );
    }
    return;
  }

  if (item.type === "sql_file" && item.filePath) {
    if (!isSqlOrScriptFilePath(item.filePath)) {
      if (!isTauriRuntime()) {
        toast(t("sqlFileTree.desktopOnly"), 3000);
        return;
      }
      try {
        await api.openPathWithDefaultApp(item.filePath);
      } catch (e: any) {
        toast(t("sqlFileTree.openWithDefaultAppFailed", { message: translateBackendError(t, e) }), 5000);
      }
      return;
    }

    try {
      const snapshot = await api.readExternalSqlFileSnapshot(item.filePath, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb));
      const target = resolveExternalSqlFileTargetForActiveTab(item.filePath, queryStore.tabs, queryStore.activeTabId, (connectionId) => connectionStore.getConfig(connectionId));
      queryStore.openExternalSqlFile(target.connectionId, target.database, item.filePath, snapshot.content, snapshot.version, target.catalog, target.schema, undefined, snapshot.encoding);
    } catch (e: any) {
      toast(
        externalSqlFileOpenErrorMessage(e, (key, params) => t(key, params)),
        5000,
      );
    }
    return;
  }

  if (item.type === "sql_library_file" && item.sqlFileId) {
    const file = await savedSqlStore.ensureFileContent(item.sqlFileId);
    if (!file) return;
    await refreshSavedSqlEditorPositions();
    const tabId = queryStore.openSavedSql(file);
    connectionStore.activeConnectionId = queryStore.tabs.find((tab) => tab.id === tabId)?.connectionId ?? file.connectionId;
    void savedSqlStore.recordFileUsage(file.id);
    return;
  }

  // Standalone plugin workbenches open without a database connection
  if (item.type === "plugin_workbench" && item.pluginId && item.contributionId) {
    queryStore.openPluginWorkbench(item.pluginId, item.contributionId, { title: item.label });
    return;
  }

  // Plugin connections have their own destination (a contributed workbench or
  // filesystem provider). Route them through the same lifecycle used by the
  // sidebar instead of treating them like database connections and attempting
  // to load a database tree.
  if (item.type === "connection" && connectionStore.getConfig(item.connectionId)?.db_type === "plugin") {
    await openConnectionQuery(item.connectionId);
    return;
  }

  // For all other types, set the active connection
  connectionStore.activeConnectionId = item.connectionId;

  // Ensure connection is connected
  try {
    await connectionStore.ensureConnected(item.connectionId);
  } catch (error) {
    console.error("Failed to connect:", error);
    toast(t("connection.connectFailed", { message: connectFailureMessage(error, item.connectionId) }), 5000);
    return;
  }

  // Navigate based on type
  if (item.type === "connection") {
    // Expand connection node in sidebar
    // Tree node ID for connection is just the connectionId
    const connNode = findTreeNodeById(connectionStore.treeNodes, item.connectionId);
    if (connNode && !connNode.isExpanded) {
      const config = connectionStore.getConfig(item.connectionId);
      if (config?.db_type === "redis") {
        await connectionStore.loadRedisDatabases(item.connectionId);
      } else if (config?.db_type === "etcd") {
        await connectionStore.loadEtcdRoot(item.connectionId);
      } else if (config?.db_type === "zookeeper") {
        await connectionStore.loadZooKeeperRoot(item.connectionId);
      } else if (config?.db_type === "consul") {
        await connectionStore.loadConsulRoot(item.connectionId);
      } else if (config?.db_type === "mongodb") {
        await connectionStore.loadMongoDatabases(item.connectionId);
      } else if (config?.db_type === "elasticsearch" || config?.db_type === "easysearch" || config?.db_type === "meilisearch" || config?.db_type === "solr") {
        await connectionStore.openElasticsearchConnectionTree(item.connectionId);
      } else if (config?.db_type === "qdrant" || config?.db_type === "milvus" || config?.db_type === "weaviate" || config?.db_type === "chromadb") {
        await connectionStore.loadVectorCollections(item.connectionId);
      } else if (config?.db_type === "mq") {
        await connectionStore.loadMqTenants(item.connectionId);
      } else {
        await connectionStore.loadDatabases(item.connectionId);
      }
    }
    return;
  } else if (item.type === "database") {
    // Expand connection node first
    // Tree node ID for connection is just the connectionId
    const connNode = findTreeNodeById(connectionStore.treeNodes, item.connectionId);
    if (connNode && !connNode.isExpanded) {
      const config = connectionStore.getConfig(item.connectionId);
      if (config?.db_type === "redis") {
        await connectionStore.loadRedisDatabases(item.connectionId);
      } else if (config?.db_type === "etcd") {
        await connectionStore.loadEtcdRoot(item.connectionId);
      } else if (config?.db_type === "zookeeper") {
        await connectionStore.loadZooKeeperRoot(item.connectionId);
      } else if (config?.db_type === "consul") {
        await connectionStore.loadConsulRoot(item.connectionId);
      } else if (config?.db_type === "mongodb") {
        await connectionStore.loadMongoDatabases(item.connectionId);
      } else if (config?.db_type === "elasticsearch" || config?.db_type === "easysearch" || config?.db_type === "meilisearch" || config?.db_type === "solr") {
        await connectionStore.openElasticsearchConnectionTree(item.connectionId);
      } else if (config?.db_type === "qdrant" || config?.db_type === "milvus" || config?.db_type === "weaviate" || config?.db_type === "chromadb") {
        await connectionStore.loadVectorCollections(item.connectionId);
      } else if (config?.db_type === "mq") {
        await connectionStore.loadMqTenants(item.connectionId);
      } else {
        await connectionStore.loadDatabases(item.connectionId);
      }
    }

    if (item.catalog && connectionIsDorisFamilyCatalogCapable(connectionStore.getConfig(item.connectionId))) {
      const findCatalogDatabase = (nodes: TreeNode[]): TreeNode | undefined => {
        for (const node of nodes) {
          if (node.type === "database" && node.connectionId === item.connectionId && node.catalog === item.catalog && node.database === item.database) return node;
          const match = node.children && findCatalogDatabase(node.children);
          if (match) return match;
        }
      };
      const catalogDatabase = findCatalogDatabase(connectionStore.treeNodes);
      if (catalogDatabase && !catalogDatabase.isExpanded) await connectionStore.loadDorisCatalogTables(catalogDatabase);
      return;
    }

    // Expand database node
    // Tree node ID for database is `${connectionId}:${database_name}`
    const dbNodeId = `${item.connectionId}:${item.database}`;
    const dbNode = findTreeNodeById(connectionStore.treeNodes, dbNodeId);
    if (dbNode && !dbNode.isExpanded) {
      const config = connectionStore.getConfig(item.connectionId);
      if (config?.db_type === "sqlserver") {
        await connectionStore.loadSqlServerDatabaseObjects(item.connectionId, item.database);
      } else if (connectionUsesTreeSchemaMode(config)) {
        await connectionStore.loadSchemas(item.connectionId, item.database);
      } else {
        await connectionStore.loadTables(item.connectionId, item.database);
      }
    }
    return;
  } else if (item.type === "schema") {
    // External Doris/StarRocks catalogs have database → table trees, without schema nodes.
    const dbNode = findTreeNodeById(connectionStore.treeNodes, `${item.connectionId}:${item.database}`);
    if (dbNode && !dbNode.isExpanded) await connectionStore.loadSchemas(item.connectionId, item.database);
    const schemaNode = findTreeNodeById(connectionStore.treeNodes, `${item.connectionId}:${item.database}:${item.schema}`);
    if (schemaNode && !schemaNode.isExpanded) await connectionStore.loadTables(item.connectionId, item.database, item.schema);
    return;
  } else if (item.type === "table" || item.type === "view" || item.type === "materialized_view") {
    const tableTarget = {
      connectionId: item.connectionId,
      catalog: item.catalog,
      database: item.database,
      schema: item.schema,
      tableName: item.objectName || item.tableName,
      tableType: item.type === "view" ? "VIEW" : item.type === "materialized_view" ? "MATERIALIZED_VIEW" : "TABLE",
    };
    if (item.searchScope === "structure") {
      await openDatabaseSearchTarget({ ...tableTarget, searchScope: "structure" });
      return;
    }
    // Open the table/view in a data tab
    await openTableTarget(tableTarget);
  } else if (item.type === "column") {
    // Structure hits carry their owning table, so Enter can focus the exact field.
    await openDatabaseSearchTarget({
      connectionId: item.connectionId,
      catalog: item.catalog,
      database: item.database,
      schema: item.schema,
      tableName: item.tableName,
      tableType: item.tableType || "TABLE",
      columnName: item.columnName || item.label,
      searchScope: "structure",
    });
  } else if (item.type === "procedure" || item.type === "function" || item.type === "trigger" || item.type === "event" || item.type === "sequence" || item.type === "package" || item.type === "package-body" || item.type === "type" || item.type === "type-body") {
    // Open the object source in a source tab
    const objectTypeMap: Record<string, ObjectSourceKind> = {
      procedure: "PROCEDURE",
      function: "FUNCTION",
      trigger: "TRIGGER",
      event: "EVENT",
      sequence: "SEQUENCE",
      package: "PACKAGE",
      "package-body": "PACKAGE_BODY",
      type: "TYPE",
      "type-body": "TYPE_BODY",
    };

    const objectType = objectTypeMap[item.type];
    if (!objectType) return;

    const schema = item.schema || item.database;
    try {
      const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(item.connectionId));
      if (!databaseType) throw new Error("Connection type is unavailable.");
      const objectName = item.objectName || item.tableName;
      if (isOracleFamilyTypeSource(databaseType, objectType)) {
        queryStore.openObjectSourceTabPending({ connectionId: item.connectionId, database: item.database, schema, title: objectSourceTabTitle(objectName, objectType, item.signature), initialEditing: false, request: { name: objectName, objectType, signature: item.signature } });
        return;
      }
      const { editableSource, objectType: resolvedType } = await loadEditableObjectSourceForEditor(api.getObjectSource, buildEditableObjectSource, {
        connectionId: item.connectionId,
        database: item.database,
        schema,
        name: objectName,
        objectType,
        databaseType,
        sqlFormatter: settingsStore.editorSettings.sqlFormatter,
        signature: item.signature,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(item.connectionId),
      });
      if (resolvedType === "PROCEDURE" && item.signature) {
        queryStore.openObjectSourceTab({
          connectionId: item.connectionId,
          database: item.database,
          schema,
          title: objectSourceTabTitle(objectName, resolvedType, item.signature),
          sql: editableSource,
          objectSource: { schema, name: objectName, objectType: resolvedType, signature: item.signature },
        });
        return;
      }
      const tabId = queryStore.createTab(item.connectionId, item.database, `Source - ${objectName}`, "query", undefined, undefined, undefined, { sourceView: true });
      queryStore.updateSql(tabId, editableSource);
      if (item.type !== "sequence" && item.type !== "trigger" && item.type !== "event" && item.type !== "type" && item.type !== "type-body") {
        queryStore.setObjectSource(tabId, {
          schema,
          name: objectName,
          objectType: resolvedType,
          signature: item.signature,
        });
      }
      queryStore.markTabClean(queryStore.tabs.find((tab) => tab.id === tabId));
    } catch (error) {
      toast((error as any)?.message || String(error), 5000);
    }
  }
}

function dispatchBeforeTabSwitch(tabId: string) {
  if (tabId === queryStore.activeTabId) return;
  window.dispatchEvent(new CustomEvent("dbx:before-tab-switch", { detail: { tabId, fromTabId: queryStore.activeTabId } }));
}

function activateQueryTab(tabId: string): boolean {
  if (!queryStore.tabs.some((tab) => tab.id === tabId)) return false;
  dispatchBeforeTabSwitch(tabId);
  if (!queryStore.activateTab(tabId)) return false;
  activateQuerySurface();
  pluginCenterActive.value = false;
  isHistoryPanelMaximized.value = false;
  isAiPanelMaximized.value = false;
  return true;
}

function activateTabByIndex(index: number): boolean {
  const tab = queryStore.tabs[index];
  return tab ? activateQueryTab(tab.id) : false;
}

function activateAdjacentTab(direction: -1 | 1): boolean {
  const count = queryStore.tabs.length;
  if (count < 2) return false;
  const currentIndex = queryStore.tabs.findIndex((tab) => tab.id === queryStore.activeTabId);
  const nextIndex = currentIndex < 0 ? (direction > 0 ? 0 : count - 1) : (currentIndex + direction + count) % count;
  return activateTabByIndex(nextIndex);
}

function isGlobalNavigationEntryAvailable(candidate: GlobalNavigationEntry): boolean {
  if (candidate.surface === "query") {
    if (candidate.kind === "objectSource") return navigationSourceTarget(candidate) !== null;
    if (candidate.kind === "data" || candidate.kind === "structure") return navigationTableTarget(candidate) !== null;
    return Boolean(candidate.tabId && queryStore.tabs.some((tab) => tab.id === candidate.tabId));
  }
  if (candidate.surface === "settings") return settingsPageTabOpen.value;
  if (candidate.surface === "driverStore") return driverStoreTabOpen.value;
  if (candidate.surface === "pluginCenter") return pluginCenterTabOpen.value;
  return false;
}

function canRestoreGlobalNavigationEntry(entry: GlobalNavigationEntry): boolean {
  return canRestoreQueryNavigationEntry(entry, queryStore.tabs, activeTab.value, settingsStore.editorSettings.dataTabReuseMode);
}

// Decide synchronously while the keyboard event is still dispatching. Waiting
// for I/O before preventDefault cannot stop the event's native action.
function navigateGlobal(direction: -1 | 1): boolean {
  if (navigationStore.restoring) return false;
  const candidate = navigationStore.peek(direction, isGlobalNavigationEntryAvailable);
  if (!candidate || !canRestoreGlobalNavigationEntry(candidate)) return false;
  const previousHistory = navigationStore.snapshot();
  const entry = navigationStore.move(direction, isGlobalNavigationEntryAvailable);
  if (!entry) return false;
  const restoreSerial = navigationStore.beginRestore(entry, previousHistory);
  void completeGlobalNavigation(entry, previousHistory, restoreSerial);
  return true;
}

async function completeGlobalNavigation(entry: GlobalNavigationEntry, previousHistory: ReturnType<typeof navigationStore.snapshot>, restoreSerial: number): Promise<boolean> {
  const isCurrent = () => navigationStore.isCurrentRestore(restoreSerial);
  const accept = () => {
    const actual = currentGlobalNavigationEntry();
    return actual !== null && navigationStore.acceptRestore(restoreSerial, actual);
  };
  try {
    const restored = await restoreGlobalNavigationEntry(entry, {
      restoreQuery: (target) => restoreQueryNavigationEntry(target, isCurrent, accept),
      activateSettings: () => {
        activateSettingsPage();
        accept();
      },
      activateDriverStore: () => {
        openDriverStorePage();
        accept();
      },
      activatePluginCenter: () => {
        openPluginCenterPage();
        accept();
      },
    });
    if (!isCurrent()) return false;
    if (!restored) {
      navigationStore.restoreSnapshot(previousHistory);
      return false;
    }
    await nextTick();
    return isCurrent();
  } catch (error) {
    if (isCurrent()) navigationStore.restoreSnapshot(previousHistory);
    console.error("[DBX] Navigation restore failed", error);
    return false;
  } finally {
    navigationStore.endRestore(restoreSerial);
  }
}

async function restoreQueryNavigationEntry(entry: GlobalNavigationEntry, isCurrent: () => boolean = () => true, accept: () => boolean = () => true): Promise<boolean> {
  const activate = (id: string) => isCurrent() && activateQueryTab(id) && accept();
  if (!isCurrent()) return false;
  const existingTab = entry.tabId ? queryStore.tabs.find((tab) => tab.id === entry.tabId) : undefined;
  if (entry.kind === "objectSource" && entry.connectionId && entry.database && entry.objectName && entry.objectType) {
    if (existingTab && existingTab.sourceView) return activate(existingTab.id);
    const target = navigationSourceTarget(entry);
    if (!target) return false;
    return activate(queryStore.openObjectSourceTabPending(target));
  }
  if (entry.kind === "data" && entry.connectionId && entry.database && entry.tableName) {
    const matching = existingTab && matchesNavigationDataTab(existingTab, entry) ? existingTab : queryStore.tabs.find((tab) => matchesNavigationDataTab(tab, entry));
    if (matching) {
      matching.tableInfoTab = entry.tableInfoTab as TableInfoTab | undefined;
      return activate(matching.id);
    }
    if (!canRestoreGlobalNavigationEntry(entry)) return false;
    const target = navigationTableTarget(entry);
    if (!target) return false;
    // Selection completes navigation; database I/O may continue in that tab.
    // Never infer the target from activeTabId after an asynchronous operation.
    return new Promise<boolean>((resolve) => {
      void openObjectBrowserTableTarget(target, {
        isCurrent,
        onOpened: (tabId) => {
          if (!isCurrent()) {
            resolve(false);
            return;
          }
          const tab = queryStore.tabs.find((item) => item.id === tabId);
          // Opening canonicalizes legacy database-as-schema identities (MySQL).
          const schema = connectionObjectTreeNodeSchema(connectionStore.getConfig(target.connectionId), target.database, target.schema);
          if (!tab || !matchesNavigationDataTab(tab, { ...entry, schema })) {
            resolve(false);
            return;
          }
          tab.tableInfoTab = entry.tableInfoTab as TableInfoTab | undefined;
          resolve(activate(tabId));
        },
      }).then(
        () => resolve(false),
        (error) => {
          console.error("[DBX] Navigation target loading failed", error);
          resolve(false);
        },
      );
    });
  }
  if (entry.kind === "structure" && entry.connectionId && entry.database && entry.tableName) {
    return activate(queryStore.openTableStructure(entry.connectionId, entry.database, entry.schema, entry.tableName, entry.tableInfoTab as TableInfoTab | undefined, undefined, entry.catalog));
  }
  if (existingTab) {
    existingTab.tableInfoTab = entry.tableInfoTab as TableInfoTab | undefined;
    existingTab.sourceView = entry.sourceView;
    return activate(existingTab.id);
  }
  return false;
}

const tabSwitcherTabs = computed(() => tabSwitcherOrder(queryStore.tabs, queryStore.recentTabIds));
const tabSwitcherShortcut = computed(() => normalizeShortcutSettings(settingsStore.editorSettings.shortcuts).tabSwitcher);
const tabSwitcherShortcutHint = computed(() => formatShortcutDisplay(tabSwitcherShortcut.value));
const tabSwitcherReverseShortcutHint = computed(() => {
  const reverse = tabSwitcherReverseShortcut(tabSwitcherShortcut.value);
  return reverse ? formatShortcutDisplay(reverse) : "";
});

function handleTabSwitcherShortcut(direction: -1 | 1, e: KeyboardEvent): boolean {
  if (!queryStore.tabs.length) return false;
  if (!showTabSwitcher.value) {
    tabSwitcherKeyboard.rememberOpeningEvent(e);
    tabSwitcherIndex.value = initialTabSwitcherSelection(tabSwitcherTabs.value.length, direction);
    showTabSwitcher.value = true;
  } else {
    tabSwitcherIndex.value = moveTabSwitcherSelection(tabSwitcherIndex.value, direction, tabSwitcherTabs.value.length);
  }
  return true;
}

function closeTabSwitcher(commit: boolean) {
  tabSwitcherKeyboard.reset();
  if (!showTabSwitcher.value) return;
  showTabSwitcher.value = false;
  if (!commit) return;
  const tab = tabSwitcherTabs.value[tabSwitcherIndex.value];
  if (tab) activateQueryTab(tab.id);
}

const modifierDoubleTapSearch = createModifierDoubleTapShortcutController();
watch(
  () => [settingsStore.editorSettings.shortcuts.quickOpen, settingsStore.editorSettings.shortcuts.globalSearch],
  () => modifierDoubleTapSearch.reset(),
  { flush: "sync" },
);

function canCaptureModifierDoubleTapSearch(e: KeyboardEvent): boolean {
  const shortcuts = settingsStore.editorSettings.shortcuts;
  const enabled = isModifierDoubleTapShortcut(shortcuts.quickOpen) || isModifierDoubleTapShortcut(shortcuts.globalSearch);
  // Capture runs before the settings input can stop propagation, so it can only tell
  // by the focused element; see isShortcutEditingKeydown (#11787 added the recorder).
  if (e.defaultPrevented || showTabSwitcher.value || !enabled || isShortcutEditingKeydown(e)) {
    modifierDoubleTapSearch.reset();
    return false;
  }
  return true;
}

function handleKeyup(e: KeyboardEvent) {
  const shortcut = canCaptureModifierDoubleTapSearch(e) ? modifierDoubleTapSearch.handleKeyup(e) : null;
  const shortcuts = settingsStore.editorSettings.shortcuts;
  const quickOpenMatched = !!shortcut && matchesModifierDoubleTapShortcut(shortcut, shortcuts.quickOpen);
  if (shortcut && (quickOpenMatched || matchesModifierDoubleTapShortcut(shortcut, shortcuts.globalSearch))) {
    e.preventDefault();
    e.stopPropagation();
    quickOpenForceContent.value = !quickOpenMatched;
    showQuickOpen.value = true;
  }
  tabSwitcherKeyboard.handleKeyup(e);
}

function handleTabSwitcherKeydownCapture(e: KeyboardEvent) {
  tabSwitcherKeyboard.handleKeydownCapture(e);
}

function handleGlobalSearchKeydownCapture(e: KeyboardEvent) {
  if (canCaptureModifierDoubleTapSearch(e)) modifierDoubleTapSearch.handleKeydown(e);
  if (isShortcutEditingKeydown(e)) return;
  if (e.defaultPrevented || !isGlobalSearchShortcut(e, normalizeShortcutSettings(settingsStore.editorSettings.shortcuts))) return;
  e.preventDefault();
  e.stopPropagation();
  quickOpenForceContent.value = true;
  showQuickOpen.value = true;
}

function handleAuxiliarySearchKeydownCapture(e: KeyboardEvent) {
  if (e.defaultPrevented || !isFocusSearchShortcut(e, normalizeShortcutSettings(settingsStore.editorSettings.shortcuts))) return;
  const target = e.target instanceof Element ? e.target : document.activeElement instanceof Element ? document.activeElement : null;
  // 快捷键录入表面（每行录入框、SQL 录入框、#11787 的录入态）自己拥有键盘：焦点搜索键
  // 默认就是 Mod+F，若在这里把焦点抢到设置页顶部的全局搜索框，用户正在录入的 Ctrl+F
  // 会被中断（录入态随焦点丢失退出），等于「录入期间执行了真实快捷键命令」。
  if (isShortcutEditingTarget(target)) return;
  if (!focusSearchInAuxiliarySurface(target)) return;
  e.preventDefault();
  e.stopPropagation();
}

function handleTabSwitcherWindowBlur() {
  modifierDoubleTapSearch.reset();
  tabSwitcherKeyboard.handleWindowBlur();
}

function handleTabSwitcherVisibilityChange() {
  modifierDoubleTapSearch.reset();
  tabSwitcherKeyboard.handleVisibilityChange(document.visibilityState);
}

function handleTabSwitcherSelect(tabId: string) {
  tabSwitcherKeyboard.reset();
  showTabSwitcher.value = false;
  activateQueryTab(tabId);
}

function handleTabSwitcherOpenChange(open: boolean) {
  if (!open) closeTabSwitcher(false);
}

const tabSwitcherKeyboard = createTabSwitcherKeyboardController({
  isOpen: () => showTabSwitcher.value,
  shortcut: () => tabSwitcherShortcut.value,
  canOpen: (e) => !isQuitPrepared.value && !isShortcutEditingKeydown(e),
  open: (direction, e) => handleTabSwitcherShortcut(direction, e),
  move: (direction) => {
    tabSwitcherIndex.value = moveTabSwitcherSelection(tabSwitcherIndex.value, direction, tabSwitcherTabs.value.length);
  },
  commit: () => closeTabSwitcher(true),
  cancel: () => closeTabSwitcher(false),
});

function handleNativeSelectAll(e: KeyboardEvent) {
  if (isBrowserTaskManagerShortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (
    shouldBlockCaretBrowsing(e, {
      caretBrowsingEnabled: settingsStore.editorSettings.caretBrowsingEnabled,
      shortcuts: settingsStore.editorSettings.shortcuts,
    })
  ) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (shouldBlockAppNativeSelectAll(e)) e.preventDefault();
}

function focusSearchInput(selector: string): boolean {
  const input = Array.from(document.querySelectorAll<HTMLInputElement>(selector)).find((candidate) => candidate.getClientRects().length > 0);
  if (!input) return false;
  input.focus();
  input.select();
  return true;
}

function focusSearchInAuxiliarySurface(target: Element | null): boolean {
  if (showConnectionDialog.value) {
    // The dialog is modal: keep the shortcut inside it and never focus a
    // surface hidden behind the overlay, even when its search input is absent.
    focusSearchInput("[data-connection-db-search]");
    return true;
  }
  if (showSettingsPage.value) return focusSearchInput("[data-settings-global-search]");
  if (showDriverStore.value) {
    const selector = driverStoreActiveTab.value === "jdbc" ? "[data-driver-store-jdbc-search]" : "[data-driver-store-agent-search]";
    return focusSearchInput(selector);
  }
  if (showPluginCenter.value) return focusSearchInput("[data-plugin-marketplace-search]");

  if (showAiPanel.value && target?.closest("[data-ai-assistant-root], [data-ai-conversation-search]")) {
    if (aiAssistantRef.value) return aiAssistantRef.value.focusSearch();
    invokeWhenAiReady((handle) => handle.focusSearch());
    return true;
  }
  if (showHistory.value && target?.closest("[data-history-panel], [data-history-search]")) return focusSearchInput("[data-history-search]");
  if (showSqlLibraryPanel.value && target?.closest("[data-sql-library-panel], [data-sql-library-search]")) return focusSearchInput("[data-sql-library-search]");

  const targetIsDocument = !target || target === document.body || target === document.documentElement;
  if (!targetIsDocument) return false;
  if (lastFocusedSidebarSurface.value) return false;

  if (lastFocusedAuxiliarySurface.value === "ai" && showAiPanel.value) {
    if (aiAssistantRef.value) return aiAssistantRef.value.focusSearch();
    invokeWhenAiReady((handle) => handle.focusSearch());
    return true;
  }
  if (lastFocusedAuxiliarySurface.value === "history" && showHistory.value) return focusSearchInput("[data-history-search]");
  if (lastFocusedAuxiliarySurface.value === "sqlLibrary" && showSqlLibraryPanel.value) return focusSearchInput("[data-sql-library-search]");
  return false;
}

function rememberAuxiliarySearchSurface(surface: Exclude<AuxiliarySearchSurface, null>) {
  lastFocusedAuxiliarySurface.value = surface;
  lastFocusedSidebarSurface.value = false;
}

function rememberSidebarSearchSurface() {
  lastFocusedSidebarSurface.value = true;
}

function rememberEditorContentSurface() {
  lastFocusedSidebarSurface.value = false;
}

function setPluginWorkbenchTabRef(tabId: string, element: unknown) {
  if (element && typeof element === "object" && "refresh" in element && typeof element.refresh === "function") {
    pluginWorkbenchTabRefs.set(tabId, element as PluginWorkbenchTabHandle);
  } else {
    pluginWorkbenchTabRefs.delete(tabId);
  }
}

function refreshActivePluginWorkbench(): boolean {
  const tab = activeTab.value;
  if (tab?.mode !== "plugin-workbench") return false;
  const pluginWorkbench = pluginWorkbenchTabRefs.get(tab.id);
  if (!pluginWorkbench) return false;
  void pluginWorkbench.refresh();
  return true;
}

// Installs/rollbacks replace the plugin runtime in place; already-open
// workbench tabs keep rendering the previous UI bundle until they reload.
// refresh() re-fetches listPlugins, and PluginWorkbenchHost's version watch
// rebuilds the sandbox iframe from the new package.
function refreshPluginWorkbenches(pluginId: string): void {
  for (const tab of mountedPluginWorkbenchTabs.value) {
    if (tab.pluginWorkbench?.pluginId !== pluginId) continue;
    pluginWorkbenchTabRefs.get(tab.id)?.refresh();
  }
}

async function closeActiveSurface() {
  if (isQuitPrepared.value) return;
  // Cmd+W (and the native macOS "Close Tab" menu item) must not reach the surface behind
  // an open modal dialog. While a dialog owns the window the keystroke dismisses that
  // dialog instead, exactly like Esc, so the shortcut never goes dead on the user.
  if (dismissOpenModalSurface()) return;
  if (showSettingsPage.value) {
    closeSettingsPage();
  } else if (showPluginCenter.value) {
    closePluginCenterPage();
  } else if (showDriverStore.value) {
    closeDriverStorePage();
  } else if (queryStore.activeTabId) {
    if (await queryStore.clearQueryResults(queryStore.activeTabId)) return;
    queryStore.closeTab(queryStore.activeTabId);
  } else if (isDesktop && queryStore.tabs.length === 0) {
    if (isDetachedWindowContext) await requestDetachedReturn("close");
    else await api.requestAppClose();
  }
}
// App-scoped `:dbx` actions. Editor-scoped ones are handled (and stopped) in
// QueryEditor before the event bubbles up to window.
function handleVimDbxAppAction(event: Event) {
  const { action } = (event as DbxVimActionEvent).detail;
  switch (action) {
    case "newQuery":
      void newQuery();
      break;
    case "closeTab":
      void closeActiveSurface();
      break;
    case "closeOtherTabs":
      appTabBarRef.value?.closeOtherActiveTabs();
      break;
    case "closeAllTabs":
      appTabBarRef.value?.closeAllTabs();
      break;
    case "reopenClosedTab":
      queryStore.reopenClosedTab();
      break;
    case "openSettings":
      openSettings();
      break;
    default:
      return;
  }
  event.preventDefault();
}

async function handleKeydown(e: KeyboardEvent) {
  if (isQuitPrepared.value) {
    e.preventDefault();
    return;
  }
  if (e.defaultPrevented) return;

  // Every isXxxShortcut below normalizes what it is given; handing it an already
  // normalized plain object keeps that to a cheap cache hit per key press.
  const shortcuts = normalizeShortcutSettings(settingsStore.editorSettings.shortcuts);
  if (showTabSwitcher.value) return;
  if (isFocusWhereShortcut(e, shortcuts) && !showSettingsPage.value && !showPluginCenter.value && !showDriverStore.value) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target?.closest('[role="dialog"], [role="alertdialog"]') && contentAreaRef.value?.focusWhere()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
  }
  if (isEditTableStructureShortcut(e, shortcuts) && !showSettingsPage.value && !showPluginCenter.value && !showDriverStore.value) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target?.closest('[role="dialog"], [role="alertdialog"]') && !eventTargetAllowsNativeClipboard(e) && contentAreaRef.value?.openTableStructureEditor?.()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
  }
  // Grid-scoped shortcuts normally win inside DataGrid. Keep that precedence
  // for a data tab even when focus is in a sibling input, where the grid's
  // local listener intentionally leaves native editing untouched.
  if (isGoToColumnShortcut(e, shortcuts) && contentAreaRef.value?.openGoToColumn()) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (isOpenConnectionPickerShortcut(e, shortcuts) || isOpenDatabasePickerShortcut(e, shortcuts) || isOpenSchemaPickerShortcut(e, shortcuts)) {
    const target = e.target instanceof Element ? e.target : null;
    const opened =
      !target?.closest('[role="dialog"], [role="alertdialog"]') &&
      ((isOpenConnectionPickerShortcut(e, shortcuts) && contentAreaRef.value?.openConnectionPicker?.()) || (isOpenDatabasePickerShortcut(e, shortcuts) && contentAreaRef.value?.openDatabasePicker?.()) || (isOpenSchemaPickerShortcut(e, shortcuts) && contentAreaRef.value?.openSchemaPicker?.()));
    if (opened) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }

  const tabSwitcherDirection = tabSwitcherDirectionFromShortcut(e, shortcuts);
  if (tabSwitcherDirection) {
    e.preventDefault();
    e.stopPropagation();
    handleTabSwitcherShortcut(tabSwitcherDirection, e);
    return;
  }

  const switchTabIndex = switchToTabIndexFromShortcut(e, shortcuts);

  if (isOpenSettingsShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    openSettings();
    return;
  }
  if (isOpenPluginCenterShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    openPluginCenterPage();
    return;
  }
  if (workspaceRendered() && activeTab.value?.mode === "pl-debug") {
    const debug = usePlDebugStore();
    if (
      dispatchPlDebugStepShortcut(e, {
        isDebugTab: true,
        canStep: debug.hasSession && !debug.busy && !debug.recoveryRequired && debug.publicSnapshot?.state === "paused",
        shortcuts,
        run: (command) => {
          void (command === "stepInto" ? debug.stepIn() : command === "stepOut" ? debug.stepOut() : debug.stepOver()).catch(() => undefined);
        },
      })
    )
      return;
  }
  if (isQuickOpenShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    quickOpenForceContent.value = false;
    showQuickOpen.value = true;
    return;
  }
  if (isGlobalSearchShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    quickOpenForceContent.value = true;
    showQuickOpen.value = true;
    return;
  }
  if (isToggleAiPanelShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    toggleRightSidebarPanel("ai");
    return;
  }
  if (isFocusSearchShortcut(e, shortcuts)) {
    // Keep the focused navigation surface ahead of the active content tab.
    // Otherwise Ctrl+F from empty space in the sidebar incorrectly opens the
    // search belonging to the active table/query tab.
    const target = e.target instanceof Element ? e.target : null;
    const sidebarFocused = isSidebarFocusedTarget(target, lastFocusedSidebarSurface.value);
    const focused = sidebarFocused ? appSidebarRef.value?.focusSearch(target) : focusSearchInAuxiliarySurface(target) || contentAreaRef.value?.focusSearch(target) || appSidebarRef.value?.focusSearch(target);
    if (focused) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  if (isRefreshDataShortcut(e, shortcuts)) {
    const target = e.target instanceof Element ? e.target : null;
    const sidebarFocused = isSidebarFocusedTarget(target, lastFocusedSidebarSurface.value);
    if (sidebarFocused && appSidebarRef.value?.refreshSidebar?.()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    contentAreaRef.value?.refreshData();
    return;
  }
  if (!showSettingsPage.value && !showPluginCenter.value && !showDriverStore.value) {
    const target = e.target instanceof Element ? e.target : null;
    const canUseShortcut = !target?.closest('[role="dialog"], [role="alertdialog"], input, textarea, [contenteditable="true"]:not(.cm-content)');
    if (!e.repeat && canUseShortcut && isCommitTransactionShortcut(e, shortcuts) && contentAreaRef.value?.commitTransaction()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const copyResultColumn = copyResultColumnIndexFromShortcut(e, shortcuts);
    if (copyResultColumn !== null && !target?.closest('[role="dialog"], [role="alertdialog"], input, textarea') && contentAreaRef.value?.copyResultColumn(copyResultColumn)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
  }
  if (isToggleResultsPaneShortcut(e, shortcuts) && contentAreaRef.value?.toggleResultsPane()) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (isFocusResultGridShortcut(e, shortcuts) || isFocusSqlEditorShortcut(e, shortcuts)) {
    const target = e.target instanceof Element ? e.target : null;
    if (!showSettingsPage.value && !showPluginCenter.value && !showDriverStore.value && !target?.closest('[role="dialog"], [role="alertdialog"]')) {
      const focused = isFocusResultGridShortcut(e, shortcuts) ? contentAreaRef.value?.focusResultGrid() : contentAreaRef.value?.focusSqlEditor();
      if (focused) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
    return;
  }
  if (isNewQueryShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    const target = e.target instanceof Element ? e.target : null;
    const sidebarFocused = isSidebarFocusedTarget(target, lastFocusedSidebarSurface.value);
    void newQuery({ preferredSource: sidebarFocused ? "sidebar" : undefined });
    return;
  }
  if (isToggleSidebarShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    setSidebarOpen(!sidebarOpen.value);
    return;
  }
  if (isToggleZenModeShortcut(e, shortcuts) && supportsZenMode(activeTab.value?.mode)) {
    e.preventDefault();
    e.stopPropagation();
    toggleZenMode();
    return;
  }
  if (switchTabIndex != null) {
    const tabIds = contentAreaRef.value?.tabIdsInDisplayOrder() ?? queryStore.groups.flatMap((group) => group.tabIds);
    const tabId = tabIds[switchTabIndex];
    if (tabId && activateQueryTab(tabId)) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  if (handleTabHistoryNavigationShortcut(e, shortcuts, navigateGlobal)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (isSwitchToPreviousTabShortcut(e, shortcuts)) {
    if (activateAdjacentTab(-1)) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  if (isSwitchToNextTabShortcut(e, shortcuts)) {
    if (activateAdjacentTab(1)) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  if (isCloseOtherTabsShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    appTabBarRef.value?.closeOtherActiveTabs();
    return;
  }
  if (isCloseAllTabsShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    appTabBarRef.value?.closeAllTabs();
    return;
  }
  if (isSaveAllTabsShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    void handleSaveAllTabs();
    return;
  }
  if (isDisconnectAllActiveConnectionsShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    void appSidebarRef.value?.disconnectAllActiveConnections();
    return;
  }
  if (isCloseWindowShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    if (isDetachedWindowContext) {
      void requestDetachedReturn("close");
      return;
    }
    if (isDesktop) {
      void api.requestAppClose();
    }
    return;
  }
  if (isCloseTabShortcut(e, shortcuts)) {
    e.preventDefault();
    await closeActiveSurface();
    return;
  }
  const openRecentTabs = isOpenRecentTabsShortcut(e, shortcuts);
  if ((openRecentTabs || isOpenRecentTablesShortcut(e, shortcuts)) && authenticated.value && !e.isComposing && !e.repeat && (workspaceRendered() || isZenMode.value)) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target?.closest('[role="dialog"], [role="alertdialog"]')) {
      e.preventDefault();
      e.stopPropagation();
      openRecentNavigation(openRecentTabs ? "tabs" : "tables");
      return;
    }
  }
  if (isReopenClosedTabShortcut(e, shortcuts)) {
    e.preventDefault();
    e.stopPropagation();
    queryStore.reopenClosedTab();
    return;
  }
  if (isSaveShortcut(e, shortcuts) && e.target instanceof Element && isObjectSourceSaveShortcutTarget(e.target)) {
    return;
  }
  if (isSaveShortcut(e, shortcuts)) {
    // The settings page, plugin center and driver store keep the previously active
    // query tab activated, so the active tab alone cannot decide who Ctrl+S belongs
    // to. Without the surface check the shortcut popped the save-SQL dialog on top of
    // the settings page and silently dropped the edited draft (#13020).
    const saveShortcutTarget = saveShortcutSurface({
      settingsPageOpen: showSettingsPage.value,
      pluginCenterOpen: showPluginCenter.value,
      driverStoreOpen: showDriverStore.value,
      activeTabMode: activeTab.value?.mode ?? null,
      saveSqlDialogOpen: showSaveSqlDialog.value,
    });
    if (saveShortcutTarget === "settings") {
      e.preventDefault();
      e.stopPropagation();
      void settingsPageRef.value?.applySettingsFromShortcut();
      return;
    }
    if (saveShortcutTarget === "query") {
      e.preventDefault();
      e.stopPropagation();
      void openSaveSqlDialog();
      return;
    }
  }
  // CodeMirror ignores keydown events after an IME composition changes the
  // document, so this app-level fallback must share the editor shortcut guard.
  const defaultQueryShortcutTarget = isDefaultQueryShortcutTarget(e.target, lastFocusedSidebarSurface.value);
  if (isExecuteSqlShortcut(e, shortcuts) && defaultQueryShortcutTarget) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) void newQuery({ preferredSource: "sidebar", openDefault: true });
    return;
  }
  if (activeTab.value?.mode === "query" && isExecuteSqlInNewResultTabShortcut(e, shortcuts) && e.target instanceof Element && e.target.closest("[data-query-editor-root]")) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat && !contentAreaRef.value?.shouldBlockQueryEditorExecutionShortcut?.(e)) requestActiveEditorExecuteInNewResultTab();
    return;
  }
  if (activeTab.value?.mode === "query" && isExecuteAllSqlShortcut(e, shortcuts) && e.target instanceof Element && e.target.closest("[data-query-editor-root]")) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat && !activeTab.value.isExecuting && !contentAreaRef.value?.shouldBlockQueryEditorExecutionShortcut?.(e)) requestActiveEditorExecuteAll();
    return;
  }
  if (activeTab.value?.mode === "query" && isExecuteSqlShortcut(e, shortcuts) && e.target instanceof Element && e.target.closest("[data-query-editor-root]")) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat && !activeTab.value.isExecuting && !contentAreaRef.value?.shouldBlockQueryEditorExecutionShortcut?.(e)) requestActiveEditorExecute();
    return;
  }
  if (activeTab.value?.mode === "query" && isSendSelectionToAiShortcut(e, shortcuts) && e.target instanceof Element && e.target.closest("[data-query-editor-root]")) {
    e.preventDefault();
    e.stopPropagation();
    if (selectedSql.value.trim()) sendSelectionToAi(activeTab.value.id, selectedSql.value);
    return;
  }
  if (isModRShortcut(e) && refreshActivePluginWorkbench()) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (isModRShortcut(e) && e.target instanceof Element && contentAreaRef.value?.handleModRTarget(e.target)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (isDesktop && isGlobalUiZoomTarget(e.target)) {
    if (isZoomInShortcut(e, shortcuts)) {
      e.preventDefault();
      e.stopPropagation();
      zoomInUi();
      return;
    }
    if (isZoomOutShortcut(e, shortcuts)) {
      e.preventDefault();
      e.stopPropagation();
      zoomOutUi();
      return;
    }
    if (isResetZoomShortcut(e, shortcuts)) {
      e.preventDefault();
      e.stopPropagation();
      resetUiZoom();
      return;
    }
  }
  if (isBrowserTaskManagerShortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (!settingsStore.editorSettings.caretBrowsingEnabled && isCaretBrowsingShortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (isDesktop && isBrowserReloadShortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  handleTextInputCaseShortcut(e, shortcuts);
}

function onLoginSuccess() {
  authenticated.value = true;
  setupRequired.value = false;
  needsAuth.value = true;
  window.history.replaceState(null, "", webPath("/"));
  void initApp();
}

async function handleWebLogout() {
  if (!window.confirm(t("auth.logoutConfirm"))) return;
  try {
    await logoutWeb();
  } catch (error) {
    console.error("Failed to log out:", error);
  } finally {
    authenticated.value = false;
    needsAuth.value = true;
    const target = webPath("/login");
    if (window.location.pathname === target) {
      window.location.reload();
    } else {
      window.location.href = target;
    }
  }
}

async function startConfiguredSshForwards() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  if (getCurrentWindow().label !== "main") return;
  for (const connectionId of await loadStartupSshForwardIds()) {
    const connection = connectionStore.getConfig(connectionId);
    if (!connection || startupSshForwardPort(connection) === undefined) continue;
    try {
      const port = await api.connectionFinalProxyPort(connection);
      console.info("[DBX][ssh:startup-forward:ready]", { connectionId: connection.id, port });
    } catch (error) {
      const message = translateBackendError(t, error);
      console.warn("[DBX][ssh:startup-forward:failed]", { connectionId: connection.id, message });
      toast(t("settings.sshStartupForwardingFailed", { name: connection.name, error: message }), 5000);
    }
  }
}

async function initApp() {
  const t0 = performance.now();
  console.log("[STARTUP] initApp begin");
  const detachedTransfer = await consumeDetachedTabTransfer();
  const savedSqlInitialization = Promise.all([initSavedSqlEditorPositions(), savedSqlStore.initFromStorage()])
    .then(() => {
      console.log(`[STARTUP]   savedSqlStore.initFromStorage: ${(performance.now() - t0).toFixed(0)}ms`);
      return true;
    })
    .catch((e: any) => {
      toast(t("connection.loadFailed", { message: e?.message || String(e) }), 5000);
      return false;
    });

  const restoreOpenTabs = async () => {
    await settingsStore.initEditorSettings();
    markStartupPhase("settings-ready");
    console.log(`[STARTUP]   settingsStore.initEditorSettings: ${(performance.now() - t0).toFixed(0)}ms`);
    // 连接列表加载是启动链路的单点:这里的一次瞬态失败(web/docker 下偶发,
    // 如认证握手期间的一次请求失败)会被外层 catch 收成一个一闪而过的 toast,
    // 应用随后以空连接列表运行,除整页 reload 外没有任何恢复入口。有界重试
    // 吸收瞬态失败;重试耗尽才交给外层 toast(认证类失败重试也无济于事,
    // 行为不劣于现状)。
    const connectionLoadAttempts = 3;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await connectionStore.initFromDisk();
        break;
      } catch (error) {
        if (attempt >= connectionLoadAttempts) throw error;
        console.warn(`[STARTUP] connectionStore.initFromDisk failed (attempt ${attempt}/${connectionLoadAttempts}), retrying`, error);
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      }
    }
    markStartupPhase("connections-ready");
    console.log(`[STARTUP]   connectionStore.initFromDisk: ${(performance.now() - t0).toFixed(0)}ms`);
    if (isDesktop) {
      void startConfiguredSshForwards().catch((error) => console.warn("[DBX][ssh:startup-forward:load-failed]", error));
    }
    await queryStore.initOpenTabs({ validConnectionIds: connectionStore.connections.map((connection) => connection.id), skipRestore: !!detachedTransfer });
    if (detachedTransfer && queryStore.importTransferredTabs(tabWindowTransferEntries(detachedTransfer), detachedTransfer.activeTabId)) {
      await queryStore.flushPendingPersist();
      await markTabWindowTransferAccepted(detachedTransfer.transferId);
    }
    if (isDesktop) {
      await queryStore.flushPendingPersist();
      await restoreWorkspaceWindows();
    }
    void restoreExportTasksFromStorage();
    markStartupPhase("tabs-restored");
    if (typeof requestAnimationFrame === "function" && typeof document !== "undefined" && !document.hidden) {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!document.hidden) markStartupPhase("tabs-next-frame");
        }),
      );
    }
    console.log(`[STARTUP]   queryStore.initOpenTabs: ${(performance.now() - t0).toFixed(0)}ms`);
  };

  try {
    if (desktopOpenTabsRestorationBarrier) {
      await initializeDesktopOpenTabs({
        barrier: desktopOpenTabsRestorationBarrier,
        initializeOptionalState: () => settingsStore.initAiConfigs(),
        restoreOpenTabs,
        onOptionalStateError: (error) => console.error("[STARTUP] settingsStore.initAiConfigs failed", error),
      });
    } else {
      await initializeOpenTabs({
        initializeOptionalState: () => settingsStore.initAiConfigs(),
        restoreOpenTabs,
        onOptionalStateError: (error) => console.error("[STARTUP] settingsStore.initAiConfigs failed", error),
      });
    }
    void savedSqlInitialization
      .then((initialized) => {
        if (initialized) return queryStore.hydrateSavedSqlTabs();
      })
      .catch((e: any) => {
        toast(t("connection.loadFailed", { message: e?.message || String(e) }), 5000);
      });
    await runPendingComponentUpdatesBeforePluginReconnect({
      hasPendingComponentUpdates: () => !isDetachedWindowContext && hasPendingComponentUpdatesAfterAppRestart(),
      prepareStartup: async () => {
        await settingsStore.initDesktopSettings().catch(() => {});
        if (isDesktop) {
          updateWindowReady = true;
          await initializeUpdatePreparation();
          await initializeUpdater();
        }
      },
      consumePendingComponentUpdates: consumePendingComponentUpdatesAfterRestart,
      // Restored plugin tabs need the sidecar connection registry repopulated
      // (see reconnectRestoredPluginTabs). It is fire-and-forget so a slow
      // sidecar or interactive prompt never blocks startup.
      reconnectRestoredPluginTabs: async () => queryStore.reconnectRestoredPluginTabs(),
    });

    void promptTemplateStore.init();

    restoreActiveConnectionContext();
  } catch (e: any) {
    toast(t("connection.loadFailed", { message: e?.message || String(e) }), 5000);
  }
}

function restoreActiveConnectionContext() {
  const activeConnectionId = activeTab.value?.connectionId || connectionStore.activeConnectionId;
  if (activeConnectionId && connectionStore.getConfig(activeConnectionId)) {
    connectionStore.activeConnectionId = activeConnectionId;
  }
}

function handleContextMenu(e: MouseEvent) {
  const target = e.target as HTMLElement;

  if (allowsNativeContextMenu(target)) {
    if (import.meta.env.DEV) {
      console.debug("[contextmenu] Allowing native menu for:", target);
    }
    return;
  }

  // Suppress the WebView's native menu everywhere else: its Reload entry
  // reloads the whole client and drops workspace state (#15930).
  if (import.meta.env.DEV) {
    console.debug("[contextmenu] Preventing default for:", target);
  }
  e.preventDefault();
}

function openDriverStoreFromEvent(event: Event) {
  openDriverStorePage(((event as CustomEvent).detail as DriverStoreFocus | undefined) ?? null);
}

function runUpdateNotificationChecks() {
  void refreshAgentDriverUpdateCount();
  void refreshMcpUpdateStatus();
  void componentUpdates.refresh();
}

// Backend-confirmed connection liveness losses (#4339). Registered through the forwarded
// `api` layer rather than the Tauri-only `listen` helpers so both runtimes subscribe, and
// keyed off `appReady` so the web runtime never opens the SSE stream before it is
// authenticated (the whole /api surface sits behind the auth middleware).
let connectionLivenessUnlisten: (() => void) | null = null;
let connectionLivenessSubscribing = false;

async function syncConnectionLivenessSubscription(active: boolean): Promise<void> {
  if (!active) {
    connectionLivenessUnlisten?.();
    connectionLivenessUnlisten = null;
    return;
  }
  if (connectionLivenessUnlisten || connectionLivenessSubscribing) return;
  connectionLivenessSubscribing = true;
  try {
    const unlisten = await api.subscribeConnectionLiveness((message) => {
      void connectionStore.handleConnectionLivenessMessage(message);
    });
    if (!appReady.value) {
      // Auth flipped off while the subscription was being established.
      unlisten();
      return;
    }
    connectionLivenessUnlisten = unlisten;
  } catch (error) {
    console.error("[DBX] subscribeConnectionLiveness error:", error);
  } finally {
    connectionLivenessSubscribing = false;
  }
}

// Backend idle-closed notifications (#12112). Registered through the same `api` layer and the
// same appReady gate as the liveness channel above, so neither transport opens a stream before
// auth is settled.
let connectionIdleClosedUnlisten: (() => void) | null = null;
let connectionIdleClosedSubscribing = false;

async function syncConnectionIdleClosedSubscription(active: boolean): Promise<void> {
  if (!active) {
    connectionIdleClosedUnlisten?.();
    connectionIdleClosedUnlisten = null;
    return;
  }
  if (connectionIdleClosedUnlisten || connectionIdleClosedSubscribing) return;
  connectionIdleClosedSubscribing = true;
  try {
    const unlisten = await api.subscribeConnectionIdleClosed((payload) => {
      void connectionStore.handleConnectionIdleClosed(payload);
    });
    if (!appReady.value) {
      // Auth flipped off while the subscription was being established.
      unlisten();
      return;
    }
    connectionIdleClosedUnlisten = unlisten;
  } catch (error) {
    console.error("[DBX] subscribeConnectionIdleClosed error:", error);
  } finally {
    connectionIdleClosedSubscribing = false;
  }
}

watch(
  appReady,
  (ready) => {
    void syncConnectionLivenessSubscription(ready);
    void syncConnectionIdleClosedSubscription(ready);
  },
  { immediate: true },
);

let unregisterCopyActiveResultShortcut: (() => void) | undefined;

onMounted(async () => {
  clearStartupPreloadRetry();
  markStartupPhase("app-mounted");
  narrowWebViewport?.addEventListener("change", updateNarrowWebLayout);
  observeWorkspaceLayout();
  window.addEventListener("keydown", handleNativeSelectAll, true);
  console.log("[STARTUP] onMounted begin");
  const mountStart = performance.now();
  if (isDetachedWindowContext) {
    await initializeUpdatePreparation();
    await setupDetachedWindowEvents();
    await initDetachedWindow()
      .then(() => {
        updateWindowReady = true;
        aiPanelReady.value = true;
        window.addEventListener("focus", refreshDetachedAiConfigs);
      })
      .catch((error) => {
        console.error("[STARTUP] detached window initialization failed", error);
        toast(error?.message || String(error), 5000);
        void finishDetachedWindowClose();
      });
    setupCloseActionPromptListener();
    return;
  }
  requestAnimationFrame(() => {
    aiPanelReady.value = true;
  });
  applyTheme();
  void applyUiScale(settingsStore.editorSettings.uiScale);
  window.addEventListener("pointerdown", modifierDoubleTapSearch.cancel, true);
  window.addEventListener("focusin", modifierDoubleTapSearch.cancel, true);
  window.addEventListener("compositionstart", modifierDoubleTapSearch.cancel, true);
  window.addEventListener("keydown", handleGlobalSearchKeydownCapture, true);
  window.addEventListener("keydown", handleTabSwitcherKeydownCapture, true);
  window.addEventListener("keydown", handleAuxiliarySearchKeydownCapture, true);
  unregisterCopyActiveResultShortcut = registerCopyActiveResultShortcut(() => ({
    enabled: !showTabSwitcher.value && activeTab.value?.mode === "query" && !showSettingsPage.value && !showPluginCenter.value && !showDriverStore.value && !showConnectionDialog.value && (workspaceRendered() || isZenMode.value),
    shortcuts: normalizeShortcutSettings(settingsStore.editorSettings.shortcuts),
    copyActiveResult: () => contentAreaRef.value?.copyActiveResult() ?? false,
  }));
  window.addEventListener("keydown", handleKeydown);
  window.addEventListener(DETACH_TAB_REQUEST_EVENT, handleDetachTabRequest as EventListener);
  window.addEventListener(DBX_VIM_ACTION_EVENT, handleVimDbxAppAction);
  window.addEventListener("keyup", handleKeyup, true);
  window.addEventListener("blur", handleTabSwitcherWindowBlur);
  document.addEventListener("visibilitychange", handleTabSwitcherVisibilityChange);
  window.addEventListener("dbx-open-driver-store", openDriverStoreFromEvent);
  window.addEventListener(COMPONENT_UPDATES_CHANGED_EVENT, handleComponentUpdatesChanged);
  window.addEventListener("dbx:activate-query-surface", activateQuerySurface);
  window.addEventListener(MCP_CALL_HISTORY_OPEN_EVENT, openMcpCallHistory);
  window.addEventListener(OBJECT_BROWSER_SEARCH_FOCUS_EVENT, focusRequestedObjectBrowserSearch);
  window.addEventListener("dbx-mcp-status-changed", handleMcpStatusChanged);
  window.addEventListener("dbx:ai-run-notify", handleAiRunNotify);
  if (isDesktop) {
    document.addEventListener("contextmenu", handleContextMenu);
  }
  // macOS: Ctrl+click fires both click and contextmenu.
  // Intercept click in capture phase to prevent unwanted navigation.
  // Windows/Linux use Ctrl+click for multi-select; do not block there.
  document.addEventListener(
    "click",
    (e) => {
      if (e.ctrlKey && isMacOS()) e.stopPropagation();
    },
    true,
  );
  if (!isDesktop) {
    // Web 版没有原生关闭事件拦截，用浏览器 beforeunload 原生确认兜底（#13281）。
    window.addEventListener("beforeunload", handleWebBeforeUnload);
    if (!startupProps.startupAuthentication) {
      try {
        const data = await checkStartupAuthentication();
        needsAuth.value = data.required;
        authenticated.value = data.authenticated;
        setupRequired.value = data.setup_required;
        loginBranding.value = data.login_branding;
      } catch {
        /* server unreachable */
      }
    }
    if (needsAuth.value && !authenticated.value) {
      history.replaceState(null, "", webPath("/login"));
    }
    if (!setupRequired.value && (!needsAuth.value || authenticated.value)) void initApp();
    api
      .getAppVersion()
      .then((v) => {
        appVersion.value = v;
      })
      .catch(() => {});
    return;
  }
  // Subscribe before the initial library read so a detached-window save cannot
  // fall between the startup snapshot and listener registration.
  await setupDetachedWindowEvents().catch((error) => console.warn("[DBX][detached-tab:subscribe:error]", error));
  desktopOpenTabsRestorationBarrier = createOpenTabsRestorationBarrier();
  void initApp();
  setupFileDrop().catch(() => {});
  setTimeout(() => {
    runUpdateNotificationChecks();
    if (!updateCheckTimer) {
      updateCheckTimer = setInterval(runUpdateNotificationChecks, UPDATE_CHECK_INTERVAL_MS);
    }
  }, 10_000);
  api
    .getAppVersion()
    .then((v) => {
      appVersion.value = v;
    })
    .catch(() => {});
  void setupTauriListeners().then(() => {
    void openPendingSqlFiles();
    void openPendingDbFiles();
    void openPendingConnectionLinks();
    void openPendingAiConfigLinks();
    void openPendingPluginInstallLinks();
  });
  setupCloseActionPromptListener();
  void setupFloatingWindowEvents();
  console.log(`[STARTUP] onMounted sync done: ${(performance.now() - mountStart).toFixed(0)}ms`);
});

onUnmounted(() => {
  narrowWebViewport?.removeEventListener("change", updateNarrowWebLayout);
  workspaceLayoutResizeObserver?.disconnect();
  workspaceLayoutResizeObserver = undefined;
  workspaceLayoutChildObserver?.disconnect();
  workspaceLayoutChildObserver = undefined;
  disposeUpdater();
  updatePreparation?.dispose();
  connectionLivenessUnlisten?.();
  connectionLivenessUnlisten = null;
  detachedEventUnlisteners.forEach((unlisten) => unlisten());
  detachedEventUnlisteners = [];
  floatingEventUnlisteners.forEach((unlisten) => unlisten());
  floatingEventUnlisteners = [];
  cleanupTauriListeners();
  cleanupCloseActionPromptListener();
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
  }
  window.removeEventListener("keydown", handleNativeSelectAll, true);
  modifierDoubleTapSearch.reset();
  window.removeEventListener("pointerdown", modifierDoubleTapSearch.cancel, true);
  window.removeEventListener("focusin", modifierDoubleTapSearch.cancel, true);
  window.removeEventListener("compositionstart", modifierDoubleTapSearch.cancel, true);
  window.removeEventListener("keydown", handleGlobalSearchKeydownCapture, true);
  window.removeEventListener("keydown", handleTabSwitcherKeydownCapture, true);
  window.removeEventListener("keydown", handleAuxiliarySearchKeydownCapture, true);
  unregisterCopyActiveResultShortcut?.();
  window.removeEventListener("keydown", handleKeydown);
  window.removeEventListener(DBX_VIM_ACTION_EVENT, handleVimDbxAppAction);
  window.removeEventListener("keyup", handleKeyup, true);
  window.removeEventListener("blur", handleTabSwitcherWindowBlur);
  document.removeEventListener("visibilitychange", handleTabSwitcherVisibilityChange);
  tabSwitcherKeyboard.reset();
  window.removeEventListener("dbx-open-driver-store", openDriverStoreFromEvent);
  window.removeEventListener(COMPONENT_UPDATES_CHANGED_EVENT, handleComponentUpdatesChanged);
  window.removeEventListener("dbx:activate-query-surface", activateQuerySurface);
  window.removeEventListener(MCP_CALL_HISTORY_OPEN_EVENT, openMcpCallHistory);
  window.removeEventListener(OBJECT_BROWSER_SEARCH_FOCUS_EVENT, focusRequestedObjectBrowserSearch);
  window.removeEventListener("dbx-mcp-status-changed", handleMcpStatusChanged);
  window.removeEventListener("dbx:ai-run-notify", handleAiRunNotify);
  window.removeEventListener("focus", refreshDetachedAiConfigs);
  window.removeEventListener("beforeunload", handleWebBeforeUnload);
  document.removeEventListener("contextmenu", handleContextMenu);
  window.clearTimeout(sqlLibraryFlyAnimationTimer);
});
</script>

<template>
  <LoginPage v-if="setupRequired || (needsAuth && !authenticated)" :setup-mode="setupRequired" :branding="loginBranding" @authenticated="onLoginSuccess" />
  <div v-show="!setupRequired && (!needsAuth || authenticated)" class="dbx-app-root absolute isolate inset-0 h-screen w-screen overflow-hidden">
    <div v-if="appBackgroundActive && appBackgroundObjectUrl" data-app-background class="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
      <div class="h-full w-full" :style="appBackgroundImageStyle"></div>
    </div>
    <TooltipProvider :delay-duration="300">
      <SidebarDangerDialogHost />
      <LinuxResizeHandles v-if="drawLinuxFloatingFrame" />
      <!-- 外壳维持 760x600 的 *视觉* 像素最小可用尺寸（参见 fix(desktop): prevent scaled window clipping）。
           webview 缩放是重排式的，最小尺寸必须除以实际倍率换算成 CSS 像素
           （见 appShellMinSizeStyleForScale）——固定 CSS 下限在约 165% 以上缩放
           时会超出视口，把应用底部（如设置页脚按钮）挤出窗口导致无法点击。 -->
      <div
        data-app-shell
        :inert="isQuitPrepared"
        class="w-screen max-w-full flex flex-col bg-background text-foreground overflow-hidden"
        :class="[isDesktop ? 'h-screen' : 'h-dvh', { 'dbx-desktop-window-frame': drawDesktopWindowFrame, 'pointer-events-none': isQuitPrepared }]"
        :style="[appUiFontFamilyStyle, appShellMinSizeStyle]"
      >
        <NavicatHeaderShell
          v-if="!isDetachedWindowContext && isNavicatShell"
          :is-dark="isDark"
          :theme-mode="themeMode"
          :workspace-window-label="tabWindowTransfer.currentWindowLabel.value"
          :workspace-window-targets="tabWindowTransfer.otherTabWindows.value"
          :workspace-window-names="tabWindowTransfer.workspaceWindowNames.value"
          :show-sidebar-expand="!sidebarOpen && !isZenMode"
          :show-ai-panel="showAiPanel"
          :active-ai-run-count="activeAiRunCount"
          :awaiting-ai-run-count="awaitingAiRunCount"
          :show-history="showHistory"
          :has-closed-tabs="queryStore.canReopenClosedTab"
          :show-sql-library="showSqlLibraryPanel"
          :sql-library-save-feedback-id="sqlLibrarySaveFeedbackId"
          :show-sql-file-panel="sqlFilesDockOpen"
          :show-driver-store="showDriverStore"
          :show-plugin-center="showPluginCenter"
          :show-settings-page="showSettingsPage"
          :checking-updates="checkingAllUpdates"
          :has-update-available="toolbarHasUpdateAvailable"
          :is-downloading-update="isDownloadingUpdate"
          :download-progress="downloadProgress"
          :update-version="updateInfo?.latest_version"
          :update-ready-to-install="updateDownloaded"
          :update-ready="updateReady"
          :agent-driver-update-count="showDriverStoreUpdateBadge"
          :has-mcp-update-available="showMcpSettingsUpdateBadge"
          :has-connections="connectionStore.connections.length > 0"
          :can-new-query="canCreateNewQuery"
          :has-sql-file-connections="hasSqlFileConnections"
          :immediate-syncing="immediateSyncing"
          :show-logout="!isDesktop && needsAuth"
          :menu-bar-collapsed="menuBarCollapsed"
          :sidebar-open="sidebarOpen"
          @new-connection="showConnectionDialog = true"
          @expand-sidebar="setSidebarOpen(true)"
          @new-query="newQuery({ preferredSource: lastFocusedSidebarSurface ? 'sidebar' : undefined })"
          @set-theme-mode="setThemeMode"
          @toggle-ai="toggleRightSidebarPanel('ai')"
          @toggle-history="toggleRightSidebarPanel('history')"
          @toggle-sql-library="toggleRightSidebarPanel('sqlLibrary')"
          @toggle-sql-file-panel="toggleSqlFilesPanel"
          @open-bookmarks="openBookmarksPanel"
          @open-github="openGitHub"
          @open-settings="openSettings(showMcpSettingsUpdateBadge ? 'mcp' : 'appearance')"
          @open-driver-store="openDriverStorePage"
          @open-plugin-center="openPluginCenterPage()"
          @check-updates="handleToolbarUpdateClick"
          @immediate-sync="openImmediateSync"
          @open-transfer="dialogs.showTransferDialog.value = true"
          @open-sql-file="dialogs.showSqlFileDialog.value = true"
          @open-sql-editor-file="openSqlFile"
          @open-schema-diff="dialogs.showSchemaDiffDialog.value = true"
          @open-data-compare="dialogs.showDataCompareDialog.value = true"
          @open-backups="openSettings('backups')"
          @open-mcp-settings="openSettings('mcp')"
          @focus-workspace-window="tabWindowTransfer.focusWorkspaceWindow"
          @refresh-workspace-windows="tabWindowTransfer.refreshOtherTabWindows"
          @consolidate-workspace-windows="tabWindowTransfer.consolidateWorkspaceWindows"
          @rename-workspace-window="tabWindowTransfer.renameWorkspaceWindow"
          @logout="handleWebLogout"
          @toggle-menu-bar="toggleMenuBarCollapsed"
          @toggle-sidebar="setSidebarOpen(!sidebarOpen)"
          @switch-to-dbx-shell="setUiShell('dbx')"
        />
        <AppToolbar
          v-else-if="!isDetachedWindowContext"
          :is-dark="isDark"
          :theme-mode="themeMode"
          :workspace-window-label="tabWindowTransfer.currentWindowLabel.value"
          :workspace-window-targets="tabWindowTransfer.otherTabWindows.value"
          :workspace-window-names="tabWindowTransfer.workspaceWindowNames.value"
          :show-sidebar-expand="!sidebarOpen && !isZenMode"
          :show-ai-panel="showAiPanel"
          :active-ai-run-count="activeAiRunCount"
          :awaiting-ai-run-count="awaitingAiRunCount"
          :show-history="showHistory"
          :has-closed-tabs="queryStore.canReopenClosedTab"
          :show-sql-library="showSqlLibraryPanel"
          :sql-library-save-feedback-id="sqlLibrarySaveFeedbackId"
          :show-sql-file-panel="sqlFilesDockOpen"
          :show-driver-store="showDriverStore"
          :show-plugin-center="showPluginCenter"
          :show-settings-page="showSettingsPage"
          :checking-updates="checkingAllUpdates"
          :has-update-available="toolbarHasUpdateAvailable"
          :is-downloading-update="isDownloadingUpdate"
          :download-progress="downloadProgress"
          :update-version="updateInfo?.latest_version"
          :update-ready-to-install="updateDownloaded"
          :update-ready="updateReady"
          :agent-driver-update-count="showDriverStoreUpdateBadge"
          :has-mcp-update-available="showMcpSettingsUpdateBadge"
          :has-connections="connectionStore.connections.length > 0"
          :can-new-query="canCreateNewQuery"
          :has-sql-file-connections="hasSqlFileConnections"
          :immediate-syncing="immediateSyncing"
          :show-logout="!isDesktop && needsAuth"
          @new-connection="showConnectionDialog = true"
          @expand-sidebar="setSidebarOpen(true)"
          @new-query="newQuery({ preferredSource: lastFocusedSidebarSurface ? 'sidebar' : undefined })"
          @set-theme-mode="setThemeMode"
          @toggle-ai="toggleRightSidebarPanel('ai')"
          @toggle-history="toggleRightSidebarPanel('history')"
          @toggle-sql-library="toggleRightSidebarPanel('sqlLibrary')"
          @toggle-sql-file-panel="toggleSqlFilesPanel"
          @open-bookmarks="openBookmarksPanel"
          @open-github="openGitHub"
          @open-settings="openSettings(showMcpSettingsUpdateBadge ? 'mcp' : 'appearance')"
          @open-driver-store="openDriverStorePage"
          @open-plugin-center="openPluginCenterPage()"
          @check-updates="handleToolbarUpdateClick"
          @immediate-sync="openImmediateSync"
          @open-transfer="dialogs.showTransferDialog.value = true"
          @open-sql-file="dialogs.showSqlFileDialog.value = true"
          @open-sql-editor-file="openSqlFile"
          @open-schema-diff="dialogs.showSchemaDiffDialog.value = true"
          @open-data-compare="dialogs.showDataCompareDialog.value = true"
          @open-backups="openSettings('backups')"
          @open-mcp-settings="openSettings('mcp')"
          @focus-workspace-window="tabWindowTransfer.focusWorkspaceWindow"
          @refresh-workspace-windows="tabWindowTransfer.refreshOtherTabWindows"
          @consolidate-workspace-windows="tabWindowTransfer.consolidateWorkspaceWindows"
          @rename-workspace-window="tabWindowTransfer.renameWorkspaceWindow"
          @logout="handleWebLogout"
        />

        <div ref="workspaceLayoutRef" class="relative" :class="isDetachedWindowContext ? 'flex-1 flex min-h-0' : isClassicLayout ? 'app-layout-classic flex-1 flex min-h-0' : 'app-panel-gutter flex-1 flex min-h-0 gap-1 p-1'">
          <PluginShortcutBar v-if="!isDetachedWindowContext && !isZenMode && settingsStore.editorSettings.pluginShortcuts.enabled && settingsStore.editorSettings.pluginShortcuts.position.startsWith('left-')" :position="settingsStore.editorSettings.pluginShortcuts.position" />
          <button v-if="showWebSidebarOverlay" type="button" class="absolute inset-0 z-20 bg-black/30" :aria-label="t('sidebar.collapse')" @click="setSidebarOpen(false)" />
          <SidebarReveal
            v-if="!isDetachedWindowContext"
            ref="sidebarRevealRef"
            :pinned="sidebarOpen"
            :overlay-pinned="narrowWebLayout"
            :workspace-minimums="workspaceMinimumsActive"
            :hover-enabled="!narrowWebLayout && settingsStore.editorSettings.sidebarHoverEnabled"
            :hover-delay="settingsStore.editorSettings.sidebarHoverDelay"
            :enabled="!isZenMode"
            :classic-layout="isClassicLayout"
          >
            <div class="flex h-full min-h-0 flex-col">
              <AppSidebar
                ref="appSidebarRef"
                class="min-h-0 flex-1"
                :sidebar-width="sidebarWidth"
                :style="narrowWebLayout ? { maxWidth: 'calc(100vw - 2rem)' } : undefined"
                :resize-enabled="!narrowWebLayout"
                :classic-layout="isClassicLayout"
                :hide-endpoint="isNavicatShell"
                @import="dialogs.onImportClick"
                @export="dialogs.onExportClick"
                @start-resize="startSidebarResize"
                @collapse="setSidebarOpen(false)"
                @open-settings="(initialTab) => openSettings(initialTab ?? 'appearance')"
                @open-connection-settings="(connectionId) => openConnectionSettings(connectionId, 'advanced')"
                @add-to-ai="addToAi"
                @open-dependency-object="onOpenDependencyObject"
                @mousedown="rememberSidebarSearchSurface"
                @focusin="rememberSidebarSearchSurface"
              />
              <div v-show="showLeftSqlFilesDock && !isSpecialPageActive && !isAiPanelMaximized && !isHistoryPanelMaximized" ref="leftSqlFilesDockTarget" class="h-2/5 min-h-0 shrink-0 [contain:inline-size] overflow-hidden border-t bg-background" />
            </div>
          </SidebarReveal>

          <!-- The workspace keeps a usable width when the window narrows: 760 CSS px (tauri minWidth)
               = 200 sidebar + 320 workspace + 240 right panel, so panels give way instead of collapsing
               the editor to zero. Those minimums only apply to the desktop shell and only while they
               fit the row (see workspaceMinimumsActive); narrow Web and crowded layouts keep the
               original shrink layout rather than overflowing the window. -->
          <div data-editor-content :inert="showWebSidebarOverlay" v-show="isSpecialPageActive || (!isAiPanelMaximized && !isHistoryPanelMaximized) || isZenMode" :class="workspaceEditorClass" @mousedown="rememberEditorContentSurface" @focusin="rememberEditorContentSurface">
            <div class="h-full flex min-h-0 min-w-0 flex-col">
              <AppTabBar
                ref="appTabBarRef"
                :driver-store-open="driverStoreTabOpen"
                :driver-store-active="driverStoreActive"
                :plugin-center-open="pluginCenterTabOpen"
                :plugin-center-active="pluginCenterActive"
                :settings-page-open="settingsPageTabOpen"
                :settings-page-active="settingsStore.settingsPageActive"
                :agent-driver-update-count="toolbarAgentDriverUpdateCount"
                :detached-drop-target="detachedDropTargetTabId !== null"
                :can-detach-tabs="isDesktop"
                :tab-bar-width="tabBarWidth"
                :tab-bar-collapsed="tabBarCollapsed"
                @activate-driver-store="openDriverStorePage"
                @activate-plugin-center="openPluginCenterPage(pluginCenterFocus)"
                @activate-settings-page="activateSettingsPage"
                @activate-tab="activateQueryTab"
                @close-driver-store="closeDriverStorePage"
                @close-plugin-center="closePluginCenterPage"
                @close-settings-page="closeSettingsPage"
                @save-tab="handleSaveTab"
                @discard-tab-close="handleDiscardPendingTabClose"
                @save-all-tab-close="handleSaveAllPendingTabClose"
                @discard-all-tab-close="handleDiscardAllPendingTabClose"
                @cancel-tab-close="cancelPendingAppClose"
                @detach-tab="detachTab"
              >
                <DriverStorePage
                  v-if="driverStoreTabOpen"
                  v-show="driverStoreActive"
                  v-model:active-tab="driverStoreActiveTab"
                  class="flex-1 min-h-0"
                  :update-notifications-enabled="settingsStore.editorSettings.autoUpdateDrivers"
                  :focus-target="driverStoreFocus"
                  @update-count-change="updateAgentDriverUpdateCount"
                />
                <PluginCenterPage
                  v-if="pluginCenterTabOpen"
                  v-show="pluginCenterActive"
                  class="flex-1 min-h-0"
                  :focus-target="pluginCenterFocus"
                  :install-url-request="pluginCenterInstallRequest"
                  @opened="activateMainContentSurface('query')"
                  @new-connection="openPluginConnectionDialog"
                  @plugin-runtime-replaced="refreshPluginWorkbenches"
                  @check-app-update="checkUpdates()"
                />
                <EditorSettingsPage
                  v-if="settingsPageTabOpen"
                  v-show="settingsStore.settingsPageActive"
                  ref="settingsPageRef"
                  variant="page"
                  :open="settingsPageTabOpen"
                  :initial-tab="settingsInitialTab"
                  :initial-section="settingsInitialSection"
                  :navigation-request-id="settingsNavigationRequestId"
                  :ai-config-draft="settingsAiConfigDraft"
                  :ai-config-request-id="settingsAiConfigRequestId"
                  :app-version="appVersion"
                  :checking-updates="checkingAllUpdates"
                  :updating-all-updates="updatingAllUpdates || componentUpdates.updating.value"
                  :app-update-available="hasUpdateAvailable"
                  :app-update-version="updateInfo?.latest_version"
                  :driver-update-count="toolbarDriverUpdateCount"
                  :jdbc-update-available="toolbarJdbcUpdateAvailable"
                  :mcp-update-available="toolbarMcpUpdateAvailable"
                  :plugin-update-count="componentUpdates.pluginUpdateCount.value"
                  class="flex-1 min-h-0"
                  @update:open="(open: boolean) => (open ? activateSettingsPage() : finishCloseSettingsPage())"
                  @check-updates="checkAllUpdates"
                  @update-all="updateAllAvailable"
                  @open-update-center="handleToolbarUpdateClick"
                  @open-driver-store="openDriverStoreFromUpdate"
                  @open-plugin-center="
                    finishCloseSettingsPage();
                    openPluginCenterPage();
                  "
                  @open-cc-switch-plugin-center="
                    closeSettingsPage();
                    openPluginCenterPage({ pluginId: 'cc-switch' });
                  "
                  @open-mcp-settings="openSettings('mcp')"
                  @ai-config-deep-link-handled="settingsAiConfigDraft = null"
                  @logout="handleWebLogout"
                />
              </AppTabBar>
              <DetachedTabHeader
                v-if="isDetachedWindowContext && activeTab"
                :title="activeTab.title"
                :dirty="queryStore.isTabDirty(activeTab)"
                :show-ai-panel="showAiPanel"
                @toggle-ai="toggleRightSidebarPanel('ai')"
                @return="requestDetachedReturn('return')"
                @close="requestDetachedReturn('close')"
                @drag-start="handleDetachedHeaderDragStart"
                @dragging="handleDetachedHeaderDragging"
                @drag-end="handleDetachedHeaderDragEnd"
              />
              <Dialog v-if="isDetachedWindowContext" :open="showDetachedClosePrompt" @update:open="(open) => (showDetachedClosePrompt = open)">
                <DialogContent class="sm:max-w-[420px]">
                  <DialogHeader>
                    <DialogTitle>{{ t("tabs.detachedCloseTitle") }}</DialogTitle>
                  </DialogHeader>
                  <p class="text-sm text-muted-foreground">{{ t("tabs.detachedCloseMessage") }}</p>
                  <DialogFooter>
                    <Button variant="outline" @click="cancelDetachedTabClose">{{ t("common.cancel") }}</Button>
                    <Button variant="secondary" class="border-border" @click="discardDetachedTabBeforeClose">{{ t("editor.discardChanges") }}</Button>
                    <Button @click="saveDetachedTabBeforeClose">{{ t("savedSql.save") }}</Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
              <div
                v-show="!driverStoreActive && !pluginCenterActive && !settingsStore.settingsPageActive"
                class="flex min-h-0 min-w-0 flex-1"
                :class="activeTab?.mode === 'plugin-workbench' && isVerticalTabPlacement ? (settingsStore.editorSettings.tabPlacement === 'right' ? 'flex-row-reverse' : 'flex-row') : 'flex-col'"
              >
                <div class="flex min-h-0" :class="activeTab?.mode === 'plugin-workbench' ? (isVerticalTabPlacement ? 'h-full flex-none flex-col' : 'flex-none flex-col') : 'flex-1 flex-col'">
                  <SqlEditorWorkspace
                    ref="contentAreaRef"
                    :content-suppressed="activeTab?.mode === 'plugin-workbench'"
                    @locate-tab="locateTabInSidebar"
                    @locate-sql-file="locateSqlFile"
                    @locate-sql-library-file="locateSqlLibraryFile"
                    @close-tab="
                      (tabId: string) => {
                        if (tabId === queryStore.activeTabId) void closeActiveSurface();
                      }
                    "
                    @toggle-zen-mode="toggleZenMode"
                    @start-resize="startTabBarResize"
                    @toggle-collapse="toggleTabBarCollapsed"
                    :active-tab="activeTab ?? undefined"
                    :show-tab-navigation="queryStore.tabs.length > 0 || settingsPageTabOpen || driverStoreTabOpen || pluginCenterTabOpen"
                    :active-connection="activeConnection"
                    :tab-bar-width="tabBarWidth"
                    :tab-bar-collapsed="tabBarCollapsed"
                    :can-detach-tabs="isDesktop"
                    :detached-drop-target="detachedDropTargetTabId !== null"
                    @detach-tab="detachTab"
                    :has-executable-sql="hasExecutableSql"
                    :active-output-view="activeOutputView"
                    :format-sql-request="formatSqlRequest"
                    :compress-sql-request="compressSqlRequest"
                    :keyword-case-request="keywordCaseRequest"
                    :block-dangerous-redis-commands="blockDangerousRedisCommands"
                    :zen-mode="isZenMode"
                    @update:active-output-view="
                      (tabId: string, view: TabOutputView) => {
                        if (tabId === queryStore.activeTabId) queryStore.updateTabUiState(tabId, { activeOutputView: view });
                      }
                    "
                    @preview-changes-available="
                      (tabId: string, value: boolean) => {
                        if (tabId === queryStore.activeTabId) previewChangesAvailable = value;
                      }
                    "
                    @fix-with-ai="(tabId: string, message: string) => fixWithAi(tabId, message)"
                    @send-selection-to-ai="
                      (tabId: string, sql: string) => {
                        if (tabId === queryStore.activeTabId) sendSelectionToAi(tabId, sql);
                      }
                    "
                    @execute="(tabId: string, override?: SqlExecutionOverride) => runEditorExecution(tabId, override)"
                    @execute-in-new-result-tab="(tabId: string, override?: SqlExecutionOverride) => tryExecuteInNewResultTab(override, { tabId })"
                    @cancel="(tabId: string) => cancelActiveExecution(tabId)"
                    @explain="(tabId: string) => tryExplain(undefined, { tabId })"
                    @editor-update="(tabId: string, v: string) => queryStore.updateSql(tabId, v, 'editor')"
                    @editor-selection-change="
                      (tabId: string, v: string) => {
                        if (tabId === queryStore.activeTabId) selectedSql = v;
                      }
                    "
                    @editor-cursor-change="
                      (tabId: string, p: number) => {
                        if (tabId === queryStore.activeTabId) cursorPos = p;
                      }
                    "
                    @editor-viewport-change="(tabId: string, viewport: { scrollTop: number; scrollLeft: number }) => queryStore.updateEditorViewport(tabId, viewport)"
                    @editor-selection-state-change="(tabId: string, selection: { anchor: number; head: number }) => queryStore.updateEditorSelection(tabId, selection)"
                    @editor-state-flushed="(tabId: string) => void queryStore.flushEditorState(tabId)"
                    @format-error="handleSqlFormatError"
                    @save-sql="(tabId: string) => void openSaveSqlDialog(tabId)"
                    @reload="(tabId: string, sql: any, searchText: any, whereInput: any, orderBy: any, limit: any, offset: any, intent: any) => onReloadData(tabId, sql, searchText, whereInput, orderBy, limit, offset, intent)"
                    @paginate="(tabId: string, offset: number, limit: number, whereInput?: string, orderBy?: string, appendResult?: boolean, queryResultMaxRowsOverride?: number) => onPaginate(tabId, offset, limit, whereInput, orderBy, appendResult, queryResultMaxRowsOverride)"
                    @sort="(tabId: string, column: string, columnIndex: number, direction: 'asc' | 'desc' | null, whereInput?: string, mode?: DataGridSortMode, effectiveOrderBy?: string) => onSort(tabId, column, columnIndex, direction, whereInput, mode, effectiveOrderBy)"
                    @execute-sql="(tabId: string, sql: string) => onExecuteSql(tabId, sql)"
                    @click-table="(_tabId: string, target: SqlObjectNavigationTarget) => onClickTable(target)"
                    @view-table-data="(_tabId: string, target: SqlObjectNavigationTarget) => onViewTableData(target)"
                    @edit-table-structure="(_tabId: string, target: SqlObjectNavigationTarget) => onEditTableStructure(target)"
                    @import-table-data="(tabId: string, target: SqlObjectNavigationTarget, origin?: SqlImportTableOriginContext) => void onImportTableData(target, tabId, origin)"
                    @view-table-ddl="(_tabId: string, target: SqlObjectNavigationTarget) => onViewTableDdl(target)"
                    @open-object-source="(_tabId: string, target: SqlObjectNavigationTarget, initialEditing: boolean) => onOpenObjectSource(target, initialEditing)"
                    @open-dependency-object="onOpenDependencyObject"
                    @open-object-table="
                      (tabId: string, target: { tableName: string; schema?: string; tableType?: string; catalog?: string; comment?: string | null }) => {
                        const tab = queryStore.tabs.find((candidate) => candidate.id === tabId) ?? activeTab;
                        if (!tab) return;
                        openObjectBrowserTableTarget({
                          connectionId: tab.connectionId,
                          database: tab.database,
                          schema: target.schema,
                          catalog: target.catalog,
                          tableName: target.tableName,
                          tableType: target.tableType,
                          comment: target.comment,
                        });
                      }
                    "
                    @open-database-search-target="(_tabId: string, target: any) => openDatabaseSearchTarget(target)"
                    @object-schema-change="(tabId: string, schema: string | undefined) => queryStore.updateSchema(tabId, schema, { schemaQualifiesSql: true })"
                    @object-browser-viewport-change="(tabId: string, viewport: any) => queryStore.updateObjectBrowserViewport(tabId, viewport)"
                    @object-browser-search-change="(tabId: string, query: string) => queryStore.updateObjectBrowserSearch(tabId, query)"
                    @object-browser-filter-change="(tabId: string, filter: ObjectBrowserFilter) => queryStore.updateObjectBrowserFilter(tabId, filter)"
                    @add-object-table-to-ai="
                      (tabId: string, tables: Array<{ name: string; schema?: string }>) => {
                        const tab = queryStore.tabs.find((candidate) => candidate.id === tabId) ?? activeTab;
                        if (!tab) return;
                        addToAi(objectBrowserTablesToAiTreeNodes(tab, tables));
                      }
                    "
                    @structure-editor-saved="
                      (tabId: string, commentChanged: boolean, createdTableName?: string) => {
                        const tab = queryStore.tabs.find((candidate) => candidate.id === tabId);
                        if (!tab) return;
                        const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(tab.connectionId));
                        if (createdTableName && (databaseType === 'starrocks' || databaseType === 'spark')) {
                          const target = { connectionId: tab.connectionId, database: tab.database, schema: tab.schema, catalog: tab.catalog, tableName: createdTableName };
                          connectionStore.invalidateCompletionTableCache(target.connectionId, target.database, target.tableName, target.schema, target.catalog);
                          void openTableTarget(target, { onOpened: () => queryStore.closeTab(tabId, { skipHistory: true }) });
                          void connectionStore.refreshObjectListTreeNode(target.connectionId, target.database, target.schema || undefined).catch((error) => toast(String(error), 5000));
                          return;
                        }
                        if (createdTableName) {
                          tab.structureTableName = createdTableName;
                          tab.title = t('structureEditor.editTabTitle', { tableName: createdTableName });
                        }
                        onStructureEditorSaved(
                          async () => {
                            await onReloadData(tabId);
                          },
                          toast,
                          {
                            connectionId: tab.connectionId,
                            database: tab.database,
                            schema: tab.schema,
                            catalog: tab.catalog,
                            tableName: tab.structureTableName || '',
                            exactIdentity: tab.structureExactIdentity,
                          },
                          commentChanged,
                          !!createdTableName,
                        );
                      }
                    "
                    @structure-editor-close="(tabId: string) => queryStore.closeTab(tabId)"
                    @open-settings="openSettings"
                    @open-connection-settings="openConnectionSettings"
                  >
                    <template #empty>
                      <WelcomeScreen
                        class="h-full min-h-0"
                        :connection-stats="connectionStats"
                        :recent-connections="recentConnections"
                        :saved-sql-history-items="savedSqlHistoryItems"
                        :welcome-page-mode="welcomePageMode"
                        :app-version="appVersion"
                        :can-new-query="canCreateNewQuery"
                        @open-connection-query="openConnectionQuery"
                        @open-saved-sql="openSavedSqlFromWelcome"
                        @new-connection="showConnectionDialog = true"
                        @new-query="newQuery"
                        @show-history="openRightSidebarPanel('history')"
                        @import-config="dialogs.onImportClick"
                        @open-github="openGitHub"
                        @open-mcp-guide="openMcpGuide"
                        @open-website="openDbxWebsite"
                        @open-settings="openSettings('appearance', 'welcome-page-settings')"
                      />
                    </template>
                  </SqlEditorWorkspace>
                </div>
                <!-- Always-mounted plugin workbench layer: switching tabs only
                       toggles visibility, so plugin webviews (SSH terminals) are
                       never destroyed and reloaded. SqlEditorWorkspace no longer
                       renders plugin tabs — this layer owns them. It in turn
                       yields the layout (display:none) while a plugin tab is
                       active, or both flex-1 siblings would split the column. -->
                <div v-for="workbenchTab in mountedPluginWorkbenchTabs" :key="workbenchTab.id" v-show="activeTab && workbenchTab.id === activeTab.id" class="flex min-h-0 flex-1 flex-col">
                  <PluginWorkbenchTab
                    :ref="(element) => setPluginWorkbenchTabRef(workbenchTab.id, element)"
                    :tab-id="workbenchTab.id"
                    :plugin-id="workbenchTab.pluginWorkbench!.pluginId"
                    :contribution-id="workbenchTab.pluginWorkbench!.contributionId"
                    :context="workbenchTab.pluginWorkbench!.context"
                    @close-tab="queryStore.closeTab(workbenchTab.id)"
                    @recommendations="updatePluginAiRecommendations(workbenchTab.id, $event)"
                  />
                </div>
              </div>
              <PluginBottomDock v-if="!isDetachedWindowContext" />
            </div>
          </div>

          <NavicatRightInspector
            v-if="!isDetachedWindowContext && isNavicatShell && activeTab && !isSpecialPageActive && !isZenMode && !showAiPanel && !showHistory && !showSqlLibraryPanel && !showSqlFilePanel"
            :active-tab="activeTab"
            :active-connection="activeConnection"
            @insert-snippet="onNavicatInsertSnippet"
          />

          <div
            v-if="showAiPanel"
            v-show="!isSpecialPageActive && !isHistoryPanelMaximized && !isZenMode"
            :class="[isClassicLayout ? 'h-full relative z-30 isolate bg-background' : 'h-full relative z-30 isolate dbx-panel bg-background', isAiPanelMaximized ? 'min-w-0 flex-1' : 'min-w-[240px] max-w-full']"
            :style="isAiPanelMaximized ? {} : { width: aiPanelWidth + 'px' }"
          >
            <div class="h-full min-h-0 overflow-hidden rounded-[inherit]" @mousedown="rememberAuxiliarySearchSurface('ai')">
              <AiAssistant
                v-if="aiPanelReady"
                ref="aiAssistantRef"
                :tab="activeTab"
                :connection="activeConnection"
                :maximized="isAiPanelMaximized"
                :plugin-recommendations="activePluginAiRecommendations"
                @append-sql="onAiAppendSql"
                @execute-sql="onAiExecuteSql"
                @temp-run-sql="onAiTempRunSql"
                @request-auto-execute-sql="onAiRequestAutoExecuteSql"
                @insert-redis-command="(command: string, target: AiConversationBinding) => routeAiRedisCommand(command, false, target)"
                @execute-redis-command="(command: string, target: AiConversationBinding) => routeAiRedisCommand(command, true, target)"
                @open-explain-plan="onAiOpenExplainPlan"
                @toggle-maximize="toggleAiPanelMaximized"
                @open-settings="openAiSettings"
                @close="closeRightSidebarPanel('ai')"
              />
            </div>
            <div v-if="!isAiPanelMaximized" class="panel-resize-handle panel-resize-handle--left" @pointerdown="startAiPanelResize" />
          </div>

          <div
            v-if="!isDetachedWindowContext && showHistory"
            v-show="!isSpecialPageActive && !isAiPanelMaximized && !isZenMode"
            :class="[isClassicLayout ? 'h-full relative z-30 isolate bg-background' : 'h-full relative z-30 isolate dbx-panel bg-background', isHistoryPanelMaximized ? 'min-w-0 flex-1' : 'min-w-[240px] max-w-full']"
            :style="isHistoryPanelMaximized ? {} : { width: historyWidth + 'px', maxWidth: 'calc(100% - 240px)' }"
          >
            <div class="h-full min-h-0 overflow-hidden rounded-[inherit]" @mousedown="rememberAuxiliarySearchSurface('history')">
              <div data-history-panel class="h-full min-h-0">
                <QueryHistory
                  :mcp-request="mcpHistoryRequest"
                  @mcp-request-handled="mcpHistoryRequest = null"
                  :maximized="isHistoryPanelMaximized"
                  @toggle-maximize="isHistoryPanelMaximized = !isHistoryPanelMaximized"
                  :current-connection-id="activeTab?.connectionId"
                  :current-database="activeTab?.database"
                  @restore="restoreHistorySql"
                  @analyze-ai="analyzeHistoryWithAi"
                  @close="closeRightSidebarPanel('history')"
                />
              </div>
            </div>
            <div v-if="!isHistoryPanelMaximized" class="panel-resize-handle panel-resize-handle--left" @pointerdown="startHistoryResize" />
          </div>

          <div
            v-if="!isDetachedWindowContext && showSqlLibraryPanel"
            v-show="!isSpecialPageActive && !isAiPanelMaximized && !isHistoryPanelMaximized && !isZenMode"
            :class="[workspacePanelClass, isClassicLayout ? 'bg-background' : 'dbx-panel bg-background']"
            :style="{ width: sqlLibraryWidth + 'px' }"
          >
            <div class="h-full min-h-0 overflow-hidden rounded-[inherit]" @mousedown="rememberAuxiliarySearchSurface('sqlLibrary')">
              <div data-sql-library-panel class="h-full min-h-0">
                <SqlLibraryPanel :locate-request="sqlLibraryLocateRequest" @locate-handled="finishSqlLibraryLocate" @close="closeRightSidebarPanel('sqlLibrary')" />
              </div>
            </div>
            <div class="panel-resize-handle panel-resize-handle--left" @pointerdown="startSqlLibraryResize" />
          </div>

          <div
            v-if="!isDetachedWindowContext"
            v-show="showSqlFilePanel && !isSpecialPageActive && !isAiPanelMaximized && !isHistoryPanelMaximized && !isZenMode"
            :class="[workspacePanelClass, isClassicLayout ? 'bg-background' : 'dbx-panel bg-background']"
            :style="{ width: sqlFilePanelWidth + 'px' }"
          >
            <div ref="rightSqlFilesDockTarget" class="h-full min-h-0 overflow-hidden rounded-[inherit]" />
            <div class="panel-resize-handle panel-resize-handle--left" @pointerdown="startSqlFilePanelResize" />
          </div>
          <Teleport v-if="sqlFilesDockOpen && sqlFilesDockTarget" :to="sqlFilesDockTarget">
            <SqlFilesBookmarksDock v-model="sqlFilesDockTab" :locate-request="sqlFileLocateRequest" :left="sqlFilesDockOnLeft" @locate-handled="finishSqlFileLocate" @move="moveSqlFilesDock" @close="setSqlFilesDockOpen(false)" />
          </Teleport>
          <PluginShortcutBar v-if="!isDetachedWindowContext && !isZenMode && settingsStore.editorSettings.pluginShortcuts.enabled && settingsStore.editorSettings.pluginShortcuts.position.startsWith('right-')" :position="settingsStore.editorSettings.pluginShortcuts.position" />
        </div>

        <NavicatStatusBar v-if="!isDetachedWindowContext && isNavicatShell && !isZenMode" :is-dark="isDark" :theme-mode="themeMode" @set-theme-mode="setThemeMode" @switch-to-dbx-shell="setUiShell('dbx')" />

        <Dialog
          :open="showResultChangesDialog"
          @update:open="
            (open) => {
              if (!open) onResultChangesConfirm(false);
            }
          "
        >
          <DialogContent class="sm:max-w-[420px]">
            <DialogHeader>
              <DialogTitle>{{ t("grid.queryPendingChangesTitle") }}</DialogTitle>
              <DialogDescription>{{ t("grid.queryPendingChangesMessage") }}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" @click="onResultChangesConfirm(false)">{{ t("common.cancel") }}</Button>
              <Button variant="destructive" @click="onResultChangesConfirm(true)">{{ t("grid.queryDiscardAndExecute") }}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <AppDialogs
          :show-connection-dialog="showConnectionDialog"
          :connection-prefill="connectionDialogPrefill"
          :connection-update="connectionDialogUpdate"
          :connection-plugin-provider="connectionPluginProvider"
          :connection-initial-tab="connectionDialogInitialTab"
          :show-danger-dialog="showDangerDialog"
          :danger-sql="dangerSql"
          :danger-kind="pendingDangerKind"
          :danger-dialog-mode="dangerDialogMode"
          :danger-blocked-operations="dangerBlockedOperations"
          :suppress-danger-confirm="suppressDangerConfirm"
          :active-database-type="activeConnection?.db_type"
          :show-sql-parameter-dialog="showSqlParameterDialog"
          :sql-parameter-source-sql="sqlParameterSourceSql"
          :sql-parameter-names="sqlParameterNames"
          :sql-parameter-database-type="sqlParameterDatabaseType"
          :sql-parameter-enabled-syntaxes="sqlParameterEnabledSyntaxes"
          @update:show-connection-dialog="setConnectionDialogOpen"
          @update:show-danger-dialog="showDangerDialog = $event"
          @update:suppress-danger-confirm="suppressDangerConfirm = $event"
          @update:show-sql-parameter-dialog="showSqlParameterDialog = $event"
          @danger-confirm="onDangerConfirm"
          @sql-parameters-confirm="onSqlParametersConfirm"
          @connect-started="(name: string) => toast(t('connection.connecting', { name }), 30000)"
          @connect-succeeded="(name: string) => toast(t('connection.connectSuccess', { name }), 2000)"
          @connect-failed="
            (msg: string) =>
              toast(
                t('connection.connectFailed', {
                  message: translateBackendError(t, msg),
                }),
                5000,
              )
          "
          @open-driver-store="
            setConnectionDialogOpen(false, { restoreFocus: false });
            openDriverStorePage($event);
          "
          @open-tunnel-profile-settings="
            setConnectionDialogOpen(false, { restoreFocus: false });
            openSettings('tunnels');
          "
          @open-editor-settings="(section?: string) => openSettings('editor', section)"
          @open-connection-settings="
            setConnectionDialogOpen(false, { restoreFocus: false });
            openConnectionSettings($event, 'advanced');
          "
          @open-lineage-target="openLineageTarget"
          @open-database-search-target="openDatabaseSearchTarget"
          @open-diagram-target="openDiagramTarget"
        />
        <TableCopyProgressDialog v-if="tableCopyTasks.open" />
        <MultiDbExecuteDialog
          v-if="multiDbExecuteMounted"
          ref="multiDbExecuteDialogRef"
          :script-source-valid="multiExecuteSourceValid"
          v-model:open="showMultiDbExecuteDialog"
          :sql="multiExecuteSql"
          :source-tab-id="multiExecuteSourceTabId"
          :database-type="multiExecuteDatabaseType"
          :initial-targets="multiExecuteInitialTargets"
          :launch-id="multiExecuteLaunchId"
          :execute-target="executeMultiDbTarget"
          :initial-manual-transaction="multiExecuteManualTransaction"
          :cancel-target="cancelMultiDbTarget"
          :cancel-pending="cancelPendingMultiDbTarget"
          :source-offset="multiExecuteSourceOffset"
          :syntax-dialect="multiExecuteSyntaxDialect"
        />
        <UpdateDialog
          v-if="showUpdateDialog"
          v-model:open="showUpdateDialog"
          :update-info="visibleUpdateInfo"
          :update-check-message="updateCheckMessage"
          :checking-updates="checkingUpdates"
          :update-check-failed="updateCheckFailed"
          :update-download-source="settingsStore.editorSettings.updateDownloadSource"
          :is-downloading-update="isDownloadingUpdate"
          :download-progress="downloadProgress"
          :download-route="downloadRoute"
          :download-version="downloadVersion"
          :update-downloaded="updateDownloaded"
          :update-downloaded-version="updateDownloadedVersion"
          :is-preparing-update="isPreparingUpdate"
          :is-installing-update="isInstallingUpdate"
          :update-ready="updateReady"
          :is-ignoring-update="isIgnoringUpdate"
          :active-task-count="activeUpdateTaskCount"
          :driver-updates="componentUpdates.driverUpdates.value"
          :driver-batch-completed="componentUpdates.driverBatchCompleted.value"
          :driver-batch-total="componentUpdates.driverBatchTotal.value"
          :driver-progress-map="componentUpdates.driverProgressMap.value"
          :jdbc-update="componentUpdates.jdbcPluginStatus.value"
          :mcp-update="componentUpdates.mcpStatus.value"
          :mcp-install-error="componentUpdates.mcpInstallError.value"
          :plugin-updates="componentUpdates.pluginUpdates.value"
          :component-updates-loading="componentUpdates.loading.value"
          :component-updates-error="componentUpdates.lastError.value"
          :component-updates-updating="componentUpdates.updating.value"
          :updating-component="componentUpdates.updatingCategory.value"
          :is-updating-all="updatingAllUpdates || componentUpdates.updating.value"
          @check-updates="checkAllUpdates"
          @open-latest-release="openLatestRelease"
          @change-download-source="changeUpdateDownloadSource"
          @download-in-background="downloadUpdateInBackground"
          @cancel-download="cancelDownload"
          @install-downloaded="installDownloadedUpdateWithComponentUpdates"
          @restart="restartAppWithComponentUpdates"
          :ignored-release-version="ignoredReleaseVersion"
          @ignore-version="ignoreCurrentVersion"
          @restore-ignored-version="restoreIgnoredVersion"
          @install-component-updates="installComponentUpdates"
          @update-all="updateAllAvailable"
        />
        <ExternalSqlFileChangeDialog :prompt="externalSqlFilePrompt" @decide="externalSqlFileChanges.resolvePrompt" />
        <CloseActionPromptDialog v-if="isDesktop && showCloseActionPrompt" :open="showCloseActionPrompt" @update:open="handleCloseActionPromptOpenChange" @quit="chooseQuit" @minimize="chooseMinimize" />
        <AiRunsClosePromptDialog v-if="isDesktop && showAiRunsClosePrompt" v-model:open="showAiRunsClosePrompt" :count="blockingAiRunCount" @cancel="cancelPendingAppClose" @quit="confirmQuitWithActiveAiRuns" />
        <BackgroundTasksClosePromptDialog v-if="isDesktop && showBackgroundTasksClosePrompt" v-model:open="showBackgroundTasksClosePrompt" :count="activeBackgroundTaskCount" @cancel="cancelPendingAppClose" @quit="confirmQuitWithActiveBackgroundTasks" />
        <DraftPersistFailureDialog v-if="draftPersistFailure" :failure="draftPersistFailure" @cancel="cancelPendingAppClose" @discard="discardDraftsAndClose" />
        <QuickOpenDialog :open="showQuickOpen" :initial-content-mode="quickOpenForceContent" @update:open="showQuickOpen = $event" @select="handleQuickOpenSelect" />
        <OracleTypeManagementDialog v-if="oracleTypeManagementRequest" />
        <RecentClosedTabsDialog v-if="recentNavigationMode" v-model:open="recentNavigationOpen" :include-open-tabs="recentNavigationMode === 'tabs'" :tables-only="recentNavigationMode === 'tables'" @focus-tab="focusRecentTab" />
        <TabSwitcherDialog
          :open="showTabSwitcher"
          :tabs="tabSwitcherTabs"
          :selected-index="tabSwitcherIndex"
          :shortcut-hint="tabSwitcherShortcutHint"
          :reverse-shortcut-hint="tabSwitcherReverseShortcutHint"
          @update:open="handleTabSwitcherOpenChange"
          @update:selected-index="tabSwitcherIndex = $event"
          @select="handleTabSwitcherSelect"
        />
      </div>
      <Teleport to="body">
        <FileText
          v-if="sqlLibraryFlyAnimation"
          :key="sqlLibraryFlyAnimation.id"
          aria-hidden="true"
          class="sql-library-fly-icon pointer-events-none fixed left-0 top-0 z-[100000] h-6 w-6 text-primary"
          :style="{
            '--sql-library-fly-from-x': `${sqlLibraryFlyAnimation.fromX}px`,
            '--sql-library-fly-from-y': `${sqlLibraryFlyAnimation.fromY}px`,
            '--sql-library-fly-to-x': `${sqlLibraryFlyAnimation.toX}px`,
            '--sql-library-fly-to-y': `${sqlLibraryFlyAnimation.toY}px`,
          }"
          @animationend="finishSqlLibraryFlyAnimation(sqlLibraryFlyAnimation.id)"
        />
        <ToastHost />
      </Teleport>

      <Dialog
        :open="showSaveSqlDialog"
        @update:open="
          (open: boolean) => {
            showSaveSqlDialog = open;
            if (!open) {
              invalidateSaveSqlFolderSelection();
              autoGeneratedSaveSqlName = null;
              saveSqlDialogTabId = null;
              saveSqlObjectSourcePayload = null;
              if (pendingSaveAndCloseTabId) cancelPendingSaveAndClose();
            }
          }
        "
      >
        <DialogContent class="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>{{ t("savedSql.saveToLibrary") }}</DialogTitle>
          </DialogHeader>
          <div class="space-y-3">
            <div class="space-y-1.5">
              <label class="text-xs font-medium text-muted-foreground">{{ t("savedSql.fileName") }}</label>
              <Input v-model="saveSqlName" @keydown.enter.prevent="confirmSaveSqlToLibrary" />
            </div>
            <div class="space-y-1.5">
              <div class="flex items-center justify-between">
                <label class="text-xs font-medium text-muted-foreground">{{ t("savedSql.folder") }}</label>
                <button
                  v-if="!isCreatingSaveSqlFolder"
                  type="button"
                  data-test="save-sql-new-folder-button"
                  class="flex items-center gap-1 text-xs text-primary hover:underline cursor-pointer disabled:pointer-events-none disabled:opacity-50"
                  :disabled="saveSqlFolderCreationPending"
                  @click="handleStartCreatingSaveSqlFolder"
                >
                  <FolderPlus class="h-3 w-3" />
                  <span>{{ t("savedSql.newFolderDefault") }}</span>
                </button>
              </div>
              <div v-if="isCreatingSaveSqlFolder" class="flex items-center gap-1.5">
                <Input
                  ref="saveSqlNewFolderInputRef"
                  v-model="saveSqlNewFolderName"
                  data-test="save-sql-new-folder-input"
                  :placeholder="t('savedSql.newFolderDefault')"
                  class="h-8 text-sm flex-1"
                  :disabled="saveSqlFolderCreationPending"
                  @keydown.enter.prevent="handleSaveSqlNewFolderConfirm"
                  @keydown.esc.prevent="cancelCreateSaveSqlFolder"
                />
                <Button size="sm" class="h-8 px-2.5" data-test="save-sql-new-folder-confirm" :disabled="!saveSqlNewFolderName.trim() || saveSqlFolderCreationPending" @click="handleSaveSqlNewFolderConfirm">
                  {{ t("common.confirm") }}
                </Button>
                <Button variant="ghost" size="sm" class="h-8 px-2" data-test="save-sql-new-folder-cancel" :disabled="saveSqlFolderCreationPending" @click="cancelCreateSaveSqlFolder">
                  {{ t("common.cancel") }}
                </Button>
              </div>
              <SearchableSelect
                v-else
                :model-value="saveSqlFolderId"
                :options="[ROOT_SAVED_SQL_FOLDER, ...(newSaveSqlFolderName || saveSqlFolderId === DATABASE_SAVED_SQL_FOLDER ? [DATABASE_SAVED_SQL_FOLDER] : []), ...saveSqlFolders.map((f) => f.id)]"
                :display-name="saveSqlFolderDisplayName"
                :normalize-custom="saveSqlFolderNormalizeCustom"
                :placeholder="t('savedSql.folderPlaceholder')"
                :search-placeholder="t('savedSql.searchPlaceholder')"
                :empty-text="t('common.noResults')"
                :disabled="saveSqlFolderCreationPending"
                allow-custom
                trigger-variant="outline"
                trigger-class="h-8 w-full max-w-none text-sm"
                content-class="w-[var(--reka-popover-trigger-width)]"
                @update:model-value="handleSaveSqlFolderSelect"
              >
                <template #custom-option-label="{ value }">
                  <span class="truncate">{{ t("savedSql.createFolderOption", { name: value }) }}</span>
                </template>
              </SearchableSelect>
            </div>
          </div>
          <DialogFooter class="flex-wrap">
            <Button v-if="isDesktop && !saveSqlObjectSourcePayload && defaultSqlSaveDirectory" variant="secondary" :title="defaultSqlSaveDirectory" :disabled="!saveSqlName.trim()" @click="saveActiveSqlAsLocalFile(true)">
              {{ t("savedSql.saveToDefaultDirectory") }}
            </Button>
            <Button v-if="isDesktop || saveSqlObjectSourcePayload" variant="secondary" data-test="save-sql-dialog-save-local" @click="saveActiveSqlAsLocalFile()">{{ t("savedSql.saveToFile") }}</Button>
            <Button variant="outline" @click="cancelPendingSaveAndClose()">{{ t("dangerDialog.cancel") }}</Button>
            <Button ref="saveSqlConfirmButtonRef" data-test="save-sql-dialog-confirm" :disabled="saveSqlFolderCreationPending || !saveSqlName.trim()" @click="confirmSaveSqlToLibrary">{{ t("savedSql.save") }}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <QueryEditorDdlViewDialog
        v-if="queryEditorDdlTarget"
        v-model:open="showQueryEditorDdlDialog"
        :connection-id="queryEditorDdlTarget.connectionId"
        :database="queryEditorDdlTarget.database"
        :catalog="queryEditorDdlTarget.catalog"
        :schema="queryEditorDdlTarget.schema"
        :table-name="queryEditorDdlTarget.tableName"
        :column="queryEditorDdlTarget.column"
        :object-type="queryEditorDdlTarget.objectType"
        :database-type="queryEditorDdlDatabaseType"
        :dialect="queryEditorDdlDialect"
      />
      <McpSqlApprovalDialog v-if="isDesktop && !isDetachedWindowContext" />
      <QueryEditorObjectSourceDialog
        v-if="queryEditorObjectSourceTarget"
        v-model:open="showQueryEditorObjectSourceDialog"
        :connection-id="queryEditorObjectSourceTarget.connectionId"
        :database="queryEditorObjectSourceTarget.database"
        :catalog="queryEditorObjectSourceTarget.catalog"
        :schema="queryEditorObjectSourceTarget.schema"
        :name="queryEditorObjectSourceTarget.name"
        :signature="queryEditorObjectSourceTarget.signature"
        :relation-name="queryEditorObjectSourceTarget.relationName"
        :object-type="queryEditorObjectSourceTarget.objectType"
        :initial-editing="queryEditorObjectSourceTarget.initialEditing"
        :focus-member="queryEditorObjectSourceTarget.focusMember"
        :database-type="queryEditorObjectSourceDatabaseType"
        :dialect="queryEditorObjectSourceDialect"
        :format-dialect="queryEditorObjectSourceFormatDialect"
        @saved="onQueryEditorObjectSourceSaved"
        @open-object="onOpenDependencyObject"
      />
      <ObjectSourceSaveConfirmDialog
        :open="objectSourceSaveConfirm.open"
        :object-label="objectSourceSaveConfirm.objectLabel"
        :object-type="objectSourceSaveConfirm.objectType"
        :before-text="objectSourceSaveConfirm.beforeText"
        :after-text="objectSourceSaveConfirm.afterText"
        @confirm="resolveObjectSourceSaveConfirm(true)"
        @cancel="resolveObjectSourceSaveConfirm(false)"
      />
    </TooltipProvider>
    <div id="dbx-query-editor-tooltip-root" class="fixed left-0 top-0 z-[70] h-0 w-0 overflow-visible" :style="editorFontFamilyStyle" />
  </div>
</template>

<style scoped>
@keyframes sql-library-fly-in {
  0% {
    opacity: 1;
    transform: translate3d(var(--sql-library-fly-from-x), var(--sql-library-fly-from-y), 0) translate(-50%, -50%) scale(0.78);
  }
  90% {
    opacity: 1;
    transform: translate3d(var(--sql-library-fly-to-x), var(--sql-library-fly-to-y), 0) translate(-50%, -50%) scale(0.5);
  }
  100% {
    opacity: 0;
    transform: translate3d(var(--sql-library-fly-to-x), var(--sql-library-fly-to-y), 0) translate(-50%, -50%) scale(0.42);
  }
}

.sql-library-fly-icon {
  --sql-library-fly-from-x: 0px;
  --sql-library-fly-from-y: 0px;
  --sql-library-fly-to-x: 0px;
  --sql-library-fly-to-y: 0px;
  animation: sql-library-fly-in 560ms cubic-bezier(0.45, 0, 0.55, 1) both;
  will-change: transform, opacity;
}

@media (prefers-reduced-motion: reduce) {
  .sql-library-fly-icon {
    animation: none;
  }
}
</style>
