<script setup lang="ts">
import { sqlDiagnosticsPolicy, sqlDiagnosticsModeForSwitch } from "@/lib/settings/sqlSemanticDiagnostics";
import ToolbarSettingsList from "@/components/editor/ToolbarSettingsList.vue";
import { TOOLBAR_SETTINGS_GROUPS, toolbarGroupOrder, replaceToolbarItemOrder, mergeToolbarItemOrder, type ToolbarSettingsGroup, type ToolbarItemKey, type ToolbarMenuItemKey } from "@/lib/settings/toolbarCustomization";
import { HOVER_TOOLTIP_DELAY_MAX, HOVER_TOOLTIP_DELAY_MIN, SIDEBAR_HOVER_DELAY_MIN, SIDEBAR_HOVER_DELAY_MAX, normalizeHoverTooltipDelayMs, normalizeSidebarHoverDelay } from "@/lib/sidebar/sidebarHoverSettings";
import { cleanupMcpHistoryRetention, loadMcpHistoryRetentionLimit, saveMcpHistoryRetentionLimit } from "@/lib/backend/api";
import { HISTORY_RETENTION_LIMITS, useHistoryRetentionSetting } from "@/composables/useHistoryRetentionSetting";
import { appUpdateCheckError, deriveAppUpdateStatus } from "@/composables/useAppUpdater";
import { ref, reactive, watch, shallowRef, computed, onMounted, onUnmounted, nextTick } from "vue";
import type { Ref } from "vue";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { useI18n } from "vue-i18n";
import SidebarActivationSettings from "@/components/editor/SidebarActivationSettings.vue";
import { translateBackendError } from "@/i18n/backend-errors";
import { MAX_CONNECT_TIMEOUT_SECS, MAX_IDLE_DISCONNECT_SECS, MAX_KEEPALIVE_INTERVAL_SECS, MAX_QUERY_TIMEOUT_SECS } from "@/lib/connection/timeoutLimits";
import {
  AlertTriangle,
  ArrowLeft,
  History,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleHelp,
  Cloud,
  Code,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Eye,
  Filter,
  Globe,
  GripVertical,
  HardDrive,
  Keyboard,
  Loader2,
  LogOut,
  Moon,
  PackageSearch,
  Palette,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sun,
  Star,
  SunMoon,
  Table,
  Terminal,
  Trash2,
  Upload,
  X,
} from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { HelpTooltip, Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from "@/components/ui/tooltip";
import {
  useSettingsStore,
  AI_PROVIDER_PRESETS,
  AI_PROVIDER_PARTNER_PRESETS,
  AI_PROVIDER_VARIANT_PRESETS,
  CC_SWITCH_PROVIDER_ID,
  AI_OUTPUT_TOKENS_MAX,
  AI_OUTPUT_TOKENS_MIN,
  EDITOR_THEMES,
  DEFAULT_EDITOR_SETTINGS,
  DEFAULT_DESKTOP_SETTINGS,
  DEFAULT_SIDEBAR_TABLE_PAGE_SIZE,
  DUCKDB_WORKER_MAX_PROCESSES_MAX,
  DUCKDB_WORKER_MAX_PROCESSES_MIN,
  normalizeDuckDbWorkerMaxProcesses,
  normalizeAiEnv,
  normalizeAiHeaders,
  getAiProviderPreset,
  getAiProviderPresetId,
  getAiProviderPresetDefaultEndpoint,
  getAiProviderPresetOption,
  isAiPartnerProviderPreset,
  type AiProvider,
  type AiApiStyle,
  type AiAuthMethod,
  type AiConfiguredModel,
  type AiReasoningLevel,
  type EditorTheme,
  type DesktopIconTheme,
  type InterfaceLayout,
  type DisconnectTabHandlingMode,
  type DeleteConnectionTabHandlingMode,
  type DeepLinkConnectionConfirmMode,
  type DuplicateTabTitleMode,
  type ConnectionTabTitleFormat,
  type DataTabReuseMode,
  type DataGridFilterEditorView,
  type DataGridToolbarLayout,
  type NonTabularOutput,
  type MultiStatementDefaultView,
  type DefaultExplainView,
  type ResultTabNamingMode,
  type OpenTabsRestoreMode,
  type AppCloseUnsavedTabsMode,
  type SidebarObjectInfoMode,
  type SqlSemanticDiagnosticsMode,
  type SavedSqlOpenTargetMode,
  type AiSqlApplyTargetMode,
  type TabGroupMode,
  type TabGroupRowMode,
  type TabPlacement,
  type ConnectionTabColorScope,
  type TabSortMode,
  type WelcomePageMode,
  type UpdateDownloadSource,
  type UpdateChannel,
  type CsvQuoteMode,
  type CsvNullMode,
  type QueryResultExportFileNameSource,
  type CustomThemeColors,
  type CustomTheme,
  DEFAULT_CUSTOM_THEMES,
  type McpConnectionPolicy,
  type McpGlobalPolicy,
  normalizeMcpGlobalPolicy,
  type ClickTableNavigationTarget,
  type EditorSettings,
  type WebLogoPosition,
  type WindowControlsStyle,
  type SnippetTriggerKey,
  type SqlCompletionTriggerMode,
  type SqlCompletionMatchMode,
  type SqlTableCompletionSchemaQualification,
  type TableHoverLookupMode,
  normalizeTabMaxWidth,
  TAB_WRAP_ROW_LIMITS,
  SIDEBAR_INDENT_MIN,
  SIDEBAR_INDENT_MAX,
  SIDEBAR_FONT_SIZE_MIN,
  SIDEBAR_FONT_SIZE_MAX,
  SIDEBAR_DENSITIES,
  isSidebarDensity,
  type SidebarDensity,
  SIDEBAR_CONNECTION_ICON_STYLES,
  isSidebarConnectionIconStyle,
  type SidebarConnectionIconStyle,
  DATA_GRID_ROW_PADDING_MAX,
  MAX_COMPLETION_AUTO_ACTIVATION_DELAY_MS,
  MIN_COMPLETION_AUTO_ACTIVATION_DELAY_MS,
} from "@/stores/settingsStore";
import { EDITOR_FONT_FAMILY_CSS_VAR, EDITOR_FONT_SIZE_CSS_VAR, createRunStatementButtonDom, loadSqlEditorTheme, editorFontTheme } from "@/lib/editor/editorThemes";
import { MAX_SQL_EDITOR_LINE_HEIGHT, MIN_SQL_EDITOR_LINE_HEIGHT, SQL_EDITOR_LINE_HEIGHT_CSS_VAR } from "@/lib/editor/sqlEditorLineHeight";
import { orderAiConfigsForDisplay } from "@/lib/ai/aiConfigOrdering";
import { isAiConnectionTestConfigCurrent } from "@/lib/ai/aiConnectionTest";
import { getAiConfigRequiresApiKey, isAiConfigMissingRequiredApiKey } from "@/lib/ai/aiConfigCandidates";
import { aiTestErrorPresentationOf } from "@/lib/ai/aiErrorPresentation";
import { formatAiInlineMarkdownFragment, handleAiMarkdownLinkClick } from "@/lib/ai/aiMarkdown";
import { MAX_AGENT_TURNS_DEFAULT, MAX_AGENT_TURNS_MAX, MAX_AGENT_TURNS_MIN, maxAgentTurnsOutOfRange, normalizeMaxAgentTurns } from "@/lib/ai/maxAgentTurns";
import type { DriverStoreTab } from "@/lib/connection/agentDriverInstallHint";
import ThemeCustomizerDialog from "./ThemeCustomizerDialog.vue";
import DataGridTypeColorSchemeDialog from "@/components/grid/DataGridTypeColorSchemeDialog.vue";
import { DATA_GRID_TYPE_COLOR_SCHEME_AUTO_ID, cloneDataGridTypeColorSchemes, type DataGridThemeTypeColorSchemeIds, type DataGridTypeColorScheme } from "@/lib/dataGrid/dataGridTypeColorScheme";
import TunnelProfileManager from "@/components/connection/TunnelProfileManager.vue";
import CloudSyncSelectionDialog from "@/components/editor/CloudSyncSelectionDialog.vue";
import DangerConfirmDialog from "./DangerConfirmDialog.vue";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { useTheme } from "@/composables/useTheme";
import { copyToClipboard, readTextFromClipboard } from "@/lib/common/clipboard";
import { importClipboardApiKeyAfterConfirmation, type AiConfigDeepLinkDraft } from "@/lib/ai/aiConfigDeepLink";
import { clearDebugLogs as clearStoredDebugLogs, downloadDebugLogs, getDebugLogBundleText } from "@/lib/backend/debugLog";
import {
  aiTestConnection,
  aiListModels,
  loadCcSwitchAiConfigs,
  loadMagpieAiConfigs,
  checkMcpServerStatus,
  checkMcpKeychainAccess,
  authorizeMcpKeychain,
  installMcpServer,
  installNativeMcpServer,
  uninstallMcpServer,
  uninstallNpmMcpServer,
  loadMcpHttpServerSettings,
  saveMcpHttpServerSettings,
  mcpHttpServerStatus,
  rotateMcpHttpServerToken,
  loadWebMcpHttpStatus,
  saveWebMcpHttpSettings,
  rotateWebMcpToken,
  forgetSnippetSavedToken,
  forgetSnippetSavedPassphrase,
  forgetWebdavSyncSecretsPassphrase,
  forgetWebdavSavedPassword,
  getAppSupportInfo,
  checkBackgroundImage,
  cloudSyncLocalCatalog,
  localBackupExport,
  localBackupImport,
  localBackupInspect,
  clearBackgroundImage,
  saveBackgroundImage,
  loadMaxAgentTurns,
  saveMaxAgentTurns,
  loadWebSearchConfig,
  saveWebSearchConfig,
  setShortcutRecording,
  loadMaxRetries,
  saveMaxRetries,
  loadSqlFileUploadMaxBytes,
  saveSqlFileUploadMaxMb,
  saveWebdavSyncSecretsPreference,
  saveWebdavSavedPassword,
  saveSnippetSavedToken,
  saveSnippetSavedPassphrase,
  saveSnippetSyncId,
  initializeSnippetSyncId,
  retrySnippetLegacyCleanup,
  snippetSyncDownload,
  snippetSyncInspect,
  snippetSyncSettings,
  snippetSyncTest,
  snippetSyncUpload,
  snippetPassphraseStatus,
  snippetTokenStatus,
  webdavPasswordStatus,
  webdavSyncDownload,
  webdavSyncInspect,
  webdavSyncSecretsStatus,
  webdavSyncTest,
  relaunchApp,
  webdavSyncUpload,
  forgetS3SavedSecret,
  s3SecretStatus,
  s3SyncDownload,
  s3SyncInspect,
  s3SyncTest,
  s3SyncUpload,
  saveS3SavedSecret,
  listInstalledAgentsLocal,
  listPlugins,
  loadMcpToolCatalog,
  listPluginMcpViews,
  savePluginMcpGrant,
  loadMcpAccessPolicy,
  resetInvalidMcpAccessPolicy,
  setMcpPluginScopeRule,
  listMcpPluginScopes,
  listDatabases as listMcpTreeDatabases,
  mongoListDatabases as mongoListMcpTreeDatabases,
  redisListDatabases as redisListMcpTreeDatabases,
  type AppSupportInfo,
  type McpHttpServerSettings,
  type McpHttpServerStatus,
  type WebMcpHttpStatus,
  type WebMcpHttpSettings,
  type McpServerStatus,
  type McpKeychainAccess,
  type SnippetProvider,
  type SnippetSyncConfig,
  type SyncSelection,
  type SyncSnapshotCatalog,
  type WebDavConfig,
  type S3Config,
} from "@/lib/backend/api";
import type { DesktopSettings } from "@/lib/backend/tauri";
import { prepareManualSnippetSync } from "@/composables/useSnippetAutoUpload";
import {
  MAX_SNIPPET_AUTO_UPLOAD_INTERVAL_MINUTES,
  isSnippetAutoUploadProtected,
  normalizedSnippetAutoUploadInterval,
  readSnippetAutoUploadConfig,
  readSnippetLastSuccessfulUpload,
  readSnippetRemoteContentHash,
  SNIPPET_VERSION_CHANGED_EVENT,
  SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
  SNIPPET_LAST_UPLOAD_CHANGED_EVENT,
  writeSnippetAutoUploadFields,
  readSnippetSyncSecretPreferences,
  writeSnippetSyncSecretPreferences,
  writeSnippetLastSuccessfulUpload,
  writeSnippetAutoUploadSelection,
  withSnippetSyncLock,
} from "@/lib/cloudSync/snippetAutoUploadConfig";
import { createModifierDoubleTapShortcutController } from "@/lib/editor/modifierDoubleTapShortcut";
import { eventToModifierOnlyShortcut, eventToShortcut, tabSwitcherReverseShortcut } from "@/lib/editor/keyboardShortcuts";
import { shortcutRecorderAction } from "@/lib/editor/shortcutRecorder";
import {
  SHORTCUT_DEFINITIONS,
  countShortcutConflictPairs,
  filterShortcutConflictsByVisibleIds,
  findCrossScopeShortcutConflicts,
  findShortcutConflict,
  isReservedShortcut,
  normalizeShortcutSettings,
  shortcutSettingsForPreset,
  type ShortcutPreset,
  resolveCapturedShortcutEdit,
  type ShortcutActionId,
  type ShortcutDefinition,
  type ShortcutScope,
} from "@/lib/editor/shortcutRegistry";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { formatShortcutDisplay, normalizeShortcutSearch } from "@/lib/editor/shortcutDisplay";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { COLUMN_NAME_COPY_SEPARATOR_LABELS, COLUMN_NAME_COPY_SEPARATOR_OPTIONS, isColumnNameCopySeparator, type ColumnNameCopySeparator } from "@/lib/dataGrid/dataGridColumnNameCopy";
import { normalizeSidebarHiddenTablePrefixes } from "@/lib/sidebar/sidebarTableNameDisplay";
import { normalizeExcludedCompletionItems } from "@/lib/editor/excludedCompletions";
import { normalizeRedisKeyTemplates } from "@/lib/redis/redisKeyTemplates";
import { REDIS_DATABASE_DISPLAY_LIMIT_MIN, REDIS_DATABASE_DISPLAY_LIMIT_MAX, REDIS_DATABASE_DISPLAY_LIMIT_OPTIONS } from "@/lib/redis/redisDatabaseAlias";
import { currentStatementFrameRangeTo } from "@/lib/sql/currentStatementFrame";
import { applySnippetRangeSelection } from "@/lib/sql/snippetRangeSelection";
import { currentStatementFrameLayer } from "@/lib/editor/codemirrorCurrentStatementFrameLayer";
import { buildQueryEditorLineNumbersExtension } from "@/lib/editor/queryEditorLineNumbers";
import { normalizeSqlFormatterSettings, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";
import { prepareImportedAiConfigs, validateConfigName, generateId, type AiConfigItem, type ConfigNameValidationResult } from "@/lib/ai/aiConfigList";
import { aiImportSelectableModels, createAiImportDrafts, normalizeAiImportSourceConfigs, selectedAiImportConfigs, type AiImportDraft } from "@/lib/ai/aiImportSelection";
import type { CcSwitchImportSkipped, DeepSeekWebSearchConfig, ExaMcpAuthMode, ExaMcpWebSearchConfig, SearXngWebSearchConfig, TavilyAuthMode, TavilyWebSearchConfig, WebSearchConfig, WebSearchLimits, WebSearchProviderKind, WebSearchToggleMode } from "@/types/ai";
import {
  DEFAULT_DEEPSEEK_ENDPOINT,
  DEFAULT_EXA_MCP_ENDPOINT,
  DEFAULT_SEARXNG_ENDPOINT_PLACEHOLDER,
  DEFAULT_TAVILY_ENDPOINT,
  defaultWebSearchConfig,
  hasSensitiveWebSearchEndpointData,
  isValidWebSearchEndpoint,
  dispatchWebSearchConfigChanged,
  isWebSearchProviderReady,
  reconcileStickyWebSearchPreference,
  resolveWebSearchToggleMode,
} from "@/lib/ai/webSearchConfig";
import { currentExecutableStatementRange, type SqlTextRange } from "@/lib/sql/sqlStatementRanges";
import { executableStatementRangeCacheForDoc, executableStatementRangeStartingAt, type ExecutableStatementRangeCache } from "@/lib/sql/executableStatementRangeCache";
import { EMPTY_TABLE_COLUMN_TEMPLATE_DATA_TYPE, normalizeHiddenCommonColumnNames, parseTableColumnTemplateFields, resolveHiddenCommonColumnNames, TABLE_COLUMN_TEMPLATE_DATABASE_TYPES, tableColumnTemplateRowsToSettings } from "@/lib/table/tableColumnTemplates";
import {
  isModeDependentSubstitutionDatabase,
  normalizeSqlVariableSyntaxOverrides,
  resolveSqlVariableSyntaxToggles,
  SQL_VARIABLE_SYNTAX_DATABASE_TYPES,
  SQL_VARIABLE_SYNTAX_KEYS,
  SQL_VARIABLE_SYNTAX_TOKENS,
  type SqlVariableSyntaxOverrides,
  type SqlVariableSyntaxToggles,
  updateSqlVariableSyntaxToggle,
} from "@/lib/sql/sqlVariableSyntax";
import {
  buildMcpCherryStudioConfig,
  buildMcpCodexConfig,
  buildMcpDeepSeekHarnessConfig,
  buildMcpJsonConfig,
  buildMcpOpenCodeConfig,
  buildMcpPiConfig,
  buildMcpQoderConfig,
  buildMcpTraeConfig,
  buildMcpVsCodeConfig,
  buildMcpWorkBuddyConfig,
  buildMcpAntigravityConfig,
  mcpWebBackendUrl,
  mcpProfileEnv,
  type McpHttpClientTab,
  type McpLaunchConfig,
  preferMcpNativeLaunch,
} from "@/lib/mcp/mcpConfigTemplates";
import { beginMcpStatusRequest, createMcpStatusRefresh, mcpUpdateAvailability, verifiedNativeTarget, windowsMcpTarget } from "@/lib/mcp/mcpUpdateStatus";
import { notifyComponentUpdatesChanged } from "@/lib/updates/componentUpdateEvents";
import { addMcpAllowedToolName, customMcpAllowedToolNames, isMcpPolicyMutationBlocked, mcpExecutionModeFromPolicy, mcpPolicyFieldsForExecutionMode, MCP_PLUGIN_TOOLS_WILDCARD, toggleMcpAllowedToolName, type McpExecutionMode } from "@/lib/mcp/mcpPolicySelection";
import { mergeMcpToolsetSelection, setMcpToolsetEnabled, setMcpToolsEnabled, setMcpCategoryEnabled, type McpCapabilityCategoryId } from "@/lib/mcp/mcpToolCatalog";
import { initialMcpCapabilityBrowserState, type McpCapabilityNavigator } from "@/lib/mcp/mcpCapabilitySearch";
import type { McpAccessPolicy, McpToolCatalog, McpToolCatalogToolset, PluginMcpView } from "@/types/mcpCatalog";
import { pluginMcpContribution } from "@/lib/plugins/pluginMcpMark";
import { openMcpCallHistory } from "@/lib/mcp/mcpCallHistory";
import { getPlatform, isMacOS, isWindows } from "@/lib/backend/platform";
import { combineDataTypeForDatabase, dataTypeLengthInputValue, getDataTypeOptions, getDefaultLengthForType, isDataTypeLengthDisabled, splitDataType } from "@/lib/table/tableStructureEditorState";
import { useToast } from "@/composables/useToast";
import type { ConnectionConfig, InstalledPlugin, DatabaseType, SqlShortcutAction, SqlSnippet } from "@/types/database";
import { getCcSwitchPluginStatus, isCcSwitchPluginAvailable, isMagpieImportAvailable, MAGPIE_IMPORT_MINIMUM_PLUGIN_VERSION } from "@/lib/ai/ccSwitch";
import { uuid } from "@/lib/common/utils";
import { MAX_VSCODE_SNIPPETS_IMPORT_FILE_BYTES, mergeImportedVscodeSnippets, parseVscodeSnippetsFile, readVscodeSnippetsFile, serializeVscodeSnippetsFile, type VscodeSnippetsImportError, type VscodeSnippetsParseResult } from "@/lib/sql/vscodeSnippetsImport";
import { DEFAULT_SQL_SHORTCUT_SELECT_LIMIT } from "@/lib/sql/sqlDialectSelectLimit";
import {
  BUILTIN_SQL_SHORTCUT_COUNT_ID,
  BUILTIN_SQL_SHORTCUT_SELECT_LIMIT_ID,
  canonicalSqlShortcutSql,
  DEFAULT_SQL_SHORTCUTS,
  findSqlShortcutConflicts,
  hasSqlShortcutConflicts as sqlShortcutsHaveConflicts,
  isBuiltinSqlShortcut,
  mergeDefaultSqlShortcuts,
  normalizeSqlShortcutLimit,
  resolveSqlShortcutBody,
  SQL_SHORTCUT_TABLE_TOKEN,
  sqlShortcutDisplaySql,
  sqlShortcutListDisplaySql,
  deriveSqlShortcutDatabaseTypes,
} from "@/lib/sql/sqlShortcutActions";
import { applySqlShortcutBodyToAllSelected, buildSqlShortcutBodiesForSave, clearSqlShortcutFormDatabaseTypes as clearSqlShortcutFormBodies, switchSqlShortcutEditingDatabaseType, toggleSqlShortcutFormDatabaseType, type SqlShortcutFormBodies } from "@/lib/sql/sqlShortcutFormBodies";
import { normalizePreferredTableAlias } from "@/lib/sql/sqlIdentifier";
import { DEFAULT_SQL_SNIPPETS } from "@/lib/sql/sqlCompletion";
import AiProviderLogo from "@/components/icons/AiProviderLogo.vue";
import AppLogo from "@/components/icons/AppLogo.vue";
import ChangelogPanel from "@/components/settings/ChangelogPanel.vue";
import ProductionScopeOverview from "@/components/settings/ProductionScopeOverview.vue";
import WebLoginCaptchaSetting from "@/components/settings/WebLoginCaptchaSetting.vue";
import SettingsTransferPanel from "@/components/settings/SettingsTransferPanel.vue";
import McpInstallPanel from "@/components/settings/McpInstallPanel.vue";
import McpCapabilityBrowser from "@/components/settings/McpCapabilityBrowser.vue";
import McpPluginToolsModeSetting from "@/components/settings/McpPluginToolsModeSetting.vue";
import { editableDatabaseAccess, mergeDatabaseAccess, type McpDatabaseAccess } from "@/lib/mcp/mcpDatabaseAccess";
import McpAccessTree from "@/components/settings/McpAccessTree.vue";
import McpDataMaskingPanel from "@/components/settings/McpDataMaskingPanel.vue";
import DataMaskingStatusStrip from "@/components/settings/DataMaskingStatusStrip.vue";
import { DEFAULT_DATA_MASKING_POLICY, normalizeDataMaskingPolicy, type DataMaskingChannel, type DataMaskingPolicy } from "@/lib/mcp/mcpMasking";
import McpCallSafetyPanel from "@/components/settings/McpCallSafetyPanel.vue";
import McpDefaultAccessPanel from "@/components/settings/McpDefaultAccessPanel.vue";
import McpHttpClientConfigPanel from "@/components/settings/McpHttpClientConfigPanel.vue";
import { buildMcpResourceTree, selectMcpConnections } from "@/lib/mcp/mcpAccessTree";
import ScheduledDatabaseBackupSettings from "@/components/backup/ScheduledDatabaseBackupSettings.vue";
import SqlFormatterSettingsPanel from "./SqlFormatterSettingsPanel.vue";
import { APP_CUSTOM_UI_COLOR_DEFS, APP_THEME_PALETTES, type AppCornerStyle, type AppCustomUiColors, type AppThemeAppearance, type AppThemeMode, type AppThemePalette } from "@/lib/app/appTheme";
import { BACKGROUND_IMAGE_DISPLAY_MODES, BACKGROUND_IMAGE_STORAGE_LIMIT_BYTES, defaultBackgroundImageSettings, normalizeBackgroundImageDisplayMode, type BackgroundImageSettings } from "@/lib/app/appBackgroundImage";
import {
  editorSettingsDraftChanged,
  editorSettingsDraftFromSettings,
  editorSettingsDraftPatchFromSettings,
  editorSettingsPatchFromDraft,
  normalizeCompletionAutoActivationDelayDraft,
  normalizeQueryResultMaxRowsDraft,
  normalizeTableOpenPageSizeDraft,
  shouldConfirmEditorSettingsDialogClose,
  type EditorSettingsDraft,
  type EditorSettingsDraftKey,
  type EditorSettingsImportPatch,
} from "@/lib/settings/editorSettingsDraft";
import { applyEditorSettingsDraftToRefs, type EditorSettingsDraftRefMap } from "@/lib/settings/applyEditorSettingsDraft";
import { pickTransferableDesktopSettings, serializeSettingsTransfer, sortTransferCategories, transferCategoryForKey, type SettingsTransferCategoryId, type SettingsTransferExtras, type TransferableDesktopSettings, type TransferableDesktopSettingsKey } from "@/lib/settings/settingsTransfer";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { usePromptTemplateStore } from "@/stores/promptTemplateStore";
import { useTunnelProfileStore } from "@/stores/tunnelProfileStore";
import { currentLocale, previewLocale, restoreLocalePreview, setLocale, type Locale } from "@/i18n";
import {
  AI_CONVERSATION_FONT_FAMILY_DEFAULT,
  AI_CONVERSATION_FONT_SIZE_DEFAULT,
  AI_CONVERSATION_FONT_SIZE_MAX,
  AI_CONVERSATION_FONT_SIZE_MIN,
  aiConversationFontFamilyForName,
  normalizeAiConversationFontFamily,
  normalizeAiConversationFontFamilyInput,
  normalizeAiConversationFontSize,
} from "@/lib/ai/aiTypography";
import { SETTINGS_SEARCH_DEFINITIONS, TOOLBAR_VISIBILITY_ITEMS, createShortcutSettingsSearchDefinitions, resolveSettingsCategory, resolveSettingsSearchEntries, searchSettings, visibleToolbarVisibilityItems, type SettingsCategory, type SettingsSearchEntry } from "@/lib/settings/settingsSearch";
import { findSettingsSearchHighlightTarget } from "@/lib/settings/settingsSearchHighlight";
import { LOCALE_OPTIONS } from "@/lib/app/localeOptions";
import {
  DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES,
  DEFAULT_WEB_DAV_REMOTE_PATH,
  MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES,
  clearWebDavConfig,
  formatWebDavAutoUploadInterval,
  normalizedWebDavAutoUploadInterval,
  readWebDavLastSuccessfulSync,
  recordWebDavSyncSuccess,
  readSyncMethod,
  WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY,
  WEB_DAV_SYNC_SUCCESS_EVENT,
  readWebDavAutoUploadConfig,
  readWebDavPasswordTargets,
  writeWebDavPasswordTargets,
  webDavSyncTarget,
  writeWebDavAutoUploadFields,
  writeWebDavBackupSelection,
  writeWebDavLastUploadAt,
  writeSyncMethod,
  type SyncMethod,
} from "@/lib/webdav/webdavAutoUploadConfig";
import {
  DEFAULT_S3_OBJECT_KEY,
  S3_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
  S3_FIELD_STORAGE_KEYS,
  S3_LAST_SUCCESSFUL_SYNC_STORAGE_KEY,
  S3_SYNC_SUCCESS_EVENT,
  readS3AutoUploadConfig,
  readS3LastSuccessfulSync,
  recordS3SyncSuccess,
  s3SyncTarget,
  writeS3AutoUploadFields,
  writeS3BackupSelection,
  writeS3LastUploadAt,
} from "@/lib/s3/s3AutoUploadConfig";
import { apiUrl, webPath } from "@/lib/common/webPath";
import { DEFAULT_DATA_GRID_FONT_FAMILY, DEFAULT_UI_FONT_FAMILY, normalizeCustomFontFamilyInput, readableFontFamily, SYSTEM_UI_FONT_FAMILY } from "@/lib/app/appFonts";
import { buildFontFamilyOptions, displayFontFamily, isPresetFontFamily, loadSystemFontNames } from "@/lib/app/fontFamilyOptions";
import { buildAppSupportInfoRows, formatAppSupportInfoForClipboard, formatSupportInfoDesktopEnvironment, type AppSupportInfoLabels } from "@/lib/app/supportInfo";
import { useUiFontFamilyPreview } from "@/composables/useUiFontFamilyPreview";
import { useMeasuredWidth } from "@/composables/useMeasuredWidth";
import { createDelayedPreview } from "@/lib/common/delayedPreview";
import { DateTimePatterns, normalizeSupportedDateTimePattern } from "@/lib/dataGrid/columnFormatter";
import { MAX_RESULT_PAGE_SIZE, MIN_RESULT_PAGE_SIZE } from "@/lib/dataGrid/paginationPageSize";
import { MAX_QUERY_RESULT_MAX_ROWS } from "@/lib/dataGrid/queryResultRowLimit";
import { MAX_EXTERNAL_SQL_EDITOR_FILE_MB, MIN_EXTERNAL_SQL_EDITOR_FILE_MB, clampExternalSqlEditorMaxMbInput } from "@/lib/sql/sqlFileOpen";
import type { PromptTemplate } from "@/types/promptTemplate";
import { GLOBAL_INSTRUCTIONS_MAX, PROMPT_TEMPLATE_CONTENT_MAX, PROMPT_TEMPLATE_NAME_MAX, promptTemplateCharacterCount } from "@/types/promptTemplate";
import { METADATA_CACHE_HARD_MAX_MEMORY_MB, METADATA_CACHE_MIN_MEMORY_MB, normalizeMetadataCacheMemoryMb } from "@/lib/metadata/metadataRuntimeCache";
import { databaseManifestEntry, manifestDatabaseTypes } from "@/lib/database/databaseDriverManifest";
import { buildConnectionGroupIdPathMap, connectionGroupDestinationRows } from "@/lib/sidebar/sidebarLayout";

const { t, locale } = useI18n();
const { toast } = useToast();
const settingsStore = useSettingsStore();
const historyRetention = useHistoryRetentionSetting();
const mcpHistoryRetention = useHistoryRetentionSetting(loadMcpHistoryRetentionLimit, saveMcpHistoryRetentionLimit);
const { draft: editHistoryRetentionLimit, loaded: historyRetentionLoaded, loading: historyRetentionLoading, saving: historyRetentionSaving, loadError: historyRetentionLoadError } = historyRetention;
const { draft: editMcpHistoryRetentionLimit, loaded: mcpHistoryRetentionLoaded, loading: mcpHistoryRetentionLoading, saving: mcpHistoryRetentionSaving, loadError: mcpHistoryRetentionLoadError } = mcpHistoryRetention;
const mcpHistoryCleanupLoading = ref(false);
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const hasSqlServerConnection = computed(() => connectionStore.connections.some((connection) => effectiveDatabaseTypeForConnection(connection) === "sqlserver"));
const savedSqlStore = useSavedSqlStore();
const promptTemplateStore = usePromptTemplateStore();
const tunnelProfileStore = useTunnelProfileStore();
const { isDark, themeMode, themePalette, activeCustomUiColors, cornerStyle, setThemeMode, setThemePalette, previewThemePalette, clearThemePalettePreview, setCustomUiColors, resetCustomUiColors, setCornerStyle } = useTheme();
const { previewUiFontFamily, clearUiFontFamilyPreview } = useUiFontFamilyPreview();
const APPEARANCE_POINTER_PREVIEW_DELAY_MS = 80;
const themePaletteOptionPreview = createDelayedPreview<AppThemePalette>(previewThemePalette, APPEARANCE_POINTER_PREVIEW_DELAY_MS);
const uiFontOptionPreview = createDelayedPreview<string>(previewUiFontFamily, APPEARANCE_POINTER_PREVIEW_DELAY_MS);
const localeOptionPreview = createDelayedPreview<Locale>((value) => void previewLocale(value), APPEARANCE_POINTER_PREVIEW_DELAY_MS);

function updateCustomUiColor(key: keyof AppCustomUiColors, value: string) {
  setCustomUiColors({ ...activeCustomUiColors.value, [key]: value });
}

function onThemePaletteSelect(value: unknown) {
  if (typeof value !== "string") return;
  themePaletteOptionPreview.cancel();
  setThemePalette(value as AppThemePalette);
}

function onThemePaletteOpenChange(open: boolean) {
  if (!open) clearThemePaletteOptionPreview();
}

function scheduleThemePalettePreview(value: AppThemePalette) {
  themePaletteOptionPreview.schedule(value);
}

function previewThemePaletteOption(value: AppThemePalette) {
  themePaletteOptionPreview.runNow(value);
}

function clearThemePaletteOptionPreview() {
  themePaletteOptionPreview.cancel();
  clearThemePalettePreview();
}

function scheduleUiFontOptionPreview(value: string) {
  uiFontOptionPreview.schedule(value);
}

function previewUiFontOption(value: string | undefined) {
  if (value) uiFontOptionPreview.runNow(value);
}

function restoreUiFontFamilyPreview() {
  uiFontOptionPreview.cancel();
  previewUiFontFamily(editUiFontFamily.value);
}

function clearUiFontOptionPreview() {
  uiFontOptionPreview.cancel();
  clearUiFontFamilyPreview();
}

function onUiFontFamilyOpenChange(open: boolean) {
  if (open) {
    void loadSystemFontOptions();
  } else {
    restoreUiFontFamilyPreview();
  }
}

function previewLocaleOption(locale: Locale) {
  localeOptionPreview.runNow(locale);
}

function scheduleLocaleOptionPreview(locale: Locale) {
  localeOptionPreview.schedule(locale);
}

function restoreLocaleOptionPreview() {
  localeOptionPreview.cancel();
  void restoreLocalePreview();
}

function onLocaleOpenChange(open: boolean) {
  if (!open) restoreLocaleOptionPreview();
}

const appThemePaletteOptions = computed((): Array<{ value: AppThemePalette; label: string; previewColor: string }> =>
  APP_THEME_PALETTES.map((palette) => ({
    value: palette.value,
    label: t(palette.labelKey),
    previewColor: palette.previewColor,
  })),
);
const selectedThemePaletteOption = computed(() => appThemePaletteOptions.value.find((option) => option.value === themePalette.value) ?? appThemePaletteOptions.value[0]);
const selectedLocaleOption = computed(() => LOCALE_OPTIONS.find((locale) => locale.value === currentLocale()) ?? LOCALE_OPTIONS[0]);
const appThemeModeOptions = computed(() => [
  { value: "light" as AppThemeMode, label: t("toolbar.themeLight"), icon: Sun },
  { value: "dark" as AppThemeMode, label: t("toolbar.themeDark"), icon: Moon },
  {
    value: "system" as AppThemeMode,
    label: t("toolbar.themeSystem"),
    icon: SunMoon,
  },
]);
const appCornerStyleOptions = computed(() => [
  {
    value: "none" as AppCornerStyle,
    label: t("settings.cornerStyleNone"),
    previewRadius: "0px",
  },
  {
    value: "small" as AppCornerStyle,
    label: t("settings.cornerStyleSmall"),
    previewRadius: "4px",
  },
  {
    value: "large" as AppCornerStyle,
    label: t("settings.cornerStyleLarge"),
    previewRadius: "10px",
  },
]);

const props = defineProps<{
  open?: boolean;
  variant?: "dialog" | "page";
  initialTab?: string;
  initialSection?: string;
  navigationRequestId?: number;
  aiConfigDraft?: AiConfigDeepLinkDraft | null;
  aiConfigRequestId?: number;
  appVersion?: string;
  checkingUpdates?: boolean;
  updatingAllUpdates?: boolean;
  appUpdateAvailable?: boolean;
  appUpdateVersion?: string;
  driverUpdateCount?: number;
  jdbcUpdateAvailable?: boolean;
  mcpUpdateAvailable?: boolean;
  pluginUpdateCount?: number;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  "check-updates": [];
  "update-all": [];
  "open-driver-store": [target?: DriverStoreTab];
  "open-plugin-center": [];
  "open-cc-switch-plugin-center": [];
  "open-mcp-settings": [];
  "open-update-center": [];
  "ai-config-deep-link-handled": [];
  logout: [];
}>();

const hasAnyUpdate = computed(() => Boolean(props.appUpdateAvailable || (props.driverUpdateCount || 0) > 0 || props.jdbcUpdateAvailable || props.mcpUpdateAvailable || (props.pluginUpdateCount || 0) > 0));
/**
 * Text for the DBX tile. "unchecked" and "failed" must not read as up to date:
 * the tile used to claim "已是最新" whenever no verified result existed, which is
 * what #16630 reported next to a changelog that already listed the newer release.
 */
const appUpdateStatus = computed(() =>
  deriveAppUpdateStatus({
    updateAvailable: props.appUpdateAvailable === true,
    latestVersion: props.appUpdateVersion,
    ignoredVersion: settingsStore.editorSettings.ignoredUpdateVersion,
    checkFailed: Boolean(appUpdateCheckError.value),
    // App.vue passes the checked release for both "available" and "up to date"; only
    // a failed or never-run check leaves it empty, and that must not claim up to date.
    hasCheckResult: Boolean(props.appUpdateVersion),
  }),
);
const appUpdateStatusText = computed(() => {
  switch (appUpdateStatus.value) {
    case "available":
      return props.appUpdateVersion || t("settings.updateAvailable");
    case "ignored":
      return t("updates.versionIgnored", { version: props.appUpdateVersion || settingsStore.editorSettings.ignoredUpdateVersion || "" });
    case "failed":
      return appUpdateCheckError.value;
    case "upToDate":
      return t("settings.upToDate");
    default:
      return "";
  }
});
const updateCheckItemKeys = ["app", "drivers", "jdbc", "mcp", "plugins"] as const;
type UpdateCheckItem = (typeof updateCheckItemKeys)[number];
const updateCheckLoading = ref<Record<UpdateCheckItem, boolean>>({ app: false, drivers: false, jdbc: false, mcp: false, plugins: false });
let updateCheckRevealTimers: ReturnType<typeof setTimeout>[] = [];
let updateCheckWasActive = false;

watch(
  () => props.checkingUpdates,
  (checking) => {
    for (const timer of updateCheckRevealTimers) clearTimeout(timer);
    updateCheckRevealTimers = [];
    if (checking) {
      updateCheckWasActive = true;
      for (const key of updateCheckItemKeys) updateCheckLoading.value[key] = true;
      return;
    }
    if (!updateCheckWasActive) return;
    updateCheckWasActive = false;
    updateCheckItemKeys.forEach((key, index) => {
      updateCheckRevealTimers.push(
        setTimeout(() => {
          updateCheckLoading.value[key] = false;
        }, index * 120),
      );
    });
  },
  { immediate: true },
);

onUnmounted(() => {
  for (const timer of updateCheckRevealTimers) clearTimeout(timer);
});

const isSettingsPage = computed(() => props.variant === "page");
const settingsVisible = computed(() => isSettingsPage.value || props.open === true);
const settingsRootComponent = computed(() => (isSettingsPage.value ? "div" : Dialog));
const settingsRootProps = computed(() => (isSettingsPage.value ? {} : { open: props.open === true }));
const settingsRootClass = computed(() => (isSettingsPage.value ? "h-full min-h-0 overflow-hidden bg-background" : ""));
const settingsContentComponent = computed(() => (isSettingsPage.value ? "div" : DialogContent));
const settingsContentClass = computed(() =>
  isSettingsPage.value ? "flex h-full min-h-0 flex-col gap-4 overflow-hidden bg-background p-4" : "h-[min(660px,calc(var(--dbx-viewport-height)-80px))] !max-w-[min(920px,calc(100vw-32px))] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 p-4 sm:!max-w-[min(920px,calc(100vw-48px))]",
);
const settingsTitleComponent = computed(() => (isSettingsPage.value ? "h2" : DialogTitle));

const showUnsavedSettingsCloseConfirm = ref(false);
const pendingMcpCallHistory = ref(false);

function requestMcpCallHistory() {
  pendingMcpCallHistory.value = true;
  requestCloseSettings(false);
}

function finishSettingsClose(nextOpen: boolean) {
  const openHistory = !nextOpen && pendingMcpCallHistory.value;
  pendingMcpCallHistory.value = false;
  if (!nextOpen) mcpPolicyConfirmation.value = null;
  emit("update:open", nextOpen);
  if (openHistory) openMcpCallHistory();
}

function requestCloseSettings(nextOpen: boolean) {
  // Fold a timeout typed immediately before close into the draft so the unsaved
  // prompt can see it. This must not persist: discard drops the draft.
  stageMcpQueryTimeoutDraft();
  if (shouldConfirmEditorSettingsDialogClose(nextOpen, hasChanges())) {
    showUnsavedSettingsCloseConfirm.value = true;
    return;
  }
  finishSettingsClose(nextOpen);
}

function onSettingsRootOpenChange(value: boolean) {
  if (isSettingsPage.value) return;
  requestCloseSettings(value);
}

function closeSettings() {
  requestCloseSettings(false);
}

defineExpose({ requestClose: closeSettings, applySettingsFromShortcut });

function cancelUnsavedSettingsClose() {
  pendingMcpCallHistory.value = false;
  showUnsavedSettingsCloseConfirm.value = false;
}

function discardUnsavedSettingsAndClose() {
  showUnsavedSettingsCloseConfirm.value = false;
  syncMcpPolicyBaseline(mcpPolicyBaseline.value);
  syncDataMaskingPolicyBaseline(dataMaskingPolicyBaseline.value);
  finishSettingsClose(false);
}

interface TableColumnTemplateOverrideRow {
  id: string;
  databaseType: DatabaseType;
  dataType: string;
}

interface TableColumnTemplateGridRow {
  id: string;
  name: string;
  defaultValue: string;
  required: boolean;
  comment: string;
  overrides: TableColumnTemplateOverrideRow[];
}

interface AiEnvRow {
  id: string;
  key: string;
  value: string;
}

interface AiHeaderRow {
  id: string;
  name: string;
  value: string;
}

function tableColumnTemplateRowsFromSettings(lines: readonly string[]): TableColumnTemplateGridRow[] {
  return parseTableColumnTemplateFields([...lines]).map((field) => ({
    id: uuid(),
    name: field.name,
    defaultValue: field.defaultValue ?? "",
    required: !(field.isNullable ?? false),
    comment: field.comment ?? "",
    overrides: Object.entries(field.dataTypesByDatabase).map(([databaseType, dataType]) => ({
      id: uuid(),
      databaseType: databaseType as DatabaseType,
      dataType: dataType === EMPTY_TABLE_COLUMN_TEMPLATE_DATA_TYPE ? "" : dataType,
    })),
  }));
}

function createEmptyTableColumnTemplateRow(): TableColumnTemplateGridRow {
  return {
    id: uuid(),
    name: "",
    defaultValue: "",
    required: true,
    comment: "",
    overrides: [],
  };
}

// Local edit state
const editFontFamily = ref(settingsStore.editorSettings.fontFamily);
const editFontSize = ref(settingsStore.editorSettings.fontSize);
const editSqlLineHeight = ref(settingsStore.editorSettings.sqlLineHeight);
const editAiFontFamily = ref(settingsStore.editorSettings.aiFontFamily);
const editAiFontSize = ref<number | string>(settingsStore.editorSettings.aiFontSize);
const aiTypographySaving = ref(false);
const editTableFontFamily = ref(settingsStore.editorSettings.tableFontFamily);
const editUiFontFamily = ref(settingsStore.editorSettings.uiFontFamily);
const editUiScale = ref(settingsStore.editorSettings.uiScale);
const editFontSmoothing = ref(settingsStore.editorSettings.fontSmoothing);
const editTheme = ref(settingsStore.editorSettings.theme);
const editBackgroundImage = ref<BackgroundImageSettings>(cloneBackgroundImageDraft(settingsStore.editorSettings.backgroundImage));
const backgroundImageTransparencyPercent = computed(() => Math.round((1 - editBackgroundImage.value.opacity) * 100));
const backgroundImageFileMissing = ref(false);
// Set when the draft clears a configured image; the stored copy is only
// deleted once the change is actually applied.
let pendingBackgroundImageCleanup: string | null = null;
const editCustomThemes = ref<CustomTheme[]>([...(settingsStore.editorSettings.customThemes.length > 0 ? settingsStore.editorSettings.customThemes : DEFAULT_CUSTOM_THEMES)]);
const editActiveCustomThemeId = ref(settingsStore.editorSettings.activeCustomThemeId);
const editDataGridTypeColorSchemes = ref<DataGridTypeColorScheme[]>(cloneDataGridTypeColorSchemes(settingsStore.editorSettings.dataGridTypeColorSchemes));
const editActiveDataGridTypeColorSchemeId = ref(settingsStore.editorSettings.activeDataGridTypeColorSchemeId);
const editDataGridThemeTypeColorSchemeIds = ref({ ...settingsStore.editorSettings.dataGridThemeTypeColorSchemeIds });
const showThemeCustomizer = ref(false);
const showDataGridTypeColorScheme = ref(false);
const editExecuteMode = ref(settingsStore.editorSettings.executeMode);
const editDefaultTransactionMode = ref(settingsStore.editorSettings.defaultTransactionMode);
const editKeepExplicitTransactionInAutoCommit = ref(settingsStore.editorSettings.keepExplicitTransactionInAutoCommit);
// 全局连接/查询超时（秒）：与连接编辑对话框「全局」档共用同一落盘字段，查询超时 0 表示不限制（#13233）。
const editGlobalConnectTimeoutSecs = ref(settingsStore.editorSettings.globalConnectTimeoutSecs);
const editGlobalQueryTimeoutSecs = ref(settingsStore.editorSettings.globalQueryTimeoutSecs);
const editGlobalWriteTimeoutSecs = ref(settingsStore.editorSettings.globalWriteTimeoutSecs);
const editGlobalIdleDisconnectSecs = ref(settingsStore.editorSettings.globalIdleDisconnectSecs);
const editGlobalKeepaliveIntervalSecs = ref(settingsStore.editorSettings.globalKeepaliveIntervalSecs);
const editShortcuts = ref(normalizeShortcutSettings(settingsStore.editorSettings.shortcuts));
function translateWithExecuteShortcut(key: string): string {
  return t(key, { shortcut: formatShortcutDisplay(editShortcuts.value.executeSql) });
}
const executeModeLabel = computed(() => t("settings.executeMode"));
const executeModeDescription = computed(() => translateWithExecuteShortcut("settings.executeModeDescription"));
const editExecuteAllOnBlankLine = ref(settingsStore.editorSettings.executeAllOnBlankLine);
const editShowExecutionTargetPicker = ref(settingsStore.editorSettings.showExecutionTargetPicker);
const editShowStatementRunButtons = ref(settingsStore.editorSettings.showStatementRunButtons);
const editLocateCursorOnGutterExecute = ref(settingsStore.editorSettings.locateCursorOnGutterExecute);
const editNotifySlowQueryCompletion = ref(settingsStore.editorSettings.notifySlowQueryCompletion);
const editShowLineNumbers = ref(settingsStore.editorSettings.showLineNumbers);
const editShowStatementEndFoldMarkers = ref(settingsStore.editorSettings.showStatementEndFoldMarkers);
const editShowCurrentStatementFrame = ref(settingsStore.editorSettings.showCurrentStatementFrame);
const editShowInsertValueHints = ref(settingsStore.editorSettings.showInsertValueHints);
const editShowConnectionGroupPath = ref(settingsStore.editorSettings.showConnectionGroupPath);
const editAutoAliasTables = ref(settingsStore.editorSettings.autoAliasTables);
const editPreferredTableAlias = ref(settingsStore.editorSettings.preferredTableAlias);
const preferredTableAliasInvalid = computed(() => Boolean(editPreferredTableAlias.value.trim()) && !normalizePreferredTableAlias(editPreferredTableAlias.value));
const editQualifyColumnCompletions = ref(settingsStore.editorSettings.qualifyColumnCompletions);
const editBatchColumnSelectionIncludeComments = ref(settingsStore.editorSettings.batchColumnSelectionIncludeComments);
const editBatchColumnSelectionEnabled = ref(settingsStore.editorSettings.batchColumnSelectionEnabled);
const editTableCompletionSchemaQualification = ref<SqlTableCompletionSchemaQualification>(settingsStore.editorSettings.tableCompletionSchemaQualification);
const tableCompletionSchemaQualificationDescription = computed(() => {
  const key = {
    never: "settings.tableCompletionSchemaQualificationNeverDescription",
    collision: "settings.tableCompletionSchemaQualificationCollisionDescription",
    always: "settings.tableCompletionSchemaQualificationAlwaysDescription",
  }[editTableCompletionSchemaQualification.value];
  return t(key);
});
const editInsertSpaceAfterCompletion = ref(settingsStore.editorSettings.insertSpaceAfterCompletion);
const editSnippetCompletionSingleLine = ref(settingsStore.editorSettings.snippetCompletionSingleLine);
const editSqlServerSpaceConfirmsCompletion = ref(settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion);
const editFunctionCompletionIncludeParams = ref(settingsStore.editorSettings.functionCompletionIncludeParams);
const editSequenceCompletionEnabled = ref(settingsStore.editorSettings.sequenceCompletionEnabled);
const showSqlServerSpaceConfirmsCompletion = computed(() => hasSqlServerConnection.value || settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion || editSqlServerSpaceConfirmsCompletion.value);
const editSortCompletionColumnsAlphabetically = ref(settingsStore.editorSettings.sortCompletionColumnsAlphabetically);
const editSelectFirstCompletionOnOpen = ref(settingsStore.editorSettings.selectFirstCompletionOnOpen);
const editCompletionAutoActivationDelayMs = ref<string | number>(settingsStore.editorSettings.completionAutoActivationDelayMs);
const editCompletionTriggerMode = ref<SqlCompletionTriggerMode>(settingsStore.editorSettings.completionTriggerMode);
const editCompletionMatchMode = ref<SqlCompletionMatchMode>(settingsStore.editorSettings.completionMatchMode);
const editExcludedCompletionItems = ref(settingsStore.editorSettings.excludedCompletionItems.join("\n"));
const completionMatchModeDescription = computed(() => {
  const key = {
    contains: "settings.completionMatchModeContainsDescription",
    fuzzy: "settings.completionMatchModeFuzzyDescription",
  }[editCompletionMatchMode.value];
  return t(key);
});
const completionTriggerModeDescription = computed(() => {
  const key = {
    manual: "settings.completionTriggerModeManualDescription",
    "require-prefix": "settings.completionTriggerModeRequirePrefixDescription",
    positional: "settings.completionTriggerModePositionalDescription",
  }[editCompletionTriggerMode.value];
  return t(key, { shortcut: formatShortcutDisplay(editShortcuts.value.triggerCompletion) });
});
const editWordWrap = ref(settingsStore.editorSettings.wordWrap);
const editShowWhitespace = ref(settingsStore.editorSettings.showWhitespace);
const editDdlOpenMode = ref<EditorSettings["ddlOpenMode"]>(settingsStore.editorSettings.ddlOpenMode);
const editDdlDisplayMode = ref<EditorSettings["ddlDisplayMode"]>(settingsStore.editorSettings.ddlDisplayMode);
const editVimModeEnabled = ref(settingsStore.editorSettings.vimModeEnabled);
const editCaretBrowsingEnabled = ref(settingsStore.editorSettings.caretBrowsingEnabled);
const editDoubleClickStringSelectionMode = ref<EditorSettings["doubleClickStringSelectionMode"]>(settingsStore.editorSettings.doubleClickStringSelectionMode);
const editAutoCloseBrackets = ref(settingsStore.editorSettings.autoCloseBrackets);
const editRestoreSqlFromSourcePasteEnabled = ref(settingsStore.editorSettings.restoreSqlFromSourcePasteEnabled);
const editSqlSemanticDiagnosticsMode = ref<SqlSemanticDiagnosticsMode>(settingsStore.editorSettings.sqlSemanticDiagnosticsMode);
const editSqlDiagnostics = computed(() => sqlDiagnosticsPolicy(editSqlSemanticDiagnosticsMode.value));
const editConfirmDangerousSqlExecution = ref(settingsStore.editorSettings.confirmDangerousSqlExecution);
const editBlockDdlExecution = ref(settingsStore.editorSettings.confirmDangerousSqlExecution && settingsStore.editorSettings.blockDdlExecution);
const editContinueOnErrorOnBatch = ref(settingsStore.editorSettings.continueOnErrorOnBatch);
const editConfirmUnsavedSqlClose = ref(settingsStore.editorSettings.confirmUnsavedSqlClose);
const editAppCloseUnsavedTabsMode = ref<AppCloseUnsavedTabsMode>(settingsStore.editorSettings.appCloseUnsavedTabsMode);
const editSavedSqlOpenTargetMode = ref<SavedSqlOpenTargetMode>(settingsStore.editorSettings.savedSqlOpenTargetMode);
const editAiSqlApplyTargetMode = ref<AiSqlApplyTargetMode>(settingsStore.editorSettings.aiSqlApplyTargetMode);
const editWelcomePageMode = ref<WelcomePageMode>(settingsStore.editorSettings.welcomePageMode);
const editAppLayout = ref(settingsStore.editorSettings.appLayout);
const editWebLogoPosition = ref<WebLogoPosition>(settingsStore.editorSettings.webLogoPosition);
const editWindowControlsStyle = ref<WindowControlsStyle>(settingsStore.editorSettings.windowControlsStyle);
const editDisconnectConnectionsOnExit = ref(settingsStore.editorSettings.disconnectConnectionsOnExit);
const editTabLayout = ref(settingsStore.editorSettings.tabLayout);
const editTabWrapMaxRows = ref(settingsStore.editorSettings.tabWrapMaxRows);
const editCrossWindowTabDragPreviewEnabled = ref(settingsStore.editorSettings.crossWindowTabDragPreviewEnabled);
const editTabPlacement = ref<TabPlacement>(settingsStore.editorSettings.tabPlacement);
const editQueryResultsOnRight = ref(settingsStore.editorSettings.queryResultsOnRight);
const editColorizeConnectionSidebar = ref(settingsStore.editorSettings.colorizeConnectionSidebar);
const editColorizeConnectionTabs = ref(settingsStore.editorSettings.colorizeConnectionTabs);
const editColorizeConnectionTabsScope = ref<ConnectionTabColorScope>(settingsStore.editorSettings.colorizeConnectionTabsScope);
const editTabGroupMode = ref<TabGroupMode>(settingsStore.editorSettings.tabGroupMode);
const editTabSortMode = ref<TabSortMode>(settingsStore.editorSettings.tabSortMode);
const editTabMaxWidth = ref<number>(settingsStore.editorSettings.tabMaxWidth);
const editTabDoubleClickAction = ref<EditorSettings["tabDoubleClickAction"]>(settingsStore.editorSettings.tabDoubleClickAction);
const editTabGroupRows = ref<TabGroupRowMode>(settingsStore.editorSettings.tabGroupRows);
const editMainWindowTitle = ref(settingsStore.editorSettings.mainWindowTitle);
const editTabGroupFollowsSidebar = ref(settingsStore.editorSettings.tabGroupFollowsSidebar);
const editAllowSmallMainWindow = ref(settingsStore.editorSettings.allowSmallMainWindow);
const editLinuxFloatingFrameEnabled = ref(settingsStore.desktopSettings.linux_floating_frame_enabled ?? true);
const LINUX_FLOATING_FRAME_UNAVAILABLE_KEYS: Record<string, string> = {
  dmabuf_disabled: "settings.linuxFloatingFrameUnavailableDmabuf",
  no_compositing: "settings.linuxFloatingFrameUnavailableNoCompositing",
  env_disabled: "settings.linuxFloatingFrameUnavailableEnvDisabled",
  unsupported_session: "settings.linuxFloatingFrameUnavailableUnsupportedSession",
};
const linuxFloatingFrameUnavailableHint = computed(() => {
  if (isWeb || getPlatform() !== "linux") return null;
  const reason = (window as unknown as { __DBX_LINUX_FLOATING_UNAVAILABLE__?: string }).__DBX_LINUX_FLOATING_UNAVAILABLE__;
  const key = reason ? LINUX_FLOATING_FRAME_UNAVAILABLE_KEYS[reason] : undefined;
  return key ? t(key) : null;
});
const editShowTrayIcon = ref(settingsStore.desktopSettings.show_tray_icon);
const editMinimizeToTrayOnStart = ref(settingsStore.desktopSettings.minimize_to_tray_on_start);
const editQuitOnClose = ref(settingsStore.desktopSettings.quit_on_close);
const desktopCloseBehaviorResetPending = ref(false);
const editIconTheme = ref<DesktopIconTheme>(settingsStore.desktopSettings.icon_theme);
const editDebugLoggingEnabled = ref(settingsStore.desktopSettings.debug_logging_enabled);
const editMetadataCacheMaxMemoryMb = ref(settingsStore.desktopSettings.metadata_cache_max_memory_mb);
const editDuckDbWorkerProcessIsolation = ref(settingsStore.desktopSettings.duckdb_worker_process_isolation);
const editDuckDbWorkerMaxProcesses = ref(settingsStore.desktopSettings.duckdb_worker_max_processes);
const startupDuckDbWorkerProcessIsolation = ref(settingsStore.desktopSettings.duckdb_worker_process_isolation);
const startupDuckDbWorkerMaxProcesses = ref(settingsStore.desktopSettings.duckdb_worker_max_processes);
const duckDbWorkerStartupCaptured = ref(false);
const duckDbRestarting = ref(false);
const editSidebarTablePageSize = ref(settingsStore.desktopSettings.sidebar_table_page_size ?? DEFAULT_SIDEBAR_TABLE_PAGE_SIZE);
const debugLogCopied = ref(false);
const debugLogDownloaded = ref(false);
const editShowColumnCommentsInHeader = ref(settingsStore.editorSettings.showColumnCommentsInHeader);
const editDataGridColumnCommentsInInfoArea = ref(settingsStore.editorSettings.dataGridColumnCommentsInInfoArea);
const editShowColumnTypesInHeader = ref(settingsStore.editorSettings.showColumnTypesInHeader);
const editShowColumnHeaderTooltips = ref(settingsStore.editorSettings.showColumnHeaderTooltips);
const editShowResultSourceDatabase = ref(settingsStore.editorSettings.showResultSourceDatabase);
const editResultTabNamingMode = ref<ResultTabNamingMode>(settingsStore.editorSettings.resultTabNamingMode);
const editResultTabPreferComments = ref(settingsStore.editorSettings.resultTabPreferComments);
const editDataGridShowTransposeFieldMetadata = ref(settingsStore.editorSettings.dataGridShowTransposeFieldMetadata);
const editDataGridTransposeMetadataInInfoColumn = ref(settingsStore.editorSettings.dataGridTransposeMetadataInInfoColumn);
const editColorizeDataGridCellTypes = ref(settingsStore.editorSettings.colorizeDataGridCellTypes);
const editShowIndexIndicatorsInHeader = ref(settingsStore.editorSettings.showIndexIndicatorsInHeader);
const editCompactColumnHeaderActions = ref(settingsStore.editorSettings.compactColumnHeaderActions);
const editQueryResultHeaderClickOpensFilter = ref(settingsStore.editorSettings.queryResultHeaderClickOpensFilter);
const editHideColumnHeaderActions = ref(settingsStore.editorSettings.hideColumnHeaderActions);
const editDataGridQuickEntry = ref(settingsStore.editorSettings.dataGridQuickEntry);
const editDataGridFilterEditorView = ref<DataGridFilterEditorView>(settingsStore.editorSettings.dataGridFilterEditorView);
const editDataGridToolbarLayout = ref<DataGridToolbarLayout>(settingsStore.editorSettings.dataGridToolbarLayout);
const editDataGridKeepFilterEditorExpanded = ref(settingsStore.editorSettings.dataGridKeepFilterEditorExpanded);
const editDataGridOrderByVisible = ref(settingsStore.editorSettings.dataGridOrderByVisible);
const editDataGridWhereRatio = ref(settingsStore.editorSettings.dataGridWhereRatio);
const dataGridFilterViewPreviewExpanded = ref(true);
const editDataGridTextFilterPanelHeight = ref(settingsStore.editorSettings.dataGridTextFilterPanelHeight);
const editDefaultAutoKeepResults = ref(settingsStore.editorSettings.defaultAutoKeepResults);
const editPinResultTabOnClick = ref(settingsStore.editorSettings.pinResultTabOnClick);
const editNonTabularOutput = ref<NonTabularOutput>(settingsStore.editorSettings.nonTabularOutput);
const editMultiStatementDefaultView = ref<MultiStatementDefaultView>(settingsStore.editorSettings.multiStatementDefaultView);
const editDefaultExplainView = ref<DefaultExplainView>(settingsStore.editorSettings.defaultExplainView);
const editDataGridAutoTransposeSingleRow = ref(settingsStore.editorSettings.dataGridAutoTransposeSingleRow);
const editDataGridAutoLoadTableText = ref(settingsStore.editorSettings.dataGridAutoLoadTableText);
const editDataGridCellDetailButtonVisible = ref(settingsStore.editorSettings.dataGridCellDetailButtonVisible);
const editDataGridCellDetailDialogDefault = ref(settingsStore.editorSettings.dataGridCellDetailDialogDefault);
const editDataGridSqlPreviewDialogDefault = ref(settingsStore.editorSettings.dataGridSqlPreviewDialogDefault);
const editDataGridCrosshairHighlight = ref(settingsStore.editorSettings.dataGridCrosshairHighlight);
const editDataGridCrosshairRowBg = ref(settingsStore.editorSettings.dataGridCrosshairRowBg);
const editDataGridCrosshairColBg = ref(settingsStore.editorSettings.dataGridCrosshairColBg);
const editDataGridPrimaryKeyColumnColorEnabled = ref(settingsStore.editorSettings.dataGridPrimaryKeyColumnColorEnabled);
const editDataGridPrimaryKeyColumnColor = ref(settingsStore.editorSettings.dataGridPrimaryKeyColumnColor);
const editDataGridNotNullColumnColorEnabled = ref(settingsStore.editorSettings.dataGridNotNullColumnColorEnabled);
const editDataGridNotNullColumnColor = ref(settingsStore.editorSettings.dataGridNotNullColumnColor);
const editDataGridRowPadding = ref(settingsStore.editorSettings.dataGridRowPadding);
const editDataGridConnectionColors = ref(settingsStore.editorSettings.dataGridConnectionColors);
const editDataGridStripedRows = ref(settingsStore.editorSettings.dataGridStripedRows);
const editDataGridZebraRowBg = ref(settingsStore.editorSettings.dataGridZebraRowBg);
const editDataGridResultBackground = ref(settingsStore.editorSettings.dataGridResultBackground);
const editPageSize = ref(settingsStore.editorSettings.pageSize);
const editTableOpenPageSize = ref(settingsStore.editorSettings.tableOpenPageSize);
const editTableOpenSortMode = ref(settingsStore.editorSettings.tableOpenSortMode);
const editTableDatabaseSortDirection = ref(settingsStore.editorSettings.tableDatabaseSortDirection);
const editTableLocalSortDirection = ref(settingsStore.editorSettings.tableLocalSortDirection);
const editQueryResultMaxRowsEnabled = ref(settingsStore.editorSettings.queryResultMaxRowsEnabled);
const editQueryResultMaxRows = ref(settingsStore.editorSettings.queryResultMaxRows);
const editExternalSqlEditorMaxMb = ref(settingsStore.editorSettings.externalSqlEditorMaxMb);
const editInfiniteScroll = ref(settingsStore.editorSettings.infiniteScroll);
const editRegexMaxMatchCount = ref(settingsStore.editorSettings.regexMaxMatchCount);
const editAutoCalculateTotalRows = ref(settingsStore.editorSettings.autoCalculateTotalRows);
const editFlatteningMultiLineText = ref(settingsStore.editorSettings.flatteningMultiLineText);
const editDataGridShowWhitespace = ref(settingsStore.editorSettings.dataGridShowWhitespace);
const editModelGenerationTemplates = ref(settingsStore.editorSettings.modelGenerationTemplates.map((template) => ({ ...template })));
const editHideCommonColumns = ref(settingsStore.editorSettings.hideCommonColumns);
const editHiddenCommonColumnNames = ref(settingsStore.editorSettings.hiddenCommonColumnNames?.join("\n") ?? null);
const editTableColumnTemplateRows = ref<TableColumnTemplateGridRow[]>(tableColumnTemplateRowsFromSettings(settingsStore.editorSettings.tableColumnTemplateFields));
const editTableColumnTemplateDatabaseType = ref<DatabaseType>(TABLE_COLUMN_TEMPLATE_DATABASE_TYPES[0] ?? "mysql");
const editSqlVariableSubstitutionEnabled = ref(settingsStore.editorSettings.sqlVariableSubstitutionEnabled);
const editSqlVariableSyntaxOverrides = ref<SqlVariableSyntaxOverrides>(normalizeSqlVariableSyntaxOverrides(settingsStore.editorSettings.sqlVariableSyntaxOverrides));
const editSqlVariableSyntaxDatabaseType = ref<DatabaseType>(SQL_VARIABLE_SYNTAX_DATABASE_TYPES[0] ?? "mysql");

function updateTableOpenPageSizeDraft(value: string | number) {
  editTableOpenPageSize.value = normalizeTableOpenPageSizeDraft(value);
}

function commitCompletionAutoActivationDelayInput() {
  editCompletionAutoActivationDelayMs.value = normalizeCompletionAutoActivationDelayDraft(editCompletionAutoActivationDelayMs.value);
}

function updatePageSizeDraft(value: string | number) {
  editPageSize.value = normalizeTableOpenPageSizeDraft(value);
}

function updateQueryResultMaxRowsInput(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const parsed = Number(input.value);
  if (!Number.isFinite(parsed) || parsed > MAX_QUERY_RESULT_MAX_ROWS) {
    input.value = String(editQueryResultMaxRows.value);
    return;
  }
  const normalized = normalizeQueryResultMaxRowsDraft(input.value);
  if (input.value !== String(normalized)) input.value = String(normalized);
  editQueryResultMaxRows.value = normalized;
}

function updateExternalSqlEditorMaxMbInput(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const parsed = Number(input.value);
  if (!Number.isFinite(parsed) || parsed > MAX_EXTERNAL_SQL_EDITOR_FILE_MB) {
    input.value = String(editExternalSqlEditorMaxMb.value);
    return;
  }
  const normalized = clampExternalSqlEditorMaxMbInput(input.value);
  if (input.value !== String(normalized)) input.value = String(normalized);
  editExternalSqlEditorMaxMb.value = normalized;
}

const currentSqlVariableSyntaxCompatibilityMode = computed<string | undefined>(() => {
  const dbType = editSqlVariableSyntaxDatabaseType.value;
  if (!isModeDependentSubstitutionDatabase(dbType)) return undefined;

  const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
  if (activeTab?.connectionId) {
    const activeConn = connectionStore.getConfig(activeTab.connectionId);
    const connDbType = activeConn ? (effectiveDatabaseTypeForConnection(activeConn) ?? activeConn.db_type) : undefined;
    if (connDbType === dbType) {
      if (dbType === "opengauss" || dbType === "gaussdb") {
        return connectionStore.databaseCompatibilityMode(activeTab.connectionId, activeTab.database || activeConn?.database);
      }
      if (dbType === "kingbase") {
        return activeConn?.database_info?.compatibilityMode;
      }
    }
  }

  if (connectionStore.activeConnectionId) {
    const activeConn = connectionStore.getConfig(connectionStore.activeConnectionId);
    const connDbType = activeConn ? (effectiveDatabaseTypeForConnection(activeConn) ?? activeConn.db_type) : undefined;
    if (activeConn && connDbType === dbType) {
      if (dbType === "opengauss" || dbType === "gaussdb") {
        return connectionStore.databaseCompatibilityMode(activeConn.id, activeConn.database);
      }
      if (dbType === "kingbase") {
        return activeConn.database_info?.compatibilityMode;
      }
    }
  }

  const conn = connectionStore.connections.find((c) => (effectiveDatabaseTypeForConnection(c) ?? c.db_type) === dbType);
  if (conn) {
    if (dbType === "opengauss" || dbType === "gaussdb") {
      return connectionStore.databaseCompatibilityMode(conn.id, conn.database);
    }
    if (dbType === "kingbase") {
      return conn.database_info?.compatibilityMode;
    }
  }

  return undefined;
});

function sqlVariableSyntaxToggle(key: keyof SqlVariableSyntaxToggles): boolean {
  return resolveSqlVariableSyntaxToggles(editSqlVariableSyntaxOverrides.value, editSqlVariableSyntaxDatabaseType.value, true, currentSqlVariableSyntaxCompatibilityMode.value)[key];
}

function setSqlVariableSyntaxToggle(key: keyof SqlVariableSyntaxToggles, value: boolean) {
  editSqlVariableSyntaxOverrides.value = updateSqlVariableSyntaxToggle(editSqlVariableSyntaxOverrides.value, editSqlVariableSyntaxDatabaseType.value, key, value, currentSqlVariableSyntaxCompatibilityMode.value);
}
const tableColumnTemplateSectionRef = ref<HTMLElement | null>(null);
const draggedTableColumnTemplateRowId = ref<string | null>(null);
let tableColumnTemplatePointerDragCleanup: (() => void) | null = null;
const editSqlFormatter = ref<SqlFormatterSettings>(normalizeSqlFormatterSettings(settingsStore.editorSettings.sqlFormatter));
const sqlFormatterConfigValid = ref(true);
const editingShortcutId = ref<ShortcutActionId | null>(null);
const modifierDoubleTapRecorder = createModifierDoubleTapShortcutController();
watch(editingShortcutId, () => modifierDoubleTapRecorder.reset(), { flush: "sync" });
const editSidebarActivation = ref(settingsStore.editorSettings.sidebarActivation);
const editSidebarColumnDoubleClickAction = ref(settingsStore.editorSettings.sidebarColumnDoubleClickAction);
const editSidebarObjectDisplay = ref(settingsStore.editorSettings.sidebarObjectDisplay);
const editSidebarSimpleHideIndexes = ref(settingsStore.editorSettings.sidebarSimpleHideIndexes);
const sidebarObjectDisplayHelp = ref<"grouped" | "simple" | null>(null);
const dataTabReuseModeHelp = ref<DataTabReuseMode | null>(null);
const editRoutineSourceOpenMode = ref(settingsStore.editorSettings.routineSourceOpenMode);
const editSidebarTableSearchEnabled = ref(settingsStore.editorSettings.sidebarTableSearchEnabled);
const editSidebarSearchOpenedDatabasesOnly = ref(settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly);
const editSearchHistoryEnabled = ref(settingsStore.editorSettings.searchHistoryEnabled);
const editAutoSelectActiveSidebarNode = ref(settingsStore.editorSettings.autoSelectActiveSidebarNode);
const editSidebarPinDefaultDatabase = ref(settingsStore.editorSettings.sidebarPinDefaultDatabase);
const editSidebarBrowseObjectsOnDatabaseActivation = ref(settingsStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation);
const editSidebarAutoExpandOnDatabaseActivation = ref(settingsStore.editorSettings.sidebarAutoExpandOnDatabaseActivation);
const editSidebarPreloadSqlServerLinkedServers = ref(settingsStore.editorSettings.sidebarPreloadSqlServerLinkedServers);
const editSidebarTableDoubleClickAction = ref(settingsStore.editorSettings.sidebarTableDoubleClickAction);
const editOpenTabsRestoreMode = ref<OpenTabsRestoreMode>(settingsStore.editorSettings.openTabsRestoreMode);
const editAutoReloadRestoredDataTabsOnOpen = ref(settingsStore.editorSettings.autoReloadRestoredDataTabsOnOpen);
const editDisconnectTabHandlingMode = ref<DisconnectTabHandlingMode>(settingsStore.editorSettings.disconnectTabHandlingMode);
const editDeleteConnectionTabHandlingMode = ref<DeleteConnectionTabHandlingMode>(settingsStore.editorSettings.deleteConnectionTabHandlingMode);
const editRememberConnectionDatabaseOnDelete = ref(settingsStore.editorSettings.rememberConnectionDatabaseOnDelete);
const editDeepLinkConnectionConfirmMode = ref<DeepLinkConnectionConfirmMode>(settingsStore.editorSettings.deepLinkConnectionConfirmMode);
const editDuplicateTabTitleMode = ref<DuplicateTabTitleMode>(settingsStore.editorSettings.duplicateTabTitleMode);
const editConnectionTabTitleFormat = ref<ConnectionTabTitleFormat>(settingsStore.editorSettings.connectionTabTitleFormat);
// 「记住的连接名 → 数据库」是累积数据而非偏好设置，不进弹窗草稿；这里直接读写 store，
// 让清除操作立即生效，不受弹窗的保存/取消影响。
const rememberedConnectionDatabaseCount = computed(() => Object.keys(settingsStore.editorSettings.rememberedConnectionDatabases).length);

function clearRememberedConnectionDatabases() {
  settingsStore.clearRememberedConnectionDatabases();
}
const editDataTabReuseMode = ref<DataTabReuseMode>(settingsStore.editorSettings.dataTabReuseMode);
const editOpenDataTabsNextToActive = ref(settingsStore.editorSettings.openDataTabsNextToActive);
const editOpenTablesInDetachedWindow = ref(settingsStore.editorSettings.openTablesInDetachedWindow);
const editPrefillNewQueryWithSelect = ref(settingsStore.editorSettings.prefillNewQueryWithSelect);
const editOpenQueryOnConnectionOpen = ref(settingsStore.editorSettings.openQueryOnConnectionOpen);
const editGenerateSqlIncludeDatabaseName = ref(settingsStore.editorSettings.generateSqlIncludeDatabaseName);
const editGenerateSqlQuoteIdentifiers = ref(settingsStore.editorSettings.generateSqlQuoteIdentifiers);
const editFormatSqlOnSqlFileSave = ref(settingsStore.editorSettings.formatSqlOnSqlFileSave);
const editShowTableDdlHoverPreview = ref(settingsStore.editorSettings.showTableDdlHoverPreview);
const editTableHoverLookupMode = ref<TableHoverLookupMode>(settingsStore.editorSettings.tableHoverLookupMode);
const tableHoverLookupModeDescription = computed(() => {
  const key = {
    current: "settings.tableHoverLookupModeCurrentDescription",
    fallback: "settings.tableHoverLookupModeFallbackDescription",
    always: "settings.tableHoverLookupModeAlwaysDescription",
  }[editTableHoverLookupMode.value];
  return t(key);
});
const editClickTableNavigationTarget = ref<ClickTableNavigationTarget>(settingsStore.editorSettings.clickTableNavigationTarget);
const editObjectBrowserAutoOpenDetailPanel = ref(settingsStore.editorSettings.objectBrowserAutoOpenDetailPanel);
const editAutoUpdateApp = ref(settingsStore.editorSettings.autoUpdateApp);
const editDriverUpdateNotificationsEnabled = ref(settingsStore.editorSettings.driverUpdateNotificationsEnabled);
const editAutoUpdateDrivers = ref(settingsStore.editorSettings.autoUpdateDrivers);
const editAutoUpdateJdbc = ref(settingsStore.editorSettings.autoUpdateJdbc);
const editAutoUpdateMcp = ref(settingsStore.editorSettings.autoUpdateMcp);
const editAutoUpdatePlugins = ref(settingsStore.editorSettings.autoUpdatePlugins);
const editSidebarHiddenTablePrefixes = ref(settingsStore.editorSettings.sidebarHiddenTablePrefixes.join("\n"));
const editSidebarCopyTableNameSeparator = ref<ColumnNameCopySeparator>(settingsStore.editorSettings.sidebarCopyTableNameSeparator);
const editSidebarCopyTableNameIncludeSchema = ref(settingsStore.editorSettings.sidebarCopyTableNameIncludeSchema);
const editRedisKeyTemplates = ref(normalizeRedisKeyTemplates(settingsStore.editorSettings.redisKeyTemplates).join("\n"));
const editRedisDatabaseDisplayLimit = ref(settingsStore.editorSettings.redisDatabaseDisplayLimit);
const editSidebarObjectInfoMode = ref<SidebarObjectInfoMode>(settingsStore.editorSettings.sidebarObjectInfoMode);
const editSidebarAllowHorizontalScroll = ref(settingsStore.editorSettings.sidebarAllowHorizontalScroll);
const editSidebarShowConnectionEndpoints = ref(settingsStore.editorSettings.sidebarShowConnectionEndpoints);
const editSidebarShowGroupConnectionCounts = ref(settingsStore.editorSettings.sidebarShowGroupConnectionCounts);
const editSidebarEmacsNavigation = ref(settingsStore.editorSettings.sidebarEmacsNavigation);
const editSidebarShowPinnedObjects = ref(settingsStore.editorSettings.sidebarShowPinnedObjects);
const editSidebarHoverEnabled = ref(settingsStore.editorSettings.sidebarHoverEnabled);
const editSidebarHoverDelay = ref(settingsStore.editorSettings.sidebarHoverDelay);
const editHoverTooltipDelayMs = ref(settingsStore.editorSettings.hoverTooltipDelayMs);
const editSidebarShowTooltips = ref(settingsStore.editorSettings.sidebarShowTooltips);
const editSidebarIndent = ref(settingsStore.editorSettings.sidebarIndent);
const editSidebarFontSize = ref(settingsStore.editorSettings.sidebarFontSize);
const editSidebarDensity = ref<SidebarDensity>(settingsStore.editorSettings.sidebarDensity);
const editSidebarConnectionIconStyle = ref<SidebarConnectionIconStyle>(settingsStore.editorSettings.sidebarConnectionIconStyle);
const editExportBatchSize = ref(settingsStore.editorSettings.exportBatchSize);
const editPreferredExportPath = ref(settingsStore.editorSettings.preferredExportPath);
const editDamengClientBinDir = ref(settingsStore.editorSettings.damengClientBinDir);
const editAutoOpenExportFolder = ref(settingsStore.editorSettings.autoOpenExportFolder);
const editApplyColumnFormattersOnExport = ref(settingsStore.editorSettings.applyColumnFormattersOnExport);
const editCsvWithoutBom = ref(settingsStore.editorSettings.csvWithoutBom);
const editCsvLongIntegerAsText = ref(settingsStore.editorSettings.csvLongIntegerAsText);
const editCsvQuoteMode = ref<CsvQuoteMode>(settingsStore.editorSettings.csvQuoteMode);
const editCsvNullMode = ref<CsvNullMode>(settingsStore.editorSettings.csvNullMode);
const editQueryResultExportFileNameSource = ref<QueryResultExportFileNameSource>(settingsStore.editorSettings.queryResultExportFileNameSource);
const editGlobalNumberGrouping = ref(settingsStore.editorSettings.globalNumberGrouping);
const editGlobalDateTimeDisplayFormat = ref(settingsStore.editorSettings.globalDateTimeDisplayFormat);
const editGlobalDateTimeExportFormat = ref(settingsStore.editorSettings.globalDateTimeExportFormat);
const editGlobalDateTimeImportFormat = ref(settingsStore.editorSettings.globalDateTimeImportFormat);
/** Empty first option restores default (raw/auto); avoids using tab-wide "reset defaults". */
const globalDateTimeFormatOptions = ["", ...DateTimePatterns];
function globalDateTimeRawFormatLabel(option: string): string {
  return option || t("settings.dateTimeFormatRaw");
}
function globalDateTimeAutoFormatLabel(option: string): string {
  return option || t("settings.dateTimeFormatAuto");
}
const editExportRowLimitEnabled = ref(settingsStore.editorSettings.exportRowLimitEnabled);
const editExportRowLimit = ref(settingsStore.editorSettings.exportRowLimit);
const editQueryExportKeysetOptimizationEnabled = ref(settingsStore.editorSettings.queryExportKeysetOptimizationEnabled);
const editUpdateDownloadSource = ref<UpdateDownloadSource>(settingsStore.editorSettings.updateDownloadSource);
const editUpdateChannel = ref<UpdateChannel>(settingsStore.editorSettings.updateChannel);
const editToolbarItems = ref({ ...settingsStore.editorSettings.toolbarItems });
const editToolbarItemOrder = ref([...settingsStore.editorSettings.toolbarItemOrder]);
function toolbarGroupItems(group: ToolbarSettingsGroup) {
  const keys = new Set(toolbarGroupOrder(editToolbarItemOrder.value, group));
  return toolbarVisibilityItems.value.filter((item) => keys.has(item.key));
}
function toggleToolbarMenuPin(key: ToolbarMenuItemKey) {
  const pinned = editToolbarItems.value.pinnedMenuItems;
  editToolbarItems.value.pinnedMenuItems = pinned.includes(key) ? pinned.filter((item) => item !== key) : [...pinned, key];
}
// Desktop-only toolbar buttons (always-on-top) can never render in the Web build, so their switches stay out of the Web settings dialog.
const toolbarVisibilityItems = computed(() => visibleToolbarVisibilityItems(TOOLBAR_VISIBILITY_ITEMS, isWeb));
const systemFonts = ref<string[]>([]);
const systemFontsLoading = ref(false);
const systemFontsLoaded = ref(false);
const uiScaleOptions = [0.75, 0.9, 0.95, 1, 1.05, 1.1, 1.15, 1.2, 1.25, 1.5, 1.75];
const fontSearchTriggerClass =
  "h-8 w-full max-w-none justify-between gap-1.5 rounded-md border border-input bg-transparent py-2 pl-2.5 pr-2 text-sm font-normal shadow-none hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-expanded:bg-transparent dark:bg-input/30 dark:hover:bg-input/50";
const appearanceFontSearchTriggerClass = fontSearchTriggerClass;
const fontSearchTriggerIconClass = "size-4 text-muted-foreground";
const appearanceFontSearchTriggerIconClass = "size-4 text-muted-foreground";
const disconnectTabHandlingModeDescriptionKey = computed(() => {
  switch (editDisconnectTabHandlingMode.value) {
    case "close-tabs":
      return "disconnectTabHandlingModeCloseTabsDescription";
    case "keep-tabs-clear-results":
      return "disconnectTabHandlingModeKeepTabsClearResultsDescription";
    case "keep-tabs-keep-results":
      return "disconnectTabHandlingModeKeepTabsKeepResultsDescription";
  }

  return "disconnectTabHandlingModeCloseTabsDescription";
});
const deleteConnectionTabHandlingModeDescriptionKey = computed(() => {
  switch (editDeleteConnectionTabHandlingMode.value) {
    case "close-tabs":
      return "deleteConnectionTabHandlingModeCloseTabsDescription";
    case "keep-sql-tabs":
      return "deleteConnectionTabHandlingModeKeepSqlTabsDescription";
    case "keep-pinned-sql-tabs":
      return "deleteConnectionTabHandlingModeKeepPinnedSqlTabsDescription";
    case "keep-all-tabs":
      return "deleteConnectionTabHandlingModeKeepAllTabsDescription";
  }

  return "deleteConnectionTabHandlingModeCloseTabsDescription";
});
const deepLinkConnectionConfirmModeDescriptionKey = computed(() => {
  switch (editDeepLinkConnectionConfirmMode.value) {
    case "create":
      return "deepLinkConnectionConfirmModeCreateDescription";
    case "update":
      return "deepLinkConnectionConfirmModeUpdateDescription";
    case "all":
      return "deepLinkConnectionConfirmModeAllDescription";
  }

  return "deepLinkConnectionConfirmModeAlwaysDescription";
});
const duplicateTabTitleModeDescriptionKey = computed(() => {
  switch (editDuplicateTabTitleMode.value) {
    case "connection":
      return "duplicateTabTitleModeConnectionDescription";
    case "none":
      return "duplicateTabTitleModeNoneDescription";
  }

  return "duplicateTabTitleModeOrdinalDescription";
});
const connectionTabTitleFormatDescriptionKey = computed(() => (editConnectionTabTitleFormat.value === "user-at-connection" ? "connectionTabTitleFormatUserAtConnectionDescription" : "connectionTabTitleFormatConnectionDescription"));
const normalizedEditTableColumnTemplateFields = computed(() => tableColumnTemplateRowsToSettings(editTableColumnTemplateRows.value));
const presetHiddenCommonColumnNames = computed(() => resolveHiddenCommonColumnNames({ tableColumnTemplateFields: normalizedEditTableColumnTemplateFields.value }).join("\n"));
const visibleTableColumnTemplateRows = computed(() =>
  editTableColumnTemplateRows.value.filter((row) => {
    if (row.overrides.length === 0) return true;
    return row.overrides.some((override) => override.databaseType === editTableColumnTemplateDatabaseType.value);
  }),
);

// --- Snippet state ---
function editableSnippet(snippet: SqlSnippet): SqlSnippet {
  return { ...snippet, enabled: snippet.enabled !== false };
}

const editSnippets = ref<SqlSnippet[]>(settingsStore.editorSettings.snippets.map(editableSnippet));
const editSnippetTriggerKey = ref<SnippetTriggerKey>(settingsStore.editorSettings.snippetTriggerKey);

// --- Snippet filter ---
const snippetFilter = ref("");

const visibleSnippets = computed(() => {
  const query = snippetFilter.value.trim().toLocaleLowerCase();
  if (!query) return editSnippets.value;
  return editSnippets.value.filter((snippet) => snippet.label.toLocaleLowerCase().includes(query) || snippet.prefix.toLocaleLowerCase().includes(query) || snippet.body.toLocaleLowerCase().includes(query));
});

// --- Snippet bulk selection ---
const selectedSnippetIds = ref<Set<string>>(new Set());

const selectedSnippetCount = computed(() => editSnippets.value.reduce((count, snippet) => count + (selectedSnippetIds.value.has(snippet.id) ? 1 : 0), 0));
// Select-all follows the current filter (it selects exactly the visible rows);
// rows hidden by the filter keep their selection state.
const allSnippetsSelected = computed(() => visibleSnippets.value.length > 0 && visibleSnippets.value.every((snippet) => selectedSnippetIds.value.has(snippet.id)));

// Anchor for shift range selection: the last plain-clicked checkbox row. It
// never drives rendering, so it does not need to be reactive.
let snippetSelectionAnchorId: string | undefined;
// Whether this click can form a range: the change handler spreads the clicked
// row's post-toggle state across the whole span from the anchor. Nothing here
// is preventDefault'ed — canceled checkbox clicks rebound after the render
// falls back on WebView2, so the range logic rides the native toggle instead:
// whatever the clicked row toggles to, the whole range follows, and the visual
// state can never diverge from the selection set.
let snippetRangeClickPending = false;

function handleSnippetCheckboxClick(event: MouseEvent, snippet: SqlSnippet) {
  snippetRangeClickPending = event.shiftKey && !!applySnippetRangeSelection(selectedSnippetIds.value, visibleSnippets.value, snippetSelectionAnchorId, snippet.id);
  if (!snippetRangeClickPending) snippetSelectionAnchorId = snippet.id;
}

function handleSnippetCheckboxChange(snippet: SqlSnippet, checked: boolean) {
  const pending = snippetRangeClickPending;
  snippetRangeClickPending = false;
  const next = pending ? applySnippetRangeSelection(selectedSnippetIds.value, visibleSnippets.value, snippetSelectionAnchorId, snippet.id, checked) : null;
  if (next) {
    // A range formed: the anchor stays put so further shift-clicks can extend
    // other spans; the anchor row is an endpoint of this span, so its checked
    // state unifies with the span and :checked aligns it on the next render.
    selectedSnippetIds.value = next;
    return;
  }
  // Plain toggle, or a shift-click with no usable anchor (nothing plain-clicked
  // yet, the anchor filtered out or deleted, or the clicked row is the anchor
  // itself)
  const update = new Set(selectedSnippetIds.value);
  if (checked) update.add(snippet.id);
  else update.delete(snippet.id);
  selectedSnippetIds.value = update;
}

function toggleAllSnippetsSelected(checked: boolean) {
  const next = new Set(selectedSnippetIds.value);
  for (const snippet of visibleSnippets.value) {
    if (checked) next.add(snippet.id);
    else next.delete(snippet.id);
  }
  selectedSnippetIds.value = next;
}

function deleteSelectedSnippets() {
  const deletable = editSnippets.value.filter((snippet) => selectedSnippetIds.value.has(snippet.id));
  if (deletable.length === 0) return;
  if (!window.confirm(`Delete ${deletable.length} selected snippet${deletable.length === 1 ? "" : "s"}?`)) return;
  editSnippets.value = editSnippets.value.filter((snippet) => !selectedSnippetIds.value.has(snippet.id));
  selectedSnippetIds.value = new Set();
}

function editableSqlShortcut(action: SqlShortcutAction): SqlShortcutAction {
  const next: SqlShortcutAction = { ...action, enabled: action.enabled !== false };
  if (action.kind === "select-limit" || action.id === BUILTIN_SQL_SHORTCUT_SELECT_LIMIT_ID) {
    next.kind = "select-limit";
    next.limit = normalizeSqlShortcutLimit(action.limit);
    next.sql = canonicalSqlShortcutSql(next);
    delete next.databaseTypes;
    delete next.sqlByDatabaseType;
  } else {
    delete next.kind;
    delete next.limit;
    if (action.sqlByDatabaseType && Object.keys(action.sqlByDatabaseType).length > 0) {
      next.sqlByDatabaseType = { ...action.sqlByDatabaseType };
    } else {
      delete next.sqlByDatabaseType;
    }
    const databaseTypes = deriveSqlShortcutDatabaseTypes(action.databaseTypes?.length ? [...action.databaseTypes] : undefined, next.sqlByDatabaseType);
    if (databaseTypes) next.databaseTypes = databaseTypes;
    else delete next.databaseTypes;
  }
  return next;
}

const editSqlShortcuts = ref<SqlShortcutAction[]>(mergeDefaultSqlShortcuts(settingsStore.editorSettings.sqlShortcuts.map(editableSqlShortcut)));

type SqlShortcutFormState = {
  label: string;
  shortcut: string;
  /** Default fallback template (payload.sql). */
  sql: string;
  /** Textarea content for the current editing context. */
  body: string;
  kind: "template" | "select-limit";
  limit: number;
  databaseTypes: DatabaseType[];
  sqlByDatabaseType: Partial<Record<DatabaseType, string>>;
  editingDatabaseType: DatabaseType | "";
};

function emptySqlShortcutForm(): SqlShortcutFormState {
  const sql = `SELECT * FROM ${SQL_SHORTCUT_TABLE_TOKEN}`;
  return {
    label: "",
    shortcut: "",
    sql,
    body: sql,
    kind: "template",
    limit: DEFAULT_SQL_SHORTCUT_SELECT_LIMIT,
    databaseTypes: [],
    sqlByDatabaseType: {},
    editingDatabaseType: "",
  };
}

function sqlShortcutFormBodies(form: SqlShortcutFormState): SqlShortcutFormBodies {
  return {
    sql: form.sql,
    body: form.body,
    databaseTypes: form.databaseTypes,
    sqlByDatabaseType: form.sqlByDatabaseType,
    editingDatabaseType: form.editingDatabaseType,
  };
}

function patchSqlShortcutFormBodies(next: SqlShortcutFormBodies) {
  sqlShortcutForm.value = {
    ...sqlShortcutForm.value,
    sql: next.sql,
    body: next.body,
    databaseTypes: next.databaseTypes,
    sqlByDatabaseType: next.sqlByDatabaseType,
    editingDatabaseType: next.editingDatabaseType,
  };
}

function currentEditorSettingsDraft(): EditorSettingsDraft {
  return {
    fontFamily: editFontFamily.value,
    fontSize: editFontSize.value,
    sqlLineHeight: editSqlLineHeight.value,
    tableFontFamily: editTableFontFamily.value,
    uiFontFamily: editUiFontFamily.value,
    uiScale: editUiScale.value,
    fontSmoothing: editFontSmoothing.value,
    theme: editTheme.value,
    backgroundImage: editBackgroundImage.value,
    customThemes: editCustomThemes.value,
    activeCustomThemeId: editActiveCustomThemeId.value,
    executeMode: editExecuteMode.value,
    defaultTransactionMode: editDefaultTransactionMode.value,
    keepExplicitTransactionInAutoCommit: editKeepExplicitTransactionInAutoCommit.value,
    globalConnectTimeoutSecs: editGlobalConnectTimeoutSecs.value,
    globalQueryTimeoutSecs: editGlobalQueryTimeoutSecs.value,
    globalWriteTimeoutSecs: editGlobalWriteTimeoutSecs.value,
    globalIdleDisconnectSecs: editGlobalIdleDisconnectSecs.value,
    globalKeepaliveIntervalSecs: editGlobalKeepaliveIntervalSecs.value,
    executeAllOnBlankLine: editExecuteAllOnBlankLine.value,
    showExecutionTargetPicker: editShowExecutionTargetPicker.value,
    showStatementRunButtons: editShowStatementRunButtons.value,
    locateCursorOnGutterExecute: editLocateCursorOnGutterExecute.value,
    notifySlowQueryCompletion: editNotifySlowQueryCompletion.value,
    showLineNumbers: editShowLineNumbers.value,
    showStatementEndFoldMarkers: editShowStatementEndFoldMarkers.value,
    showCurrentStatementFrame: editShowCurrentStatementFrame.value,
    showInsertValueHints: editShowInsertValueHints.value,
    showConnectionGroupPath: editShowConnectionGroupPath.value,
    autoAliasTables: editAutoAliasTables.value,
    preferredTableAlias: editPreferredTableAlias.value.trim(),
    qualifyColumnCompletions: editQualifyColumnCompletions.value,
    batchColumnSelectionIncludeComments: editBatchColumnSelectionIncludeComments.value,
    batchColumnSelectionEnabled: editBatchColumnSelectionEnabled.value,
    tableCompletionSchemaQualification: editTableCompletionSchemaQualification.value,
    insertSpaceAfterCompletion: editInsertSpaceAfterCompletion.value,
    snippetCompletionSingleLine: editSnippetCompletionSingleLine.value,
    sqlServerSpaceConfirmsCompletion: editSqlServerSpaceConfirmsCompletion.value,
    functionCompletionIncludeParams: editFunctionCompletionIncludeParams.value,
    sequenceCompletionEnabled: editSequenceCompletionEnabled.value,
    sortCompletionColumnsAlphabetically: editSortCompletionColumnsAlphabetically.value,
    selectFirstCompletionOnOpen: editSelectFirstCompletionOnOpen.value,
    completionAutoActivationDelayMs: normalizeCompletionAutoActivationDelayDraft(editCompletionAutoActivationDelayMs.value),
    completionTriggerMode: editCompletionTriggerMode.value,
    completionMatchMode: editCompletionMatchMode.value,
    excludedCompletionItems: normalizeExcludedCompletionItems(editExcludedCompletionItems.value),
    wordWrap: editWordWrap.value,
    showWhitespace: editShowWhitespace.value,
    ddlOpenMode: editDdlOpenMode.value,
    ddlDisplayMode: editDdlDisplayMode.value,
    vimModeEnabled: editVimModeEnabled.value,
    caretBrowsingEnabled: editCaretBrowsingEnabled.value,
    doubleClickStringSelectionMode: editDoubleClickStringSelectionMode.value,
    autoCloseBrackets: editAutoCloseBrackets.value,
    restoreSqlFromSourcePasteEnabled: editRestoreSqlFromSourcePasteEnabled.value,
    sqlSemanticDiagnosticsMode: editSqlSemanticDiagnosticsMode.value,
    confirmDangerousSqlExecution: editConfirmDangerousSqlExecution.value,
    blockDdlExecution: editConfirmDangerousSqlExecution.value && editBlockDdlExecution.value,
    continueOnErrorOnBatch: editContinueOnErrorOnBatch.value,
    confirmUnsavedSqlClose: editConfirmUnsavedSqlClose.value,
    appCloseUnsavedTabsMode: editAppCloseUnsavedTabsMode.value,
    savedSqlOpenTargetMode: editSavedSqlOpenTargetMode.value,
    aiSqlApplyTargetMode: editAiSqlApplyTargetMode.value,
    welcomePageMode: editWelcomePageMode.value,
    appLayout: editAppLayout.value,
    webLogoPosition: editWebLogoPosition.value,
    windowControlsStyle: editWindowControlsStyle.value,
    disconnectConnectionsOnExit: editDisconnectConnectionsOnExit.value,
    tabLayout: editTabLayout.value,
    tabWrapMaxRows: editTabWrapMaxRows.value,
    crossWindowTabDragPreviewEnabled: editCrossWindowTabDragPreviewEnabled.value,
    tabPlacement: editTabPlacement.value,
    queryResultsOnRight: editQueryResultsOnRight.value,
    colorizeConnectionSidebar: editColorizeConnectionSidebar.value,
    colorizeConnectionTabs: editColorizeConnectionTabs.value,
    colorizeConnectionTabsScope: editColorizeConnectionTabsScope.value,
    tabGroupMode: editTabGroupMode.value,
    tabSortMode: editTabSortMode.value,
    tabMaxWidth: editTabMaxWidth.value,
    tabDoubleClickAction: editTabDoubleClickAction.value,
    tabGroupRows: editTabGroupRows.value,
    mainWindowTitle: editMainWindowTitle.value,
    tabGroupFollowsSidebar: editTabGroupFollowsSidebar.value,
    allowSmallMainWindow: editAllowSmallMainWindow.value,
    showColumnCommentsInHeader: editShowColumnCommentsInHeader.value,
    dataGridColumnCommentsInInfoArea: editDataGridColumnCommentsInInfoArea.value,
    showColumnTypesInHeader: editShowColumnTypesInHeader.value,
    showColumnHeaderTooltips: editShowColumnHeaderTooltips.value,
    showResultSourceDatabase: editShowResultSourceDatabase.value,
    resultTabNamingMode: editResultTabNamingMode.value,
    resultTabPreferComments: editResultTabPreferComments.value,
    dataGridShowTransposeFieldMetadata: editDataGridShowTransposeFieldMetadata.value,
    dataGridTransposeMetadataInInfoColumn: editDataGridTransposeMetadataInInfoColumn.value,
    colorizeDataGridCellTypes: editColorizeDataGridCellTypes.value,
    dataGridTypeColorSchemes: editDataGridTypeColorSchemes.value,
    activeDataGridTypeColorSchemeId: editActiveDataGridTypeColorSchemeId.value,
    dataGridThemeTypeColorSchemeIds: editDataGridThemeTypeColorSchemeIds.value,
    showIndexIndicatorsInHeader: editShowIndexIndicatorsInHeader.value,
    compactColumnHeaderActions: editCompactColumnHeaderActions.value,
    queryResultHeaderClickOpensFilter: editQueryResultHeaderClickOpensFilter.value,
    hideColumnHeaderActions: editHideColumnHeaderActions.value,
    dataGridQuickEntry: editDataGridQuickEntry.value,
    dataGridFilterEditorView: editDataGridFilterEditorView.value,
    dataGridToolbarLayout: editDataGridToolbarLayout.value,
    dataGridKeepFilterEditorExpanded: editDataGridKeepFilterEditorExpanded.value,
    dataGridOrderByVisible: editDataGridOrderByVisible.value,
    dataGridWhereRatio: editDataGridWhereRatio.value,
    dataGridTextFilterPanelHeight: editDataGridTextFilterPanelHeight.value,
    defaultAutoKeepResults: editDefaultAutoKeepResults.value,
    pinResultTabOnClick: editPinResultTabOnClick.value,
    nonTabularOutput: editNonTabularOutput.value,
    multiStatementDefaultView: editMultiStatementDefaultView.value,
    defaultExplainView: editDefaultExplainView.value,
    dataGridAutoTransposeSingleRow: editDataGridAutoTransposeSingleRow.value,
    dataGridAutoLoadTableText: editDataGridAutoLoadTableText.value,
    dataGridCellDetailButtonVisible: editDataGridCellDetailButtonVisible.value,
    dataGridCellDetailDialogDefault: editDataGridCellDetailDialogDefault.value,
    dataGridSqlPreviewDialogDefault: editDataGridSqlPreviewDialogDefault.value,
    dataGridCrosshairHighlight: editDataGridCrosshairHighlight.value,
    dataGridCrosshairRowBg: editDataGridCrosshairRowBg.value,
    dataGridCrosshairColBg: editDataGridCrosshairColBg.value,
    dataGridPrimaryKeyColumnColorEnabled: editDataGridPrimaryKeyColumnColorEnabled.value,
    dataGridPrimaryKeyColumnColor: editDataGridPrimaryKeyColumnColor.value,
    dataGridNotNullColumnColorEnabled: editDataGridNotNullColumnColorEnabled.value,
    dataGridNotNullColumnColor: editDataGridNotNullColumnColor.value,
    dataGridRowPadding: editDataGridRowPadding.value,
    dataGridConnectionColors: editDataGridConnectionColors.value,
    dataGridStripedRows: editDataGridStripedRows.value,
    dataGridZebraRowBg: editDataGridZebraRowBg.value,
    dataGridResultBackground: editDataGridResultBackground.value,
    flatteningMultiLineText: editFlatteningMultiLineText.value,
    dataGridShowWhitespace: editDataGridShowWhitespace.value,
    modelGenerationTemplates: editModelGenerationTemplates.value,
    pageSize: editPageSize.value,
    tableOpenPageSize: editTableOpenPageSize.value,
    tableOpenSortMode: editTableOpenSortMode.value,
    tableDatabaseSortDirection: editTableDatabaseSortDirection.value,
    tableLocalSortDirection: editTableLocalSortDirection.value,
    queryResultMaxRowsEnabled: editQueryResultMaxRowsEnabled.value,
    queryResultMaxRows: editQueryResultMaxRows.value,
    externalSqlEditorMaxMb: editExternalSqlEditorMaxMb.value,
    infiniteScroll: editInfiniteScroll.value,
    regexMaxMatchCount: editRegexMaxMatchCount.value,
    autoCalculateTotalRows: editAutoCalculateTotalRows.value,
    hideCommonColumns: editHideCommonColumns.value,
    hiddenCommonColumnNames: normalizeHiddenCommonColumnNames(editHiddenCommonColumnNames.value?.split("\n")),
    tableColumnTemplateFields: normalizedEditTableColumnTemplateFields.value,
    shortcuts: editShortcuts.value,
    sqlFormatter: normalizeSqlFormatterSettings(editSqlFormatter.value),
    sidebarActivation: editSidebarActivation.value,
    sidebarColumnDoubleClickAction: editSidebarColumnDoubleClickAction.value,
    sidebarObjectDisplay: editSidebarObjectDisplay.value,
    sidebarSimpleHideIndexes: editSidebarSimpleHideIndexes.value,
    routineSourceOpenMode: editRoutineSourceOpenMode.value,
    sidebarTableSearchEnabled: editSidebarTableSearchEnabled.value,
    sidebarSearchOpenedDatabasesOnly: editSidebarSearchOpenedDatabasesOnly.value,
    searchHistoryEnabled: editSearchHistoryEnabled.value,
    autoSelectActiveSidebarNode: editAutoSelectActiveSidebarNode.value,
    sidebarPinDefaultDatabase: editSidebarPinDefaultDatabase.value,
    sidebarBrowseObjectsOnDatabaseActivation: editSidebarBrowseObjectsOnDatabaseActivation.value,
    sidebarAutoExpandOnDatabaseActivation: editSidebarAutoExpandOnDatabaseActivation.value,
    sidebarPreloadSqlServerLinkedServers: editSidebarPreloadSqlServerLinkedServers.value,
    sidebarTableDoubleClickAction: editSidebarTableDoubleClickAction.value,
    openTabsRestoreMode: editOpenTabsRestoreMode.value,
    autoReloadRestoredDataTabsOnOpen: editAutoReloadRestoredDataTabsOnOpen.value,
    disconnectTabHandlingMode: editDisconnectTabHandlingMode.value,
    deleteConnectionTabHandlingMode: editDeleteConnectionTabHandlingMode.value,
    rememberConnectionDatabaseOnDelete: editRememberConnectionDatabaseOnDelete.value,
    deepLinkConnectionConfirmMode: editDeepLinkConnectionConfirmMode.value,
    duplicateTabTitleMode: editDuplicateTabTitleMode.value,
    connectionTabTitleFormat: editConnectionTabTitleFormat.value,
    dataTabReuseMode: editDataTabReuseMode.value,
    openDataTabsNextToActive: editOpenDataTabsNextToActive.value,
    openTablesInDetachedWindow: editOpenTablesInDetachedWindow.value,
    prefillNewQueryWithSelect: editPrefillNewQueryWithSelect.value,
    openQueryOnConnectionOpen: editOpenQueryOnConnectionOpen.value,
    generateSqlIncludeDatabaseName: editGenerateSqlIncludeDatabaseName.value,
    generateSqlQuoteIdentifiers: editGenerateSqlQuoteIdentifiers.value,
    formatSqlOnSqlFileSave: editFormatSqlOnSqlFileSave.value,
    showTableDdlHoverPreview: editShowTableDdlHoverPreview.value,
    tableHoverLookupMode: editTableHoverLookupMode.value,
    updateNotificationsEnabled: editAutoUpdateApp.value,
    autoDownloadUpdates: editAutoUpdateApp.value,
    autoUpdateApp: editAutoUpdateApp.value,
    driverUpdateNotificationsEnabled: editDriverUpdateNotificationsEnabled.value,
    autoUpdateDrivers: editAutoUpdateDrivers.value,
    autoUpdateJdbc: editAutoUpdateJdbc.value,
    autoUpdateMcp: editAutoUpdateMcp.value,
    autoUpdatePlugins: editAutoUpdatePlugins.value,
    sidebarObjectInfoMode: editSidebarObjectInfoMode.value,
    sidebarAllowHorizontalScroll: editSidebarAllowHorizontalScroll.value,
    sidebarShowConnectionEndpoints: editSidebarShowConnectionEndpoints.value,
    sidebarShowGroupConnectionCounts: editSidebarShowGroupConnectionCounts.value,
    sidebarEmacsNavigation: editSidebarEmacsNavigation.value,
    sidebarShowPinnedObjects: editSidebarShowPinnedObjects.value,
    sidebarHoverEnabled: editSidebarHoverEnabled.value,
    sidebarHoverDelay: editSidebarHoverDelay.value,
    hoverTooltipDelayMs: normalizeHoverTooltipDelayMs(editHoverTooltipDelayMs.value),
    sidebarShowTooltips: editSidebarShowTooltips.value,
    sidebarIndent: editSidebarIndent.value,
    sidebarFontSize: editSidebarFontSize.value,
    sidebarDensity: editSidebarDensity.value,
    sidebarConnectionIconStyle: editSidebarConnectionIconStyle.value,
    sidebarHiddenTablePrefixes: normalizeSidebarHiddenTablePrefixes(editSidebarHiddenTablePrefixes.value),
    sidebarCopyTableNameSeparator: editSidebarCopyTableNameSeparator.value,
    sidebarCopyTableNameIncludeSchema: editSidebarCopyTableNameIncludeSchema.value,
    redisKeyTemplates: normalizeRedisKeyTemplates(editRedisKeyTemplates.value),
    redisDatabaseDisplayLimit: editRedisDatabaseDisplayLimit.value,
    exportBatchSize: editExportBatchSize.value,
    preferredExportPath: editPreferredExportPath.value,
    damengClientBinDir: editDamengClientBinDir.value,
    autoOpenExportFolder: editAutoOpenExportFolder.value,
    applyColumnFormattersOnExport: editApplyColumnFormattersOnExport.value,
    csvWithoutBom: editCsvWithoutBom.value,
    csvLongIntegerAsText: editCsvLongIntegerAsText.value,
    csvQuoteMode: editCsvQuoteMode.value,
    csvNullMode: editCsvNullMode.value,
    queryResultExportFileNameSource: editQueryResultExportFileNameSource.value,
    globalNumberGrouping: editGlobalNumberGrouping.value,
    globalDateTimeDisplayFormat: editGlobalDateTimeDisplayFormat.value,
    globalDateTimeExportFormat: editGlobalDateTimeExportFormat.value,
    globalDateTimeImportFormat: editGlobalDateTimeImportFormat.value,
    exportRowLimitEnabled: editExportRowLimitEnabled.value,
    exportRowLimit: editExportRowLimit.value,
    queryExportKeysetOptimizationEnabled: editQueryExportKeysetOptimizationEnabled.value,
    updateDownloadSource: editUpdateDownloadSource.value,
    updateChannel: editUpdateChannel.value,
    toolbarItems: { ...editToolbarItems.value },
    toolbarItemOrder: [...editToolbarItemOrder.value],
    snippets: editSnippets.value,
    snippetTriggerKey: editSnippetTriggerKey.value,
    sqlShortcuts: editSqlShortcuts.value,
    sqlVariableSubstitutionEnabled: editSqlVariableSubstitutionEnabled.value,
    sqlVariableSyntaxOverrides: editSqlVariableSyntaxOverrides.value,
    clickTableNavigationTarget: editClickTableNavigationTarget.value,
    objectBrowserAutoOpenDetailPanel: editObjectBrowserAutoOpenDetailPanel.value,
  };
}

const editEditorSettingsBase = ref<EditorSettingsDraft>(editorSettingsDraftFromSettings(settingsStore.editorSettings));
const hasEditorDraftChanges = computed(() => editorSettingsDraftChanged(currentEditorSettingsDraft(), editEditorSettingsBase.value));

// Defaults can also be changed from the result-grid menu while this dialog is
// open. Refresh untouched draft fields so both entry points stay consistent,
// without overwriting an edit the user is actively making here.
watch(
  () => [settingsStore.editorSettings.pageSize, settingsStore.editorSettings.tableOpenPageSize, settingsStore.editorSettings.queryResultMaxRows] as const,
  ([pageSize, tableOpenPageSize, queryResultMaxRows]) => {
    if (editPageSize.value === editEditorSettingsBase.value.pageSize) {
      editPageSize.value = pageSize;
      editEditorSettingsBase.value.pageSize = pageSize;
    }
    if (editTableOpenPageSize.value === editEditorSettingsBase.value.tableOpenPageSize) {
      editTableOpenPageSize.value = tableOpenPageSize;
      editEditorSettingsBase.value.tableOpenPageSize = tableOpenPageSize;
    }
    if (editQueryResultMaxRows.value === editEditorSettingsBase.value.queryResultMaxRows) {
      editQueryResultMaxRows.value = queryResultMaxRows;
      editEditorSettingsBase.value.queryResultMaxRows = queryResultMaxRows;
    }
  },
);

// --- Background image draft state ---
function cloneBackgroundImageDraft(settings: BackgroundImageSettings): BackgroundImageSettings {
  return JSON.parse(JSON.stringify(settings)) as BackgroundImageSettings;
}

async function checkBackgroundImageFileExists() {
  const filePath = editBackgroundImage.value.filePath;
  if (!filePath) {
    backgroundImageFileMissing.value = false;
    return;
  }
  try {
    backgroundImageFileMissing.value = !(await checkBackgroundImage(filePath));
  } catch {
    backgroundImageFileMissing.value = true;
  }
}

async function pickBackgroundImage() {
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: false,
      filters: [{ name: t("settings.backgroundImageFilterName"), extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }],
    });
    if (Array.isArray(selected) || typeof selected !== "string" || !selected) return;
    try {
      const { stat } = await import("@tauri-apps/plugin-fs");
      const metadata = await stat(selected);
      if (metadata.size > BACKGROUND_IMAGE_STORAGE_LIMIT_BYTES) {
        toast(t("settings.backgroundImageTooLarge"), 4000);
        return;
      }
    } catch {
      // The Rust command re-validates; keep going so it can produce the error.
    }
    const info = await saveBackgroundImage(selected);
    editBackgroundImage.value = {
      ...defaultBackgroundImageSettings(),
      opacity: editBackgroundImage.value.opacity,
      blur: editBackgroundImage.value.blur,
      displayMode: editBackgroundImage.value.displayMode,
      filePath: info.storedPath,
      fileName: info.fileName,
    };
    backgroundImageFileMissing.value = false;
  } catch (error) {
    // Surface every failure (missing command in a stale binary, fs scope, copy
    // errors): Tauri rejections are plain strings, so String() keeps the detail.
    console.error("[dbx] background image selection failed", error);
    toast(`${t("settings.backgroundImageSaveFailed")}: ${error instanceof Error ? error.message : String(error)}`, 6000);
  }
}

function clearBackgroundImageDraft() {
  const previousPath = editBackgroundImage.value.filePath;
  editBackgroundImage.value = {
    ...defaultBackgroundImageSettings(),
    opacity: editBackgroundImage.value.opacity,
    blur: editBackgroundImage.value.blur,
    displayMode: editBackgroundImage.value.displayMode,
  };
  backgroundImageFileMissing.value = false;
  if (previousPath) pendingBackgroundImageCleanup = previousPath;
}

function updateBackgroundImageDisplayMode(mode: unknown) {
  editBackgroundImage.value = { ...editBackgroundImage.value, displayMode: normalizeBackgroundImageDisplayMode(mode) };
}

// Slider shows surface transparency (100% = wallpaper most visible); the stored
// field stays surface opacity, so the value is inverted on the way in/out.
function updateBackgroundImageTransparency(transparencyPercent: number) {
  editBackgroundImage.value = { ...editBackgroundImage.value, opacity: Math.min(1, Math.max(0.05, 1 - transparencyPercent / 100)) };
}

function updateBackgroundImageBlur(value: number) {
  editBackgroundImage.value = { ...editBackgroundImage.value, blur: Math.min(20, Math.max(0, Math.round(value))) };
}

const snippetDialogOpen = ref(false);
const snippetEditingId = ref<string | null>(null);
const snippetForm = ref({ label: "", prefix: "", body: "" });
const snippetFormPrefixError = ref("");

const sqlShortcutDialogOpen = ref(false);
const sqlShortcutEditingId = ref<string | null>(null);
const sqlShortcutForm = ref<SqlShortcutFormState>(emptySqlShortcutForm());
const sqlShortcutFormLabelError = ref("");
const sqlShortcutPreviewDatabaseType = ref<DatabaseType>("mysql");
const sqlShortcutDatabaseTypesOpen = ref(false);
const editingSqlShortcutInputId = ref<string | null>(null);
const iconThemeBlackDescriptionText = computed(() => (isMacOS() ? t("settings.iconThemeBlackDescriptionMac") : t("settings.iconThemeBlackDescription")));
const layoutDescTruncated = {
  separated: ref<boolean>(false),
  classic: ref<boolean>(false),
};
const layoutDescRefs = {
  separated: ref<HTMLElement | null>(null),
  classic: ref<HTMLElement | null>(null),
};
let layoutDescObservers: Record<InterfaceLayout, ResizeObserver | undefined> = {
  separated: undefined,
  classic: undefined,
};
function observeElementTruncation(el: Ref<HTMLElement | null>, truncated: Ref<boolean>) {
  if (!el.value) return;

  const observer = new ResizeObserver(() => {
    truncated.value = checkElementTruncation(el.value);
  });

  observer.observe(el.value);
  return observer;
}

function initTruncationObservers() {
  layoutDescObservers.separated = observeElementTruncation(layoutDescRefs.separated, layoutDescTruncated.separated);
  layoutDescObservers.classic = observeElementTruncation(layoutDescRefs.classic, layoutDescTruncated.classic);
}

function cleanupTruncationObservers() {
  layoutDescObservers.separated?.disconnect();
  layoutDescObservers.classic?.disconnect();
}

function setLayoutDescRef(layout: InterfaceLayout, el: unknown) {
  layoutDescRefs[layout].value = el instanceof HTMLElement ? el : null;
}

function checkLayoutDescTruncation() {
  checkTruncationForRefs([
    { el: layoutDescRefs.separated, truncated: layoutDescTruncated.separated },
    { el: layoutDescRefs.classic, truncated: layoutDescTruncated.classic },
  ]);
}

function checkTruncationForRefs(items: Array<{ el: Ref<HTMLElement | null>; truncated: Ref<boolean> }>) {
  nextTick(() => {
    for (const item of items) {
      if (item.el.value) {
        item.truncated.value = checkElementTruncation(item.el.value);
      }
    }
  });
}

function checkElementTruncation(el: HTMLElement | null) {
  return el ? el.scrollWidth > el.clientWidth : false;
}

function openAddSnippetDialog() {
  snippetEditingId.value = null;
  snippetForm.value = { label: "", prefix: "", body: "" };
  snippetFormPrefixError.value = "";
  snippetDialogOpen.value = true;
}

function openEditSnippetDialog(snippet: SqlSnippet) {
  snippetEditingId.value = snippet.id;
  snippetForm.value = {
    label: snippet.label,
    prefix: snippet.prefix,
    body: snippet.body,
  };
  snippetFormPrefixError.value = "";
  snippetDialogOpen.value = true;
}

function saveSnippet() {
  const prefix = snippetForm.value.prefix.trim();
  if (!prefix) {
    snippetFormPrefixError.value = "Prefix is required.";
    return;
  }
  const duplicate = editSnippets.value.find((s) => s.prefix === prefix && s.id !== snippetEditingId.value);
  if (duplicate) {
    snippetFormPrefixError.value = "Prefix must be unique.";
    return;
  }
  if (snippetEditingId.value) {
    const idx = editSnippets.value.findIndex((s) => s.id === snippetEditingId.value);
    if (idx !== -1) {
      editSnippets.value[idx] = {
        id: snippetEditingId.value,
        label: snippetForm.value.label.trim() || prefix,
        prefix,
        body: snippetForm.value.body,
        enabled: editSnippets.value[idx].enabled !== false,
      };
    }
  } else {
    editSnippets.value.push({
      id: uuid(),
      label: snippetForm.value.label.trim() || prefix,
      prefix,
      body: snippetForm.value.body,
      enabled: true,
    });
  }
  snippetDialogOpen.value = false;
}

function setSnippetEnabled(id: string, enabled: boolean) {
  const idx = editSnippets.value.findIndex((s) => s.id === id);
  if (idx === -1) return;
  editSnippets.value[idx] = { ...editSnippets.value[idx], enabled };
}

function deleteSnippet(id: string) {
  editSnippets.value = editSnippets.value.filter((s) => s.id !== id);
  selectedSnippetIds.value.delete(id);
}

function confirmDeleteSnippet(snippet: SqlSnippet) {
  if (window.confirm(`Delete snippet "${snippet.label}"?`)) {
    deleteSnippet(snippet.id);
  }
}
// --- Snippet import (VS Code snippets JSON) ---

const snippetsImporting = ref(false);
const snippetsFileInputRef = ref<HTMLInputElement | null>(null);

function onImportSnippetsClick() {
  if (snippetsImporting.value) return;
  if (isTauriRuntime()) {
    void importSnippetsFromDesktop();
    return;
  }
  snippetsFileInputRef.value?.click();
}

async function importSnippetsFromDesktop() {
  snippetsImporting.value = true;
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: false,
      filters: [{ name: "VS Code Snippets", extensions: ["json", "code-snippets"] }],
    });
    if (typeof selected !== "string") return;
    const { open: openFile } = await import("@tauri-apps/plugin-fs");
    const file = await openFile(selected, { read: true });
    try {
      applyImportedSnippets(await readVscodeSnippetsFile(file));
    } finally {
      await file.close();
    }
  } catch (error) {
    toast(t("settings.snippetsImportReadFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    snippetsImporting.value = false;
  }
}

async function handleSnippetsFileInputChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  // Reject oversized files before reading them into memory.
  if (file.size > MAX_VSCODE_SNIPPETS_IMPORT_FILE_BYTES) {
    toast(translateSnippetsImportError({ code: "too-large" }), 5000);
    return;
  }
  snippetsImporting.value = true;
  try {
    applyImportedSnippets(parseVscodeSnippetsFile(await file.text()));
  } catch (error) {
    toast(t("settings.snippetsImportReadFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    snippetsImporting.value = false;
  }
}

// Import only updates the draft; the snippets tab is Apply-based, so the dirty
// check and Apply footer pick the change up without touching the store here.
function applyImportedSnippets(result: VscodeSnippetsParseResult) {
  if (!result.ok) {
    toast(translateSnippetsImportError(result.error), 5000);
    return;
  }
  const merged = mergeImportedVscodeSnippets(editSnippets.value, result.value);
  editSnippets.value = merged.snippets;
  toast(merged.renamedCount > 0 ? t("settings.snippetsImportSuccessRenamed", { count: merged.importedCount, renamed: merged.renamedCount }) : t("settings.snippetsImportSuccess", { count: merged.importedCount }), 2500);
}

function translateSnippetsImportError(error: VscodeSnippetsImportError): string {
  switch (error.code) {
    case "too-large":
      return t("settings.snippetsImportFileTooLarge", { limit: `${MAX_VSCODE_SNIPPETS_IMPORT_FILE_BYTES / (1024 * 1024)} MB` });
    case "invalid-json":
      return t("settings.snippetsImportInvalidJson");
    case "invalid-structure":
      return t("settings.snippetsImportInvalidStructure");
    case "no-valid-snippets":
      return t("settings.snippetsImportNoValidSnippets");
  }
}

// --- Snippet export (VS Code snippets JSON) ---

const snippetsExporting = ref(false);

function onExportSnippetsClick() {
  if (snippetsExporting.value || editSnippets.value.length === 0) return;
  if (isTauriRuntime()) {
    void exportSnippetsToDesktop();
    return;
  }
  exportSnippetsToBrowser();
}

async function exportSnippetsToDesktop() {
  snippetsExporting.value = true;
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const target = await save({
      defaultPath: "dbx-snippets.json",
      filters: [{ name: "VS Code Snippets", extensions: ["json", "code-snippets"] }],
    });
    if (typeof target !== "string") return;
    const { writeTextFile } = await import("@tauri-apps/plugin-fs");
    await writeTextFile(target, serializeVscodeSnippetsFile(editSnippets.value));
    toast(t("settings.snippetsExportSuccess", { count: editSnippets.value.length }), 2500);
  } catch (error) {
    toast(t("settings.snippetsExportWriteFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    snippetsExporting.value = false;
  }
}

function exportSnippetsToBrowser() {
  try {
    const blob = new Blob([serializeVscodeSnippetsFile(editSnippets.value)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "dbx-snippets.json";
    anchor.click();
    URL.revokeObjectURL(url);
    toast(t("settings.snippetsExportSuccess", { count: editSnippets.value.length }), 2500);
  } catch (error) {
    toast(t("settings.snippetsExportWriteFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  }
}

function openAddSqlShortcutDialog() {
  sqlShortcutEditingId.value = null;
  sqlShortcutForm.value = emptySqlShortcutForm();
  sqlShortcutFormLabelError.value = "";
  sqlShortcutPreviewDatabaseType.value = "mysql";
  sqlShortcutDatabaseTypesOpen.value = false;
  editingSqlShortcutInputId.value = null;
  sqlShortcutDialogOpen.value = true;
}

function openEditSqlShortcutDialog(action: SqlShortcutAction) {
  sqlShortcutEditingId.value = action.id;
  const databaseTypes = action.databaseTypes ? [...action.databaseTypes] : [];
  const sqlByDatabaseType = action.sqlByDatabaseType ? { ...action.sqlByDatabaseType } : {};
  const editingDatabaseType = databaseTypes[0] ?? "";
  const fallbackSql = action.sql;
  sqlShortcutForm.value = {
    label: action.label,
    shortcut: action.shortcut,
    sql: fallbackSql,
    body: editingDatabaseType ? resolveSqlShortcutBody(action, editingDatabaseType) : fallbackSql,
    kind: action.kind === "select-limit" || action.id === BUILTIN_SQL_SHORTCUT_SELECT_LIMIT_ID ? "select-limit" : "template",
    limit: normalizeSqlShortcutLimit(action.limit),
    databaseTypes,
    sqlByDatabaseType,
    editingDatabaseType,
  };
  sqlShortcutFormLabelError.value = "";
  sqlShortcutPreviewDatabaseType.value = databaseTypes[0] ?? "mysql";
  sqlShortcutDatabaseTypesOpen.value = false;
  editingSqlShortcutInputId.value = null;
  sqlShortcutDialogOpen.value = true;
}

const sqlShortcutFormIsBuiltin = computed(() => !!sqlShortcutEditingId.value && isBuiltinSqlShortcut(sqlShortcutEditingId.value));

const sqlShortcutFormBuiltinLabel = computed(() => {
  if (!sqlShortcutEditingId.value) return "";
  return sqlShortcutDisplayLabel({
    id: sqlShortcutEditingId.value,
    label: sqlShortcutForm.value.label,
    shortcut: "",
    sql: "",
  });
});

function sqlShortcutDisplayLabel(action: SqlShortcutAction): string {
  if (action.id === BUILTIN_SQL_SHORTCUT_SELECT_LIMIT_ID) return t("settings.sqlShortcutBuiltinSelectLimit");
  if (action.id === BUILTIN_SQL_SHORTCUT_COUNT_ID) return t("settings.sqlShortcutBuiltinCount");
  return action.label;
}

function onSqlShortcutEditingDatabaseTypeChange(next: DatabaseType | "") {
  if (!next) return;
  patchSqlShortcutFormBodies(switchSqlShortcutEditingDatabaseType(sqlShortcutFormBodies(sqlShortcutForm.value), next));
}

function toggleSqlShortcutDatabaseType(dbType: DatabaseType) {
  patchSqlShortcutFormBodies(toggleSqlShortcutFormDatabaseType(sqlShortcutFormBodies(sqlShortcutForm.value), dbType));
}

function clearSqlShortcutDatabaseTypes() {
  patchSqlShortcutFormBodies(clearSqlShortcutFormBodies(sqlShortcutFormBodies(sqlShortcutForm.value)));
}

function applySqlShortcutSqlToAllSelected() {
  patchSqlShortcutFormBodies(applySqlShortcutBodyToAllSelected(sqlShortcutFormBodies(sqlShortcutForm.value)));
  toast(t("settings.sqlShortcutsApplySqlToAllSelectedDone"), 2500);
}

const sqlShortcutFormPreviewSql = computed(() =>
  sqlShortcutDisplaySql(
    {
      id: sqlShortcutEditingId.value ?? "preview",
      label: "preview",
      shortcut: "",
      sql: sqlShortcutForm.value.sql,
      kind: sqlShortcutForm.value.kind,
      limit: sqlShortcutForm.value.limit,
      sqlByDatabaseType: sqlShortcutForm.value.sqlByDatabaseType,
    },
    sqlShortcutForm.value.kind === "select-limit" ? sqlShortcutPreviewDatabaseType.value : sqlShortcutForm.value.editingDatabaseType || undefined,
    // Generated keywords (not the stored template) follow the formatter case, so
    // the preview must show exactly what the action will insert (#17301).
    settingsStore.editorSettings.sqlFormatter.keywordCase,
  ),
);

function sqlShortcutListSql(action: SqlShortcutAction): string {
  return sqlShortcutListDisplaySql(action);
}

function sqlShortcutDatabaseTypesLabel(action: SqlShortcutAction): string {
  if (isBuiltinSqlShortcut(action.id) || !action.databaseTypes?.length) return t("settings.sqlShortcutsDatabaseTypesAll");
  return action.databaseTypes.map((dbType) => dbTypeLabel(dbType)).join(", ");
}

function saveSqlShortcut() {
  const editingId = sqlShortcutEditingId.value;
  const existing = editingId ? editSqlShortcuts.value.find((item) => item.id === editingId) : undefined;
  const isBuiltin = !!editingId && isBuiltinSqlShortcut(editingId);

  if (isBuiltin && existing) {
    const limit = normalizeSqlShortcutLimit(sqlShortcutForm.value.limit);
    const payload: SqlShortcutAction = {
      ...existing,
      shortcut: sqlShortcutForm.value.shortcut.trim(),
      enabled: existing.enabled !== false,
    };
    if (existing.id === BUILTIN_SQL_SHORTCUT_SELECT_LIMIT_ID || existing.kind === "select-limit") {
      payload.kind = "select-limit";
      payload.limit = limit;
      payload.sql = canonicalSqlShortcutSql({ kind: "select-limit", limit, sql: "" });
      delete payload.databaseTypes;
      delete payload.sqlByDatabaseType;
    }
    const nextShortcuts = editSqlShortcuts.value.map((item) => (item.id === editingId ? payload : item));
    if (sqlShortcutsHaveConflicts(nextShortcuts, editShortcuts.value)) {
      toast(t("settings.shortcutConflict"), 3000);
      return;
    }
    editSqlShortcuts.value = nextShortcuts.map(editableSqlShortcut);
    sqlShortcutDialogOpen.value = false;
    void commitSqlShortcuts();
    return;
  }

  const label = sqlShortcutForm.value.label.trim();
  if (!label) {
    sqlShortcutFormLabelError.value = t("settings.sqlShortcutsLabelRequired");
    return;
  }
  const bodies = buildSqlShortcutBodiesForSave(sqlShortcutFormBodies(sqlShortcutForm.value));
  const payload: SqlShortcutAction = {
    id: editingId ?? uuid(),
    label,
    shortcut: sqlShortcutForm.value.shortcut.trim(),
    sql: bodies.sql,
    enabled: existing?.enabled !== false,
  };
  if (bodies.databaseTypes) payload.databaseTypes = bodies.databaseTypes;
  if (bodies.sqlByDatabaseType) payload.sqlByDatabaseType = bodies.sqlByDatabaseType;
  const nextShortcuts = editingId ? editSqlShortcuts.value.map((item) => (item.id === editingId ? payload : item)) : [...editSqlShortcuts.value, payload];
  if (sqlShortcutsHaveConflicts(nextShortcuts, editShortcuts.value)) {
    toast(t("settings.shortcutConflict"), 3000);
    return;
  }
  editSqlShortcuts.value = nextShortcuts.map(editableSqlShortcut);
  sqlShortcutDialogOpen.value = false;
  void commitSqlShortcuts();
}

function confirmDeleteSqlShortcut(action: SqlShortcutAction) {
  if (isBuiltinSqlShortcut(action.id)) {
    toast(t("settings.sqlShortcutsBuiltinDeleteBlocked"), 3000);
    return;
  }
  if (window.confirm(t("settings.sqlShortcutsDeleteConfirm", { name: sqlShortcutDisplayLabel(action) }))) {
    deleteSqlShortcut(action.id);
  }
}

function setSqlShortcutEnabled(id: string, enabled: boolean) {
  const idx = editSqlShortcuts.value.findIndex((item) => item.id === id);
  if (idx === -1) return;
  if (enabled) {
    const next = editSqlShortcuts.value.map((item) => (item.id === id ? { ...item, enabled } : item));
    if (sqlShortcutsHaveConflicts(next, editShortcuts.value)) {
      toast(t("settings.shortcutConflict"), 3000);
      return;
    }
  }
  editSqlShortcuts.value[idx] = { ...editSqlShortcuts.value[idx], enabled };
  void commitSqlShortcuts();
}

function deleteSqlShortcut(id: string) {
  if (isBuiltinSqlShortcut(id)) return;
  editSqlShortcuts.value = editSqlShortcuts.value.filter((item) => item.id !== id);
  void commitSqlShortcuts();
}

function onSqlShortcutBindingKeydown(id: string, event: KeyboardEvent) {
  event.preventDefault();
  event.stopPropagation();
  if (editingSqlShortcutInputId.value !== id) return;
  if (event.key === "Escape") {
    editingSqlShortcutInputId.value = null;
    return;
  }
  const shortcut = eventToShortcut(event);
  if (!shortcut) return;
  // macOS 上 ⌘H/⌥⌘H 属于系统 Hide 快捷键（见 MACOS_RESERVED_SHORTCUTS），
  // 若允许记录并持久化，配置层仍会 preventDefault 并重新劫持它们，因此输入时直接拒绝。
  if (isReservedShortcut(shortcut)) {
    toast(t("settings.shortcutReserved"), 3000);
    editingSqlShortcutInputId.value = null;
    return;
  }
  sqlShortcutForm.value = { ...sqlShortcutForm.value, shortcut };
  editingSqlShortcutInputId.value = null;
}

function focusSqlShortcutInput(id: string) {
  editingSqlShortcutInputId.value = id;
  const input = document.querySelector<HTMLInputElement>(`[data-sql-shortcut-input="${id}"]`);
  requestAnimationFrame(() => {
    input?.focus();
    input?.select();
  });
}

function cancelSqlShortcutInputEdit() {
  editingSqlShortcutInputId.value = null;
}

function clearSqlShortcutBinding() {
  sqlShortcutForm.value = { ...sqlShortcutForm.value, shortcut: "" };
}

async function commitSqlShortcuts() {
  const sqlShortcuts = editSqlShortcuts.value.map(editableSqlShortcut);
  try {
    await settingsStore.updateEditorSettingsAndPersist({ sqlShortcuts });
    editEditorSettingsBase.value = {
      ...editEditorSettingsBase.value,
      sqlShortcuts: JSON.parse(JSON.stringify(sqlShortcuts)) as SqlShortcutAction[],
    };
  } catch (error) {
    applySettingsErrorToast(error);
  }
}

const uiFontPreviewValues = new Set([DEFAULT_UI_FONT_FAMILY, SYSTEM_UI_FONT_FAMILY]);

const systemFontOptions = computed(() => {
  return buildFontFamilyOptions(systemFonts.value, [editFontFamily.value]);
});

const tableFontOptions = computed(() => buildFontFamilyOptions(systemFonts.value, [editTableFontFamily.value], [DEFAULT_DATA_GRID_FONT_FAMILY]));

const aiFontOptions = computed(() => {
  const options = new Set([DEFAULT_UI_FONT_FAMILY, SYSTEM_UI_FONT_FAMILY, ...systemFonts.value.map(aiConversationFontFamilyForName)]);
  if (editAiFontFamily.value) options.add(editAiFontFamily.value);
  return [...options];
});

const uiFontOptions = computed(() => {
  const options = new Set([SYSTEM_UI_FONT_FAMILY, DEFAULT_UI_FONT_FAMILY, ...systemFontOptions.value]);
  if (editUiFontFamily.value) options.add(editUiFontFamily.value);
  return [...options];
});

function displayUiFontFamily(value: string): string {
  if (value === SYSTEM_UI_FONT_FAMILY) return t("settings.uiFontSystemDefault");
  if (value === DEFAULT_UI_FONT_FAMILY) return t("settings.uiFontAppDefault");
  return displayFontFamily(value);
}

function displayAiFontFamily(value: string): string {
  if (!value) return t("ai.conversationFontFollowInterface");
  return displayUiFontFamily(value);
}

function fontOptionStyle(value: string, selectedValue = editFontFamily.value) {
  return isPresetFontFamily(value) || uiFontPreviewValues.has(value) || value === selectedValue ? { fontFamily: value } : undefined;
}

async function loadSystemFontOptions() {
  if (systemFontsLoaded.value || systemFontsLoading.value) return;
  systemFontsLoading.value = true;
  try {
    systemFonts.value = await loadSystemFontNames();
    systemFontsLoaded.value = true;
  } catch {
    systemFonts.value = [];
  } finally {
    systemFontsLoading.value = false;
  }
}

// An import always leaves the loaded draft pending an explicit Apply, even
// when every imported value happens to equal the saved settings — without this
// the footer Apply / Apply & Close buttons stay disabled right after "载入设置"
// and the "请应用以保存" toast points at a disabled button.
// Declared before syncEditorSettingsDraftFromStore because the immediate
// settingsVisible watch calls it during setup (a later declaration would be
// hit in its temporal dead zone and crash the settings page on open).
const hasImportedSettingsPendingApply = ref(false);

function syncEditorSettingsDraftFromStore() {
  editFontFamily.value = settingsStore.editorSettings.fontFamily;
  editFontSize.value = settingsStore.editorSettings.fontSize;
  editSqlLineHeight.value = settingsStore.editorSettings.sqlLineHeight;
  editAiFontFamily.value = settingsStore.editorSettings.aiFontFamily;
  editAiFontSize.value = settingsStore.editorSettings.aiFontSize;
  editTableFontFamily.value = settingsStore.editorSettings.tableFontFamily;
  editUiFontFamily.value = settingsStore.editorSettings.uiFontFamily;
  editUiScale.value = settingsStore.editorSettings.uiScale;
  editFontSmoothing.value = settingsStore.editorSettings.fontSmoothing;
  editTheme.value = settingsStore.editorSettings.theme;
  editBackgroundImage.value = cloneBackgroundImageDraft(settingsStore.editorSettings.backgroundImage);
  pendingBackgroundImageCleanup = null;
  editCustomThemes.value = [...(settingsStore.editorSettings.customThemes.length > 0 ? settingsStore.editorSettings.customThemes : DEFAULT_CUSTOM_THEMES)];
  editActiveCustomThemeId.value = settingsStore.editorSettings.activeCustomThemeId || editCustomThemes.value[0]?.id || "default";
  editExecuteMode.value = settingsStore.editorSettings.executeMode;
  editDefaultTransactionMode.value = settingsStore.editorSettings.defaultTransactionMode;
  editKeepExplicitTransactionInAutoCommit.value = settingsStore.editorSettings.keepExplicitTransactionInAutoCommit;
  editGlobalConnectTimeoutSecs.value = settingsStore.editorSettings.globalConnectTimeoutSecs;
  editGlobalQueryTimeoutSecs.value = settingsStore.editorSettings.globalQueryTimeoutSecs;
  editGlobalWriteTimeoutSecs.value = settingsStore.editorSettings.globalWriteTimeoutSecs;
  editGlobalIdleDisconnectSecs.value = settingsStore.editorSettings.globalIdleDisconnectSecs;
  editGlobalKeepaliveIntervalSecs.value = settingsStore.editorSettings.globalKeepaliveIntervalSecs;
  editExecuteAllOnBlankLine.value = settingsStore.editorSettings.executeAllOnBlankLine;
  editShowExecutionTargetPicker.value = settingsStore.editorSettings.showExecutionTargetPicker;
  editShowStatementRunButtons.value = settingsStore.editorSettings.showStatementRunButtons;
  editLocateCursorOnGutterExecute.value = settingsStore.editorSettings.locateCursorOnGutterExecute;
  editNotifySlowQueryCompletion.value = settingsStore.editorSettings.notifySlowQueryCompletion;
  editShowLineNumbers.value = settingsStore.editorSettings.showLineNumbers;
  editShowStatementEndFoldMarkers.value = settingsStore.editorSettings.showStatementEndFoldMarkers;
  editShowCurrentStatementFrame.value = settingsStore.editorSettings.showCurrentStatementFrame;
  editShowInsertValueHints.value = settingsStore.editorSettings.showInsertValueHints;
  editShowConnectionGroupPath.value = settingsStore.editorSettings.showConnectionGroupPath;
  editAutoAliasTables.value = settingsStore.editorSettings.autoAliasTables;
  editPreferredTableAlias.value = settingsStore.editorSettings.preferredTableAlias;
  editQualifyColumnCompletions.value = settingsStore.editorSettings.qualifyColumnCompletions;
  editBatchColumnSelectionIncludeComments.value = settingsStore.editorSettings.batchColumnSelectionIncludeComments;
  editBatchColumnSelectionEnabled.value = settingsStore.editorSettings.batchColumnSelectionEnabled;
  editTableCompletionSchemaQualification.value = settingsStore.editorSettings.tableCompletionSchemaQualification;
  editInsertSpaceAfterCompletion.value = settingsStore.editorSettings.insertSpaceAfterCompletion;
  editSnippetCompletionSingleLine.value = settingsStore.editorSettings.snippetCompletionSingleLine;
  editSqlServerSpaceConfirmsCompletion.value = settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion;
  editFunctionCompletionIncludeParams.value = settingsStore.editorSettings.functionCompletionIncludeParams;
  editSequenceCompletionEnabled.value = settingsStore.editorSettings.sequenceCompletionEnabled;
  editSortCompletionColumnsAlphabetically.value = settingsStore.editorSettings.sortCompletionColumnsAlphabetically;
  editSelectFirstCompletionOnOpen.value = settingsStore.editorSettings.selectFirstCompletionOnOpen;
  editCompletionAutoActivationDelayMs.value = settingsStore.editorSettings.completionAutoActivationDelayMs;
  editCompletionTriggerMode.value = settingsStore.editorSettings.completionTriggerMode;
  editCompletionMatchMode.value = settingsStore.editorSettings.completionMatchMode;
  editExcludedCompletionItems.value = settingsStore.editorSettings.excludedCompletionItems.join("\n");
  editWordWrap.value = settingsStore.editorSettings.wordWrap;
  editShowWhitespace.value = settingsStore.editorSettings.showWhitespace;
  editDdlOpenMode.value = settingsStore.editorSettings.ddlOpenMode;
  editDdlDisplayMode.value = settingsStore.editorSettings.ddlDisplayMode;
  editVimModeEnabled.value = settingsStore.editorSettings.vimModeEnabled;
  editCaretBrowsingEnabled.value = settingsStore.editorSettings.caretBrowsingEnabled;
  editDoubleClickStringSelectionMode.value = settingsStore.editorSettings.doubleClickStringSelectionMode;
  editAutoCloseBrackets.value = settingsStore.editorSettings.autoCloseBrackets;
  editRestoreSqlFromSourcePasteEnabled.value = settingsStore.editorSettings.restoreSqlFromSourcePasteEnabled;
  editSqlSemanticDiagnosticsMode.value = settingsStore.editorSettings.sqlSemanticDiagnosticsMode;
  editConfirmDangerousSqlExecution.value = settingsStore.editorSettings.confirmDangerousSqlExecution;
  editBlockDdlExecution.value = settingsStore.editorSettings.confirmDangerousSqlExecution && settingsStore.editorSettings.blockDdlExecution;
  editContinueOnErrorOnBatch.value = settingsStore.editorSettings.continueOnErrorOnBatch;
  editConfirmUnsavedSqlClose.value = settingsStore.editorSettings.confirmUnsavedSqlClose;
  editAppCloseUnsavedTabsMode.value = settingsStore.editorSettings.appCloseUnsavedTabsMode;
  editSavedSqlOpenTargetMode.value = settingsStore.editorSettings.savedSqlOpenTargetMode;
  editAiSqlApplyTargetMode.value = settingsStore.editorSettings.aiSqlApplyTargetMode;
  editWelcomePageMode.value = settingsStore.editorSettings.welcomePageMode;
  editAppLayout.value = settingsStore.editorSettings.appLayout;
  editWebLogoPosition.value = settingsStore.editorSettings.webLogoPosition;
  editWindowControlsStyle.value = settingsStore.editorSettings.windowControlsStyle;
  editDisconnectConnectionsOnExit.value = settingsStore.editorSettings.disconnectConnectionsOnExit;
  editTabLayout.value = settingsStore.editorSettings.tabLayout;
  editTabWrapMaxRows.value = settingsStore.editorSettings.tabWrapMaxRows;
  editCrossWindowTabDragPreviewEnabled.value = settingsStore.editorSettings.crossWindowTabDragPreviewEnabled;
  editTabPlacement.value = settingsStore.editorSettings.tabPlacement;
  editQueryResultsOnRight.value = settingsStore.editorSettings.queryResultsOnRight;
  editColorizeConnectionSidebar.value = settingsStore.editorSettings.colorizeConnectionSidebar;
  editColorizeConnectionTabs.value = settingsStore.editorSettings.colorizeConnectionTabs;
  editColorizeConnectionTabsScope.value = settingsStore.editorSettings.colorizeConnectionTabsScope;
  editTabGroupMode.value = settingsStore.editorSettings.tabGroupMode;
  editTabSortMode.value = settingsStore.editorSettings.tabSortMode;
  editTabMaxWidth.value = settingsStore.editorSettings.tabMaxWidth;
  editTabDoubleClickAction.value = settingsStore.editorSettings.tabDoubleClickAction;
  editTabGroupRows.value = settingsStore.editorSettings.tabGroupRows;
  editMainWindowTitle.value = settingsStore.editorSettings.mainWindowTitle;
  editTabGroupFollowsSidebar.value = settingsStore.editorSettings.tabGroupFollowsSidebar;
  editAllowSmallMainWindow.value = settingsStore.editorSettings.allowSmallMainWindow;
  editShowColumnCommentsInHeader.value = settingsStore.editorSettings.showColumnCommentsInHeader;
  editDataGridColumnCommentsInInfoArea.value = settingsStore.editorSettings.dataGridColumnCommentsInInfoArea;
  editShowColumnTypesInHeader.value = settingsStore.editorSettings.showColumnTypesInHeader;
  editShowColumnHeaderTooltips.value = settingsStore.editorSettings.showColumnHeaderTooltips;
  editShowResultSourceDatabase.value = settingsStore.editorSettings.showResultSourceDatabase;
  editResultTabNamingMode.value = settingsStore.editorSettings.resultTabNamingMode;
  editResultTabPreferComments.value = settingsStore.editorSettings.resultTabPreferComments;
  editDataGridShowTransposeFieldMetadata.value = settingsStore.editorSettings.dataGridShowTransposeFieldMetadata;
  editDataGridTransposeMetadataInInfoColumn.value = settingsStore.editorSettings.dataGridTransposeMetadataInInfoColumn;
  editColorizeDataGridCellTypes.value = settingsStore.editorSettings.colorizeDataGridCellTypes;
  editDataGridTypeColorSchemes.value = cloneDataGridTypeColorSchemes(settingsStore.editorSettings.dataGridTypeColorSchemes);
  editActiveDataGridTypeColorSchemeId.value = settingsStore.editorSettings.activeDataGridTypeColorSchemeId;
  editDataGridThemeTypeColorSchemeIds.value = { ...settingsStore.editorSettings.dataGridThemeTypeColorSchemeIds };
  editShowIndexIndicatorsInHeader.value = settingsStore.editorSettings.showIndexIndicatorsInHeader;
  editCompactColumnHeaderActions.value = settingsStore.editorSettings.compactColumnHeaderActions;
  editQueryResultHeaderClickOpensFilter.value = settingsStore.editorSettings.queryResultHeaderClickOpensFilter;
  editHideColumnHeaderActions.value = settingsStore.editorSettings.hideColumnHeaderActions;
  editDataGridQuickEntry.value = settingsStore.editorSettings.dataGridQuickEntry;
  editDataGridFilterEditorView.value = settingsStore.editorSettings.dataGridFilterEditorView;
  editDataGridToolbarLayout.value = settingsStore.editorSettings.dataGridToolbarLayout;
  editDataGridKeepFilterEditorExpanded.value = settingsStore.editorSettings.dataGridKeepFilterEditorExpanded;
  editDataGridOrderByVisible.value = settingsStore.editorSettings.dataGridOrderByVisible;
  editDataGridWhereRatio.value = settingsStore.editorSettings.dataGridWhereRatio;
  editDataGridTextFilterPanelHeight.value = settingsStore.editorSettings.dataGridTextFilterPanelHeight;
  editDefaultAutoKeepResults.value = settingsStore.editorSettings.defaultAutoKeepResults;
  editPinResultTabOnClick.value = settingsStore.editorSettings.pinResultTabOnClick;
  editNonTabularOutput.value = settingsStore.editorSettings.nonTabularOutput;
  editMultiStatementDefaultView.value = settingsStore.editorSettings.multiStatementDefaultView;
  editDefaultExplainView.value = settingsStore.editorSettings.defaultExplainView;
  editDataGridAutoTransposeSingleRow.value = settingsStore.editorSettings.dataGridAutoTransposeSingleRow;
  editDataGridAutoLoadTableText.value = settingsStore.editorSettings.dataGridAutoLoadTableText;
  editDataGridCellDetailButtonVisible.value = settingsStore.editorSettings.dataGridCellDetailButtonVisible;
  editDataGridCellDetailDialogDefault.value = settingsStore.editorSettings.dataGridCellDetailDialogDefault;
  editDataGridSqlPreviewDialogDefault.value = settingsStore.editorSettings.dataGridSqlPreviewDialogDefault;
  editDataGridCrosshairHighlight.value = settingsStore.editorSettings.dataGridCrosshairHighlight;
  editDataGridCrosshairRowBg.value = settingsStore.editorSettings.dataGridCrosshairRowBg;
  editDataGridCrosshairColBg.value = settingsStore.editorSettings.dataGridCrosshairColBg;
  editDataGridPrimaryKeyColumnColorEnabled.value = settingsStore.editorSettings.dataGridPrimaryKeyColumnColorEnabled;
  editDataGridPrimaryKeyColumnColor.value = settingsStore.editorSettings.dataGridPrimaryKeyColumnColor;
  editDataGridNotNullColumnColorEnabled.value = settingsStore.editorSettings.dataGridNotNullColumnColorEnabled;
  editDataGridNotNullColumnColor.value = settingsStore.editorSettings.dataGridNotNullColumnColor;
  editDataGridRowPadding.value = settingsStore.editorSettings.dataGridRowPadding;
  editDataGridConnectionColors.value = settingsStore.editorSettings.dataGridConnectionColors;
  editDataGridStripedRows.value = settingsStore.editorSettings.dataGridStripedRows;
  editDataGridZebraRowBg.value = settingsStore.editorSettings.dataGridZebraRowBg;
  editDataGridResultBackground.value = settingsStore.editorSettings.dataGridResultBackground;
  editFlatteningMultiLineText.value = settingsStore.editorSettings.flatteningMultiLineText;
  editDataGridShowWhitespace.value = settingsStore.editorSettings.dataGridShowWhitespace;
  editModelGenerationTemplates.value = settingsStore.editorSettings.modelGenerationTemplates.map((template) => ({ ...template }));
  editPageSize.value = settingsStore.editorSettings.pageSize;
  editTableOpenPageSize.value = settingsStore.editorSettings.tableOpenPageSize;
  editTableOpenSortMode.value = settingsStore.editorSettings.tableOpenSortMode;
  editTableDatabaseSortDirection.value = settingsStore.editorSettings.tableDatabaseSortDirection;
  editTableLocalSortDirection.value = settingsStore.editorSettings.tableLocalSortDirection;
  editQueryResultMaxRowsEnabled.value = settingsStore.editorSettings.queryResultMaxRowsEnabled;
  editQueryResultMaxRows.value = settingsStore.editorSettings.queryResultMaxRows;
  editExternalSqlEditorMaxMb.value = settingsStore.editorSettings.externalSqlEditorMaxMb;
  editInfiniteScroll.value = settingsStore.editorSettings.infiniteScroll;
  editRegexMaxMatchCount.value = settingsStore.editorSettings.regexMaxMatchCount;
  editAutoCalculateTotalRows.value = settingsStore.editorSettings.autoCalculateTotalRows;
  editHideCommonColumns.value = settingsStore.editorSettings.hideCommonColumns;
  editHiddenCommonColumnNames.value = settingsStore.editorSettings.hiddenCommonColumnNames?.join("\n") ?? null;
  editTableColumnTemplateRows.value = tableColumnTemplateRowsFromSettings(settingsStore.editorSettings.tableColumnTemplateFields);
  editShortcuts.value = normalizeShortcutSettings(settingsStore.editorSettings.shortcuts);
  editSqlFormatter.value = normalizeSqlFormatterSettings(settingsStore.editorSettings.sqlFormatter);
  sqlFormatterConfigValid.value = true;
  editSidebarActivation.value = settingsStore.editorSettings.sidebarActivation;
  editSidebarColumnDoubleClickAction.value = settingsStore.editorSettings.sidebarColumnDoubleClickAction;
  editSidebarObjectDisplay.value = settingsStore.editorSettings.sidebarObjectDisplay;
  editSidebarSimpleHideIndexes.value = settingsStore.editorSettings.sidebarSimpleHideIndexes;
  editRoutineSourceOpenMode.value = settingsStore.editorSettings.routineSourceOpenMode;
  editSidebarTableSearchEnabled.value = settingsStore.editorSettings.sidebarTableSearchEnabled;
  editSidebarSearchOpenedDatabasesOnly.value = settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly;
  editSearchHistoryEnabled.value = settingsStore.editorSettings.searchHistoryEnabled;
  editAutoSelectActiveSidebarNode.value = settingsStore.editorSettings.autoSelectActiveSidebarNode;
  editSidebarPinDefaultDatabase.value = settingsStore.editorSettings.sidebarPinDefaultDatabase;
  editSidebarBrowseObjectsOnDatabaseActivation.value = settingsStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation;
  editSidebarAutoExpandOnDatabaseActivation.value = settingsStore.editorSettings.sidebarAutoExpandOnDatabaseActivation;
  editSidebarPreloadSqlServerLinkedServers.value = settingsStore.editorSettings.sidebarPreloadSqlServerLinkedServers;
  editSidebarTableDoubleClickAction.value = settingsStore.editorSettings.sidebarTableDoubleClickAction;
  editOpenTabsRestoreMode.value = settingsStore.editorSettings.openTabsRestoreMode;
  editAutoReloadRestoredDataTabsOnOpen.value = settingsStore.editorSettings.autoReloadRestoredDataTabsOnOpen;
  editDisconnectTabHandlingMode.value = settingsStore.editorSettings.disconnectTabHandlingMode;
  editDeleteConnectionTabHandlingMode.value = settingsStore.editorSettings.deleteConnectionTabHandlingMode;
  editRememberConnectionDatabaseOnDelete.value = settingsStore.editorSettings.rememberConnectionDatabaseOnDelete;
  editDeepLinkConnectionConfirmMode.value = settingsStore.editorSettings.deepLinkConnectionConfirmMode;
  editDuplicateTabTitleMode.value = settingsStore.editorSettings.duplicateTabTitleMode;
  editConnectionTabTitleFormat.value = settingsStore.editorSettings.connectionTabTitleFormat;
  editDataTabReuseMode.value = settingsStore.editorSettings.dataTabReuseMode;
  editOpenDataTabsNextToActive.value = settingsStore.editorSettings.openDataTabsNextToActive;
  editOpenTablesInDetachedWindow.value = settingsStore.editorSettings.openTablesInDetachedWindow;
  editPrefillNewQueryWithSelect.value = settingsStore.editorSettings.prefillNewQueryWithSelect;
  editOpenQueryOnConnectionOpen.value = settingsStore.editorSettings.openQueryOnConnectionOpen;
  editGenerateSqlIncludeDatabaseName.value = settingsStore.editorSettings.generateSqlIncludeDatabaseName;
  editGenerateSqlQuoteIdentifiers.value = settingsStore.editorSettings.generateSqlQuoteIdentifiers;
  editFormatSqlOnSqlFileSave.value = settingsStore.editorSettings.formatSqlOnSqlFileSave;
  editShowTableDdlHoverPreview.value = settingsStore.editorSettings.showTableDdlHoverPreview;
  editTableHoverLookupMode.value = settingsStore.editorSettings.tableHoverLookupMode;
  editClickTableNavigationTarget.value = settingsStore.editorSettings.clickTableNavigationTarget;
  editAutoUpdateApp.value = settingsStore.editorSettings.autoUpdateApp;
  editDriverUpdateNotificationsEnabled.value = settingsStore.editorSettings.driverUpdateNotificationsEnabled;
  editAutoUpdateDrivers.value = settingsStore.editorSettings.autoUpdateDrivers;
  editAutoUpdateJdbc.value = settingsStore.editorSettings.autoUpdateJdbc;
  editAutoUpdateMcp.value = settingsStore.editorSettings.autoUpdateMcp;
  editAutoUpdatePlugins.value = settingsStore.editorSettings.autoUpdatePlugins;
  editSidebarHiddenTablePrefixes.value = settingsStore.editorSettings.sidebarHiddenTablePrefixes.join("\n");
  editSidebarCopyTableNameSeparator.value = settingsStore.editorSettings.sidebarCopyTableNameSeparator;
  editSidebarCopyTableNameIncludeSchema.value = settingsStore.editorSettings.sidebarCopyTableNameIncludeSchema;
  editRedisKeyTemplates.value = normalizeRedisKeyTemplates(settingsStore.editorSettings.redisKeyTemplates).join("\n");
  editRedisDatabaseDisplayLimit.value = settingsStore.editorSettings.redisDatabaseDisplayLimit;
  editSidebarObjectInfoMode.value = settingsStore.editorSettings.sidebarObjectInfoMode;
  editSidebarAllowHorizontalScroll.value = settingsStore.editorSettings.sidebarAllowHorizontalScroll;
  editSidebarShowConnectionEndpoints.value = settingsStore.editorSettings.sidebarShowConnectionEndpoints;
  editSidebarShowGroupConnectionCounts.value = settingsStore.editorSettings.sidebarShowGroupConnectionCounts;
  editSidebarEmacsNavigation.value = settingsStore.editorSettings.sidebarEmacsNavigation;
  editSidebarShowPinnedObjects.value = settingsStore.editorSettings.sidebarShowPinnedObjects;
  editSidebarHoverEnabled.value = settingsStore.editorSettings.sidebarHoverEnabled;
  editSidebarHoverDelay.value = settingsStore.editorSettings.sidebarHoverDelay;
  editHoverTooltipDelayMs.value = settingsStore.editorSettings.hoverTooltipDelayMs;
  editSidebarShowTooltips.value = settingsStore.editorSettings.sidebarShowTooltips;
  editSidebarIndent.value = settingsStore.editorSettings.sidebarIndent;
  editSidebarFontSize.value = settingsStore.editorSettings.sidebarFontSize;
  editSidebarDensity.value = settingsStore.editorSettings.sidebarDensity;
  editSidebarConnectionIconStyle.value = settingsStore.editorSettings.sidebarConnectionIconStyle;
  editExportBatchSize.value = settingsStore.editorSettings.exportBatchSize;
  editPreferredExportPath.value = settingsStore.editorSettings.preferredExportPath;
  editDamengClientBinDir.value = settingsStore.editorSettings.damengClientBinDir;
  editAutoOpenExportFolder.value = settingsStore.editorSettings.autoOpenExportFolder;
  editApplyColumnFormattersOnExport.value = settingsStore.editorSettings.applyColumnFormattersOnExport;
  editCsvWithoutBom.value = settingsStore.editorSettings.csvWithoutBom;
  editCsvLongIntegerAsText.value = settingsStore.editorSettings.csvLongIntegerAsText;
  editCsvQuoteMode.value = settingsStore.editorSettings.csvQuoteMode;
  editCsvNullMode.value = settingsStore.editorSettings.csvNullMode;
  editQueryResultExportFileNameSource.value = settingsStore.editorSettings.queryResultExportFileNameSource;
  editGlobalNumberGrouping.value = settingsStore.editorSettings.globalNumberGrouping;
  editGlobalDateTimeDisplayFormat.value = settingsStore.editorSettings.globalDateTimeDisplayFormat;
  editGlobalDateTimeExportFormat.value = settingsStore.editorSettings.globalDateTimeExportFormat;
  editGlobalDateTimeImportFormat.value = settingsStore.editorSettings.globalDateTimeImportFormat;
  editExportRowLimitEnabled.value = settingsStore.editorSettings.exportRowLimitEnabled;
  editExportRowLimit.value = settingsStore.editorSettings.exportRowLimit;
  editQueryExportKeysetOptimizationEnabled.value = settingsStore.editorSettings.queryExportKeysetOptimizationEnabled;
  editUpdateDownloadSource.value = settingsStore.editorSettings.updateDownloadSource;
  editUpdateChannel.value = settingsStore.editorSettings.updateChannel;
  editToolbarItems.value = { ...settingsStore.editorSettings.toolbarItems };
  editToolbarItemOrder.value = [...settingsStore.editorSettings.toolbarItemOrder];
  editSnippets.value = settingsStore.editorSettings.snippets.map(editableSnippet);
  editSnippetTriggerKey.value = settingsStore.editorSettings.snippetTriggerKey;
  editSqlShortcuts.value = mergeDefaultSqlShortcuts(settingsStore.editorSettings.sqlShortcuts.map(editableSqlShortcut));
  editSqlVariableSubstitutionEnabled.value = settingsStore.editorSettings.sqlVariableSubstitutionEnabled;
  editSqlVariableSyntaxOverrides.value = normalizeSqlVariableSyntaxOverrides(settingsStore.editorSettings.sqlVariableSyntaxOverrides);
  editClickTableNavigationTarget.value = settingsStore.editorSettings.clickTableNavigationTarget;
  editObjectBrowserAutoOpenDetailPanel.value = settingsStore.editorSettings.objectBrowserAutoOpenDetailPanel;
  editEditorSettingsBase.value = editorSettingsDraftFromSettings(settingsStore.editorSettings);
  hasImportedSettingsPendingApply.value = false;
}

// Mirror of syncEditorSettingsDraftFromStore for loading draft values into
// the edit refs. Draft values are already settings-shaped and normalized, so
// this only performs the ref-specific representations (joined textarea
// strings, grid rows, editable snippet copies). Accepts a key subset so a
// partial update (settings import) writes exactly the listed refs and leaves
// every other in-progress edit untouched. The base snapshot is intentionally
// left untouched: changed values stay unapplied until the user clicks Apply,
// exactly like hand-edited draft values.
const editorSettingsDraftRefs: EditorSettingsDraftRefMap = {
  fontFamily: editFontFamily,
  fontSize: editFontSize,
  sqlLineHeight: editSqlLineHeight,
  tableFontFamily: editTableFontFamily,
  uiFontFamily: editUiFontFamily,
  uiScale: editUiScale,
  fontSmoothing: editFontSmoothing,
  theme: editTheme,
  backgroundImage: editBackgroundImage,
  customThemes: editCustomThemes,
  activeCustomThemeId: editActiveCustomThemeId,
  executeMode: editExecuteMode,
  executeAllOnBlankLine: editExecuteAllOnBlankLine,
  showExecutionTargetPicker: editShowExecutionTargetPicker,
  showStatementRunButtons: editShowStatementRunButtons,
  locateCursorOnGutterExecute: editLocateCursorOnGutterExecute,
  notifySlowQueryCompletion: editNotifySlowQueryCompletion,
  showLineNumbers: editShowLineNumbers,
  showStatementEndFoldMarkers: editShowStatementEndFoldMarkers,
  showCurrentStatementFrame: editShowCurrentStatementFrame,
  showInsertValueHints: editShowInsertValueHints,
  showConnectionGroupPath: editShowConnectionGroupPath,
  autoAliasTables: editAutoAliasTables,
  preferredTableAlias: editPreferredTableAlias,
  qualifyColumnCompletions: editQualifyColumnCompletions,
  batchColumnSelectionIncludeComments: editBatchColumnSelectionIncludeComments,
  batchColumnSelectionEnabled: editBatchColumnSelectionEnabled,
  tableCompletionSchemaQualification: editTableCompletionSchemaQualification,
  insertSpaceAfterCompletion: editInsertSpaceAfterCompletion,
  snippetCompletionSingleLine: editSnippetCompletionSingleLine,
  sqlServerSpaceConfirmsCompletion: editSqlServerSpaceConfirmsCompletion,
  functionCompletionIncludeParams: editFunctionCompletionIncludeParams,
  sequenceCompletionEnabled: editSequenceCompletionEnabled,
  sortCompletionColumnsAlphabetically: editSortCompletionColumnsAlphabetically,
  selectFirstCompletionOnOpen: editSelectFirstCompletionOnOpen,
  completionAutoActivationDelayMs: editCompletionAutoActivationDelayMs,
  wordWrap: editWordWrap,
  showWhitespace: editShowWhitespace,
  ddlOpenMode: editDdlOpenMode,
  ddlDisplayMode: editDdlDisplayMode,
  vimModeEnabled: editVimModeEnabled,
  caretBrowsingEnabled: editCaretBrowsingEnabled,
  doubleClickStringSelectionMode: editDoubleClickStringSelectionMode,
  autoCloseBrackets: editAutoCloseBrackets,
  restoreSqlFromSourcePasteEnabled: editRestoreSqlFromSourcePasteEnabled,
  sqlSemanticDiagnosticsMode: editSqlSemanticDiagnosticsMode,
  confirmDangerousSqlExecution: editConfirmDangerousSqlExecution,
  blockDdlExecution: editBlockDdlExecution,
  confirmUnsavedSqlClose: editConfirmUnsavedSqlClose,
  appCloseUnsavedTabsMode: editAppCloseUnsavedTabsMode,
  savedSqlOpenTargetMode: editSavedSqlOpenTargetMode,
  aiSqlApplyTargetMode: editAiSqlApplyTargetMode,
  welcomePageMode: editWelcomePageMode,
  appLayout: editAppLayout,
  webLogoPosition: editWebLogoPosition,
  windowControlsStyle: editWindowControlsStyle,
  disconnectConnectionsOnExit: editDisconnectConnectionsOnExit,
  tabLayout: editTabLayout,
  tabWrapMaxRows: editTabWrapMaxRows,
  crossWindowTabDragPreviewEnabled: editCrossWindowTabDragPreviewEnabled,
  tabPlacement: editTabPlacement,
  queryResultsOnRight: editQueryResultsOnRight,
  colorizeConnectionSidebar: editColorizeConnectionSidebar,
  colorizeConnectionTabs: editColorizeConnectionTabs,
  colorizeConnectionTabsScope: editColorizeConnectionTabsScope,
  tabGroupMode: editTabGroupMode,
  tabSortMode: editTabSortMode,
  tabMaxWidth: editTabMaxWidth,
  tabDoubleClickAction: editTabDoubleClickAction,
  tabGroupRows: editTabGroupRows,
  mainWindowTitle: editMainWindowTitle,
  tabGroupFollowsSidebar: editTabGroupFollowsSidebar,
  allowSmallMainWindow: editAllowSmallMainWindow,
  showColumnCommentsInHeader: editShowColumnCommentsInHeader,
  dataGridColumnCommentsInInfoArea: editDataGridColumnCommentsInInfoArea,
  showColumnTypesInHeader: editShowColumnTypesInHeader,
  showColumnHeaderTooltips: editShowColumnHeaderTooltips,
  showResultSourceDatabase: editShowResultSourceDatabase,
  resultTabNamingMode: editResultTabNamingMode,
  resultTabPreferComments: editResultTabPreferComments,
  dataGridShowTransposeFieldMetadata: editDataGridShowTransposeFieldMetadata,
  dataGridTransposeMetadataInInfoColumn: editDataGridTransposeMetadataInInfoColumn,
  colorizeDataGridCellTypes: editColorizeDataGridCellTypes,
  dataGridTypeColorSchemes: editDataGridTypeColorSchemes,
  activeDataGridTypeColorSchemeId: editActiveDataGridTypeColorSchemeId,
  dataGridThemeTypeColorSchemeIds: editDataGridThemeTypeColorSchemeIds,
  showIndexIndicatorsInHeader: editShowIndexIndicatorsInHeader,
  compactColumnHeaderActions: editCompactColumnHeaderActions,
  queryResultHeaderClickOpensFilter: editQueryResultHeaderClickOpensFilter,
  hideColumnHeaderActions: editHideColumnHeaderActions,
  dataGridQuickEntry: editDataGridQuickEntry,
  dataGridFilterEditorView: editDataGridFilterEditorView,
  dataGridToolbarLayout: editDataGridToolbarLayout,
  dataGridKeepFilterEditorExpanded: editDataGridKeepFilterEditorExpanded,
  dataGridOrderByVisible: editDataGridOrderByVisible,
  dataGridWhereRatio: editDataGridWhereRatio,
  dataGridTextFilterPanelHeight: editDataGridTextFilterPanelHeight,
  defaultAutoKeepResults: editDefaultAutoKeepResults,
  pinResultTabOnClick: editPinResultTabOnClick,
  nonTabularOutput: editNonTabularOutput,
  multiStatementDefaultView: editMultiStatementDefaultView,
  defaultExplainView: editDefaultExplainView,
  dataGridAutoTransposeSingleRow: editDataGridAutoTransposeSingleRow,
  dataGridAutoLoadTableText: editDataGridAutoLoadTableText,
  dataGridCellDetailButtonVisible: editDataGridCellDetailButtonVisible,
  dataGridCellDetailDialogDefault: editDataGridCellDetailDialogDefault,
  dataGridSqlPreviewDialogDefault: editDataGridSqlPreviewDialogDefault,
  dataGridCrosshairHighlight: editDataGridCrosshairHighlight,
  dataGridCrosshairRowBg: editDataGridCrosshairRowBg,
  dataGridCrosshairColBg: editDataGridCrosshairColBg,
  dataGridPrimaryKeyColumnColorEnabled: editDataGridPrimaryKeyColumnColorEnabled,
  dataGridPrimaryKeyColumnColor: editDataGridPrimaryKeyColumnColor,
  dataGridNotNullColumnColorEnabled: editDataGridNotNullColumnColorEnabled,
  dataGridNotNullColumnColor: editDataGridNotNullColumnColor,
  dataGridRowPadding: editDataGridRowPadding,
  dataGridConnectionColors: editDataGridConnectionColors,
  dataGridStripedRows: editDataGridStripedRows,
  dataGridZebraRowBg: editDataGridZebraRowBg,
  dataGridResultBackground: editDataGridResultBackground,
  pageSize: editPageSize,
  tableOpenPageSize: editTableOpenPageSize,
  tableOpenSortMode: editTableOpenSortMode,
  tableDatabaseSortDirection: editTableDatabaseSortDirection,
  tableLocalSortDirection: editTableLocalSortDirection,
  queryResultMaxRowsEnabled: editQueryResultMaxRowsEnabled,
  queryResultMaxRows: editQueryResultMaxRows,
  externalSqlEditorMaxMb: editExternalSqlEditorMaxMb,
  infiniteScroll: editInfiniteScroll,
  regexMaxMatchCount: editRegexMaxMatchCount,
  autoCalculateTotalRows: editAutoCalculateTotalRows,
  flatteningMultiLineText: editFlatteningMultiLineText,
  dataGridShowWhitespace: editDataGridShowWhitespace,
  shortcuts: editShortcuts,
  sqlFormatter: editSqlFormatter,
  sidebarActivation: editSidebarActivation,
  sidebarColumnDoubleClickAction: editSidebarColumnDoubleClickAction,
  sidebarObjectDisplay: editSidebarObjectDisplay,
  sidebarSimpleHideIndexes: editSidebarSimpleHideIndexes,
  routineSourceOpenMode: editRoutineSourceOpenMode,
  sidebarTableSearchEnabled: editSidebarTableSearchEnabled,
  sidebarSearchOpenedDatabasesOnly: editSidebarSearchOpenedDatabasesOnly,
  searchHistoryEnabled: editSearchHistoryEnabled,
  autoSelectActiveSidebarNode: editAutoSelectActiveSidebarNode,
  sidebarPinDefaultDatabase: editSidebarPinDefaultDatabase,
  sidebarBrowseObjectsOnDatabaseActivation: editSidebarBrowseObjectsOnDatabaseActivation,
  sidebarAutoExpandOnDatabaseActivation: editSidebarAutoExpandOnDatabaseActivation,
  sidebarPreloadSqlServerLinkedServers: editSidebarPreloadSqlServerLinkedServers,
  sidebarTableDoubleClickAction: editSidebarTableDoubleClickAction,
  openTabsRestoreMode: editOpenTabsRestoreMode,
  autoReloadRestoredDataTabsOnOpen: editAutoReloadRestoredDataTabsOnOpen,
  disconnectTabHandlingMode: editDisconnectTabHandlingMode,
  deleteConnectionTabHandlingMode: editDeleteConnectionTabHandlingMode,
  rememberConnectionDatabaseOnDelete: editRememberConnectionDatabaseOnDelete,
  deepLinkConnectionConfirmMode: editDeepLinkConnectionConfirmMode,
  duplicateTabTitleMode: editDuplicateTabTitleMode,
  connectionTabTitleFormat: editConnectionTabTitleFormat,
  dataTabReuseMode: editDataTabReuseMode,
  openDataTabsNextToActive: editOpenDataTabsNextToActive,
  openTablesInDetachedWindow: editOpenTablesInDetachedWindow,
  prefillNewQueryWithSelect: editPrefillNewQueryWithSelect,
  openQueryOnConnectionOpen: editOpenQueryOnConnectionOpen,
  generateSqlIncludeDatabaseName: editGenerateSqlIncludeDatabaseName,
  generateSqlQuoteIdentifiers: editGenerateSqlQuoteIdentifiers,
  formatSqlOnSqlFileSave: editFormatSqlOnSqlFileSave,
  showTableDdlHoverPreview: editShowTableDdlHoverPreview,
  tableHoverLookupMode: editTableHoverLookupMode,
  updateNotificationsEnabled: editAutoUpdateApp,
  autoDownloadUpdates: editAutoUpdateApp,
  autoUpdateApp: editAutoUpdateApp,
  driverUpdateNotificationsEnabled: editDriverUpdateNotificationsEnabled,
  autoUpdateDrivers: editAutoUpdateDrivers,
  autoUpdateJdbc: editAutoUpdateJdbc,
  autoUpdateMcp: editAutoUpdateMcp,
  autoUpdatePlugins: editAutoUpdatePlugins,
  sidebarObjectInfoMode: editSidebarObjectInfoMode,
  sidebarAllowHorizontalScroll: editSidebarAllowHorizontalScroll,
  sidebarShowConnectionEndpoints: editSidebarShowConnectionEndpoints,
  sidebarShowGroupConnectionCounts: editSidebarShowGroupConnectionCounts,
  sidebarEmacsNavigation: editSidebarEmacsNavigation,
  sidebarShowPinnedObjects: editSidebarShowPinnedObjects,
  sidebarHoverEnabled: editSidebarHoverEnabled,
  sidebarHoverDelay: editSidebarHoverDelay,
  hoverTooltipDelayMs: editHoverTooltipDelayMs,
  sidebarShowTooltips: editSidebarShowTooltips,
  sidebarIndent: editSidebarIndent,
  sidebarFontSize: editSidebarFontSize,
  sidebarDensity: editSidebarDensity,
  sidebarConnectionIconStyle: editSidebarConnectionIconStyle,
  sidebarHiddenTablePrefixes: editSidebarHiddenTablePrefixes,
  sidebarCopyTableNameSeparator: editSidebarCopyTableNameSeparator,
  sidebarCopyTableNameIncludeSchema: editSidebarCopyTableNameIncludeSchema,
  redisKeyTemplates: editRedisKeyTemplates,
  redisDatabaseDisplayLimit: editRedisDatabaseDisplayLimit,
  exportBatchSize: editExportBatchSize,
  preferredExportPath: editPreferredExportPath,
  damengClientBinDir: editDamengClientBinDir,
  autoOpenExportFolder: editAutoOpenExportFolder,
  applyColumnFormattersOnExport: editApplyColumnFormattersOnExport,
  csvWithoutBom: editCsvWithoutBom,
  csvLongIntegerAsText: editCsvLongIntegerAsText,
  csvQuoteMode: editCsvQuoteMode,
  csvNullMode: editCsvNullMode,
  queryResultExportFileNameSource: editQueryResultExportFileNameSource,
  exportRowLimitEnabled: editExportRowLimitEnabled,
  exportRowLimit: editExportRowLimit,
  queryExportKeysetOptimizationEnabled: editQueryExportKeysetOptimizationEnabled,
  globalNumberGrouping: editGlobalNumberGrouping,
  globalDateTimeDisplayFormat: editGlobalDateTimeDisplayFormat,
  globalDateTimeExportFormat: editGlobalDateTimeExportFormat,
  globalDateTimeImportFormat: editGlobalDateTimeImportFormat,
  updateDownloadSource: editUpdateDownloadSource,
  updateChannel: editUpdateChannel,
  toolbarItems: editToolbarItems,
  toolbarItemOrder: editToolbarItemOrder,
  snippets: editSnippets,
  snippetTriggerKey: editSnippetTriggerKey,
  sqlShortcuts: editSqlShortcuts,
  sqlVariableSubstitutionEnabled: editSqlVariableSubstitutionEnabled,
  sqlVariableSyntaxOverrides: editSqlVariableSyntaxOverrides,
  continueOnErrorOnBatch: editContinueOnErrorOnBatch,
  clickTableNavigationTarget: editClickTableNavigationTarget,
  objectBrowserAutoOpenDetailPanel: editObjectBrowserAutoOpenDetailPanel,
  completionTriggerMode: editCompletionTriggerMode,
  completionMatchMode: editCompletionMatchMode,
  excludedCompletionItems: editExcludedCompletionItems,
  defaultTransactionMode: editDefaultTransactionMode,
  keepExplicitTransactionInAutoCommit: editKeepExplicitTransactionInAutoCommit,
  globalConnectTimeoutSecs: editGlobalConnectTimeoutSecs,
  globalQueryTimeoutSecs: editGlobalQueryTimeoutSecs,
  globalWriteTimeoutSecs: editGlobalWriteTimeoutSecs,
  globalIdleDisconnectSecs: editGlobalIdleDisconnectSecs,
  globalKeepaliveIntervalSecs: editGlobalKeepaliveIntervalSecs,
  hideCommonColumns: editHideCommonColumns,
  hiddenCommonColumnNames: editHiddenCommonColumnNames,
  tableColumnTemplateFields: editTableColumnTemplateRows,
  modelGenerationTemplates: editModelGenerationTemplates,
};

function applyEditorSettingsKeysToRefs(draft: EditorSettingsDraft, keys: readonly EditorSettingsDraftKey[]) {
  applyEditorSettingsDraftToRefs(draft, keys, editorSettingsDraftRefs, {
    customThemes: (value) => [...(value as CustomTheme[])],
    dataGridTypeColorSchemes: (value) => cloneDataGridTypeColorSchemes(value as DataGridTypeColorScheme[]),
    hiddenCommonColumnNames: (value) => (value as string[] | null)?.join("\n") ?? null,
    tableColumnTemplateFields: (value) => tableColumnTemplateRowsFromSettings(value as string[]),
    modelGenerationTemplates: (value) => (value as EditorSettings["modelGenerationTemplates"]).map((template) => ({ ...template })),
    shortcuts: (value) => normalizeShortcutSettings(value as Parameters<typeof normalizeShortcutSettings>[0]),
    sqlFormatter: (value) => normalizeSqlFormatterSettings(value as SqlFormatterSettings),
    sidebarHiddenTablePrefixes: (value) => (value as string[]).join("\n"),
    excludedCompletionItems: (value) => (value as string[]).join("\n"),
    redisKeyTemplates: (value) => normalizeRedisKeyTemplates(value as string[]).join("\n"),
    toolbarItems: (value) => ({ ...(value as EditorSettings["toolbarItems"]) }),
    toolbarItemOrder: (value) => [...(value as EditorSettings["toolbarItemOrder"])],
    snippets: (value) => (value as SqlSnippet[]).map(editableSnippet),
    sqlShortcuts: (value) => mergeDefaultSqlShortcuts((value as SqlShortcutAction[]).map(editableSqlShortcut)),
    sqlVariableSyntaxOverrides: (value) => normalizeSqlVariableSyntaxOverrides(value as EditorSettings["sqlVariableSyntaxOverrides"]),
    backgroundImage: (value) => cloneBackgroundImageDraft(value as BackgroundImageSettings),
  });
}
// Sync from store when dialog opens
watch(
  () => settingsVisible.value,
  (open) => {
    if (open) {
      syncEditorSettingsDraftFromStore();
      void historyRetention.load();
      void mcpHistoryRetention.load();
      editShowTrayIcon.value = settingsStore.desktopSettings.show_tray_icon;
      editMinimizeToTrayOnStart.value = settingsStore.desktopSettings.minimize_to_tray_on_start;
      editLinuxFloatingFrameEnabled.value = settingsStore.desktopSettings.linux_floating_frame_enabled ?? true;
      editQuitOnClose.value = settingsStore.desktopSettings.quit_on_close;
      editIconTheme.value = settingsStore.desktopSettings.icon_theme;
      editDebugLoggingEnabled.value = settingsStore.desktopSettings.debug_logging_enabled;
      editMetadataCacheMaxMemoryMb.value = settingsStore.desktopSettings.metadata_cache_max_memory_mb;
      editDuckDbWorkerProcessIsolation.value = settingsStore.desktopSettings.duckdb_worker_process_isolation;
      editSidebarTablePageSize.value = settingsStore.desktopSettings.sidebar_table_page_size ?? DEFAULT_SIDEBAR_TABLE_PAGE_SIZE;
    } else {
      historyRetention.discard();
      mcpHistoryRetention.discard();
      clearThemePaletteOptionPreview();
      clearUiFontOptionPreview();
      restoreLocaleOptionPreview();
    }
  },
  { immediate: true },
);

watch(
  () => settingsStore.settingsPageActive,
  (active) => {
    if (isSettingsPage.value && !active) {
      clearThemePaletteOptionPreview();
      clearUiFontOptionPreview();
      restoreLocaleOptionPreview();
    }
  },
  { immediate: true },
);

watch(
  () => settingsStore.editorSettings,
  () => {
    if (settingsVisible.value && !hasEditorDraftChanges.value) {
      syncEditorSettingsDraftFromStore();
    }
  },
  { deep: true },
);

// 行 → 同作用域冲突对象（必顶阻断）。保留 map 形态是为了能算“重复对数”：
// 行级列表会把同一对重复计两次（双向各一次），而摘要文案说的是“几组重复”。
const shortcutConflictMap = computed(() => {
  const conflicts: Partial<Record<ShortcutActionId, ShortcutActionId>> = {};
  for (const definition of SHORTCUT_DEFINITIONS) {
    const conflict = findShortcutConflict(definition.id, editShortcuts.value[definition.id], editShortcuts.value);
    if (conflict) conflicts[definition.id] = conflict;
  }
  return conflicts;
});
const shortcutConflicts = computed(() => Object.keys(shortcutConflictMap.value) as ShortcutActionId[]);
// 行 → 跨作用域同键对象（**仅提示**，不进应用门禁）。不同作用域共用组合是
// 有意的设计（find / focusSearch 默认都是 Mod+F，运行时按焦点路由），所以这里
// 只用于展示；normalizeShortcutSettings 的占用判定依旧只看同作用域。
const crossScopeShortcutConflicts = computed(() => findCrossScopeShortcutConflicts(editShortcuts.value));
const shortcutConflictPairCount = computed(() => countShortcutConflictPairs(shortcutConflictMap.value));
const sqlShortcutConflicts = computed(() => findSqlShortcutConflicts(editSqlShortcuts.value, editShortcuts.value));
const hasSqlShortcutConflicts = computed(() => sqlShortcutConflicts.value.length > 0);
const shortcutSearchQuery = ref("");
// #11787：快捷键页签的「键盘录入」态。录入结果写进上面同一个搜索框，因此过滤、
// 冲突徽章、作用域分组、空态全部沿用既有管线，不新增第二套过滤口径。
const shortcutRecording = ref(false);
// 录入态下窗口是否处于激活状态。窗口不在前台时按下的键会被其它应用（或系统）先拿走，
// DBX 收不到任何事件——提示行必须把这件事说出来，否则「静默待命」看起来就是功能失灵。
const shortcutRecordingWindowActive = ref(true);
// 录入态靠「焦点元素带 data-shortcut-recorder」让 App.vue 的两个 capture 阶段
// 全局快捷键处理器让路（见 App.vue 的 handleGlobalSearchKeydownCapture）。属性只在
// 录入态渲染：非录入时焦点停在这个按钮上的行为与普通按钮完全一致。
const SHORTCUT_RECORDER_SELECTOR = '[data-settings-search-id="shortcuts"] [data-shortcut-recorder]';
const collapsedShortcutScopes = ref<Set<ShortcutScope>>(new Set());
const formatterEditorShortcutIds: ShortcutActionId[] = [
  "formatSql",
  "toggleLineComment",
  "toggleLineCommentAndAdvance",
  "find",
  "replace",
  "saveSql",
  "acceptCompletion",
  "triggerCompletion",
  "indentMore",
  "indentLess",
  "insertLineBelow",
  "duplicateLine",
  "deleteLine",
  "moveLineUp",
  "moveLineDown",
  "copyLineUp",
  "copyLineDown",
  "undo",
  "redo",
  "selectAll",
  "uppercaseSelection",
  "lowercaseSelection",
  "toggleCaseSelection",
  "toggleFold",
  "foldAll",
  "unfoldAll",
];
const formatterEditorShortcutDefinitions = computed(() => formatterEditorShortcutIds.map((id) => SHORTCUT_DEFINITIONS.find((definition) => definition.id === id)).filter((definition): definition is (typeof SHORTCUT_DEFINITIONS)[number] => !!definition));
function shortcutReverseHint(definition: ShortcutDefinition): string {
  if (definition.id !== "tabSwitcher") return "";
  const reverse = tabSwitcherReverseShortcut(editShortcuts.value.tabSwitcher);
  return reverse ? formatShortcutPill(reverse) : "";
}

const filteredShortcutDefinitions = computed(() => {
  const query = shortcutSearchQuery.value.trim().toLowerCase();
  if (!query) return SHORTCUT_DEFINITIONS;
  // #11632：组合键单独按“去空白”形式比较，用户写 Ctrl+T / Ctrl + T / ⌘T 都能命中。
  // ID、功能名、作用域仍按原文匹配——把 query 整体去空白会让 "new query" 这类多词标签失配。
  const shortcutQuery = normalizeShortcutSearch(shortcutSearchQuery.value);
  return SHORTCUT_DEFINITIONS.filter((definition) => {
    const scope = t(shortcutScopeLabelKey(definition.scope));
    const shortcut = formatShortcutPill(editShortcuts.value[definition.id]);
    if (normalizeShortcutSearch(shortcut).includes(shortcutQuery)) return true;
    const reverseShortcut = shortcutReverseHint(definition);
    if (reverseShortcut && normalizeShortcutSearch(reverseShortcut).includes(shortcutQuery)) return true;
    return [definition.id, t(definition.labelKey), scope].some((value) => value.toLowerCase().includes(query));
  });
});

// 搜索时顶部徽章与组头摘要要和列表同口径：冲突判定仍全局（上面两个 find* 的
// 输入不变），展示层只统计“可见行或其冲突对方”参与的冲突，清空搜索即恢复
// 全局。应用门禁（页脚“冲突阻止应用”与 Apply 禁用）刻意保持全局口径，不随
// 搜索缩小——保存约束与当前视图无关。
const shortcutSearchActive = computed(() => shortcutSearchQuery.value.trim().length > 0);
const visibleShortcutIds = computed(() => new Set(filteredShortcutDefinitions.value.map((definition) => definition.id)));
const visibleShortcutConflictMap = computed(() => (shortcutSearchActive.value ? filterShortcutConflictsByVisibleIds(shortcutConflictMap.value, visibleShortcutIds.value) : shortcutConflictMap.value));
const visibleCrossScopeShortcutConflicts = computed(() => (shortcutSearchActive.value ? filterShortcutConflictsByVisibleIds(crossScopeShortcutConflicts.value, visibleShortcutIds.value) : crossScopeShortcutConflicts.value));
const visibleShortcutConflictIds = computed(() => Object.keys(visibleShortcutConflictMap.value) as ShortcutActionId[]);
const visibleCrossScopeShortcutConflictIds = computed(() => Object.keys(visibleCrossScopeShortcutConflicts.value) as ShortcutActionId[]);
const visibleShortcutConflictPairCount = computed(() => countShortcutConflictPairs(visibleShortcutConflictMap.value));
const visibleCrossScopeShortcutPairCount = computed(() => countShortcutConflictPairs(visibleCrossScopeShortcutConflicts.value));

// 二级归类：快捷键页签按作用域分组展示。顺序即运行时优先级——越外层先响应，
// 用户读到的顺序与事件实际分发顺序一致。
const SHORTCUT_SCOPE_ORDER: readonly ShortcutScope[] = ["global", "debug", "editor", "grid", "search", "sidebar"];

function shortcutScopeLabelKey(scope: ShortcutScope): string {
  if (scope === "debug") return "plDebug.start.title";
  return `settings.shortcutScope${scope[0].toUpperCase()}${scope.slice(1)}`;
}

function shortcutScopeHintKey(scope: ShortcutScope): string {
  if (scope === "debug") return "plDebug.shortcutsHint";
  return `settings.shortcutScopeHint${scope[0].toUpperCase()}${scope.slice(1)}`;
}

function shortcutScopeIcon(scope: ShortcutScope) {
  switch (scope) {
    case "global":
      return Globe;
    case "debug":
    case "editor":
      return Code;
    case "grid":
      return Table;
    case "search":
      return Search;
    default:
      return PanelLeft;
  }
}

interface ShortcutScopeGroup {
  scope: ShortcutScope;
  label: string;
  hint: string;
  definitions: ShortcutDefinition[];
  unboundCount: number;
  conflictCount: number;
  crossScopeCount: number;
  conflictPairCount: number;
  crossScopePairCount: number;
}

// 计数一律基于“当前可见行”（受搜索过滤影响）：组头是它下方那份列表的摘要，
// 拿全局总数会导致搜索时组头数目与实际行数对不上。
const shortcutScopeGroups = computed<ShortcutScopeGroup[]>(() =>
  SHORTCUT_SCOPE_ORDER.map((scope) => {
    const definitions = filteredShortcutDefinitions.value.filter((definition) => definition.scope === scope);
    // 组内“N 组重复”与上方徽章同口径：判定全局，统计只看“可见行或其冲突对方”。
    const groupIds = new Set(definitions.map((definition) => definition.id));
    return {
      scope,
      label: t(shortcutScopeLabelKey(scope)),
      hint: t(shortcutScopeHintKey(scope)),
      definitions,
      unboundCount: definitions.filter((definition) => !editShortcuts.value[definition.id]).length,
      conflictCount: definitions.filter((definition) => shortcutConflictMap.value[definition.id]).length,
      crossScopeCount: definitions.filter((definition) => (crossScopeShortcutConflicts.value[definition.id] ?? []).length > 0).length,
      conflictPairCount: countShortcutConflictPairs(filterShortcutConflictsByVisibleIds(shortcutConflictMap.value, groupIds)),
      crossScopePairCount: countShortcutConflictPairs(filterShortcutConflictsByVisibleIds(crossScopeShortcutConflicts.value, groupIds)),
    };
  }).filter((group) => group.definitions.length > 0),
);

function shortcutScopeContentId(scope: ShortcutScope): string {
  return `shortcut-scope-content-${scope}`;
}

function isShortcutScopeExpanded(group: ShortcutScopeGroup): boolean {
  // Keep manually collapsed groups visible while searching so matching rows
  // cannot be hidden. The Set itself is left untouched, so clearing search
  // restores the user's previous collapsed state.
  return shortcutSearchQuery.value.trim().length > 0 || !collapsedShortcutScopes.value.has(group.scope);
}

function toggleShortcutScope(scope: ShortcutScope) {
  const next = new Set(collapsedShortcutScopes.value);
  if (next.has(scope)) next.delete(scope);
  else next.add(scope);
  collapsedShortcutScopes.value = next;
}

function isShortcutModified(definition: ShortcutDefinition): boolean {
  return editShortcuts.value[definition.id] !== definition.defaultShortcut;
}

function shortcutDefinitionById(actionId: ShortcutActionId): ShortcutDefinition | undefined {
  return SHORTCUT_DEFINITIONS.find((definition) => definition.id === actionId);
}

// 同作用域冲突的浮层文案：说清“与谁重复”与“为什么必须改”。
function shortcutConflictTooltipText(definition: ShortcutDefinition): string {
  const partnerId = shortcutConflictMap.value[definition.id];
  const partner = partnerId ? shortcutDefinitionById(partnerId) : undefined;
  if (!partner) return "";
  return t("settings.shortcutConflictTooltip", { label: t(partner.labelKey), scope: t(shortcutScopeLabelKey(partner.scope)) });
}

// 跨作用域同键的浮层文案：列全对方动作及其作用域，并说明“无需处理”。
function shortcutCrossScopeTooltipText(definition: ShortcutDefinition): string {
  const others = crossScopeShortcutConflicts.value[definition.id] ?? [];
  const targets = others
    .map((actionId) => shortcutDefinitionById(actionId))
    .filter((partner): partner is ShortcutDefinition => !!partner)
    .map((partner) => `${t(shortcutScopeLabelKey(partner.scope))} · ${t(partner.labelKey)}`)
    .join(t("settings.shortcutCrossScopeTooltipSeparator"));
  if (!targets) return "";
  return t("settings.shortcutCrossScopeTooltip", { targets });
}

function shortcutHasCrossScopeConflict(definition: ShortcutDefinition): boolean {
  return (crossScopeShortcutConflicts.value[definition.id] ?? []).length > 0;
}

// 行级浮层的唯一入口：优先讲阻断性冲突（同作用域），其次才是跨作用域提示。
// 返回空串时 LightTooltip 不展示（hasContent 为假），无需额外开关。
function shortcutConflictHintText(definition: ShortcutDefinition): string {
  return shortcutConflictTooltipText(definition) || shortcutCrossScopeTooltipText(definition);
}
const hasShortcutConflicts = computed(() => shortcutConflicts.value.length > 0);
const shortcutsChanged = computed(() => JSON.stringify(editShortcuts.value) !== JSON.stringify(editEditorSettingsBase.value.shortcuts));
const sqlShortcutsChanged = computed(() => JSON.stringify(editSqlShortcuts.value) !== JSON.stringify(editEditorSettingsBase.value.sqlShortcuts));
const duckDbWorkerSettingsRequireRestart = computed(() => editDuckDbWorkerProcessIsolation.value !== startupDuckDbWorkerProcessIsolation.value || normalizeDuckDbWorkerMaxProcesses(editDuckDbWorkerMaxProcesses.value) !== startupDuckDbWorkerMaxProcesses.value);
const hasBlockingShortcutConflicts = computed(() => {
  const shortcutDraftTouched = shortcutsChanged.value || sqlShortcutsChanged.value;
  if (!shortcutDraftTouched) return false;
  return hasShortcutConflicts.value || hasSqlShortcutConflicts.value;
});
const hasBlockingFormatterConfig = computed(() => activeSettingsTab.value === "formatter" && !sqlFormatterConfigValid.value);
// 上限小于每页行数时该组合一定不会生效，提示与 aria-invalid 始终跟随这一事实。
const queryResultRowLimitViolated = computed(() => editQueryResultMaxRowsEnabled.value && editQueryResultMaxRows.value < editPageSize.value);
// 但只有用户在本对话框里动过相关草稿时才拦截「应用」：结果网格右下角的「设为默认」
// 可以在不改动本对话框的情况下先落盘 pageSize，若仍然拦截，用户只想换字体/主题也会
// 被永久禁用的「应用」按钮挡住（issue #9994）。与上方快捷键冲突的判定口径保持一致。
const queryResultRowLimitDraftTouched = computed(
  () =>
    editQueryResultMaxRowsEnabled.value !== editEditorSettingsBase.value.queryResultMaxRowsEnabled ||
    normalizeQueryResultMaxRowsDraft(editQueryResultMaxRows.value) !== normalizeQueryResultMaxRowsDraft(editEditorSettingsBase.value.queryResultMaxRows) ||
    normalizeTableOpenPageSizeDraft(editPageSize.value) !== normalizeTableOpenPageSizeDraft(editEditorSettingsBase.value.pageSize),
);
const hasBlockingQueryResultRowLimit = computed(() => queryResultRowLimitViolated.value && queryResultRowLimitDraftTouched.value);
const hasApplyBlocker = computed(
  () => historyRetention.invalid.value || mcpHistoryRetention.invalid.value || historyRetentionSaving.value || mcpHistoryRetentionSaving.value || hasBlockingShortcutConflicts.value || hasBlockingFormatterConfig.value || hasBlockingQueryResultRowLimit.value || preferredTableAliasInvalid.value,
);

async function cleanupMcpHistory() {
  if (mcpHistoryCleanupLoading.value) return;
  mcpHistoryCleanupLoading.value = true;
  try {
    const deleted = await cleanupMcpHistoryRetention();
    toast(t("settings.mcpHistoryCleanupCompleted", { count: deleted }));
  } catch (error) {
    toast(t("settings.mcpHistoryCleanupFailed", { error: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    mcpHistoryCleanupLoading.value = false;
  }
}

function hasChanges(): boolean {
  return (
    historyRetention.changed.value ||
    mcpHistoryRetention.changed.value ||
    hasImportedSettingsPendingApply.value ||
    hasEditorDraftChanges.value ||
    editLinuxFloatingFrameEnabled.value !== (settingsStore.desktopSettings.linux_floating_frame_enabled ?? true) ||
    editShowTrayIcon.value !== settingsStore.desktopSettings.show_tray_icon ||
    editMinimizeToTrayOnStart.value !== settingsStore.desktopSettings.minimize_to_tray_on_start ||
    editQuitOnClose.value !== settingsStore.desktopSettings.quit_on_close ||
    editIconTheme.value !== settingsStore.desktopSettings.icon_theme ||
    editDebugLoggingEnabled.value !== settingsStore.desktopSettings.debug_logging_enabled ||
    editMetadataCacheMaxMemoryMb.value !== settingsStore.desktopSettings.metadata_cache_max_memory_mb ||
    editDuckDbWorkerProcessIsolation.value !== settingsStore.desktopSettings.duckdb_worker_process_isolation ||
    normalizeDuckDbWorkerMaxProcesses(editDuckDbWorkerMaxProcesses.value) !== settingsStore.desktopSettings.duckdb_worker_max_processes ||
    editSidebarTablePageSize.value !== (settingsStore.desktopSettings.sidebar_table_page_size ?? DEFAULT_SIDEBAR_TABLE_PAGE_SIZE) ||
    mcpPolicyHasUnsavedChanges() ||
    dataMaskingHasUnsavedChanges()
  );
}

async function persistSettings() {
  if (hasApplyBlocker.value) return;
  await historyRetention.save();
  await mcpHistoryRetention.save();
  editSidebarHoverDelay.value = normalizeSidebarHoverDelay(editSidebarHoverDelay.value);
  commitCompletionAutoActivationDelayInput();
  const editorSettingsPatch = editorSettingsPatchFromDraft(currentEditorSettingsDraft(), editEditorSettingsBase.value);
  const sidebarObjectDisplayChanged = editorSettingsPatch.sidebarObjectDisplay !== undefined && editorSettingsPatch.sidebarObjectDisplay !== settingsStore.editorSettings.sidebarObjectDisplay;
  const sidebarTablePageSizeChanged = editSidebarTablePageSize.value !== (settingsStore.desktopSettings.sidebar_table_page_size ?? DEFAULT_SIDEBAR_TABLE_PAGE_SIZE);
  if (Object.keys(editorSettingsPatch).length > 0) {
    settingsStore.updateEditorSettings(editorSettingsPatch);
    await settingsStore.persistEditorSettings();
    editEditorSettingsBase.value = editorSettingsDraftFromSettings(settingsStore.editorSettings);
    // updateEditorSettings clamps out-of-range values; reflect the clamped
    // result back into the input so an out-of-range draft doesn't keep
    // reporting unsaved changes after a successful apply.
    editRedisDatabaseDisplayLimit.value = settingsStore.editorSettings.redisDatabaseDisplayLimit;
    editConfirmDangerousSqlExecution.value = settingsStore.editorSettings.confirmDangerousSqlExecution;
    editBlockDdlExecution.value = settingsStore.editorSettings.blockDdlExecution;
    editPreferredExportPath.value = settingsStore.editorSettings.preferredExportPath;
    editDamengClientBinDir.value = settingsStore.editorSettings.damengClientBinDir;
    // 同理：落盘口径可能改写键位（跨平台默认键、保留键回退），草稿要跟着回到
    // 落盘值，避免面板卡在“未保存”无法应用（#9881）。
    editShortcuts.value = normalizeShortcutSettings(settingsStore.editorSettings.shortcuts);
    // 全局超时同样会被落盘口径截断（连接 1~300、查询 0~3600），回填避免输入框残留越界值（#13233）。
    editGlobalConnectTimeoutSecs.value = settingsStore.editorSettings.globalConnectTimeoutSecs;
    editGlobalQueryTimeoutSecs.value = settingsStore.editorSettings.globalQueryTimeoutSecs;
    editGlobalWriteTimeoutSecs.value = settingsStore.editorSettings.globalWriteTimeoutSecs;
    editGlobalIdleDisconnectSecs.value = settingsStore.editorSettings.globalIdleDisconnectSecs;
    editGlobalKeepaliveIntervalSecs.value = settingsStore.editorSettings.globalKeepaliveIntervalSecs;
    // Propagate changed globals onto connections that inherit them, matching
    // ConnectionDialog.persistGlobalTimeoutDrafts.
    if (
      editorSettingsPatch.globalConnectTimeoutSecs !== undefined ||
      editorSettingsPatch.globalQueryTimeoutSecs !== undefined ||
      editorSettingsPatch.globalWriteTimeoutSecs !== undefined ||
      editorSettingsPatch.globalIdleDisconnectSecs !== undefined ||
      editorSettingsPatch.globalKeepaliveIntervalSecs !== undefined
    ) {
      await connectionStore.applyGlobalTimeouts({
        connectTimeoutSecs: editorSettingsPatch.globalConnectTimeoutSecs,
        queryTimeoutSecs: editorSettingsPatch.globalQueryTimeoutSecs,
        writeTimeoutSecs: editorSettingsPatch.globalWriteTimeoutSecs,
        idleDisconnectSecs: editorSettingsPatch.globalIdleDisconnectSecs,
        keepaliveIntervalSecs: editorSettingsPatch.globalKeepaliveIntervalSecs,
      });
    }
  }
  if (pendingBackgroundImageCleanup) {
    const cleanupPath = pendingBackgroundImageCleanup;
    pendingBackgroundImageCleanup = null;
    void clearBackgroundImage(cleanupPath).catch(() => {});
  }
  const metadataCacheMaxMemoryMb = normalizeMetadataCacheMemoryMb(editMetadataCacheMaxMemoryMb.value);
  await settingsStore.updateDesktopSettings({
    show_tray_icon: editShowTrayIcon.value,
    minimize_to_tray_on_start: editMinimizeToTrayOnStart.value,
    linux_floating_frame_enabled: editLinuxFloatingFrameEnabled.value,
    quit_on_close: editQuitOnClose.value,
    close_action_prompted: desktopCloseBehaviorResetPending.value ? false : true,
    icon_theme: editIconTheme.value,
    debug_logging_enabled: editDebugLoggingEnabled.value,
    metadata_cache_max_memory_mb: metadataCacheMaxMemoryMb,
    duckdb_worker_process_isolation: editDuckDbWorkerProcessIsolation.value,
    duckdb_worker_max_processes: normalizeDuckDbWorkerMaxProcesses(editDuckDbWorkerMaxProcesses.value),
    sidebar_table_page_size: editSidebarTablePageSize.value,
  });
  editMetadataCacheMaxMemoryMb.value = settingsStore.desktopSettings.metadata_cache_max_memory_mb;
  // 同理：≤0 会被 normalizeDesktopSettings 回退默认值，回填草稿避免 hasChanges() 粘住
  // （与 #9881 快捷键 / #13233 超时同一类）。
  editSidebarTablePageSize.value = settingsStore.desktopSettings.sidebar_table_page_size ?? DEFAULT_SIDEBAR_TABLE_PAGE_SIZE;
  desktopCloseBehaviorResetPending.value = false;
  hasImportedSettingsPendingApply.value = false;
  if (sidebarObjectDisplayChanged) {
    await connectionStore.refreshAllTree();
  } else if (sidebarTablePageSizeChanged) {
    await connectionStore.refreshSidebarObjectPagination();
  }
  await commitMcpPolicyDraft();
  await commitDataMaskingPolicyDraft();
}

function applySettingsErrorToast(error: unknown) {
  toast(t("settings.applyFailed", { error: error instanceof Error ? error.message : String(error) }), 5000);
}

// Shared apply entrypoint used by both "Apply" and "Apply & Close". Persists the
// current draft and reports failure explicitly instead of silently swallowing it
// (persistSettings() has several awaited persistence steps with no try/catch, so a
// rejected save used to leave "Apply" silent and made "Apply & Close" unclosable with
// no feedback). Returns whether persistence succeeded so the close path only proceeds
// once the settings are actually saved.
async function applySettingsForResult(): Promise<boolean> {
  try {
    await persistSettings();
    return true;
  } catch (error) {
    applySettingsErrorToast(error);
    return false;
  }
}

async function applySettings() {
  await applySettingsForResult();
}

async function applySettingsAndClose() {
  // With nothing staged there is nothing to persist, so the button only closes.
  // It used to be disabled in that state, which read as "the button does
  // nothing" (#13862).
  if (!hasChanges()) {
    closeSettings();
    return;
  }
  if (await applySettingsForResult()) {
    closeSettings();
  }
}

// Ctrl+S on the settings page behaves like the "Apply" button: persist the draft
// but stay open (the shortcut means "save", not "save and quit"). Mirrors the
// button's own disabled state so a key press cannot bypass an apply blocker, and
// never fires when there is nothing to persist.
async function applySettingsFromShortcut() {
  if (!hasChanges()) return;
  await applySettings();
}

async function restartDbxForDuckDbIsolation() {
  if (duckDbRestarting.value || hasApplyBlocker.value || isWeb) return;
  duckDbRestarting.value = true;
  try {
    await persistSettings();
    await relaunchApp();
  } catch (e: any) {
    toast(t("settings.restartDbxFailed", { error: e?.message || String(e) }), 5000);
  } finally {
    duckDbRestarting.value = false;
  }
}

function resetDefaultsForTab(tab: SettingsCategory) {
  // Restoring defaults exits any in-progress shortcut capture so the affected
  // rows return to their initial (non-editing) state instead of staying stuck
  // in edit mode (#9066). Cleared unconditionally because the edit state can
  // leak across tab switches (shortcuts/formatter tabs share the table).
  editingShortcutId.value = null;
  if (tab === "editor") {
    editFontFamily.value = DEFAULT_EDITOR_SETTINGS.fontFamily;
    editFontSize.value = DEFAULT_EDITOR_SETTINGS.fontSize;
    editSqlLineHeight.value = DEFAULT_EDITOR_SETTINGS.sqlLineHeight;
    editExecuteMode.value = DEFAULT_EDITOR_SETTINGS.executeMode;
    editDefaultTransactionMode.value = DEFAULT_EDITOR_SETTINGS.defaultTransactionMode;
    editKeepExplicitTransactionInAutoCommit.value = DEFAULT_EDITOR_SETTINGS.keepExplicitTransactionInAutoCommit;
    editGlobalConnectTimeoutSecs.value = DEFAULT_EDITOR_SETTINGS.globalConnectTimeoutSecs;
    editGlobalQueryTimeoutSecs.value = DEFAULT_EDITOR_SETTINGS.globalQueryTimeoutSecs;
    editGlobalWriteTimeoutSecs.value = DEFAULT_EDITOR_SETTINGS.globalWriteTimeoutSecs;
    editGlobalIdleDisconnectSecs.value = DEFAULT_EDITOR_SETTINGS.globalIdleDisconnectSecs;
    editGlobalKeepaliveIntervalSecs.value = DEFAULT_EDITOR_SETTINGS.globalKeepaliveIntervalSecs;
    editExecuteAllOnBlankLine.value = DEFAULT_EDITOR_SETTINGS.executeAllOnBlankLine;
    editShowExecutionTargetPicker.value = DEFAULT_EDITOR_SETTINGS.showExecutionTargetPicker;
    editShowStatementRunButtons.value = DEFAULT_EDITOR_SETTINGS.showStatementRunButtons;
    editLocateCursorOnGutterExecute.value = DEFAULT_EDITOR_SETTINGS.locateCursorOnGutterExecute;
    editNotifySlowQueryCompletion.value = DEFAULT_EDITOR_SETTINGS.notifySlowQueryCompletion;
    editShowLineNumbers.value = DEFAULT_EDITOR_SETTINGS.showLineNumbers;
    editShowStatementEndFoldMarkers.value = DEFAULT_EDITOR_SETTINGS.showStatementEndFoldMarkers;
    editShowCurrentStatementFrame.value = DEFAULT_EDITOR_SETTINGS.showCurrentStatementFrame;
    editShowInsertValueHints.value = DEFAULT_EDITOR_SETTINGS.showInsertValueHints;
    editShowConnectionGroupPath.value = DEFAULT_EDITOR_SETTINGS.showConnectionGroupPath;
    editAutoAliasTables.value = DEFAULT_EDITOR_SETTINGS.autoAliasTables;
    editPreferredTableAlias.value = DEFAULT_EDITOR_SETTINGS.preferredTableAlias;
    editQualifyColumnCompletions.value = DEFAULT_EDITOR_SETTINGS.qualifyColumnCompletions;
    editBatchColumnSelectionIncludeComments.value = DEFAULT_EDITOR_SETTINGS.batchColumnSelectionIncludeComments;
    editBatchColumnSelectionEnabled.value = DEFAULT_EDITOR_SETTINGS.batchColumnSelectionEnabled;
    editTableCompletionSchemaQualification.value = DEFAULT_EDITOR_SETTINGS.tableCompletionSchemaQualification;
    editInsertSpaceAfterCompletion.value = DEFAULT_EDITOR_SETTINGS.insertSpaceAfterCompletion;
    editSnippetCompletionSingleLine.value = DEFAULT_EDITOR_SETTINGS.snippetCompletionSingleLine;
    editSqlServerSpaceConfirmsCompletion.value = DEFAULT_EDITOR_SETTINGS.sqlServerSpaceConfirmsCompletion;
    editFunctionCompletionIncludeParams.value = DEFAULT_EDITOR_SETTINGS.functionCompletionIncludeParams;
    editSequenceCompletionEnabled.value = DEFAULT_EDITOR_SETTINGS.sequenceCompletionEnabled;
    editSortCompletionColumnsAlphabetically.value = DEFAULT_EDITOR_SETTINGS.sortCompletionColumnsAlphabetically;
    editSelectFirstCompletionOnOpen.value = DEFAULT_EDITOR_SETTINGS.selectFirstCompletionOnOpen;
    editCompletionAutoActivationDelayMs.value = DEFAULT_EDITOR_SETTINGS.completionAutoActivationDelayMs;
    editCompletionTriggerMode.value = DEFAULT_EDITOR_SETTINGS.completionTriggerMode;
    editCompletionMatchMode.value = DEFAULT_EDITOR_SETTINGS.completionMatchMode;
    editExcludedCompletionItems.value = DEFAULT_EDITOR_SETTINGS.excludedCompletionItems.join("\n");
    editWordWrap.value = DEFAULT_EDITOR_SETTINGS.wordWrap;
    editShowWhitespace.value = DEFAULT_EDITOR_SETTINGS.showWhitespace;
    editDdlOpenMode.value = DEFAULT_EDITOR_SETTINGS.ddlOpenMode;
    editDdlDisplayMode.value = DEFAULT_EDITOR_SETTINGS.ddlDisplayMode;
    editVimModeEnabled.value = DEFAULT_EDITOR_SETTINGS.vimModeEnabled;
    editCaretBrowsingEnabled.value = DEFAULT_EDITOR_SETTINGS.caretBrowsingEnabled;
    editDoubleClickStringSelectionMode.value = DEFAULT_EDITOR_SETTINGS.doubleClickStringSelectionMode;
    editAutoCloseBrackets.value = DEFAULT_EDITOR_SETTINGS.autoCloseBrackets;
    editRestoreSqlFromSourcePasteEnabled.value = DEFAULT_EDITOR_SETTINGS.restoreSqlFromSourcePasteEnabled;
    editSqlSemanticDiagnosticsMode.value = DEFAULT_EDITOR_SETTINGS.sqlSemanticDiagnosticsMode;
    editConfirmDangerousSqlExecution.value = DEFAULT_EDITOR_SETTINGS.confirmDangerousSqlExecution;
    editBlockDdlExecution.value = DEFAULT_EDITOR_SETTINGS.blockDdlExecution;
    editContinueOnErrorOnBatch.value = DEFAULT_EDITOR_SETTINGS.continueOnErrorOnBatch;
    editConfirmUnsavedSqlClose.value = DEFAULT_EDITOR_SETTINGS.confirmUnsavedSqlClose;
    editAppCloseUnsavedTabsMode.value = DEFAULT_EDITOR_SETTINGS.appCloseUnsavedTabsMode;
    editSavedSqlOpenTargetMode.value = DEFAULT_EDITOR_SETTINGS.savedSqlOpenTargetMode;
    editAiSqlApplyTargetMode.value = DEFAULT_EDITOR_SETTINGS.aiSqlApplyTargetMode;
    editShowTableDdlHoverPreview.value = DEFAULT_EDITOR_SETTINGS.showTableDdlHoverPreview;
    editTableHoverLookupMode.value = DEFAULT_EDITOR_SETTINGS.tableHoverLookupMode;
    editExternalSqlEditorMaxMb.value = DEFAULT_EDITOR_SETTINGS.externalSqlEditorMaxMb;
    editClickTableNavigationTarget.value = DEFAULT_EDITOR_SETTINGS.clickTableNavigationTarget;
    editSqlVariableSubstitutionEnabled.value = DEFAULT_EDITOR_SETTINGS.sqlVariableSubstitutionEnabled;
    editSqlVariableSyntaxOverrides.value = normalizeSqlVariableSyntaxOverrides(DEFAULT_EDITOR_SETTINGS.sqlVariableSyntaxOverrides);
  } else if (tab === "formatter") {
    editSqlFormatter.value = normalizeSqlFormatterSettings(DEFAULT_EDITOR_SETTINGS.sqlFormatter);
    sqlFormatterConfigValid.value = true;
  } else if (tab === "appearance") {
    editToolbarItems.value = { ...DEFAULT_EDITOR_SETTINGS.toolbarItems };
    editToolbarItemOrder.value = [...DEFAULT_EDITOR_SETTINGS.toolbarItemOrder];
    editTableFontFamily.value = DEFAULT_EDITOR_SETTINGS.tableFontFamily;
    editUiFontFamily.value = DEFAULT_EDITOR_SETTINGS.uiFontFamily;
    editUiScale.value = DEFAULT_EDITOR_SETTINGS.uiScale;
    editFontSmoothing.value = DEFAULT_EDITOR_SETTINGS.fontSmoothing;
    editTheme.value = DEFAULT_EDITOR_SETTINGS.theme;
    editCustomThemes.value = [...DEFAULT_EDITOR_SETTINGS.customThemes];
    editActiveCustomThemeId.value = DEFAULT_EDITOR_SETTINGS.activeCustomThemeId;
    editWelcomePageMode.value = DEFAULT_EDITOR_SETTINGS.welcomePageMode;
    editSidebarConnectionIconStyle.value = DEFAULT_EDITOR_SETTINGS.sidebarConnectionIconStyle;
    editAppLayout.value = DEFAULT_EDITOR_SETTINGS.appLayout;
    editWebLogoPosition.value = DEFAULT_EDITOR_SETTINGS.webLogoPosition;
    editWindowControlsStyle.value = DEFAULT_EDITOR_SETTINGS.windowControlsStyle;
    editDisconnectConnectionsOnExit.value = DEFAULT_EDITOR_SETTINGS.disconnectConnectionsOnExit;
    editTabLayout.value = DEFAULT_EDITOR_SETTINGS.tabLayout;
    editTabWrapMaxRows.value = DEFAULT_EDITOR_SETTINGS.tabWrapMaxRows;
    editCrossWindowTabDragPreviewEnabled.value = DEFAULT_EDITOR_SETTINGS.crossWindowTabDragPreviewEnabled;
    editTabPlacement.value = DEFAULT_EDITOR_SETTINGS.tabPlacement;
    editQueryResultsOnRight.value = DEFAULT_EDITOR_SETTINGS.queryResultsOnRight;
    editColorizeConnectionSidebar.value = DEFAULT_EDITOR_SETTINGS.colorizeConnectionSidebar;
    editColorizeConnectionTabs.value = DEFAULT_EDITOR_SETTINGS.colorizeConnectionTabs;
    editColorizeConnectionTabsScope.value = DEFAULT_EDITOR_SETTINGS.colorizeConnectionTabsScope;
    editTabGroupMode.value = DEFAULT_EDITOR_SETTINGS.tabGroupMode;
    editTabSortMode.value = DEFAULT_EDITOR_SETTINGS.tabSortMode;
    editTabMaxWidth.value = DEFAULT_EDITOR_SETTINGS.tabMaxWidth;
    editTabDoubleClickAction.value = DEFAULT_EDITOR_SETTINGS.tabDoubleClickAction;
    editTabGroupRows.value = DEFAULT_EDITOR_SETTINGS.tabGroupRows;
    editMainWindowTitle.value = DEFAULT_EDITOR_SETTINGS.mainWindowTitle;
    editTabGroupFollowsSidebar.value = DEFAULT_EDITOR_SETTINGS.tabGroupFollowsSidebar;
    editAllowSmallMainWindow.value = DEFAULT_EDITOR_SETTINGS.allowSmallMainWindow;
    editShowTrayIcon.value = DEFAULT_DESKTOP_SETTINGS.show_tray_icon;
    editMinimizeToTrayOnStart.value = DEFAULT_DESKTOP_SETTINGS.minimize_to_tray_on_start;
    editLinuxFloatingFrameEnabled.value = DEFAULT_DESKTOP_SETTINGS.linux_floating_frame_enabled ?? true;
    editQuitOnClose.value = DEFAULT_DESKTOP_SETTINGS.quit_on_close;
    desktopCloseBehaviorResetPending.value = true;
    editIconTheme.value = DEFAULT_DESKTOP_SETTINGS.icon_theme;
    editDebugLoggingEnabled.value = DEFAULT_DESKTOP_SETTINGS.debug_logging_enabled;
    editMetadataCacheMaxMemoryMb.value = DEFAULT_DESKTOP_SETTINGS.metadata_cache_max_memory_mb;
  } else if (tab === "navigation") {
    editSidebarTablePageSize.value = DEFAULT_SIDEBAR_TABLE_PAGE_SIZE;
    editSidebarActivation.value = DEFAULT_EDITOR_SETTINGS.sidebarActivation;
    editSidebarColumnDoubleClickAction.value = DEFAULT_EDITOR_SETTINGS.sidebarColumnDoubleClickAction;
    editSidebarObjectDisplay.value = DEFAULT_EDITOR_SETTINGS.sidebarObjectDisplay;
    editSidebarSimpleHideIndexes.value = DEFAULT_EDITOR_SETTINGS.sidebarSimpleHideIndexes;
    editRoutineSourceOpenMode.value = DEFAULT_EDITOR_SETTINGS.routineSourceOpenMode;
    editSidebarTableSearchEnabled.value = DEFAULT_EDITOR_SETTINGS.sidebarTableSearchEnabled;
    editSidebarSearchOpenedDatabasesOnly.value = DEFAULT_EDITOR_SETTINGS.sidebarSearchOpenedDatabasesOnly;
    editSearchHistoryEnabled.value = DEFAULT_EDITOR_SETTINGS.searchHistoryEnabled;
    editAutoSelectActiveSidebarNode.value = DEFAULT_EDITOR_SETTINGS.autoSelectActiveSidebarNode;
    editSidebarPinDefaultDatabase.value = DEFAULT_EDITOR_SETTINGS.sidebarPinDefaultDatabase;
    editSidebarBrowseObjectsOnDatabaseActivation.value = DEFAULT_EDITOR_SETTINGS.sidebarBrowseObjectsOnDatabaseActivation;
    editSidebarAutoExpandOnDatabaseActivation.value = DEFAULT_EDITOR_SETTINGS.sidebarAutoExpandOnDatabaseActivation;
    editSidebarPreloadSqlServerLinkedServers.value = DEFAULT_EDITOR_SETTINGS.sidebarPreloadSqlServerLinkedServers;
    editSidebarTableDoubleClickAction.value = DEFAULT_EDITOR_SETTINGS.sidebarTableDoubleClickAction;
    editOpenTabsRestoreMode.value = DEFAULT_EDITOR_SETTINGS.openTabsRestoreMode;
    editAutoReloadRestoredDataTabsOnOpen.value = DEFAULT_EDITOR_SETTINGS.autoReloadRestoredDataTabsOnOpen;
    editDisconnectTabHandlingMode.value = DEFAULT_EDITOR_SETTINGS.disconnectTabHandlingMode;
    editDeleteConnectionTabHandlingMode.value = DEFAULT_EDITOR_SETTINGS.deleteConnectionTabHandlingMode;
    editRememberConnectionDatabaseOnDelete.value = DEFAULT_EDITOR_SETTINGS.rememberConnectionDatabaseOnDelete;
    editDeepLinkConnectionConfirmMode.value = DEFAULT_EDITOR_SETTINGS.deepLinkConnectionConfirmMode;
    editDuplicateTabTitleMode.value = DEFAULT_EDITOR_SETTINGS.duplicateTabTitleMode;
    editConnectionTabTitleFormat.value = DEFAULT_EDITOR_SETTINGS.connectionTabTitleFormat;
    editDataTabReuseMode.value = DEFAULT_EDITOR_SETTINGS.dataTabReuseMode;
    editOpenDataTabsNextToActive.value = DEFAULT_EDITOR_SETTINGS.openDataTabsNextToActive;
    editOpenTablesInDetachedWindow.value = DEFAULT_EDITOR_SETTINGS.openTablesInDetachedWindow;
    editPrefillNewQueryWithSelect.value = DEFAULT_EDITOR_SETTINGS.prefillNewQueryWithSelect;
    editOpenQueryOnConnectionOpen.value = DEFAULT_EDITOR_SETTINGS.openQueryOnConnectionOpen;
    editGenerateSqlIncludeDatabaseName.value = DEFAULT_EDITOR_SETTINGS.generateSqlIncludeDatabaseName;
    editGenerateSqlQuoteIdentifiers.value = DEFAULT_EDITOR_SETTINGS.generateSqlQuoteIdentifiers;
    editFormatSqlOnSqlFileSave.value = DEFAULT_EDITOR_SETTINGS.formatSqlOnSqlFileSave;
    editClickTableNavigationTarget.value = DEFAULT_EDITOR_SETTINGS.clickTableNavigationTarget;
    editObjectBrowserAutoOpenDetailPanel.value = DEFAULT_EDITOR_SETTINGS.objectBrowserAutoOpenDetailPanel;
    editSidebarObjectInfoMode.value = DEFAULT_EDITOR_SETTINGS.sidebarObjectInfoMode;
    editSidebarAllowHorizontalScroll.value = DEFAULT_EDITOR_SETTINGS.sidebarAllowHorizontalScroll;
    editSidebarShowConnectionEndpoints.value = DEFAULT_EDITOR_SETTINGS.sidebarShowConnectionEndpoints;
    editSidebarShowGroupConnectionCounts.value = DEFAULT_EDITOR_SETTINGS.sidebarShowGroupConnectionCounts;
    editSidebarEmacsNavigation.value = DEFAULT_EDITOR_SETTINGS.sidebarEmacsNavigation;
    editSidebarShowPinnedObjects.value = DEFAULT_EDITOR_SETTINGS.sidebarShowPinnedObjects;
    editSidebarHoverEnabled.value = DEFAULT_EDITOR_SETTINGS.sidebarHoverEnabled;
    editSidebarHoverDelay.value = DEFAULT_EDITOR_SETTINGS.sidebarHoverDelay;
    editHoverTooltipDelayMs.value = DEFAULT_EDITOR_SETTINGS.hoverTooltipDelayMs;
    editSidebarShowTooltips.value = DEFAULT_EDITOR_SETTINGS.sidebarShowTooltips;
    editSidebarIndent.value = DEFAULT_EDITOR_SETTINGS.sidebarIndent;
    editSidebarFontSize.value = DEFAULT_EDITOR_SETTINGS.sidebarFontSize;
    editSidebarDensity.value = DEFAULT_EDITOR_SETTINGS.sidebarDensity;
    editSidebarHiddenTablePrefixes.value = DEFAULT_EDITOR_SETTINGS.sidebarHiddenTablePrefixes.join("\n");
    editSidebarCopyTableNameSeparator.value = DEFAULT_EDITOR_SETTINGS.sidebarCopyTableNameSeparator;
    editSidebarCopyTableNameIncludeSchema.value = DEFAULT_EDITOR_SETTINGS.sidebarCopyTableNameIncludeSchema;
  } else if (tab === "data") {
    historyRetention.reset();
    mcpHistoryRetention.reset();
    editShowColumnCommentsInHeader.value = DEFAULT_EDITOR_SETTINGS.showColumnCommentsInHeader;
    editDataGridColumnCommentsInInfoArea.value = DEFAULT_EDITOR_SETTINGS.dataGridColumnCommentsInInfoArea;
    editShowColumnTypesInHeader.value = DEFAULT_EDITOR_SETTINGS.showColumnTypesInHeader;
    editShowColumnHeaderTooltips.value = DEFAULT_EDITOR_SETTINGS.showColumnHeaderTooltips;
    editShowResultSourceDatabase.value = DEFAULT_EDITOR_SETTINGS.showResultSourceDatabase;
    editResultTabNamingMode.value = DEFAULT_EDITOR_SETTINGS.resultTabNamingMode;
    editResultTabPreferComments.value = DEFAULT_EDITOR_SETTINGS.resultTabPreferComments;
    editDataGridShowTransposeFieldMetadata.value = DEFAULT_EDITOR_SETTINGS.dataGridShowTransposeFieldMetadata;
    editDataGridTransposeMetadataInInfoColumn.value = DEFAULT_EDITOR_SETTINGS.dataGridTransposeMetadataInInfoColumn;
    editColorizeDataGridCellTypes.value = DEFAULT_EDITOR_SETTINGS.colorizeDataGridCellTypes;
    // Back to the built-in palette, but keep the user's saved schemes available.
    editActiveDataGridTypeColorSchemeId.value = DEFAULT_EDITOR_SETTINGS.activeDataGridTypeColorSchemeId;
    editDataGridThemeTypeColorSchemeIds.value = { ...DEFAULT_EDITOR_SETTINGS.dataGridThemeTypeColorSchemeIds };
    editShowIndexIndicatorsInHeader.value = DEFAULT_EDITOR_SETTINGS.showIndexIndicatorsInHeader;
    editCompactColumnHeaderActions.value = DEFAULT_EDITOR_SETTINGS.compactColumnHeaderActions;
    editQueryResultHeaderClickOpensFilter.value = DEFAULT_EDITOR_SETTINGS.queryResultHeaderClickOpensFilter;
    editHideColumnHeaderActions.value = DEFAULT_EDITOR_SETTINGS.hideColumnHeaderActions;
    editDataGridQuickEntry.value = DEFAULT_EDITOR_SETTINGS.dataGridQuickEntry;
    editDataGridFilterEditorView.value = DEFAULT_EDITOR_SETTINGS.dataGridFilterEditorView;
    editDataGridToolbarLayout.value = DEFAULT_EDITOR_SETTINGS.dataGridToolbarLayout;
    editDataGridKeepFilterEditorExpanded.value = DEFAULT_EDITOR_SETTINGS.dataGridKeepFilterEditorExpanded;
    editDataGridOrderByVisible.value = DEFAULT_EDITOR_SETTINGS.dataGridOrderByVisible;
    editDataGridWhereRatio.value = DEFAULT_EDITOR_SETTINGS.dataGridWhereRatio;
    editDataGridTextFilterPanelHeight.value = DEFAULT_EDITOR_SETTINGS.dataGridTextFilterPanelHeight;
    editDefaultAutoKeepResults.value = DEFAULT_EDITOR_SETTINGS.defaultAutoKeepResults;
    editPinResultTabOnClick.value = DEFAULT_EDITOR_SETTINGS.pinResultTabOnClick;
    editNonTabularOutput.value = DEFAULT_EDITOR_SETTINGS.nonTabularOutput;
    editMultiStatementDefaultView.value = DEFAULT_EDITOR_SETTINGS.multiStatementDefaultView;
    editDefaultExplainView.value = DEFAULT_EDITOR_SETTINGS.defaultExplainView;
    editDataGridAutoTransposeSingleRow.value = DEFAULT_EDITOR_SETTINGS.dataGridAutoTransposeSingleRow;
    editDataGridAutoLoadTableText.value = DEFAULT_EDITOR_SETTINGS.dataGridAutoLoadTableText;
    editDataGridCellDetailButtonVisible.value = DEFAULT_EDITOR_SETTINGS.dataGridCellDetailButtonVisible;
    editDataGridCellDetailDialogDefault.value = DEFAULT_EDITOR_SETTINGS.dataGridCellDetailDialogDefault;
    editDataGridSqlPreviewDialogDefault.value = DEFAULT_EDITOR_SETTINGS.dataGridSqlPreviewDialogDefault;
    editDataGridCrosshairHighlight.value = DEFAULT_EDITOR_SETTINGS.dataGridCrosshairHighlight;
    editDataGridCrosshairRowBg.value = DEFAULT_EDITOR_SETTINGS.dataGridCrosshairRowBg;
    editDataGridCrosshairColBg.value = DEFAULT_EDITOR_SETTINGS.dataGridCrosshairColBg;
    editDataGridPrimaryKeyColumnColorEnabled.value = DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColorEnabled;
    editDataGridPrimaryKeyColumnColor.value = DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColor;
    editDataGridNotNullColumnColorEnabled.value = DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColorEnabled;
    editDataGridNotNullColumnColor.value = DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColor;
    editDataGridRowPadding.value = DEFAULT_EDITOR_SETTINGS.dataGridRowPadding;
    editDataGridConnectionColors.value = DEFAULT_EDITOR_SETTINGS.dataGridConnectionColors;
    editDataGridStripedRows.value = DEFAULT_EDITOR_SETTINGS.dataGridStripedRows;
    editDataGridZebraRowBg.value = DEFAULT_EDITOR_SETTINGS.dataGridZebraRowBg;
    editDataGridResultBackground.value = DEFAULT_EDITOR_SETTINGS.dataGridResultBackground;
    editFlatteningMultiLineText.value = DEFAULT_EDITOR_SETTINGS.flatteningMultiLineText;
    editDataGridShowWhitespace.value = DEFAULT_EDITOR_SETTINGS.dataGridShowWhitespace;
    editModelGenerationTemplates.value = DEFAULT_EDITOR_SETTINGS.modelGenerationTemplates.map((template) => ({ ...template }));
    editPageSize.value = DEFAULT_EDITOR_SETTINGS.pageSize;
    editTableOpenPageSize.value = DEFAULT_EDITOR_SETTINGS.tableOpenPageSize;
    editTableOpenSortMode.value = DEFAULT_EDITOR_SETTINGS.tableOpenSortMode;
    editTableDatabaseSortDirection.value = DEFAULT_EDITOR_SETTINGS.tableDatabaseSortDirection;
    editTableLocalSortDirection.value = DEFAULT_EDITOR_SETTINGS.tableLocalSortDirection;
    editQueryResultMaxRowsEnabled.value = DEFAULT_EDITOR_SETTINGS.queryResultMaxRowsEnabled;
    editQueryResultMaxRows.value = DEFAULT_EDITOR_SETTINGS.queryResultMaxRows;
    editInfiniteScroll.value = DEFAULT_EDITOR_SETTINGS.infiniteScroll;
    editRegexMaxMatchCount.value = DEFAULT_EDITOR_SETTINGS.regexMaxMatchCount;
    editAutoCalculateTotalRows.value = DEFAULT_EDITOR_SETTINGS.autoCalculateTotalRows;
    editDuckDbWorkerProcessIsolation.value = DEFAULT_DESKTOP_SETTINGS.duckdb_worker_process_isolation;
    editDuckDbWorkerMaxProcesses.value = DEFAULT_DESKTOP_SETTINGS.duckdb_worker_max_processes;
    editHideCommonColumns.value = DEFAULT_EDITOR_SETTINGS.hideCommonColumns;
    editHiddenCommonColumnNames.value = null;
    editTableColumnTemplateRows.value = tableColumnTemplateRowsFromSettings(DEFAULT_EDITOR_SETTINGS.tableColumnTemplateFields);
    editRedisKeyTemplates.value = normalizeRedisKeyTemplates(DEFAULT_EDITOR_SETTINGS.redisKeyTemplates).join("\n");
    editRedisDatabaseDisplayLimit.value = DEFAULT_EDITOR_SETTINGS.redisDatabaseDisplayLimit;
    editExportBatchSize.value = DEFAULT_EDITOR_SETTINGS.exportBatchSize;
    editPreferredExportPath.value = DEFAULT_EDITOR_SETTINGS.preferredExportPath;
    editDamengClientBinDir.value = DEFAULT_EDITOR_SETTINGS.damengClientBinDir;
    editAutoOpenExportFolder.value = DEFAULT_EDITOR_SETTINGS.autoOpenExportFolder;
    editApplyColumnFormattersOnExport.value = DEFAULT_EDITOR_SETTINGS.applyColumnFormattersOnExport;
    editCsvWithoutBom.value = DEFAULT_EDITOR_SETTINGS.csvWithoutBom;
    editCsvLongIntegerAsText.value = DEFAULT_EDITOR_SETTINGS.csvLongIntegerAsText;
    editCsvQuoteMode.value = DEFAULT_EDITOR_SETTINGS.csvQuoteMode;
    editCsvNullMode.value = DEFAULT_EDITOR_SETTINGS.csvNullMode;
    editQueryResultExportFileNameSource.value = DEFAULT_EDITOR_SETTINGS.queryResultExportFileNameSource;
    editGlobalNumberGrouping.value = DEFAULT_EDITOR_SETTINGS.globalNumberGrouping;
    editGlobalDateTimeDisplayFormat.value = DEFAULT_EDITOR_SETTINGS.globalDateTimeDisplayFormat;
    editGlobalDateTimeExportFormat.value = DEFAULT_EDITOR_SETTINGS.globalDateTimeExportFormat;
    editGlobalDateTimeImportFormat.value = DEFAULT_EDITOR_SETTINGS.globalDateTimeImportFormat;
    editExportRowLimitEnabled.value = DEFAULT_EDITOR_SETTINGS.exportRowLimitEnabled;
    editExportRowLimit.value = DEFAULT_EDITOR_SETTINGS.exportRowLimit;
    editQueryExportKeysetOptimizationEnabled.value = DEFAULT_EDITOR_SETTINGS.queryExportKeysetOptimizationEnabled;
  } else if (tab === "shortcuts") {
    editShortcuts.value = normalizeShortcutSettings(DEFAULT_EDITOR_SETTINGS.shortcuts);
  } else if (tab === "snippets") {
    editSnippets.value = DEFAULT_SQL_SNIPPETS.map((s) => ({ ...s }));
    editSnippetTriggerKey.value = DEFAULT_EDITOR_SETTINGS.snippetTriggerKey;
  } else if (tab === "updates") {
    editAutoUpdateApp.value = DEFAULT_EDITOR_SETTINGS.autoUpdateApp;
    editDriverUpdateNotificationsEnabled.value = DEFAULT_EDITOR_SETTINGS.driverUpdateNotificationsEnabled;
    editAutoUpdateDrivers.value = DEFAULT_EDITOR_SETTINGS.autoUpdateDrivers;
    editAutoUpdateJdbc.value = DEFAULT_EDITOR_SETTINGS.autoUpdateJdbc;
    editAutoUpdateMcp.value = DEFAULT_EDITOR_SETTINGS.autoUpdateMcp;
    editAutoUpdatePlugins.value = DEFAULT_EDITOR_SETTINGS.autoUpdatePlugins;
    editUpdateDownloadSource.value = DEFAULT_EDITOR_SETTINGS.updateDownloadSource;
    editUpdateChannel.value = DEFAULT_EDITOR_SETTINGS.updateChannel;
  }
}

function resetAllDefaults() {
  editMainWindowTitle.value = DEFAULT_EDITOR_SETTINGS.mainWindowTitle;
  historyRetention.reset();
  mcpHistoryRetention.reset();
  // Same contract as resetDefaultsForTab: a full reset also exits any
  // in-progress shortcut capture (#9066).
  editingShortcutId.value = null;
  editFontFamily.value = DEFAULT_EDITOR_SETTINGS.fontFamily;
  editFontSize.value = DEFAULT_EDITOR_SETTINGS.fontSize;
  editSqlLineHeight.value = DEFAULT_EDITOR_SETTINGS.sqlLineHeight;
  editTableFontFamily.value = DEFAULT_EDITOR_SETTINGS.tableFontFamily;
  editUiFontFamily.value = DEFAULT_EDITOR_SETTINGS.uiFontFamily;
  editUiScale.value = DEFAULT_EDITOR_SETTINGS.uiScale;
  editFontSmoothing.value = DEFAULT_EDITOR_SETTINGS.fontSmoothing;
  editTheme.value = DEFAULT_EDITOR_SETTINGS.theme;
  editCustomThemes.value = [...DEFAULT_EDITOR_SETTINGS.customThemes];
  editActiveCustomThemeId.value = DEFAULT_EDITOR_SETTINGS.activeCustomThemeId;
  editExecuteMode.value = DEFAULT_EDITOR_SETTINGS.executeMode;
  editDefaultTransactionMode.value = DEFAULT_EDITOR_SETTINGS.defaultTransactionMode;
  editKeepExplicitTransactionInAutoCommit.value = DEFAULT_EDITOR_SETTINGS.keepExplicitTransactionInAutoCommit;
  editGlobalConnectTimeoutSecs.value = DEFAULT_EDITOR_SETTINGS.globalConnectTimeoutSecs;
  editGlobalQueryTimeoutSecs.value = DEFAULT_EDITOR_SETTINGS.globalQueryTimeoutSecs;
  editGlobalWriteTimeoutSecs.value = DEFAULT_EDITOR_SETTINGS.globalWriteTimeoutSecs;
  editGlobalIdleDisconnectSecs.value = DEFAULT_EDITOR_SETTINGS.globalIdleDisconnectSecs;
  editGlobalKeepaliveIntervalSecs.value = DEFAULT_EDITOR_SETTINGS.globalKeepaliveIntervalSecs;
  editExecuteAllOnBlankLine.value = DEFAULT_EDITOR_SETTINGS.executeAllOnBlankLine;
  editShowExecutionTargetPicker.value = DEFAULT_EDITOR_SETTINGS.showExecutionTargetPicker;
  editShowStatementRunButtons.value = DEFAULT_EDITOR_SETTINGS.showStatementRunButtons;
  editLocateCursorOnGutterExecute.value = DEFAULT_EDITOR_SETTINGS.locateCursorOnGutterExecute;
  editNotifySlowQueryCompletion.value = DEFAULT_EDITOR_SETTINGS.notifySlowQueryCompletion;
  editShowLineNumbers.value = DEFAULT_EDITOR_SETTINGS.showLineNumbers;
  editShowStatementEndFoldMarkers.value = DEFAULT_EDITOR_SETTINGS.showStatementEndFoldMarkers;
  editShowCurrentStatementFrame.value = DEFAULT_EDITOR_SETTINGS.showCurrentStatementFrame;
  editShowInsertValueHints.value = DEFAULT_EDITOR_SETTINGS.showInsertValueHints;
  editShowConnectionGroupPath.value = DEFAULT_EDITOR_SETTINGS.showConnectionGroupPath;
  editAutoAliasTables.value = DEFAULT_EDITOR_SETTINGS.autoAliasTables;
  editPreferredTableAlias.value = DEFAULT_EDITOR_SETTINGS.preferredTableAlias;
  editQualifyColumnCompletions.value = DEFAULT_EDITOR_SETTINGS.qualifyColumnCompletions;
  editBatchColumnSelectionIncludeComments.value = DEFAULT_EDITOR_SETTINGS.batchColumnSelectionIncludeComments;
  editBatchColumnSelectionEnabled.value = DEFAULT_EDITOR_SETTINGS.batchColumnSelectionEnabled;
  editTableCompletionSchemaQualification.value = DEFAULT_EDITOR_SETTINGS.tableCompletionSchemaQualification;
  editInsertSpaceAfterCompletion.value = DEFAULT_EDITOR_SETTINGS.insertSpaceAfterCompletion;
  editSnippetCompletionSingleLine.value = DEFAULT_EDITOR_SETTINGS.snippetCompletionSingleLine;
  editSqlServerSpaceConfirmsCompletion.value = DEFAULT_EDITOR_SETTINGS.sqlServerSpaceConfirmsCompletion;
  editFunctionCompletionIncludeParams.value = DEFAULT_EDITOR_SETTINGS.functionCompletionIncludeParams;
  editSequenceCompletionEnabled.value = DEFAULT_EDITOR_SETTINGS.sequenceCompletionEnabled;
  editSortCompletionColumnsAlphabetically.value = DEFAULT_EDITOR_SETTINGS.sortCompletionColumnsAlphabetically;
  editSelectFirstCompletionOnOpen.value = DEFAULT_EDITOR_SETTINGS.selectFirstCompletionOnOpen;
  editCompletionAutoActivationDelayMs.value = DEFAULT_EDITOR_SETTINGS.completionAutoActivationDelayMs;
  editCompletionMatchMode.value = DEFAULT_EDITOR_SETTINGS.completionMatchMode;
  editWordWrap.value = DEFAULT_EDITOR_SETTINGS.wordWrap;
  editShowWhitespace.value = DEFAULT_EDITOR_SETTINGS.showWhitespace;
  editDdlOpenMode.value = DEFAULT_EDITOR_SETTINGS.ddlOpenMode;
  editDdlDisplayMode.value = DEFAULT_EDITOR_SETTINGS.ddlDisplayMode;
  editVimModeEnabled.value = DEFAULT_EDITOR_SETTINGS.vimModeEnabled;
  editCaretBrowsingEnabled.value = DEFAULT_EDITOR_SETTINGS.caretBrowsingEnabled;
  editDoubleClickStringSelectionMode.value = DEFAULT_EDITOR_SETTINGS.doubleClickStringSelectionMode;
  editAutoCloseBrackets.value = DEFAULT_EDITOR_SETTINGS.autoCloseBrackets;
  editRestoreSqlFromSourcePasteEnabled.value = DEFAULT_EDITOR_SETTINGS.restoreSqlFromSourcePasteEnabled;
  editSqlSemanticDiagnosticsMode.value = DEFAULT_EDITOR_SETTINGS.sqlSemanticDiagnosticsMode;
  editConfirmDangerousSqlExecution.value = DEFAULT_EDITOR_SETTINGS.confirmDangerousSqlExecution;
  editBlockDdlExecution.value = DEFAULT_EDITOR_SETTINGS.blockDdlExecution;
  editConfirmUnsavedSqlClose.value = DEFAULT_EDITOR_SETTINGS.confirmUnsavedSqlClose;
  editAppCloseUnsavedTabsMode.value = DEFAULT_EDITOR_SETTINGS.appCloseUnsavedTabsMode;
  editSavedSqlOpenTargetMode.value = DEFAULT_EDITOR_SETTINGS.savedSqlOpenTargetMode;
  editAiSqlApplyTargetMode.value = DEFAULT_EDITOR_SETTINGS.aiSqlApplyTargetMode;
  editSqlVariableSubstitutionEnabled.value = DEFAULT_EDITOR_SETTINGS.sqlVariableSubstitutionEnabled;
  editSqlVariableSyntaxOverrides.value = normalizeSqlVariableSyntaxOverrides(DEFAULT_EDITOR_SETTINGS.sqlVariableSyntaxOverrides);
  editWelcomePageMode.value = DEFAULT_EDITOR_SETTINGS.welcomePageMode;
  editAppLayout.value = DEFAULT_EDITOR_SETTINGS.appLayout;
  editWebLogoPosition.value = DEFAULT_EDITOR_SETTINGS.webLogoPosition;
  editWindowControlsStyle.value = DEFAULT_EDITOR_SETTINGS.windowControlsStyle;
  editDisconnectConnectionsOnExit.value = DEFAULT_EDITOR_SETTINGS.disconnectConnectionsOnExit;
  editShowTrayIcon.value = DEFAULT_DESKTOP_SETTINGS.show_tray_icon;
  editMinimizeToTrayOnStart.value = DEFAULT_DESKTOP_SETTINGS.minimize_to_tray_on_start;
  editLinuxFloatingFrameEnabled.value = DEFAULT_DESKTOP_SETTINGS.linux_floating_frame_enabled ?? true;
  editQuitOnClose.value = DEFAULT_DESKTOP_SETTINGS.quit_on_close;
  desktopCloseBehaviorResetPending.value = true;
  editIconTheme.value = DEFAULT_DESKTOP_SETTINGS.icon_theme;
  editDebugLoggingEnabled.value = DEFAULT_DESKTOP_SETTINGS.debug_logging_enabled;
  editMetadataCacheMaxMemoryMb.value = DEFAULT_DESKTOP_SETTINGS.metadata_cache_max_memory_mb;
  editDuckDbWorkerProcessIsolation.value = DEFAULT_DESKTOP_SETTINGS.duckdb_worker_process_isolation;
  editDuckDbWorkerMaxProcesses.value = DEFAULT_DESKTOP_SETTINGS.duckdb_worker_max_processes;
  editSidebarTablePageSize.value = DEFAULT_SIDEBAR_TABLE_PAGE_SIZE;
  editShowColumnCommentsInHeader.value = DEFAULT_EDITOR_SETTINGS.showColumnCommentsInHeader;
  editDataGridColumnCommentsInInfoArea.value = DEFAULT_EDITOR_SETTINGS.dataGridColumnCommentsInInfoArea;
  editShowColumnTypesInHeader.value = DEFAULT_EDITOR_SETTINGS.showColumnTypesInHeader;
  editShowColumnHeaderTooltips.value = DEFAULT_EDITOR_SETTINGS.showColumnHeaderTooltips;
  editDataGridShowTransposeFieldMetadata.value = DEFAULT_EDITOR_SETTINGS.dataGridShowTransposeFieldMetadata;
  editDataGridTransposeMetadataInInfoColumn.value = DEFAULT_EDITOR_SETTINGS.dataGridTransposeMetadataInInfoColumn;
  editColorizeDataGridCellTypes.value = DEFAULT_EDITOR_SETTINGS.colorizeDataGridCellTypes;
  // Reset the selection only; saved schemes survive a full settings reset.
  editActiveDataGridTypeColorSchemeId.value = DEFAULT_EDITOR_SETTINGS.activeDataGridTypeColorSchemeId;
  editDataGridThemeTypeColorSchemeIds.value = { ...DEFAULT_EDITOR_SETTINGS.dataGridThemeTypeColorSchemeIds };
  editShowIndexIndicatorsInHeader.value = DEFAULT_EDITOR_SETTINGS.showIndexIndicatorsInHeader;
  editCompactColumnHeaderActions.value = DEFAULT_EDITOR_SETTINGS.compactColumnHeaderActions;
  editQueryResultHeaderClickOpensFilter.value = DEFAULT_EDITOR_SETTINGS.queryResultHeaderClickOpensFilter;
  editHideColumnHeaderActions.value = DEFAULT_EDITOR_SETTINGS.hideColumnHeaderActions;
  editDataGridQuickEntry.value = DEFAULT_EDITOR_SETTINGS.dataGridQuickEntry;
  editDataGridFilterEditorView.value = DEFAULT_EDITOR_SETTINGS.dataGridFilterEditorView;
  editDataGridToolbarLayout.value = DEFAULT_EDITOR_SETTINGS.dataGridToolbarLayout;
  editDataGridKeepFilterEditorExpanded.value = DEFAULT_EDITOR_SETTINGS.dataGridKeepFilterEditorExpanded;
  editDataGridOrderByVisible.value = DEFAULT_EDITOR_SETTINGS.dataGridOrderByVisible;
  editDataGridWhereRatio.value = DEFAULT_EDITOR_SETTINGS.dataGridWhereRatio;
  editDataGridTextFilterPanelHeight.value = DEFAULT_EDITOR_SETTINGS.dataGridTextFilterPanelHeight;
  editDefaultAutoKeepResults.value = DEFAULT_EDITOR_SETTINGS.defaultAutoKeepResults;
  editPinResultTabOnClick.value = DEFAULT_EDITOR_SETTINGS.pinResultTabOnClick;
  editNonTabularOutput.value = DEFAULT_EDITOR_SETTINGS.nonTabularOutput;
  editMultiStatementDefaultView.value = DEFAULT_EDITOR_SETTINGS.multiStatementDefaultView;
  editDefaultExplainView.value = DEFAULT_EDITOR_SETTINGS.defaultExplainView;
  editDataGridAutoTransposeSingleRow.value = DEFAULT_EDITOR_SETTINGS.dataGridAutoTransposeSingleRow;
  editDataGridAutoLoadTableText.value = DEFAULT_EDITOR_SETTINGS.dataGridAutoLoadTableText;
  editDataGridCellDetailButtonVisible.value = DEFAULT_EDITOR_SETTINGS.dataGridCellDetailButtonVisible;
  editDataGridCellDetailDialogDefault.value = DEFAULT_EDITOR_SETTINGS.dataGridCellDetailDialogDefault;
  editDataGridSqlPreviewDialogDefault.value = DEFAULT_EDITOR_SETTINGS.dataGridSqlPreviewDialogDefault;
  editDataGridCrosshairHighlight.value = DEFAULT_EDITOR_SETTINGS.dataGridCrosshairHighlight;
  editDataGridCrosshairRowBg.value = DEFAULT_EDITOR_SETTINGS.dataGridCrosshairRowBg;
  editDataGridCrosshairColBg.value = DEFAULT_EDITOR_SETTINGS.dataGridCrosshairColBg;
  editDataGridPrimaryKeyColumnColorEnabled.value = DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColorEnabled;
  editDataGridPrimaryKeyColumnColor.value = DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColor;
  editDataGridNotNullColumnColorEnabled.value = DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColorEnabled;
  editDataGridNotNullColumnColor.value = DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColor;
  editDataGridRowPadding.value = DEFAULT_EDITOR_SETTINGS.dataGridRowPadding;
  editDataGridConnectionColors.value = DEFAULT_EDITOR_SETTINGS.dataGridConnectionColors;
  editDataGridStripedRows.value = DEFAULT_EDITOR_SETTINGS.dataGridStripedRows;
  editDataGridZebraRowBg.value = DEFAULT_EDITOR_SETTINGS.dataGridZebraRowBg;
  editDataGridResultBackground.value = DEFAULT_EDITOR_SETTINGS.dataGridResultBackground;
  editFlatteningMultiLineText.value = DEFAULT_EDITOR_SETTINGS.flatteningMultiLineText;
  editDataGridShowWhitespace.value = DEFAULT_EDITOR_SETTINGS.dataGridShowWhitespace;
  editModelGenerationTemplates.value = DEFAULT_EDITOR_SETTINGS.modelGenerationTemplates.map((template) => ({ ...template }));
  editPageSize.value = DEFAULT_EDITOR_SETTINGS.pageSize;
  editTableOpenPageSize.value = DEFAULT_EDITOR_SETTINGS.tableOpenPageSize;
  editTableOpenSortMode.value = DEFAULT_EDITOR_SETTINGS.tableOpenSortMode;
  editTableDatabaseSortDirection.value = DEFAULT_EDITOR_SETTINGS.tableDatabaseSortDirection;
  editTableLocalSortDirection.value = DEFAULT_EDITOR_SETTINGS.tableLocalSortDirection;
  editQueryResultMaxRowsEnabled.value = DEFAULT_EDITOR_SETTINGS.queryResultMaxRowsEnabled;
  editQueryResultMaxRows.value = DEFAULT_EDITOR_SETTINGS.queryResultMaxRows;
  editExternalSqlEditorMaxMb.value = DEFAULT_EDITOR_SETTINGS.externalSqlEditorMaxMb;
  editInfiniteScroll.value = DEFAULT_EDITOR_SETTINGS.infiniteScroll;
  editRegexMaxMatchCount.value = DEFAULT_EDITOR_SETTINGS.regexMaxMatchCount;
  editAutoCalculateTotalRows.value = DEFAULT_EDITOR_SETTINGS.autoCalculateTotalRows;
  editHideCommonColumns.value = DEFAULT_EDITOR_SETTINGS.hideCommonColumns;
  editHiddenCommonColumnNames.value = null;
  editTableColumnTemplateRows.value = tableColumnTemplateRowsFromSettings(DEFAULT_EDITOR_SETTINGS.tableColumnTemplateFields);
  editShortcuts.value = normalizeShortcutSettings(DEFAULT_EDITOR_SETTINGS.shortcuts);
  editSqlFormatter.value = normalizeSqlFormatterSettings(DEFAULT_EDITOR_SETTINGS.sqlFormatter);
  sqlFormatterConfigValid.value = true;
  editSidebarActivation.value = DEFAULT_EDITOR_SETTINGS.sidebarActivation;
  editSidebarColumnDoubleClickAction.value = DEFAULT_EDITOR_SETTINGS.sidebarColumnDoubleClickAction;
  editSidebarObjectDisplay.value = DEFAULT_EDITOR_SETTINGS.sidebarObjectDisplay;
  editSidebarSimpleHideIndexes.value = DEFAULT_EDITOR_SETTINGS.sidebarSimpleHideIndexes;
  editRoutineSourceOpenMode.value = DEFAULT_EDITOR_SETTINGS.routineSourceOpenMode;
  editSidebarTableSearchEnabled.value = DEFAULT_EDITOR_SETTINGS.sidebarTableSearchEnabled;
  editSidebarSearchOpenedDatabasesOnly.value = DEFAULT_EDITOR_SETTINGS.sidebarSearchOpenedDatabasesOnly;
  editSearchHistoryEnabled.value = DEFAULT_EDITOR_SETTINGS.searchHistoryEnabled;
  editAutoSelectActiveSidebarNode.value = DEFAULT_EDITOR_SETTINGS.autoSelectActiveSidebarNode;
  editSidebarPinDefaultDatabase.value = DEFAULT_EDITOR_SETTINGS.sidebarPinDefaultDatabase;
  editSidebarBrowseObjectsOnDatabaseActivation.value = DEFAULT_EDITOR_SETTINGS.sidebarBrowseObjectsOnDatabaseActivation;
  editSidebarAutoExpandOnDatabaseActivation.value = DEFAULT_EDITOR_SETTINGS.sidebarAutoExpandOnDatabaseActivation;
  editSidebarPreloadSqlServerLinkedServers.value = DEFAULT_EDITOR_SETTINGS.sidebarPreloadSqlServerLinkedServers;
  editSidebarTableDoubleClickAction.value = DEFAULT_EDITOR_SETTINGS.sidebarTableDoubleClickAction;
  editOpenTabsRestoreMode.value = DEFAULT_EDITOR_SETTINGS.openTabsRestoreMode;
  editAutoReloadRestoredDataTabsOnOpen.value = DEFAULT_EDITOR_SETTINGS.autoReloadRestoredDataTabsOnOpen;
  editDisconnectTabHandlingMode.value = DEFAULT_EDITOR_SETTINGS.disconnectTabHandlingMode;
  editDeleteConnectionTabHandlingMode.value = DEFAULT_EDITOR_SETTINGS.deleteConnectionTabHandlingMode;
  editRememberConnectionDatabaseOnDelete.value = DEFAULT_EDITOR_SETTINGS.rememberConnectionDatabaseOnDelete;
  editDeepLinkConnectionConfirmMode.value = DEFAULT_EDITOR_SETTINGS.deepLinkConnectionConfirmMode;
  editDuplicateTabTitleMode.value = DEFAULT_EDITOR_SETTINGS.duplicateTabTitleMode;
  editConnectionTabTitleFormat.value = DEFAULT_EDITOR_SETTINGS.connectionTabTitleFormat;
  editDataTabReuseMode.value = DEFAULT_EDITOR_SETTINGS.dataTabReuseMode;
  editOpenDataTabsNextToActive.value = DEFAULT_EDITOR_SETTINGS.openDataTabsNextToActive;
  editOpenTablesInDetachedWindow.value = DEFAULT_EDITOR_SETTINGS.openTablesInDetachedWindow;
  editPrefillNewQueryWithSelect.value = DEFAULT_EDITOR_SETTINGS.prefillNewQueryWithSelect;
  editOpenQueryOnConnectionOpen.value = DEFAULT_EDITOR_SETTINGS.openQueryOnConnectionOpen;
  editGenerateSqlIncludeDatabaseName.value = DEFAULT_EDITOR_SETTINGS.generateSqlIncludeDatabaseName;
  editGenerateSqlQuoteIdentifiers.value = DEFAULT_EDITOR_SETTINGS.generateSqlQuoteIdentifiers;
  editFormatSqlOnSqlFileSave.value = DEFAULT_EDITOR_SETTINGS.formatSqlOnSqlFileSave;
  editShowTableDdlHoverPreview.value = DEFAULT_EDITOR_SETTINGS.showTableDdlHoverPreview;
  editTableHoverLookupMode.value = DEFAULT_EDITOR_SETTINGS.tableHoverLookupMode;
  editAutoUpdateApp.value = DEFAULT_EDITOR_SETTINGS.autoUpdateApp;
  editDriverUpdateNotificationsEnabled.value = DEFAULT_EDITOR_SETTINGS.driverUpdateNotificationsEnabled;
  editAutoUpdateDrivers.value = DEFAULT_EDITOR_SETTINGS.autoUpdateDrivers;
  editAutoUpdateJdbc.value = DEFAULT_EDITOR_SETTINGS.autoUpdateJdbc;
  editAutoUpdateMcp.value = DEFAULT_EDITOR_SETTINGS.autoUpdateMcp;
  editAutoUpdatePlugins.value = DEFAULT_EDITOR_SETTINGS.autoUpdatePlugins;
  editSidebarObjectInfoMode.value = DEFAULT_EDITOR_SETTINGS.sidebarObjectInfoMode;
  editSidebarAllowHorizontalScroll.value = DEFAULT_EDITOR_SETTINGS.sidebarAllowHorizontalScroll;
  editSidebarShowConnectionEndpoints.value = DEFAULT_EDITOR_SETTINGS.sidebarShowConnectionEndpoints;
  editSidebarShowGroupConnectionCounts.value = DEFAULT_EDITOR_SETTINGS.sidebarShowGroupConnectionCounts;
  editSidebarEmacsNavigation.value = DEFAULT_EDITOR_SETTINGS.sidebarEmacsNavigation;
  editSidebarShowPinnedObjects.value = DEFAULT_EDITOR_SETTINGS.sidebarShowPinnedObjects;
  editSidebarHoverEnabled.value = DEFAULT_EDITOR_SETTINGS.sidebarHoverEnabled;
  editSidebarHoverDelay.value = DEFAULT_EDITOR_SETTINGS.sidebarHoverDelay;
  editHoverTooltipDelayMs.value = DEFAULT_EDITOR_SETTINGS.hoverTooltipDelayMs;
  editSidebarShowTooltips.value = DEFAULT_EDITOR_SETTINGS.sidebarShowTooltips;
  editSidebarIndent.value = DEFAULT_EDITOR_SETTINGS.sidebarIndent;
  editSidebarFontSize.value = DEFAULT_EDITOR_SETTINGS.sidebarFontSize;
  editSidebarDensity.value = DEFAULT_EDITOR_SETTINGS.sidebarDensity;
  editSidebarConnectionIconStyle.value = DEFAULT_EDITOR_SETTINGS.sidebarConnectionIconStyle;
  editSidebarHiddenTablePrefixes.value = DEFAULT_EDITOR_SETTINGS.sidebarHiddenTablePrefixes.join("\n");
  editSidebarCopyTableNameSeparator.value = DEFAULT_EDITOR_SETTINGS.sidebarCopyTableNameSeparator;
  editSidebarCopyTableNameIncludeSchema.value = DEFAULT_EDITOR_SETTINGS.sidebarCopyTableNameIncludeSchema;
  editRedisKeyTemplates.value = normalizeRedisKeyTemplates(DEFAULT_EDITOR_SETTINGS.redisKeyTemplates).join("\n");
  editRedisDatabaseDisplayLimit.value = DEFAULT_EDITOR_SETTINGS.redisDatabaseDisplayLimit;
  editExportBatchSize.value = DEFAULT_EDITOR_SETTINGS.exportBatchSize;
  editPreferredExportPath.value = DEFAULT_EDITOR_SETTINGS.preferredExportPath;
  editDamengClientBinDir.value = DEFAULT_EDITOR_SETTINGS.damengClientBinDir;
  editAutoOpenExportFolder.value = DEFAULT_EDITOR_SETTINGS.autoOpenExportFolder;
  editApplyColumnFormattersOnExport.value = DEFAULT_EDITOR_SETTINGS.applyColumnFormattersOnExport;
  editCsvWithoutBom.value = DEFAULT_EDITOR_SETTINGS.csvWithoutBom;
  editCsvLongIntegerAsText.value = DEFAULT_EDITOR_SETTINGS.csvLongIntegerAsText;
  editCsvQuoteMode.value = DEFAULT_EDITOR_SETTINGS.csvQuoteMode;
  editCsvNullMode.value = DEFAULT_EDITOR_SETTINGS.csvNullMode;
  editQueryResultExportFileNameSource.value = DEFAULT_EDITOR_SETTINGS.queryResultExportFileNameSource;
  editGlobalNumberGrouping.value = DEFAULT_EDITOR_SETTINGS.globalNumberGrouping;
  editGlobalDateTimeDisplayFormat.value = DEFAULT_EDITOR_SETTINGS.globalDateTimeDisplayFormat;
  editGlobalDateTimeExportFormat.value = DEFAULT_EDITOR_SETTINGS.globalDateTimeExportFormat;
  editGlobalDateTimeImportFormat.value = DEFAULT_EDITOR_SETTINGS.globalDateTimeImportFormat;
  editExportRowLimitEnabled.value = DEFAULT_EDITOR_SETTINGS.exportRowLimitEnabled;
  editExportRowLimit.value = DEFAULT_EDITOR_SETTINGS.exportRowLimit;
  editQueryExportKeysetOptimizationEnabled.value = DEFAULT_EDITOR_SETTINGS.queryExportKeysetOptimizationEnabled;
  editUpdateDownloadSource.value = DEFAULT_EDITOR_SETTINGS.updateDownloadSource;
  editUpdateChannel.value = DEFAULT_EDITOR_SETTINGS.updateChannel;
  editToolbarItems.value = { ...DEFAULT_EDITOR_SETTINGS.toolbarItems };
  editToolbarItemOrder.value = [...DEFAULT_EDITOR_SETTINGS.toolbarItemOrder];
  editSnippets.value = DEFAULT_SQL_SNIPPETS.map((s) => ({ ...s }));
  editSnippetTriggerKey.value = DEFAULT_EDITOR_SETTINGS.snippetTriggerKey;
  editSqlShortcuts.value = DEFAULT_SQL_SHORTCUTS.map(editableSqlShortcut);
}

function addTableColumnTemplateRow() {
  const row = createEmptyTableColumnTemplateRow();
  row.overrides.push({
    id: uuid(),
    databaseType: editTableColumnTemplateDatabaseType.value,
    dataType: "",
  });
  editTableColumnTemplateRows.value.push(row);
}

function removeTableColumnTemplateRow(id: string) {
  const row = editTableColumnTemplateRows.value.find((item) => item.id === id);
  if (!row) return;
  if (row.overrides.some((override) => override.databaseType === editTableColumnTemplateDatabaseType.value)) {
    row.overrides = row.overrides.filter((override) => override.databaseType !== editTableColumnTemplateDatabaseType.value);
    if (row.overrides.length > 0) return;
  }
  editTableColumnTemplateRows.value = editTableColumnTemplateRows.value.filter((item) => item.id !== id);
}

function moveTableColumnTemplateRow(sourceId: string, targetId: string, placement: "before" | "after") {
  if (!sourceId || sourceId === targetId) return;
  const rows = [...editTableColumnTemplateRows.value];
  const sourceIndex = rows.findIndex((row) => row.id === sourceId);
  const targetIndex = rows.findIndex((row) => row.id === targetId);
  if (sourceIndex === -1 || targetIndex === -1) return;
  const [source] = rows.splice(sourceIndex, 1);
  if (!source) return;
  const nextTargetIndex = rows.findIndex((row) => row.id === targetId);
  const insertIndex = placement === "after" ? nextTargetIndex + 1 : nextTargetIndex;
  rows.splice(nextTargetIndex === -1 ? rows.length : insertIndex, 0, source);
  editTableColumnTemplateRows.value = rows;
}

function cleanupTableColumnTemplatePointerDrag() {
  tableColumnTemplatePointerDragCleanup?.();
  tableColumnTemplatePointerDragCleanup = null;
  draggedTableColumnTemplateRowId.value = null;
  document.body.style.cursor = "";
  document.body.style.userSelect = "";
}

function startTableColumnTemplateRowDrag(id: string, event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  cleanupTableColumnTemplatePointerDrag();
  draggedTableColumnTemplateRowId.value = id;
  document.body.style.cursor = "grabbing";
  document.body.style.userSelect = "none";

  const onPointerMove = (moveEvent: PointerEvent) => {
    const sourceId = draggedTableColumnTemplateRowId.value;
    if (!sourceId) return;
    const targetRow = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest<HTMLElement>("[data-table-column-template-row-id]");
    const targetId = targetRow?.dataset.tableColumnTemplateRowId;
    if (!targetRow || !targetId || targetId === sourceId) return;
    const rect = targetRow.getBoundingClientRect();
    moveTableColumnTemplateRow(sourceId, targetId, moveEvent.clientY > rect.top + rect.height / 2 ? "after" : "before");
  };
  const onPointerUp = () => cleanupTableColumnTemplatePointerDrag();

  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp, { once: true });
  window.addEventListener("pointercancel", onPointerUp, { once: true });
  tableColumnTemplatePointerDragCleanup = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
  };
}

function tableColumnTemplateTypeOptions(databaseType: DatabaseType): string[] {
  return getDataTypeOptions(databaseType);
}

function tableColumnTemplateDataTypeForSelectedDatabase(row: TableColumnTemplateGridRow): string {
  return row.overrides.find((override) => override.databaseType === editTableColumnTemplateDatabaseType.value)?.dataType ?? "";
}

function tableColumnTemplateBaseTypeForSelectedDatabase(row: TableColumnTemplateGridRow): string {
  return splitDataType(tableColumnTemplateDataTypeForSelectedDatabase(row)).baseType;
}

function tableColumnTemplateLengthForSelectedDatabase(row: TableColumnTemplateGridRow): string {
  return dataTypeLengthInputValue(editTableColumnTemplateDatabaseType.value, tableColumnTemplateDataTypeForSelectedDatabase(row));
}

function setTableColumnTemplateDataTypeForSelectedDatabase(row: TableColumnTemplateGridRow, value: string) {
  const dataType = value.trim();
  const databaseType = editTableColumnTemplateDatabaseType.value;
  const existing = row.overrides.find((override) => override.databaseType === databaseType);
  if (!dataType) {
    row.overrides = row.overrides.filter((override) => override.databaseType !== databaseType);
    return;
  }
  if (existing) {
    existing.dataType = dataType;
  } else {
    row.overrides.push({ id: uuid(), databaseType, dataType });
  }
}

function setTableColumnTemplateBaseTypeForSelectedDatabase(row: TableColumnTemplateGridRow, value: string) {
  const baseType = value.trim();
  if (!baseType) {
    setTableColumnTemplateDataTypeForSelectedDatabase(row, "");
    return;
  }
  const databaseType = editTableColumnTemplateDatabaseType.value;
  setTableColumnTemplateDataTypeForSelectedDatabase(row, combineDataTypeForDatabase(databaseType, baseType, getDefaultLengthForType(databaseType, baseType)));
}

function setTableColumnTemplateLengthForSelectedDatabase(row: TableColumnTemplateGridRow, value: string) {
  const databaseType = editTableColumnTemplateDatabaseType.value;
  const baseType = tableColumnTemplateBaseTypeForSelectedDatabase(row);
  if (!baseType || isDataTypeLengthDisabled(databaseType, baseType)) return;
  setTableColumnTemplateDataTypeForSelectedDatabase(row, combineDataTypeForDatabase(databaseType, baseType, value));
}

function isTableColumnTemplateLengthDisabled(row: TableColumnTemplateGridRow): boolean {
  const baseType = tableColumnTemplateBaseTypeForSelectedDatabase(row);
  return !baseType || isDataTypeLengthDisabled(editTableColumnTemplateDatabaseType.value, baseType);
}

function onExecuteModeChange(v: any) {
  if (v === "all" || v === "current") editExecuteMode.value = v;
}

function onDefaultTransactionModeChange(v: any) {
  if (v === "auto" || v === "manual") editDefaultTransactionMode.value = v;
}

function onCompletionTriggerModeChange(v: any) {
  if (v === "manual" || v === "require-prefix" || v === "positional") {
    editCompletionTriggerMode.value = v;
  }
}

function onCompletionMatchModeChange(v: any) {
  if (v === "contains" || v === "fuzzy") {
    editCompletionMatchMode.value = v;
  }
}

function onSnippetTriggerKeyChange(v: any) {
  if (v === "tab" || v === "space" || v === "both") {
    editSnippetTriggerKey.value = v;
  }
}

function onTableCompletionSchemaQualificationChange(v: any) {
  if (v === "never" || v === "collision" || v === "always") {
    editTableCompletionSchemaQualification.value = v;
  }
}

function onTableHoverLookupModeChange(v: any) {
  if (v === "current" || v === "fallback" || v === "always") {
    editTableHoverLookupMode.value = v;
  }
}

function onSqlSemanticDiagnosticsEnabledChange(value: boolean) {
  editSqlSemanticDiagnosticsMode.value = sqlDiagnosticsModeForSwitch(value);
}

function onConfirmDangerousSqlExecutionChange(value: boolean) {
  editConfirmDangerousSqlExecution.value = value;
  if (!value) {
    editBlockDdlExecution.value = false;
  }
}

function onFontFamilyChange(v: any) {
  if (typeof v === "string") editFontFamily.value = v;
}

function onTableFontFamilyChange(v: any) {
  if (typeof v === "string") editTableFontFamily.value = v;
}

function onUiFontFamilyChange(v: any) {
  if (typeof v === "string") {
    editUiFontFamily.value = v;
    uiFontOptionPreview.runNow(v);
  }
}

async function persistAiTypography(partial: Partial<Pick<EditorSettings, "aiFontFamily" | "aiFontSize">>) {
  aiTypographySaving.value = true;
  try {
    await settingsStore.updateEditorSettingsAndPersist(partial);
  } catch (error) {
    applySettingsErrorToast(error);
  } finally {
    editAiFontFamily.value = settingsStore.editorSettings.aiFontFamily;
    editAiFontSize.value = settingsStore.editorSettings.aiFontSize;
    aiTypographySaving.value = false;
  }
}

function onAiFontFamilyChange(value: unknown) {
  const fontFamily = normalizeAiConversationFontFamily(value);
  editAiFontFamily.value = fontFamily;
  if (fontFamily !== settingsStore.editorSettings.aiFontFamily) void persistAiTypography({ aiFontFamily: fontFamily });
}

function commitAiFontSize() {
  const fontSize = normalizeAiConversationFontSize(editAiFontSize.value);
  editAiFontSize.value = fontSize;
  if (fontSize !== settingsStore.editorSettings.aiFontSize) void persistAiTypography({ aiFontSize: fontSize });
}

function blurAiFontSizeInput(event: KeyboardEvent) {
  (event.target as HTMLInputElement | null)?.blur();
}

function resetAiTypography() {
  editAiFontFamily.value = AI_CONVERSATION_FONT_FAMILY_DEFAULT;
  editAiFontSize.value = AI_CONVERSATION_FONT_SIZE_DEFAULT;
  void persistAiTypography({
    aiFontFamily: AI_CONVERSATION_FONT_FAMILY_DEFAULT,
    aiFontSize: AI_CONVERSATION_FONT_SIZE_DEFAULT,
  });
}

const themeSelectValue = computed(() => {
  if (editTheme.value === "custom") {
    if (editCustomThemes.value.length > 0) {
      const activeMatch = editCustomThemes.value.find((t) => t.id === editActiveCustomThemeId.value);
      return activeMatch ? `custom:${activeMatch.id}` : `custom:${editCustomThemes.value[0].id}`;
    }
    return "custom";
  }
  return editTheme.value;
});

const themeSelectOptions = computed(() => [
  ...EDITOR_THEMES.filter((theme) => theme.value !== "custom").map((theme) => ({
    value: theme.value,
    label: theme.value === "app" ? t("settings.followAppTheme") : theme.label,
    dark: theme.dark,
    isCustom: false,
  })),
  ...(editCustomThemes.value.length === 0
    ? [
        {
          value: "custom",
          label: t("settings.customTheme") || "Custom Theme",
          dark: true,
          isCustom: true,
        },
      ]
    : editCustomThemes.value.map((theme) => ({
        value: `custom:${theme.id}`,
        label: theme.name,
        dark: true,
        isCustom: true,
      }))),
]);

function onThemeChange(v: any) {
  if (typeof v !== "string") return;
  if (v.startsWith("custom:")) {
    editTheme.value = "custom";
    editActiveCustomThemeId.value = v.slice(7);
  } else if (v === "custom") {
    editTheme.value = "custom";
    if (editCustomThemes.value.length === 0) {
      editCustomThemes.value = JSON.parse(JSON.stringify(DEFAULT_CUSTOM_THEMES));
    }
    editActiveCustomThemeId.value = editCustomThemes.value[0]?.id ?? "default";
  } else {
    editTheme.value = v as typeof DEFAULT_EDITOR_SETTINGS.theme;
  }
}

function handleThemeSave(updatedThemes: CustomTheme[], activeId: string) {
  editCustomThemes.value = updatedThemes.length > 0 ? updatedThemes : JSON.parse(JSON.stringify(DEFAULT_CUSTOM_THEMES));
  editActiveCustomThemeId.value = activeId || editCustomThemes.value[0]?.id || "default";
  editTheme.value = "custom";
  showThemeCustomizer.value = false;
}

function handleDataGridTypeColorSchemeChange(schemes: DataGridTypeColorScheme[], activeId: string, themeSchemeIds: DataGridThemeTypeColorSchemeIds) {
  editDataGridTypeColorSchemes.value = cloneDataGridTypeColorSchemes(schemes);
  editActiveDataGridTypeColorSchemeId.value = activeId;
  editDataGridThemeTypeColorSchemeIds.value = themeSchemeIds;
}

const activeDataGridTypeColorSchemeName = computed(() => {
  if (editActiveDataGridTypeColorSchemeId.value === DATA_GRID_TYPE_COLOR_SCHEME_AUTO_ID) return t("settings.dataGridTypeColorSchemeAuto");
  return editDataGridTypeColorSchemes.value.find((scheme) => scheme.id === editActiveDataGridTypeColorSchemeId.value)?.name ?? t("settings.dataGridTypeColorSchemeAuto");
});

function onDisconnectTabHandlingModeChange(v: any) {
  if (v === "close-tabs" || v === "keep-tabs-clear-results" || v === "keep-tabs-keep-results") {
    editDisconnectTabHandlingMode.value = v;
  }
}

function onDeleteConnectionTabHandlingModeChange(v: any) {
  if (v === "close-tabs" || v === "keep-sql-tabs" || v === "keep-pinned-sql-tabs" || v === "keep-all-tabs") {
    editDeleteConnectionTabHandlingMode.value = v;
  }
}

function onLocaleChange(v: any) {
  if (typeof v !== "string") return;
  localeOptionPreview.cancel();
  void setLocale(v as Locale);
}

function onUiScaleChange(value: unknown) {
  const next = Number(value);
  if (!Number.isFinite(next)) return;
  editUiScale.value = next;
}

function onUpdateDownloadSourceChange(v: any) {
  if (v === "official" || v === "cnb") editUpdateDownloadSource.value = v;
}

function onUpdateChannelChange(v: any) {
  if (v === "stable" || v === "beta") editUpdateChannel.value = v;
}

function setSidebarObjectDisplay(value: "grouped" | "simple") {
  editSidebarObjectDisplay.value = value;
}

function setRoutineSourceOpenMode(value: "query-tab" | "dialog") {
  editRoutineSourceOpenMode.value = value;
}

function setDdlOpenMode(value: unknown) {
  if (value === "dialog" || value === "tab") editDdlOpenMode.value = value;
}

function setDdlDisplayMode(value: unknown) {
  if (value === "formatted" || value === "original") editDdlDisplayMode.value = value;
}

function setDoubleClickStringSelectionMode(value: unknown) {
  if (value === "content" || value === "word") editDoubleClickStringSelectionMode.value = value;
}

function setIconTheme(value: DesktopIconTheme) {
  editIconTheme.value = value;
}

function applyShortcutPreset(preset: ShortcutPreset) {
  cancelShortcutEdit();
  modifierDoubleTapRecorder.reset();
  editShortcuts.value = shortcutSettingsForPreset(preset);
}

function onShortcutChange(actionId: ShortcutActionId, value: any) {
  if (typeof value !== "string") return;
  const definition = SHORTCUT_DEFINITIONS.find((item) => item.id === actionId);
  if (!definition) return;
  editShortcuts.value = { ...editShortcuts.value, [actionId]: value };
}

function onShortcutKeydown(actionId: ShortcutActionId, event: KeyboardEvent) {
  event.preventDefault();
  event.stopPropagation();
  if (editingShortcutId.value !== actionId) return;
  if (event.key === "Escape") {
    editingShortcutId.value = null;
    return;
  }
  const definition = SHORTCUT_DEFINITIONS.find((item) => item.id === actionId);
  if (definition?.supportsModifierDoubleTap) modifierDoubleTapRecorder.handleKeydown(event);
  const shortcut = definition?.inputKind === "modifier-only" ? eventToModifierOnlyShortcut(event) : eventToShortcut(event);
  if (!shortcut) return;
  commitCapturedShortcut(actionId, shortcut);
}

function onShortcutKeyup(actionId: ShortcutActionId, event: KeyboardEvent) {
  if (editingShortcutId.value !== actionId || !shortcutDefinitionById(actionId)?.supportsModifierDoubleTap) return;
  event.stopPropagation();
  const shortcut = modifierDoubleTapRecorder.handleKeyup(event);
  if (shortcut) commitCapturedShortcut(actionId, shortcut);
}

function commitCapturedShortcut(actionId: ShortcutActionId, shortcut: string) {
  modifierDoubleTapRecorder.reset();
  // macOS 上 ⌘H/⌥⌘H 由系统保留（Hide / Hide Others），配置层一旦绑定并在
  // CodeMirror 中 preventDefault，AppKit 菜单的 key equivalent 就无法触发
  // （#9068 的配置层复现），故此处输入时直接拒绝。
  if (isReservedShortcut(shortcut)) {
    toast(t("settings.shortcutReserved"), 3000);
    editingShortcutId.value = null;
    return;
  }
  // 草稿必须正好等于落盘值：否则“未保存”状态永远消不掉，#9881 里
  // 「应用」点了没反应、「应用并关闭」每次都弹未保存确认。
  const captured = resolveCapturedShortcutEdit(actionId, shortcut, editShortcuts.value);
  if (captured.rejectedByPlatformDefault) {
    toast(t("settings.shortcutPlatformDefault"), 3000);
    editingShortcutId.value = null;
    return;
  }
  if (captured.changed) {
    editShortcuts.value = captured.shortcuts;
  } else {
    onShortcutChange(actionId, shortcut);
  }
  editingShortcutId.value = null;
}

function formatShortcutPill(shortcut: string): string {
  return formatShortcutDisplay(shortcut);
}

const shortcutPressShortcutLabel = computed(() => t("settings.shortcutPressShortcut"));
// #9144: `label.length + 2em` under-sizes CJK placeholders wherever the
// environment's fallback font advances wider than 1em (user report: 15px/char
// at a 13px font → the last glyph clipped mid-stroke). Measure a hidden mirror
// span carrying the same box + typography classes as the capture inputs
// instead; the char-count formula only survives as the pre-measurement
// fallback. The +2px cushion absorbs sub-pixel rounding differences between
// the mirror span and the real input.
const shortcutPressShortcutInputWidth = ref(`${shortcutPressShortcutLabel.value.length + 2}em`);
const shortcutPlaceholderMirrorRef = ref<HTMLElement | null>(null);
const shortcutPlaceholderMirrorWidth = useMeasuredWidth(shortcutPlaceholderMirrorRef, 0, [shortcutPressShortcutLabel]);
watch(shortcutPlaceholderMirrorWidth, (width) => {
  if (width > 0) {
    shortcutPressShortcutInputWidth.value = `${Math.ceil(width) + 2}px`;
  }
});

function focusShortcutInput(actionId: ShortcutActionId) {
  editingShortcutId.value = actionId;
  const input = document.querySelector<HTMLInputElement>(`[data-shortcut-input="${actionId}"]`);
  requestAnimationFrame(() => {
    input?.focus();
    input?.select();
  });
}

function cancelShortcutEdit() {
  editingShortcutId.value = null;
}

function resetShortcut(actionId: ShortcutActionId) {
  modifierDoubleTapRecorder.reset();
  const definition = SHORTCUT_DEFINITIONS.find((item) => item.id === actionId);
  if (!definition) return;
  // The static definition default is the macOS literal for a few actions
  // (selection-occurrence), so the reset must go through the same persisted
  // normalization as capture — otherwise Windows drafts a key that can never
  // save and silently flips to the platform default on apply.
  editShortcuts.value = normalizeShortcutSettings({
    ...editShortcuts.value,
    [actionId]: definition.defaultShortcut,
  });
}

function clearShortcut(actionId: ShortcutActionId) {
  modifierDoubleTapRecorder.reset();
  editShortcuts.value = { ...editShortcuts.value, [actionId]: "" };
}

/**
 * #11787：把焦点交给录入按钮并返回是否成功。录入期间 App.vue 的三条 capture 阶段
 * 分支只看**焦点元素**是否带 `data-shortcut-recorder` 才让路，而 macOS 的 WKWebView
 * （沿用 Safari 规则）点击按钮不会给按钮焦点，所以进入录入态必须显式 focus，不能只
 * 靠点击。
 */
async function focusShortcutRecorderButton(): Promise<boolean> {
  await nextTick();
  const button = document.querySelector<HTMLElement>(SHORTCUT_RECORDER_SELECTOR);
  if (!button) return false;
  button.focus();
  return true;
}

/**
 * 录入态的唯一写入口：本地状态与宿主侧开关一起变。桌面端要让宿主在录入期间放下 WebView2
 * 的浏览器加速键（`F5`/`Ctrl+R`、`Ctrl+F`、`Ctrl+P`、`F12`……），否则那批键在页面之前就被
 * 消费掉——既录不进搜索框，按下 `F5` 还会重载整个 webview 丢掉录入现场。幂等过滤避免重复 IPC。
 */
function applyShortcutRecording(recording: boolean) {
  if (shortcutRecording.value === recording) return;
  shortcutRecording.value = recording;
  // 宿主侧是尽力而为的增强：失败只降级成「那批浏览器加速键仍录不进来」，错误由 api 层记录，
  // 不再额外打扰用户。
  void setShortcutRecording(recording).catch(() => undefined);
}

async function toggleShortcutRecording() {
  if (shortcutRecording.value) {
    applyShortcutRecording(false);
    return;
  }
  applyShortcutRecording(true);
  // 没有焦点就没有让路依据：宁可退回未录入态，也不要留下一个「显示正在录入、实际
  // 吞不掉任何按键」的空转状态。
  if (!(await focusShortcutRecorderButton())) applyShortcutRecording(false);
}

function stopShortcutRecording() {
  applyShortcutRecording(false);
}

function onShortcutRecorderBlur() {
  // 窗口失焦不算放弃录入：被系统抢占的组合（Win+*、Alt+Tab、系统保留热键）本来就
  // 到不了页面，但按下它们会把焦点带走（#11787 的实测反馈），此时把录入态一起丢掉，
  // 用户回到 DBX 后按的键就会被当普通快捷键执行。窗口重新获得焦点时再把焦点还给
  // 录入按钮（见 onShortcutRecordingWindowFocus）。
  if (!document.hasFocus()) return;
  // 焦点转移到应用内的其它元素（点了搜索框、某一行……）才是真的放弃录入。
  stopShortcutRecording();
}

function onShortcutRecordingWindowBlur() {
  shortcutRecordingWindowActive.value = false;
}

function onShortcutRecordingWindowFocus() {
  shortcutRecordingWindowActive.value = true;
  if (!shortcutRecording.value) return;
  void nextTick().then(() => {
    if (!shortcutRecording.value) return;
    // 别抢用户“一回来就点”的那个控件：窗口激活后焦点可能已经落到搜索框/某一行上，
    // 此时把焦点抢回录入按钮会让这次点击白点一下（那种情况 blur 已经按应用内规则
    // 结束录入）。只有焦点没有归属（body）或本来就还在录入按钮上时才恢复。
    const active = document.activeElement;
    const activeIsControl = active instanceof HTMLElement && active !== document.body && active !== document.documentElement && !active.closest(SHORTCUT_RECORDER_SELECTOR);
    if (activeIsControl) return;
    void focusShortcutRecorderButton().then((focused) => {
      // 录入表面已不存在（换了页签、设置被关掉）时不保留空转的录入态。
      if (!focused) applyShortcutRecording(false);
    });
  });
}

function onShortcutRecorderKeydown(event: KeyboardEvent) {
  if (!shortcutRecording.value) return;
  // 录入态必须吞掉这次按键：既不执行真实快捷键命令（App.vue 的 window keydown
  // 以 defaultPrevented 让路），也不让 Space/Enter 再去触发按钮自身的 click
  // 把录入态点掉。
  event.preventDefault();
  event.stopPropagation();
  const action = shortcutRecorderAction(event);
  if (!action) return;
  if (action.type === "exit") {
    stopShortcutRecording();
    return;
  }
  if (action.type === "clear") {
    shortcutSearchQuery.value = "";
    return;
  }
  shortcutSearchQuery.value = action.query;
}

function setAppLayout(value: InterfaceLayout) {
  editAppLayout.value = value;
}

function setTabLayout(value: "scroll" | "wrap") {
  editTabLayout.value = value;
}

function setTabPlacement(value: TabPlacement) {
  editTabPlacement.value = value;
}

function setTabGroupMode(value: TabGroupMode) {
  editTabGroupMode.value = value;
}

function setTabSortMode(value: TabSortMode) {
  editTabSortMode.value = value;
}

function setTabMaxWidth(value: number) {
  editTabMaxWidth.value = normalizeTabMaxWidth(value);
}

function setTabGroupRows(value: TabGroupRowMode) {
  editTabGroupRows.value = value;
}

function setSidebarActivation(value: "single" | "double") {
  editSidebarActivation.value = value;
}

function setSidebarColumnDoubleClickAction(value: "structure" | "query") {
  editSidebarColumnDoubleClickAction.value = value;
}

function setSidebarTableDoubleClickAction(value: unknown) {
  editSidebarTableDoubleClickAction.value = value === "new-tab" || value === "structure" ? value : "default";
}

// Custom AI skill root (read-only SKILL.md discovery; desktop-only, prd 09-21-public-skill-loader).
const customSkillRootDraft = ref("");
watch(
  () => settingsStore.desktopSettings.custom_ai_skill_root,
  (value) => {
    customSkillRootDraft.value = value ?? "";
  },
  { immediate: true },
);
async function commitCustomSkillRoot() {
  const trimmed = customSkillRootDraft.value.trim();
  if ((settingsStore.desktopSettings.custom_ai_skill_root ?? "") === trimmed) return;
  await settingsStore.updateDesktopSettings({ custom_ai_skill_root: trimmed || null });
}
async function pickPreferredExportPath() {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: true,
    multiple: false,
    title: t("settings.preferredExportPathChoose"),
    defaultPath: editPreferredExportPath.value.trim() || undefined,
  });
  if (typeof selected !== "string" || !selected.trim()) return;
  editPreferredExportPath.value = selected.trim();
}
async function pickDamengClientBinDir() {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: true,
    multiple: false,
    title: t("settings.damengClientBinDirChoose"),
    defaultPath: editDamengClientBinDir.value.trim() || undefined,
  });
  if (typeof selected !== "string" || !selected.trim()) return;
  editDamengClientBinDir.value = selected.trim();
}

async function pickCustomSkillRoot() {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({ directory: true, multiple: false, title: t("settings.aiSkillRoot") });
  if (typeof selected !== "string" || !selected) return;
  customSkillRootDraft.value = selected;
  await settingsStore.updateDesktopSettings({ custom_ai_skill_root: selected });
}

const activeSettingsTab = ref("appearance");
const settingsContentScrollRef = ref<HTMLElement | null>(null);
const isWeb = !isTauriRuntime();
const appSupportInfo = ref<AppSupportInfo | null>(null);
const appSupportInfoLoading = ref(false);
const appSupportInfoError = ref("");
const appSupportInfoCopied = ref(false);
const appSupportInfoLabels = computed<AppSupportInfoLabels>(() => ({
  appVersion: t("settings.supportInfoAppVersion"),
  runtime: t("settings.supportInfoRuntime"),
  runtimeDesktop: t("settings.supportInfoRuntimeDesktop"),
  runtimeWeb: t("settings.supportInfoRuntimeWeb"),
  operatingSystem: t("settings.supportInfoOperatingSystem"),
  architecture: t("settings.supportInfoArchitecture"),
  desktopEnvironment: t("settings.supportInfoDesktopEnvironment"),
  userAgent: t("settings.supportInfoUserAgent"),
  databaseTypes: t("settings.supportInfoDatabaseTypes"),
  localDriverVersions: t("settings.supportInfoLocalDriverVersions"),
  aiProviders: t("settings.supportInfoAiProviders"),
  unknown: t("settings.supportInfoUnknown"),
}));
const appSupportInfoRows = computed(() => {
  if (!appSupportInfo.value) return [];
  const info = appSupportInfo.value;
  return buildAppSupportInfoRows(info, appSupportInfoLabels.value).map((row) => {
    const details: string[] = [];
    if (row.key === "appVersion") {
      if (info.databaseTypes?.length) details.push(`${appSupportInfoLabels.value.databaseTypes}: ${info.databaseTypes.join(", ")}`);
      if (info.localDriverVersions?.length) {
        details.push(`${appSupportInfoLabels.value.localDriverVersions}: ${info.localDriverVersions.map((driver) => `${driver.dbType} ${driver.version}`).join(", ")}`);
      }
    }
    if (row.key === "operatingSystem") {
      const desktop = formatSupportInfoDesktopEnvironment(info, appSupportInfoLabels.value);
      if (desktop) details.push(desktop);
      if (info.userAgent?.trim()) details.push(`${appSupportInfoLabels.value.userAgent}: ${info.userAgent.trim()}`);
      if (info.aiProviders?.length) details.push(`${appSupportInfoLabels.value.aiProviders}: ${info.aiProviders.join(", ")}`);
    }
    return { ...row, tooltip: details.join("\n") };
  });
});
const settingsCategoryNav = computed<{ value: SettingsCategory; label: string }[]>(() => [
  { value: "appearance", label: t("settings.appearanceTab") },
  { value: "editor", label: t("settings.editorTab") },
  { value: "formatter", label: t("settings.sqlFormatterTab") },
  { value: "navigation", label: t("settings.navigationTab") },
  { value: "data", label: t("settings.dataTab") },
  { value: "backups" as const, label: t("databaseBackup.title") },
  { value: "tunnels", label: t("settings.tunnelsTab") },
  { value: "shortcuts", label: t("settings.shortcutsTab") },
  { value: "snippets", label: t("settings.snippetsTab") },
  { value: "sync", label: t("settings.syncTab") },
  { value: "ai", label: t("settings.aiTab") },
  { value: "mcp" as const, label: t("settings.mcpTab") },
  { value: "masking" as const, label: t("settings.dataMaskingTab") },
  { value: "updates" as const, label: t("settings.updatesTab") },
  ...(isWeb ? [{ value: "security" as const, label: t("settings.securityTab") }] : []),
  { value: "about", label: t("settings.aboutTab") },
]);
const settingsTabsWithApplyFooter = new Set<SettingsCategory>(["editor", "formatter", "appearance", "navigation", "data", "shortcuts", "snippets", "updates"]);

function hasSettingsApplyFooter(value: SettingsCategory): boolean {
  return settingsTabsWithApplyFooter.has(value);
}

function settingsCategoryButton(value: SettingsCategory): string {
  return [
    "settings-category-button w-auto shrink-0 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm transition-colors lg:w-full",
    value === activeSettingsTab.value ? "settings-category-button--active bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:bg-muted hover:text-foreground",
  ].join(" ");
}

const settingsSearchQuery = ref("");
const settingsSearchOpen = ref(false);
const settingsSearchActiveIndex = ref(0);
const settingsSearchInputContainerRef = ref<HTMLElement | null>(null);
const highlightedSettingsSearchTargetId = ref("");
let highlightedSettingsSearchElement: HTMLElement | null = null;
let highlightedSettingsSearchOriginalClasses: ReadonlySet<string> | null = null;
let pendingSettingsSearchResult: SettingsSearchEntry | null = null;
const pendingSettingsSearchNavigation = shallowRef<{ result: SettingsSearchEntry; delivered: boolean } | null>(null);
let settingsSearchHighlightTimer: ReturnType<typeof window.setTimeout> | null = null;
let settingsSearchHighlightAnimationHandler: ((event: AnimationEvent) => void) | null = null;
const settingsSearchHighlightClasses = ["rounded-md", "bg-primary/5", "transition-[box-shadow,background-color]", "duration-200", "settings-search-highlight-breathe"];

const settingsSearchCategoryLabels = computed(() => Object.fromEntries(settingsCategoryNav.value.map((category) => [category.value, category.label])) as Record<SettingsCategory, string>);
const settingsSearchEntries = computed(() =>
  resolveSettingsSearchEntries(
    [...SETTINGS_SEARCH_DEFINITIONS, ...createShortcutSettingsSearchDefinitions(SHORTCUT_DEFINITIONS)],
    {
      isWeb,
      hasSqlServerConnection: hasSqlServerConnection.value,
      sqlServerSpaceConfirmsCompletionEnabled: settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion || editSqlServerSpaceConfirmsCompletion.value,
      visibleCategories: new Set(settingsCategoryNav.value.map((category) => category.value)),
    },
    translateWithExecuteShortcut,
    settingsSearchCategoryLabels.value,
  ),
);
const settingsSearchActive = computed(() => Boolean(settingsSearchQuery.value.trim()));
const settingsSearchResults = computed(() => (settingsSearchActive.value ? searchSettings(settingsSearchEntries.value, settingsSearchQuery.value, currentLocale(), Infinity) : []));
const settingsSearchVisible = computed(() => settingsSearchOpen.value && settingsSearchActive.value);
const settingsSearchResultGroups = computed(() => {
  const groups = new Map<SettingsCategory, { categoryLabel: string; results: (typeof settingsSearchResults.value)[number][] }>();
  for (const result of settingsSearchResults.value) {
    const group = groups.get(result.category) ?? { categoryLabel: result.categoryLabel, results: [] };
    group.results.push(result);
    groups.set(result.category, group);
  }
  return Array.from(groups, ([category, group]) => ({ category, ...group }));
});

function clearSettingsSearchHighlight() {
  if (settingsSearchHighlightTimer) {
    window.clearTimeout(settingsSearchHighlightTimer);
    settingsSearchHighlightTimer = null;
  }
  if (highlightedSettingsSearchElement && settingsSearchHighlightAnimationHandler) {
    highlightedSettingsSearchElement.removeEventListener("animationend", settingsSearchHighlightAnimationHandler);
  }
  settingsSearchHighlightAnimationHandler = null;
  // Only strip classes the highlight itself introduced. Highlight targets are
  // picked (see findSettingsSearchHighlightTarget) partly because they already
  // carry classes from this list such as rounded-md; removing them blindly
  // would delete the element's own styling and leave a square-cornered border
  // behind after the highlight is gone.
  for (const highlightClass of settingsSearchHighlightClasses) {
    if (!highlightedSettingsSearchOriginalClasses?.has(highlightClass)) highlightedSettingsSearchElement?.classList.remove(highlightClass);
  }
  highlightedSettingsSearchOriginalClasses = null;
  highlightedSettingsSearchElement = null;
  highlightedSettingsSearchTargetId.value = "";
}

function resetSettingsSearchState() {
  settingsSearchQuery.value = "";
  settingsSearchOpen.value = false;
  settingsSearchActiveIndex.value = 0;
  pendingSettingsSearchResult = null;
  pendingSettingsSearchNavigation.value = null;
  mcpCapabilityBrowserRef.value?.revealSearchTarget();
  shortcutSearchQuery.value = "";
  applyShortcutRecording(false);
  clearSettingsSearchHighlight();
}

function exitSettingsSearch() {
  settingsSearchQuery.value = "";
  settingsSearchOpen.value = false;
}

async function focusSettingsSearchInput() {
  await nextTick();
  settingsSearchInputContainerRef.value?.querySelector<HTMLInputElement>("input")?.focus();
}

function settingsSearchTargetClass(targetId: string): string {
  return highlightedSettingsSearchTargetId.value === targetId ? "ring-2 ring-primary ring-offset-2 ring-offset-background transition-shadow" : "";
}

function onSettingsCategoryClick(category: SettingsCategory) {
  settingsSearchOpen.value = false;
  activeSettingsTab.value = category;
}

function applySettingsSearchRoute(result: SettingsSearchEntry) {
  if (result.route?.syncMethodTab) syncMethodTab.value = result.route.syncMethodTab;
  if (result.route?.mcpManagementTab) mcpManagementTab.value = result.route.mcpManagementTab;
  if (result.route?.mcpTransportTab) mcpTransportTab.value = result.route.mcpTransportTab;
  if (result.route?.formatterMode) formatterMode.value = result.route.formatterMode;
}

function revealSettingsSearchTarget(result: SettingsSearchEntry) {
  pendingSettingsSearchNavigation.value = { result, delivered: false };
}

function settingsSearchRouteIsActive(result: SettingsSearchEntry): boolean {
  return (
    settingsVisible.value &&
    activeSettingsTab.value === result.category &&
    (!result.route?.mcpManagementTab || mcpManagementTab.value === result.route.mcpManagementTab) &&
    (!result.route?.mcpTransportTab || mcpTransportTab.value === result.route.mcpTransportTab) &&
    (!result.route?.syncMethodTab || syncMethodTab.value === result.route.syncMethodTab) &&
    (!result.route?.formatterMode || formatterMode.value === result.route.formatterMode)
  );
}

function watchSettingsSearchNavigation() {
  // Cancel synchronously, including a leave-and-return within one render cycle.
  watch(
    [settingsVisible, activeSettingsTab, mcpManagementTab, mcpTransportTab, syncMethodTab, formatterMode],
    () => {
      const request = pendingSettingsSearchNavigation.value;
      if (request && !settingsSearchRouteIsActive(request.result)) pendingSettingsSearchNavigation.value = null;
      if (pendingSettingsSearchResult && !settingsSearchRouteIsActive(pendingSettingsSearchResult)) pendingSettingsSearchResult = null;
      if (!settingsVisible.value || activeSettingsTab.value !== "mcp" || mcpManagementTab.value !== "capabilities") mcpCapabilityBrowserRef.value?.revealSearchTarget();
    },
    { flush: "sync" },
  );
  watch(
    [pendingSettingsSearchNavigation, settingsContentScrollRef, mcpCapabilityBrowserRef],
    ([request, root, browser], _previous, onCleanup) => {
      if (!request || request.delivered || !root || !settingsSearchRouteIsActive(request.result)) return;
      const navigation = request;
      const container = root;
      let cancelled = false;
      const observer = new MutationObserver(() => void revealMountedTarget());
      onCleanup(() => {
        cancelled = true;
        observer.disconnect();
      });
      async function revealMountedTarget() {
        if (cancelled || navigation.delivered || pendingSettingsSearchNavigation.value !== navigation || !settingsSearchRouteIsActive(navigation.result)) return;
        const result = navigation.result;
        const searchRoot = container.querySelector<HTMLElement>(`[data-settings-search-id="${result.targetId}"]`);
        // Reka Presence mounts tab children after an additional render. Wait for
        // the real DOM and component ref rather than guessing a number of ticks.
        if (!searchRoot || searchRoot.closest("[hidden]") || (result.route?.mcpManagementTab === "capabilities" && (!browser || browser !== mcpCapabilityBrowserRef.value))) return;
        navigation.delivered = true;
        observer.disconnect();
        if (result.route?.mcpManagementTab === "capabilities") {
          browser!.revealSearchTarget(result.route.mcpCapabilityTarget);
          await nextTick();
        }
        if (cancelled || pendingSettingsSearchNavigation.value !== request || !settingsSearchRouteIsActive(result) || !container.contains(searchRoot)) return;
        highlightSettingsSearchTarget(result, searchRoot);
      }
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
      void revealMountedTarget();
    },
    { flush: "post" },
  );
}

function highlightSettingsSearchTarget(result: SettingsSearchEntry, searchRoot: HTMLElement) {
  const target = findSettingsSearchHighlightTarget(searchRoot, result.title);
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  clearSettingsSearchHighlight();
  if (target === searchRoot) {
    highlightedSettingsSearchTargetId.value = result.targetId;
  }
  // Remember the classes the target already owned so cleanup can remove only
  // what the highlight added, never the element's original styling.
  highlightedSettingsSearchOriginalClasses = new Set(target.classList);
  target.classList.add(...settingsSearchHighlightClasses);
  highlightedSettingsSearchElement = target;

  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    settingsSearchHighlightTimer = window.setTimeout(clearSettingsSearchHighlight, 1500);
    return;
  }
  settingsSearchHighlightAnimationHandler = (event) => {
    if (event.animationName === "settings-search-highlight-breathe") clearSettingsSearchHighlight();
  };
  target.addEventListener("animationend", settingsSearchHighlightAnimationHandler);
}

async function selectSettingsSearchResult(result: SettingsSearchEntry) {
  pendingSettingsSearchNavigation.value = null;
  mcpCapabilityBrowserRef.value?.revealSearchTarget();
  pendingSettingsSearchResult = null;
  if (result.shortcutId) shortcutSearchQuery.value = result.title;
  if (result.category === "ai") aiConfigListMode.value = "list";
  applySettingsSearchRoute(result);
  settingsSearchQuery.value = "";
  settingsSearchOpen.value = false;
  settingsSearchActiveIndex.value = 0;
  if (activeSettingsTab.value === result.category) {
    await revealSettingsSearchTarget(result);
    return;
  }
  activeSettingsTab.value = result.category;
  pendingSettingsSearchResult = result;
}

function onSettingsSearchKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    exitSettingsSearch();
    return;
  }
  if (!settingsSearchActive.value || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
  const results = settingsSearchResults.value;
  if (!results.length) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    settingsSearchOpen.value = true;
    const direction = event.key === "ArrowDown" ? 1 : -1;
    settingsSearchActiveIndex.value = (settingsSearchActiveIndex.value + direction + results.length) % results.length;
    void nextTick(() => {
      const activeResult = settingsSearchResults.value[settingsSearchActiveIndex.value];
      if (activeResult) document.getElementById(`settings-search-result-${activeResult.id}`)?.scrollIntoView({ block: "nearest" });
    });
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    void selectSettingsSearchResult(results[settingsSearchActiveIndex.value] ?? results[0]);
  }
}

async function resetSettingsContentScroll() {
  await nextTick();
  const scroller = settingsContentScrollRef.value;
  if (scroller) scroller.scrollTop = 0;
}

function openExternalUrl(url: string) {
  if (isTauriRuntime()) {
    import("@tauri-apps/plugin-shell").then(({ open }) => open(url));
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

async function copyDebugLogs() {
  await copyToClipboard(await getDebugLogBundleText());
  debugLogCopied.value = true;
  window.setTimeout(() => {
    debugLogCopied.value = false;
  }, 1500);
}

function fallbackAppSupportInfo(): AppSupportInfo {
  return {
    appVersion: props.appVersion || "",
    runtime: isWeb ? "web" : "desktop",
    osName: "",
    osVersion: null,
    arch: "",
  };
}

async function refreshAppSupportInfo() {
  if (appSupportInfoLoading.value) return;
  appSupportInfoLoading.value = true;
  appSupportInfoError.value = "";
  try {
    const [info, localDrivers] = await Promise.all([getAppSupportInfo(), listInstalledAgentsLocal().catch(() => [])]);
    const databaseTypes = [
      ...new Set(
        connectionStore.connections
          .map((connection) => {
            const dbType = connection.db_type.trim();
            const profile = connection.driver_profile?.trim();
            return profile && profile !== dbType ? `${dbType}/${profile}` : dbType;
          })
          .filter(Boolean),
      ),
    ].sort();
    const localDriverVersions = localDrivers
      .filter((driver) => driver.installed && driver.installed_version?.trim())
      .map((driver) => ({ dbType: driver.db_type, version: driver.installed_version!.trim() }))
      .sort((a, b) => a.dbType.localeCompare(b.dbType));
    const aiProviders = [
      ...new Set(
        settingsStore.aiConfigs
          .filter((config) => {
            return config.endpoint.trim() && config.model.trim() && !isAiConfigMissingRequiredApiKey(config.apiKey, getAiConfigRequiresApiKey(config.provider, config.endpoint));
          })
          .map((config) => getAiProviderPreset(config.provider, config.endpoint).label),
      ),
    ].sort();
    appSupportInfo.value = { ...info, databaseTypes, localDriverVersions, aiProviders };
  } catch (e: any) {
    appSupportInfo.value = appSupportInfo.value || fallbackAppSupportInfo();
    appSupportInfoError.value = e?.message || String(e);
  } finally {
    appSupportInfoLoading.value = false;
  }
}

async function copyAppSupportInfo() {
  if (!appSupportInfo.value) await refreshAppSupportInfo();
  if (!appSupportInfo.value) return;
  try {
    await copyToClipboard(formatAppSupportInfoForClipboard(appSupportInfo.value, appSupportInfoLabels.value));
    appSupportInfoCopied.value = true;
    window.setTimeout(() => {
      appSupportInfoCopied.value = false;
    }, 1500);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

// --- Settings import / export (About page card) ---

function buildSettingsExportPayload(): string {
  return serializeSettingsTransfer(
    settingsStore.editorSettings,
    { appVersion: props.appVersion || appSupportInfo.value?.appVersion || undefined },
    {
      themeMode: themeMode.value,
      // On web the desktop store only holds defaults (the switches are hidden),
      // so exporting them would let a web-made file overwrite a desktop user's
      // real tray/close preferences on import.
      desktopSettings: isWeb ? undefined : pickTransferableDesktopSettings(settingsStore.desktopSettings),
    },
    isWeb ? { omitToolbarItemKeys: ["alwaysOnTop"] } : {},
  );
}

// "Apply and export": reuse the regular apply flow so validation, persistence
// and error toasts behave exactly like the footer Apply button. Returning null
// aborts the export while keeping the draft editable.
async function buildAppliedExportPayload(): Promise<string | null> {
  // persistSettings() silently no-ops while a blocker (shortcut conflicts,
  // invalid formatter config, row-limit conflict) is active — the footer Apply
  // button is disabled in that state. Abort the export instead of writing a
  // file that pretends the draft was applied.
  if (hasApplyBlocker.value) {
    toast(t("settings.settingsTransferApplyBlocked"), 5000);
    return null;
  }
  if (!(await applySettingsForResult())) return null;
  return buildSettingsExportPayload();
}

// Load validated imported values into the draft. Only the keys the file
// actually contains are written: in-progress edits the file does not cover —
// including state that a draft round-trip would drop, like a half-filled
// table-column template row that has no field name yet — keep their exact
// draft state. The base snapshot is untouched so everything stays unapplied
// until the user clicks Apply (or discards via the close flow).
function applyImportedEditorSettings(imported: EditorSettingsImportPatch) {
  const patch = editorSettingsDraftPatchFromSettings(imported);
  if (imported.toolbarItems !== undefined) {
    patch.toolbarItems = { ...editToolbarItems.value, ...imported.toolbarItems };
  }
  if (imported.toolbarItemOrder !== undefined) {
    patch.toolbarItemOrder = mergeToolbarItemOrder(editToolbarItemOrder.value, imported.toolbarItemOrder);
  }
  applyEditorSettingsKeysToRefs(patch as EditorSettingsDraft, Object.keys(patch) as EditorSettingsDraftKey[]);
  hasImportedSettingsPendingApply.value = true;
}

// Imported desktop preferences load into the same draft refs the settings
// switches use, so the footer Apply (and its unapplied-changes protection)
// covers them exactly like a manual toggle. The desktop section is skipped on
// web: those switches have no meaning there.
function applyImportedDesktopSettings(desktop: Partial<TransferableDesktopSettings>) {
  if (isWeb) return;
  if (desktop.show_tray_icon !== undefined) editShowTrayIcon.value = desktop.show_tray_icon;
  if (desktop.minimize_to_tray_on_start !== undefined) editMinimizeToTrayOnStart.value = desktop.minimize_to_tray_on_start;
  if (desktop.quit_on_close !== undefined) editQuitOnClose.value = desktop.quit_on_close;
  if (desktop.icon_theme !== undefined) editIconTheme.value = desktop.icon_theme;
  if (desktop.debug_logging_enabled !== undefined) editDebugLoggingEnabled.value = desktop.debug_logging_enabled;
  if (desktop.metadata_cache_max_memory_mb !== undefined) editMetadataCacheMaxMemoryMb.value = desktop.metadata_cache_max_memory_mb;
  if (desktop.duckdb_worker_process_isolation !== undefined) editDuckDbWorkerProcessIsolation.value = desktop.duckdb_worker_process_isolation;
  if (desktop.duckdb_worker_max_processes !== undefined) editDuckDbWorkerMaxProcesses.value = desktop.duckdb_worker_max_processes;
  if (desktop.sidebar_table_page_size !== undefined) editSidebarTablePageSize.value = desktop.sidebar_table_page_size;
}

// The app-wide theme mode has no draft state: it applies immediately through
// the same live path the theme buttons in the appearance tab use.
function applyImportedExtras(extras: SettingsTransferExtras) {
  if (extras.themeMode) setThemeMode(extras.themeMode);
  const desktopKeys = Object.keys(extras.desktopSettings ?? {}) as TransferableDesktopSettingsKey[];
  if (desktopKeys.length === 0) return;
  applyImportedDesktopSettings(extras.desktopSettings ?? {});
  hasImportedSettingsPendingApply.value = true;
}

// Categories whose draft values differ from the saved base AND are covered by
// the imported file — these draft changes will be replaced by the import.
function getDraftConflictCategories(imported: EditorSettingsImportPatch, extras?: SettingsTransferExtras): SettingsTransferCategoryId[] {
  const changedKeys = new Set(Object.keys(editorSettingsPatchFromDraft(currentEditorSettingsDraft(), editEditorSettingsBase.value)));
  const conflicts = new Set<SettingsTransferCategoryId>();
  for (const key of Object.keys(imported)) {
    const category = transferCategoryForKey(key);
    if (category && changedKeys.has(key)) conflicts.add(category);
  }
  if (extras?.desktopSettings && !isWeb && importedDesktopKeysTouchDraft(extras.desktopSettings)) conflicts.add("other");
  return sortTransferCategories(conflicts);
}

function importedDesktopKeysTouchDraft(desktop: Partial<TransferableDesktopSettings>): boolean {
  if (desktop.show_tray_icon !== undefined && editShowTrayIcon.value !== settingsStore.desktopSettings.show_tray_icon) return true;
  if (desktop.minimize_to_tray_on_start !== undefined && editMinimizeToTrayOnStart.value !== settingsStore.desktopSettings.minimize_to_tray_on_start) return true;
  if (desktop.quit_on_close !== undefined && editQuitOnClose.value !== settingsStore.desktopSettings.quit_on_close) return true;
  if (desktop.icon_theme !== undefined && editIconTheme.value !== settingsStore.desktopSettings.icon_theme) return true;
  if (desktop.debug_logging_enabled !== undefined && editDebugLoggingEnabled.value !== settingsStore.desktopSettings.debug_logging_enabled) return true;
  if (desktop.metadata_cache_max_memory_mb !== undefined && editMetadataCacheMaxMemoryMb.value !== settingsStore.desktopSettings.metadata_cache_max_memory_mb) return true;
  if (desktop.duckdb_worker_process_isolation !== undefined && editDuckDbWorkerProcessIsolation.value !== settingsStore.desktopSettings.duckdb_worker_process_isolation) return true;
  if (desktop.duckdb_worker_max_processes !== undefined && editDuckDbWorkerMaxProcesses.value !== settingsStore.desktopSettings.duckdb_worker_max_processes) return true;
  if (desktop.sidebar_table_page_size !== undefined && editSidebarTablePageSize.value !== (settingsStore.desktopSettings.sidebar_table_page_size ?? DEFAULT_SIDEBAR_TABLE_PAGE_SIZE)) return true;
  return false;
}

async function clearDebugLogs() {
  try {
    await clearStoredDebugLogs();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), 5000);
    return;
  }
  debugLogCopied.value = false;
  debugLogDownloaded.value = false;
}

async function exportDebugLogs() {
  const saved = await downloadDebugLogs();
  if (!saved) return;
  debugLogDownloaded.value = true;
  window.setTimeout(() => {
    debugLogDownloaded.value = false;
  }, 1500);
}

// ---------- MCP Server ----------
type McpConfigTab = "claude" | "cursor" | "codebuddy" | "zcode" | "trae" | "vscode" | "windsurf" | "codex" | "deepseek-harness" | "opencode" | "pi" | "cherry-studio" | "qoder" | "workbuddy" | "antigravity";
type McpCopyKind = "install-cmd" | "install" | "uninstall" | "http-endpoint" | "http-token" | "http-config" | `http-${McpHttpClientTab}-config` | `${McpConfigTab}-config`;
type McpTransportTab = "stdio" | "http";
type McpManagementTab = "access" | "capabilities" | "permissions";

const mcpStatus = ref<McpServerStatus | null>(null);
const mcpStatusLoading = ref(false);
const mcpStatusError = ref("");
const mcpKeychainAccess = ref<McpKeychainAccess | null>(null);
const mcpKeychainAuthorizing = ref(false);
const mcpKeychainMessage = ref("");
const mcpKeychainMessageError = ref(false);
const mcpKeychainNeedsAuthorization = computed(() => mcpKeychainAccess.value === "needs_authorization");
const mcpCopied = ref<"" | McpCopyKind>("");
const mcpConfigTab = ref<McpConfigTab>("claude");
const mcpHttpConfigTab = ref<McpHttpClientTab>("claude");
const mcpTransportTab = ref<McpTransportTab>("stdio");
const mcpManagementTab = ref<McpManagementTab>("access");
const formatterMode = ref<"form" | "json">("form");
const mcpHttpSettings = ref<McpHttpServerSettings>({
  enabled: false,
  host: "127.0.0.1",
  port: 5225,
  path: "/mcp",
  allowRemote: false,
  allowedHosts: [],
  allowedOrigins: [],
});
const mcpHttpStatus = ref<McpHttpServerStatus | null>(null);
const webMcpHttpStatus = ref<WebMcpHttpStatus | null>(null);
const webMcpEnabledDraft = ref(false);
const webMcpAllowedHostsText = ref("");
const webMcpAllowedOriginsText = ref("");
const webMcpSaving = ref(false);
const webMcpError = ref("");
const mcpHttpLoading = ref(false);
const mcpHttpSaving = ref(false);
const mcpHttpError = ref("");
const mcpHttpAllowedHostsText = ref("");
const mcpHttpAllowedOriginsText = ref("");
const mcpHttpPersistedSettings = ref<McpHttpServerSettings | null>(null);
const MCP_READONLY_STORAGE_KEY = "dbx-mcp-config-readonly";
const MCP_SCOPE_CONNECTION_STORAGE_KEY = "dbx-mcp-config-scope-connection";
const mcpPolicyLoading = ref(false);
const mcpPolicySaving = ref(false);
const mcpPolicyLoadError = ref("");
const mcpInstalling = ref(false);
const mcpUninstalling = ref(false);
const mcpInstallMessage = ref("");
const mcpInstallError = ref(false);
const mcpPolicyDraft = ref<McpGlobalPolicy>(normalizeMcpGlobalPolicy(settingsStore.mcpGlobalPolicy));
const mcpPolicyBaseline = ref<McpGlobalPolicy>(normalizeMcpGlobalPolicy(settingsStore.mcpGlobalPolicy));
const mcpDatabaseEditedOverrides = new Map<string, Set<string>>();

const dataMaskingLoading = ref(false);
const dataMaskingSaving = ref(false);
const dataMaskingLoadError = ref("");
const dataMaskingPolicyDraft = ref<DataMaskingPolicy>(normalizeDataMaskingPolicy(settingsStore.dataMaskingPolicy));
const dataMaskingPolicyBaseline = ref<DataMaskingPolicy>(normalizeDataMaskingPolicy(settingsStore.dataMaskingPolicy));
const dataMaskingFocusChannel = ref<DataMaskingChannel | null>(null);
const dataMaskingFocusRevision = ref(0);
const dataMaskingControlsDisabled = computed(() => dataMaskingLoading.value || dataMaskingSaving.value || Boolean(dataMaskingLoadError.value));

function navigateToDataMaskingChannel(channel: DataMaskingChannel) {
  dataMaskingFocusChannel.value = channel;
  dataMaskingFocusRevision.value += 1;
  activeSettingsTab.value = "masking";
}

function syncDataMaskingPolicyBaseline(policy: DataMaskingPolicy) {
  const next = normalizeDataMaskingPolicy(policy);
  dataMaskingPolicyBaseline.value = next;
  dataMaskingPolicyDraft.value = normalizeDataMaskingPolicy(next);
}

function dataMaskingPoliciesEqual(left: DataMaskingPolicy, right: DataMaskingPolicy): boolean {
  return JSON.stringify(normalizeDataMaskingPolicy(left)) === JSON.stringify(normalizeDataMaskingPolicy(right));
}

function stageDataMaskingPolicy(next: DataMaskingPolicy) {
  dataMaskingPolicyDraft.value = normalizeDataMaskingPolicy(next);
}

function dataMaskingHasUnsavedChanges(): boolean {
  return !dataMaskingPoliciesEqual(dataMaskingPolicyDraft.value, dataMaskingPolicyBaseline.value);
}

const dataMaskingDirty = computed(() => dataMaskingHasUnsavedChanges());

function showMaskingUnsavedDot(value: SettingsCategory): boolean {
  return value === "masking" && dataMaskingDirty.value;
}

function maskingUnsavedDotClass(): string {
  return activeSettingsTab.value === "masking" ? "bg-amber-200" : "bg-amber-500";
}

async function reloadDataMaskingPolicy() {
  dataMaskingLoading.value = true;
  dataMaskingLoadError.value = "";
  try {
    await settingsStore.initDataMaskingPolicy(true);
    syncDataMaskingPolicyBaseline(settingsStore.dataMaskingPolicy);
  } catch (e: any) {
    dataMaskingLoadError.value = e?.message || String(e);
  } finally {
    dataMaskingLoading.value = false;
  }
}

async function commitDataMaskingPolicyDraft(): Promise<void> {
  if (dataMaskingSaving.value || !dataMaskingHasUnsavedChanges()) return;
  const snapshot = normalizeDataMaskingPolicy(dataMaskingPolicyDraft.value);
  dataMaskingSaving.value = true;
  try {
    await settingsStore.updateDataMaskingPolicy(snapshot);
    if (dataMaskingPoliciesEqual(dataMaskingPolicyDraft.value, snapshot)) {
      syncDataMaskingPolicyBaseline(settingsStore.dataMaskingPolicy);
    }
  } finally {
    dataMaskingSaving.value = false;
  }
}

function resetDataMaskingDefaults() {
  if (dataMaskingControlsDisabled.value) return;
  dataMaskingPolicyDraft.value = normalizeDataMaskingPolicy(DEFAULT_DATA_MASKING_POLICY);
}

function discardDataMaskingDraft() {
  if (dataMaskingControlsDisabled.value) return;
  syncDataMaskingPolicyBaseline(dataMaskingPolicyBaseline.value);
}

async function applyDataMaskingSettings(): Promise<boolean> {
  const hadChanges = dataMaskingHasUnsavedChanges();
  try {
    await commitDataMaskingPolicyDraft();
    if (hadChanges) {
      toast(t("settings.mcpMasking.savedToast"), 2500);
    }
    return true;
  } catch (error) {
    applySettingsErrorToast(error);
    return false;
  }
}

async function applyDataMaskingAndClose() {
  if (!dataMaskingHasUnsavedChanges()) {
    closeSettings();
    return;
  }
  if (await applyDataMaskingSettings()) {
    closeSettings();
  }
}

function syncMcpPolicyBaseline(policy: McpGlobalPolicy) {
  mcpDatabaseEditedOverrides.clear();
  const next = normalizeMcpGlobalPolicy(policy);
  mcpPolicyBaseline.value = next;
  mcpPolicyDraft.value = normalizeMcpGlobalPolicy(next);
  mcpQueryTimeoutPendingValue = undefined;
  if (mcpQueryTimeoutSaveTimer !== null) {
    clearTimeout(mcpQueryTimeoutSaveTimer);
    mcpQueryTimeoutSaveTimer = null;
  }
  mcpQueryTimeoutInput.value = next.queryTimeoutSecs === null ? "" : String(next.queryTimeoutSecs);
}

function mcpPoliciesEqual(left: McpGlobalPolicy, right: McpGlobalPolicy): boolean {
  return JSON.stringify(normalizeMcpGlobalPolicy(left)) === JSON.stringify(normalizeMcpGlobalPolicy(right));
}

function stageMcpPolicy(partial: Partial<Omit<McpGlobalPolicy, "configured">>) {
  mcpPolicyDraft.value = normalizeMcpGlobalPolicy({
    ...mcpPolicyDraft.value,
    ...partial,
  });
}

function mcpPolicyHasUnsavedChanges(): boolean {
  return mcpQueryTimeoutPendingValue !== undefined || !mcpPoliciesEqual(mcpPolicyDraft.value, mcpPolicyBaseline.value);
}

const mcpExecutionMode = computed(() => mcpExecutionModeFromPolicy(mcpPolicyDraft.value));
const mcpQueryTimeoutInput = ref<string>(mcpPolicyDraft.value.queryTimeoutSecs === null ? "" : String(mcpPolicyDraft.value.queryTimeoutSecs));

watch(
  () => mcpPolicyDraft.value.queryTimeoutSecs,
  (value) => {
    if (mcpQueryTimeoutPendingValue !== undefined) return;
    mcpQueryTimeoutInput.value = value === null ? "" : String(value);
  },
);

// Debounce typing into the policy draft. Persistence happens only on an explicit
// save; closing and discarding must not write this value.
const MCP_QUERY_TIMEOUT_SAVE_DEBOUNCE_MS = 300;
let mcpQueryTimeoutSaveTimer: ReturnType<typeof setTimeout> | null = null;
let mcpQueryTimeoutPendingValue: number | null | undefined;

function onMcpQueryTimeoutInput(event: Event) {
  // Read the value from the native input (not the ref). This handler runs in
  // capture phase, before Input's passive v-model proxy updates the ref.
  const target = event.currentTarget as HTMLInputElement;
  // Number inputs expose incomplete/invalid edits as an empty value. Do not
  // mistake that browser state for an explicit request to inherit the timeout.
  if (target.validity.badInput) return;
  const raw = target.value.trim();
  if (raw === "") {
    mcpQueryTimeoutPendingValue = null;
  } else {
    const parsed = Number(raw);
    // Backend stores the value as u64; keep out-of-range integers on the
    // invalid-value path instead of failing serde later with a generic error.
    if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed) || parsed > Number("18446744073709551615")) {
      toast(t("settings.mcpQueryTimeoutInvalid"), 5000);
      // Revert before Input's bubble-phase v-model handler sees the value, so
      // the proxy and parent ref remain aligned.
      const reverted = mcpPolicyDraft.value.queryTimeoutSecs === null ? "" : String(mcpPolicyDraft.value.queryTimeoutSecs);
      mcpQueryTimeoutInput.value = reverted;
      target.value = reverted;
      mcpQueryTimeoutPendingValue = undefined;
      return;
    }
    mcpQueryTimeoutPendingValue = parsed;
  }
  if (mcpQueryTimeoutSaveTimer !== null) clearTimeout(mcpQueryTimeoutSaveTimer);
  mcpQueryTimeoutSaveTimer = setTimeout(() => {
    mcpQueryTimeoutSaveTimer = null;
    stageMcpQueryTimeoutDraft();
  }, MCP_QUERY_TIMEOUT_SAVE_DEBOUNCE_MS);
}

function stageMcpQueryTimeoutDraft() {
  if (mcpQueryTimeoutSaveTimer !== null) {
    clearTimeout(mcpQueryTimeoutSaveTimer);
    mcpQueryTimeoutSaveTimer = null;
  }
  if (mcpQueryTimeoutPendingValue === undefined) return;
  const value = mcpQueryTimeoutPendingValue;
  mcpQueryTimeoutPendingValue = undefined;
  mcpPolicyDraft.value = {
    ...mcpPolicyDraft.value,
    queryTimeoutSecs: value,
  };
}
const mcpSelectableConnections = computed(() => selectMcpConnections(connectionStore.connections));
const mcpGroupRows = computed(() => connectionGroupDestinationRows(connectionStore.sidebarLayout));
const mcpConnectionGroupIdPaths = computed(() => buildConnectionGroupIdPathMap(connectionStore.sidebarLayout));
const mcpPolicyControlsDisabled = computed(() =>
  isMcpPolicyMutationBlocked({
    loading: mcpPolicyLoading.value || mcpAccessPolicyLoading.value,
    saving: mcpPolicySaving.value || mcpPolicyRecovering.value,
    loadError: mcpPolicyLoadError.value || mcpAccessPolicyError.value,
  }),
);

const mcpHttpCopiedTab = computed<McpHttpClientTab | "">(() => {
  if (!mcpCopied.value.startsWith("http-") || !mcpCopied.value.endsWith("-config")) return "";
  return mcpCopied.value.slice("http-".length, -"-config".length) as McpHttpClientTab;
});

function onCopyMcpHttpClientConfig(payload: { tab: McpHttpClientTab; text: string }) {
  void copyMcpText(`http-${payload.tab}-config`, payload.text);
}

const mcpHttpDraftValidationError = computed(() => {
  const host = mcpHttpSettings.value.host.trim();
  const port = Number(mcpHttpSettings.value.port);
  const path = mcpHttpSettings.value.path.trim();
  if (!mcpHttpSettings.value.enabled) return "";
  if (!host) return t("settings.mcpHttpValidationHostRequired");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return t("settings.mcpHttpValidationPortRange");
  if (!path.startsWith("/")) return t("settings.mcpHttpValidationPathPrefix");

  const isLoopback = host === "127.0.0.1" || host === "::1";
  if (isLoopback) return "";
  if (!mcpHttpSettings.value.allowRemote) return t("settings.mcpHttpValidationRemoteRequired");
  if (!mcpHttpList(mcpHttpAllowedHostsText.value).length) return t("settings.mcpHttpValidationHostsRequired");
  if (!mcpHttpList(mcpHttpAllowedOriginsText.value).length) return t("settings.mcpHttpValidationOriginsRequired");
  return "";
});

const mcpHttpHasUnsavedChanges = computed(() => {
  if (!mcpHttpPersistedSettings.value) return false;
  return JSON.stringify(mcpHttpDraftSettings()) !== JSON.stringify(mcpHttpPersistedSettings.value);
});

const webMcpEndpoint = computed(() => (webMcpHttpStatus.value ? `${window.location.origin}${webMcpHttpStatus.value.endpointPath}` : ""));

async function commitMcpPolicyDraft(): Promise<void> {
  stageMcpQueryTimeoutDraft();
  if (mcpPolicySaving.value || mcpPoliciesEqual(mcpPolicyDraft.value, mcpPolicyBaseline.value)) return;
  const snapshot = normalizeMcpGlobalPolicy(mcpPolicyDraft.value);
  mcpPolicySaving.value = true;
  try {
    await settingsStore.updateMcpGlobalPolicy({
      readOnly: snapshot.readOnly,
      allowDangerousSql: snapshot.allowDangerousSql,
      promptHighRiskSql: snapshot.promptHighRiskSql,
      callConfirmation: snapshot.callConfirmation ?? (snapshot.promptHighRiskSql ? "full" : "off"),
      allowedConnectionIds: snapshot.allowedConnectionIds,
      allowedGroupIds: snapshot.allowedGroupIds,
      allowedToolNames: snapshot.allowedToolNames,
      connectionPolicies: snapshot.connectionPolicies,
      groupPolicies: snapshot.groupPolicies,
      queryTimeoutSecs: snapshot.queryTimeoutSecs,
      pluginToolsMode: snapshot.pluginToolsMode,
    });
    if (mcpPoliciesEqual(mcpPolicyDraft.value, snapshot)) syncMcpPolicyBaseline(settingsStore.mcpGlobalPolicy);
  } finally {
    mcpPolicySaving.value = false;
  }
}

// WKWebView does not reliably present synchronous window.confirm prompts.
// Stage permission edits only after the shared in-app dialog is accepted.
const mcpPolicyConfirmation = shallowRef<{ message: string; apply: () => void } | null>(null);

function requestMcpPolicyConfirmation(message: string, apply: () => void) {
  if (!mcpPolicyControlsDisabled.value && !mcpPolicyConfirmation.value) mcpPolicyConfirmation.value = { message, apply };
}

function confirmMcpPolicyChange() {
  if (mcpPolicyRecoveryConfirmation.value) return recoverMcpAccessPolicy();
  const pending = mcpPolicyConfirmation.value;
  mcpPolicyConfirmation.value = null;
  if (!mcpPolicyControlsDisabled.value) pending?.apply();
}

function onMcpExecutionModeChange(mode: McpExecutionMode, confirmed = false) {
  if (mcpPolicyControlsDisabled.value || mode === mcpExecutionMode.value) return;
  if (mode === "high_risk_write" && !confirmed) {
    requestMcpPolicyConfirmation(t("settings.mcpExecutionModeHighRiskConfirm"), () => onMcpExecutionModeChange(mode, true));
    return;
  }
  stageMcpPolicy(mcpPolicyFieldsForExecutionMode(mode));
}

function onMcpHighRiskConfirmationChange(enabled: boolean) {
  if (mcpPolicyControlsDisabled.value) return;
  stageMcpPolicy({ callConfirmation: enabled ? "high_risk" : "off", promptHighRiskSql: false });
}

type McpConnectionExecutionMode = "read_only" | "safe_write" | "high_risk_write";

const mcpAllowedToolNames = computed(() => mcpPolicyDraft.value.allowedToolNames);

function onMcpToolAllowedChange(name: string, allowed: boolean) {
  if (!mcpToolCatalog.value || mcpToolCatalogLoading.value || mcpToolCatalogError.value || mcpPolicyControlsDisabled.value) return;
  stageMcpPolicy({ allowedToolNames: setMcpToolsEnabled(mcpAllowedToolNames.value, mcpToolCatalog.value, [name], allowed) });
}

function onMcpToolsetAllowedChange(toolset: McpToolCatalogToolset, allowed: boolean) {
  if (!mcpToolCatalog.value || mcpToolCatalogLoading.value || mcpToolCatalogError.value || mcpPolicyControlsDisabled.value) return;
  stageMcpPolicy({ allowedToolNames: setMcpToolsetEnabled(mcpAllowedToolNames.value, toolset, allowed, mcpToolCatalog.value) });
}

async function applyMcpToolset(toolsetId: string): Promise<void> {
  const catalog = mcpToolCatalog.value;
  const toolset = catalog?.toolsets.find((entry) => entry.id === toolsetId);
  if (mcpPolicySaving.value || mcpCatalogControlsDisabled.value || !catalog || !toolset) throw new Error(t("settings.mcpToolsetApplyUnavailable"));
  const allowedToolNames = mergeMcpToolsetSelection(settingsStore.mcpGlobalPolicy.allowedToolNames, mcpPolicyDraft.value.allowedToolNames, toolset, catalog);
  mcpPolicySaving.value = true;
  try {
    // The store merges this patch with saved settings, never with the page draft.
    // Storage retains immediately saved v2 sub-scopes through its existing merge.
    await settingsStore.updateMcpGlobalPolicy({ allowedToolNames });
    const saved = normalizeMcpGlobalPolicy(settingsStore.mcpGlobalPolicy);
    mcpPolicyBaseline.value = normalizeMcpGlobalPolicy({ ...mcpPolicyBaseline.value, configured: saved.configured, allowedToolNames: saved.allowedToolNames });
    const draftTools = mcpPolicyDraft.value.allowedToolNames;
    const savedTools = saved.allowedToolNames;
    // List ordering is immaterial. Reuse the persisted representation once all
    // remaining tool edits match, so Apply does not stay enabled spuriously.
    const sameTools = draftTools === savedTools || (draftTools !== null && savedTools !== null && draftTools.length === savedTools.length && draftTools.every((name) => savedTools.includes(name)));
    mcpPolicyDraft.value = normalizeMcpGlobalPolicy({ ...mcpPolicyDraft.value, configured: saved.configured, allowedToolNames: sameTools ? savedTools : draftTools });
  } finally {
    mcpPolicySaving.value = false;
  }
}

// Built-in tool catalog (toolsets, access levels, database coverage) served by
// the backend. It is static per build, so one successful load per dialog
// session is enough.
const mcpToolCatalog = ref<McpToolCatalog | null>(null);
const mcpToolCatalogLoading = ref(false);
const mcpToolCatalogError = ref("");
const mcpCatalogControlsDisabled = computed(() => mcpPolicyControlsDisabled.value || !mcpToolCatalog.value || mcpToolCatalogLoading.value || !!mcpToolCatalogError.value);
const mcpCapabilityBrowserState = ref(initialMcpCapabilityBrowserState());
const mcpCapabilityBrowserRef = ref<McpCapabilityNavigator>();

function onMcpCategoryAllowedChange(category: McpCapabilityCategoryId, allowed: boolean) {
  if (!mcpToolCatalog.value || mcpToolCatalogLoading.value || mcpToolCatalogError.value || mcpPolicyControlsDisabled.value) return;
  stageMcpPolicy({ allowedToolNames: setMcpCategoryEnabled(mcpAllowedToolNames.value, mcpToolCatalog.value, category, allowed) });
}

async function ensureMcpToolCatalog() {
  if (mcpToolCatalog.value || mcpToolCatalogLoading.value) return;
  mcpToolCatalogLoading.value = true;
  mcpToolCatalogError.value = "";
  try {
    mcpToolCatalog.value = await loadMcpToolCatalog();
  } catch (e: any) {
    mcpToolCatalogError.value = e?.message || String(e);
  } finally {
    mcpToolCatalogLoading.value = false;
  }
}

// Plugin cards: loading probes plugin sidecars, so it runs when the tab
// opens (and on refresh) rather than with the dialog. Grants save
// immediately and are not part of the staged MCP policy draft.
const mcpPluginViews = ref<PluginMcpView[] | null>(null);
const mcpPluginViewsLoading = ref(false);
const mcpPluginViewsError = ref("");
const mcpPluginViewRevisions = new Map<string, number>();
const mcpPluginSavingIds = ref(new Set<string>());

async function loadMcpPluginViews() {
  if (mcpPluginViewsLoading.value) return;
  mcpPluginViewsLoading.value = true;
  mcpPluginViewsError.value = "";
  const revisions = new Map(mcpPluginViewRevisions);
  try {
    const views = await listPluginMcpViews();
    // Discovery probes may finish after an immediate grant save. Merge the
    // untouched plugins, retaining each grant saved since this refresh began.
    mcpPluginViews.value = views.map((view) => (mcpPluginViewRevisions.get(view.pluginId) === revisions.get(view.pluginId) ? view : (mcpPluginViews.value?.find((current) => current.pluginId === view.pluginId) ?? view)));
  } catch (e: any) {
    mcpPluginViewsError.value = e?.message || String(e);
  } finally {
    mcpPluginViewsLoading.value = false;
  }
}

// The global tool allowlist still gates plugin tools on top of the plugin
// grants. A materialized allowlist without any plugin wildcard hides every
// plugin tool, which would make the plugin switches look broken.
const mcpPluginToolsBlockedByAllowlist = computed(() => {
  const allowed = mcpAllowedToolNames.value;
  // Any plugin-namespace entry (a wildcard or an explicit `dbx_<prefix>__<tool>`) means
  // the user curated plugin tools on purpose.
  return allowed !== null && !allowed.some((name) => /^dbx_.+__/.test(name));
});

const mcpPluginAllowlistPending = computed(() => {
  const baseline = mcpPolicyBaseline.value.allowedToolNames;
  return baseline !== null && !baseline.some((name) => /^dbx_.+__/.test(name)) && !mcpPluginToolsBlockedByAllowlist.value;
});

function onMcpAllowPluginTools() {
  stageMcpPolicy({ allowedToolNames: addMcpAllowedToolName(mcpAllowedToolNames.value, MCP_PLUGIN_TOOLS_WILDCARD).names });
}

function onMcpPluginViewSaved(view: PluginMcpView) {
  mcpPluginViewRevisions.set(view.pluginId, (mcpPluginViewRevisions.get(view.pluginId) ?? 0) + 1);
  mcpPluginViews.value = (mcpPluginViews.value ?? []).map((existing) => (existing.pluginId === view.pluginId ? view : existing));
}

async function persistMcpPluginGrant(...args: Parameters<typeof savePluginMcpGrant>) {
  const pluginId = args[0];
  if (mcpPluginSavingIds.value.has(pluginId)) throw new Error(t("settings.mcpBrowser.pluginSaving"));
  mcpPluginSavingIds.value.add(pluginId);
  try {
    const view = await savePluginMcpGrant(...args);
    // A plugin save can finish after the capability tab is unmounted. Keep the
    // settings session's cached grant current even when the child cannot emit.
    onMcpPluginViewSaved(view);
    return view;
  } finally {
    mcpPluginSavingIds.value.delete(pluginId);
  }
}

// Plugin sub-scope rules live only in the v2 policy; they are loaded with the
// permissions tab and saved immediately by the tree's scope editor.
const mcpAccessPolicy = ref<McpAccessPolicy | null>(null);
const mcpAccessPolicyError = ref("");
const mcpAccessPolicyLoading = ref(false);
const mcpPolicyRecovering = ref(false);
const mcpPolicyRecoveryConfirmation = ref(false);
const mcpPolicyConfirmationDialog = computed(() => ({
  open: mcpPolicyConfirmation.value !== null || mcpPolicyRecoveryConfirmation.value,
  message: mcpPolicyRecoveryConfirmation.value ? t("settings.mcpPolicyRecoverConfirm") : mcpPolicyConfirmation.value?.message,
  confirmLabel: mcpPolicyRecoveryConfirmation.value ? t("settings.mcpPolicyRecover") : t("common.confirm"),
}));
function onMcpPolicyConfirmationOpenChange(open: boolean) {
  if (!open) {
    mcpPolicyConfirmation.value = null;
    mcpPolicyRecoveryConfirmation.value = false;
  }
}
const mcpInstalledPluginsForScopes = ref<InstalledPlugin[]>([]);
const mcpPluginScopeLoadRevision = ref(0);
const mcpPluginScopes = computed(() => {
  const scopes: Record<string, { kind: string; title: string }> = {};
  for (const plugin of mcpInstalledPluginsForScopes.value) {
    const scope = pluginMcpContribution(plugin)?.scope;
    if (scope) scopes[plugin.manifest.id] = { kind: scope.kind, title: scope.title };
  }
  return scopes;
});

async function loadMcpPluginScopeContext() {
  const revision = ++mcpPluginScopeLoadRevision.value;
  const policyAtStart = mcpAccessPolicy.value;
  const pluginsRequest = listPlugins()
    .then((plugins) => {
      if (revision === mcpPluginScopeLoadRevision.value) mcpInstalledPluginsForScopes.value = plugins;
    })
    .catch((e: any) => {
      console.warn("[DBX] MCP plugin scope discovery unavailable:", e?.message || e);
    });
  mcpAccessPolicyLoading.value = true;
  try {
    const access = await loadMcpAccessPolicy();
    if (revision !== mcpPluginScopeLoadRevision.value) return;
    if (mcpAccessPolicy.value === policyAtStart) mcpAccessPolicy.value = access;
    mcpAccessPolicyError.value = "";
  } catch (e: any) {
    if (revision !== mcpPluginScopeLoadRevision.value) return;
    if (mcpAccessPolicy.value !== policyAtStart) return;
    // Do not render a stale/default permission tree as an authoritative view.
    mcpAccessPolicy.value = null;
    mcpAccessPolicyError.value = e?.message || String(e);
  } finally {
    if (revision === mcpPluginScopeLoadRevision.value) mcpAccessPolicyLoading.value = false;
    await pluginsRequest;
  }
}

async function recoverMcpAccessPolicy() {
  if (!mcpPolicyRecoveryConfirmation.value || mcpPolicyRecovering.value || mcpPolicySaving.value) return;
  mcpPolicyRecoveryConfirmation.value = false;
  mcpPolicyRecovering.value = true;
  try {
    await resetInvalidMcpAccessPolicy();
    await settingsStore.initMcpGlobalPolicy(true);
    syncMcpPolicyBaseline(settingsStore.mcpGlobalPolicy);
    mcpPolicyLoadError.value = "";
    await loadMcpPluginScopeContext();
  } catch (e: any) {
    mcpAccessPolicyError.value = e?.message || String(e);
  } finally {
    mcpPolicyRecovering.value = false;
  }
}

watch(mcpManagementTab, (tab) => {
  if (tab === "permissions") void loadMcpPluginScopeContext();
  if (tab !== "capabilities") return;
  void ensureMcpToolCatalog();
  if (mcpPluginViews.value === null) void loadMcpPluginViews();
});

const mcpCoverageConnections = computed(() => mcpSelectableConnections.value.map((connection) => ({ id: connection.id, name: connection.name, dbType: connection.db_type })));

// Entries beyond the static options: discovered plugin tool names and the
// `dbx_<prefix>__*` / `dbx_*__*` wildcards the backend matcher expands. They
// are invisible in the checkbox grid, so they render as removable chips.
const mcpCustomToolEntries = computed(() => customMcpAllowedToolNames(mcpAllowedToolNames.value));
const mcpCustomToolInput = ref("");

function onMcpCustomToolAdd() {
  if (mcpCatalogControlsDisabled.value || !mcpToolCatalog.value) return;
  const rawName = mcpCustomToolInput.value;
  if (!rawName.trim()) return;
  const current = mcpAllowedToolNames.value ?? setMcpToolsEnabled(null, mcpToolCatalog.value, [], true);
  const { names, added } = addMcpAllowedToolName(current, rawName);
  mcpCustomToolInput.value = "";
  if (added) stageMcpPolicy({ allowedToolNames: names });
}

function onMcpCustomToolRemove(name: string) {
  stageMcpPolicy({ allowedToolNames: toggleMcpAllowedToolName(mcpAllowedToolNames.value, name, false) });
}

function mcpConnectionExecutionMode(connectionId: string): McpConnectionExecutionMode | "inherit" {
  const rule = mcpPolicyDraft.value.connectionPolicies.find((item) => item.connectionId === connectionId);
  if (!rule || !rule.executionModeConfigured) return "inherit";
  if (rule.readOnly) return "read_only";
  return rule.allowDangerousSql ? "high_risk_write" : "safe_write";
}

function mcpGroupExecutionMode(groupId: string): McpConnectionExecutionMode | "inherit" {
  const rule = mcpPolicyDraft.value.groupPolicies.find((item) => item.groupId === groupId);
  if (!rule) return "inherit";
  if (rule.readOnly) return "read_only";
  return rule.allowDangerousSql ? "high_risk_write" : "safe_write";
}

function mcpInheritedGroupPolicy(connectionId: string): { mode: McpConnectionExecutionMode | "inherit"; source: string } {
  const path = mcpConnectionGroupIdPaths.value.get(connectionId) ?? [];
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const mode = mcpGroupExecutionMode(path[index]);
    if (mode !== "inherit") {
      const group = mcpGroupRows.value.find((item) => item.id === path[index]);
      return { mode, source: group?.path.join(" / ") ?? path[index] };
    }
  }
  return { mode: "inherit", source: "" };
}

function mcpInheritedGroupExecutionMode(connectionId: string): McpConnectionExecutionMode | "inherit" {
  return mcpInheritedGroupPolicy(connectionId).mode;
}

function mcpExecutionModeRank(mode: McpConnectionExecutionMode): number {
  return mode === "read_only" ? 0 : mode === "safe_write" ? 1 : 2;
}

function migrateLegacyMcpConnectionPolicy(policy: McpConnectionPolicy) {
  const connectionMode = mcpConnectionExecutionMode(policy.connectionId);
  const groupMode = mcpInheritedGroupExecutionMode(policy.connectionId);
  const inheritedMode = groupMode === "inherit" ? mcpExecutionMode.value : groupMode;
  const legacyMode = connectionMode === "inherit" ? inheritedMode : connectionMode;
  const effectiveMode = mcpExecutionModeRank(legacyMode) < mcpExecutionModeRank(inheritedMode) ? legacyMode : inheritedMode;
  const databasePolicies = policy.databasePolicies.map((databasePolicy) => {
    const databaseMode: McpConnectionExecutionMode = databasePolicy.readOnly ? "read_only" : databasePolicy.allowDangerousSql ? "high_risk_write" : "safe_write";
    const effectiveDatabaseMode = mcpExecutionModeRank(databaseMode) < mcpExecutionModeRank(effectiveMode) ? databaseMode : effectiveMode;
    return {
      ...databasePolicy,
      readOnly: effectiveDatabaseMode === "read_only",
      allowDangerousSql: effectiveDatabaseMode === "high_risk_write",
    };
  });
  return {
    readOnly: effectiveMode === "read_only",
    allowDangerousSql: effectiveMode === "high_risk_write",
    executionModeConfigured: true,
    databasePolicies,
  };
}

function mcpEffectiveExecutionMode(groupMode: McpConnectionExecutionMode | "inherit", connectionMode: McpConnectionExecutionMode | "inherit", databaseMode: McpConnectionExecutionMode | "inherit"): McpConnectionExecutionMode {
  return databaseMode !== "inherit" ? databaseMode : connectionMode !== "inherit" ? connectionMode : groupMode !== "inherit" ? groupMode : mcpExecutionMode.value;
}

function onMcpGroupExecutionModeChange(groupId: string, mode: McpConnectionExecutionMode | "inherit", confirmed = false) {
  if (mcpPolicyControlsDisabled.value) return;
  if (mode === "high_risk_write" && !confirmed) {
    requestMcpPolicyConfirmation(t("settings.mcpGroupPolicyHighRiskConfirm"), () => onMcpGroupExecutionModeChange(groupId, mode, true));
    return;
  }
  const groupPolicies = mcpPolicyDraft.value.groupPolicies.filter((item) => item.groupId !== groupId);
  if (mode !== "inherit") {
    groupPolicies.push({
      groupId,
      readOnly: mode === "read_only",
      allowDangerousSql: mode === "high_risk_write",
    });
  }
  stageMcpPolicy({ groupPolicies });
}

// A connection rule is only worth persisting when it actually changes something: an
// explicit execution mode, a narrowed database scope, a per-database override, or the
// Salesforce DML opt-in. Rules that merely restate the inherited defaults are dropped so
// the stored policy stays readable and keeps following later global changes.
function mcpConnectionPolicyIsMeaningful(rule: McpConnectionPolicy): boolean {
  return rule.executionModeConfigured || rule.databaseScope !== "all" || rule.databasePolicies.length > 0 || rule.allowSalesforceDml;
}

function onMcpConnectionExecutionModeChange(connectionId: string, mode: McpConnectionExecutionMode | "inherit", confirmed = false) {
  if (mcpPolicyControlsDisabled.value) return;
  if (mode === "high_risk_write" && !confirmed) {
    requestMcpPolicyConfirmation(t("settings.mcpExecutionModeHighRiskConfirm"), () => onMcpConnectionExecutionModeChange(connectionId, mode, true));
    return;
  }
  const existing = mcpPolicyDraft.value.connectionPolicies.find((item) => item.connectionId === connectionId);
  const rules = mcpPolicyDraft.value.connectionPolicies.filter((item) => item.connectionId !== connectionId);
  const migrated = existing && existing.executionModePolicyVersion !== 1 ? migrateLegacyMcpConnectionPolicy(existing) : null;
  const selectedMode =
    migrated && mode === "inherit"
      ? migrated
      : {
          readOnly: mode === "read_only",
          allowDangerousSql: mode === "high_risk_write",
          executionModeConfigured: mode !== "inherit",
          databasePolicies: migrated?.databasePolicies ?? existing?.databasePolicies ?? [],
        };
  const next = {
    connectionId,
    readOnly: selectedMode.readOnly,
    allowDangerousSql: selectedMode.allowDangerousSql,
    executionModeConfigured: selectedMode.executionModeConfigured,
    executionModePolicyVersion: 1,
    databaseScope: existing?.databaseScope ?? ("all" as const),
    allowedDatabases: existing?.allowedDatabases ?? [],
    databasePolicies: selectedMode.databasePolicies,
    // Switching a connection to read-only silently revokes the DML opt-in, matching
    // the backend's ceiling: an agent must never keep a write path it lost.
    allowSalesforceDml: (existing?.allowSalesforceDml ?? false) && !selectedMode.readOnly,
  };
  if (mcpConnectionPolicyIsMeaningful(next)) rules.push(next);
  stageMcpPolicy({ connectionPolicies: rules });
}

function onMcpConnectionSalesforceDmlChange(connectionId: string, allowed: boolean) {
  const existing = mcpPolicyDraft.value.connectionPolicies.find((item) => item.connectionId === connectionId);
  if (allowed) {
    // Read-only is a hard ceiling on the server too, so letting the box stay checked
    // here would only advertise a write path that every prepare call then refuses.
    const effectiveMode = mcpEffectiveExecutionMode(mcpInheritedGroupExecutionMode(connectionId), mcpConnectionExecutionMode(connectionId), "inherit");
    if (effectiveMode === "read_only") {
      toast(t("settings.mcpConnectionPolicyAllowSalesforceDmlReadOnlyBlocked"), 5000);
      return;
    }
  }
  const rules = mcpPolicyDraft.value.connectionPolicies.filter((item) => item.connectionId !== connectionId);
  const next: McpConnectionPolicy = {
    connectionId,
    readOnly: existing?.readOnly ?? false,
    allowDangerousSql: existing?.allowDangerousSql ?? false,
    executionModeConfigured: existing?.executionModeConfigured ?? false,
    executionModePolicyVersion: existing?.executionModePolicyVersion ?? null,
    databaseScope: existing?.databaseScope ?? "all",
    allowedDatabases: existing?.allowedDatabases ?? [],
    databasePolicies: existing?.databasePolicies ?? [],
    allowSalesforceDml: allowed,
  };
  if (mcpConnectionPolicyIsMeaningful(next)) rules.push(next);
  stageMcpPolicy({ connectionPolicies: rules });
}

function onMcpDatabaseExecutionModeChange(connectionId: string, databaseName: string, mode: McpConnectionExecutionMode | "inherit", confirmed = false) {
  if (mcpPolicyControlsDisabled.value) return;
  if (mode === "high_risk_write" && !confirmed) {
    requestMcpPolicyConfirmation(t("settings.mcpDatabasePolicyHighRiskConfirm"), () => onMcpDatabaseExecutionModeChange(connectionId, databaseName, mode, true));
    return;
  }
  const existing = mcpPolicyDraft.value.connectionPolicies.find((item) => item.connectionId === connectionId);
  if (!existing || existing.databaseScope !== "selected" || !existing.allowedDatabases.includes(databaseName)) return;
  const migrated = existing.executionModePolicyVersion === 1 ? null : migrateLegacyMcpConnectionPolicy(existing);
  const databasePolicies = (migrated?.databasePolicies ?? existing.databasePolicies).filter((policy) => policy.databaseName !== databaseName);
  if (mode !== "inherit") {
    databasePolicies.push({ databaseName, readOnly: mode === "read_only", allowDangerousSql: mode === "high_risk_write" });
  }
  const next = {
    ...existing,
    ...(migrated ?? {}),
    executionModePolicyVersion: 1,
    databasePolicies,
  };
  const rules = mcpPolicyDraft.value.connectionPolicies.filter((item) => item.connectionId !== connectionId);
  if (mcpConnectionPolicyIsMeaningful(next)) rules.push(next);
  stageMcpPolicy({ connectionPolicies: rules });
}

// ---------- Access-control tree ----------
// The tree edits the same v1 policy fields as the former wizard steps; level
// edits reuse the handlers above, visibility and database scope live here.
let mcpLastCustomScope: { allowedGroupIds: string[]; allowedConnectionIds: string[] } | null = null;

function mcpTreeGroupDescendants(groupId: string): { groupIds: string[]; connectionIds: string[] } {
  const groupIds: string[] = [];
  const connectionIds: string[] = [];
  type Node = ReturnType<typeof buildMcpResourceTree>[number];
  const find = (nodes: Node[]): Node | undefined => {
    for (const node of nodes) {
      if (node.type === "group" && node.id === groupId) return node;
      if (node.type === "group") {
        const found = find(node.children);
        if (found) return found;
      }
    }
    return undefined;
  };
  const collect = (nodes: Node[]) => {
    for (const node of nodes) {
      if (node.type === "connection") connectionIds.push(node.connection.id);
      else {
        groupIds.push(node.id);
        collect(node.children);
      }
    }
  };
  const group = find(buildMcpResourceTree(connectionStore.sidebarLayout, mcpSelectableConnections.value));
  if (group?.type === "group") collect(group.children);
  return { groupIds, connectionIds };
}

function onMcpTreeScopeMode(mode: "all" | "custom", confirmed = false) {
  if (mcpPolicyControlsDisabled.value) return;
  const custom = mcpPolicyDraft.value.allowedConnectionIds !== null;
  if ((mode === "custom") === custom) return;
  if (mode === "all") {
    if ((mcpPolicyDraft.value.allowedGroupIds.length > 0 || (mcpPolicyDraft.value.allowedConnectionIds?.length ?? 0) > 0) && !confirmed) {
      requestMcpPolicyConfirmation(t("settings.mcpResourceScopeAllConfirm"), () => onMcpTreeScopeMode(mode, true));
      return;
    }
    mcpLastCustomScope = { allowedGroupIds: [...mcpPolicyDraft.value.allowedGroupIds], allowedConnectionIds: [...(mcpPolicyDraft.value.allowedConnectionIds ?? [])] };
    stageMcpPolicy({ allowedGroupIds: [], allowedConnectionIds: null });
    return;
  }
  stageMcpPolicy({ allowedGroupIds: [...(mcpLastCustomScope?.allowedGroupIds ?? [])], allowedConnectionIds: [...(mcpLastCustomScope?.allowedConnectionIds ?? [])] });
}

function onMcpTreeGroupVisible(groupId: string, visible: boolean) {
  const descendants = mcpTreeGroupDescendants(groupId);
  // Selecting a group subsumes the explicit selections below it.
  const allowedGroupIds = mcpPolicyDraft.value.allowedGroupIds.filter((id) => id !== groupId && (!visible || !descendants.groupIds.includes(id)));
  const allowedConnectionIds = (mcpPolicyDraft.value.allowedConnectionIds ?? []).filter((id) => !visible || !descendants.connectionIds.includes(id));
  if (visible) allowedGroupIds.push(groupId);
  stageMcpPolicy({ allowedGroupIds, allowedConnectionIds });
}

function onMcpTreeConnectionVisible(connectionId: string, visible: boolean) {
  const next = new Set(mcpPolicyDraft.value.allowedConnectionIds ?? []);
  if (visible) next.add(connectionId);
  else next.delete(connectionId);
  stageMcpPolicy({ allowedConnectionIds: [...next] });
}

function mcpTreeConnectionRule(connectionId: string): McpConnectionPolicy {
  return (
    mcpPolicyDraft.value.connectionPolicies.find((item) => item.connectionId === connectionId) ?? {
      connectionId,
      readOnly: false,
      allowDangerousSql: false,
      executionModeConfigured: false,
      executionModePolicyVersion: 1,
      databaseScope: "all",
      allowedDatabases: [],
      databasePolicies: [],
      allowSalesforceDml: false,
    }
  );
}

function stageMcpTreeConnectionRule(next: McpConnectionPolicy) {
  const rules = mcpPolicyDraft.value.connectionPolicies.filter((item) => item.connectionId !== next.connectionId);
  if (mcpConnectionPolicyIsMeaningful(next)) rules.push(next);
  stageMcpPolicy({ connectionPolicies: rules });
}

function onMcpTreeDatabaseScope(connectionId: string, scope: McpConnectionPolicy["databaseScope"], confirmed = false) {
  if (mcpPolicyControlsDisabled.value) return;
  const existing = mcpTreeConnectionRule(connectionId);
  if (scope === existing.databaseScope) return;
  if (scope !== "selected" && existing.databasePolicies.length > 0 && !confirmed) {
    requestMcpPolicyConfirmation(t("settings.mcpDatabaseScopeClearsPermissionExceptions"), () => onMcpTreeDatabaseScope(connectionId, scope, true));
    return;
  }
  stageMcpTreeConnectionRule({
    ...existing,
    databaseScope: scope,
    allowedDatabases: scope === "selected" ? existing.allowedDatabases : [],
    databasePolicies: scope === "selected" ? existing.databasePolicies : [],
  });
}

function onMcpTreeDatabaseAllowed(connectionId: string, database: string, allowed: boolean, confirmed = false) {
  if (mcpPolicyControlsDisabled.value) return;
  const existing = mcpTreeConnectionRule(connectionId);
  if (!allowed && existing.databasePolicies.some((policy) => policy.databaseName === database) && !confirmed) {
    requestMcpPolicyConfirmation(t("settings.mcpDatabaseScopeClearsPermissionExceptions"), () => onMcpTreeDatabaseAllowed(connectionId, database, allowed, true));
    return;
  }
  const allowedDatabases = allowed ? [...new Set([...existing.allowedDatabases, database])] : existing.allowedDatabases.filter((item) => item !== database);
  stageMcpTreeConnectionRule({
    ...existing,
    databaseScope: "selected",
    allowedDatabases,
    databasePolicies: existing.databasePolicies.filter((policy) => allowedDatabases.includes(policy.databaseName)),
  });
}

function onMcpDatabaseAccessChange(connectionId: string, value: McpDatabaseAccess) {
  if (mcpPolicyControlsDisabled.value) return;
  const before = editableDatabaseAccess(mcpPolicyDraft.value, connectionId, connectionStore.sidebarLayout, mcpSelectableConnections.value);
  const edited = mcpDatabaseEditedOverrides.get(connectionId) ?? new Set<string>();
  const names = new Set([...before.databasePolicies, ...value.databasePolicies].map((entry) => entry.databaseName));
  for (const name of names) {
    if (JSON.stringify(before.databasePolicies.find((entry) => entry.databaseName === name)) !== JSON.stringify(value.databasePolicies.find((entry) => entry.databaseName === name))) edited.add(name);
  }
  mcpDatabaseEditedOverrides.set(connectionId, edited);
  stageMcpPolicy({ connectionPolicies: mergeDatabaseAccess(mcpPolicyDraft.value, connectionId, value, connectionStore.sidebarLayout, mcpSelectableConnections.value) });
}

async function applyMcpDatabaseAccess(connectionId: string): Promise<void> {
  if (mcpPolicySaving.value || mcpPolicyControlsDisabled.value || !mcpSelectableConnections.value.some((connection) => connection.id === connectionId)) throw new Error(t("settings.mcpDatabaseUnavailable"));
  const layout = connectionStore.sidebarLayout;
  const connections = mcpSelectableConnections.value;
  const access = editableDatabaseAccess(mcpPolicyDraft.value, connectionId, layout, connections);
  const savedRule = settingsStore.mcpGlobalPolicy.connectionPolicies.find((entry) => entry.connectionId === connectionId);
  if (savedRule && savedRule.executionModePolicyVersion !== 1) {
    const persisted = editableDatabaseAccess(settingsStore.mcpGlobalPolicy, connectionId, layout, connections);
    // Legacy ceilings may appear wider solely because a parent permission is
    // pending. Only explicitly edited database overrides may carry that change
    // into a partial save; unchanged overrides retain their saved effective level.
    access.databasePolicies = access.databasePolicies.map((entry) => {
      if (mcpDatabaseEditedOverrides.get(connectionId)?.has(entry.databaseName)) return entry;
      return persisted.databasePolicies.find((saved) => saved.databaseName === entry.databaseName) ?? entry;
    });
  }
  const connectionPolicies = mergeDatabaseAccess(settingsStore.mcpGlobalPolicy, connectionId, access, layout, connections);
  mcpPolicySaving.value = true;
  try {
    await settingsStore.updateMcpGlobalPolicy({ connectionPolicies });
    await settingsStore.initMcpGlobalPolicy(true);
    const saved = normalizeMcpGlobalPolicy(settingsStore.mcpGlobalPolicy);
    const savedAccess = editableDatabaseAccess(saved, connectionId, layout, connections);
    // Advance only this scope's baseline. The connection's default permission,
    // visibility, other connections and runtime/tool drafts remain untouched.
    mcpPolicyBaseline.value = normalizeMcpGlobalPolicy({ ...mcpPolicyBaseline.value, configured: saved.configured, connectionPolicies: mergeDatabaseAccess(mcpPolicyBaseline.value, connectionId, savedAccess, layout, connections) });
    mcpPolicyDraft.value = normalizeMcpGlobalPolicy({ ...mcpPolicyDraft.value, configured: saved.configured, connectionPolicies: mergeDatabaseAccess(mcpPolicyDraft.value, connectionId, savedAccess, layout, connections) });
    mcpDatabaseEditedOverrides.delete(connectionId);
  } finally {
    mcpPolicySaving.value = false;
  }
}

async function loadMcpTreeDatabases(connection: ConnectionConfig): Promise<string[]> {
  // SQL list_databases reads the live pool; connect first like the sidebar does.
  await connectionStore.ensureConnected(connection.id, { activate: false });
  const databases =
    connection.db_type === "mongodb" ? await mongoListMcpTreeDatabases(connection.id) : connection.db_type === "redis" ? (await redisListMcpTreeDatabases(connection.id)).map((database) => String(database.db)) : (await listMcpTreeDatabases(connection.id)).map((database) => database.name);
  return [...new Set(databases.map((database) => database.trim()).filter(Boolean))];
}

function mcpHttpList(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,\n]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function normalizeMcpHttpSettings(settings: McpHttpServerSettings): McpHttpServerSettings {
  return {
    ...settings,
    host: settings.host.trim(),
    path: settings.path.trim(),
    allowedHosts: mcpHttpList(settings.allowedHosts.join("\n")),
    allowedOrigins: mcpHttpList(settings.allowedOrigins.join("\n")),
  };
}

function mcpHttpDraftSettings(): McpHttpServerSettings {
  return normalizeMcpHttpSettings({
    ...mcpHttpSettings.value,
    allowedHosts: mcpHttpList(mcpHttpAllowedHostsText.value),
    allowedOrigins: mcpHttpList(mcpHttpAllowedOriginsText.value),
  });
}

function formatMcpHttpError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("remote MCP HTTP binding requires allowed hosts and allowed origins")) {
    return t("settings.mcpHttpErrorRemoteHostsAndOrigins");
  }
  if (message.includes("remote MCP HTTP binding requires")) {
    return t("settings.mcpHttpErrorRemoteBinding");
  }
  if (message.includes("Address already in use")) {
    return t("settings.mcpHttpErrorPortInUse");
  }
  return message;
}

async function loadMcpHttpSettings() {
  if (mcpHttpLoading.value) return;
  mcpHttpLoading.value = true;
  mcpHttpError.value = "";
  try {
    if (isWeb) {
      const status = await loadWebMcpHttpStatus();
      webMcpHttpStatus.value = status;
      webMcpEnabledDraft.value = status.enabled;
      webMcpAllowedHostsText.value = status.allowedHosts.join("\n");
      webMcpAllowedOriginsText.value = status.allowedOrigins.join("\n");
      webMcpError.value = "";
      return;
    }
    const [settings, status] = await Promise.all([loadMcpHttpServerSettings(), mcpHttpServerStatus()]);
    mcpHttpSettings.value = normalizeMcpHttpSettings(settings);
    mcpHttpPersistedSettings.value = normalizeMcpHttpSettings(settings);
    mcpHttpStatus.value = status;
    mcpHttpAllowedHostsText.value = settings.allowedHosts.join("\n");
    mcpHttpAllowedOriginsText.value = settings.allowedOrigins.join("\n");
  } catch (error: unknown) {
    mcpHttpError.value = formatMcpHttpError(error);
  } finally {
    mcpHttpLoading.value = false;
  }
}

async function saveWebMcpSettings() {
  if (webMcpSaving.value || webMcpHttpStatus.value?.deploymentManaged) return;
  webMcpSaving.value = true;
  webMcpError.value = "";
  const settings: WebMcpHttpSettings = {
    enabled: webMcpEnabledDraft.value,
    allowedHosts: mcpHttpList(webMcpAllowedHostsText.value),
    allowedOrigins: mcpHttpList(webMcpAllowedOriginsText.value),
  };
  try {
    const status = await saveWebMcpHttpSettings(settings);
    webMcpHttpStatus.value = status;
    webMcpEnabledDraft.value = status.enabled;
    webMcpAllowedHostsText.value = status.allowedHosts.join("\n");
    webMcpAllowedOriginsText.value = status.allowedOrigins.join("\n");
  } catch (error: unknown) {
    webMcpError.value = formatMcpHttpError(error);
  } finally {
    webMcpSaving.value = false;
  }
}

async function rotateWebMcpAccessToken() {
  if (webMcpSaving.value || webMcpHttpStatus.value?.deploymentManaged) return;
  webMcpSaving.value = true;
  webMcpError.value = "";
  try {
    webMcpHttpStatus.value = await rotateWebMcpToken();
  } catch (error: unknown) {
    webMcpError.value = formatMcpHttpError(error);
  } finally {
    webMcpSaving.value = false;
  }
}

async function saveMcpHttpSettings() {
  if (mcpHttpSaving.value) return;
  mcpHttpSaving.value = true;
  mcpHttpError.value = "";
  const settings = mcpHttpDraftSettings();
  try {
    const status = await saveMcpHttpServerSettings(settings);
    mcpHttpSettings.value = settings;
    mcpHttpPersistedSettings.value = normalizeMcpHttpSettings(settings);
    mcpHttpStatus.value = status;
    mcpHttpAllowedHostsText.value = settings.allowedHosts.join("\n");
    mcpHttpAllowedOriginsText.value = settings.allowedOrigins.join("\n");
  } catch (error: unknown) {
    mcpHttpError.value = formatMcpHttpError(error);
  } finally {
    mcpHttpSaving.value = false;
  }
}

async function rotateMcpHttpToken() {
  if (mcpHttpSaving.value || !window.confirm(t("settings.mcpHttpRotateTokenConfirm"))) return;
  mcpHttpSaving.value = true;
  mcpHttpError.value = "";
  try {
    mcpHttpStatus.value = await rotateMcpHttpServerToken();
  } catch (error: unknown) {
    mcpHttpError.value = formatMcpHttpError(error);
  } finally {
    mcpHttpSaving.value = false;
  }
}

const mcpLaunchConfig = computed<McpLaunchConfig | undefined>(() => {
  if (isWeb) {
    return {
      command: "dbx-mcp-server",
      env: {
        DBX_WEB_URL: mcpWebBackendUrl(window.location.origin, apiUrl("/api")),
        DBX_WEB_PASSWORD: "your-web-login-password",
      },
    };
  }
  const env = mcpProfileEnv(mcpStatus.value);
  if (mcpStatus.value?.native_bin_path) {
    return preferMcpNativeLaunch({ command: "dbx-mcp-server", env }, mcpStatus.value.native_bin_path);
  }
  if (mcpStatus.value?.node_path && mcpStatus.value.script_path) {
    return {
      command: mcpStatus.value.node_path,
      args: [mcpStatus.value.script_path],
      env,
    };
  }
  if (mcpStatus.value?.bin_path) {
    return { command: mcpStatus.value.bin_path, env };
  }
  return env ? { command: "dbx-mcp-server", env } : undefined;
});

const mcpJsonRecommendedConfig = computed(() => buildMcpJsonConfig(mcpLaunchConfig.value));

const mcpTraeRecommendedConfig = computed(() => buildMcpTraeConfig(mcpLaunchConfig.value));

const mcpQoderRecommendedConfig = computed(() => buildMcpQoderConfig(mcpLaunchConfig.value));

const mcpVsCodeRecommendedConfig = computed(() => buildMcpVsCodeConfig(mcpLaunchConfig.value));

const mcpCherryStudioRecommendedConfig = computed(() => buildMcpCherryStudioConfig(mcpLaunchConfig.value));

const mcpCodexRecommendedConfig = computed(() => buildMcpCodexConfig(mcpLaunchConfig.value));
const mcpDeepSeekHarnessRecommendedConfig = computed(() => buildMcpDeepSeekHarnessConfig(mcpLaunchConfig.value));

const mcpOpenCodeRecommendedConfig = computed(() => buildMcpOpenCodeConfig(mcpLaunchConfig.value));
const mcpPiRecommendedConfig = computed(() => buildMcpPiConfig(mcpLaunchConfig.value));
const mcpWorkBuddyRecommendedConfig = computed(() => buildMcpWorkBuddyConfig(mcpLaunchConfig.value));
const mcpAntigravityRecommendedConfig = computed(() => buildMcpAntigravityConfig(mcpLaunchConfig.value));

const mcpWindowsVersionUnknown = computed(() => isWindows() && mcpStatus.value?.installation_source === "native" && !mcpStatus.value.current_version);
const mcpStatusTone = computed<"ok" | "warning" | "muted">(() => {
  if (!mcpStatus.value) return "muted";
  if (!mcpStatus.value.installed || mcpWindowsVersionUnknown.value || mcpStatus.value.update_available || mcpStatus.value.error || mcpKeychainNeedsAuthorization.value) return "warning";
  return "ok";
});

const mcpStatusLabel = computed(() => {
  if (mcpStatusLoading.value) return t("settings.mcpChecking");
  if (mcpStatusError.value) return t("settings.mcpStatusError");
  if (!mcpStatus.value) return t("settings.mcpStatusUnknown");
  if (!mcpStatus.value.installed) return t("settings.mcpNotInstalled");
  if (mcpWindowsVersionUnknown.value) return t("settings.mcpVersionUnknown");
  if (mcpStatus.value.update_available) return t("settings.mcpUpdateAvailable");
  if (mcpKeychainNeedsAuthorization.value) return t("settings.mcpKeychainBadge");
  return t("settings.mcpReady");
});

const mcpUninstallCommand = computed(() => mcpStatus.value?.uninstall_command || "npm uninstall -g @dbx-app/mcp-server");
const mcpNativeMigrationAvailable = computed(() => mcpStatus.value?.installation_source === "npm");
const { refreshMcpStatus, refreshAfterInstall } = createMcpStatusRefresh(async () => {
  mcpStatusLoading.value = true;
  mcpStatusError.value = "";
  const requestId = beginMcpStatusRequest();
  try {
    mcpStatus.value = await checkMcpServerStatus();
    // 通知工具栏徽章同步：携带已获取的 update_available，避免根组件重复查询 npm registry。
    window.dispatchEvent(
      new CustomEvent("dbx-mcp-status-changed", {
        detail: { updateAvailable: mcpUpdateAvailability(mcpStatus.value), requestId },
      }),
    );
  } catch (e: any) {
    mcpStatusError.value = e?.message || String(e);
  } finally {
    mcpStatusLoading.value = false;
  }
  await refreshMcpKeychainAccess();
});

// macOS only: an MCP client launches dbx-mcp in the background, where Keychain cannot prompt.
// A missing or stale authorization therefore surfaces only as an opaque tool error in the client.
async function refreshMcpKeychainAccess() {
  if (!mcpStatus.value?.installed) {
    mcpKeychainAccess.value = null;
    return;
  }
  try {
    mcpKeychainAccess.value = await checkMcpKeychainAccess();
  } catch {
    mcpKeychainAccess.value = "unknown";
  }
}

async function authorizeMcpKeychainAccess() {
  if (mcpKeychainAuthorizing.value) return;
  mcpKeychainAuthorizing.value = true;
  mcpKeychainMessage.value = "";
  mcpKeychainMessageError.value = false;
  try {
    await authorizeMcpKeychain();
    await refreshMcpKeychainAccess();
    // The command re-verifies from a fresh process, so a stale answer here means the choice was not retained.
    mcpKeychainMessageError.value = mcpKeychainNeedsAuthorization.value;
    mcpKeychainMessage.value = mcpKeychainNeedsAuthorization.value ? t("settings.mcpKeychainNotRetained") : t("settings.mcpKeychainAuthorized");
  } catch (e: any) {
    mcpKeychainMessage.value = t("settings.mcpKeychainAuthorizeFailed", { error: e?.message || String(e) });
    mcpKeychainMessageError.value = true;
  } finally {
    mcpKeychainAuthorizing.value = false;
  }
}

async function copyMcpText(kind: McpCopyKind, value: string) {
  mcpCopied.value = kind;
  try {
    await copyToClipboard(value);
  } catch {
    mcpCopied.value = "";
    return;
  }
  window.setTimeout(() => {
    if (mcpCopied.value === kind) mcpCopied.value = "";
  }, 1500);
}

async function installMcp() {
  if (mcpInstalling.value || mcpUninstalling.value) return;
  mcpInstalling.value = true;
  mcpInstallMessage.value = "";
  mcpInstallError.value = false;
  try {
    const target = windowsMcpTarget(mcpStatus.value);
    const result = mcpNativeMigrationAvailable.value || !mcpStatus.value?.installed ? await installNativeMcpServer(target) : await installMcpServer(target);
    mcpInstallMessage.value = result;
    mcpInstallError.value = false;
    await refreshAfterInstall();
    if (target && (mcpStatusError.value || !verifiedNativeTarget(mcpStatus.value, target))) {
      throw new Error(t("settings.mcpVersionMismatch", { target, actual: mcpStatusError.value ? t("settings.mcpVersionUnknown") : (mcpStatus.value?.current_version ?? t("settings.mcpVersionUnknown")) }));
    }
    notifyComponentUpdatesChanged();
  } catch (e: any) {
    const reason = e?.message || String(e);
    mcpInstallMessage.value = isWindows() ? `${t("settings.mcpInstallFailed")} · ${reason}` : reason;
    mcpInstallError.value = true;
  } finally {
    mcpInstalling.value = false;
    if (!isWindows())
      window.setTimeout(() => {
        mcpInstallMessage.value = "";
        mcpInstallError.value = false;
      }, 3000);
  }
}

async function uninstallMcp() {
  if (mcpInstalling.value || mcpUninstalling.value || !mcpStatus.value?.installed) return;
  if (!window.confirm(t("settings.mcpUninstallConfirm"))) return;
  mcpUninstalling.value = true;
  mcpInstallMessage.value = "";
  mcpInstallError.value = false;
  try {
    mcpInstallMessage.value = await uninstallMcpServer();
    await refreshMcpStatus();
    notifyComponentUpdatesChanged();
  } catch (e: any) {
    mcpInstallMessage.value = t("settings.mcpUninstallFailed", { error: e?.message || String(e) });
    mcpInstallError.value = true;
  } finally {
    mcpUninstalling.value = false;
    if (!isWindows())
      window.setTimeout(() => {
        mcpInstallMessage.value = "";
        mcpInstallError.value = false;
      }, 3000);
  }
}

async function uninstallNpmMcpFallback() {
  if (mcpInstalling.value || mcpUninstalling.value || !mcpStatus.value?.npm_installed) return;
  if (!window.confirm(t("settings.mcpRemoveNpmFallbackConfirm"))) return;
  mcpUninstalling.value = true;
  mcpInstallMessage.value = "";
  mcpInstallError.value = false;
  try {
    mcpInstallMessage.value = await uninstallNpmMcpServer();
    await refreshMcpStatus();
    notifyComponentUpdatesChanged();
  } catch (e: any) {
    mcpInstallMessage.value = t("settings.mcpRemoveNpmFallbackFailed", { error: e?.message || String(e) });
    mcpInstallError.value = true;
  } finally {
    mcpUninstalling.value = false;
    if (!isWindows())
      window.setTimeout(() => {
        mcpInstallMessage.value = "";
        mcpInstallError.value = false;
      }, 3000);
  }
}

// ---------- WebDAV Sync ----------
const webdavEndpoint = ref(localStorage.getItem("dbx-webdav-endpoint") || "");
const webdavUsername = ref(localStorage.getItem("dbx-webdav-username") || "");
const webdavPassword = ref("");
const webdavRememberPassword = ref(localStorage.getItem("dbx-webdav-remember-password") === "true");
const webdavHasSavedPassword = ref(false);
const webdavRemotePath = ref(localStorage.getItem("dbx-webdav-remote-path") || DEFAULT_WEB_DAV_REMOTE_PATH);
const webdavUserAgent = ref(localStorage.getItem("dbx-webdav-user-agent") || "");
const webdavSyncSecrets = ref(false);
const webdavSecretsPassphrase = ref("");
const webdavHasSavedSecretsPassphrase = ref(false);
const webdavAutoUploadEnabled = ref(localStorage.getItem("dbx-webdav-auto-upload-enabled") === "true");
const webdavAutoUploadIntervalMinutes = ref(Number(localStorage.getItem("dbx-webdav-auto-upload-interval-minutes") || String(DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES)));
const webdavAutoUploadIntervalHint = computed(() => {
  const formatted = formatWebDavAutoUploadInterval(webdavAutoUploadIntervalMinutes.value, locale.value, {
    minute: t("settings.syncAutoUploadUnitMinute"),
    hour: t("settings.syncAutoUploadUnitHour"),
    day: t("settings.syncAutoUploadUnitDay"),
  });
  const key = formatted.approximate ? "settings.syncAutoUploadScheduleHintApproximate" : "settings.syncAutoUploadScheduleHint";
  return t(key, { interval: formatted.interval });
});
const webdavBusy = ref<"" | "test" | "upload" | "download" | "clear">("");
const webdavPasswordTargets = reactive(new Map<string, WebDavConfig>());
function setWebDavPasswordTarget(config: WebDavConfig) {
  const target = { ...config, password: undefined };
  webdavPasswordTargets.set(webDavSyncTarget(target), target);
  writeWebDavPasswordTargets([...webdavPasswordTargets.values()]);
}
function deleteWebDavPasswordTarget(config: WebDavConfig) {
  webdavPasswordTargets.delete(webDavSyncTarget(config));
  writeWebDavPasswordTargets([...webdavPasswordTargets.values()]);
}
for (const target of readWebDavPasswordTargets()) {
  webdavPasswordTargets.set(webDavSyncTarget(target), target);
}
{
  const initialWebDavConfig = readWebDavAutoUploadConfig().webDavConfig;
  if (initialWebDavConfig?.endpoint.trim()) {
    const target = { ...initialWebDavConfig, password: undefined };
    webdavPasswordTargets.set(webDavSyncTarget(target), target);
  }
}
const webdavMessage = ref("");
const webdavError = ref(false);
const webdavLastSuccessfulSyncAt = ref<string | null>(null);
const webdavLastSuccessfulSyncText = computed(() => {
  if (!webdavLastSuccessfulSyncAt.value) return t("settings.syncNeverSuccessful");
  return new Date(webdavLastSuccessfulSyncAt.value).toLocaleString(locale.value);
});
const s3Endpoint = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.endpoint) || "");
const s3Region = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.region) || "");
const s3Bucket = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.bucket) || "");
const s3AccessKeyId = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.accessKeyId) || "");
const s3SecretAccessKey = ref("");
const s3RememberSecret = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.rememberSecret) === "true");
const s3HasSavedSecret = ref(false);
const s3ObjectKey = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.objectKey) || DEFAULT_S3_OBJECT_KEY);
const s3ForcePathStyle = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.forcePathStyle) === "true");
const s3AutoUploadEnabled = ref(localStorage.getItem(S3_FIELD_STORAGE_KEYS.autoUploadEnabled) === "true");
const s3AutoUploadIntervalMinutes = ref(Number(localStorage.getItem(S3_FIELD_STORAGE_KEYS.autoUploadIntervalMinutes) || String(DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES)));
const s3AutoUploadIntervalHint = computed(() => {
  const formatted = formatWebDavAutoUploadInterval(s3AutoUploadIntervalMinutes.value, locale.value, {
    minute: t("settings.syncAutoUploadUnitMinute"),
    hour: t("settings.syncAutoUploadUnitHour"),
    day: t("settings.syncAutoUploadUnitDay"),
  });
  const key = formatted.approximate ? "settings.syncAutoUploadScheduleHintApproximate" : "settings.syncAutoUploadScheduleHint";
  return t(key, { interval: formatted.interval });
});
const s3Busy = ref<"" | "test" | "upload" | "download">("");
const s3Message = ref("");
const s3Error = ref(false);
const s3LastSuccessfulSyncAt = ref<string | null>(null);
const s3LastSuccessfulSyncText = computed(() => {
  if (!s3LastSuccessfulSyncAt.value) return t("settings.syncNeverSuccessful");
  return new Date(s3LastSuccessfulSyncAt.value).toLocaleString(locale.value);
});
const s3Ready = computed(() => !!s3Bucket.value.trim() && !!s3AccessKeyId.value.trim() && !s3Busy.value);
const localBackupSecretsPassphrase = ref("");
const localBackupBusy = ref<"" | "export" | "import">("");
const localBackupMessage = ref("");
const localBackupError = ref(false);
const localBackupPath = ref("");
const localBackupDirectoryStorageKey = "dbx-local-backup-directory";
const localBackupDirectory = ref(localStorage.getItem(localBackupDirectoryStorageKey) || "");
const syncMethodTab = ref<SyncMethod>(readSyncMethod());
const syncSelectionOpen = ref(false);
const syncSelectionMode = ref<"upload" | "restore">("upload");
const syncSelectionCatalog = ref<SyncSnapshotCatalog | null>(null);

const snippetProvider = ref<SnippetProvider>((localStorage.getItem("dbx-snippet-provider") as SnippetProvider) || "github");
const snippetInstanceUrl = ref(localStorage.getItem("dbx-gitlab-instance-url") || "https://gitlab.com");
const activeSnippetInstanceUrl = ref(snippetInstanceUrl.value);
const snippetInstanceError = ref("");
const snippetPreferenceKey = () => `dbx-snippet-remember-token-${snippetProvider.value}${snippetProvider.value === "gitlab" ? `-${activeSnippetInstanceUrl.value}` : ""}`;
const snippetPassphrasePreferenceKey = () => `dbx-snippet-remember-passphrase-${snippetProvider.value}${snippetProvider.value === "gitlab" ? `-${activeSnippetInstanceUrl.value}` : ""}`;
const snippetId = ref("");
const snippetToken = ref("");
const snippetRememberToken = ref(localStorage.getItem(snippetPreferenceKey()) === "true");
const snippetHasSavedToken = ref(false);
const snippetPassphrase = ref("");
const snippetRememberPassphrase = ref(localStorage.getItem(snippetPassphrasePreferenceKey()) === "true");
const snippetHasSavedPassphrase = ref(false);
const snippetRemoteContentHash = ref<string>();
const initialSnippetAutoUploadConfig = readSnippetAutoUploadConfig();
const snippetAutoUploadEnabled = ref(initialSnippetAutoUploadConfig.enabled);
const snippetAutoUploadIntervalMinutes = ref(initialSnippetAutoUploadConfig.intervalMinutes);
const snippetAutoUploadIntervalHint = computed(() => {
  const formatted = formatWebDavAutoUploadInterval(snippetAutoUploadIntervalMinutes.value, locale.value, {
    minute: t("settings.syncAutoUploadUnitMinute"),
    hour: t("settings.syncAutoUploadUnitHour"),
    day: t("settings.syncAutoUploadUnitDay"),
  });
  return t("settings.syncAutoUploadScheduleHint", { interval: formatted.interval });
});
const snippetSecretsPassphrase = ref("");
const initialSnippetSecretPreferences = readSnippetSyncSecretPreferences(snippetProvider.value, activeSnippetInstanceUrl.value);
const snippetIncludeSecrets = ref(initialSnippetSecretPreferences.includeSecrets);
const snippetRestoreSecrets = ref(initialSnippetSecretPreferences.restoreSecrets);
const snippetBusy = ref<"" | "test" | "upload" | "download" | "migrate" | "cleanup">("");
const snippetMessage = ref("");
const snippetError = ref(false);
function currentSnippetLastSuccessfulUpload(): string | undefined {
  const instanceUrl = snippetProvider.value === "gitlab" ? activeSnippetInstanceUrl.value : undefined;
  return readSnippetLastSuccessfulUpload(snippetProvider.value, instanceUrl, snippetId.value);
}
const snippetLastUploadAt = ref(currentSnippetLastSuccessfulUpload());
const snippetLastUploadDisplay = computed(() => {
  if (!snippetLastUploadAt.value) return "";
  const date = new Date(snippetLastUploadAt.value);
  if (Number.isNaN(date.getTime())) return "";
  const time = new Intl.DateTimeFormat(locale.value, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return t("settings.syncSnippetLastSuccessfulUpload", { time });
});
const legacySnippetId = ref("");
watch(snippetId, (id) => {
  if (id.trim() !== legacySnippetId.value) legacySnippetId.value = "";
});
const pendingLegacyCleanupId = ref("");
const snippetSyncSettingsLoading = ref(true);

watch(syncMethodTab, (value) => writeSyncMethod(value), { immediate: true });

function refreshSnippetLastUploadTime() {
  snippetLastUploadAt.value = currentSnippetLastSuccessfulUpload();
}

watch([snippetProvider, activeSnippetInstanceUrl, snippetId], refreshSnippetLastUploadTime);
onMounted(() => window.addEventListener(SNIPPET_LAST_UPLOAD_CHANGED_EVENT, refreshSnippetLastUploadTime));
onUnmounted(() => window.removeEventListener(SNIPPET_LAST_UPLOAD_CHANGED_EVENT, refreshSnippetLastUploadTime));

const webdavReady = computed(() => !!webdavEndpoint.value.trim() && !webdavBusy.value);
const webdavHasConfig = computed(
  () =>
    !!webdavEndpoint.value.trim() ||
    !!webdavUsername.value.trim() ||
    !!webdavPassword.value ||
    !!webdavUserAgent.value.trim() ||
    (!!webdavRemotePath.value.trim() && webdavRemotePath.value.trim() !== DEFAULT_WEB_DAV_REMOTE_PATH) ||
    webdavRememberPassword.value ||
    webdavHasSavedPassword.value ||
    webdavPasswordTargets.size > 0 ||
    webdavAutoUploadEnabled.value ||
    webdavAutoUploadIntervalMinutes.value !== DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES ||
    !!webdavLastSuccessfulSyncAt.value,
);
const localBackupCanIncludeSecrets = computed(() => !!localBackupSecretsPassphrase.value.trim());
const snippetReady = computed(() => !snippetSyncSettingsLoading.value && !snippetBusy.value && (snippetProvider.value !== "gitlab" || (!snippetInstanceError.value && snippetInstanceUrl.value === activeSnippetInstanceUrl.value)) && (!!snippetToken.value.trim() || snippetHasSavedToken.value));
const snippetUploadReady = computed(() => snippetReady.value && (!!snippetPassphrase.value.trim() || snippetHasSavedPassphrase.value));
const snippetAutoUploadRequirements = computed(() => {
  if (snippetSyncSettingsLoading.value) return [];

  const requirements: string[] = [];
  if (snippetProvider.value === "gitlab" && (snippetInstanceError.value || snippetInstanceUrl.value !== activeSnippetInstanceUrl.value)) {
    requirements.push(t("settings.syncSnippetAutoUploadInvalidGitLabInstance"));
  }
  if (!snippetHasSavedToken.value) requirements.push(t("settings.syncSnippetAutoUploadMissingToken"));
  if (!snippetHasSavedPassphrase.value) requirements.push(t("settings.syncSnippetAutoUploadMissingPassphrase"));

  const id = snippetId.value.trim();
  if (!id) requirements.push(t("settings.syncSnippetAutoUploadMissingSnippet"));
  else if (!snippetRemoteContentHash.value) requirements.push(t("settings.syncSnippetAutoUploadMissingBaseline"));
  return requirements;
});
const snippetAutoUploadProtected = ref(false);
function refreshSnippetProtection() {
  const id = snippetId.value.trim();
  snippetRemoteContentHash.value = id ? readSnippetRemoteContentHash(snippetProvider.value, activeSnippetInstanceUrl.value, id) : undefined;
  snippetAutoUploadProtected.value = !!id && isSnippetAutoUploadProtected(snippetProvider.value, activeSnippetInstanceUrl.value, id);
}
watch([snippetProvider, activeSnippetInstanceUrl, snippetId], refreshSnippetProtection);
// The instance switch may still belong to another snippet. Show the effective
// state for this ID without writing to the switch on a failed ID recheck.
const snippetAutoUploadChecked = computed({
  get: () => snippetAutoUploadEnabled.value && !snippetAutoUploadProtected.value,
  set: (value: boolean) => {
    snippetAutoUploadEnabled.value = value;
  },
});
const snippetAutoUploadReady = computed(() => !snippetSyncSettingsLoading.value && !snippetAutoUploadProtected.value && snippetAutoUploadRequirements.value.length === 0);
const snippetAutoUploadSetupHint = computed(() => {
  if (snippetSyncSettingsLoading.value) return t("settings.syncSnippetAutoUploadChecking");
  if (snippetAutoUploadProtected.value) return t("settings.syncSnippetAutoUploadProtected");
  return t("settings.syncSnippetAutoUploadNeedsSetup", {
    requirements: snippetAutoUploadRequirements.value.join(t("settings.syncSnippetAutoUploadRequirementSeparator")),
  });
});
// Legacy plaintext snippets have no outer encryption password. Let the
// backend require one only after it detects an encrypted envelope so those
// snapshots remain recoverable for migration.
const snippetDownloadReady = computed(() => snippetReady.value);

function currentSnippetConfig(replaceLegacySnippet = false): SnippetSyncConfig {
  return {
    provider: snippetProvider.value,
    instanceUrl: snippetProvider.value === "gitlab" ? activeSnippetInstanceUrl.value : undefined,
    token: snippetToken.value.trim() || undefined,
    snippetId: snippetId.value.trim() || undefined,
    replaceLegacySnippet: replaceLegacySnippet || undefined,
  };
}

function currentSnippetAccountConfig(): SnippetSyncConfig {
  return { ...currentSnippetConfig(), token: undefined };
}

async function refreshSnippetTokenStatus() {
  const account = `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`;
  try {
    const status = await snippetTokenStatus(currentSnippetAccountConfig());
    if (account !== `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) return;
    snippetHasSavedToken.value = status.hasSavedToken;
    if (status.hasSavedToken) snippetRememberToken.value = true;
  } catch {
    if (account === `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) snippetHasSavedToken.value = false;
  }
}

async function refreshSnippetPassphraseStatus() {
  const account = `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`;
  try {
    const status = await snippetPassphraseStatus(currentSnippetAccountConfig());
    if (account !== `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) return;
    snippetHasSavedPassphrase.value = status.hasSavedPassphrase;
    if (status.hasSavedPassphrase) snippetRememberPassphrase.value = true;
  } catch {
    if (account === `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) snippetHasSavedPassphrase.value = false;
  }
}

async function refreshSnippetSyncSettings(provider = snippetProvider.value, instanceUrl = activeSnippetInstanceUrl.value) {
  const isCurrent = () => provider === snippetProvider.value && instanceUrl === activeSnippetInstanceUrl.value;
  try {
    const settings = await snippetSyncSettings(provider, provider === "gitlab" ? instanceUrl : undefined);
    if (!isCurrent()) return;
    pendingLegacyCleanupId.value = settings.legacyCleanupRequiredId || "";
    if (settings.snippetId) {
      snippetId.value = settings.snippetId;
      return;
    }
    const legacyId = provider === "gitlab" ? undefined : localStorage.getItem(`dbx-snippet-id-${provider}`)?.trim();
    if (legacyId) {
      const initialized = await initializeSnippetSyncId(provider, legacyId);
      localStorage.removeItem(`dbx-snippet-id-${provider}`);
      if (!initialized) {
        const current = await snippetSyncSettings(provider);
        if (isCurrent()) {
          snippetId.value = current.snippetId || "";
          pendingLegacyCleanupId.value = current.legacyCleanupRequiredId || "";
        }
        return;
      }
    }
    if (!isCurrent()) return;
    snippetId.value = legacyId || "";
  } catch {
    if (isCurrent()) {
      snippetId.value = "";
      pendingLegacyCleanupId.value = "";
    }
  } finally {
    if (isCurrent()) snippetSyncSettingsLoading.value = false;
  }
}

async function persistSnippetSyncId() {
  const id = snippetId.value.trim();
  const provider = snippetProvider.value;
  const instanceUrl = provider === "gitlab" ? activeSnippetInstanceUrl.value : undefined;
  await saveSnippetSyncId(provider, id || undefined, instanceUrl);
  if (provider !== snippetProvider.value || (provider === "gitlab" && instanceUrl !== activeSnippetInstanceUrl.value) || id !== snippetId.value.trim()) return;
  if (!id || !readSnippetRemoteContentHash(provider, instanceUrl, id) || isSnippetAutoUploadProtected(provider, instanceUrl, id)) snippetAutoUploadEnabled.value = false;
}

function commitSnippetInstance() {
  try {
    const url = new URL(snippetInstanceUrl.value.trim());
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    snippetInstanceUrl.value = url.href.replace(/\/$/, "");
    snippetInstanceError.value = "";
  } catch {
    snippetInstanceError.value = t("settings.syncGitLabInstanceInvalid");
    return;
  }
  if (snippetInstanceUrl.value === activeSnippetInstanceUrl.value) return;
  activeSnippetInstanceUrl.value = snippetInstanceUrl.value;
  localStorage.setItem("dbx-gitlab-instance-url", activeSnippetInstanceUrl.value);
  syncSnippetPreferences();
  window.dispatchEvent(new Event(SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT));
  snippetRememberToken.value = localStorage.getItem(snippetPreferenceKey()) === "true";
  snippetRememberPassphrase.value = localStorage.getItem(snippetPassphrasePreferenceKey()) === "true";
  snippetToken.value = "";
  snippetPassphrase.value = "";
  snippetHasSavedToken.value = false;
  snippetHasSavedPassphrase.value = false;
  snippetId.value = "";
  legacySnippetId.value = "";
  pendingLegacyCleanupId.value = "";
  snippetSyncSettingsLoading.value = true;
  void refreshSnippetTokenStatus();
  void refreshSnippetPassphraseStatus();
  void refreshSnippetSyncSettings();
}

async function applySnippetTokenPreference() {
  const token = snippetToken.value.trim();
  if (snippetRememberToken.value && token) {
    await saveSnippetSavedToken(currentSnippetAccountConfig(), token);
    snippetHasSavedToken.value = true;
    return;
  }
  if (!snippetRememberToken.value && snippetHasSavedToken.value) {
    await forgetSnippetSavedToken(currentSnippetAccountConfig());
    snippetHasSavedToken.value = false;
  }
}

async function clearSnippetSavedToken() {
  const accountKey = `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`;
  const accountConfig = currentSnippetAccountConfig();
  snippetHasSavedToken.value = false;
  snippetRememberToken.value = false;
  snippetAutoUploadEnabled.value = false;
  try {
    await withSnippetSyncLock(() => forgetSnippetSavedToken(accountConfig));
    snippetToken.value = "";
  } catch (error: any) {
    if (accountKey === `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) {
      snippetHasSavedToken.value = true;
      snippetRememberToken.value = true;
      snippetMessage.value = error?.message || String(error);
      snippetError.value = true;
    }
  }
}

async function applySnippetPassphrasePreference() {
  const passphrase = snippetPassphrase.value.trim();
  localStorage.setItem(snippetPassphrasePreferenceKey(), String(snippetRememberPassphrase.value));
  if (snippetRememberPassphrase.value && passphrase) {
    await saveSnippetSavedPassphrase(currentSnippetAccountConfig(), passphrase);
    snippetHasSavedPassphrase.value = true;
    snippetPassphrase.value = "";
    return;
  }
  if (!snippetRememberPassphrase.value && snippetHasSavedPassphrase.value) {
    await forgetSnippetSavedPassphrase(currentSnippetAccountConfig());
    snippetHasSavedPassphrase.value = false;
    snippetAutoUploadEnabled.value = false;
  }
}

async function clearSnippetSavedPassphrase() {
  const accountKey = `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`;
  const accountConfig = currentSnippetAccountConfig();
  snippetHasSavedPassphrase.value = false;
  snippetRememberPassphrase.value = false;
  snippetAutoUploadEnabled.value = false;
  try {
    await withSnippetSyncLock(() => forgetSnippetSavedPassphrase(accountConfig));
    snippetPassphrase.value = "";
  } catch (error: any) {
    if (accountKey === `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) {
      snippetHasSavedPassphrase.value = true;
      snippetRememberPassphrase.value = true;
    }
    snippetMessage.value = error?.message || String(error);
    snippetError.value = true;
  }
}

function syncSnippetAutoUploadState() {
  refreshSnippetProtection();
  const config = readSnippetAutoUploadConfig();
  const target = currentSnippetAccountConfig();
  if (config.provider !== target.provider || config.instanceUrl !== target.instanceUrl) return;
  snippetAutoUploadEnabled.value = config.enabled;
  snippetAutoUploadIntervalMinutes.value = config.intervalMinutes;
}

function onSnippetAutoUploadStorage(event: StorageEvent) {
  if (event.key !== null && !event.key.startsWith("dbx-snippet-auto-upload-")) return;
  // Other windows update storage without emitting this window's config event.
  syncSnippetAutoUploadState();
}

function syncSnippetPreferences() {
  syncSnippetAutoUploadState();
  const secretPreferences = readSnippetSyncSecretPreferences(snippetProvider.value, activeSnippetInstanceUrl.value);
  snippetIncludeSecrets.value = secretPreferences.includeSecrets;
  snippetRestoreSecrets.value = secretPreferences.restoreSecrets;
}

function isCurrentSnippetTarget(target: SnippetSyncConfig) {
  const current = currentSnippetAccountConfig();
  return current.provider === target.provider && current.instanceUrl === target.instanceUrl && current.snippetId === target.snippetId;
}

function requireActiveSnippetAccount(target: SnippetSyncConfig) {
  const active = readSnippetAutoUploadConfig();
  if (active.provider !== target.provider || active.instanceUrl !== target.instanceUrl) {
    throw new Error(t("settings.syncSnippetTargetChanged"));
  }
}

async function runSnippetAction(kind: "test" | "upload" | "download" | "migrate" | "cleanup", action: () => Promise<string>, persistCurrentTarget = true) {
  const target = currentSnippetAccountConfig();
  const isCurrentTarget = () => isCurrentSnippetTarget(target);
  snippetBusy.value = kind;
  snippetMessage.value = "";
  snippetError.value = false;
  try {
    await withSnippetSyncLock(async () => {
      if (!isCurrentTarget()) return;
      if (kind === "migrate" || kind === "cleanup") requireActiveSnippetAccount(target);
      localStorage.setItem(snippetPreferenceKey(), String(snippetRememberToken.value));
      if (persistCurrentTarget) {
        localStorage.setItem("dbx-snippet-provider", snippetProvider.value);
        await persistSnippetSyncId();
      }
      if (!isCurrentTarget()) return;
      await applySnippetTokenPreference();
      if (!isCurrentTarget()) return;
      await applySnippetPassphrasePreference();
      if (!isCurrentTarget()) return;
      snippetMessage.value = await action();
    });
  } catch (e: any) {
    const message = e?.message || String(e);
    if (kind === "upload" && message.includes("legacy unencrypted DBX snapshot")) {
      // A late legacy error must never offer migration for another snippet.
      if (!isCurrentTarget()) return;
      legacySnippetId.value = target.snippetId || "";
    }
    snippetMessage.value = message;
    snippetError.value = true;
  } finally {
    snippetBusy.value = "";
  }
}

async function testSnippetSync() {
  await runSnippetAction("test", async () => {
    await snippetSyncTest(currentSnippetConfig());
    return t("settings.syncSnippetTestSuccess");
  });
}

async function uploadSnippetSnapshot() {
  if (legacySnippetId.value) {
    snippetMessage.value = t("settings.syncSnippetMigrateLegacyRequired");
    snippetError.value = true;
    return;
  }
  await runSnippetAction("upload", async () => {
    syncSelectionCatalog.value = await cloudSyncLocalCatalog(settingsStore.editorSettings);
    syncSelectionMode.value = "upload";
    syncSelectionOpen.value = true;
    return "";
  });
}

// The dialog has already saved the source ID. If another window changed or
// cleared it, refresh the displayed target instead of submitting an old action.
async function verifyLegacySnippetTarget(config: SnippetSyncConfig, cleanupId?: string) {
  const saved = await snippetSyncSettings(config.provider, config.instanceUrl);
  if (!isCurrentSnippetTarget(config)) return false;
  requireActiveSnippetAccount(config);
  const savedId = saved.snippetId?.trim() || "";
  if (savedId === (config.snippetId ?? "") && (cleanupId ? saved.legacyCleanupRequiredId === cleanupId : !!savedId)) return true;
  snippetId.value = savedId;
  legacySnippetId.value = "";
  pendingLegacyCleanupId.value = saved.legacyCleanupRequiredId || "";
  throw new Error(t("settings.syncSnippetTargetChanged"));
}

async function migrateLegacySnippet() {
  const id = legacySnippetId.value;
  if (!id || id !== snippetId.value.trim() || !window.confirm(t("settings.syncSnippetMigrateLegacyConfirm", { id }))) return;
  await runSnippetAction(
    "migrate",
    async () => {
      const config = currentSnippetConfig(true);
      if (!(await verifyLegacySnippetTarget(config)) || legacySnippetId.value !== id) return "";
      const recordUpload = prepareManualSnippetSync(config, currentSnippetAccountConfig);
      const includeSecrets = snippetIncludeSecrets.value;
      const summary = await snippetSyncUpload(config, settingsStore.editorSettings, snippetPassphrase.value, includeSecrets, snippetSecretsPassphrase.value || undefined);
      if (!(await recordUpload(summary, includeSecrets))) {
        // The server may have already created a replacement and removed the
        // original. Preserve the receipt without changing the current selection.
        if (!isCurrentSnippetTarget(config)) return "";
        const created = summary.provider === config.provider && summary.snippetId && summary.snippetId !== config.snippetId;
        const receipt = created ? t("settings.syncSnippetMigrateLegacyCreated", { id: summary.snippetId }) : "";
        const cleanup = created && summary.legacyCleanupRequiredId === id ? t("settings.syncSnippetMigrateLegacyCleanupRequired", { id }) : "";
        throw new Error([receipt, cleanup, t("settings.syncSnippetTargetChanged")].filter(Boolean).join(" "));
      }
      snippetId.value = summary.snippetId;
      writeSnippetLastSuccessfulUpload(config.provider, config.instanceUrl, summary.snippetId);
      legacySnippetId.value = "";
      pendingLegacyCleanupId.value = summary.legacyCleanupRequiredId || "";
      if (!summary.legacyCleanupRequiredId) {
        return t("settings.syncSnippetMigrateLegacySuccess", { id: summary.snippetId });
      }
      throw new Error(`${t("settings.syncSnippetMigrateLegacyCreated", { id: summary.snippetId })} ${t("settings.syncSnippetMigrateLegacyCleanupRequired", { id: summary.legacyCleanupRequiredId })}`);
    },
    false,
  );
}

async function retryLegacySnippetCleanup() {
  const id = pendingLegacyCleanupId.value;
  if (!id) return;
  await runSnippetAction(
    "cleanup",
    async () => {
      const config = currentSnippetConfig();
      if (!(await verifyLegacySnippetTarget(config, id)) || pendingLegacyCleanupId.value !== id) return "";
      const settings = await retrySnippetLegacyCleanup(config, id);
      if (!isCurrentSnippetTarget(config)) return "";
      requireActiveSnippetAccount(config);
      if ((settings.snippetId?.trim() || undefined) !== config.snippetId || (settings.legacyCleanupRequiredId && settings.legacyCleanupRequiredId !== id)) {
        throw new Error(t("settings.syncSnippetTargetChanged"));
      }
      pendingLegacyCleanupId.value = settings.legacyCleanupRequiredId || "";
      if (settings.legacyCleanupRequiredId) {
        throw new Error(t("settings.syncSnippetMigrateLegacyCleanupRequired", { id: settings.legacyCleanupRequiredId }));
      }
      return t("settings.syncSnippetLegacyCleanupSuccess", { id });
    },
    false,
  );
}

async function downloadSnippetSnapshot() {
  if (!snippetId.value.trim()) return;
  await runSnippetAction("download", async () => {
    syncSelectionCatalog.value = await snippetSyncInspect(currentSnippetConfig(), snippetPassphrase.value || undefined, snippetSecretsPassphrase.value || undefined);
    syncSelectionMode.value = "restore";
    syncSelectionOpen.value = true;
    return "";
  });
}

function currentWebDavConfig(): WebDavConfig {
  return {
    endpoint: webdavEndpoint.value.trim(),
    username: webdavUsername.value.trim() || undefined,
    password: webdavPassword.value || undefined,
    remotePath: webdavRemotePath.value.trim() || DEFAULT_WEB_DAV_REMOTE_PATH,
    userAgent: webdavUserAgent.value.trim() || undefined,
  };
}

function refreshWebDavLastSuccessfulSync() {
  webdavLastSuccessfulSyncAt.value = readWebDavLastSuccessfulSync(currentWebDavConfig());
}

function onWebDavSyncStatusStorage(event: StorageEvent) {
  if (event.key === null || event.key === WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY) refreshWebDavLastSuccessfulSync();
}

function currentWebDavAccountConfig(): WebDavConfig {
  const config = currentWebDavConfig();
  return { ...config, password: undefined };
}

function rememberWebDavFields() {
  writeWebDavAutoUploadFields(currentWebDavConfig(), {
    enabled: webdavAutoUploadEnabled.value,
    intervalMinutes: webdavAutoUploadIntervalMinutes.value,
  });
  window.dispatchEvent(new Event("dbx:webdav-auto-upload-config-changed"));
}

function setWebDavResult(message: string, error = false) {
  webdavMessage.value = message;
  webdavError.value = error;
}

async function runWebDavAction(kind: "test" | "upload" | "download", action: () => Promise<string>) {
  webdavBusy.value = kind;
  webdavMessage.value = "";
  webdavError.value = false;
  try {
    rememberWebDavFields();
    await applyWebDavPasswordPreference();
    await applyWebDavSyncSecretsPreference();
    setWebDavResult(await action());
  } catch (e: any) {
    setWebDavResult(e?.message || String(e), true);
  } finally {
    webdavBusy.value = "";
  }
}

async function refreshWebDavPasswordStatus() {
  if (!webdavEndpoint.value.trim()) {
    webdavHasSavedPassword.value = false;
    webdavRememberPassword.value = false;
    return;
  }
  try {
    const accountConfig = currentWebDavAccountConfig();
    const status = await webdavPasswordStatus(accountConfig);
    webdavHasSavedPassword.value = status.hasSavedPassword;
    if (status.hasSavedPassword) {
      webdavRememberPassword.value = true;
      setWebDavPasswordTarget(accountConfig);
    } else {
      deleteWebDavPasswordTarget(accountConfig);
    }
  } catch {
    webdavHasSavedPassword.value = false;
  }
}

async function applyWebDavPasswordPreference() {
  const password = webdavPassword.value;
  if (webdavRememberPassword.value && password) {
    const accountConfig = currentWebDavAccountConfig();
    await saveWebdavSavedPassword(accountConfig, password);
    webdavHasSavedPassword.value = true;
    setWebDavPasswordTarget(accountConfig);
    return;
  }
  if (!webdavRememberPassword.value && webdavHasSavedPassword.value) {
    const accountConfig = currentWebDavAccountConfig();
    await forgetWebdavSavedPassword(accountConfig);
    webdavHasSavedPassword.value = false;
    deleteWebDavPasswordTarget(accountConfig);
  }
}

async function refreshWebDavSyncSecretsStatus() {
  try {
    const status = await webdavSyncSecretsStatus();
    webdavSyncSecrets.value = status.enabled;
    webdavHasSavedSecretsPassphrase.value = status.hasSavedPassphrase;
  } catch {
    webdavSyncSecrets.value = false;
    webdavHasSavedSecretsPassphrase.value = false;
  }
}

async function applyWebDavSyncSecretsPreference() {
  const passphrase = webdavSecretsPassphrase.value.trim();
  if (!webdavSyncSecrets.value) {
    await saveWebdavSyncSecretsPreference(false);
    return;
  }
  await saveWebdavSyncSecretsPreference(true, passphrase || undefined);
  if (passphrase) {
    webdavHasSavedSecretsPassphrase.value = true;
    webdavSecretsPassphrase.value = "";
  }
}

async function clearWebDavSyncSecretsPassphrase() {
  try {
    await forgetWebdavSyncSecretsPassphrase();
    webdavHasSavedSecretsPassphrase.value = false;
    webdavSecretsPassphrase.value = "";
  } catch (e: any) {
    setWebDavResult(e?.message || String(e), true);
  }
}

async function clearWebDavSavedPassword() {
  const accountConfig = currentWebDavAccountConfig();
  try {
    await forgetWebdavSavedPassword(accountConfig);
    webdavRememberPassword.value = false;
    webdavHasSavedPassword.value = false;
    webdavPassword.value = "";
    deleteWebDavPasswordTarget(accountConfig);
  } catch (e: any) {
    setWebDavResult(e?.message || String(e), true);
  }
}

async function clearWebDavSettings() {
  if (webdavBusy.value) return;
  webdavBusy.value = "clear";
  webdavMessage.value = "";
  webdavError.value = false;
  let passwordError: string | null = null;
  try {
    const hadSavedPassword = webdavHasSavedPassword.value || webdavPasswordTargets.size > 0;
    const candidates = [...webdavPasswordTargets.values(), readWebDavAutoUploadConfig().webDavConfig, webdavEndpoint.value.trim() ? currentWebDavAccountConfig() : null].filter((cfg): cfg is WebDavConfig => !!cfg?.endpoint.trim());
    const seen = new Set<string>();
    for (const cfg of candidates) {
      const key = webDavSyncTarget(cfg);
      if (seen.has(key)) continue;
      seen.add(key);
      const accountConfig = { ...cfg, password: undefined };
      try {
        await forgetWebdavSavedPassword(accountConfig);
        deleteWebDavPasswordTarget(accountConfig);
      } catch (e: any) {
        if (hadSavedPassword) {
          setWebDavPasswordTarget(accountConfig);
          passwordError = e?.message || String(e);
        }
      }
    }
    if (passwordError) {
      setWebDavResult(passwordError, true);
      return;
    }
    webdavEndpoint.value = "";
    webdavUsername.value = "";
    webdavPassword.value = "";
    webdavRememberPassword.value = false;
    webdavHasSavedPassword.value = false;
    webdavRemotePath.value = DEFAULT_WEB_DAV_REMOTE_PATH;
    webdavUserAgent.value = "";
    webdavAutoUploadEnabled.value = false;
    webdavAutoUploadIntervalMinutes.value = DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES;
    webdavLastSuccessfulSyncAt.value = null;
    await nextTick();
    clearWebDavConfig();
    setWebDavResult(t("settings.syncWebDavCleared"));
  } finally {
    webdavBusy.value = "";
  }
}

async function testWebDav() {
  await runWebDavAction("test", async () => {
    await webdavSyncTest(currentWebDavConfig());
    return t("settings.syncTestSuccess");
  });
}

async function uploadWebDavSnapshot() {
  await runWebDavAction("upload", async () => {
    syncSelectionCatalog.value = await cloudSyncLocalCatalog(settingsStore.editorSettings);
    syncSelectionMode.value = "upload";
    syncSelectionOpen.value = true;
    return "";
  });
}

async function downloadWebDavSnapshot() {
  await runWebDavAction("download", async () => {
    syncSelectionCatalog.value = await webdavSyncInspect(currentWebDavConfig(), webdavSecretsPassphrase.value || undefined);
    syncSelectionMode.value = "restore";
    syncSelectionOpen.value = true;
    return "";
  });
}

function currentS3Config(): S3Config {
  return {
    endpoint: s3Endpoint.value.trim() || undefined,
    region: s3Region.value.trim() || undefined,
    bucket: s3Bucket.value.trim(),
    accessKeyId: s3AccessKeyId.value.trim(),
    secretAccessKey: s3SecretAccessKey.value || undefined,
    objectKey: s3ObjectKey.value.trim() || DEFAULT_S3_OBJECT_KEY,
    forcePathStyle: s3ForcePathStyle.value,
  };
}

function currentS3AccountConfig(): S3Config {
  return { ...currentS3Config(), secretAccessKey: undefined };
}

function refreshS3LastSuccessfulSync() {
  s3LastSuccessfulSyncAt.value = readS3LastSuccessfulSync(currentS3Config());
}

function onS3SyncStatusStorage(event: StorageEvent) {
  if (event.key === null || event.key === S3_LAST_SUCCESSFUL_SYNC_STORAGE_KEY) refreshS3LastSuccessfulSync();
}

function rememberS3Fields() {
  writeS3AutoUploadFields(currentS3Config(), {
    enabled: s3AutoUploadEnabled.value,
    intervalMinutes: s3AutoUploadIntervalMinutes.value,
  });
  window.dispatchEvent(new Event(S3_AUTO_UPLOAD_CONFIG_CHANGED_EVENT));
}

function setS3Result(message: string, error = false) {
  s3Message.value = message;
  s3Error.value = error;
}

async function runS3Action(kind: "test" | "upload" | "download", action: () => Promise<string>) {
  s3Busy.value = kind;
  s3Message.value = "";
  s3Error.value = false;
  try {
    rememberS3Fields();
    await applyS3SecretPreference();
    await applyWebDavSyncSecretsPreference();
    setS3Result(await action());
  } catch (e: any) {
    setS3Result(e?.message || String(e), true);
  } finally {
    s3Busy.value = "";
  }
}

async function refreshS3SecretStatus() {
  if (!s3AccessKeyId.value.trim()) {
    s3HasSavedSecret.value = false;
    return;
  }
  try {
    const status = await s3SecretStatus(currentS3AccountConfig());
    s3HasSavedSecret.value = status.hasSavedSecret;
    if (status.hasSavedSecret) s3RememberSecret.value = true;
  } catch {
    s3HasSavedSecret.value = false;
  }
}

async function applyS3SecretPreference() {
  const secret = s3SecretAccessKey.value;
  if (s3RememberSecret.value && secret) {
    await saveS3SavedSecret(currentS3AccountConfig(), secret);
    s3HasSavedSecret.value = true;
    return;
  }
  if (!s3RememberSecret.value && s3HasSavedSecret.value) {
    await forgetS3SavedSecret(currentS3AccountConfig());
    s3HasSavedSecret.value = false;
  }
}

async function clearS3SavedSecret() {
  try {
    s3RememberSecret.value = false;
    await forgetS3SavedSecret(currentS3AccountConfig());
    s3HasSavedSecret.value = false;
    s3SecretAccessKey.value = "";
  } catch (e: any) {
    setS3Result(e?.message || String(e), true);
  }
}

async function testS3() {
  await runS3Action("test", async () => {
    await s3SyncTest(currentS3Config());
    return t("settings.syncS3TestSuccess");
  });
}

async function uploadS3Snapshot() {
  await runS3Action("upload", async () => {
    syncSelectionCatalog.value = await cloudSyncLocalCatalog(settingsStore.editorSettings);
    syncSelectionMode.value = "upload";
    syncSelectionOpen.value = true;
    return "";
  });
}

async function downloadS3Snapshot() {
  await runS3Action("download", async () => {
    syncSelectionCatalog.value = await s3SyncInspect(currentS3Config(), webdavSecretsPassphrase.value || undefined);
    syncSelectionMode.value = "restore";
    syncSelectionOpen.value = true;
    return "";
  });
}

async function runLocalBackupAction(kind: "export" | "import", action: () => Promise<string>) {
  localBackupBusy.value = kind;
  localBackupMessage.value = "";
  localBackupError.value = false;
  try {
    localBackupMessage.value = await action();
  } catch (error: any) {
    localBackupMessage.value = error?.message || String(error);
    localBackupError.value = true;
  } finally {
    localBackupBusy.value = "";
  }
}

function localBackupFileName() {
  const now = new Date();
  const twoDigits = (value: number) => String(value).padStart(2, "0");
  const timestamp = `${now.getFullYear()}-${twoDigits(now.getMonth() + 1)}-${twoDigits(now.getDate())}_${twoDigits(now.getHours())}-${twoDigits(now.getMinutes())}-${twoDigits(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, "0")}`;
  return `dbx-backup_${timestamp}.dbxbackup`;
}

async function localBackupPathInDirectory(directory: string) {
  const { join } = await import("@tauri-apps/api/path");
  return join(directory, localBackupFileName());
}

async function chooseLocalBackupExport() {
  await runLocalBackupAction("export", async () => {
    localBackupPath.value = localBackupDirectory.value ? await localBackupPathInDirectory(localBackupDirectory.value) : "";
    syncSelectionCatalog.value = await cloudSyncLocalCatalog(settingsStore.editorSettings);
    syncSelectionMode.value = "upload";
    syncSelectionOpen.value = true;
    return "";
  });
}

async function chooseLocalBackupPath() {
  await runLocalBackupAction("export", async () => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      title: t("settings.localBackupExportTitle"),
      defaultPath: localBackupPath.value || localBackupFileName(),
      filters: [{ name: t("settings.localBackupFileType"), extensions: ["dbxbackup", "zip"] }],
    });
    if (path) {
      const { dirname } = await import("@tauri-apps/api/path");
      localBackupPath.value = path;
      localBackupDirectory.value = await dirname(path);
      localStorage.setItem(localBackupDirectoryStorageKey, localBackupDirectory.value);
    }
    return "";
  });
}

async function chooseLocalBackupImport() {
  await runLocalBackupAction("import", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      title: t("settings.localBackupImportTitle"),
      multiple: false,
      filters: [{ name: t("settings.localBackupFileType"), extensions: ["dbxbackup", "zip"] }],
    });
    if (typeof selected !== "string" || !selected) return "";
    localBackupPath.value = selected;
    const catalog = await localBackupInspect(selected, localBackupSecretsPassphrase.value || undefined);
    if (!localBackupCanIncludeSecrets.value && catalog.hasEncryptedSecrets) {
      catalog.selection = {
        ...(catalog.selection ?? {}),
        connectionSecrets: [],
        tunnelSecrets: [],
        aiConfigs: [],
        pluginUiStorage: [],
        includeSecrets: false,
        syncCredentials: false,
      };
    }
    syncSelectionCatalog.value = catalog;
    syncSelectionMode.value = "restore";
    syncSelectionOpen.value = true;
    return "";
  });
}

async function applySyncedDesktopSettings(settings: DesktopSettings) {
  await settingsStore.updateDesktopSettings(settings);
  if (settings.app_theme_mode) setThemeMode(settings.app_theme_mode, { persist: false });
}

async function confirmSyncSelection(selection: SyncSelection) {
  if (syncMethodTab.value === "local") {
    await nextTick();
    await runLocalBackupAction(syncSelectionMode.value === "upload" ? "export" : "import", async () => {
      if (selection.includeSecrets && !localBackupCanIncludeSecrets.value) {
        throw new Error(t("settings.localBackupPassphraseRequired"));
      }
      if (syncSelectionMode.value === "upload") {
        if (!localBackupPath.value) throw new Error(t("settings.localBackupPathRequired"));
        const summary = await localBackupExport(localBackupPath.value, settingsStore.editorSettings, selection.includeSecrets ? localBackupSecretsPassphrase.value : undefined, selection);
        return t("settings.localBackupExportSuccess", { bytes: summary.bytes, path: localBackupPath.value });
      }

      const result = await localBackupImport(localBackupPath.value, selection.includeSecrets ? localBackupSecretsPassphrase.value : undefined, selection.includeSecrets, selection);
      if (result.editorSettings && typeof result.editorSettings === "object") settingsStore.updateEditorSettings(result.editorSettings as any);
      await applySyncedDesktopSettings(result.desktopSettings);
      await connectionStore.initFromDisk();
      await savedSqlStore.reloadFromStorage();
      await tunnelProfileStore.refresh();
      await settingsStore.reloadAiConfigs();
      let message = t("settings.localBackupImportSuccess", { path: localBackupPath.value });
      if (result.applySummary.encryptedSecretsPresent && !result.applySummary.secretsApplied) message += ` ${t("settings.syncSecretsSkipped")}`;
      if (result.applySummary.secretsApplied) message += ` ${t("settings.syncSecretsApplied")}`;
      return message;
    });
    return;
  }

  if (syncMethodTab.value === "snippet") {
    // Opening the selection dialog already persisted this target. Repeating
    // that write on confirmation would overwrite a newer choice in another window.
    if (syncSelectionMode.value === "upload") {
      snippetIncludeSecrets.value = selection.includeSecrets;
      await runSnippetAction(
        "upload",
        async () => {
          const config = currentSnippetConfig();
          const recordUpload = prepareManualSnippetSync(config, currentSnippetAccountConfig);
          const includeSecrets = selection.includeSecrets;
          const summary = await snippetSyncUpload(config, settingsStore.editorSettings, snippetPassphrase.value, includeSecrets, includeSecrets ? snippetSecretsPassphrase.value : undefined, selection);
          const message = t("settings.syncSnippetUploadSuccess", { bytes: summary.bytes, id: summary.snippetId });
          // The upload completed even if we could not verify the saved target.
          // Keep the receipt (including a newly created ID) in the original dialog.
          if (!(await recordUpload(summary, includeSecrets))) {
            const sameUpload = summary.provider === config.provider && summary.snippetId && (!config.snippetId || config.snippetId === summary.snippetId);
            return sameUpload && isCurrentSnippetTarget(config) ? message : "";
          }
          snippetId.value = summary.snippetId;
          writeSnippetAutoUploadSelection(config.provider, config.instanceUrl, selection);
          writeSnippetLastSuccessfulUpload(config.provider, config.instanceUrl, summary.snippetId);
          return message;
        },
        false,
      );
      return;
    }
    snippetRestoreSecrets.value = selection.includeSecrets;
    await runSnippetAction(
      "download",
      async () => {
        const config = currentSnippetConfig();
        const recordDownload = prepareManualSnippetSync(config, currentSnippetAccountConfig);
        const result = await snippetSyncDownload(config, snippetPassphrase.value, selection.includeSecrets, selection.includeSecrets ? snippetSecretsPassphrase.value : undefined, selection);
        const current = await recordDownload(result.summary, result.applySummary.encryptedSecretsPresent);
        if (result.editorSettings && typeof result.editorSettings === "object") settingsStore.updateEditorSettings(result.editorSettings as any);
        await applySyncedDesktopSettings(result.desktopSettings);
        await connectionStore.initFromDisk();
        await savedSqlStore.reloadFromStorage();
        await tunnelProfileStore.refresh();
        await settingsStore.reloadAiConfigs();
        // The data is already applied. Keep the receipt and the secrets
        // outcome in the original dialog even if the active account changed.
        if (!current && (!isCurrentSnippetTarget(config) || result.summary.provider !== config.provider || result.summary.snippetId !== config.snippetId)) return "";
        let message = t("settings.syncSnippetDownloadSuccess", { bytes: result.summary.bytes, id: result.summary.snippetId });
        if (result.applySummary.encryptedSecretsPresent && !result.applySummary.secretsApplied) message += ` ${t("settings.syncSecretsSkipped")}`;
        if (result.applySummary.secretsApplied) message += ` ${t("settings.syncSecretsApplied")}`;
        return message;
      },
      false,
    );
    return;
  }

  if (syncMethodTab.value === "s3") {
    webdavSyncSecrets.value = selection.includeSecrets;
    const secretsPassphrase = selection.includeSecrets ? webdavSecretsPassphrase.value || undefined : undefined;
    if (syncSelectionMode.value === "upload") {
      await runS3Action("upload", async () => {
        const config = currentS3Config();
        const summary = await s3SyncUpload(config, settingsStore.editorSettings, secretsPassphrase, selection.includeSecrets, selection);
        recordS3SyncSuccess(config);
        writeS3BackupSelection(selection);
        const currentConfig = readS3AutoUploadConfig();
        const isCurrent = Boolean(currentConfig.enabled && currentConfig.s3Config && s3SyncTarget(currentConfig.s3Config) === s3SyncTarget(config));
        writeS3LastUploadAt(config, Date.now(), isCurrent);
        return t("settings.syncS3UploadSuccess", { bytes: summary.bytes, bucket: summary.bucket, key: summary.objectKey });
      });
      return;
    }
    await runS3Action("download", async () => {
      const config = currentS3Config();
      const result = await s3SyncDownload(config, secretsPassphrase, selection.includeSecrets, selection);
      if (result.editorSettings && typeof result.editorSettings === "object") settingsStore.updateEditorSettings(result.editorSettings as any);
      await applySyncedDesktopSettings(result.desktopSettings);
      await connectionStore.initFromDisk();
      await savedSqlStore.reloadFromStorage();
      await tunnelProfileStore.refresh();
      await settingsStore.reloadAiConfigs();
      recordS3SyncSuccess(config);
      const message = t("settings.syncS3DownloadSuccess", { bytes: result.summary.bytes, bucket: result.summary.bucket, key: result.summary.objectKey });
      if (result.applySummary.encryptedSecretsPresent && !result.applySummary.secretsApplied) return `${message} ${t("settings.syncSecretsSkipped")}`;
      if (result.applySummary.secretsApplied) return `${message} ${t("settings.syncSecretsApplied")}`;
      return message;
    });
    return;
  }

  webdavSyncSecrets.value = selection.includeSecrets;
  if (syncSelectionMode.value === "upload") {
    await runWebDavAction("upload", async () => {
      const config = currentWebDavConfig();
      const summary = await webdavSyncUpload(config, settingsStore.editorSettings, selection.includeSecrets ? webdavSecretsPassphrase.value || undefined : undefined, selection.includeSecrets, selection);
      recordWebDavSyncSuccess(config);
      writeWebDavBackupSelection(selection);
      const currentConfig = readWebDavAutoUploadConfig();
      const isCurrent = Boolean(currentConfig.enabled && currentConfig.webDavConfig && webDavSyncTarget(currentConfig.webDavConfig) === webDavSyncTarget(config));
      writeWebDavLastUploadAt(config, Date.now(), isCurrent);
      return t("settings.syncUploadSuccess", { bytes: summary.bytes, path: summary.remotePath });
    });
    return;
  }

  await runWebDavAction("download", async () => {
    const config = currentWebDavConfig();
    const result = await webdavSyncDownload(config, selection.includeSecrets ? webdavSecretsPassphrase.value || undefined : undefined, selection.includeSecrets, selection);
    if (result.editorSettings && typeof result.editorSettings === "object") settingsStore.updateEditorSettings(result.editorSettings as any);
    await applySyncedDesktopSettings(result.desktopSettings);
    await connectionStore.initFromDisk();
    await savedSqlStore.reloadFromStorage();
    await tunnelProfileStore.refresh();
    await settingsStore.reloadAiConfigs();
    recordWebDavSyncSuccess(config);
    const message = t("settings.syncDownloadSuccess", { bytes: result.summary.bytes, path: result.summary.remotePath });
    if (result.applySummary.encryptedSecretsPresent && !result.applySummary.secretsApplied) return `${message} ${t("settings.syncSecretsSkipped")}`;
    if (result.applySummary.secretsApplied) return `${message} ${t("settings.syncSecretsApplied")}`;
    return message;
  });
}

const oldPassword = ref("");
const newPassword = ref("");
const confirmNewPassword = ref("");
const passwordMessage = ref("");
const passwordError = ref(false);
const changingPassword = ref(false);

async function scrollToInitialSettingsSection() {
  await nextTick();
  if (props.initialSection === "welcome-page-settings") {
    await revealSettingsSearchTarget({ id: "appearance-welcome-page", category: "appearance", title: t("settings.welcomePage"), description: t("settings.welcomePageDescription"), categoryLabel: t("settings.appearanceTab"), targetId: "welcome-page-settings" });
  } else if (props.initialSection === "editor-block-ddl-execution") {
    await revealSettingsSearchTarget({ id: "editor-block-ddl-execution", category: "editor", title: t("settings.blockDdlExecution"), description: t("settings.blockDdlExecutionDescription"), categoryLabel: t("settings.editorTab"), targetId: "editor-block-ddl-execution" });
  } else if (props.initialSection === "tableColumnTemplates") {
    tableColumnTemplateSectionRef.value?.scrollIntoView({
      block: "center",
      behavior: "smooth",
    });
  }
}

// AI Config List Mode — declared before the immediate watcher to avoid TDZ crash
const aiConfigListMode = ref<"list" | "edit">("list");
const aiEditConfigName = ref("");
const aiEditConfigId = ref<string | null>(null);
let handledAiConfigRequestId = 0;
const displayedAiConfigs = computed(() => orderAiConfigsForDisplay(settingsStore.aiConfigs));

watchSettingsSearchNavigation();

watch(
  () => settingsVisible.value,
  async (open) => {
    if (open) {
      resetSettingsSearchState();
      void focusSettingsSearchInput();
      snippetSyncSettingsLoading.value = true;
      mcpPolicyLoading.value = true;
      mcpPolicyLoadError.value = "";
      aiConfigListMode.value = "list";
      aiEditConfigId.value = null;
      activeSettingsTab.value = resolveSettingsCategory(props.initialTab);
      passwordMessage.value = "";
      oldPassword.value = "";
      newPassword.value = "";
      confirmNewPassword.value = "";
      try {
        await settingsStore.initMcpGlobalPolicy(true);
        if (!settingsStore.mcpGlobalPolicy.configured && localStorage.getItem(MCP_READONLY_STORAGE_KEY) === "true") {
          await settingsStore.updateMcpGlobalPolicy({ readOnly: true });
        }
        if (settingsStore.mcpGlobalPolicy.configured) localStorage.removeItem(MCP_READONLY_STORAGE_KEY);
        localStorage.removeItem(MCP_SCOPE_CONNECTION_STORAGE_KEY);
        syncMcpPolicyBaseline(settingsStore.mcpGlobalPolicy);
        await loadMcpPluginScopeContext();
        await loadMcpHttpSettings();
      } catch (e: any) {
        mcpPolicyLoadError.value = e?.message || String(e);
        toast(
          t("settings.mcpPolicyLoadFailed", {
            error: mcpPolicyLoadError.value,
          }),
          5000,
        );
      } finally {
        mcpPolicyLoading.value = false;
      }
      await reloadDataMaskingPolicy();
      await settingsStore.initAiConfigs();
      await settingsStore.initDesktopSettings();
      editShowTrayIcon.value = settingsStore.desktopSettings.show_tray_icon;
      editMinimizeToTrayOnStart.value = settingsStore.desktopSettings.minimize_to_tray_on_start;
      editLinuxFloatingFrameEnabled.value = settingsStore.desktopSettings.linux_floating_frame_enabled ?? true;
      editQuitOnClose.value = settingsStore.desktopSettings.quit_on_close;
      editIconTheme.value = settingsStore.desktopSettings.icon_theme;
      editDebugLoggingEnabled.value = settingsStore.desktopSettings.debug_logging_enabled;
      editMetadataCacheMaxMemoryMb.value = settingsStore.desktopSettings.metadata_cache_max_memory_mb;
      editDuckDbWorkerProcessIsolation.value = settingsStore.desktopSettings.duckdb_worker_process_isolation;
      editDuckDbWorkerMaxProcesses.value = settingsStore.desktopSettings.duckdb_worker_max_processes;
      if (!duckDbWorkerStartupCaptured.value) {
        startupDuckDbWorkerProcessIsolation.value = settingsStore.desktopSettings.duckdb_worker_process_isolation;
        startupDuckDbWorkerMaxProcesses.value = settingsStore.desktopSettings.duckdb_worker_max_processes;
        duckDbWorkerStartupCaptured.value = true;
      }
      editSidebarTablePageSize.value = settingsStore.desktopSettings.sidebar_table_page_size ?? DEFAULT_SIDEBAR_TABLE_PAGE_SIZE;
      webdavPassword.value = "";
      snippetToken.value = "";
      snippetPassphrase.value = "";
      webdavSecretsPassphrase.value = "";
      s3SecretAccessKey.value = "";
      syncSnippetPreferences();
      await refreshWebDavPasswordStatus();
      await refreshS3SecretStatus();
      await refreshWebDavSyncSecretsStatus();
      await refreshSnippetTokenStatus();
      await refreshSnippetPassphraseStatus();
      await refreshSnippetSyncSettings();
      syncAiEditState();
      await applyPendingAiConfigDeepLinkDraft();
      if (!isWeb && activeSettingsTab.value === "mcp") void refreshMcpStatus();
      if (!isWeb && activeSettingsTab.value === "ai" && aiIsCliProvider.value) void ensureCliMcpStatus();
      if (activeSettingsTab.value === "about") void refreshAppSupportInfo();
      await scrollToInitialSettingsSection();
    } else {
      resetSettingsSearchState();
      mcpPolicyRecoveryConfirmation.value = false;
      mcpCapabilityBrowserState.value = initialMcpCapabilityBrowserState();
      syncMcpPolicyBaseline(mcpPolicyBaseline.value);
      syncDataMaskingPolicyBaseline(dataMaskingPolicyBaseline.value);
    }
  },
  { immediate: true },
);

watch(
  () => props.initialSection,
  () => {
    if (settingsVisible.value) void scrollToInitialSettingsSection();
  },
);

watch(
  () => props.initialTab,
  (tab) => {
    if (!settingsVisible.value || !tab) return;
    activeSettingsTab.value = resolveSettingsCategory(tab);
    void scrollToInitialSettingsSection();
  },
);

watch(
  () => props.navigationRequestId,
  () => {
    if (!settingsVisible.value || !props.initialTab) return;
    activeSettingsTab.value = resolveSettingsCategory(props.initialTab);
    void scrollToInitialSettingsSection();
  },
);

watch(
  () => props.aiConfigRequestId,
  () => {
    if (settingsVisible.value) void applyPendingAiConfigDeepLinkDraft();
  },
);

watch([webdavEndpoint, webdavUsername], () => {
  void refreshWebDavPasswordStatus();
});
watch([webdavEndpoint, webdavUsername, webdavRemotePath], refreshWebDavLastSuccessfulSync);
watch([webdavEndpoint, webdavUsername, webdavRemotePath, webdavUserAgent], () => {
  rememberWebDavFields();
});
watch(webdavRememberPassword, (val) => {
  localStorage.setItem("dbx-webdav-remember-password", String(val));
});
watch([webdavAutoUploadEnabled, webdavAutoUploadIntervalMinutes], () => {
  webdavAutoUploadIntervalMinutes.value = normalizedWebDavAutoUploadInterval(webdavAutoUploadIntervalMinutes.value);
  rememberWebDavFields();
});
watch([s3Endpoint, s3AccessKeyId], () => {
  void refreshS3SecretStatus();
});
watch([s3Endpoint, s3Region, s3Bucket, s3AccessKeyId, s3ObjectKey, s3ForcePathStyle], refreshS3LastSuccessfulSync);
watch(s3RememberSecret, (val) => {
  localStorage.setItem(S3_FIELD_STORAGE_KEYS.rememberSecret, String(val));
});
watch([s3AutoUploadEnabled, s3AutoUploadIntervalMinutes], () => {
  s3AutoUploadIntervalMinutes.value = normalizedWebDavAutoUploadInterval(s3AutoUploadIntervalMinutes.value);
  rememberS3Fields();
});
watch(snippetRememberToken, async (remember) => {
  localStorage.setItem(snippetPreferenceKey(), String(remember));
  if (remember || !snippetHasSavedToken.value) return;
  const accountKey = `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`;
  const accountConfig = currentSnippetAccountConfig();
  snippetHasSavedToken.value = false;
  snippetAutoUploadEnabled.value = false;
  try {
    await withSnippetSyncLock(() => forgetSnippetSavedToken(accountConfig));
  } catch (error: any) {
    if (accountKey === `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) {
      snippetHasSavedToken.value = true;
      snippetRememberToken.value = true;
      snippetMessage.value = error?.message || String(error);
      snippetError.value = true;
    }
  }
});
watch(snippetRememberPassphrase, async (remember) => {
  localStorage.setItem(snippetPassphrasePreferenceKey(), String(remember));
  if (remember || !snippetHasSavedPassphrase.value) return;
  const accountKey = `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`;
  const accountConfig = currentSnippetAccountConfig();
  snippetHasSavedPassphrase.value = false;
  snippetAutoUploadEnabled.value = false;
  try {
    await withSnippetSyncLock(() => forgetSnippetSavedPassphrase(accountConfig));
  } catch (error: any) {
    if (accountKey === `${snippetProvider.value}:${activeSnippetInstanceUrl.value}`) {
      snippetHasSavedPassphrase.value = true;
      snippetRememberPassphrase.value = true;
      snippetMessage.value = error?.message || String(error);
      snippetError.value = true;
    }
  }
});
watch([snippetIncludeSecrets, snippetRestoreSecrets], () => {
  writeSnippetSyncSecretPreferences(snippetProvider.value, activeSnippetInstanceUrl.value, { includeSecrets: snippetIncludeSecrets.value, restoreSecrets: snippetRestoreSecrets.value });
});
watch([snippetAutoUploadEnabled, snippetAutoUploadIntervalMinutes], () => {
  snippetAutoUploadIntervalMinutes.value = normalizedSnippetAutoUploadInterval(snippetAutoUploadIntervalMinutes.value);
  const persisted = readSnippetAutoUploadConfig();
  if (persisted.enabled !== snippetAutoUploadEnabled.value || persisted.intervalMinutes !== snippetAutoUploadIntervalMinutes.value) {
    writeSnippetAutoUploadFields(snippetProvider.value, snippetProvider.value === "gitlab" ? activeSnippetInstanceUrl.value : undefined, { enabled: snippetAutoUploadEnabled.value, intervalMinutes: snippetAutoUploadIntervalMinutes.value });
  }
});
watch(snippetProvider, (provider) => {
  localStorage.setItem("dbx-snippet-provider", provider);
  snippetId.value = "";
  snippetRememberToken.value = localStorage.getItem(snippetPreferenceKey()) === "true";
  snippetRememberPassphrase.value = localStorage.getItem(snippetPassphrasePreferenceKey()) === "true";
  snippetToken.value = "";
  snippetPassphrase.value = "";
  snippetHasSavedToken.value = false;
  snippetHasSavedPassphrase.value = false;
  legacySnippetId.value = "";
  pendingLegacyCleanupId.value = "";
  snippetSyncSettingsLoading.value = true;
  void refreshSnippetTokenStatus();
  void refreshSnippetPassphraseStatus();
  void refreshSnippetSyncSettings(provider);
  syncSnippetPreferences();
  window.dispatchEvent(new Event(SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT));
});

watch(activeSettingsTab, async (tab) => {
  // 离开快捷键页签会卸载录入按钮，而被移除的焦点元素不会再收到 blur：不在这里
  // 复位的话，录入态会残留到下次回到该页签（届时按钮已不在焦点上，吞不掉快捷键）。
  if (tab !== "shortcuts") applyShortcutRecording(false);
  // 搜索定位在渲染后滚动到目标行，切换分类时不能再把它滚回顶部。
  if (!pendingSettingsSearchResult) void resetSettingsContentScroll();
  if (tab === "mcp" && !mcpStatus.value && !mcpStatusLoading.value) void refreshMcpStatus();
  if (tab === "ai" && !isWeb) void refreshCcSwitchPluginAvailability();
  if (tab === "ai" && aiIsCliProvider.value) void ensureCliMcpStatus();
  if (tab === "ai") {
    void loadMaxAgentTurnsSetting();
    void loadMaxRetriesSetting();
    void loadWebSearchSetting();
    // Await completion so we don't snapshot an empty default when the store
    // is still loading its first payload (init via App.vue is fire-and-forget).
    await promptTemplateStore.ensureLoaded();
    editGlobalInstructions.value = promptTemplateStore.globalInstructions;
  }
  if (tab === "data" && isWeb) void loadWebSqlFileUploadMaxMbSetting();
  if (tab === "about" && !appSupportInfo.value) void refreshAppSupportInfo();
  if (tab === "appearance") {
    checkLayoutDescTruncation();
  }
  const result = pendingSettingsSearchResult;
  if (result) {
    pendingSettingsSearchResult = null;
    await revealSettingsSearchTarget(result);
  }
});

watch(settingsSearchQuery, (query) => {
  settingsSearchActiveIndex.value = 0;
  settingsSearchOpen.value = Boolean(query.trim());
});

// If the store finishes loading while the AI tab is already open (e.g. a retry
// from another entry point succeeded after the tab-switch snapshot saw a failed
// load), backfill the textarea — but never clobber text the user already typed.
watch(
  () => promptTemplateStore.isLoaded,
  (loaded) => {
    if (loaded && activeSettingsTab.value === "ai" && !editGlobalInstructions.value) {
      editGlobalInstructions.value = promptTemplateStore.globalInstructions;
    }
  },
);

onMounted(() => {
  syncSnippetPreferences();
  window.addEventListener(SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT, syncSnippetPreferences);
  window.addEventListener(SNIPPET_VERSION_CHANGED_EVENT, refreshSnippetProtection);
  window.addEventListener("storage", onSnippetAutoUploadStorage);
  window.addEventListener("blur", modifierDoubleTapRecorder.reset);
  document.addEventListener("visibilitychange", modifierDoubleTapRecorder.reset);
  window.addEventListener("pointerdown", modifierDoubleTapRecorder.cancel, true);
  window.addEventListener("compositionstart", modifierDoubleTapRecorder.cancel, true);
  // #11787：系统快捷键（Win+*、Alt+Tab、系统保留热键）把窗口焦点带走后，录入态要
  // 留着，回到 DBX 时再把焦点还给录入按钮；同时把「窗口不在前台」这件事显示出来。
  window.addEventListener("focus", onShortcutRecordingWindowFocus);
  window.addEventListener("blur", onShortcutRecordingWindowBlur);
  window.addEventListener(WEB_DAV_SYNC_SUCCESS_EVENT, refreshWebDavLastSuccessfulSync);
  window.addEventListener("storage", onWebDavSyncStatusStorage);
  window.addEventListener(S3_SYNC_SUCCESS_EVENT, refreshS3LastSuccessfulSync);
  window.addEventListener("storage", onS3SyncStatusStorage);
  refreshWebDavLastSuccessfulSync();
  refreshS3LastSuccessfulSync();
  void refreshWebDavPasswordStatus();
  void refreshS3SecretStatus();
  if (!isWeb) void refreshCcSwitchPluginAvailability();
  checkLayoutDescTruncation();
  initTruncationObservers();
  void checkBackgroundImageFileExists();
  // 设置页首次以指定页签挂载时，settingsVisible 的 immediate watch 在 setup 阶段
  // 就把 activeSettingsTab 设成了初始页签（早于上面的 tab watcher 注册），因此不会再
  // 触发这类按页签加载的数据；挂载后补跑一次，避免直接打开 AI 页签时联网检索等区块
  // 永远停在未加载状态。
  if (activeSettingsTab.value === "ai") {
    void loadMaxAgentTurnsSetting();
    void loadMaxRetriesSetting();
    void loadWebSearchSetting();
    void promptTemplateStore.ensureLoaded().then(() => {
      if (activeSettingsTab.value === "ai" && !editGlobalInstructions.value) {
        editGlobalInstructions.value = promptTemplateStore.globalInstructions;
      }
    });
  } else if (activeSettingsTab.value === "data" && isWeb) {
    void loadWebSqlFileUploadMaxMbSetting();
  }
});

onUnmounted(() => {
  window.removeEventListener(SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT, syncSnippetPreferences);
  window.removeEventListener(SNIPPET_VERSION_CHANGED_EVENT, refreshSnippetProtection);
  window.removeEventListener("storage", onSnippetAutoUploadStorage);
  window.removeEventListener("blur", modifierDoubleTapRecorder.reset);
  document.removeEventListener("visibilitychange", modifierDoubleTapRecorder.reset);
  window.removeEventListener("pointerdown", modifierDoubleTapRecorder.cancel, true);
  window.removeEventListener("compositionstart", modifierDoubleTapRecorder.cancel, true);
  window.removeEventListener("focus", onShortcutRecordingWindowFocus);
  window.removeEventListener("blur", onShortcutRecordingWindowBlur);
  window.removeEventListener(WEB_DAV_SYNC_SUCCESS_EVENT, refreshWebDavLastSuccessfulSync);
  window.removeEventListener("storage", onWebDavSyncStatusStorage);
  window.removeEventListener(S3_SYNC_SUCCESS_EVENT, refreshS3LastSuccessfulSync);
  window.removeEventListener("storage", onS3SyncStatusStorage);
  modifierDoubleTapRecorder.reset();
  clearThemePaletteOptionPreview();
  clearUiFontOptionPreview();
  restoreLocaleOptionPreview();
  cleanupTableColumnTemplatePointerDrag();
  cleanupTruncationObservers();
});

async function changePassword() {
  if (newPassword.value !== confirmNewPassword.value) {
    passwordMessage.value = t("auth.passwordMismatch");
    passwordError.value = true;
    return;
  }
  changingPassword.value = true;
  passwordMessage.value = "";
  try {
    const res = await fetch(apiUrl("/api/auth/change-password"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        old_password: oldPassword.value,
        new_password: newPassword.value,
      }),
    });
    if (res.ok) {
      passwordMessage.value = t("auth.passwordChanged");
      passwordError.value = false;
      oldPassword.value = "";
      newPassword.value = "";
      confirmNewPassword.value = "";
    } else if (res.status === 401) {
      passwordMessage.value = t("auth.oldPasswordWrong");
      passwordError.value = true;
    } else {
      passwordMessage.value = t("auth.changePasswordFailed");
      passwordError.value = true;
    }
  } catch {
    passwordMessage.value = t("auth.connectFailed");
    passwordError.value = true;
  } finally {
    changingPassword.value = false;
  }
}

// ---------- AI Settings ----------

// Global Custom Instructions
const editGlobalInstructions = ref("");
const globalInstructionsSaving = ref(false);

// Prompt Templates Management
const templateEditing = ref<PromptTemplate | null>(null);
const templateFormOpen = ref(false);
const templateForm = ref<{ name: string; content: string }>({
  name: "",
  content: "",
});
const templateFormIsNew = ref(true);
const templateSaving = ref(false);
const templateDeleteConfirm = ref<PromptTemplate | null>(null);
const templateDeleteConfirmOpen = ref(false);

watch(templateDeleteConfirm, (val) => {
  templateDeleteConfirmOpen.value = val !== null;
});
watch(templateDeleteConfirmOpen, (val) => {
  if (!val) templateDeleteConfirm.value = null;
});

function openNewTemplate() {
  templateForm.value = { name: "", content: "" };
  templateFormIsNew.value = true;
  templateEditing.value = null;
  templateFormOpen.value = true;
}

function openEditTemplate(tpl: PromptTemplate) {
  templateForm.value = { name: tpl.name, content: tpl.content };
  templateFormIsNew.value = false;
  templateEditing.value = tpl;
  templateFormOpen.value = true;
}

function closeTemplateForm() {
  templateForm.value = { name: "", content: "" };
  templateEditing.value = null;
  templateFormOpen.value = false;
}

function templateNameValid(): boolean {
  return templateForm.value.name.trim().length > 0;
}

function templateContentValid(): boolean {
  return templateForm.value.content.trim().length > 0;
}

function templateNameTooLong(): boolean {
  return promptTemplateCharacterCount(templateForm.value.name) > PROMPT_TEMPLATE_NAME_MAX;
}

function templateContentTooLong(): boolean {
  return promptTemplateCharacterCount(templateForm.value.content) > PROMPT_TEMPLATE_CONTENT_MAX;
}

function localNameDuplicate(): boolean {
  const name = templateForm.value.name.trim();
  if (!name) return false;
  const existingId = templateEditing.value?.id ?? "";
  return promptTemplateStore.templates.some((t) => t.id !== existingId && t.name.toLowerCase() === name.toLowerCase());
}

function templateSaveDisabled(): boolean {
  return templateSaving.value || !templateNameValid() || !templateContentValid() || templateNameTooLong() || templateContentTooLong();
}

async function saveTemplateForm() {
  if (templateSaveDisabled()) return;
  templateSaving.value = true;
  try {
    const id = templateEditing.value?.id ?? uuid();
    await promptTemplateStore.save(id, templateForm.value.name.trim(), templateForm.value.content.trim());
    closeTemplateForm();
    toast(t("ai.promptTemplateSaved"));
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  } finally {
    templateSaving.value = false;
  }
}

async function confirmDeleteTemplate(tpl: PromptTemplate) {
  try {
    await promptTemplateStore.remove(tpl.id);
    // Keep the per-db_type default/last-used records free of the deleted id.
    settingsStore.removeTemplateFromDefaultAndLastUsed(tpl.id);
    toast(t("ai.promptTemplateDeleted"));
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  } finally {
    templateDeleteConfirm.value = null;
  }
}

// Per-db_type default templates (issue #7649): a template can be marked as the
// auto-applied default for any database type; the AI panel resolves these on
// mount/namespace switch. Stored in the AI chat selection, not on the template row.
const templateDefaultsOpenId = ref("");
const dbTypeOptions = manifestDatabaseTypes();
function defaultDbTypesForTemplate(templateId: string): string[] {
  return Object.entries(settingsStore.aiDefaultTemplatesByDbType)
    .filter(([, ids]) => ids.includes(templateId))
    .map(([dbType]) => dbType)
    .sort();
}
function templateHasDefault(dbType: string, templateId: string): boolean {
  return settingsStore.aiDefaultTemplatesByDbType[dbType]?.includes(templateId) ?? false;
}
function toggleTemplateDefault(dbType: string, templateId: string) {
  const current = settingsStore.aiDefaultTemplatesByDbType[dbType] ?? [];
  const next = current.includes(templateId) ? current.filter((id) => id !== templateId) : [...current, templateId];
  settingsStore.setDefaultTemplatesForDbType(dbType, next);
}
function dbTypeLabel(dbType: string): string {
  return databaseManifestEntry(dbType as DatabaseType)?.label ?? dbType;
}

async function saveGlobalInstructions() {
  if (promptTemplateCharacterCount(editGlobalInstructions.value) > GLOBAL_INSTRUCTIONS_MAX) return;
  globalInstructionsSaving.value = true;
  try {
    await promptTemplateStore.saveGlobalInstructions(editGlobalInstructions.value);
    toast(t("ai.globalInstructionsSaved"));
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  } finally {
    globalInstructionsSaving.value = false;
  }
}

function globalInstructionsTooLong(): boolean {
  return promptTemplateCharacterCount(editGlobalInstructions.value) > GLOBAL_INSTRUCTIONS_MAX;
}

// Agent turn limit for DBX's API-backed agent loop. CLI providers enforce their own limits.
// Mirrors DEFAULT/MIN/MAX_MAX_AGENT_TURNS in crates/dbx-core/src/ai/agent_loop.rs —
// keep in sync; the backend clamp on save/load is the actual source of truth.
const editMaxAgentTurns = ref<number | undefined>(undefined);
const maxAgentTurnsSaving = ref(false);
const maxAgentTurnsLoaded = ref(false);
const maxAgentTurnsLoading = ref(false);
const maxAgentTurnsLoadError = ref("");

async function loadMaxAgentTurnsSetting() {
  if (maxAgentTurnsLoaded.value || maxAgentTurnsLoading.value) return;
  maxAgentTurnsLoading.value = true;
  maxAgentTurnsLoadError.value = "";
  try {
    editMaxAgentTurns.value = await loadMaxAgentTurns();
    maxAgentTurnsLoaded.value = true;
  } catch (e: any) {
    maxAgentTurnsLoadError.value = e?.message || String(e);
    toast(maxAgentTurnsLoadError.value, 5000);
  } finally {
    maxAgentTurnsLoading.value = false;
  }
}

async function saveMaxAgentTurnsSetting() {
  if (!maxAgentTurnsLoaded.value) return;
  const clamped = normalizeMaxAgentTurns(editMaxAgentTurns.value);
  maxAgentTurnsSaving.value = true;
  try {
    await saveMaxAgentTurns(clamped);
    editMaxAgentTurns.value = clamped;
    toast(t("ai.maxAgentTurnsSaved"));
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  } finally {
    maxAgentTurnsSaving.value = false;
  }
}

// Web Search (global, independent from AI provider configs). The API key is
// stored encrypted by the backend; this form only round-trips it.
const editWebSearchEnabled = ref(false);
const editWebSearchProvider = ref<WebSearchProviderKind>("tavily");
const editWebSearchToggleMode = ref<WebSearchToggleMode>("per_message");
const editWebSearchTavily = ref<TavilyWebSearchConfig>({ ...defaultWebSearchConfig().providers.tavily });
const editWebSearchExaMcp = ref<ExaMcpWebSearchConfig>({ ...defaultWebSearchConfig().providers.exa_mcp });
const editWebSearchDeepSeek = ref<DeepSeekWebSearchConfig>({ ...defaultWebSearchConfig().providers.deepseek });
const editWebSearchSearXng = ref<SearXngWebSearchConfig>({ ...defaultWebSearchConfig().providers.searxng });
const loadedWebSearchLimits = ref<WebSearchLimits>(defaultWebSearchConfig().limits);
const webSearchLoaded = ref(false);
const webSearchLoading = ref(false);
const webSearchSaving = ref(false);
const webSearchLoadError = ref("");

const editWebSearchEndpoint = computed({
  get: () => {
    switch (editWebSearchProvider.value) {
      case "exa_mcp":
        return editWebSearchExaMcp.value.endpoint;
      case "deepseek":
        return editWebSearchDeepSeek.value.endpoint;
      case "searxng":
        return editWebSearchSearXng.value.endpoint;
      default:
        return editWebSearchTavily.value.endpoint;
    }
  },
  set: (value: string) => {
    switch (editWebSearchProvider.value) {
      case "exa_mcp":
        editWebSearchExaMcp.value.endpoint = value;
        break;
      case "deepseek":
        editWebSearchDeepSeek.value.endpoint = value;
        break;
      case "searxng":
        editWebSearchSearXng.value.endpoint = value;
        break;
      default:
        editWebSearchTavily.value.endpoint = value;
        break;
    }
  },
});

const editWebSearchAuthMode = computed<TavilyAuthMode | ExaMcpAuthMode>({
  get: () => (editWebSearchProvider.value === "exa_mcp" ? editWebSearchExaMcp.value.authMode : editWebSearchTavily.value.authMode),
  set: (value: TavilyAuthMode | ExaMcpAuthMode) => {
    if (editWebSearchProvider.value === "exa_mcp") {
      editWebSearchExaMcp.value.authMode = value as ExaMcpAuthMode;
    } else if (editWebSearchProvider.value === "tavily") {
      editWebSearchTavily.value.authMode = value as TavilyAuthMode;
    }
  },
});

const editWebSearchApiKey = computed({
  get: () => {
    switch (editWebSearchProvider.value) {
      case "exa_mcp":
        return editWebSearchExaMcp.value.apiKey;
      case "deepseek":
        return editWebSearchDeepSeek.value.apiKey;
      case "searxng":
        return "";
      default:
        return editWebSearchTavily.value.apiKey;
    }
  },
  set: (value: string) => {
    switch (editWebSearchProvider.value) {
      case "exa_mcp":
        editWebSearchExaMcp.value.apiKey = value;
        break;
      case "deepseek":
        editWebSearchDeepSeek.value.apiKey = value;
        break;
      case "searxng":
        break;
      default:
        editWebSearchTavily.value.apiKey = value;
        break;
    }
  },
});

const webSearchSupportsAuth = computed(() => editWebSearchProvider.value === "tavily" || editWebSearchProvider.value === "exa_mcp");
const webSearchRequiresApiKey = computed(() => {
  switch (editWebSearchProvider.value) {
    case "tavily":
      return editWebSearchTavily.value.authMode === "api_key";
    case "exa_mcp":
      return editWebSearchExaMcp.value.authMode === "api_key";
    case "deepseek":
      return true;
    default:
      return false;
  }
});
const webSearchShowApiKey = computed(() => webSearchRequiresApiKey.value);
const webSearchProviderDescription = computed(() => {
  switch (editWebSearchProvider.value) {
    case "exa_mcp":
      return t("ai.webSearchProviderExaMcpDescription");
    case "deepseek":
      return t("ai.webSearchProviderDeepSeekDescription");
    case "searxng":
      return t("ai.webSearchProviderSearXngDescription");
    default:
      return t("ai.webSearchProviderTavilyDescription");
  }
});
const webSearchEndpointPlaceholder = computed(() => {
  switch (editWebSearchProvider.value) {
    case "exa_mcp":
      return DEFAULT_EXA_MCP_ENDPOINT;
    case "deepseek":
      return DEFAULT_DEEPSEEK_ENDPOINT;
    case "searxng":
      return DEFAULT_SEARXNG_ENDPOINT_PLACEHOLDER;
    default:
      return DEFAULT_TAVILY_ENDPOINT;
  }
});
const webSearchApiKeyPlaceholder = computed(() => {
  switch (editWebSearchProvider.value) {
    case "exa_mcp":
      return "exa-...";
    case "deepseek":
      return "sk-...";
    case "searxng":
      return "";
    default:
      return t("ai.webSearchApiKeyPlaceholder");
  }
});

async function loadWebSearchSetting() {
  if (webSearchLoaded.value || webSearchLoading.value) return;
  webSearchLoading.value = true;
  webSearchLoadError.value = "";
  try {
    const config: WebSearchConfig = await loadWebSearchConfig();
    const defaults = defaultWebSearchConfig();
    editWebSearchEnabled.value = config.enabled;
    editWebSearchProvider.value = config.activeProvider;
    editWebSearchToggleMode.value = resolveWebSearchToggleMode(config.toggleMode ?? defaults.toggleMode);
    editWebSearchTavily.value = {
      authMode: config.providers?.tavily?.authMode ?? defaults.providers.tavily.authMode,
      // Preserve an explicitly saved empty endpoint instead of silently
      // rebinding a stored API key to the public default endpoint.
      endpoint: config.providers?.tavily?.endpoint ?? DEFAULT_TAVILY_ENDPOINT,
      apiKey: config.providers?.tavily?.apiKey ?? "",
    };
    editWebSearchExaMcp.value = {
      authMode: config.providers?.exa_mcp?.authMode ?? defaults.providers.exa_mcp.authMode,
      endpoint: config.providers?.exa_mcp?.endpoint ?? DEFAULT_EXA_MCP_ENDPOINT,
      apiKey: config.providers?.exa_mcp?.apiKey ?? "",
    };
    editWebSearchDeepSeek.value = {
      endpoint: config.providers?.deepseek?.endpoint ?? DEFAULT_DEEPSEEK_ENDPOINT,
      apiKey: config.providers?.deepseek?.apiKey ?? "",
    };
    editWebSearchSearXng.value = {
      endpoint: config.providers?.searxng?.endpoint ?? "",
    };
    // Limits have no UI here yet; preserve whatever is stored instead of
    // overwriting it with defaults on save.
    loadedWebSearchLimits.value = config.limits ?? defaults.limits;
    webSearchLoaded.value = true;
  } catch (e: any) {
    webSearchLoadError.value = e?.message || String(e);
    toast(webSearchLoadError.value, 5000);
  } finally {
    webSearchLoading.value = false;
  }
}

function webSearchProviderLabel(provider: WebSearchProviderKind): string {
  switch (provider) {
    case "exa_mcp":
      return t("ai.webSearchProviderExaMcp");
    case "deepseek":
      return t("ai.webSearchProviderDeepSeek");
    case "searxng":
      return t("ai.webSearchProviderSearXng");
    default:
      return t("ai.webSearchProviderTavily");
  }
}

async function saveWebSearchSetting() {
  if (!webSearchLoaded.value) return;
  // Inactive provider endpoints are persisted to plaintext settings too, so
  // reject embedded credentials across all providers before any validation or
  // save can pass them through.
  const providerEndpoints: Array<[WebSearchProviderKind, string]> = [
    ["tavily", editWebSearchTavily.value.endpoint],
    ["exa_mcp", editWebSearchExaMcp.value.endpoint],
    ["deepseek", editWebSearchDeepSeek.value.endpoint],
    ["searxng", editWebSearchSearXng.value.endpoint],
  ];
  for (const [provider, rawEndpoint] of providerEndpoints) {
    if (rawEndpoint.trim() && hasSensitiveWebSearchEndpointData(rawEndpoint)) {
      toast(t("ai.webSearchEndpointSensitive", { provider: webSearchProviderLabel(provider) }), 5000);
      return;
    }
  }
  const endpoint = editWebSearchEndpoint.value.trim();
  if (!isValidWebSearchEndpoint(endpoint)) {
    toast(t("ai.webSearchInvalidEndpoint"), 5000);
    return;
  }
  if (webSearchRequiresApiKey.value && !editWebSearchApiKey.value.trim()) {
    toast(t("ai.webSearchApiKeyRequired"), 5000);
    return;
  }
  webSearchSaving.value = true;
  try {
    const tavilyAuthMode = editWebSearchTavily.value.authMode;
    const exaAuthMode = editWebSearchExaMcp.value.authMode;
    const providers = {
      tavily: {
        authMode: tavilyAuthMode,
        endpoint: editWebSearchTavily.value.endpoint.trim(),
        // Keyless never carries a key; the backend also clears it there.
        apiKey: tavilyAuthMode === "api_key" ? editWebSearchTavily.value.apiKey.trim() : "",
      },
      exa_mcp: {
        authMode: exaAuthMode,
        endpoint: editWebSearchExaMcp.value.endpoint.trim(),
        apiKey: exaAuthMode === "api_key" ? editWebSearchExaMcp.value.apiKey.trim() : "",
      },
      deepseek: {
        endpoint: editWebSearchDeepSeek.value.endpoint.trim(),
        apiKey: editWebSearchDeepSeek.value.apiKey.trim(),
      },
      searxng: {
        endpoint: editWebSearchSearXng.value.endpoint.trim(),
      },
    };
    const savedConfig: WebSearchConfig = {
      version: 1,
      enabled: editWebSearchEnabled.value,
      activeProvider: editWebSearchProvider.value,
      toggleMode: editWebSearchToggleMode.value,
      providers,
      limits: loadedWebSearchLimits.value,
    };
    await saveWebSearchConfig(savedConfig);
    // The AI panel may be closed, so invalidate or keep the stored sticky
    // opt-in right here at the save boundary using the same usability rules
    // as the composer. A failed save throws above and leaves it untouched.
    reconcileStickyWebSearchPreference(isWebSearchProviderReady(savedConfig), savedConfig.toggleMode);
    // Reflect the normalized payload in the drafts so the form matches what
    // was persisted (and cleared secrets are not resubmitted later).
    editWebSearchTavily.value = { ...providers.tavily };
    editWebSearchExaMcp.value = { ...providers.exa_mcp };
    editWebSearchDeepSeek.value = { ...providers.deepseek };
    editWebSearchSearXng.value = { ...providers.searxng };
    toast(t("ai.webSearchSaved"));
    dispatchWebSearchConfigChanged(isWebSearchProviderReady(savedConfig), savedConfig.toggleMode);
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  } finally {
    webSearchSaving.value = false;
  }
}

// Max Retries (global). Default 2, range 0–10. Applied to all API-backed
// AI providers. CLI providers are unaffected
// because they use their own retry logic.
const editMaxRetries = ref<number | undefined>(undefined);
const maxRetriesSaving = ref(false);
const maxRetriesLoaded = ref(false);
const maxRetriesLoading = ref(false);
const maxRetriesLoadError = ref("");

async function loadMaxRetriesSetting() {
  if (maxRetriesLoaded.value || maxRetriesLoading.value) return;
  maxRetriesLoading.value = true;
  maxRetriesLoadError.value = "";
  try {
    editMaxRetries.value = await loadMaxRetries();
    maxRetriesLoaded.value = true;
  } catch (e: any) {
    maxRetriesLoadError.value = e?.message || String(e);
    toast(maxRetriesLoadError.value, 5000);
  } finally {
    maxRetriesLoading.value = false;
  }
}

async function saveMaxRetriesSetting() {
  if (!maxRetriesLoaded.value) return;
  const clamped = normalizeMaxRetries(editMaxRetries.value);
  maxRetriesSaving.value = true;
  try {
    await saveMaxRetries(clamped);
    editMaxRetries.value = clamped;
    toast(t("ai.maxRetriesSaved"));
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  } finally {
    maxRetriesSaving.value = false;
  }
}

function maxRetriesOutOfRange(value: number | undefined): boolean {
  return typeof value === "number" && (value < 0 || value > 10);
}

function normalizeMaxRetries(value: number | undefined): number {
  const rounded = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 2;
  return Math.min(10, Math.max(0, rounded));
}

const editWebSqlFileUploadMaxMb = ref<number | undefined>(undefined);
const webSqlFileUploadMaxMbSaving = ref(false);
const webSqlFileUploadMaxMbLoaded = ref(false);
const webSqlFileUploadMaxMbLoading = ref(false);
const webSqlFileUploadMaxMbLoadError = ref("");

async function loadWebSqlFileUploadMaxMbSetting() {
  if (webSqlFileUploadMaxMbLoaded.value || webSqlFileUploadMaxMbLoading.value) return;
  webSqlFileUploadMaxMbLoading.value = true;
  webSqlFileUploadMaxMbLoadError.value = "";
  try {
    const bytes = await loadSqlFileUploadMaxBytes();
    editWebSqlFileUploadMaxMb.value = Math.round(bytes / (1024 * 1024));
    webSqlFileUploadMaxMbLoaded.value = true;
  } catch (e: any) {
    webSqlFileUploadMaxMbLoadError.value = e?.message || String(e);
    toast(webSqlFileUploadMaxMbLoadError.value, 5000);
  } finally {
    webSqlFileUploadMaxMbLoading.value = false;
  }
}

function normalizeWebSqlFileUploadMaxMb(value: number | undefined): number {
  const rounded = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 200;
  return Math.min(MAX_EXTERNAL_SQL_EDITOR_FILE_MB, Math.max(MIN_EXTERNAL_SQL_EDITOR_FILE_MB, rounded));
}

function webSqlFileUploadMaxMbOutOfRange(value: number | undefined): boolean {
  return typeof value === "number" && (value < MIN_EXTERNAL_SQL_EDITOR_FILE_MB || value > MAX_EXTERNAL_SQL_EDITOR_FILE_MB);
}

async function saveWebSqlFileUploadMaxMbSetting() {
  if (!webSqlFileUploadMaxMbLoaded.value) return;
  const clamped = normalizeWebSqlFileUploadMaxMb(editWebSqlFileUploadMaxMb.value);
  webSqlFileUploadMaxMbSaving.value = true;
  try {
    await saveSqlFileUploadMaxMb(clamped);
    editWebSqlFileUploadMaxMb.value = clamped;
    toast(t("settings.sqlFileUploadMaxMbSaved"));
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  } finally {
    webSqlFileUploadMaxMbSaving.value = false;
  }
}

// AI Config Delete Confirmation
const aiDeleteConfirmOpen = ref(false);
const aiDeleteConfigId = ref<string | null>(null);
const aiConfigImporting = ref(false);
const aiConfigImportingSource = ref<"cc-switch" | "magpie" | null>(null);
const aiImportSaving = ref(false);
const aiImportRefreshing = ref(false);
const aiImportDialogOpen = ref(false);
const AI_IMPORT_NO_DEFAULT_MODEL = "__dbx_no_default_model__";
type AiImportMessageKey = "ai.ccSwitchNoNewConfigs" | "ai.ccSwitchImportSuccess" | "ai.ccSwitchImportPartial" | "ai.magpieNoNewConfigs" | "ai.magpieImportSuccess" | "ai.magpieImportPartial";
type AiImportSourceKey = "cc-switch" | "magpie";
type AiImportSourceSummary = {
  status: "idle" | "loading" | "loaded" | "error" | "unavailable";
  total: number;
  selected: number;
  skipped: number;
};
const aiImportDrafts = ref<AiImportDraft[]>([]);
const aiImportSkipped = ref<CcSwitchImportSkipped[]>([]);
const aiImportMeta = ref<{
  sourceName: "CC-SWITCH" | "Magpie";
  noNewConfigsKey: AiImportMessageKey;
  successKey: AiImportMessageKey;
  partialKey: AiImportMessageKey;
} | null>(null);
const aiImportSelectedCount = computed(() => aiImportDrafts.value.filter((item) => item.selectable && item.selected).length);
const aiImportSelectableCount = computed(() => aiImportDrafts.value.filter((item) => item.selectable).length);
const aiImportAllSelected = computed(() => aiImportSelectableCount.value > 0 && aiImportSelectedCount.value === aiImportSelectableCount.value);
const aiImportSourceCountsLoading = ref(false);
const aiImportSourceSummaries = ref<Record<AiImportSourceKey, AiImportSourceSummary>>({
  "cc-switch": { status: "idle", total: 0, selected: 0, skipped: 0 },
  magpie: { status: "idle", total: 0, selected: 0, skipped: 0 },
});
const aiCcSwitchPlugins = ref<InstalledPlugin[]>([]);
const aiCcSwitchPluginLoading = ref(false);
const aiCcSwitchPluginStatus = computed(() => getCcSwitchPluginStatus(aiCcSwitchPlugins.value));
const aiCcSwitchPluginAvailable = computed(() => isCcSwitchPluginAvailable(aiCcSwitchPlugins.value));
const aiMagpiePluginAvailable = computed(() => isMagpieImportAvailable(aiCcSwitchPlugins.value));
const aiCcSwitchPluginVersion = computed(() => aiCcSwitchPlugins.value.find((plugin) => plugin.manifest.id === "cc-switch")?.manifest.version ?? "");
const magpieImportMinimumPluginVersion = MAGPIE_IMPORT_MINIMUM_PLUGIN_VERSION;
const aiCcSwitchPluginStatusText = computed(() => {
  if (aiCcSwitchPluginLoading.value) return "ai.ccSwitchPluginChecking";
  return aiCcSwitchPluginStatus.value === "incompatible" ? "ai.ccSwitchPluginIncompatible" : "ai.ccSwitchPluginNotInstalledStatus";
});

const CLI_AI_PROVIDERS = new Set<AiProvider>(["claude-code-cli", "codex-cli", "opencode-cli", "pi-agent-cli", "cursor-cli", "grok-cli", "codebuddy-cli", "qoder-cli"]);
const OPENCODE_CONTROL_ENV = new Set(["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR", "OPENCODE_DB", "OPENCODE_PERMISSION", "OPENCODE_DISABLE_PROJECT_CONFIG"]);
const CURSOR_CONTROL_ENV = new Set(["CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR"]);
// Variant presets (same provider, different endpoint) sit right after their provider.
const builtinAiProviderOptions = computed(() =>
  Object.values(AI_PROVIDER_PRESETS)
    .filter((provider) => !isWeb || !CLI_AI_PROVIDERS.has(provider.provider))
    .flatMap((provider) => [provider, ...AI_PROVIDER_VARIANT_PRESETS.filter((variant) => variant.provider === provider.provider)])
    .map((provider) => ({ ...provider, presetId: "id" in provider && typeof provider.id === "string" ? provider.id : provider.provider })),
);
const partnerAiProviderOptions = computed(() => AI_PROVIDER_PARTNER_PRESETS.filter((provider) => !isWeb || !CLI_AI_PROVIDERS.has(provider.provider)));

async function refreshCcSwitchPluginAvailability() {
  if (isWeb || aiCcSwitchPluginLoading.value) return;
  aiCcSwitchPluginLoading.value = true;
  try {
    aiCcSwitchPlugins.value = await listPlugins();
  } catch {
    aiCcSwitchPlugins.value = [];
  } finally {
    aiCcSwitchPluginLoading.value = false;
  }
  if (aiCcSwitchPluginAvailable.value) {
    await refreshAiImportSourceCounts();
  } else {
    aiImportSourceSummaries.value = {
      "cc-switch": { status: "idle", total: 0, selected: 0, skipped: 0 },
      magpie: { status: "idle", total: 0, selected: 0, skipped: 0 },
    };
  }
}

function setAiImportSourceSummary(source: AiImportSourceKey, result: Awaited<ReturnType<typeof loadCcSwitchAiConfigs>>) {
  const sourceName = source === "magpie" ? "Magpie" : "CC-SWITCH";
  const normalized = normalizeAiImportSourceConfigs(result.configs, sourceName);
  const prepared = prepareImportedAiConfigs(settingsStore.aiConfigs, normalized, sourceName);
  const importableIds = new Set(prepared.map((config) => config.id));
  const drafts = createAiImportDrafts(normalized, importableIds);
  aiImportSourceSummaries.value[source] = {
    status: "loaded",
    total: normalized.length + result.skipped.length,
    selected: drafts.filter((draft) => draft.selectable && draft.selected).length,
    skipped: result.skipped.length,
  };
}

async function refreshAiImportSourceCounts() {
  if (isWeb || !aiCcSwitchPluginAvailable.value || aiImportSourceCountsLoading.value) return;
  aiImportSourceCountsLoading.value = true;
  aiImportSourceSummaries.value = {
    "cc-switch": { ...aiImportSourceSummaries.value["cc-switch"], status: "loading" },
    magpie: {
      ...aiImportSourceSummaries.value.magpie,
      status: aiMagpiePluginAvailable.value ? "loading" : "unavailable",
    },
  };
  const [ccSwitchResult, magpieResult] = await Promise.allSettled([loadCcSwitchAiConfigs(), aiMagpiePluginAvailable.value ? loadMagpieAiConfigs() : Promise.resolve(null)]);
  if (ccSwitchResult.status === "fulfilled") {
    setAiImportSourceSummary("cc-switch", ccSwitchResult.value);
  } else {
    aiImportSourceSummaries.value["cc-switch"] = {
      status: "error",
      total: 0,
      selected: 0,
      skipped: 0,
    };
  }
  if (aiMagpiePluginAvailable.value && magpieResult.status === "fulfilled" && magpieResult.value) {
    setAiImportSourceSummary("magpie", magpieResult.value);
  } else if (aiMagpiePluginAvailable.value) {
    aiImportSourceSummaries.value.magpie = {
      status: "error",
      total: 0,
      selected: 0,
      skipped: 0,
    };
  }
  aiImportSourceCountsLoading.value = false;
}

function aiImportSourceSummaryText(source: AiImportSourceKey): string {
  const summary = aiImportSourceSummaries.value[source];
  if (summary.status === "loading") return t("ai.aiImportSourceLoading");
  if (summary.status === "error") return t("ai.aiImportSourceReadFailed");
  if (summary.status === "unavailable") return t("ai.magpiePluginUpdateRequired", { version: magpieImportMinimumPluginVersion });
  if (summary.status !== "loaded") return t("ai.aiImportSourceNotLoaded");
  return t("ai.aiImportSourceCounts", {
    selected: summary.selected,
    total: summary.total,
    unsupported: summary.skipped,
  });
}

const aiEditProvider = ref<AiProvider>("claude");
const aiEditProviderPresetId = ref("claude");
const aiEditApiKey = ref("");
const aiEditAuthMethod = ref<AiAuthMethod>("api-key");
const aiEditEndpoint = ref("");
const aiEditModel = ref("");
const aiEditModelOptions = ref<string[]>([]);
const aiEditModelCatalogStatus = ref<"idle" | "loading" | "ready" | "error">("idle");
let aiEditModelRequestId = 0;
const aiEditLegacyModels = ref<AiConfiguredModel[]>([]);
const aiEditApiStyle = ref<AiApiStyle>("completions");
const aiEditCustomHeaderRows = ref<AiHeaderRow[]>([]);
const aiEditProxyEnabled = ref(false);
const aiEditProxyUrl = ref("");
const aiEditSkipTlsVerify = ref(false);
const aiEditEnableThinking = ref(true);
const aiEditReasoningLevel = ref<AiReasoningLevel>("default");
const aiEditMaxOutputTokens = ref<number | undefined>(undefined);
const aiEditContextWindow = ref<number | undefined>(undefined);
const aiEditCodexCliPath = ref("");
const aiEditCodexCliEnvRows = ref<AiEnvRow[]>([]);
const aiEditClaudeCodeCliPath = ref("");
const aiEditClaudeCodeCliEnvRows = ref<AiEnvRow[]>([]);
const aiEditPiAgentCliPath = ref("");
const aiEditPiAgentCliEnvRows = ref<AiEnvRow[]>([]);
const aiEditOpenCodeCliPath = ref("");
const aiEditOpenCodeCliEnvRows = ref<AiEnvRow[]>([]);
const aiEditOpenCodeCliVersion = ref("auto");
const aiEditCursorCliPath = ref("");
const aiEditCursorCliEnvRows = ref<AiEnvRow[]>([]);
const aiEditGrokCliPath = ref("");
const aiEditGrokCliEnvRows = ref<AiEnvRow[]>([]);
const aiEditCodeBuddyCliPath = ref("");
const aiEditCodeBuddyCliEnvRows = ref<AiEnvRow[]>([]);
const aiEditQoderCliPath = ref("");
const aiEditQoderCliEnvRows = ref<AiEnvRow[]>([]);

const aiAnthropicMessagesMode = computed(() => aiEditApiStyle.value === "anthropic-messages");
const selectedAiProviderPreset = computed(() => getAiProviderPresetOption(aiEditProviderPresetId.value));
const selectedAiPartnerPreset = computed(() => (isAiPartnerProviderPreset(selectedAiProviderPreset.value) ? selectedAiProviderPreset.value : null));
const selectedAiPartnerDescriptionHtml = computed(() => (selectedAiPartnerPreset.value ? formatAiInlineMarkdownFragment(t(selectedAiPartnerPreset.value.descriptionKey)) : ""));
const aiIsCcSwitchProvider = computed(() => aiEditProviderPresetId.value === CC_SWITCH_PROVIDER_ID);

const aiTesting = ref(false);
const aiTestResult = ref<"" | "success" | "error">("");
const aiTestError = ref("");
const aiTestLatency = ref<number | null>(null);
const aiTestErrorCopied = ref(false);
let aiTestRequestId = 0;
const aiTestErrorPresentation = computed(() => aiTestErrorPresentationOf(aiTestError.value, (key) => t(key)));
const aiTestErrorDisplay = computed(() => [aiTestErrorPresentation.value.summary, aiTestErrorPresentation.value.detail].filter(Boolean).join(" "));
const aiIsCodexCli = computed(() => aiEditProvider.value === "codex-cli");
const aiIsClaudeCodeCli = computed(() => aiEditProvider.value === "claude-code-cli");
const aiIsPiAgentCli = computed(() => aiEditProvider.value === "pi-agent-cli");
const aiIsOpenCodeCli = computed(() => aiEditProvider.value === "opencode-cli");
const aiIsCursorCli = computed(() => aiEditProvider.value === "cursor-cli");
const aiIsGrokCli = computed(() => aiEditProvider.value === "grok-cli");
const aiIsCodeBuddyCli = computed(() => aiEditProvider.value === "codebuddy-cli");
const aiIsQoderCli = computed(() => aiEditProvider.value === "qoder-cli");
const aiIsCliProvider = computed(() => CLI_AI_PROVIDERS.has(aiEditProvider.value));

const aiSupportsSkipTlsVerify = computed(() => aiEditProvider.value === "custom" || aiEditProvider.value === "openai-compatible" || aiEditProvider.value === "anthropic-compatible");
const aiCliProviderLabel = computed(() => selectedAiProviderPreset.value.label);
const aiCliCommandName = computed(() => {
  if (aiIsClaudeCodeCli.value) return "claude";
  if (aiIsPiAgentCli.value) return "pi";
  if (aiIsOpenCodeCli.value) return "opencode";
  if (aiIsCursorCli.value) return "agent";
  if (aiIsGrokCli.value) return "grok";
  if (aiIsCodeBuddyCli.value) return "codebuddy";
  if (aiIsQoderCli.value) return "qodercli";
  return "codex";
});
const aiCliLoginCommand = computed(() => {
  if (aiIsClaudeCodeCli.value) return "claude auth login";
  if (aiIsPiAgentCli.value) return "pi";
  if (aiIsOpenCodeCli.value) return "opencode auth login";
  if (aiIsCursorCli.value) return "agent login";
  if (aiIsGrokCli.value) return "grok login";
  if (aiIsCodeBuddyCli.value) return "codebuddy";
  if (aiIsQoderCli.value) return "qodercli login";
  return "codex login";
});
const aiEditCliPath = computed({
  get: () => {
    if (aiIsClaudeCodeCli.value) return aiEditClaudeCodeCliPath.value;
    if (aiIsPiAgentCli.value) return aiEditPiAgentCliPath.value;
    if (aiIsOpenCodeCli.value) return aiEditOpenCodeCliPath.value;
    if (aiIsCursorCli.value) return aiEditCursorCliPath.value;
    if (aiIsGrokCli.value) return aiEditGrokCliPath.value;
    if (aiIsCodeBuddyCli.value) return aiEditCodeBuddyCliPath.value;
    if (aiIsQoderCli.value) return aiEditQoderCliPath.value;
    return aiEditCodexCliPath.value;
  },
  set: (value: string) => {
    if (aiIsClaudeCodeCli.value) {
      aiEditClaudeCodeCliPath.value = value;
    } else if (aiIsPiAgentCli.value) {
      aiEditPiAgentCliPath.value = value;
    } else if (aiIsOpenCodeCli.value) {
      aiEditOpenCodeCliPath.value = value;
    } else if (aiIsCursorCli.value) {
      aiEditCursorCliPath.value = value;
    } else if (aiIsGrokCli.value) {
      aiEditGrokCliPath.value = value;
    } else if (aiIsCodeBuddyCli.value) {
      aiEditCodeBuddyCliPath.value = value;
    } else if (aiIsQoderCli.value) {
      aiEditQoderCliPath.value = value;
    } else {
      aiEditCodexCliPath.value = value;
    }
  },
});
const aiEditCliEnvRows = computed(() => {
  if (aiIsClaudeCodeCli.value) return aiEditClaudeCodeCliEnvRows.value;
  if (aiIsPiAgentCli.value) return aiEditPiAgentCliEnvRows.value;
  if (aiIsOpenCodeCli.value) return aiEditOpenCodeCliEnvRows.value;
  if (aiIsCursorCli.value) return aiEditCursorCliEnvRows.value;
  if (aiIsGrokCli.value) return aiEditGrokCliEnvRows.value;
  if (aiIsCodeBuddyCli.value) return aiEditCodeBuddyCliEnvRows.value;
  if (aiIsQoderCli.value) return aiEditQoderCliEnvRows.value;
  return aiEditCodexCliEnvRows.value;
});
watch(aiIsCliProvider, (isCliProvider) => {
  if (isCliProvider) void ensureCliMcpStatus();
});
const aiRequiresApiKey = computed(() => getAiConfigRequiresApiKey(aiEditProvider.value, aiEditEndpoint.value));
const aiUsesConfigurableAnthropicAuth = computed(() => aiEditProvider.value === "claude" || aiEditProvider.value === "anthropic-compatible" || (aiEditProvider.value === "custom" && aiAnthropicMessagesMode.value));
const aiUsesCompatibleAnthropicApi = computed(() => aiEditProvider.value === "anthropic-compatible" || (aiEditProvider.value === "custom" && aiAnthropicMessagesMode.value));
const aiSupportsAuthMethod = computed(() => aiUsesConfigurableAnthropicAuth.value);
const aiCredentialLabel = computed(() => (aiSupportsAuthMethod.value && aiEditAuthMethod.value === "bearer" ? "Auth Token" : "API Key"));
const aiCredentialPlaceholder = computed(() => {
  if (!aiRequiresApiKey.value) return "Optional";
  if (aiSupportsAuthMethod.value && aiEditAuthMethod.value === "bearer") return "ANTHROPIC_AUTH_TOKEN";
  return "";
});
const aiEndpointPlaceholder = computed(() => {
  if (aiUsesCompatibleAnthropicApi.value) {
    return "https://api.example.com/v1/messages";
  }
  if (aiEditProvider.value === "openai-compatible" || aiEditProvider.value === "custom") {
    return "https://api.example.com/v1";
  }
  return "https://api.openai.com/v1";
});
const aiEndpointHint = computed(() => {
  if (aiUsesCompatibleAnthropicApi.value) {
    return t("ai.anthropicMessagesHint");
  }
  if (aiEditProvider.value === "openai-compatible" || aiEditProvider.value === "custom") {
    return t("ai.openAiCompatibleEndpointHint");
  }
  return "";
});
const aiSupportsApiStyle = computed(() => !aiIsCliProvider.value && (aiEditProvider.value === "openai" || aiEditProvider.value === "openai-compatible" || aiEditProvider.value === "custom"));
const aiSupportsAnthropicApiStyle = computed(() => aiEditProvider.value === "custom");
const aiCliMcpNeedsInstall = computed(() => aiIsCliProvider.value && (!mcpStatus.value || !mcpStatus.value.installed));
const aiCliMcpCanInstall = computed(() => {
  const status = mcpStatus.value;
  return !mcpInstalling.value && !mcpUninstalling.value && !!status?.npm_available && (!status.installed || status.update_available);
});
const aiCliMcpActionLabel = computed(() => {
  if (!mcpStatus.value?.installed) return t("settings.mcpInstallButton");
  if (mcpStatus.value.update_available) return t("settings.mcpUpdateButton");
  return t("settings.mcpUpToDate");
});
const aiCliEnvError = computed(() => cliEnvValidationError());
const aiHeadersValidationError = computed(() => customHeadersValidationError());
const aiCliPathError = computed(() => {
  const path = aiEditCliPath.value.trim();
  const firstToken = path.split(/\s+/)[0] || "";
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(firstToken) ? t("ai.cliPathEnvError", { provider: aiCliProviderLabel.value }) : "";
});
const aiCliValidationError = computed(() => (aiIsCliProvider.value ? aiCliPathError.value || aiCliEnvError.value : ""));

function aiEnvRowsFromConfig(env: unknown): AiEnvRow[] {
  return Object.entries(normalizeAiEnv(env)).map(([key, value]) => ({
    id: uuid(),
    key,
    value,
  }));
}

function aiHeaderRowsFromConfig(headers: unknown): AiHeaderRow[] {
  return Object.entries(normalizeAiHeaders(headers)).map(([name, value]) => ({
    id: uuid(),
    name,
    value,
  }));
}

const AI_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const RESERVED_AI_HEADERS = new Set(["host", "content-length", "content-type", "connection", "transfer-encoding", "proxy-authorization"]);

function customHeadersFromRows(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const row of aiEditCustomHeaderRows.value) {
    const name = row.name.trim();
    if (name) result[name] = row.value;
  }
  return result;
}

function customHeadersValidationError(): string {
  const names = new Set<string>();
  for (const row of aiEditCustomHeaderRows.value) {
    const name = row.name.trim();
    if (!name && !row.value) continue;
    if (!AI_HEADER_NAME_RE.test(name)) return t("ai.customHeadersInvalidName", { name: row.name || "—" });
    const normalizedName = name.toLowerCase();
    if (RESERVED_AI_HEADERS.has(normalizedName)) return t("ai.customHeadersReserved", { name });
    if (names.has(normalizedName)) return t("ai.customHeadersDuplicate", { name });
    if (/\r|\n/.test(row.value)) return t("ai.customHeadersInvalidValue", { name });
    names.add(normalizedName);
  }
  return "";
}

function addAiCustomHeaderRow() {
  aiEditCustomHeaderRows.value.push({ id: uuid(), name: "", value: "" });
}

function removeAiCustomHeaderRow(id: string) {
  aiEditCustomHeaderRows.value = aiEditCustomHeaderRows.value.filter((row) => row.id !== id);
}

function cliEnvFromRows(rows = aiEditCliEnvRows.value): Record<string, string> {
  const result: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.toUpperCase().startsWith("DBX_MCP_")) continue;
    result[key] = row.value;
  }
  return result;
}

function cliEnvValidationError(): string {
  for (const row of aiEditCliEnvRows.value) {
    const key = row.key.trim();
    if (key && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return t("ai.cliEnvInvalidName", { name: key });
    const upper = key.toUpperCase();
    if (upper.startsWith("DBX_MCP_") || (aiIsPiAgentCli.value && upper.startsWith("DBX_PI_")) || (aiIsOpenCodeCli.value && OPENCODE_CONTROL_ENV.has(upper)) || (aiIsCursorCli.value && CURSOR_CONTROL_ENV.has(upper))) {
      return t("ai.cliEnvReservedName", { name: key });
    }
  }
  return "";
}

function addCliEnvRow() {
  aiEditCliEnvRows.value.push({ id: uuid(), key: "", value: "" });
}

function removeCliEnvRow(id: string) {
  if (aiIsClaudeCodeCli.value) {
    aiEditClaudeCodeCliEnvRows.value = aiEditClaudeCodeCliEnvRows.value.filter((row) => row.id !== id);
  } else if (aiIsPiAgentCli.value) {
    aiEditPiAgentCliEnvRows.value = aiEditPiAgentCliEnvRows.value.filter((row) => row.id !== id);
  } else if (aiIsOpenCodeCli.value) {
    aiEditOpenCodeCliEnvRows.value = aiEditOpenCodeCliEnvRows.value.filter((row) => row.id !== id);
  } else if (aiIsCursorCli.value) {
    aiEditCursorCliEnvRows.value = aiEditCursorCliEnvRows.value.filter((row) => row.id !== id);
  } else if (aiIsGrokCli.value) {
    aiEditGrokCliEnvRows.value = aiEditGrokCliEnvRows.value.filter((row) => row.id !== id);
  } else if (aiIsCodeBuddyCli.value) {
    aiEditCodeBuddyCliEnvRows.value = aiEditCodeBuddyCliEnvRows.value.filter((row) => row.id !== id);
  } else if (aiIsQoderCli.value) {
    aiEditQoderCliEnvRows.value = aiEditQoderCliEnvRows.value.filter((row) => row.id !== id);
  } else {
    aiEditCodexCliEnvRows.value = aiEditCodexCliEnvRows.value.filter((row) => row.id !== id);
  }
}

function currentAiEditConfig() {
  return {
    provider: aiEditProvider.value,
    apiKey: aiEditApiKey.value.trim(),
    authMethod: aiEditAuthMethod.value,
    endpoint: aiEditEndpoint.value,
    model: aiEditModel.value,
    models: aiEditLegacyModels.value.map((model) => ({
      ...model,
      supportedEffortLevels: model.supportedEffortLevels ? [...model.supportedEffortLevels] : undefined,
    })),
    apiStyle: aiEditApiStyle.value,
    customHeaders: customHeadersFromRows(),
    proxyEnabled: aiEditProxyEnabled.value,
    proxyUrl: aiEditProxyUrl.value,
    skipTlsVerify: aiSupportsSkipTlsVerify.value && aiEditSkipTlsVerify.value,
    enableThinking: aiEditEnableThinking.value,
    reasoningLevel: aiEditReasoningLevel.value,
    maxOutputTokens: aiEditMaxOutputTokens.value || undefined,
    contextWindow: aiEditContextWindow.value || undefined,
    codexCliPath: aiEditCodexCliPath.value.trim() || undefined,
    codexCliEnv: aiIsCodexCli.value ? cliEnvFromRows(aiEditCodexCliEnvRows.value) : {},
    claudeCodeCliPath: aiEditClaudeCodeCliPath.value.trim() || undefined,
    claudeCodeCliEnv: aiIsClaudeCodeCli.value ? cliEnvFromRows(aiEditClaudeCodeCliEnvRows.value) : {},
    piAgentCliPath: aiEditPiAgentCliPath.value.trim() || undefined,
    piAgentCliEnv: aiIsPiAgentCli.value ? cliEnvFromRows(aiEditPiAgentCliEnvRows.value) : {},
    opencodeCliPath: aiEditOpenCodeCliPath.value.trim() || undefined,
    opencodeCliEnv: aiIsOpenCodeCli.value ? cliEnvFromRows(aiEditOpenCodeCliEnvRows.value) : {},
    opencodeCliVersion: aiIsOpenCodeCli.value ? aiEditOpenCodeCliVersion.value || undefined : undefined,
    cursorCliPath: aiEditCursorCliPath.value.trim() || undefined,
    cursorCliEnv: aiIsCursorCli.value ? cliEnvFromRows(aiEditCursorCliEnvRows.value) : {},
    grokCliPath: aiEditGrokCliPath.value.trim() || undefined,
    grokCliEnv: aiIsGrokCli.value ? cliEnvFromRows(aiEditGrokCliEnvRows.value) : {},
    codebuddyCliPath: aiEditCodeBuddyCliPath.value.trim() || undefined,
    codebuddyCliEnv: aiIsCodeBuddyCli.value ? cliEnvFromRows(aiEditCodeBuddyCliEnvRows.value) : {},
    qoderCliPath: aiEditQoderCliPath.value.trim() || undefined,
    qoderCliEnv: aiIsQoderCli.value ? cliEnvFromRows(aiEditQoderCliEnvRows.value) : {},
  };
}

watch([settingsVisible, activeSettingsTab, aiConfigListMode, aiEditConfigId, () => JSON.stringify({ ...currentAiEditConfig(), model: "" })], () => {
  aiEditModelRequestId += 1;
  aiEditModelOptions.value = [];
  aiEditModelCatalogStatus.value = "idle";
});

async function aiOpenDefaultModelPicker(open: boolean) {
  if (!open || aiEditModelCatalogStatus.value === "loading" || aiEditModelCatalogStatus.value === "ready") return;
  if (!aiEditEndpoint.value.trim() || isAiConfigMissingRequiredApiKey(aiEditApiKey.value, aiRequiresApiKey.value) || aiHeadersValidationError.value) return;

  const requestId = ++aiEditModelRequestId;
  aiEditModelCatalogStatus.value = "loading";
  try {
    const models = await aiListModels(currentAiEditConfig());
    if (requestId !== aiEditModelRequestId) return;
    aiEditModelOptions.value = [...new Set(models.map((model) => model.id.trim()).filter(Boolean))];
    aiEditModelCatalogStatus.value = "ready";
  } catch {
    if (requestId === aiEditModelRequestId) aiEditModelCatalogStatus.value = "error";
  }
}

function syncAiEditState() {
  aiTestRequestId += 1;
  aiTesting.value = false;
  aiTestResult.value = "";
  aiTestError.value = "";
  aiTestLatency.value = null;
  aiTestErrorCopied.value = false;
}

function aiSelectProvider(presetId: string) {
  const preset = getAiProviderPresetOption(presetId);
  const provider = preset.provider;
  if (isWeb && (CLI_AI_PROVIDERS.has(provider) || presetId === CC_SWITCH_PROVIDER_ID)) return;
  if (presetId === aiEditProviderPresetId.value) return;

  syncAiEditState();

  // CC-SWITCH is a UI-only preset; installation is initiated by its action buttons.
  aiEditProviderPresetId.value = presetId;
  aiEditProvider.value = provider;
  aiEditApiKey.value = "";
  aiEditAuthMethod.value = preset.authMethod;
  aiEditEndpoint.value = getAiProviderPresetDefaultEndpoint(preset, locale.value);
  aiEditModel.value = preset.group === "partner" ? preset.model : "";
  aiEditLegacyModels.value = preset.group === "partner" ? [...(preset.models ?? [])] : [];
  aiEditApiStyle.value = preset.apiStyle;
  aiEditCustomHeaderRows.value = [];
  aiEditSkipTlsVerify.value = false;
  aiEditEnableThinking.value = true;
  aiEditReasoningLevel.value = "default";
  aiEditOpenCodeCliVersion.value = "auto";
  if (CLI_AI_PROVIDERS.has(provider)) void ensureCliMcpStatus();
}

function aiSelectApiStyle(style: AiApiStyle) {
  aiEditApiStyle.value = style;
  if (aiEditProvider.value === "custom") {
    aiEditAuthMethod.value = style === "anthropic-messages" ? "api-key" : "bearer";
  }
}

function aiEnterListMode() {
  aiConfigListMode.value = "list";
  aiEditConfigId.value = null;
}

function aiEnterEditMode(configId?: string) {
  syncAiEditState();
  aiConfigListMode.value = "edit";
  aiEditConfigId.value = configId || null;
  // 进入编辑即丢弃该行的列表测试结果：编辑期间结果必然过时，保存后需重测（#15467 评审）。

  if (configId) {
    const config = settingsStore.aiConfigs.find((c) => c.id === configId);
    if (config) {
      aiEditConfigName.value = config.name;
      aiEditProvider.value = config.provider;
      aiEditProviderPresetId.value = getAiProviderPresetId(config.provider, config.endpoint);
      aiEditApiKey.value = config.apiKey;
      aiEditAuthMethod.value = config.authMethod;
      aiEditEndpoint.value = config.endpoint;
      aiEditModel.value = config.model;
      aiEditLegacyModels.value = (config.models ?? []).map((model) => ({
        ...model,
        supportedEffortLevels: model.supportedEffortLevels ? [...model.supportedEffortLevels] : undefined,
      }));
      aiEditApiStyle.value = config.apiStyle;
      aiEditCustomHeaderRows.value = aiHeaderRowsFromConfig(config.customHeaders);
      aiEditProxyEnabled.value = config.proxyEnabled ?? false;
      aiEditProxyUrl.value = config.proxyUrl ?? "";
      aiEditSkipTlsVerify.value = config.skipTlsVerify ?? false;
      aiEditEnableThinking.value = config.enableThinking ?? true;
      aiEditReasoningLevel.value = config.reasoningLevel ?? "default";
      aiEditMaxOutputTokens.value = config.maxOutputTokens;
      aiEditContextWindow.value = config.contextWindow;
      aiEditCodexCliPath.value = config.codexCliPath ?? "";
      aiEditCodexCliEnvRows.value = aiEnvRowsFromConfig(config.codexCliEnv);
      aiEditClaudeCodeCliPath.value = config.claudeCodeCliPath ?? "";
      aiEditClaudeCodeCliEnvRows.value = aiEnvRowsFromConfig(config.claudeCodeCliEnv);
      aiEditPiAgentCliPath.value = config.piAgentCliPath ?? "";
      aiEditPiAgentCliEnvRows.value = aiEnvRowsFromConfig(config.piAgentCliEnv);
      aiEditOpenCodeCliPath.value = config.opencodeCliPath ?? "";
      aiEditOpenCodeCliEnvRows.value = aiEnvRowsFromConfig(config.opencodeCliEnv);
      aiEditOpenCodeCliVersion.value = config.opencodeCliVersion ?? "auto";
      aiEditCursorCliPath.value = config.cursorCliPath ?? "";
      aiEditCursorCliEnvRows.value = aiEnvRowsFromConfig(config.cursorCliEnv);
      aiEditGrokCliPath.value = config.grokCliPath ?? "";
      aiEditGrokCliEnvRows.value = aiEnvRowsFromConfig(config.grokCliEnv);
      aiEditCodeBuddyCliPath.value = config.codebuddyCliPath ?? "";
      aiEditCodeBuddyCliEnvRows.value = aiEnvRowsFromConfig(config.codebuddyCliEnv);
      aiEditQoderCliPath.value = config.qoderCliPath ?? "";
      aiEditQoderCliEnvRows.value = aiEnvRowsFromConfig(config.qoderCliEnv);
    }
  } else {
    aiEditConfigName.value = "";
    aiEditProvider.value = "claude";
    aiEditProviderPresetId.value = "claude";
    aiEditApiKey.value = "";
    aiEditAuthMethod.value = AI_PROVIDER_PRESETS["claude"].authMethod;
    aiEditEndpoint.value = AI_PROVIDER_PRESETS["claude"].endpoint;
    aiEditModel.value = "";
    aiEditLegacyModels.value = [];
    aiEditApiStyle.value = AI_PROVIDER_PRESETS["claude"].apiStyle;
    aiEditCustomHeaderRows.value = [];
    aiEditProxyEnabled.value = false;
    aiEditProxyUrl.value = "";
    aiEditSkipTlsVerify.value = false;
    aiEditEnableThinking.value = true;
    aiEditReasoningLevel.value = "default";
    aiEditMaxOutputTokens.value = undefined;
    aiEditContextWindow.value = undefined;
    aiEditCodexCliPath.value = "";
    aiEditCodexCliEnvRows.value = [];
    aiEditClaudeCodeCliPath.value = "";
    aiEditClaudeCodeCliEnvRows.value = [];
    aiEditPiAgentCliPath.value = "";
    aiEditPiAgentCliEnvRows.value = [];
    aiEditOpenCodeCliPath.value = "";
    aiEditOpenCodeCliEnvRows.value = [];
    aiEditOpenCodeCliVersion.value = "auto";
    aiEditCursorCliPath.value = "";
    aiEditCursorCliEnvRows.value = [];
    aiEditGrokCliPath.value = "";
    aiEditGrokCliEnvRows.value = [];
    aiEditCodeBuddyCliPath.value = "";
    aiEditCodeBuddyCliEnvRows.value = [];
    aiEditQoderCliPath.value = "";
    aiEditQoderCliEnvRows.value = [];
  }
}

async function applyPendingAiConfigDeepLinkDraft() {
  const requestId = props.aiConfigRequestId ?? 0;
  const draft = props.aiConfigDraft;
  if (!settingsVisible.value || !requestId || requestId === handledAiConfigRequestId || !draft) return;

  handledAiConfigRequestId = requestId;
  emit("ai-config-deep-link-handled");
  activeSettingsTab.value = "ai";
  aiEnterEditMode();
  aiEditConfigName.value = draft.name;
  aiEditProvider.value = draft.provider;
  aiEditProviderPresetId.value = getAiProviderPresetId(draft.provider, draft.endpoint);
  aiEditApiKey.value = "";
  aiEditAuthMethod.value = draft.authMethod;
  aiEditEndpoint.value = draft.endpoint;
  aiEditModel.value = draft.model;
  aiEditLegacyModels.value = [];
  aiEditApiStyle.value = draft.apiStyle;
  aiEditCustomHeaderRows.value = [];

  if (!draft.promptForClipboardApiKey) return;

  try {
    const result = await importClipboardApiKeyAfterConfirmation(async () => {
      const { ask } = await import("@tauri-apps/plugin-dialog");
      return ask(t("ai.deepLinkClipboardPrompt"), {
        title: t("ai.deepLinkClipboardTitle"),
        kind: "info",
      });
    }, readTextFromClipboard);
    if (result.kind === "accepted") aiEditApiKey.value = result.apiKey;
    else if (result.kind === "empty") toast(t("ai.deepLinkClipboardEmpty"), 4000);
    else if (result.kind === "invalid") toast(t("ai.deepLinkClipboardInvalid"), 4000);
  } catch (e: any) {
    toast(
      t("ai.deepLinkClipboardReadFailed", {
        message: e?.message || String(e),
      }),
      5000,
    );
  }
}

async function aiSaveConfig() {
  const validationResult: ConfigNameValidationResult = validateConfigName(aiEditConfigName.value, settingsStore.aiConfigs, aiEditConfigId.value || undefined);
  if (validationResult === "empty") {
    toast(t("ai.configNameEmpty"), 3000);
    return;
  }
  if (validationResult === "duplicate") {
    toast(t("ai.configNameExists", { name: aiEditConfigName.value }), 3000);
    return;
  }
  if (aiHeadersValidationError.value) {
    toast(aiHeadersValidationError.value, 3000);
    return;
  }
  if (!aiIsCliProvider.value && !aiEditEndpoint.value.trim()) {
    const raw = "[network] Endpoint is required";
    aiTestResult.value = "error";
    aiTestError.value = aiTestErrorText(raw);
    toast(aiTestErrorPresentationOf(raw, (key) => t(key)).summary || "Endpoint is required", 4000);
    return;
  }
  if (!aiIsCliProvider.value && isAiConfigMissingRequiredApiKey(aiEditApiKey.value, aiRequiresApiKey.value)) {
    aiTestLatency.value = null;
    aiTestErrorCopied.value = false;
    aiTestResult.value = "error";
    aiTestError.value = t("ai.apiKeyRequired");
    toast(t("ai.apiKeyRequired"), 3000);
    return;
  }

  const editConfig = currentAiEditConfig();
  const config: AiConfigItem = {
    id: aiEditConfigId.value || generateId(),
    name: aiEditConfigName.value,
    ...editConfig,
  };

  try {
    if (aiEditConfigId.value) {
      await settingsStore.updateAiConfigItem(aiEditConfigId.value, config);
    } else {
      await settingsStore.createAiConfig(config);
    }
    aiEnterListMode();
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  }
}

function aiDeleteConfig(id: string) {
  aiDeleteConfigId.value = id;
  aiDeleteConfirmOpen.value = true;
}

async function aiConfirmDeleteConfig() {
  if (aiDeleteConfigId.value) {
    try {
      await settingsStore.deleteAiConfig(aiDeleteConfigId.value);
    } catch (e: any) {
      toast(e?.message || String(e), 5000);
    }
  }
  aiDeleteConfirmOpen.value = false;
  aiDeleteConfigId.value = null;
}

async function aiSetDefaultConfig(id: string) {
  try {
    await settingsStore.setDefaultAiConfig(id);
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  }
}

function ccSwitchImportErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "ccSwitchNotInstalled") return t("ai.ccSwitchNotInstalled");
  if (message === "ccSwitchPluginNotInstalled") return t("ai.ccSwitchPluginNotInstalled");
  if (message === "ccSwitchInvalidDatabase") return t("ai.ccSwitchInvalidDatabase");
  if (message === "ccSwitchImportDesktopOnly") return t("ai.ccSwitchImportDesktopOnly");
  if (message.startsWith("ccSwitchHomeDirectoryFailed:")) return t("ai.ccSwitchHomeDirectoryFailed");
  if (message.startsWith("ccSwitchOpenFailed:")) return t("ai.ccSwitchOpenFailed");
  if (message.startsWith("ccSwitchReadFailed:")) return t("ai.ccSwitchReadFailed");
  return message;
}

function magpieImportErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "magpieNotInstalled") return t("ai.magpieNotInstalled");
  if (message === "magpieInvalidConfig") return t("ai.magpieInvalidConfig");
  if (message === "magpieReadFailed") return t("ai.magpieReadFailed");
  if (message === "ccSwitchPluginNotInstalled") return t("ai.ccSwitchPluginNotInstalled");
  if (message.startsWith("magpieConfigDirectoryFailed:")) return t("ai.magpieConfigDirectoryFailed");
  return message;
}

function aiImportModelSelectionValue(draft: AiImportDraft): string {
  return draft.defaultModel || AI_IMPORT_NO_DEFAULT_MODEL;
}

function aiSetImportDefaultModel(draft: AiImportDraft, value: string) {
  draft.defaultModel = value === AI_IMPORT_NO_DEFAULT_MODEL ? "" : value;
}

function aiToggleImportSelectionAll() {
  const selected = !aiImportAllSelected.value;
  for (const draft of aiImportDrafts.value) {
    if (draft.selectable) draft.selected = selected;
  }
}

function closeAiImportDialog() {
  if (aiImportSaving.value || aiImportRefreshing.value) return;
  aiImportDialogOpen.value = false;
  aiImportDrafts.value = [];
  aiImportSkipped.value = [];
  aiImportMeta.value = null;
}

function stageImportedAiConfigs(result: Awaited<ReturnType<typeof loadCcSwitchAiConfigs>>, sourceName: "CC-SWITCH" | "Magpie", noNewConfigsKey: AiImportMessageKey, successKey: AiImportMessageKey, partialKey: AiImportMessageKey, preserveSelection = false) {
  const previousDrafts = preserveSelection ? new Map(aiImportDrafts.value.map((draft) => [draft.config.id, draft] as const)) : null;
  const normalized = normalizeAiImportSourceConfigs(result.configs, sourceName);
  const prepared = prepareImportedAiConfigs(settingsStore.aiConfigs, normalized, sourceName);
  const preparedById = new Map(prepared.map((config) => [config.id, config]));
  aiImportDrafts.value = createAiImportDrafts(normalized, new Set(preparedById.keys())).map((draft) => {
    const config = preparedById.get(draft.config.id) ?? draft.config;
    const previous = previousDrafts?.get(draft.config.id);
    const nextDraft = {
      ...draft,
      config,
      selected: previous ? draft.selectable && previous.selected : draft.selected,
      defaultModel: draft.defaultModel,
    };
    if (previous && aiImportSelectableModels(nextDraft).some((model) => model.value === previous.defaultModel)) {
      nextDraft.defaultModel = previous.defaultModel;
    }
    return nextDraft;
  });
  aiImportSkipped.value = result.skipped;
  const sourceKey: AiImportSourceKey = sourceName === "Magpie" ? "magpie" : "cc-switch";
  aiImportSourceSummaries.value[sourceKey] = {
    status: "loaded",
    total: normalized.length + result.skipped.length,
    selected: aiImportDrafts.value.filter((draft) => draft.selectable && draft.selected).length,
    skipped: result.skipped.length,
  };
  aiImportMeta.value = { sourceName, noNewConfigsKey, successKey, partialKey };
  aiImportDialogOpen.value = true;
}

function aiImportSkippedReason(reason: string): string {
  const reasonKeys: Record<string, string> = {
    ccSwitchInvalidCodexConfig: "ai.aiImportReasonInvalidCodexConfig",
    ccSwitchInvalidProviderConfig: "ai.aiImportReasonInvalidProviderConfig",
    ccSwitchProviderNotConfigured: "ai.aiImportReasonProviderNotConfigured",
    ccSwitchUnsupportedProviderType: "ai.aiImportReasonUnsupportedProviderType",
    magpieNoCompatibleEndpoint: "ai.aiImportReasonNoCompatibleEndpoint",
    magpieProviderDisabled: "ai.aiImportReasonProviderDisabled",
    magpieProviderHasNoModels: "ai.aiImportReasonProviderHasNoModels",
    magpieProviderHidden: "ai.aiImportReasonProviderHidden",
    magpieProviderNotConfigured: "ai.aiImportReasonProviderNotConfigured",
  };
  const key = reasonKeys[reason];
  return key ? t(key) : reason;
}

async function confirmAiImportSelection() {
  const meta = aiImportMeta.value;
  const selected = selectedAiImportConfigs(aiImportDrafts.value);
  if (!meta || selected.length === 0) {
    toast(t("ai.aiImportNoSelection"), 4000);
    return;
  }

  aiImportSaving.value = true;
  const hadConfigs = settingsStore.aiConfigs.length > 0;
  try {
    for (const [index, config] of selected.entries()) {
      await settingsStore.createAiConfig({
        ...config,
        id: generateId(),
        isDefault: !hadConfigs && index === 0,
      });
    }
    toast(
      t(aiImportSkipped.value.length > 0 ? meta.partialKey : meta.successKey, {
        count: selected.length,
        skipped: aiImportSkipped.value.length,
      }),
      4000,
    );
    aiImportDialogOpen.value = false;
    aiImportDrafts.value = [];
    aiImportSkipped.value = [];
    aiImportMeta.value = null;
    await refreshAiImportSourceCounts();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), 5000);
  } finally {
    aiImportSaving.value = false;
  }
}

async function refreshAiImportSources() {
  const meta = aiImportMeta.value;
  if (!meta || aiImportSaving.value || aiImportRefreshing.value) return;
  aiImportRefreshing.value = true;
  try {
    const result = meta.sourceName === "Magpie" ? await loadMagpieAiConfigs() : await loadCcSwitchAiConfigs();
    stageImportedAiConfigs(result, meta.sourceName, meta.noNewConfigsKey, meta.successKey, meta.partialKey, true);
    toast(t("ai.aiImportRefreshed"), 2500);
  } catch (error) {
    toast(meta.sourceName === "Magpie" ? magpieImportErrorMessage(error) : ccSwitchImportErrorMessage(error), 5000);
  } finally {
    aiImportRefreshing.value = false;
  }
}

async function aiImportCcSwitchConfigs() {
  if (isWeb || aiConfigImporting.value) return;
  aiConfigImporting.value = true;
  aiConfigImportingSource.value = "cc-switch";
  try {
    const result = await loadCcSwitchAiConfigs();
    await stageImportedAiConfigs(result, "CC-SWITCH", "ai.ccSwitchNoNewConfigs", "ai.ccSwitchImportSuccess", "ai.ccSwitchImportPartial");
  } catch (error) {
    toast(ccSwitchImportErrorMessage(error), 5000);
  } finally {
    aiConfigImporting.value = false;
    aiConfigImportingSource.value = null;
  }
}

async function aiImportMagpieConfigs() {
  if (isWeb || aiConfigImporting.value) return;
  aiConfigImporting.value = true;
  aiConfigImportingSource.value = "magpie";
  try {
    const result = await loadMagpieAiConfigs();
    await stageImportedAiConfigs(result, "Magpie", "ai.magpieNoNewConfigs", "ai.magpieImportSuccess", "ai.magpieImportPartial");
  } catch (error) {
    toast(magpieImportErrorMessage(error), 5000);
  } finally {
    aiConfigImporting.value = false;
    aiConfigImportingSource.value = null;
  }
}

async function aiTestConn() {
  if (!aiIsCliProvider.value && !aiEditEndpoint.value.trim()) return;
  if (!aiIsCliProvider.value && isAiConfigMissingRequiredApiKey(aiEditApiKey.value, aiRequiresApiKey.value)) {
    aiTestLatency.value = null;
    aiTestErrorCopied.value = false;
    aiTestResult.value = "error";
    aiTestError.value = t("ai.apiKeyRequired");
    return;
  }
  if (aiHeadersValidationError.value) {
    aiTestResult.value = "error";
    aiTestError.value = aiHeadersValidationError.value;
    return;
  }
  if (aiCliValidationError.value) {
    aiTestResult.value = "error";
    aiTestError.value = aiCliValidationError.value;
    return;
  }
  aiTesting.value = true;
  aiTestResult.value = "";
  aiTestError.value = "";
  aiTestLatency.value = null;
  aiTestErrorCopied.value = false;
  const requestId = ++aiTestRequestId;
  const config = currentAiEditConfig();
  try {
    const result = await aiTestConnection(config);
    if (requestId !== aiTestRequestId || !isAiConnectionTestConfigCurrent(config, currentAiEditConfig())) return;
    aiTestLatency.value = result.latencyMs ?? null;
    aiTestResult.value = "success";
  } catch (e: any) {
    if (requestId !== aiTestRequestId || !isAiConnectionTestConfigCurrent(config, currentAiEditConfig())) return;
    aiTestResult.value = "error";
    aiTestError.value = aiTestErrorText(e);
  } finally {
    if (requestId === aiTestRequestId) aiTesting.value = false;
  }
}

/**
 * Renders a failed connection test.
 *
 * The provider tags its failures with a `[category]` prefix (auth, rateLimit,
 * serverError, …) so the user can tell *what to check*; the raw text alone
 * ("API error (HTTP 500: empty response body)") says nothing about whether the
 * key, the endpoint or the gateway is at fault (#15393). Structured backend
 * errors keep their existing translation.
 */
function aiTestErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const categorized = aiTestErrorPresentationOf(raw, (key) => t(key));
  if (categorized.summary) return `${categorized.summary}\n${categorized.detail}`;
  return translateBackendError(t, error);
}

async function copyAiTestError() {
  if (!aiTestError.value) return;
  await copyToClipboard(aiTestError.value);
  aiTestErrorCopied.value = true;
  window.setTimeout(() => {
    aiTestErrorCopied.value = false;
  }, 1500);
}

async function ensureCliMcpStatus() {
  if (isWeb || activeSettingsTab.value !== "ai" || !aiIsCliProvider.value || mcpStatus.value || mcpStatusLoading.value) return;
  await refreshMcpStatus();
}

// ---------- CodeMirror preview ----------
const previewRef = ref<HTMLDivElement>();
const previewView = shallowRef<EditorViewType | null>(null);

interface PreviewSqlDiagnostic {
  from: number;
  to: number;
  message: string;
}

function getPreviewCustomThemeColors(): CustomThemeColors | undefined {
  if (editTheme.value !== "custom") return undefined;
  const activeTheme = editCustomThemes.value.find((t) => t.id === editActiveCustomThemeId.value);
  return activeTheme?.colors;
}

const previewSettings = computed<{
  fontFamily: string;
  fontSize: number;
  theme: EditorTheme;
  appAppearance: AppThemeAppearance;
  appPalette: AppThemePalette;
  customColors?: CustomThemeColors;
  showStatementRunButtons: boolean;
  showLineNumbers: boolean;
  showCurrentStatementFrame: boolean;
}>(() => ({
  fontFamily: editFontFamily.value,
  fontSize: editFontSize.value,
  theme: editTheme.value,
  appAppearance: isDark.value ? "dark" : "light",
  appPalette: themePalette.value,
  customColors: getPreviewCustomThemeColors(),
  showStatementRunButtons: editShowStatementRunButtons.value,
  showLineNumbers: editShowLineNumbers.value,
  showCurrentStatementFrame: editShowCurrentStatementFrame.value,
}));

const previewFontStyle = computed<Record<string, string>>(() => ({
  [EDITOR_FONT_SIZE_CSS_VAR]: `${editFontSize.value}px`,
  [EDITOR_FONT_FAMILY_CSS_VAR]: editFontFamily.value,
  [SQL_EDITOR_LINE_HEIGHT_CSS_VAR]: String(editSqlLineHeight.value),
}));

const previewSqlNormal = `SELECT u.id, u.name
FROM users u
ORDER BY u.id LIMIT 5;

SELECT o.id, o.total
FROM orders o
WHERE o.total > 100;`;
const previewSqlWithSyntaxError = `SELECT u.id, u.name
FOM users u
ORDER BY u.id LIMIT 5;

SELECT o.id, o.total
FROM orders o
WHERE o.total > 100;`;

let fontThemeComp: import("@codemirror/state").Compartment | null = null;
let themeComp: import("@codemirror/state").Compartment | null = null;
let diagnosticComp: import("@codemirror/state").Compartment | null = null;
let previewRunGutterComp: import("@codemirror/state").Compartment | null = null;
let previewLineNumbersComp: import("@codemirror/state").Compartment | null = null;
let currentStatementFrameComp: import("@codemirror/state").Compartment | null = null;
let previewLineNumbersFactory: typeof import("@codemirror/view").lineNumbers | null = null;
let setPreviewDiagnosticsEffect: import("@codemirror/state").StateEffectType<PreviewSqlDiagnostic[]> | null = null;
let setPreviewRunHighlightEffect:
  | import("@codemirror/state").StateEffectType<{
      from: number;
      to: number;
    } | null>
  | null = null;
let editorViewModule: typeof import("@codemirror/view") | null = null;
let previewSqlDiagnostics: PreviewSqlDiagnostic[] = [];
let previewExecutableCache: ExecutableStatementRangeCache | null = null;
let previewRunHighlightRange: { from: number; to: number } | null = null;
let previewRunHighlightTimer: ReturnType<typeof setTimeout> | null = null;
let buildPreviewRunGutterExtension: () => import("@codemirror/state").Extension = () => [];

function currentPreviewSql(): string {
  return editSqlDiagnostics.value.full ? previewSqlWithSyntaxError : previewSqlNormal;
}

function previewDiagnosticsForSql(sql: string): PreviewSqlDiagnostic[] {
  if (!editSqlDiagnostics.value.full) return [];
  const from = sql.indexOf("FOM");
  return from >= 0 ? [{ from, to: from + 3, message: "Syntax error: expected FROM" }] : [];
}

function updatePreviewSqlDiagnostics() {
  const view = previewView.value;
  if (!view || !setPreviewDiagnosticsEffect) return;
  const nextSql = currentPreviewSql();
  const currentSql = view.state.doc.toString();
  previewSqlDiagnostics = previewDiagnosticsForSql(nextSql);
  const effects = setPreviewDiagnosticsEffect.of(previewSqlDiagnostics);
  if (currentSql === nextSql) {
    view.dispatch({ effects });
    return;
  }
  previewExecutableCache = null;
  view.dispatch({
    changes: { from: 0, to: currentSql.length, insert: nextSql },
    effects,
  });
}

function previewExecutableStatementRangeStartingAt(currentView: EditorViewType, lineFrom: number) {
  previewExecutableCache = executableStatementRangeCacheForDoc(previewExecutableCache, currentView.state.doc, "mysql");
  return executableStatementRangeStartingAt(previewExecutableCache, lineFrom);
}

function clearPreviewRunHighlight() {
  previewRunHighlightRange = null;
  if (previewView.value && setPreviewRunHighlightEffect) {
    previewView.value.dispatch({
      effects: setPreviewRunHighlightEffect.of(null),
    });
  }
}

function flashPreviewRunHighlight(range: { from: number; to: number }, event: Event) {
  previewRunHighlightRange = range;
  if (previewView.value && setPreviewRunHighlightEffect) {
    previewView.value.dispatch({
      effects: setPreviewRunHighlightEffect.of(range),
    });
  }
  if (event.target instanceof Element) {
    const marker = event.target.closest(".cm-run-statement-marker");
    marker?.classList.add("cm-run-statement-marker--executed");
    window.setTimeout(() => marker?.classList.remove("cm-run-statement-marker--executed"), 650);
  }
  if (previewRunHighlightTimer) clearTimeout(previewRunHighlightTimer);
  previewRunHighlightTimer = window.setTimeout(() => {
    previewRunHighlightTimer = null;
    clearPreviewRunHighlight();
  }, 650);
}

function handlePreviewRunGutterMouseDown(currentView: EditorViewType, line: { from: number; to: number }, event: Event): boolean {
  if (!(event instanceof MouseEvent) || event.button !== 0) return false;
  const statementRange = previewExecutableStatementRangeStartingAt(currentView, line.from);
  if (!statementRange) return false;
  event.preventDefault();
  event.stopPropagation();
  flashPreviewRunHighlight({ from: statementRange.from, to: statementRange.to }, event);
  currentView.focus();
  return true;
}

function buildPreviewCurrentStatementFrameExtension(viewModule: Pick<typeof import("@codemirror/view"), "EditorView" | "layer" | "RectangleMarker">, enabled: boolean) {
  if (!enabled) return [];
  const { EditorView } = viewModule;
  const frameTheme = EditorView.baseTheme({
    ".cm-db-currentStatementFrameLayer": {
      pointerEvents: "none",
    },
    ".cm-db-currentStatementFrame": {
      boxSizing: "border-box",
      border: "1px solid rgb(34 197 94 / 0.75)",
      borderRadius: "2px",
      pointerEvents: "none",
    },
  });
  const frameLayer = currentStatementFrameLayer({ layer: viewModule.layer, RectangleMarker: viewModule.RectangleMarker }, (view) => {
    if (view.state.selection.ranges.some((range) => !range.empty)) return null;
    const range = currentExecutableStatementRange(view.state.doc.toString(), view.state.selection.main.head, "mysql");
    if (!range) return null;
    return { from: range.from, to: previewCurrentStatementFrameTo(view, range) };
  });

  return [frameLayer, frameTheme];
}

function previewCurrentStatementFrameTo(view: import("@codemirror/view").EditorView, range: SqlTextRange): number {
  return currentStatementFrameRangeTo(view.state.doc, range);
}

function buildPreviewLineNumbersExtension(enabled: boolean) {
  return buildQueryEditorLineNumbersExtension(previewLineNumbersFactory, enabled, {
    domEventHandlers: {},
  });
}

watch(
  [previewSettings, editCustomThemes, editActiveCustomThemeId],
  async ([ss]) => {
    if (!previewView.value || !fontThemeComp || !themeComp || !previewLineNumbersComp || !editorViewModule) return;

    const currentPreviewView = previewView.value;
    const currentFontThemeComp = fontThemeComp;
    const currentThemeComp = themeComp;
    const currentPreviewLineNumbersComp = previewLineNumbersComp;
    const currentPreviewRunGutterComp = previewRunGutterComp;
    const currentPreviewStatementFrameComp = currentStatementFrameComp;
    const currentEditorViewModule = editorViewModule;

    const themeExt = await loadSqlEditorTheme(ss.theme, ss.appAppearance, ss.customColors, ss.appPalette);
    if (
      previewView.value !== currentPreviewView ||
      fontThemeComp !== currentFontThemeComp ||
      themeComp !== currentThemeComp ||
      previewLineNumbersComp !== currentPreviewLineNumbersComp ||
      previewRunGutterComp !== currentPreviewRunGutterComp ||
      currentStatementFrameComp !== currentPreviewStatementFrameComp ||
      editorViewModule !== currentEditorViewModule
    ) {
      return;
    }

    currentPreviewView.dispatch({
      effects: [
        currentThemeComp.reconfigure(themeExt),
        currentFontThemeComp.reconfigure(editorFontTheme(currentEditorViewModule.EditorView, ss.fontSize, ss.fontFamily)),
        currentPreviewLineNumbersComp.reconfigure(buildPreviewLineNumbersExtension(ss.showLineNumbers)),
        ...(currentPreviewRunGutterComp ? [currentPreviewRunGutterComp.reconfigure(buildPreviewRunGutterExtension())] : []),
        ...(currentPreviewStatementFrameComp ? [currentPreviewStatementFrameComp.reconfigure(buildPreviewCurrentStatementFrameExtension(currentEditorViewModule, ss.showCurrentStatementFrame))] : []),
      ],
    });
  },
  { deep: true },
);

watch([editFontFamily, editFontSize, editSqlLineHeight], () => previewView.value?.requestMeasure(), { flush: "post" });

watch(editSqlSemanticDiagnosticsMode, () => {
  updatePreviewSqlDiagnostics();
});

let previewInitialized = false;

function cleanupPreviewEditor() {
  previewView.value?.destroy();
  previewView.value = null;
  previewInitialized = false;
  fontThemeComp = null;
  themeComp = null;
  diagnosticComp = null;
  previewRunGutterComp = null;
  previewLineNumbersComp = null;
  currentStatementFrameComp = null;
  previewLineNumbersFactory = null;
  setPreviewDiagnosticsEffect = null;
  setPreviewRunHighlightEffect = null;
  editorViewModule = null;
  previewSqlDiagnostics = [];
  previewExecutableCache = null;
  previewRunHighlightRange = null;
  buildPreviewRunGutterExtension = () => [];
  if (previewRunHighlightTimer) {
    clearTimeout(previewRunHighlightTimer);
    previewRunHighlightTimer = null;
  }
}

watch(activeSettingsTab, (tab) => {
  if (tab !== "editor" && previewView.value) {
    cleanupPreviewEditor();
  }
});

watch(previewRef, async (el) => {
  if (!el) {
    cleanupPreviewEditor();
    return;
  }
  if (previewInitialized) return;
  previewInitialized = true;
  if (previewView.value) return;
  const previewHost = el;

  const [{ EditorView, Decoration, ViewPlugin, gutter, GutterMarker, layer, RectangleMarker, lineNumbers, highlightActiveLineGutter }, { EditorState, Compartment, StateEffect, StateField }, { sql, MySQL }, { basicSetup }] = await Promise.all([
    import("@codemirror/view"),
    import("@codemirror/state"),
    import("@codemirror/lang-sql"),
    import("codemirror"),
  ]);

  if (!previewInitialized || previewRef.value !== previewHost) return;

  editorViewModule = {
    Decoration,
    EditorView,
    ViewPlugin,
    layer,
    RectangleMarker,
  } as typeof import("@codemirror/view");
  previewLineNumbersFactory = lineNumbers;
  fontThemeComp = new Compartment();
  themeComp = new Compartment();
  diagnosticComp = new Compartment();
  previewRunGutterComp = new Compartment();
  previewLineNumbersComp = new Compartment();
  currentStatementFrameComp = new Compartment();
  setPreviewDiagnosticsEffect = StateEffect.define<PreviewSqlDiagnostic[]>();
  setPreviewRunHighlightEffect = StateEffect.define<{
    from: number;
    to: number;
  } | null>();
  previewSqlDiagnostics = previewDiagnosticsForSql(currentPreviewSql());

  const ss = previewSettings.value;
  const themeExt = await loadSqlEditorTheme(ss.theme, ss.appAppearance, ss.customColors, ss.appPalette);
  if (!previewInitialized || previewRef.value !== previewHost) return;
  const previewBasicSetup = (basicSetup as readonly import("@codemirror/state").Extension[]).slice(2);
  const diagnosticTheme = EditorView.baseTheme({
    ".cm-settings-preview-sql-error": {
      textDecoration: "underline wavy var(--destructive)",
      textUnderlineOffset: "3px",
    },
  });
  const buildPreviewDiagnosticExtension = () => {
    const diagnosticEffect = setPreviewDiagnosticsEffect;
    const buildDecorations = () =>
      Decoration.set(
        previewSqlDiagnostics.map((diagnostic) =>
          Decoration.mark({
            class: "cm-settings-preview-sql-error",
            attributes: { title: diagnostic.message },
          }).range(diagnostic.from, diagnostic.to),
        ),
        true,
      );

    const field = StateField.define({
      create: buildDecorations,
      update(value, transaction) {
        const diagnosticsChanged = !!diagnosticEffect && transaction.effects.some((effect) => effect.is(diagnosticEffect));
        return transaction.docChanged || diagnosticsChanged ? buildDecorations() : value;
      },
      provide: (field) => EditorView.decorations.from(field),
    });

    return [field, diagnosticTheme];
  };

  class PreviewRunStatementGutterMarker extends GutterMarker {
    toDOM() {
      return createRunStatementButtonDom(t("settings.previewStatementRunButton"));
    }
  }

  const previewRunMarker = new PreviewRunStatementGutterMarker();
  buildPreviewRunGutterExtension = () =>
    editShowStatementRunButtons.value
      ? gutter({
          class: "cm-run-statement-gutter",
          lineMarker(currentView, line) {
            return previewExecutableStatementRangeStartingAt(currentView, line.from) ? previewRunMarker : null;
          },
          domEventHandlers: {
            mousedown: handlePreviewRunGutterMouseDown,
          },
        })
      : [];

  const buildPreviewRunHighlightExtension = () => {
    const highlightEffect = setPreviewRunHighlightEffect;
    const buildDecorations = () =>
      previewRunHighlightRange
        ? Decoration.set(
            [
              Decoration.mark({
                class: "cm-settings-preview-run-highlight",
              }).range(previewRunHighlightRange.from, previewRunHighlightRange.to),
            ],
            true,
          )
        : Decoration.none;
    const field = StateField.define({
      create: buildDecorations,
      update(value, transaction) {
        const highlightChanged = !!highlightEffect && transaction.effects.some((effect) => effect.is(highlightEffect));
        return transaction.docChanged || highlightChanged ? buildDecorations() : value;
      },
      provide: (field) => EditorView.decorations.from(field),
    });
    return field;
  };

  const state = EditorState.create({
    doc: currentPreviewSql(),
    extensions: [
      previewLineNumbersComp.of(buildPreviewLineNumbersExtension(ss.showLineNumbers)),
      highlightActiveLineGutter(),
      previewBasicSetup,
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorView.contentAttributes.of({ tabindex: "0" }),
      sql({ dialect: MySQL }),
      themeComp.of(themeExt),
      fontThemeComp.of(editorFontTheme(EditorView, ss.fontSize, ss.fontFamily)),
      previewRunGutterComp.of(buildPreviewRunGutterExtension()),
      currentStatementFrameComp.of(buildPreviewCurrentStatementFrameExtension(editorViewModule, ss.showCurrentStatementFrame)),
      diagnosticComp.of(buildPreviewDiagnosticExtension()),
      buildPreviewRunHighlightExtension(),
    ],
  });

  previewView.value = new EditorView({ state, parent: previewHost });
});

watch(
  () => settingsVisible.value,
  (open) => {
    if (!open) cleanupPreviewEditor();
  },
);

onUnmounted(() => {
  if (mcpQueryTimeoutSaveTimer !== null) {
    clearTimeout(mcpQueryTimeoutSaveTimer);
    mcpQueryTimeoutSaveTimer = null;
  }
  mcpQueryTimeoutPendingValue = undefined;
  cleanupPreviewEditor();
  resetSettingsSearchState();
});
</script>

<template>
  <component :is="settingsRootComponent" v-bind="settingsRootProps" :class="settingsRootClass" @update:open="onSettingsRootOpenChange">
    <component :is="settingsContentComponent" :class="settingsContentClass">
      <DialogHeader>
        <component :is="settingsTitleComponent" class="flex items-center gap-2 text-base leading-none font-medium cn-font-heading">
          <Settings class="h-4 w-4" />
          {{ t("settings.title") }}
        </component>
      </DialogHeader>

      <div class="settings-layout flex min-h-0 flex-1 flex-col gap-3 overflow-visible lg:flex-row">
        <nav class="settingsCategoryNav settings-category-nav flex min-h-0 shrink-0 gap-1 overflow-x-auto border-b pb-3 lg:w-52 lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto lg:border-b-0 lg:border-r lg:pb-0 lg:pr-3">
          <button v-for="category in settingsCategoryNav" :key="category.value" type="button" :class="settingsCategoryButton(category.value)" @click="onSettingsCategoryClick(category.value)">
            <span class="inline-flex items-center gap-1.5">
              <span>{{ category.label }}</span>
              <span v-show="showMaskingUnsavedDot(category.value)" class="size-1.5 shrink-0 rounded-full" :class="maskingUnsavedDotClass()" :title="t('settings.mcpMasking.unsavedBadge')" data-data-masking-nav-unsaved-dot />
            </span>
          </button>
        </nav>

        <div class="min-w-0 min-h-0 flex-1 overflow-visible pl-1 pr-0 flex flex-col">
          <div class="shrink-0 px-2 pt-1 pb-3">
            <div ref="settingsSearchInputContainerRef" class="relative">
              <Search class="pointer-events-none absolute top-1/2 left-4 z-10 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                data-settings-global-search
                v-model="settingsSearchQuery"
                type="search"
                autocomplete="off"
                role="combobox"
                :aria-label="t('settings.searchSettings')"
                :aria-expanded="settingsSearchVisible ? 'true' : 'false'"
                aria-controls="settings-search-results"
                :aria-activedescendant="settingsSearchVisible && settingsSearchResults.length ? `settings-search-result-${settingsSearchResults[settingsSearchActiveIndex]?.id}` : undefined"
                :placeholder="t('settings.searchSettings')"
                class="h-11 w-full rounded-xl border-border bg-muted/30 pr-10 pl-11 text-sm shadow-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:border-primary focus-visible:bg-background"
                @focus="settingsSearchOpen = Boolean(settingsSearchQuery.trim())"
                @keydown="onSettingsSearchKeydown"
              />
              <button v-if="settingsSearchQuery" type="button" class="absolute top-1/2 right-2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground" :aria-label="t('settings.clearSettingsSearch')" @click="exitSettingsSearch">
                <X class="h-4 w-4" />
              </button>
            </div>
          </div>
          <div v-if="activeSettingsTab === 'editor' && !settingsSearchVisible" class="settings-editor-live-preview min-h-0 shrink overflow-hidden px-1 pr-2" data-editor-live-preview>
            <div class="space-y-2 py-2">
              <Label>{{ t("settings.preview") }}</Label>
              <div class="settings-editor-live-preview-surface rounded-md border max-w-full" :class="editTheme === 'vscode-light' || editTheme === 'duotone-light' || editTheme === 'xcode' ? 'border-border' : 'border-border/50'">
                <div ref="previewRef" :style="{ minWidth: '100%', ...previewFontStyle }" />
              </div>
              <p v-if="editSqlDiagnostics.full" class="text-xs text-muted-foreground">
                {{ t("settings.previewSyntaxErrorHint") }}
              </p>
            </div>
          </div>
          <div v-if="settingsSearchVisible" id="settings-search-results" role="listbox" :aria-label="t('settings.searchSettingsResults')" class="min-h-0 flex-1 overflow-y-auto px-1 pr-2">
            <div class="mx-auto w-full max-w-3xl pb-4">
              <button type="button" class="mb-4 inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground" @click="exitSettingsSearch">
                <ArrowLeft class="h-4 w-4" />
                {{ t("settings.exitSettingsSearch") }}
              </button>
              <div v-if="settingsSearchResults.length === 0" class="rounded-xl border border-dashed px-4 py-12 text-center text-sm text-muted-foreground">
                {{ t("settings.searchSettingsNoResults") }}
              </div>
              <div v-for="group in settingsSearchResultGroups" :key="group.category" class="mb-6 last:mb-0">
                <div class="mb-2 flex items-center gap-2 px-1 text-sm font-medium text-muted-foreground">
                  <span class="flex h-7 w-7 items-center justify-center rounded-md border bg-muted/40">
                    <Settings class="h-4 w-4" />
                  </span>
                  {{ group.categoryLabel }}
                </div>
                <div class="overflow-hidden rounded-xl border bg-card p-1 shadow-sm">
                  <button
                    v-for="result in group.results"
                    :id="`settings-search-result-${result.id}`"
                    :key="result.id"
                    type="button"
                    role="option"
                    :aria-selected="result.id === settingsSearchResults[settingsSearchActiveIndex]?.id"
                    :class="['flex w-full flex-col gap-1 rounded-lg px-3 py-3 text-left outline-none transition-colors sm:px-4', result.id === settingsSearchResults[settingsSearchActiveIndex]?.id ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/70']"
                    @mousedown.prevent
                    @click="void selectSettingsSearchResult(result)"
                  >
                    <span class="text-sm font-medium">{{ result.title }}</span>
                    <span v-if="result.description" class="line-clamp-2 text-xs text-muted-foreground">{{ result.description }}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div v-else ref="settingsContentScrollRef" class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-1 pr-6 -mr-4">
            <section v-if="activeSettingsTab === 'editor'" data-settings-search-id="editor" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('editor')]">
              <div class="grid gap-4 md:grid-cols-[1fr_auto]">
                <!-- Font Family -->
                <div class="space-y-2 min-w-0">
                  <Label>{{ t("settings.fontFamily") }}</Label>
                  <SearchableSelect
                    :model-value="editFontFamily"
                    :options="systemFontOptions"
                    :placeholder="t('settings.selectFont')"
                    :search-placeholder="t('settings.searchFontStack')"
                    :empty-text="t('settings.noFontsFound')"
                    :loading-text="t('settings.loadingFonts')"
                    allow-custom
                    :display-name="displayFontFamily"
                    :normalize-custom="normalizeCustomFontFamilyInput"
                    :trigger-class="fontSearchTriggerClass"
                    :trigger-icon-class="fontSearchTriggerIconClass"
                    content-class="w-[var(--reka-popover-trigger-width)] min-w-[260px]"
                    @update:model-value="onFontFamilyChange"
                    @update:open="(open: boolean) => open && loadSystemFontOptions()"
                  >
                    <template #trigger-label="{ label, loading }">
                      <span class="truncate" :style="{ fontFamily: editFontFamily }">
                        {{ loading ? t("settings.loadingFonts") : label }}
                      </span>
                    </template>
                    <template #option-label="{ option, label }">
                      <span class="truncate" :style="fontOptionStyle(option)">{{ label }}</span>
                    </template>
                    <template #custom-option-label="{ value }">
                      <span class="truncate" :style="{ fontFamily: value }">
                        {{
                          t("settings.useCustomFont", {
                            font: readableFontFamily(value),
                          })
                        }}
                      </span>
                    </template>
                  </SearchableSelect>
                </div>

                <!-- Theme + Custom Theme Button -->
                <div data-settings-search-id="editor-theme" class="flex gap-2 items-end">
                  <div class="space-y-2">
                    <Label>{{ t("settings.theme") }}</Label>
                    <Select :model-value="themeSelectValue" @update:model-value="onThemeChange">
                      <SelectTrigger class="min-w-[80px] max-w-[200px]">
                        <SelectValue :placeholder="t('settings.selectTheme')" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem v-for="theme in themeSelectOptions" :key="theme.value" :value="theme.value">
                          <div class="flex items-center gap-2">
                            <span class="h-3 w-3 rounded-full border" :class="theme.dark ? 'bg-foreground border-foreground/20' : 'bg-muted-foreground/30 border-muted-foreground/40'" />
                            {{ theme.label }}
                          </div>
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <Button v-if="editTheme === 'custom'" variant="outline" class="h-9 w-auto px-4" @click="showThemeCustomizer = true">
                    <Settings class="mr-2 h-4 w-4" />
                    {{ t("settings.customThemeConfigure") }}
                  </Button>
                </div>
              </div>

              <!-- Font Size -->
              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <Label>{{ t("settings.fontSize") }}</Label>
                  <span class="text-xs text-muted-foreground tabular-nums">{{ editFontSize }}px</span>
                </div>
                <input type="range" min="10" max="24" step="1" :value="editFontSize" @input="editFontSize = Number(($event.target as HTMLInputElement).value)" class="w-full accent-primary" />
                <div class="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>10px</span>
                  <span class="flex-1 border-b border-dashed border-muted-foreground/30" />
                  <span>24px</span>
                </div>
              </div>

              <div data-settings-search-id="editor-line-height" :class="['space-y-2', settingsSearchTargetClass('editor-line-height')]">
                <div class="flex items-center justify-between">
                  <Label for="sql-editor-line-height">{{ t("settings.sqlLineHeight") }}</Label>
                  <span class="text-xs text-muted-foreground tabular-nums">{{ editSqlLineHeight }}×</span>
                </div>
                <input id="sql-editor-line-height" v-model.number="editSqlLineHeight" type="range" :min="MIN_SQL_EDITOR_LINE_HEIGHT" :max="MAX_SQL_EDITOR_LINE_HEIGHT" step="0.1" class="w-full accent-primary" />
              </div>

              <div class="grid grid-cols-2 gap-2 lg:grid-cols-4" data-editor-preview-controls>
                <div class="settings-item flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/20 px-2 py-1.5">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label for="editor-show-statement-run-buttons" class="truncate text-xs">{{ t("settings.showStatementRunButtons") }}</Label>
                    <HelpTooltip :label="t('settings.showStatementRunButtons')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      {{ t("settings.showStatementRunButtonsDescription") }}
                    </HelpTooltip>
                  </div>
                  <Switch id="editor-show-statement-run-buttons" v-model="editShowStatementRunButtons" size="sm" />
                </div>

                <div class="settings-item flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/20 px-2 py-1.5">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label for="editor-show-line-numbers" class="truncate text-xs">{{ t("settings.showLineNumbers") }}</Label>
                    <HelpTooltip :label="t('settings.showLineNumbers')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      {{ t("settings.showLineNumbersDescription") }}
                    </HelpTooltip>
                  </div>
                  <Switch id="editor-show-line-numbers" v-model="editShowLineNumbers" size="sm" />
                </div>

                <div class="settings-item flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/20 px-2 py-1.5">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label for="editor-show-statement-end-fold-markers" class="truncate text-xs">{{ t("settings.showStatementEndFoldMarkers") }}</Label>
                    <HelpTooltip :label="t('settings.showStatementEndFoldMarkers')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      {{ t("settings.showStatementEndFoldMarkersDescription") }}
                    </HelpTooltip>
                  </div>
                  <Switch id="editor-show-statement-end-fold-markers" v-model="editShowStatementEndFoldMarkers" size="sm" />
                </div>

                <div class="settings-item flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/20 px-2 py-1.5">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label for="editor-show-current-statement-frame" class="truncate text-xs">{{ t("settings.showCurrentStatementFrame") }}</Label>
                    <HelpTooltip :label="t('settings.showCurrentStatementFrame')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      {{ t("settings.showCurrentStatementFrameDescription") }}
                    </HelpTooltip>
                  </div>
                  <Switch id="editor-show-current-statement-frame" v-model="editShowCurrentStatementFrame" size="sm" />
                </div>

                <div class="settings-item flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/20 px-2 py-1.5">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label for="editor-sql-semantic-diagnostics" class="truncate text-xs">{{ t("settings.sqlSemanticDiagnosticsEnabled") }}</Label>
                    <HelpTooltip :label="t('settings.sqlSemanticDiagnosticsEnabled')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      {{ t("settings.sqlSemanticDiagnosticsEnabledDescription") }}
                    </HelpTooltip>
                  </div>
                  <Switch id="editor-sql-semantic-diagnostics" :model-value="editSqlDiagnostics.active" size="sm" @update:model-value="onSqlSemanticDiagnosticsEnabledChange" />
                </div>

                <div class="settings-item flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/20 px-2 py-1.5">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label for="editor-show-table-ddl-hover-preview" class="truncate text-xs">{{ t("settings.showTableDdlHoverPreview") }}</Label>
                    <HelpTooltip :label="t('settings.showTableDdlHoverPreview')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      {{ t("settings.showTableDdlHoverPreviewDescription") }}
                    </HelpTooltip>
                  </div>
                  <Switch id="editor-show-table-ddl-hover-preview" v-model="editShowTableDdlHoverPreview" size="sm" />
                </div>
              </div>

              <Separator />

              <div class="grid gap-4 md:grid-cols-2" data-editor-execution-settings>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-execute-mode>
                  <div class="min-w-0 space-y-1">
                    <Label>{{ executeModeLabel }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ executeModeDescription }}
                    </p>
                  </div>
                  <Select :model-value="editExecuteMode" @update:model-value="onExecuteModeChange">
                    <SelectTrigger class="h-8 w-48 shrink-0">
                      <SelectValue :placeholder="executeModeLabel" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{{ t("settings.executeModeAll") }}</SelectItem>
                      <SelectItem value="current">{{ t("settings.executeModeCurrent") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-table-hover-lookup-mode>
                  <div class="min-w-0 space-y-1">
                    <Label>{{ t("settings.tableHoverLookupMode") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ tableHoverLookupModeDescription }}
                    </p>
                  </div>
                  <Select :model-value="editTableHoverLookupMode" @update:model-value="onTableHoverLookupModeChange">
                    <SelectTrigger class="h-8 w-48 shrink-0">
                      <SelectValue :placeholder="t('settings.tableHoverLookupMode')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="current">{{ t("settings.tableHoverLookupModeCurrent") }}</SelectItem>
                      <SelectItem value="fallback">{{ t("settings.tableHoverLookupModeFallback") }}</SelectItem>
                      <SelectItem value="always">{{ t("settings.tableHoverLookupModeAlways") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-default-transaction-mode>
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-default-transaction-mode">{{ t("settings.defaultTransactionMode") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.defaultTransactionModeDescription") }}
                    </p>
                  </div>
                  <Select :model-value="editDefaultTransactionMode" @update:model-value="onDefaultTransactionModeChange">
                    <SelectTrigger id="editor-default-transaction-mode" class="h-8 w-48 shrink-0">
                      <SelectValue :placeholder="t('settings.defaultTransactionMode')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">{{ t("settings.defaultTransactionModeAuto") }}</SelectItem>
                      <SelectItem value="manual">{{ t("settings.defaultTransactionModeManual") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-keep-explicit-transaction>
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-keep-explicit-transaction">{{ t("settings.keepExplicitTransactionInAutoCommit") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.keepExplicitTransactionInAutoCommitDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-keep-explicit-transaction" v-model="editKeepExplicitTransactionInAutoCommit" class="mt-0.5 shrink-0" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2" :class="{ 'opacity-50': editExecuteMode !== 'current' }">
                  <div class="space-y-1">
                    <Label for="editor-execute-all-on-blank-line">{{ t("settings.executeAllOnBlankLine") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.executeAllOnBlankLineDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-execute-all-on-blank-line" v-model="editExecuteAllOnBlankLine" :disabled="editExecuteMode !== 'current'" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-show-execution-target-picker">{{ t("settings.showExecutionTargetPicker") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showExecutionTargetPickerDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-show-execution-target-picker" v-model="editShowExecutionTargetPicker" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-locate-cursor-on-gutter-execute">{{ t("settings.locateCursorOnGutterExecute") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.locateCursorOnGutterExecuteDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-locate-cursor-on-gutter-execute" v-model="editLocateCursorOnGutterExecute" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-notify-slow-query-completion">{{ t("settings.notifySlowQueryCompletion") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.notifySlowQueryCompletionDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-notify-slow-query-completion" v-model="editNotifySlowQueryCompletion" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-continue-on-error">{{ t("settings.continueOnErrorOnBatch") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.continueOnErrorOnBatchDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-continue-on-error" v-model="editContinueOnErrorOnBatch" class="mt-0.5" />
                </div>

                <!-- 全局连接超时（秒）：连接编辑对话框「全局」档读取的就是这个值（#13233） -->
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-global-connect-timeout>
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-global-connect-timeout">{{ t("connection.connectTimeout") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("connection.globalConnectTimeoutHint") }}
                    </p>
                  </div>
                  <Input id="editor-global-connect-timeout" v-model.number="editGlobalConnectTimeoutSecs" type="number" min="1" :max="MAX_CONNECT_TIMEOUT_SECS" step="1" class="h-8 w-24 shrink-0 text-right" />
                </div>

                <!-- 全局查询超时（秒）：0 表示不限制，与连接编辑对话框「全局」档口径一致（#13233） -->
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-global-query-timeout>
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-global-query-timeout">{{ t("connection.queryTimeout") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("connection.globalQueryTimeoutHint") }}
                    </p>
                  </div>
                  <Input id="editor-global-query-timeout" v-model.number="editGlobalQueryTimeoutSecs" type="number" min="0" :max="MAX_QUERY_TIMEOUT_SECS" step="1" class="h-8 w-24 shrink-0 text-right" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-global-write-timeout>
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-global-write-timeout">{{ t("connection.writeTimeout") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("connection.globalWriteTimeoutHint") }}
                    </p>
                  </div>
                  <Input id="editor-global-write-timeout" v-model.number="editGlobalWriteTimeoutSecs" type="number" min="0" :max="MAX_QUERY_TIMEOUT_SECS" step="1" class="h-8 w-24 shrink-0 text-right" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-global-idle-disconnect>
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-global-idle-disconnect">{{ t("connection.idleDisconnect") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("connection.globalIdleDisconnectHint") }}
                    </p>
                  </div>
                  <Input id="editor-global-idle-disconnect" v-model.number="editGlobalIdleDisconnectSecs" type="number" min="0" :max="MAX_IDLE_DISCONNECT_SECS" step="1" class="h-8 w-24 shrink-0 text-right" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2" data-editor-global-keepalive-interval>
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-global-keepalive-interval">{{ t("connection.keepaliveInterval") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("connection.globalKeepaliveIntervalHint") }}
                    </p>
                  </div>
                  <Input id="editor-global-keepalive-interval" v-model.number="editGlobalKeepaliveIntervalSecs" type="number" min="0" :max="MAX_KEEPALIVE_INTERVAL_SECS" step="1" class="h-8 w-24 shrink-0 text-right" />
                </div>
              </div>

              <Separator />

              <div class="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" data-editor-sql-completion-settings>
                <div class="settings-item flex items-start justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2" data-editor-completion-trigger-mode>
                  <div class="min-w-0 space-y-1">
                    <Label>{{ t("settings.completionTriggerMode") }}</Label>
                    <p class="text-xs leading-tight text-muted-foreground">
                      {{ completionTriggerModeDescription }}
                    </p>
                  </div>
                  <Select :model-value="editCompletionTriggerMode" @update:model-value="onCompletionTriggerModeChange">
                    <SelectTrigger class="h-8 w-44 shrink-0">
                      <SelectValue :placeholder="t('settings.completionTriggerMode')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="manual">{{ t("settings.completionTriggerModeManual") }}</SelectItem>
                      <SelectItem value="require-prefix">{{ t("settings.completionTriggerModeRequirePrefix") }}</SelectItem>
                      <SelectItem value="positional">{{ t("settings.completionTriggerModePositional") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-start justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2" data-editor-completion-match-mode>
                  <div class="min-w-0 space-y-1">
                    <Label>{{ t("settings.completionMatchMode") }}</Label>
                    <p class="text-xs leading-tight text-muted-foreground">
                      {{ completionMatchModeDescription }}
                    </p>
                  </div>
                  <Select :model-value="editCompletionMatchMode" @update:model-value="onCompletionMatchModeChange">
                    <SelectTrigger class="h-8 w-44 shrink-0">
                      <SelectValue :placeholder="t('settings.completionMatchMode')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="contains">{{ t("settings.completionMatchModeContains") }}</SelectItem>
                      <SelectItem value="fuzzy">{{ t("settings.completionMatchModeFuzzy") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="space-y-2 md:col-span-2" data-editor-excluded-completion-items>
                  <Label for="editor-excluded-completion-items">{{ t("settings.excludedCompletionItems") }}</Label>
                  <textarea
                    id="editor-excluded-completion-items"
                    v-model="editExcludedCompletionItems"
                    class="min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    :placeholder="t('settings.excludedCompletionItemsPlaceholder')"
                  />
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.excludedCompletionItemsDescription") }}
                  </p>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-select-first-completion-on-open">{{ t("settings.selectFirstCompletionOnOpen") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.selectFirstCompletionOnOpenDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-select-first-completion-on-open" v-model="editSelectFirstCompletionOnOpen" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-completion-auto-activation-delay">{{ t("settings.completionAutoActivationDelay") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.completionAutoActivationDelayDescription") }}
                    </p>
                  </div>
                  <Input
                    id="editor-completion-auto-activation-delay"
                    type="number"
                    inputmode="numeric"
                    class="h-7 w-24 px-2 text-left text-xs tabular-nums"
                    :min="MIN_COMPLETION_AUTO_ACTIVATION_DELAY_MS"
                    :max="MAX_COMPLETION_AUTO_ACTIVATION_DELAY_MS"
                    v-model="editCompletionAutoActivationDelayMs"
                    @blur="commitCompletionAutoActivationDelayInput"
                  />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-auto-close-brackets">{{ t("settings.autoCloseBrackets") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.autoCloseBracketsDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-auto-close-brackets" v-model="editAutoCloseBrackets" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-restore-sql-from-source-paste">{{ t("settings.restoreSqlFromSourcePaste") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.restoreSqlFromSourcePasteDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-restore-sql-from-source-paste" v-model="editRestoreSqlFromSourcePasteEnabled" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-insert-space-after-completion">{{ t("settings.insertSpaceAfterCompletion") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.insertSpaceAfterCompletionDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-insert-space-after-completion" v-model="editInsertSpaceAfterCompletion" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-snippet-completion-single-line">{{ t("settings.snippetCompletionSingleLine") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.snippetCompletionSingleLineDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-snippet-completion-single-line" v-model="editSnippetCompletionSingleLine" class="mt-0.5" />
                </div>

                <div v-if="showSqlServerSpaceConfirmsCompletion" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-sqlserver-space-confirms-completion">{{ t("settings.sqlServerSpaceConfirmsCompletion") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.sqlServerSpaceConfirmsCompletionDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-sqlserver-space-confirms-completion" v-model="editSqlServerSpaceConfirmsCompletion" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-function-completion-include-params">{{ t("settings.functionCompletionIncludeParams") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.functionCompletionIncludeParamsDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-function-completion-include-params" v-model="editFunctionCompletionIncludeParams" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-sequence-completion-enabled">{{ t("settings.sequenceCompletionEnabled") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.sequenceCompletionEnabledDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-sequence-completion-enabled" v-model="editSequenceCompletionEnabled" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-sort-completion-columns-alphabetically">{{ t("settings.sortCompletionColumnsAlphabetically") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.sortCompletionColumnsAlphabeticallyDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-sort-completion-columns-alphabetically" v-model="editSortCompletionColumnsAlphabetically" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-auto-alias-tables">{{ t("settings.autoAliasTables") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.autoAliasTablesDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-auto-alias-tables" v-model="editAutoAliasTables" class="mt-0.5" />
                </div>

                <div class="settings-item flex flex-wrap items-start justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="min-w-0 flex-1 space-y-1">
                    <Label for="editor-preferred-table-alias">{{ t("settings.preferredTableAlias") }}</Label>
                    <p id="editor-preferred-table-alias-help" class="text-xs text-muted-foreground">{{ t("settings.preferredTableAliasDescription") }}</p>
                    <p v-if="preferredTableAliasInvalid" id="editor-preferred-table-alias-error" class="text-xs text-destructive">{{ t("settings.preferredTableAliasInvalid") }}</p>
                  </div>
                  <Input id="editor-preferred-table-alias" v-model="editPreferredTableAlias" :aria-invalid="preferredTableAliasInvalid" :aria-describedby="preferredTableAliasInvalid ? 'editor-preferred-table-alias-error' : 'editor-preferred-table-alias-help'" class="h-8 w-36" placeholder="T" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-qualify-column-completions">{{ t("settings.qualifyColumnCompletions") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.qualifyColumnCompletionsDescription") }}</p>
                  </div>
                  <Switch id="editor-qualify-column-completions" v-model="editQualifyColumnCompletions" class="mt-0.5" />
                </div>

                <div data-settings-search-id="editor-batch-column-selection" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-batch-column-selection-enabled">{{ t("settings.batchColumnSelectionEnabled") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.batchColumnSelectionEnabledDescription") }}</p>
                  </div>
                  <Switch id="editor-batch-column-selection-enabled" v-model="editBatchColumnSelectionEnabled" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-batch-column-selection-include-comments">{{ t("settings.batchColumnSelectionIncludeComments") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.batchColumnSelectionIncludeCommentsDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-batch-column-selection-include-comments" v-model="editBatchColumnSelectionIncludeComments" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-start justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2" data-editor-table-completion-schema-qualification>
                  <div class="min-w-0 space-y-1">
                    <Label>{{ t("settings.tableCompletionSchemaQualification") }}</Label>
                    <p class="text-xs leading-tight text-muted-foreground">
                      {{ tableCompletionSchemaQualificationDescription }}
                    </p>
                  </div>
                  <Select :model-value="editTableCompletionSchemaQualification" @update:model-value="onTableCompletionSchemaQualificationChange">
                    <SelectTrigger class="h-8 w-44 shrink-0">
                      <SelectValue :placeholder="t('settings.tableCompletionSchemaQualification')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="never">{{ t("settings.tableCompletionSchemaQualificationNever") }}</SelectItem>
                      <SelectItem value="collision">{{ t("settings.tableCompletionSchemaQualificationCollision") }}</SelectItem>
                      <SelectItem value="always">{{ t("settings.tableCompletionSchemaQualificationAlways") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <Separator />

              <div class="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" data-editor-other-settings>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-show-insert-value-hints">{{ t("settings.showInsertValueHints") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showInsertValueHintsDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-show-insert-value-hints" v-model="editShowInsertValueHints" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-show-connection-group-path">{{ t("settings.showConnectionGroupPath") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showConnectionGroupPathDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-show-connection-group-path" v-model="editShowConnectionGroupPath" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-show-whitespace">{{ t("settings.showWhitespace") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showWhitespaceDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-show-whitespace" v-model="editShowWhitespace" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-word-wrap">{{ t("settings.wordWrap") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.wordWrapDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-word-wrap" v-model="editWordWrap" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-ddl-open-mode">{{ t("settings.ddlOpenMode") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.ddlOpenModeDescription") }}</p>
                  </div>
                  <Select :model-value="editDdlOpenMode" @update:model-value="setDdlOpenMode">
                    <SelectTrigger id="editor-ddl-open-mode" class="h-8 w-36 shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="dialog">{{ t("settings.ddlOpenModeDialog") }}</SelectItem>
                      <SelectItem value="tab">{{ t("settings.ddlOpenModeTab") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-ddl-display-mode">{{ t("settings.ddlDisplayMode") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.ddlDisplayModeDescription") }}</p>
                  </div>
                  <Select :model-value="editDdlDisplayMode" @update:model-value="setDdlDisplayMode">
                    <SelectTrigger id="editor-ddl-display-mode" class="h-8 min-w-36 max-w-[13rem] shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="formatted">{{ t("settings.ddlDisplayModeFormatted") }}</SelectItem>
                      <SelectItem value="original">{{ t("settings.ddlDisplayModeOriginal") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-double-click-string">{{ t("settings.doubleClickStringSelectionMode") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.doubleClickStringSelectionModeDescription") }}</p>
                  </div>
                  <Select :model-value="editDoubleClickStringSelectionMode" @update:model-value="setDoubleClickStringSelectionMode">
                    <!-- The option labels are long in several languages; let the trigger hug its value
                         (bounded) instead of clipping it at a fixed width. -->
                    <SelectTrigger id="editor-double-click-string" class="h-8 min-w-36 max-w-[13rem] shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="content">{{ t("settings.doubleClickStringSelectionModeContent") }}</SelectItem>
                      <SelectItem value="word">{{ t("settings.doubleClickStringSelectionModeWord") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-vim-mode">{{ t("settings.vimMode") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.vimModeDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-vim-mode" v-model="editVimModeEnabled" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-caret-browsing">{{ t("settings.caretBrowsing") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.caretBrowsingDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-caret-browsing" v-model="editCaretBrowsingEnabled" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="regex-max-match-count">{{ t("settings.regexMaxMatchCount") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.regexMaxMatchCountDescription") }}</p>
                  </div>
                  <Input
                    id="regex-max-match-count"
                    v-model.number="editRegexMaxMatchCount"
                    type="number"
                    inputmode="numeric"
                    :min="100"
                    :max="10000"
                    class="h-7 w-24 px-2 text-xs tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                  />
                </div>
              </div>

              <Separator />

              <div class="grid gap-3 md:grid-cols-2">
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2">
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-saved-sql-open-target">{{ t("settings.savedSqlOpenTarget") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ editSavedSqlOpenTargetMode === "current" ? t("settings.savedSqlOpenTargetCurrentDescription") : t("settings.savedSqlOpenTargetSavedDescription") }}
                    </p>
                  </div>
                  <Select v-model="editSavedSqlOpenTargetMode">
                    <SelectTrigger id="editor-saved-sql-open-target" class="h-8 w-44 shrink-0 px-2 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="saved">{{ t("settings.savedSqlOpenTargetSaved") }}</SelectItem>
                      <SelectItem value="current">{{ t("settings.savedSqlOpenTargetCurrent") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2 md:col-span-2">
                  <div class="min-w-0 space-y-1">
                    <Label for="editor-ai-sql-apply-target">{{ t("settings.aiSqlApplyTarget") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ editAiSqlApplyTargetMode === "current" ? t("settings.aiSqlApplyTargetCurrentDescription") : editAiSqlApplyTargetMode === "first" ? t("settings.aiSqlApplyTargetFirstDescription") : t("settings.aiSqlApplyTargetNewDescription") }}
                    </p>
                  </div>
                  <Select v-model="editAiSqlApplyTargetMode">
                    <SelectTrigger id="editor-ai-sql-apply-target" class="h-8 w-44 shrink-0 px-2 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="current">{{ t("settings.aiSqlApplyTargetCurrent") }}</SelectItem>
                      <SelectItem value="first">{{ t("settings.aiSqlApplyTargetFirst") }}</SelectItem>
                      <SelectItem value="new">{{ t("settings.aiSqlApplyTargetNew") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item rounded-md border bg-muted/20 p-3 md:col-span-2" data-editor-unsaved-sql-settings>
                  <div class="grid gap-4 md:grid-cols-2">
                    <div class="flex min-w-0 items-start justify-between gap-4">
                      <div class="min-w-0 space-y-1">
                        <Label for="editor-confirm-unsaved-sql-close">{{ t("settings.confirmUnsavedSqlClose") }}</Label>
                        <p class="text-xs text-muted-foreground">
                          {{ t("settings.confirmUnsavedSqlCloseDescription") }}
                        </p>
                      </div>
                      <Switch id="editor-confirm-unsaved-sql-close" v-model="editConfirmUnsavedSqlClose" class="mt-0.5" />
                    </div>

                    <div v-if="editConfirmUnsavedSqlClose" class="flex min-w-0 items-start justify-between gap-4 border-t pt-4 md:border-l md:border-t-0 md:pl-4 md:pt-0">
                      <div class="min-w-0 space-y-1">
                        <div class="flex items-center gap-2">
                          <Label for="app-close-unsaved-tabs-mode">{{ t("settings.appCloseUnsavedTabsMode") }}</Label>
                          <HelpTooltip :label="t('settings.appCloseUnsavedTabsMode')">
                            {{ t("settings.appCloseUnsavedTabsModeDescription") }}
                          </HelpTooltip>
                        </div>
                        <p class="text-xs text-muted-foreground">
                          {{ t("settings.appCloseUnsavedTabsModeHint") }}
                        </p>
                      </div>
                      <Select v-model="editAppCloseUnsavedTabsMode">
                        <SelectTrigger id="app-close-unsaved-tabs-mode" class="h-8 w-44 shrink-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="prompt">{{ t("settings.appCloseUnsavedTabsModePrompt") }}</SelectItem>
                          <SelectItem value="keep-drafts">{{ t("settings.appCloseUnsavedTabsModeKeepDrafts") }}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>

                <ProductionScopeOverview />

                <div data-editor-dangerous-operations-guard data-settings-search-id="editor-block-ddl-execution" class="settings-item rounded-md border bg-muted/20 p-3 md:col-span-2">
                  <div class="flex min-w-0 items-start justify-between gap-4">
                    <div class="min-w-0 space-y-1">
                      <Label for="editor-confirm-dangerous-sql">{{ t("settings.confirmDangerousSqlExecution") }}</Label>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.confirmDangerousSqlExecutionDescription") }}
                      </p>
                    </div>
                    <Switch id="editor-confirm-dangerous-sql" :model-value="editConfirmDangerousSqlExecution" class="mt-0.5 shrink-0" @update:model-value="onConfirmDangerousSqlExecutionChange" />
                  </div>

                  <div v-if="editConfirmDangerousSqlExecution" class="mt-3 border-t border-border/60 pt-3">
                    <div data-editor-block-ddl-execution class="-mx-1.5 -my-1 flex min-w-0 items-start justify-between gap-4 rounded-md px-1.5 py-1">
                      <div class="min-w-0 space-y-1.5">
                        <div class="flex items-center gap-1.5">
                          <Label for="editor-block-ddl-execution">{{ t("settings.blockDdlExecution") }}</Label>
                          <HelpTooltip :label="t('settings.blockDdlExecution')">
                            {{ t("settings.blockDdlExecutionScopeHint") }}
                          </HelpTooltip>
                        </div>
                        <p class="text-xs leading-relaxed text-muted-foreground">
                          {{ t("settings.blockDdlExecutionDescription") }}
                        </p>
                        <p v-if="editBlockDdlExecution" class="rounded border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground" data-editor-block-ddl-scope-hint>
                          {{ t("settings.blockDdlExecutionScopeHint") }}
                        </p>
                      </div>
                      <Switch id="editor-block-ddl-execution" v-model="editBlockDdlExecution" class="mt-0.5 shrink-0" />
                    </div>
                  </div>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="generate-sql-include-database-name">{{ t("settings.generateSqlIncludeDatabaseName") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.generateSqlIncludeDatabaseNameDescription") }}
                    </p>
                  </div>
                  <Switch id="generate-sql-include-database-name" v-model="editGenerateSqlIncludeDatabaseName" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="generate-sql-quote-identifiers">{{ t("settings.generateSqlQuoteIdentifiers") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.generateSqlQuoteIdentifiersDescription") }}
                    </p>
                  </div>
                  <Switch id="generate-sql-quote-identifiers" v-model="editGenerateSqlQuoteIdentifiers" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="format-sql-on-sql-file-save">{{ t("settings.formatSqlOnSqlFileSave") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.formatSqlOnSqlFileSaveDescription") }}
                    </p>
                  </div>
                  <Switch id="format-sql-on-sql-file-save" v-model="editFormatSqlOnSqlFileSave" class="mt-0.5" />
                </div>
              </div>

              <Separator />

              <div class="space-y-3">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="space-y-1">
                    <div class="text-sm font-medium text-muted-foreground">
                      {{ t("settings.sqlVariableSyntax") }}
                    </div>
                    <p v-if="editSqlVariableSyntaxDatabaseType !== 'neo4j'" class="text-xs text-muted-foreground">
                      {{ t("settings.sqlVariableSyntaxDescription") }}
                    </p>
                  </div>
                  <div class="flex flex-wrap items-center justify-end gap-3">
                    <div class="flex items-center gap-2">
                      <Label for="sql-variable-substitution-enabled" class="text-xs">
                        {{ t("settings.sqlVariableSubstitutionEnabled") }}
                      </Label>
                      <Switch id="sql-variable-substitution-enabled" v-model="editSqlVariableSubstitutionEnabled" />
                    </div>
                    <Select v-model="editSqlVariableSyntaxDatabaseType" :disabled="!editSqlVariableSubstitutionEnabled">
                      <SelectTrigger class="h-8 w-44 px-2 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent class="max-h-72">
                        <SelectItem v-for="dbType in SQL_VARIABLE_SYNTAX_DATABASE_TYPES" :key="dbType" :value="dbType">
                          {{ dbType }}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div class="grid gap-3 md:grid-cols-2">
                  <div v-for="key in SQL_VARIABLE_SYNTAX_KEYS" :key="key" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2" :class="{ 'opacity-50': !editSqlVariableSubstitutionEnabled }">
                    <div class="min-w-0 space-y-1">
                      <Label :for="`sql-var-syntax-${key}`" class="flex items-center gap-1.5">
                        <span class="font-mono text-xs text-primary">{{ SQL_VARIABLE_SYNTAX_TOKENS[key] }}</span>
                        <span>{{ t(`settings.sqlVariableSyntax_${key}`) }}</span>
                      </Label>
                      <p class="text-xs text-muted-foreground">
                        {{ t(`settings.sqlVariableSyntax_${key}Description`) }}
                      </p>
                    </div>
                    <Switch
                      :id="`sql-var-syntax-${key}`"
                      :model-value="sqlVariableSyntaxToggle(key)"
                      :disabled="!editSqlVariableSubstitutionEnabled || (['neo4j', 'nebula'].includes(editSqlVariableSyntaxDatabaseType) && key === 'named')"
                      class="mt-0.5 shrink-0"
                      @update:model-value="(value) => setSqlVariableSyntaxToggle(key, value as boolean)"
                    />
                  </div>
                </div>
              </div>

              <Separator />

              <div data-settings-search-id="editor-sql-file" :class="['space-y-3', settingsSearchTargetClass('editor-sql-file')]">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.sqlFileSection") }}
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="external-sql-editor-max-mb">
                      {{ t("settings.externalSqlEditorMaxMb") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.externalSqlEditorMaxMbDescription", { min: MIN_EXTERNAL_SQL_EDITOR_FILE_MB, max: MAX_EXTERNAL_SQL_EDITOR_FILE_MB }) }}
                    </p>
                  </div>
                  <Input
                    id="external-sql-editor-max-mb"
                    type="number"
                    inputmode="numeric"
                    class="h-7 w-[130px] px-2 text-left text-xs tabular-nums"
                    :min="MIN_EXTERNAL_SQL_EDITOR_FILE_MB"
                    :max="MAX_EXTERNAL_SQL_EDITOR_FILE_MB"
                    :model-value="editExternalSqlEditorMaxMb"
                    @input="updateExternalSqlEditorMaxMbInput"
                  />
                </div>
              </div>
            </section>

            <section v-else-if="activeSettingsTab === 'formatter'" data-settings-search-id="formatter" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('formatter')]">
              <div class="space-y-3 rounded-md border border-border/70 bg-muted/10 p-3">
                <div class="text-sm font-medium">
                  {{ t("settings.sqlFormatterEditorShortcuts") }}
                </div>
                <div class="overflow-hidden rounded-md border border-border/70 bg-background">
                  <div
                    v-for="definition in formatterEditorShortcutDefinitions"
                    :key="definition.id"
                    class="settings-shortcut-row group -mt-px grid gap-2 border-t border-border/70 px-3 py-2 transition-colors first:mt-0 first:border-t-0 hover:bg-muted/40 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                  >
                    <div class="settings-shortcut-label min-w-0">
                      <Label class="min-w-0 truncate leading-none">{{ t(definition.labelKey) }}</Label>
                    </div>
                    <div class="settings-shortcut-actions min-w-0 space-y-1 text-right">
                      <div class="settings-shortcut-controls flex items-center justify-end gap-1.5">
                        <input
                          :data-shortcut-input="definition.id"
                          :value="editingShortcutId === definition.id ? '' : formatShortcutPill(editShortcuts[definition.id])"
                          :style="{
                            width: editingShortcutId === definition.id ? shortcutPressShortcutInputWidth : `${Math.max(4, formatShortcutPill(editShortcuts[definition.id]).length + 3)}ch`,
                          }"
                          readonly
                          :aria-invalid="shortcutConflicts.includes(definition.id)"
                          :placeholder="t('settings.shortcutPressShortcut')"
                          class="h-7 w-auto min-w-12 max-w-64 shrink-0 cursor-default rounded-[6px] border border-transparent bg-background px-2.5 text-center font-mono text-[13px] font-semibold text-foreground/75 shadow-inner outline-none selection:bg-transparent placeholder:text-muted-foreground aria-invalid:border-destructive/70 aria-invalid:text-destructive aria-invalid:ring-destructive/20"
                          :class="editingShortcutId === definition.id ? 'max-w-64 cursor-text border-border/80 bg-background text-left text-foreground shadow-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35' : ''"
                          @keydown="(event: KeyboardEvent) => onShortcutKeydown(definition.id, event)"
                          @keyup="(event: KeyboardEvent) => onShortcutKeyup(definition.id, event)"
                          @blur="modifierDoubleTapRecorder.reset"
                          @compositionstart="modifierDoubleTapRecorder.cancel"
                          :title="definition.supportsModifierDoubleTap ? t('settings.shortcutModifierDoubleTapHint') : undefined"
                        />
                        <Button
                          v-if="editingShortcutId !== definition.id"
                          type="button"
                          variant="ghost"
                          size="icon"
                          class="settings-shortcut-action-button h-7 w-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                          :aria-label="t('settings.shortcutPressShortcut')"
                          @click="focusShortcutInput(definition.id)"
                        >
                          <Pencil class="h-4 w-4" />
                        </Button>
                        <Button v-else type="button" variant="ghost" size="sm" class="h-7 shrink-0 px-2 text-sm font-medium text-muted-foreground hover:text-foreground" @click="cancelShortcutEdit">
                          {{ t("settings.cancel") }}
                        </Button>
                        <Button
                          v-if="editingShortcutId !== definition.id"
                          type="button"
                          variant="ghost"
                          size="icon"
                          class="settings-shortcut-action-button h-7 w-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                          :aria-label="t('settings.reset')"
                          @click="resetShortcut(definition.id)"
                        >
                          <RotateCcw class="h-4 w-4" />
                        </Button>
                        <Button
                          v-if="editingShortcutId !== definition.id && editShortcuts[definition.id]"
                          type="button"
                          variant="ghost"
                          size="icon"
                          class="settings-shortcut-action-button h-7 w-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
                          :aria-label="t('settings.shortcutClear')"
                          @click="clearShortcut(definition.id)"
                        >
                          <X class="h-4 w-4" />
                        </Button>
                        <span v-else-if="editingShortcutId !== definition.id" class="h-7 w-7 shrink-0" aria-hidden="true" />
                      </div>
                      <p v-if="shortcutConflicts.includes(definition.id)" class="text-xs text-destructive">
                        {{ t("settings.shortcutConflict") }}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
              <SqlFormatterSettingsPanel v-model="editSqlFormatter" v-model:mode="formatterMode" @validity-change="(value: boolean) => (sqlFormatterConfigValid = value)" />
            </section>

            <section v-else-if="activeSettingsTab === 'appearance'" class="settings-appearance-section flex flex-col gap-4 py-2" data-settings-search-id="appearance" :class="settingsSearchTargetClass('appearance')">
              <div class="settings-appearance-top-grid">
                <div class="settings-appearance-field min-w-0">
                  <div class="flex h-9 items-end">
                    <Label class="whitespace-normal leading-tight">{{ t("settings.languageTitle") }}</Label>
                  </div>
                  <Select :model-value="currentLocale()" @update:model-value="onLocaleChange" @update:open="onLocaleOpenChange">
                    <SelectTrigger class="h-8 w-full gap-1" :aria-label="t('settings.languageTitle')">
                      <SelectValue>
                        <span v-if="selectedLocaleOption" class="truncate">{{ selectedLocaleOption.label }}</span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent class="w-[150px]" @pointerleave="restoreLocaleOptionPreview">
                      <SelectItem v-for="locale in LOCALE_OPTIONS" :key="locale.value" :value="locale.value" :text-value="locale.label" @pointerenter="scheduleLocaleOptionPreview(locale.value)" @focus="previewLocaleOption(locale.value)">
                        {{ locale.label }}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-appearance-field min-w-0">
                  <div class="flex h-9 items-end">
                    <Label class="whitespace-normal leading-tight">{{ t("settings.colorTheme") }}</Label>
                  </div>
                  <div class="flex items-center gap-2">
                    <div class="min-w-0 flex-1">
                      <Select :model-value="themePalette" @update:model-value="onThemePaletteSelect" @update:open="onThemePaletteOpenChange">
                        <SelectTrigger class="h-8 w-full gap-1">
                          <SelectValue :placeholder="t('settings.selectColorTheme')">
                            <span v-if="selectedThemePaletteOption" class="flex min-w-0 items-center gap-1">
                              <span
                                class="h-3 w-3 shrink-0 rounded-full border border-border shadow-xs"
                                :style="{
                                  background: selectedThemePaletteOption.previewColor,
                                }"
                              />
                              <span class="truncate">{{ selectedThemePaletteOption.label }}</span>
                            </span>
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent @pointerleave="clearThemePaletteOptionPreview">
                          <SelectItem v-for="option in appThemePaletteOptions" :key="option.value" :value="option.value" @pointerenter="scheduleThemePalettePreview(option.value)" @focus="previewThemePaletteOption(option.value)">
                            <div class="flex items-center gap-2">
                              <span class="h-3 w-3 rounded-full border border-border shadow-xs" :style="{ background: option.previewColor }" />
                              {{ option.label }}
                            </div>
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <Button v-if="themePalette === 'custom'" type="button" variant="outline" size="sm" class="h-8 shrink-0" @click="resetCustomUiColors">
                      {{ t("settings.customUiReset") }}
                    </Button>
                  </div>
                </div>

                <div class="settings-appearance-field min-w-0">
                  <div class="flex h-9 items-end">
                    <div class="flex min-w-0 items-center gap-1">
                      <Label class="min-w-0 whitespace-normal leading-tight">{{ t("settings.uiScale") }}</Label>
                      <HelpTooltip :label="t('settings.uiScale')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                        <p>{{ t("settings.uiScaleDescription") }}</p>
                      </HelpTooltip>
                    </div>
                  </div>
                  <Select :model-value="String(editUiScale)" @update:model-value="onUiScaleChange">
                    <SelectTrigger class="h-8 w-full">
                      <SelectValue>{{ Math.round(editUiScale * 100) }}%</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem v-for="scale in uiScaleOptions" :key="scale" :value="String(scale)" class="pl-2.5"> {{ Math.round(scale * 100) }}% </SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <template v-if="themePalette === 'custom'">
                  <div class="settings-appearance-field min-w-0">
                    <div class="flex h-9 items-center gap-1">
                      <Label class="truncate text-xs text-muted-foreground">{{ isDark ? t("settings.customUiEditingDark") : t("settings.customUiEditingLight") }}</Label>
                    </div>
                  </div>
                  <div v-for="def in APP_CUSTOM_UI_COLOR_DEFS" :key="def.key" class="settings-appearance-field min-w-0">
                    <div class="flex h-9 items-center justify-between gap-2">
                      <Label :for="`custom-ui-${def.key}`" class="truncate text-xs text-muted-foreground">{{ t(def.labelKey) }}</Label>
                      <input :id="`custom-ui-${def.key}`" type="color" class="h-6 w-10 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5" :value="activeCustomUiColors[def.key]" @input="updateCustomUiColor(def.key, ($event.target as HTMLInputElement).value)" />
                    </div>
                  </div>
                </template>
              </div>

              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="font-smoothing">{{ t("settings.fontSmoothing") }}</Label>
                  <HelpTooltip :label="t('settings.fontSmoothing')">
                    {{ t("settings.fontSmoothingDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="font-smoothing" v-model="editFontSmoothing" />
              </div>

              <div class="grid gap-3 md:grid-cols-2">
                <div class="settings-appearance-field min-w-0">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label class="min-w-0 whitespace-normal leading-tight">{{ t("settings.uiFontFamily") }}</Label>
                    <HelpTooltip :label="t('settings.uiFontFamily')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      <p>{{ t("settings.uiFontFamilyDescription") }}</p>
                    </HelpTooltip>
                  </div>
                  <SearchableSelect
                    :model-value="editUiFontFamily"
                    :options="uiFontOptions"
                    :placeholder="t('settings.selectFont')"
                    :search-placeholder="t('settings.searchFontStack')"
                    :empty-text="t('settings.noFontsFound')"
                    :loading-text="t('settings.loadingFonts')"
                    allow-custom
                    :display-name="displayUiFontFamily"
                    :normalize-custom="normalizeCustomFontFamilyInput"
                    :trigger-class="appearanceFontSearchTriggerClass"
                    :trigger-icon-class="appearanceFontSearchTriggerIconClass"
                    content-class="w-[var(--reka-popover-trigger-width)] min-w-[260px]"
                    :content-style="{ fontFamily: editUiFontFamily || DEFAULT_UI_FONT_FAMILY }"
                    @update:model-value="onUiFontFamilyChange"
                    @update:open="onUiFontFamilyOpenChange"
                    @option-hover="scheduleUiFontOptionPreview"
                    @option-highlight="previewUiFontOption"
                    @option-leave="restoreUiFontFamilyPreview"
                  >
                    <template #trigger-label="{ label, loading }">
                      <span class="truncate" :style="{ fontFamily: editUiFontFamily }">
                        {{ loading ? t("settings.loadingFonts") : label }}
                      </span>
                    </template>
                    <template #option-label="{ option, label }">
                      <span class="truncate" :style="fontOptionStyle(option, editUiFontFamily)">{{ label }}</span>
                    </template>
                    <template #custom-option-label="{ value }">
                      <span class="truncate" :style="{ fontFamily: value }">
                        {{
                          t("settings.useCustomFont", {
                            font: readableFontFamily(value),
                          })
                        }}
                      </span>
                    </template>
                  </SearchableSelect>
                </div>

                <div class="settings-appearance-field min-w-0">
                  <div class="flex min-w-0 items-center gap-1">
                    <Label class="min-w-0 whitespace-normal leading-tight">{{ t("settings.dataGridFontFamily") }}</Label>
                    <HelpTooltip :label="t('settings.dataGridFontFamily')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-64">
                      <p>{{ t("settings.dataGridFontFamilyDescription") }}</p>
                    </HelpTooltip>
                  </div>
                  <SearchableSelect
                    :model-value="editTableFontFamily"
                    :options="tableFontOptions"
                    :placeholder="t('settings.selectFont')"
                    :search-placeholder="t('settings.searchFontStack')"
                    :empty-text="t('settings.noFontsFound')"
                    :loading-text="t('settings.loadingFonts')"
                    allow-custom
                    :display-name="displayFontFamily"
                    :normalize-custom="normalizeCustomFontFamilyInput"
                    :trigger-class="appearanceFontSearchTriggerClass"
                    :trigger-icon-class="appearanceFontSearchTriggerIconClass"
                    content-class="w-[var(--reka-popover-trigger-width)] min-w-[260px]"
                    @update:model-value="onTableFontFamilyChange"
                    @update:open="(open: boolean) => open && loadSystemFontOptions()"
                  >
                    <template #trigger-label="{ label, loading }">
                      <span class="truncate" :style="{ fontFamily: editTableFontFamily }">
                        {{ loading ? t("settings.loadingFonts") : label }}
                      </span>
                    </template>
                    <template #option-label="{ option, label }">
                      <span class="truncate" :style="fontOptionStyle(option, editTableFontFamily)">{{ label }}</span>
                    </template>
                    <template #custom-option-label="{ value }">
                      <span class="truncate" :style="{ fontFamily: value }">
                        {{
                          t("settings.useCustomFont", {
                            font: readableFontFamily(value),
                          })
                        }}
                      </span>
                    </template>
                  </SearchableSelect>
                </div>
              </div>

              <div class="settings-appearance-theme-grid">
                <div class="settings-appearance-group min-w-0">
                  <Label>{{ t("settings.theme") }}</Label>
                  <div class="settings-appearance-button-row flex gap-2">
                    <Button v-for="option in appThemeModeOptions" :key="option.value" type="button" variant="outline" size="sm" class="settings-choice-button h-8 gap-1.5 px-3" :class="themeMode === option.value ? 'dbx-choice-selected' : 'text-foreground'" @click="setThemeMode(option.value)">
                      <component :is="option.icon" class="h-3.5 w-3.5" />
                      {{ option.label }}
                    </Button>
                  </div>
                </div>

                <div class="settings-appearance-group min-w-0">
                  <Label>{{ t("settings.cornerStyle") }}</Label>
                  <div class="settings-appearance-button-row flex flex-wrap gap-2">
                    <Button
                      v-for="option in appCornerStyleOptions"
                      :key="option.value"
                      type="button"
                      variant="outline"
                      size="sm"
                      class="settings-choice-button h-8 px-3"
                      :class="cornerStyle === option.value ? 'dbx-choice-selected' : 'text-foreground'"
                      :style="{ borderRadius: option.previewRadius }"
                      @click="setCornerStyle(option.value)"
                    >
                      {{ option.label }}
                    </Button>
                  </div>
                </div>
              </div>

              <Separator />

              <div class="settings-appearance-group">
                <Label>{{ t("settings.appLayout") }}</Label>
                <div class="settings-appearance-choice-grid">
                  <Button type="button" variant="outline" class="settings-choice-card h-auto justify-start border p-3" :class="editAppLayout === 'separated' ? 'dbx-choice-selected' : ''" @click="setAppLayout('separated')">
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger as-child>
                          <div class="w-full min-w-0 text-left">
                            <div class="text-sm font-medium">
                              {{ t("settings.appLayoutSeparated") }}
                            </div>
                            <div :ref="(el) => setLayoutDescRef('separated', el)" class="text-xs text-muted-foreground truncate">
                              {{ t("settings.appLayoutSeparatedDescription") }}
                            </div>
                          </div>
                        </TooltipTrigger>
                        <TooltipContent v-if="layoutDescTruncated.separated.value" class="max-w-[320px] text-xs leading-relaxed">
                          {{ t("settings.appLayoutSeparatedDescription") }}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </Button>
                  <Button type="button" variant="outline" class="settings-choice-card h-auto justify-start border p-3" :class="editAppLayout === 'classic' ? 'dbx-choice-selected' : ''" @click="setAppLayout('classic')">
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger as-child>
                          <div class="w-full min-w-0 text-left">
                            <div class="text-sm font-medium">
                              {{ t("settings.appLayoutClassic") }}
                            </div>
                            <div :ref="(el) => setLayoutDescRef('classic', el)" class="text-xs text-muted-foreground truncate">
                              {{ t("settings.appLayoutClassicDescription") }}
                            </div>
                          </div>
                        </TooltipTrigger>
                        <TooltipContent v-if="layoutDescTruncated.classic.value" class="max-w-[320px] text-xs leading-relaxed">
                          {{ t("settings.appLayoutClassicDescription") }}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </Button>
                </div>
              </div>

              <Separator />

              <div class="settings-appearance-group">
                <Label>{{ t("settings.tabLayout") }}</Label>
                <div class="settings-appearance-choice-grid">
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3" :class="editTabLayout === 'scroll' ? 'dbx-choice-selected' : ''" @click="setTabLayout('scroll')">
                    <div class="w-full min-w-0 text-left">
                      <div class="text-sm font-medium">
                        {{ t("settings.tabLayoutScroll") }}
                      </div>
                      <div class="break-words whitespace-normal text-xs text-muted-foreground">
                        {{ t("settings.tabLayoutScrollDescription") }}
                      </div>
                    </div>
                  </Button>
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3" :class="editTabLayout === 'wrap' ? 'dbx-choice-selected' : ''" @click="setTabLayout('wrap')">
                    <div class="w-full min-w-0 text-left">
                      <div class="text-sm font-medium">
                        {{ t("settings.tabLayoutWrap") }}
                      </div>
                      <div class="break-words whitespace-normal text-xs text-muted-foreground">
                        {{ t("settings.tabLayoutWrapDescription") }}
                      </div>
                    </div>
                  </Button>
                </div>
                <div v-if="editTabLayout === 'wrap'" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <Label for="tab-wrap-max-rows">{{ t("settings.tabWrapMaxRows") }}</Label>
                  <Select :model-value="String(editTabWrapMaxRows)" @update:model-value="editTabWrapMaxRows = Number($event)">
                    <SelectTrigger id="tab-wrap-max-rows" class="w-32"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem v-for="rows in TAB_WRAP_ROW_LIMITS" :key="rows" :value="String(rows)">{{ rows || t("settings.tabMaxWidthUnlimited") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="min-w-0 space-y-1">
                  <Label for="cross-window-tab-drag-preview">{{ t("settings.crossWindowTabDragPreview") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.crossWindowTabDragPreviewDescription") }}</p>
                </div>
                <Switch id="cross-window-tab-drag-preview" v-model="editCrossWindowTabDragPreviewEnabled" />
              </div>

              <div data-settings-search-id="appearance-connection-sidebar-colors" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('appearance-connection-sidebar-colors')]">
                <div class="min-w-0 space-y-1">
                  <Label for="colorize-connection-sidebar">{{ t("settings.colorizeConnectionSidebar") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.colorizeConnectionSidebarDescription") }}</p>
                </div>
                <Switch id="colorize-connection-sidebar" v-model="editColorizeConnectionSidebar" />
              </div>

              <div class="settings-item rounded-md border bg-muted/20 px-3 py-2">
                <div :class="editColorizeConnectionTabs ? 'grid gap-4 md:grid-cols-2' : ''">
                  <div class="flex min-w-0 items-start justify-between gap-4">
                    <div class="min-w-0 space-y-1">
                      <Label for="colorize-connection-tabs">{{ t("settings.colorizeConnectionTabs") }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t("settings.colorizeConnectionTabsDescription") }}</p>
                    </div>
                    <Switch id="colorize-connection-tabs" v-model="editColorizeConnectionTabs" class="mt-0.5" />
                  </div>

                  <div v-if="editColorizeConnectionTabs" class="flex min-w-0 items-start justify-between gap-4 border-t pt-4 md:border-l md:border-t-0 md:pl-4 md:pt-0">
                    <div class="min-w-0 space-y-1">
                      <Label for="colorize-connection-tabs-scope">{{ t("settings.colorizeConnectionTabsScope") }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t("settings.colorizeConnectionTabsScopeDescription") }}</p>
                    </div>
                    <Select v-model="editColorizeConnectionTabsScope">
                      <SelectTrigger id="colorize-connection-tabs-scope" class="h-8 w-44 shrink-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">{{ t("settings.colorizeConnectionTabsScopeAll") }}</SelectItem>
                        <SelectItem value="active">{{ t("settings.colorizeConnectionTabsScopeActive") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>

              <div class="settings-appearance-group">
                <div data-settings-search-id="query-results-placement" :class="settingsSearchTargetClass('query-results-placement')" class="flex min-w-0 items-start justify-between gap-4">
                  <div class="min-w-0 space-y-1">
                    <Label for="query-results-on-right">{{ t("settings.queryResultsOnRight") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.queryResultsOnRightDescription") }}</p>
                  </div>
                  <Switch id="query-results-on-right" v-model="editQueryResultsOnRight" class="mt-0.5" />
                </div>
                <div class="grid grid-cols-1 gap-4 border-t pt-4 sm:grid-cols-2 xl:grid-cols-3">
                  <div class="space-y-2">
                    <Label>{{ t("settings.tabPlacement") }}</Label>
                    <Select :model-value="editTabPlacement" @update:model-value="setTabPlacement($event as TabPlacement)">
                      <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="top">{{ t("settings.tabPlacementTop") }}</SelectItem>
                        <SelectItem value="bottom">{{ t("settings.tabPlacementBottom") }}</SelectItem>
                        <SelectItem value="left">{{ t("settings.tabPlacementLeft") }}</SelectItem>
                        <SelectItem value="right">{{ t("settings.tabPlacementRight") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div class="space-y-2">
                    <Label>{{ t("settings.tabGroup") }}</Label>
                    <Select :model-value="editTabGroupMode" @update:model-value="setTabGroupMode($event as TabGroupMode)">
                      <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">{{ t("settings.tabGroupNone") }}</SelectItem>
                        <SelectItem value="database-type">{{ t("settings.tabGroupDatabaseType") }}</SelectItem>
                        <SelectItem value="database">{{ t("settings.tabGroupDatabase") }}</SelectItem>
                        <SelectItem value="connection">{{ t("settings.tabGroupConnection") }}</SelectItem>
                        <SelectItem value="sidebar">{{ t("settings.tabGroupSidebar") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div class="space-y-2">
                    <Label>{{ t("settings.tabGroupRows") }}</Label>
                    <Select :model-value="editTabGroupRows" @update:model-value="setTabGroupRows($event as TabGroupRowMode)">
                      <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="single">{{ t("settings.tabGroupRowsSingle") }}</SelectItem>
                        <SelectItem value="two-row">{{ t("settings.tabGroupRowsTwoRow") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div class="space-y-2">
                    <Label>{{ t("settings.tabSort") }}</Label>
                    <Select :model-value="editTabSortMode" @update:model-value="setTabSortMode($event as TabSortMode)">
                      <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">{{ t("settings.tabSortManual") }}</SelectItem>
                        <SelectItem value="created-asc">{{ t("settings.tabSortCreated") }}</SelectItem>
                        <SelectItem value="recent-desc">{{ t("settings.tabSortRecent") }}</SelectItem>
                        <SelectItem value="title-asc">{{ t("settings.tabSortTitle") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div class="space-y-2">
                    <Label>{{ t("settings.tabDoubleClickAction") }}</Label>
                    <Select v-model="editTabDoubleClickAction">
                      <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">{{ t("settings.tabDoubleClickActionDefault") }}</SelectItem>
                        <SelectItem value="close">{{ t("settings.tabDoubleClickActionClose") }}</SelectItem>
                        <SelectItem value="none">{{ t("settings.tabDoubleClickActionNone") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div class="space-y-2">
                    <Label>{{ t("settings.tabMaxWidth") }}</Label>
                    <Select :model-value="String(editTabMaxWidth)" @update:model-value="setTabMaxWidth(Number($event))">
                      <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="0">{{ t("settings.tabMaxWidthUnlimited") }}</SelectItem>
                        <SelectItem value="160">{{ t("settings.tabMaxWidthCompact") }}</SelectItem>
                        <SelectItem value="200">{{ t("settings.tabMaxWidthMedium") }}</SelectItem>
                        <SelectItem value="240">{{ t("settings.tabMaxWidthStandard") }}</SelectItem>
                        <SelectItem value="320">{{ t("settings.tabMaxWidthWide") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div v-if="editTabGroupRows === 'two-row' && (editTabGroupMode === 'connection' || editTabGroupMode === 'sidebar') && (editTabPlacement === 'top' || editTabPlacement === 'bottom')" class="settings-item flex items-center justify-between gap-4">
                  <Label for="tab-group-follows-sidebar">{{ t("settings.tabGroupFollowsSidebar") }}</Label>
                  <Switch id="tab-group-follows-sidebar" v-model="editTabGroupFollowsSidebar" />
                </div>
              </div>

              <div v-if="!isWeb" class="settings-item flex items-center justify-between gap-4">
                <Label for="allow-small-window">{{ t("settings.allowSmallMainWindow") }}</Label>
                <Switch id="allow-small-window" v-model="editAllowSmallMainWindow" />
              </div>
              <div v-if="!isWeb && !isMacOS()" data-settings-search-id="appearance-window-controls-style" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('appearance-window-controls-style')]">
                <div class="space-y-1">
                  <Label for="window-controls-style">{{ t("settings.windowControlsStyle") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.windowControlsStyleDescription") }}</p>
                </div>
                <Select :model-value="editWindowControlsStyle" @update:model-value="editWindowControlsStyle = $event as WindowControlsStyle">
                  <SelectTrigger id="window-controls-style" class="h-8 w-44 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="native">{{ t("settings.windowControlsStyleNative") }}</SelectItem>
                    <SelectItem value="traffic-lights">{{ t("settings.windowControlsStyleTrafficLights") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div v-if="!isWeb && getPlatform() === 'linux'" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="linux-floating-frame">{{ t("settings.linuxFloatingFrame") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.linuxFloatingFrameDescription") }}</p>
                  <p v-if="linuxFloatingFrameUnavailableHint" role="status" aria-live="polite" class="border-l-2 border-amber-500 pl-2 text-xs text-amber-700 dark:text-amber-300">
                    {{ linuxFloatingFrameUnavailableHint }}
                  </p>
                </div>
                <Switch id="linux-floating-frame" v-model="editLinuxFloatingFrameEnabled" />
              </div>

              <div v-if="!isWeb" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="show-tray-icon">{{ t("settings.showTrayIcon") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.showTrayIconDescription") }}
                  </p>
                </div>
                <Switch id="show-tray-icon" v-model="editShowTrayIcon" />
              </div>

              <div v-if="!isWeb" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="minimize-to-tray-on-start">{{ t("settings.minimizeToTrayOnStart") }}</Label>
                  <p id="minimize-to-tray-on-start-description" class="text-xs text-muted-foreground">{{ t("settings.minimizeToTrayOnStartDescription") }}</p>
                </div>
                <Switch id="minimize-to-tray-on-start" v-model="editMinimizeToTrayOnStart" :disabled="!editShowTrayIcon" aria-describedby="minimize-to-tray-on-start-description" />
              </div>

              <div v-if="!isWeb" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="quit-on-close">{{ t("settings.quitOnClose") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.quitOnCloseDescription") }}
                  </p>
                </div>
                <Switch id="quit-on-close" v-model="editQuitOnClose" />
              </div>

              <div v-if="!isWeb" data-settings-search-id="appearance-disconnect-on-exit" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('appearance-disconnect-on-exit')]">
                <div class="space-y-1">
                  <Label for="disconnect-connections-on-exit">{{ t("settings.disconnectConnectionsOnExit") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.disconnectConnectionsOnExitDescription") }}
                  </p>
                </div>
                <Switch id="disconnect-connections-on-exit" v-model="editDisconnectConnectionsOnExit" />
              </div>

              <Separator />

              <div data-settings-search-id="welcome-page-settings" :class="['settings-appearance-group', settingsSearchTargetClass('welcome-page-settings')]">
                <div class="flex items-center gap-1">
                  <Label>{{ t("settings.welcomePage") }}</Label>
                  <HelpTooltip :label="t('settings.welcomePage')" trigger-class="[&_svg]:h-3 [&_svg]:w-3" content-class="max-w-72">
                    <p>{{ t("settings.welcomePageDescription") }}</p>
                  </HelpTooltip>
                </div>
                <div class="settings-appearance-choice-grid">
                  <Button
                    type="button"
                    variant="outline"
                    class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3"
                    :class="editWelcomePageMode === 'intro' ? 'dbx-choice-selected' : ''"
                    :aria-pressed="editWelcomePageMode === 'intro'"
                    @click="editWelcomePageMode = 'intro'"
                  >
                    <div class="w-full min-w-0 text-left">
                      <div class="text-sm font-medium">{{ t("settings.welcomePageIntro") }}</div>
                      <div class="break-words whitespace-normal text-xs text-muted-foreground">{{ t("settings.welcomePageIntroDescription") }}</div>
                    </div>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3"
                    :class="editWelcomePageMode === 'workspace' ? 'dbx-choice-selected' : ''"
                    :aria-pressed="editWelcomePageMode === 'workspace'"
                    @click="editWelcomePageMode = 'workspace'"
                  >
                    <div class="w-full min-w-0 text-left">
                      <div class="text-sm font-medium">{{ t("settings.welcomePageWorkspace") }}</div>
                      <div class="break-words whitespace-normal text-xs text-muted-foreground">{{ t("settings.welcomePageWorkspaceDescription") }}</div>
                    </div>
                  </Button>
                </div>
              </div>

              <div v-if="!isWeb" class="settings-item space-y-2">
                <Label for="main-window-title">{{ t("settings.mainWindowTitle") }}</Label>
                <Input id="main-window-title" v-model="editMainWindowTitle" placeholder="DBX" maxlength="96" />
              </div>
              <div class="settings-appearance-group" data-icon-theme-settings>
                <Label>{{ t("settings.iconTheme") }}</Label>
                <div class="settings-appearance-choice-grid settings-icon-theme-grid">
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3" :class="editIconTheme === 'default' ? 'dbx-choice-selected' : ''" @click="setIconTheme('default')">
                    <div class="flex w-full min-w-0 items-center gap-3 text-left">
                      <img :src="webPath('/icon-preview-default.png')" alt="DBX" class="h-12 w-12 shrink-0" />
                      <div class="min-w-0 text-left">
                        <div class="text-sm font-medium">
                          {{ t("settings.iconThemeDefault") }}
                        </div>
                        <div class="break-words whitespace-normal text-xs text-muted-foreground">
                          {{ t("settings.iconThemeDefaultDescription") }}
                        </div>
                      </div>
                    </div>
                  </Button>
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3" :class="editIconTheme === 'black' ? 'dbx-choice-selected' : ''" @click="setIconTheme('black')">
                    <div class="flex w-full min-w-0 items-center gap-3 text-left">
                      <img :src="webPath('/icon-preview-black.png')" alt="DBX" class="h-12 w-12 shrink-0" />
                      <div class="min-w-0 text-left">
                        <div class="text-sm font-medium">
                          {{ t("settings.iconThemeBlack") }}
                        </div>
                        <div class="break-words whitespace-normal text-xs text-muted-foreground">
                          {{ iconThemeBlackDescriptionText }}
                        </div>
                      </div>
                    </div>
                  </Button>
                </div>
              </div>

              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-connection-icon-style">{{ t("settings.sidebarConnectionIconStyle") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.sidebarConnectionIconStyleDescription") }}
                  </p>
                </div>
                <Select
                  :model-value="editSidebarConnectionIconStyle"
                  @update:model-value="
                    (value) => {
                      if (isSidebarConnectionIconStyle(value)) editSidebarConnectionIconStyle = value;
                    }
                  "
                >
                  <SelectTrigger id="sidebar-connection-icon-style" class="h-8 w-36 shrink-0 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end">
                    <SelectItem v-for="style in SIDEBAR_CONNECTION_ICON_STYLES" :key="style" :value="style">
                      {{ t(`settings.sidebarConnectionIconStyle_${style}`) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div v-if="!isWeb" class="settings-appearance-group" data-background-image-settings>
                <Label>{{ t("settings.backgroundImage") }}</Label>
                <p class="text-xs text-muted-foreground">{{ t("settings.backgroundImageDescription") }}</p>
                <div class="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" class="h-8" @click="pickBackgroundImage">
                    {{ t("settings.backgroundImageChoose") }}
                  </Button>
                  <Button v-if="editBackgroundImage.filePath" type="button" variant="outline" size="sm" class="h-8" @click="clearBackgroundImageDraft">
                    {{ t("settings.backgroundImageClear") }}
                  </Button>
                  <span v-if="editBackgroundImage.fileName" class="min-w-0 truncate text-xs text-muted-foreground" :title="editBackgroundImage.fileName">
                    {{ editBackgroundImage.fileName }}
                  </span>
                  <span v-else class="text-xs text-muted-foreground">{{ t("settings.backgroundImageNone") }}</span>
                </div>
                <p v-if="backgroundImageFileMissing" class="text-xs text-destructive">
                  {{ t("settings.backgroundImageMissing") }}
                </p>
                <div class="space-y-1">
                  <Label for="background-image-display-mode">{{ t("settings.backgroundImageDisplayMode") }}</Label>
                  <Select :model-value="editBackgroundImage.displayMode" @update:model-value="updateBackgroundImageDisplayMode">
                    <SelectTrigger id="background-image-display-mode" class="h-8 w-48">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem v-for="mode in BACKGROUND_IMAGE_DISPLAY_MODES" :key="mode" :value="mode">
                        {{ t(`settings.backgroundImageMode${mode.charAt(0).toUpperCase()}${mode.slice(1)}`) }}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div class="grid gap-3 sm:grid-cols-2">
                  <div class="space-y-1">
                    <div class="flex items-center justify-between gap-2">
                      <Label for="background-image-transparency" class="text-xs text-muted-foreground">{{ t("settings.backgroundImageTransparency") }}</Label>
                      <span class="text-xs text-muted-foreground">{{ backgroundImageTransparencyPercent }}%</span>
                    </div>
                    <input id="background-image-transparency" type="range" min="0" max="95" step="1" :value="backgroundImageTransparencyPercent" class="w-full accent-primary" @input="updateBackgroundImageTransparency(Number(($event.target as HTMLInputElement).value))" />
                  </div>
                  <div class="space-y-1">
                    <div class="flex items-center justify-between gap-2">
                      <Label for="background-image-blur" class="text-xs text-muted-foreground">{{ t("settings.backgroundImageBlur") }}</Label>
                      <span class="text-xs text-muted-foreground">{{ editBackgroundImage.blur }}px</span>
                    </div>
                    <input id="background-image-blur" type="range" min="0" max="20" step="1" :value="editBackgroundImage.blur" class="w-full accent-primary" @input="updateBackgroundImageBlur(Number(($event.target as HTMLInputElement).value))" />
                  </div>
                </div>
              </div>

              <Separator />

              <div class="space-y-2">
                <div class="flex items-center gap-2">
                  <Label>{{ t("settings.toolbarTitle") }}</Label>
                  <HelpTooltip :label="t('settings.toolbarTitle')" content-class="max-w-64">
                    <p>{{ t("settings.toolbarHiddenHint") }}</p>
                  </HelpTooltip>
                </div>
                <div v-if="isWeb" data-settings-search-id="appearance-web-logo-position" :class="['settings-item flex items-center justify-between gap-4 rounded-md border border-border/60 p-3', settingsSearchTargetClass('appearance-web-logo-position')]">
                  <div class="space-y-1">
                    <Label for="web-logo-position">{{ t("settings.webLogoPosition") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.webLogoPositionDescription") }}
                    </p>
                  </div>
                  <Select :model-value="editWebLogoPosition" @update:model-value="editWebLogoPosition = $event as WebLogoPosition">
                    <SelectTrigger id="web-logo-position" class="h-8 w-44 shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="left">{{ t("settings.webLogoPositionLeft") }}</SelectItem>
                      <SelectItem value="right">{{ t("settings.webLogoPositionRight") }}</SelectItem>
                      <SelectItem value="hidden">{{ t("settings.webLogoPositionHidden") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border border-border/60 p-3">
                  <div class="space-y-1">
                    <Label for="exclusive-right-sidebar-panels" class="text-sm cursor-pointer">{{ t("settings.exclusiveRightSidebarPanels") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.exclusiveRightSidebarPanelsDescription") }}
                    </p>
                  </div>
                  <Switch id="exclusive-right-sidebar-panels" v-model="editToolbarItems.exclusiveRightSidebarPanels" />
                </div>
                <p class="mt-2 text-xs text-muted-foreground">{{ t("settings.toolbarOrderHint") }}</p>
                <div class="mt-2 grid gap-3 sm:grid-cols-2">
                  <div v-for="group in TOOLBAR_SETTINGS_GROUPS" :key="group" class="min-w-0 space-y-1.5">
                    <h4 class="text-xs font-medium">{{ t(`settings.toolbarGroup_${group}`) }}</h4>
                    <ToolbarSettingsList
                      :group="group"
                      :items="toolbarGroupItems(group)"
                      :order="toolbarGroupOrder(editToolbarItemOrder, group)"
                      :visibility="editToolbarItems"
                      :pinned-menu-items="editToolbarItems.pinnedMenuItems"
                      @toggle="(key: ToolbarItemKey, visible: boolean) => (editToolbarItems[key] = visible)"
                      @toggle-pin="toggleToolbarMenuPin"
                      @reorder="(keys: ToolbarItemKey[]) => (editToolbarItemOrder = replaceToolbarItemOrder(editToolbarItemOrder, keys))"
                    />
                  </div>
                </div>
              </div>
            </section>

            <section v-else-if="activeSettingsTab === 'navigation'" data-settings-search-id="navigation" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('navigation')]">
              <SidebarActivationSettings :activation="editSidebarActivation" :column-action="editSidebarColumnDoubleClickAction" @update:activation="setSidebarActivation" @update:column-action="setSidebarColumnDoubleClickAction" />
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-browse-objects-on-database-activation">{{ t("settings.sidebarBrowseObjectsOnDatabaseActivation") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarBrowseObjectsOnDatabaseActivation')">
                    {{ t("settings.sidebarBrowseObjectsOnDatabaseActivationDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-browse-objects-on-database-activation" v-model="editSidebarBrowseObjectsOnDatabaseActivation" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-auto-expand-on-database-activation">{{ t("settings.sidebarAutoExpandOnDatabaseActivation") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarAutoExpandOnDatabaseActivation')">
                    {{ t("settings.sidebarAutoExpandOnDatabaseActivationDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-auto-expand-on-database-activation" v-model="editSidebarAutoExpandOnDatabaseActivation" :disabled="!editSidebarBrowseObjectsOnDatabaseActivation" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-preload-sqlserver-linked-servers">{{ t("settings.sidebarPreloadSqlServerLinkedServers") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarPreloadSqlServerLinkedServers')">
                    {{ t("settings.sidebarPreloadSqlServerLinkedServersDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-preload-sqlserver-linked-servers" v-model="editSidebarPreloadSqlServerLinkedServers" />
              </div>
              <div class="settings-item flex flex-col gap-2 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-table-double-click-action">{{ t("settings.sidebarTableDoubleClickAction") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarTableDoubleClickAction')">
                    {{ t("settings.sidebarTableDoubleClickActionDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editSidebarTableDoubleClickAction" @update:model-value="setSidebarTableDoubleClickAction">
                  <SelectTrigger id="sidebar-table-double-click-action" class="w-fit max-w-full self-start min-h-8 py-1.5 whitespace-normal text-left data-[size=default]:h-auto *:data-[slot=select-value]:line-clamp-none">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">{{ t("settings.sidebarTableDoubleClickDefault") }}</SelectItem>
                    <SelectItem value="new-tab">{{ t("settings.sidebarTableDoubleClickNewTab") }}</SelectItem>
                    <SelectItem value="structure">{{ t("settings.sidebarTableDoubleClickStructure") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div class="space-y-2">
                <div class="flex items-center gap-2">
                  <Label>{{ t("settings.reuseDataTab") }}</Label>
                  <HelpTooltip :label="t('settings.reuseDataTab')">
                    {{ t("settings.reuseDataTabDescription") }}
                  </HelpTooltip>
                </div>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 items-start justify-start overflow-hidden whitespace-normal border p-3" :class="editDataTabReuseMode === 'always-new' ? 'dbx-choice-selected' : ''" @click="editDataTabReuseMode = 'always-new'">
                    <div class="w-full min-w-0 text-left">
                      <div class="flex min-w-0 items-center gap-2">
                        <div class="min-w-0 break-words text-sm font-medium">{{ t("settings.dataTabReuseAlwaysNew") }}</div>
                        <Tooltip :open="dataTabReuseModeHelp === 'always-new'">
                          <TooltipTrigger as-child>
                            <span class="inline-flex shrink-0 cursor-help text-muted-foreground hover:text-foreground" @click.stop @pointerdown.stop @mouseenter="dataTabReuseModeHelp = 'always-new'" @mouseleave="dataTabReuseModeHelp = null">
                              <CircleHelp class="h-3.5 w-3.5" />
                            </span>
                          </TooltipTrigger>
                          <TooltipContent class="max-w-[320px] text-xs leading-relaxed" side="top" align="center" :side-offset="8">
                            {{ t("settings.dataTabReuseAlwaysNewDescription") }}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </div>
                  </Button>
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 items-start justify-start overflow-hidden whitespace-normal border p-3" :class="editDataTabReuseMode === 'same-table' ? 'dbx-choice-selected' : ''" @click="editDataTabReuseMode = 'same-table'">
                    <div class="w-full min-w-0 text-left">
                      <div class="flex min-w-0 items-center gap-2">
                        <div class="min-w-0 break-words text-sm font-medium">{{ t("settings.dataTabReuseSameTable") }}</div>
                        <Tooltip :open="dataTabReuseModeHelp === 'same-table'">
                          <TooltipTrigger as-child>
                            <span class="inline-flex shrink-0 cursor-help text-muted-foreground hover:text-foreground" @click.stop @pointerdown.stop @mouseenter="dataTabReuseModeHelp = 'same-table'" @mouseleave="dataTabReuseModeHelp = null">
                              <CircleHelp class="h-3.5 w-3.5" />
                            </span>
                          </TooltipTrigger>
                          <TooltipContent class="max-w-[320px] text-xs leading-relaxed" side="top" align="center" :side-offset="8">
                            {{ t("settings.dataTabReuseSameTableDescription") }}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </div>
                  </Button>
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 items-start justify-start overflow-hidden whitespace-normal border p-3" :class="editDataTabReuseMode === 'active-tab' ? 'dbx-choice-selected' : ''" @click="editDataTabReuseMode = 'active-tab'">
                    <div class="w-full min-w-0 text-left">
                      <div class="flex min-w-0 items-center gap-2">
                        <div class="min-w-0 break-words text-sm font-medium">{{ t("settings.dataTabReuseActiveTab") }}</div>
                        <Tooltip :open="dataTabReuseModeHelp === 'active-tab'">
                          <TooltipTrigger as-child>
                            <span class="inline-flex shrink-0 cursor-help text-muted-foreground hover:text-foreground" @click.stop @pointerdown.stop @mouseenter="dataTabReuseModeHelp = 'active-tab'" @mouseleave="dataTabReuseModeHelp = null">
                              <CircleHelp class="h-3.5 w-3.5" />
                            </span>
                          </TooltipTrigger>
                          <TooltipContent class="max-w-[320px] text-xs leading-relaxed" side="top" align="center" :side-offset="8">
                            {{ t("settings.dataTabReuseActiveTabDescription") }}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </div>
                  </Button>
                </div>
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="open-data-tabs-next-to-active">{{ t("settings.openDataTabsNextToActive") }}</Label>
                  <HelpTooltip :label="t('settings.openDataTabsNextToActive')">
                    {{ t("settings.openDataTabsNextToActiveDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="open-data-tabs-next-to-active" v-model="editOpenDataTabsNextToActive" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="open-tables-in-detached-window">{{ t("settings.openTablesInDetachedWindow") }}</Label>
                  <HelpTooltip :label="t('settings.openTablesInDetachedWindow')">
                    {{ t("settings.openTablesInDetachedWindowDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="open-tables-in-detached-window" v-model="editOpenTablesInDetachedWindow" />
              </div>
              <div class="space-y-2">
                <Label>{{ t("settings.sidebarObjectDisplay") }}</Label>
                <div class="grid grid-cols-2 gap-2">
                  <Button type="button" variant="outline" class="h-auto justify-start border p-3" :class="editSidebarObjectDisplay === 'grouped' ? 'dbx-choice-selected' : ''" @click="setSidebarObjectDisplay('grouped')">
                    <div class="text-left">
                      <div class="flex items-center gap-2">
                        <div class="text-sm font-medium">
                          {{ t("settings.sidebarObjectDisplayGrouped") }}
                        </div>
                        <Tooltip :open="sidebarObjectDisplayHelp === 'grouped'">
                          <TooltipTrigger as-child>
                            <span class="inline-flex shrink-0 cursor-help text-muted-foreground hover:text-foreground" @click.stop @pointerdown.stop @mouseenter="sidebarObjectDisplayHelp = 'grouped'" @mouseleave="sidebarObjectDisplayHelp = null">
                              <CircleHelp class="h-3.5 w-3.5" />
                            </span>
                          </TooltipTrigger>
                          <TooltipContent class="max-w-[320px] text-xs leading-relaxed" side="top" align="center" :side-offset="8">
                            {{ t("settings.sidebarObjectDisplayGroupedDescription") }}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </div>
                  </Button>
                  <Button type="button" variant="outline" class="h-auto justify-start border p-3" :class="editSidebarObjectDisplay === 'simple' ? 'dbx-choice-selected' : ''" @click="setSidebarObjectDisplay('simple')">
                    <div class="text-left">
                      <div class="flex items-center gap-2">
                        <div class="text-sm font-medium">
                          {{ t("settings.sidebarObjectDisplaySimple") }}
                        </div>
                        <Tooltip :open="sidebarObjectDisplayHelp === 'simple'">
                          <TooltipTrigger as-child>
                            <span class="inline-flex shrink-0 cursor-help text-muted-foreground hover:text-foreground" @click.stop @pointerdown.stop @mouseenter="sidebarObjectDisplayHelp = 'simple'" @mouseleave="sidebarObjectDisplayHelp = null">
                              <CircleHelp class="h-3.5 w-3.5" />
                            </span>
                          </TooltipTrigger>
                          <TooltipContent class="max-w-[320px] text-xs leading-relaxed" side="top" align="center" :side-offset="8">
                            {{ t("settings.sidebarObjectDisplaySimpleDescription") }}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </div>
                  </Button>
                </div>
              </div>
              <div v-if="editSidebarObjectDisplay === 'simple'" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <Label for="sidebar-simple-hide-indexes">{{ t("settings.sidebarSimpleHideIndexes") }}</Label>
                <Switch id="sidebar-simple-hide-indexes" v-model="editSidebarSimpleHideIndexes" />
              </div>
              <div class="space-y-2">
                <div class="flex items-center gap-2">
                  <Label>{{ t("settings.routineSourceOpenMode") }}</Label>
                  <HelpTooltip :label="t('settings.routineSourceOpenMode')">
                    {{ t("settings.routineSourceOpenModeQueryTabDescription") }}
                  </HelpTooltip>
                </div>
                <div class="grid grid-cols-2 gap-2">
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3" :class="editRoutineSourceOpenMode === 'query-tab' ? 'dbx-choice-selected' : ''" @click="setRoutineSourceOpenMode('query-tab')">
                    <div class="w-full min-w-0 text-left">
                      <div class="text-sm font-medium">{{ t("settings.routineSourceOpenModeQueryTab") }}</div>
                      <div class="break-words whitespace-normal text-xs text-muted-foreground">
                        {{ t("settings.routineSourceOpenModeQueryTabDescription") }}
                      </div>
                    </div>
                  </Button>
                  <Button type="button" variant="outline" class="settings-choice-card h-auto min-w-0 justify-start overflow-hidden whitespace-normal border p-3" :class="editRoutineSourceOpenMode === 'dialog' ? 'dbx-choice-selected' : ''" @click="setRoutineSourceOpenMode('dialog')">
                    <div class="w-full min-w-0 text-left">
                      <div class="text-sm font-medium">{{ t("settings.routineSourceOpenModeDialog") }}</div>
                      <div class="break-words whitespace-normal text-xs text-muted-foreground">
                        {{ t("settings.routineSourceOpenModeDialogDescription") }}
                      </div>
                    </div>
                  </Button>
                </div>
              </div>
              <div class="grid gap-3 md:grid-cols-2">
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-click-table-navigation-target">{{ t("settings.clickTableNavigationTarget") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.clickTableNavigationTargetDescription") }}
                    </p>
                  </div>
                  <Select v-model="editClickTableNavigationTarget">
                    <SelectTrigger id="editor-click-table-navigation-target" class="h-8 w-40 max-w-[50%] shrink-0 px-2 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="data">{{ t("contextMenu.viewData") }}</SelectItem>
                      <SelectItem value="structure">{{ t("contextMenu.editStructure") }}</SelectItem>
                      <SelectItem value="ddl">{{ t("contextMenu.viewDdl") }}</SelectItem>
                      <SelectItem value="sidebar">{{ t("sidebar.locateActiveTab") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-object-browser-auto-open-detail">{{ t("settings.objectBrowserAutoOpenDetailPanel") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.objectBrowserAutoOpenDetailPanelDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-object-browser-auto-open-detail" v-model="editObjectBrowserAutoOpenDetailPanel" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-prefill-new-query">{{ t("settings.prefillNewQueryWithSelect") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.prefillNewQueryWithSelectDescription") }}
                    </p>
                  </div>
                  <Switch id="editor-prefill-new-query" v-model="editPrefillNewQueryWithSelect" class="mt-0.5" />
                </div>

                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="editor-open-query-on-connection">{{ t("settings.openQueryOnConnectionOpen") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.openQueryOnConnectionOpenDescription") }}</p>
                  </div>
                  <Switch id="editor-open-query-on-connection" v-model="editOpenQueryOnConnectionOpen" class="mt-0.5" />
                </div>
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-table-search-enabled">{{ t("settings.sidebarTableSearchEnabled") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarTableSearchEnabled')">
                    {{ t("settings.sidebarTableSearchEnabledDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-table-search-enabled" v-model="editSidebarTableSearchEnabled" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-search-opened-databases-only">{{ t("settings.sidebarSearchOpenedDatabasesOnly") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarSearchOpenedDatabasesOnly')">
                    {{ t("settings.sidebarSearchOpenedDatabasesOnlyDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-search-opened-databases-only" v-model="editSidebarSearchOpenedDatabasesOnly" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="search-history-enabled">{{ t("settings.searchHistoryEnabled") }}</Label>
                  <HelpTooltip :label="t('settings.searchHistoryEnabled')">
                    {{ t("settings.searchHistoryEnabledDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="search-history-enabled" v-model="editSearchHistoryEnabled" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="auto-select-active-sidebar-node">{{ t("settings.autoSelectActiveSidebarNode") }}</Label>
                  <HelpTooltip :label="t('settings.autoSelectActiveSidebarNode')">
                    {{ t("settings.autoSelectActiveSidebarNodeDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="auto-select-active-sidebar-node" v-model="editAutoSelectActiveSidebarNode" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-pin-default-database">{{ t("settings.sidebarPinDefaultDatabase") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarPinDefaultDatabase')">
                    {{ t("settings.sidebarPinDefaultDatabaseDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-pin-default-database" v-model="editSidebarPinDefaultDatabase" />
              </div>
              <div data-settings-search-id="sidebar-show-pinned-objects" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('sidebar-show-pinned-objects')]">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-show-pinned-objects">{{ t("settings.sidebarShowPinnedObjects") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarShowPinnedObjects')">
                    {{ t("settings.sidebarShowPinnedObjectsDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-show-pinned-objects" v-model="editSidebarShowPinnedObjects" />
              </div>
              <div class="settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="open-tabs-restore-mode">{{ t("settings.openTabsRestoreMode") }}</Label>
                  <HelpTooltip :label="t('settings.openTabsRestoreMode')">
                    {{ t("settings.openTabsRestoreModeDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editOpenTabsRestoreMode" @update:model-value="(value) => (editOpenTabsRestoreMode = value as OpenTabsRestoreMode)">
                  <SelectTrigger id="open-tabs-restore-mode" class="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{{ t("settings.openTabsRestoreModeAll") }}</SelectItem>
                    <SelectItem value="pinned">{{ t("settings.openTabsRestoreModePinned") }}</SelectItem>
                    <SelectItem value="none">{{ t("settings.openTabsRestoreModeNone") }}</SelectItem>
                  </SelectContent>
                </Select>
                <p class="text-xs text-muted-foreground">
                  {{ t("settings.openTabsRestoreModeHint") }}
                </p>
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="auto-reload-restored-data-tabs">{{ t("settings.autoReloadRestoredDataTabsOnOpen") }}</Label>
                  <HelpTooltip :label="t('settings.autoReloadRestoredDataTabsOnOpen')">
                    {{ t("settings.autoReloadRestoredDataTabsOnOpenDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="auto-reload-restored-data-tabs" v-model="editAutoReloadRestoredDataTabsOnOpen" />
              </div>
              <div class="settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="disconnect-tab-handling-mode">{{ t("settings.disconnectTabHandlingMode") }}</Label>
                  <HelpTooltip :label="t('settings.disconnectTabHandlingMode')">
                    {{ t("settings.disconnectTabHandlingModeDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editDisconnectTabHandlingMode" @update:model-value="onDisconnectTabHandlingModeChange">
                  <SelectTrigger id="disconnect-tab-handling-mode" class="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="close-tabs">{{ t("settings.disconnectTabHandlingModeCloseTabs") }}</SelectItem>
                    <SelectItem value="keep-tabs-clear-results">
                      {{ t("settings.disconnectTabHandlingModeKeepTabsClearResults") }}
                    </SelectItem>
                    <SelectItem value="keep-tabs-keep-results">
                      {{ t("settings.disconnectTabHandlingModeKeepTabsKeepResults") }}
                    </SelectItem>
                  </SelectContent>
                </Select>
                <p class="text-xs text-muted-foreground">
                  {{ t(`settings.${disconnectTabHandlingModeDescriptionKey}`) }}
                </p>
              </div>
              <div class="settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="delete-connection-tab-handling-mode">{{ t("settings.deleteConnectionTabHandlingMode") }}</Label>
                  <HelpTooltip :label="t('settings.deleteConnectionTabHandlingMode')">
                    {{ t("settings.deleteConnectionTabHandlingModeDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editDeleteConnectionTabHandlingMode" @update:model-value="onDeleteConnectionTabHandlingModeChange">
                  <SelectTrigger id="delete-connection-tab-handling-mode" class="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="close-tabs">{{ t("settings.deleteConnectionTabHandlingModeCloseTabs") }}</SelectItem>
                    <SelectItem value="keep-sql-tabs">{{ t("settings.deleteConnectionTabHandlingModeKeepSqlTabs") }}</SelectItem>
                    <SelectItem value="keep-pinned-sql-tabs">
                      {{ t("settings.deleteConnectionTabHandlingModeKeepPinnedSqlTabs") }}
                    </SelectItem>
                    <SelectItem value="keep-all-tabs">{{ t("settings.deleteConnectionTabHandlingModeKeepAllTabs") }}</SelectItem>
                  </SelectContent>
                </Select>
                <p class="text-xs text-muted-foreground">
                  {{ t(`settings.${deleteConnectionTabHandlingModeDescriptionKey}`) }}
                </p>
              </div>
              <div class="settings-item flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <div class="min-w-0 space-y-1">
                  <div class="flex items-center gap-2">
                    <Label for="remember-connection-database-on-delete">{{ t("settings.rememberConnectionDatabaseOnDelete") }}</Label>
                    <HelpTooltip :label="t('settings.rememberConnectionDatabaseOnDelete')">
                      {{ t("settings.rememberConnectionDatabaseOnDeleteDescription") }}
                    </HelpTooltip>
                  </div>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.rememberConnectionDatabaseOnDeleteHint") }}
                  </p>
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-xs text-muted-foreground">
                      {{ t("settings.rememberedConnectionDatabaseCount", { count: rememberedConnectionDatabaseCount }) }}
                    </span>
                    <Button variant="outline" size="sm" :disabled="rememberedConnectionDatabaseCount === 0" @click="clearRememberedConnectionDatabases">
                      {{ t("settings.clearRememberedConnectionDatabases") }}
                    </Button>
                  </div>
                </div>
                <Switch id="remember-connection-database-on-delete" v-model="editRememberConnectionDatabaseOnDelete" />
              </div>
              <div class="settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="deeplink-connection-confirm-mode">{{ t("settings.deepLinkConnectionConfirmMode") }}</Label>
                  <HelpTooltip :label="t('settings.deepLinkConnectionConfirmMode')">
                    {{ t("settings.deepLinkConnectionConfirmModeDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editDeepLinkConnectionConfirmMode" @update:model-value="(value) => (editDeepLinkConnectionConfirmMode = value as DeepLinkConnectionConfirmMode)">
                  <SelectTrigger id="deeplink-connection-confirm-mode" class="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="always">{{ t("settings.deepLinkConnectionConfirmModeAlways") }}</SelectItem>
                    <SelectItem value="create">{{ t("settings.deepLinkConnectionConfirmModeCreate") }}</SelectItem>
                    <SelectItem value="update">{{ t("settings.deepLinkConnectionConfirmModeUpdate") }}</SelectItem>
                    <SelectItem value="all">{{ t("settings.deepLinkConnectionConfirmModeAll") }}</SelectItem>
                  </SelectContent>
                </Select>
                <p class="text-xs text-muted-foreground">
                  {{ t(`settings.${deepLinkConnectionConfirmModeDescriptionKey}`) }}
                </p>
              </div>
              <div class="settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="duplicate-tab-title-mode">{{ t("settings.duplicateTabTitleMode") }}</Label>
                  <HelpTooltip :label="t('settings.duplicateTabTitleMode')">
                    {{ t("settings.duplicateTabTitleModeDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editDuplicateTabTitleMode" @update:model-value="(value) => (editDuplicateTabTitleMode = value as DuplicateTabTitleMode)">
                  <SelectTrigger id="duplicate-tab-title-mode" class="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ordinal">{{ t("settings.duplicateTabTitleModeOrdinal") }}</SelectItem>
                    <SelectItem value="connection">{{ t("settings.duplicateTabTitleModeConnection") }}</SelectItem>
                    <SelectItem value="none">{{ t("settings.duplicateTabTitleModeNone") }}</SelectItem>
                  </SelectContent>
                </Select>
                <p class="text-xs text-muted-foreground">
                  {{ t(`settings.${duplicateTabTitleModeDescriptionKey}`) }}
                </p>
              </div>
              <div data-settings-search-id="connection-tab-title-format" :class="['settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('connection-tab-title-format')]">
                <div class="flex items-center gap-2">
                  <Label for="connection-tab-title-format">{{ t("settings.connectionTabTitleFormat") }}</Label>
                  <HelpTooltip :label="t('settings.connectionTabTitleFormat')">
                    {{ t("settings.connectionTabTitleFormatDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editConnectionTabTitleFormat" @update:model-value="(value) => (editConnectionTabTitleFormat = value as ConnectionTabTitleFormat)">
                  <SelectTrigger id="connection-tab-title-format" class="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="connection">{{ t("settings.connectionTabTitleFormatConnection") }}</SelectItem>
                    <SelectItem value="user-at-connection">{{ t("settings.connectionTabTitleFormatUserAtConnection") }}</SelectItem>
                  </SelectContent>
                </Select>
                <p class="text-xs text-muted-foreground">
                  {{ t(`settings.${connectionTabTitleFormatDescriptionKey}`) }}
                </p>
              </div>
              <div class="settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-object-info-mode">{{ t("settings.sidebarObjectInfoMode") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarObjectInfoMode')">
                    {{ t("settings.sidebarObjectInfoModeDescription") }}
                  </HelpTooltip>
                </div>
                <Select :model-value="editSidebarObjectInfoMode" @update:model-value="(value) => (editSidebarObjectInfoMode = value as SidebarObjectInfoMode)">
                  <SelectTrigger id="sidebar-object-info-mode" class="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="comment-inline">{{ t("settings.sidebarObjectInfoModeCommentInline") }}</SelectItem>
                    <SelectItem value="comment-aligned">{{ t("settings.sidebarObjectInfoModeCommentAligned") }}</SelectItem>
                    <SelectItem value="comment-right">{{ t("settings.sidebarObjectInfoModeCommentRight") }}</SelectItem>
                    <SelectItem value="comment-below">{{ t("settings.sidebarObjectInfoModeCommentBelow") }}</SelectItem>
                    <SelectItem value="size">{{ t("settings.sidebarObjectInfoModeSize") }}</SelectItem>
                    <SelectItem value="comment-and-size">{{ t("settings.sidebarObjectInfoModeCommentAndSize") }}</SelectItem>
                    <SelectItem value="hidden">{{ t("settings.sidebarObjectInfoModeHidden") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-allow-horizontal-scroll">
                    {{ t("settings.sidebarAllowHorizontalScroll") }}
                  </Label>
                  <HelpTooltip :label="t('settings.sidebarAllowHorizontalScroll')">
                    {{ t("settings.sidebarAllowHorizontalScrollDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-allow-horizontal-scroll" v-model="editSidebarAllowHorizontalScroll" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-show-connection-endpoints">
                    {{ t("settings.sidebarShowConnectionEndpoints") }}
                  </Label>
                  <HelpTooltip :label="t('settings.sidebarShowConnectionEndpoints')">
                    {{ t("settings.sidebarShowConnectionEndpointsDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-show-connection-endpoints" v-model="editSidebarShowConnectionEndpoints" />
              </div>
              <div data-settings-search-id="sidebar-show-group-connection-counts" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('sidebar-show-group-connection-counts')]">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-show-group-connection-counts">{{ t("settings.sidebarShowGroupConnectionCounts") }}</Label>
                  <HelpTooltip :label="t('settings.sidebarShowGroupConnectionCounts')">
                    {{ t("settings.sidebarShowGroupConnectionCountsDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-show-group-connection-counts" v-model="editSidebarShowGroupConnectionCounts" />
              </div>
              <div data-settings-search-id="sidebar-emacs-navigation" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('sidebar-emacs-navigation')]">
                <div class="space-y-1">
                  <Label for="sidebar-emacs-navigation">{{ t("settings.sidebarEmacsNavigation") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.sidebarEmacsNavigationDescription") }}</p>
                </div>
                <Switch id="sidebar-emacs-navigation" v-model="editSidebarEmacsNavigation" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-hover-enabled">{{ t("settings.sidebarHoverEnabled") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.sidebarHoverEnabledDescription") }}</p>
                </div>
                <Switch id="sidebar-hover-enabled" v-model="editSidebarHoverEnabled" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-hover-delay">{{ t("settings.sidebarHoverDelay") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.sidebarHoverDelayDescription") }}</p>
                </div>
                <Input
                  id="sidebar-hover-delay"
                  type="number"
                  class="w-24 text-right"
                  :disabled="!editSidebarHoverEnabled"
                  :min="SIDEBAR_HOVER_DELAY_MIN"
                  :max="SIDEBAR_HOVER_DELAY_MAX"
                  :step="50"
                  :model-value="editSidebarHoverDelay"
                  @update:model-value="
                    (value: string | number) => {
                      const n = typeof value === 'string' ? Number(value) : value;
                      if (Number.isFinite(n)) editSidebarHoverDelay = n;
                    }
                  "
                />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center gap-2">
                  <Label for="sidebar-show-tooltips">
                    {{ t("settings.sidebarShowTooltips") }}
                  </Label>
                  <HelpTooltip :label="t('settings.sidebarShowTooltips')">
                    {{ t("settings.sidebarShowTooltipsDescription") }}
                  </HelpTooltip>
                </div>
                <Switch id="sidebar-show-tooltips" v-model="editSidebarShowTooltips" />
              </div>
              <div data-settings-search-id="navigation-hover-tooltip-delay" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('navigation-hover-tooltip-delay')]">
                <div class="space-y-1">
                  <Label for="hover-tooltip-delay">{{ t("settings.hoverTooltipDelay") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.hoverTooltipDelayDescription") }}</p>
                </div>
                <Input
                  id="hover-tooltip-delay"
                  type="number"
                  class="w-24 text-right"
                  :min="HOVER_TOOLTIP_DELAY_MIN"
                  :max="HOVER_TOOLTIP_DELAY_MAX"
                  :step="100"
                  :model-value="editHoverTooltipDelayMs"
                  @update:model-value="
                    (value: string | number) => {
                      const n = typeof value === 'string' ? Number(value) : value;
                      if (Number.isFinite(n)) editHoverTooltipDelayMs = n;
                    }
                  "
                />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-indent">{{ t("settings.sidebarIndent") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.sidebarIndentDescription") }}
                  </p>
                </div>
                <Input
                  id="sidebar-indent"
                  type="number"
                  class="w-24 text-right"
                  :min="SIDEBAR_INDENT_MIN"
                  :max="SIDEBAR_INDENT_MAX"
                  :step="2"
                  :model-value="editSidebarIndent"
                  @update:model-value="
                    (value: string | number) => {
                      const n = typeof value === 'string' ? parseInt(value) : value;
                      if (!isNaN(n)) editSidebarIndent = n;
                    }
                  "
                />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-font-size">{{ t("settings.sidebarFontSize") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.sidebarFontSizeDescription") }}
                  </p>
                </div>
                <Input
                  id="sidebar-font-size"
                  type="number"
                  class="w-24 text-right"
                  :min="SIDEBAR_FONT_SIZE_MIN"
                  :max="SIDEBAR_FONT_SIZE_MAX"
                  :step="1"
                  :model-value="editSidebarFontSize"
                  @update:model-value="
                    (value: string | number) => {
                      const n = typeof value === 'string' ? parseInt(value) : value;
                      if (!isNaN(n)) editSidebarFontSize = n;
                    }
                  "
                />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-density">{{ t("settings.sidebarDensity") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.sidebarDensityDescription") }}
                  </p>
                </div>
                <Select
                  :model-value="editSidebarDensity"
                  @update:model-value="
                    (value) => {
                      if (isSidebarDensity(value)) editSidebarDensity = value;
                    }
                  "
                >
                  <SelectTrigger id="sidebar-density" class="h-8 w-36 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end">
                    <SelectItem v-for="density in SIDEBAR_DENSITIES" :key="density" :value="density" class="text-xs">
                      {{ t(`settings.sidebarDensity_${density}`) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div class="space-y-2">
                <Label for="sidebar-hidden-table-prefixes">{{ t("settings.sidebarHiddenTablePrefixes") }}</Label>
                <textarea
                  id="sidebar-hidden-table-prefixes"
                  v-model="editSidebarHiddenTablePrefixes"
                  class="min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  :placeholder="t('settings.sidebarHiddenTablePrefixesPlaceholder')"
                />
                <p class="text-xs text-muted-foreground">
                  {{ t("settings.sidebarHiddenTablePrefixesDescription") }}
                </p>
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-copy-table-name-separator">{{ t("settings.sidebarCopyTableNameSeparator") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.sidebarCopyTableNameSeparatorDescription") }}
                  </p>
                </div>
                <Select
                  :model-value="editSidebarCopyTableNameSeparator"
                  @update:model-value="
                    (value) => {
                      if (isColumnNameCopySeparator(value)) editSidebarCopyTableNameSeparator = value;
                    }
                  "
                >
                  <SelectTrigger id="sidebar-copy-table-name-separator" class="h-8 w-44 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end">
                    <SelectItem v-for="option in COLUMN_NAME_COPY_SEPARATOR_OPTIONS" :key="option" :value="option" class="font-mono text-xs">
                      {{ COLUMN_NAME_COPY_SEPARATOR_LABELS[option] }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-copy-table-name-include-schema">{{ t("settings.sidebarCopyTableNameIncludeSchema") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.sidebarCopyTableNameIncludeSchemaDescription") }}
                  </p>
                </div>
                <Switch id="sidebar-copy-table-name-include-schema" v-model="editSidebarCopyTableNameIncludeSchema" class="mt-0.5" />
              </div>
              <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                <div class="space-y-1">
                  <Label for="sidebar-table-page-size">{{ t("settings.sidebarTablePageSize") }}</Label>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.sidebarTablePageSizeDescription") }}
                  </p>
                </div>
                <Input
                  id="sidebar-table-page-size"
                  type="number"
                  class="w-24 text-right"
                  :min="100"
                  :max="10000"
                  :step="100"
                  :model-value="editSidebarTablePageSize"
                  @update:model-value="
                    (value: string | number) => {
                      const n = typeof value === 'string' ? parseInt(value) : value;
                      if (!isNaN(n)) editSidebarTablePageSize = n;
                    }
                  "
                />
              </div>
            </section>

            <!-- Data Tab -->
            <section v-else-if="activeSettingsTab === 'data'" data-settings-search-id="data" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('data')]">
              <div data-settings-search-id="history-retention" :class="['flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('history-retention')]">
                <div class="min-w-0 space-y-1">
                  <Label for="history-retention-limit">{{ t("settings.historyRetentionLimit") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.historyRetentionDescription") }}</p>
                </div>
                <Select :model-value="String(editHistoryRetentionLimit)" :disabled="!historyRetentionLoaded || historyRetentionSaving" @update:model-value="(value) => (editHistoryRetentionLimit = Number(value))">
                  <SelectTrigger id="history-retention-limit" class="w-40 shrink-0"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="limit in HISTORY_RETENTION_LIMITS" :key="limit" :value="String(limit)">{{ limit === 0 ? t("settings.historyRetentionUnlimited") : String(limit) }}</SelectItem>
                  </SelectContent>
                </Select>
                <p v-if="historyRetentionLoading" class="text-xs text-muted-foreground">{{ t("common.loading") }}</p>
                <div v-if="historyRetentionLoadError" class="flex items-center gap-2 text-xs text-destructive" role="alert">
                  <span>{{ t("settings.historyRetentionLoadFailed", { error: historyRetentionLoadError }) }}</span>
                  <Button type="button" variant="outline" size="sm" @click="historyRetention.load">{{ t("common.retry") }}</Button>
                </div>
              </div>
              <div data-settings-search-id="mcp-history-retention" :class="['flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('mcp-history-retention')]">
                <div class="min-w-0 space-y-1">
                  <Label for="mcp-history-retention-limit">{{ t("settings.mcpHistoryRetentionLimit") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.mcpHistoryRetentionDescription") }}</p>
                </div>
                <div class="flex shrink-0 items-center gap-2">
                  <Select :model-value="String(editMcpHistoryRetentionLimit)" :disabled="!mcpHistoryRetentionLoaded || mcpHistoryRetentionSaving" @update:model-value="(value) => (editMcpHistoryRetentionLimit = Number(value))">
                    <SelectTrigger id="mcp-history-retention-limit" class="w-40"><SelectValue /></SelectTrigger>
                    <SelectContent
                      ><SelectItem v-for="limit in HISTORY_RETENTION_LIMITS" :key="limit" :value="String(limit)">{{ limit === 0 ? t("settings.historyRetentionUnlimited") : String(limit) }}</SelectItem></SelectContent
                    >
                  </Select>
                  <p v-if="mcpHistoryRetentionLoading" class="text-xs text-muted-foreground">{{ t("common.loading") }}</p>
                  <div v-if="mcpHistoryRetentionLoadError" class="flex items-center gap-2 text-xs text-destructive" role="alert">
                    <span>{{ t("settings.historyRetentionLoadFailed", { error: mcpHistoryRetentionLoadError }) }}</span>
                    <Button type="button" variant="outline" size="sm" @click="mcpHistoryRetention.load">{{ t("common.retry") }}</Button>
                  </div>
                  <Button type="button" variant="outline" size="sm" :disabled="mcpHistoryCleanupLoading || !mcpHistoryRetentionLoaded" @click="cleanupMcpHistory">
                    {{ mcpHistoryCleanupLoading ? t("common.loading") : t("settings.mcpHistoryCleanup") }}
                  </Button>
                </div>
              </div>
              <div id="data-grid-toolbar-layout" data-settings-search-id="data-grid-toolbar-layout" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('data-grid-toolbar-layout')]">
                <div class="min-w-0 space-y-1">
                  <Label for="data-grid-toolbar-layout-select">{{ t("settings.dataGridToolbarLayout") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.dataGridToolbarLayoutDescription") }}</p>
                </div>
                <Select v-model="editDataGridToolbarLayout">
                  <SelectTrigger id="data-grid-toolbar-layout-select" class="w-48 shrink-0">
                    <SelectValue :placeholder="t('settings.dataGridToolbarLayout')" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="split">{{ t("settings.dataGridToolbarLayoutSplit") }}</SelectItem>
                    <SelectItem value="single">{{ t("settings.dataGridToolbarLayoutSingle") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div data-settings-search-id="data-grid-filter-view" :class="['overflow-hidden rounded-md border bg-muted/20', settingsSearchTargetClass('data-grid-filter-view')]">
                <div class="space-y-3 p-3">
                  <div class="flex items-start justify-between gap-4">
                    <div class="min-w-0 space-y-1">
                      <Label>{{ t("settings.dataGridFilterView") }}</Label>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.dataGridFilterViewDescription") }}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      class="h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground"
                      :aria-expanded="dataGridFilterViewPreviewExpanded"
                      :aria-label="t(dataGridFilterViewPreviewExpanded ? 'settings.dataGridFilterViewPreviewCollapse' : 'settings.dataGridFilterViewPreviewExpand')"
                      data-data-grid-filter-view-preview-toggle
                      @click="dataGridFilterViewPreviewExpanded = !dataGridFilterViewPreviewExpanded"
                    >
                      <Eye class="h-3.5 w-3.5" />
                      <span>{{ t("settings.dataGridFilterViewPreview") }}</span>
                      <ChevronUp v-if="dataGridFilterViewPreviewExpanded" class="h-3.5 w-3.5" />
                      <ChevronDown v-else class="h-3.5 w-3.5" />
                    </Button>
                  </div>

                  <div class="grid grid-cols-3 gap-2" data-data-grid-filter-view-options>
                    <Button
                      type="button"
                      variant="outline"
                      class="settings-choice-card h-10 min-w-0 justify-start overflow-hidden whitespace-normal border px-3"
                      :class="editDataGridFilterEditorView === 'quick' ? 'dbx-choice-selected' : ''"
                      :aria-pressed="editDataGridFilterEditorView === 'quick'"
                      @click="editDataGridFilterEditorView = 'quick'"
                    >
                      <span class="truncate">{{ t("grid.filterQuickView") }}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      class="settings-choice-card h-10 min-w-0 justify-start overflow-hidden whitespace-normal border px-3"
                      :class="editDataGridFilterEditorView === 'conditions' ? 'dbx-choice-selected' : ''"
                      :aria-pressed="editDataGridFilterEditorView === 'conditions'"
                      @click="editDataGridFilterEditorView = 'conditions'"
                    >
                      <span class="truncate">{{ t("grid.filterConditionView") }}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      class="settings-choice-card h-10 min-w-0 justify-start overflow-hidden whitespace-normal border px-3"
                      :class="editDataGridFilterEditorView === 'text' ? 'dbx-choice-selected' : ''"
                      :aria-pressed="editDataGridFilterEditorView === 'text'"
                      @click="editDataGridFilterEditorView = 'text'"
                    >
                      <span class="truncate">{{ t("grid.filterTextView") }}</span>
                    </Button>
                  </div>
                  <div v-if="editDataGridFilterEditorView !== 'quick'" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-background px-3 py-2">
                    <div class="space-y-1">
                      <Label for="data-grid-keep-filter-editor-expanded">{{ t("settings.dataGridKeepFilterEditorExpanded") }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t("settings.dataGridKeepFilterEditorExpandedDescription") }}</p>
                    </div>
                    <Switch id="data-grid-keep-filter-editor-expanded" v-model="editDataGridKeepFilterEditorExpanded" />
                  </div>
                  <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-background px-3 py-2">
                    <div class="space-y-1">
                      <Label for="data-grid-order-by-visible">{{ t("settings.dataGridOrderByVisible") }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t("settings.dataGridOrderByVisibleDescription") }}</p>
                    </div>
                    <Switch id="data-grid-order-by-visible" v-model="editDataGridOrderByVisible" />
                  </div>
                  <div v-if="editDataGridOrderByVisible" class="settings-item space-y-2 rounded-md border bg-background px-3 py-2">
                    <div class="flex items-center justify-between">
                      <div class="space-y-1">
                        <Label for="data-grid-where-ratio">{{ t("settings.dataGridWhereRatio") }}</Label>
                        <p class="text-xs text-muted-foreground">{{ t("settings.dataGridWhereRatioDescription") }}</p>
                      </div>
                      <span class="text-xs text-muted-foreground tabular-nums shrink-0 font-medium"> WHERE {{ Math.round(editDataGridWhereRatio * 100) }}% : ORDER BY {{ Math.round((1 - editDataGridWhereRatio) * 100) }}% </span>
                    </div>
                    <input id="data-grid-where-ratio" type="range" min="20" max="85" step="1" :value="Math.round(editDataGridWhereRatio * 100)" @input="editDataGridWhereRatio = Number(($event.target as HTMLInputElement).value) / 100" class="w-full accent-primary cursor-pointer" />
                    <div class="relative flex items-center justify-between text-xs text-muted-foreground select-none pt-0.5">
                      <div class="absolute inset-x-0 top-1/2 -translate-y-1/2 border-b border-dashed border-muted-foreground/25 pointer-events-none" />
                      <button type="button" class="relative z-10 bg-background pr-1.5 hover:text-primary hover:underline cursor-pointer transition-colors" :class="Math.round(editDataGridWhereRatio * 100) === 20 ? 'text-primary font-medium' : ''" @click="editDataGridWhereRatio = 0.2">
                        20% : 80%
                      </button>
                      <button
                        type="button"
                        class="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 z-10 bg-background px-1.5 hover:text-primary hover:underline cursor-pointer transition-colors whitespace-nowrap"
                        style="left: 46.15%"
                        :class="Math.round(editDataGridWhereRatio * 100) === 50 ? 'text-primary font-medium' : ''"
                        @click="editDataGridWhereRatio = 0.5"
                      >
                        50% : 50%
                      </button>
                      <button type="button" class="relative z-10 bg-background pl-1.5 hover:text-primary hover:underline cursor-pointer transition-colors" :class="Math.round(editDataGridWhereRatio * 100) === 85 ? 'text-primary font-medium' : ''" @click="editDataGridWhereRatio = 0.85">
                        85% : 15%
                      </button>
                    </div>
                  </div>
                </div>

                <div v-if="dataGridFilterViewPreviewExpanded" class="pointer-events-none select-none overflow-hidden border-t bg-background" data-data-grid-filter-view-preview>
                  <div class="flex h-8 min-w-0 items-center border-b bg-muted/20 text-[11px]">
                    <div class="flex h-full shrink-0 items-center border-r px-2">
                      <span class="flex h-5 w-5 items-center justify-center rounded border" :class="editDataGridFilterEditorView === 'quick' ? 'border-primary/40 bg-primary/10 text-primary' : 'border-border/70 text-muted-foreground'">
                        <Filter class="h-3 w-3" />
                      </span>
                    </div>
                    <div class="flex min-w-0 items-center gap-1.5 px-2" :class="editDataGridOrderByVisible ? 'border-r' : 'flex-1'" :style="editDataGridOrderByVisible ? { flex: `0 0 ${editDataGridWhereRatio * 100}%` } : undefined">
                      <span class="shrink-0 text-muted-foreground">WHERE</span>
                      <code class="truncate text-foreground">status = 'ACTIVE'</code>
                    </div>
                    <div v-if="editDataGridOrderByVisible" class="flex min-w-0 flex-1 items-center gap-1.5 px-2">
                      <span class="shrink-0 text-muted-foreground">ORDER BY</span>
                      <code class="truncate text-foreground">id</code>
                    </div>
                  </div>

                  <div v-if="editDataGridFilterEditorView === 'quick'" class="h-[104px] bg-muted/5 p-2" data-data-grid-filter-preview-quick>
                    <div class="w-[360px] max-w-full space-y-2 rounded-md border bg-background p-2 shadow-sm">
                      <div class="flex items-center justify-between text-xs font-medium">
                        <span>{{ t("grid.filter") }}</span>
                        <Trash2 class="h-3.5 w-3.5 text-muted-foreground" />
                      </div>
                      <div class="grid grid-cols-[minmax(0,1fr)_72px_minmax(0,1fr)] gap-1.5 text-[11px]">
                        <span class="truncate rounded border px-2 py-1">status</span>
                        <span class="truncate rounded border px-2 py-1">=</span>
                        <span class="truncate rounded border px-2 py-1">ACTIVE</span>
                      </div>
                    </div>
                  </div>

                  <div v-else-if="editDataGridFilterEditorView === 'conditions'" class="flex h-[104px] flex-col bg-muted/5" data-data-grid-filter-preview-conditions>
                    <div class="flex-1 p-2">
                      <div class="grid grid-cols-[18px_minmax(0,1fr)_92px_minmax(0,1.2fr)_24px] items-center gap-1.5 text-[11px]">
                        <GripVertical class="h-3.5 w-3.5 text-muted-foreground" />
                        <span class="truncate rounded border bg-background px-2 py-1">status</span>
                        <span class="truncate rounded border bg-background px-2 py-1">=</span>
                        <span class="truncate rounded border bg-background px-2 py-1">ACTIVE</span>
                        <X class="h-3.5 w-3.5 justify-self-center text-muted-foreground" />
                      </div>
                    </div>
                    <div class="flex h-8 min-w-0 items-center gap-2 border-t bg-background/35 px-2 text-[11px]">
                      <span class="shrink-0 text-muted-foreground">{{ t("grid.filterSqlPreview") }}</span>
                      <code class="min-w-0 flex-1 truncate rounded bg-muted/35 px-1.5 py-0.5">WHERE status = 'ACTIVE'</code>
                      <span class="shrink-0 text-muted-foreground/70">{{ t("grid.applyFilter") }}</span>
                    </div>
                  </div>

                  <div v-else class="flex h-[104px] flex-col bg-muted/5" data-data-grid-filter-preview-text>
                    <div class="flex-1 px-2 py-1.5 text-[11px]">
                      <div class="grid min-h-7 grid-cols-[18px_18px_minmax(0,1fr)_72px_minmax(0,1.2fr)_36px] items-center gap-1 border-b border-border/45">
                        <GripVertical class="h-3.5 w-3.5 text-muted-foreground" />
                        <span class="flex h-3.5 w-3.5 items-center justify-center border border-primary bg-primary/10 text-primary"><Check class="h-3 w-3" /></span>
                        <span class="truncate px-1">status</span>
                        <span class="truncate px-1">=</span>
                        <span class="truncate px-1">ACTIVE</span>
                        <Plus class="h-3.5 w-3.5 justify-self-center text-muted-foreground" />
                      </div>
                    </div>
                    <div class="flex h-8 min-w-0 items-center gap-2 border-t bg-background/45 px-2 text-[11px]">
                      <span class="shrink-0 text-muted-foreground">{{ t("grid.filterSqlPreview") }}</span>
                      <code class="min-w-0 flex-1 truncate">WHERE status = 'ACTIVE'</code>
                      <span class="shrink-0 text-muted-foreground/70">{{ t("grid.applyFilter") }}</span>
                    </div>
                  </div>
                </div>
              </div>

              <Separator />

              <div class="space-y-3">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.dataGridDisplay") }}
                </div>
                <div data-settings-search-id="data-grid-type-colors" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('data-grid-type-colors')]">
                  <div class="space-y-1 min-w-0">
                    <Label>{{ t("settings.dataGridTypeColorScheme") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridTypeColorSchemeDescription") }}
                    </p>
                  </div>
                  <div class="flex items-center gap-2 shrink-0">
                    <span class="text-xs text-muted-foreground">{{ activeDataGridTypeColorSchemeName }}</span>
                    <Button variant="outline" class="h-9 w-auto px-4" @click="showDataGridTypeColorScheme = true">
                      <Palette class="mr-2 h-4 w-4" />
                      {{ t("settings.dataGridTypeColorSchemeConfigure") }}
                    </Button>
                  </div>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="table-open-page-size">
                      {{ t("settings.tableOpenPageSize") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.tableOpenPageSizeDescription") }}
                    </p>
                  </div>
                  <Input id="table-open-page-size" type="number" inputmode="numeric" class="h-7 w-24 px-2 text-left text-xs tabular-nums" :min="MIN_RESULT_PAGE_SIZE" :max="MAX_RESULT_PAGE_SIZE" :model-value="editTableOpenPageSize" @update:model-value="updateTableOpenPageSizeDraft" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="query-page-size">
                      {{ t("settings.queryPageSize") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.queryPageSizeDescription", { max: MAX_RESULT_PAGE_SIZE.toLocaleString() }) }}
                    </p>
                  </div>
                  <Input
                    id="query-page-size"
                    type="number"
                    inputmode="numeric"
                    class="h-7 w-24 px-2 text-left text-xs tabular-nums"
                    :min="MIN_RESULT_PAGE_SIZE"
                    :max="MAX_RESULT_PAGE_SIZE"
                    :model-value="editPageSize"
                    :aria-invalid="queryResultRowLimitViolated"
                    @update:model-value="updatePageSizeDraft"
                  />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="tableOpenSortMode">{{ t("settings.tableOpenSortMode") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.tableOpenSortDescription") }}</p>
                  </div>
                  <Select v-model="editTableOpenSortMode">
                    <SelectTrigger id="tableOpenSortMode" class="h-8 w-44 shrink-0 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{{ t("settings.tableSortUnchanged") }}</SelectItem>
                      <SelectItem value="database">{{ t("settings.tableSortDatabase") }}</SelectItem>
                      <SelectItem value="local">{{ t("settings.tableSortLocal") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="tableDatabaseSortDirection">{{ t("settings.tableDatabaseSortDirection") }}</Label>
                  </div>
                  <Select v-model="editTableDatabaseSortDirection">
                    <SelectTrigger id="tableDatabaseSortDirection" class="h-8 w-36 shrink-0 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="asc">{{ t("settings.tableSortAscending") }}</SelectItem>
                      <SelectItem value="desc">{{ t("settings.tableSortDescending") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="tableLocalSortDirection">{{ t("settings.tableLocalSortDirection") }}</Label>
                  </div>
                  <Select v-model="editTableLocalSortDirection">
                    <SelectTrigger id="tableLocalSortDirection" class="h-8 w-36 shrink-0 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="asc">{{ t("settings.tableSortAscending") }}</SelectItem>
                      <SelectItem value="desc">{{ t("settings.tableSortDescending") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-settings-search-id="default-auto-keep-results" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('default-auto-keep-results')]">
                  <div class="min-w-0 space-y-1">
                    <Label for="default-auto-keep-results">{{ t("settings.defaultAutoKeepResults") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.defaultAutoKeepResultsDescription") }}</p>
                  </div>
                  <Switch id="default-auto-keep-results" v-model="editDefaultAutoKeepResults" :aria-label="t('settings.defaultAutoKeepResults')" />
                </div>
                <div data-settings-search-id="pin-result-tab-on-click" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('pin-result-tab-on-click')]">
                  <div class="min-w-0 space-y-1">
                    <Label for="pin-result-tab-on-click">{{ t("settings.pinResultTabOnClick") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.pinResultTabOnClickDescription") }}</p>
                  </div>
                  <Switch id="pin-result-tab-on-click" v-model="editPinResultTabOnClick" :aria-label="t('settings.pinResultTabOnClick')" />
                </div>
                <div data-settings-search-id="non-tabular-output" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('non-tabular-output')]">
                  <div class="min-w-0 space-y-1">
                    <Label for="non-tabular-output">{{ t("settings.nonTabularOutput") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.nonTabularOutputDescription") }}</p>
                  </div>
                  <Select v-model="editNonTabularOutput">
                    <SelectTrigger id="non-tabular-output" class="h-8 w-32 shrink-0">
                      <SelectValue :placeholder="t('settings.nonTabularOutput')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">{{ t("settings.nonTabularAuto") }}</SelectItem>
                      <SelectItem value="summary">{{ t("tabs.executionSummary") }}</SelectItem>
                      <SelectItem value="messages">{{ t("tabs.messages") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-settings-search-id="multi-statement-default-view" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('multi-statement-default-view')]">
                  <div class="min-w-0 space-y-1">
                    <Label for="multi-statement-default-view">{{ t("settings.multiStatementDefaultView") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.multiStatementDefaultViewDescription") }}</p>
                  </div>
                  <Select v-model="editMultiStatementDefaultView">
                    <SelectTrigger id="multi-statement-default-view" class="h-8 w-32 shrink-0">
                      <SelectValue :placeholder="t('settings.multiStatementDefaultView')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="result">{{ t("tabs.tableData") }}</SelectItem>
                      <SelectItem value="summary">{{ t("tabs.executionSummary") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-settings-search-id="default-explain-view" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('default-explain-view')]">
                  <div class="min-w-0 space-y-1">
                    <Label for="default-explain-view">{{ t("settings.defaultExplainView") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.defaultExplainViewDescription") }}</p>
                  </div>
                  <Select v-model="editDefaultExplainView">
                    <SelectTrigger id="default-explain-view" class="h-8 w-36 shrink-0">
                      <SelectValue :placeholder="t('settings.defaultExplainView')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="canvas">{{ t("explain.canvas") }}</SelectItem>
                      <SelectItem value="tree">{{ t("explain.tree") }}</SelectItem>
                      <SelectItem value="summary">{{ t("explain.summary") }}</SelectItem>
                      <SelectItem value="table">{{ t("explain.standardTable") }}</SelectItem>
                      <SelectItem value="raw">{{ t("explain.raw") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-settings-search-id="query-result-max-rows" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="query-result-max-rows-enabled">
                      {{ t("settings.queryResultMaxRows") }}
                    </Label>
                    <p class="text-xs" :class="queryResultRowLimitViolated ? 'text-destructive' : 'text-muted-foreground'">
                      {{ queryResultRowLimitViolated ? t("settings.queryResultMaxRowsTooSmall", { pageSize: editPageSize }) : editQueryResultMaxRowsEnabled ? t("settings.queryResultMaxRowsDescription") : t("settings.queryResultMaxRowsUnlimitedDescription") }}
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center gap-2">
                    <Input
                      id="query-result-max-rows"
                      type="number"
                      inputmode="numeric"
                      class="h-7 w-[130px] px-2 text-left text-xs tabular-nums"
                      :min="1"
                      :max="MAX_QUERY_RESULT_MAX_ROWS"
                      :model-value="editQueryResultMaxRows"
                      :disabled="!editQueryResultMaxRowsEnabled"
                      :aria-invalid="queryResultRowLimitViolated"
                      @input="updateQueryResultMaxRowsInput"
                    />
                    <Switch id="query-result-max-rows-enabled" v-model="editQueryResultMaxRowsEnabled" :aria-label="t('settings.queryResultMaxRowsEnabled')" />
                  </div>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="infinite-scroll">
                      {{ t("settings.infiniteScroll") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.infiniteScrollDescription") }}
                    </p>
                  </div>
                  <Switch id="infinite-scroll" v-model="editInfiniteScroll" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="auto-calculate-total-rows">
                      {{ t("settings.autoCalculateTotalRows") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.autoCalculateTotalRowsDescription") }}
                    </p>
                  </div>
                  <Switch id="auto-calculate-total-rows" v-model="editAutoCalculateTotalRows" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="show-column-comments-in-header">
                      {{ t("settings.showColumnCommentsInHeader") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showColumnCommentsInHeaderDescription") }}
                    </p>
                  </div>
                  <Switch id="show-column-comments-in-header" v-model="editShowColumnCommentsInHeader" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="min-w-0 space-y-1">
                    <Label for="column-comments-in-info-area">{{ t("settings.dataGridColumnCommentsInInfoArea") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.dataGridColumnCommentsInInfoAreaDescription") }}</p>
                  </div>
                  <Switch id="column-comments-in-info-area" v-model="editDataGridColumnCommentsInInfoArea" class="shrink-0" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="show-column-types-in-header">
                      {{ t("settings.showColumnTypesInHeader") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showColumnTypesInHeaderDescription") }}
                    </p>
                  </div>
                  <Switch id="show-column-types-in-header" v-model="editShowColumnTypesInHeader" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="show-column-header-tooltips">
                      {{ t("settings.showColumnHeaderTooltips") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showColumnHeaderTooltipsDescription") }}
                    </p>
                  </div>
                  <Switch id="show-column-header-tooltips" v-model="editShowColumnHeaderTooltips" />
                </div>
                <div class="settings-item space-y-3 rounded-md border bg-muted/20 p-3">
                  <div class="flex items-center justify-between gap-4">
                    <div class="min-w-0 space-y-1">
                      <Label>{{ t("settings.resultTabNamingMode") }}</Label>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.resultTabNamingModeDescription") }}
                      </p>
                    </div>
                    <Select v-model="editResultTabNamingMode">
                      <SelectTrigger class="h-8 w-48 shrink-0">
                        <SelectValue :placeholder="t('settings.resultTabNamingMode')" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="source">{{ t("settings.resultTabNamingModeSource") }}</SelectItem>
                        <SelectItem value="ordinal">{{ t("settings.resultTabNamingModeOrdinal") }}</SelectItem>
                        <SelectItem value="comment">{{ t("settings.resultTabNamingModeComment") }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div v-if="editResultTabNamingMode === 'source'" class="flex items-center justify-between gap-4 border-t border-border/60 pt-3">
                    <div class="space-y-1 pl-1">
                      <Label for="result-tab-prefer-comments">{{ t("settings.resultTabPreferComments") }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t("settings.resultTabPreferCommentsDescription") }}</p>
                    </div>
                    <Switch id="result-tab-prefer-comments" v-model="editResultTabPreferComments" />
                  </div>
                  <div v-if="editResultTabNamingMode === 'source'" class="flex items-center justify-between gap-4 border-t border-border/60 pt-3">
                    <div class="space-y-1 pl-1">
                      <Label for="show-result-source-database">
                        {{ t("settings.showResultSourceDatabase") }}
                      </Label>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.showResultSourceDatabaseDescription") }}
                      </p>
                    </div>
                    <Switch id="show-result-source-database" v-model="editShowResultSourceDatabase" />
                  </div>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-show-transpose-field-metadata">
                      {{ t("settings.dataGridShowTransposeFieldMetadata") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridShowTransposeFieldMetadataDescription") }}
                    </p>
                  </div>
                  <Switch id="data-grid-show-transpose-field-metadata" v-model="editDataGridShowTransposeFieldMetadata" :disabled="editDataGridTransposeMetadataInInfoColumn" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="min-w-0 space-y-1">
                    <Label for="data-grid-transpose-metadata-in-info-column">{{ t("settings.dataGridTransposeMetadataInInfoColumn") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.dataGridTransposeMetadataInInfoColumnDescription") }}</p>
                  </div>
                  <Switch id="data-grid-transpose-metadata-in-info-column" v-model="editDataGridTransposeMetadataInInfoColumn" class="shrink-0" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="colorize-data-grid-cell-types">
                      {{ t("settings.colorizeDataGridCellTypes") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.colorizeDataGridCellTypesDescription") }}
                    </p>
                  </div>
                  <Switch id="colorize-data-grid-cell-types" v-model="editColorizeDataGridCellTypes" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="show-index-indicators-in-header">
                      {{ t("settings.showIndexIndicatorsInHeader") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.showIndexIndicatorsInHeaderDescription") }}
                    </p>
                  </div>
                  <Switch id="show-index-indicators-in-header" v-model="editShowIndexIndicatorsInHeader" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="compact-column-header-actions">
                      {{ t("settings.compactColumnHeaderActions") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.compactColumnHeaderActionsDescription") }}
                    </p>
                  </div>
                  <Switch id="compact-column-header-actions" v-model="editCompactColumnHeaderActions" :disabled="editHideColumnHeaderActions" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="hide-column-header-actions">{{ t("settings.hideColumnHeaderActions") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.hideColumnHeaderActionsDescription") }}</p>
                  </div>
                  <Switch id="hide-column-header-actions" v-model="editHideColumnHeaderActions" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="query-result-header-click-filter">{{ t("settings.queryResultHeaderClickOpensFilter") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.queryResultHeaderClickOpensFilterDescription") }}</p>
                  </div>
                  <Switch id="query-result-header-click-filter" v-model="editQueryResultHeaderClickOpensFilter" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-quick-entry">
                      {{ t("settings.dataGridQuickEntry") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridQuickEntryDescription") }}
                    </p>
                  </div>
                  <Switch id="data-grid-quick-entry" v-model="editDataGridQuickEntry" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-auto-transpose-single-row">
                      {{ t("settings.dataGridAutoTransposeSingleRow") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridAutoTransposeSingleRowDescription") }}
                    </p>
                  </div>
                  <Switch id="data-grid-auto-transpose-single-row" v-model="editDataGridAutoTransposeSingleRow" />
                </div>
                <div data-settings-search-id="data-grid-auto-load-table-text" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-auto-load-table-text">
                      {{ t("settings.dataGridAutoLoadTableText") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridAutoLoadTableTextDescription") }}
                    </p>
                  </div>
                  <Switch id="data-grid-auto-load-table-text" v-model="editDataGridAutoLoadTableText" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-cell-detail-button-visible">
                      {{ t("settings.dataGridCellDetailButtonVisible") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridCellDetailButtonVisibleDescription") }}
                    </p>
                  </div>
                  <Switch id="data-grid-cell-detail-button-visible" v-model="editDataGridCellDetailButtonVisible" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-cell-detail-dialog-default">
                      {{ t("settings.dataGridCellDetailDialogDefault") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridCellDetailDialogDefaultDescription") }}
                    </p>
                  </div>
                  <Switch id="data-grid-cell-detail-dialog-default" v-model="editDataGridCellDetailDialogDefault" />
                </div>
                <div data-settings-search-id="data-data-grid-sql-preview-dialog-default" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-sql-preview-dialog-default">
                      {{ t("settings.dataGridSqlPreviewDialogDefault") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridSqlPreviewDialogDefaultDescription") }}
                    </p>
                  </div>
                  <Switch id="data-grid-sql-preview-dialog-default" v-model="editDataGridSqlPreviewDialogDefault" />
                </div>
                <div data-settings-search-id="data-grid-crosshair" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-crosshair-highlight">
                      {{ t("settings.dataGridCrosshairHighlight") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridCrosshairHighlightDescription") }}
                    </p>
                  </div>
                  <div class="flex items-center gap-3">
                    <div v-if="editDataGridCrosshairHighlight" class="flex flex-wrap items-center gap-2.5">
                      <div class="flex items-center gap-1.5">
                        <Label for="data-grid-crosshair-row-bg" class="text-xs text-muted-foreground">{{ t("settings.dataGridCrosshairRowBg") }}</Label>
                        <input
                          id="data-grid-crosshair-row-bg"
                          type="color"
                          class="h-6 w-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
                          :value="editDataGridCrosshairRowBg || (isDark ? '#4b5462' : '#aec3e0')"
                          @input="editDataGridCrosshairRowBg = ($event.target as HTMLInputElement).value"
                        />
                        <Button v-if="editDataGridCrosshairRowBg" type="button" variant="ghost" size="sm" class="h-6 px-1 text-[11px] text-muted-foreground hover:text-foreground" @click="editDataGridCrosshairRowBg = ''">
                          {{ t("settings.reset") }}
                        </Button>
                      </div>
                      <div class="flex items-center gap-1.5">
                        <Label for="data-grid-crosshair-col-bg" class="text-xs text-muted-foreground">{{ t("settings.dataGridCrosshairColBg") }}</Label>
                        <input
                          id="data-grid-crosshair-col-bg"
                          type="color"
                          class="h-6 w-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
                          :value="editDataGridCrosshairColBg || (isDark ? '#626f82' : '#8eaad2')"
                          @input="editDataGridCrosshairColBg = ($event.target as HTMLInputElement).value"
                        />
                        <Button v-if="editDataGridCrosshairColBg" type="button" variant="ghost" size="sm" class="h-6 px-1 text-[11px] text-muted-foreground hover:text-foreground" @click="editDataGridCrosshairColBg = ''">
                          {{ t("settings.reset") }}
                        </Button>
                      </div>
                    </div>
                    <Switch id="data-grid-crosshair-highlight" v-model="editDataGridCrosshairHighlight" />
                  </div>
                </div>
                <div data-settings-search-id="data-grid-structural-column-colors" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-primary-key-column-color-enabled">
                      {{ t("settings.dataGridStructuralColumnColors") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridStructuralColumnColorsDescription") }}
                    </p>
                  </div>
                  <div class="flex flex-col items-end gap-2">
                    <div class="flex items-center gap-2.5">
                      <Label for="data-grid-primary-key-column-color-enabled" class="text-xs text-muted-foreground">{{ t("settings.dataGridPrimaryKeyColumnColor") }}</Label>
                      <input
                        v-if="editDataGridPrimaryKeyColumnColorEnabled"
                        id="data-grid-primary-key-column-color"
                        type="color"
                        class="h-6 w-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
                        :value="editDataGridPrimaryKeyColumnColor || '#eab308'"
                        @input="editDataGridPrimaryKeyColumnColor = ($event.target as HTMLInputElement).value"
                      />
                      <Button v-if="editDataGridPrimaryKeyColumnColorEnabled && editDataGridPrimaryKeyColumnColor" type="button" variant="ghost" size="sm" class="h-6 px-1 text-[11px] text-muted-foreground hover:text-foreground" @click="editDataGridPrimaryKeyColumnColor = ''">
                        {{ t("settings.reset") }}
                      </Button>
                      <Switch id="data-grid-primary-key-column-color-enabled" v-model="editDataGridPrimaryKeyColumnColorEnabled" />
                    </div>
                    <div class="flex items-center gap-2.5">
                      <Label for="data-grid-not-null-column-color-enabled" class="text-xs text-muted-foreground">{{ t("settings.dataGridNotNullColumnColor") }}</Label>
                      <input
                        v-if="editDataGridNotNullColumnColorEnabled"
                        id="data-grid-not-null-column-color"
                        type="color"
                        class="h-6 w-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
                        :value="editDataGridNotNullColumnColor || '#6b7280'"
                        @input="editDataGridNotNullColumnColor = ($event.target as HTMLInputElement).value"
                      />
                      <Button v-if="editDataGridNotNullColumnColorEnabled && editDataGridNotNullColumnColor" type="button" variant="ghost" size="sm" class="h-6 px-1 text-[11px] text-muted-foreground hover:text-foreground" @click="editDataGridNotNullColumnColor = ''">
                        {{ t("settings.reset") }}
                      </Button>
                      <Switch id="data-grid-not-null-column-color-enabled" v-model="editDataGridNotNullColumnColorEnabled" />
                    </div>
                  </div>
                </div>
                <div data-settings-search-id="data-grid-row-padding" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-row-padding">{{ t("settings.dataGridRowPadding") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.dataGridRowPaddingDescription") }}</p>
                  </div>
                  <Select v-model="editDataGridRowPadding">
                    <SelectTrigger id="data-grid-row-padding" class="h-8 w-32 shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">{{ t("common.default") }}</SelectItem>
                      <SelectItem v-for="index in DATA_GRID_ROW_PADDING_MAX + 1" :key="index" :value="index - 1">{{ index - 1 }} px</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-settings-search-id="data-grid-connection-colors" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-connection-colors">{{ t("settings.dataGridConnectionColors") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.dataGridConnectionColorsDescription") }}</p>
                  </div>
                  <Switch id="data-grid-connection-colors" v-model="editDataGridConnectionColors" />
                </div>
                <div data-settings-search-id="data-grid-striped-rows" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-striped-rows">
                      {{ t("settings.dataGridStripedRows") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.dataGridStripedRowsDescription") }}
                    </p>
                  </div>
                  <div class="flex items-center gap-3">
                    <div v-if="editDataGridStripedRows" class="flex items-center gap-1.5">
                      <Label for="data-grid-zebra-row-bg" class="text-xs text-muted-foreground">{{ t("settings.dataGridZebraRowBg") }}</Label>
                      <input
                        id="data-grid-zebra-row-bg"
                        type="color"
                        class="h-6 w-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
                        :value="editDataGridZebraRowBg || (isDark ? '#28282b' : '#f0f0f0')"
                        @input="editDataGridZebraRowBg = ($event.target as HTMLInputElement).value"
                      />
                      <Button v-if="editDataGridZebraRowBg" type="button" variant="ghost" size="sm" class="h-6 px-1 text-[11px] text-muted-foreground hover:text-foreground" @click="editDataGridZebraRowBg = ''">
                        {{ t("settings.reset") }}
                      </Button>
                    </div>
                    <Switch id="data-grid-striped-rows" v-model="editDataGridStripedRows" />
                  </div>
                </div>
                <div data-settings-search-id="data-grid-result-background" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <Label for="data-grid-result-background">{{ t("settings.dataGridResultBackground") }}</Label>
                  <div class="flex items-center gap-1.5">
                    <input
                      id="data-grid-result-background"
                      type="color"
                      class="h-6 w-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
                      :value="editDataGridResultBackground || (isDark ? '#131416' : '#ffffff')"
                      @input="editDataGridResultBackground = ($event.target as HTMLInputElement).value"
                    />
                    <Button v-if="editDataGridResultBackground" type="button" variant="ghost" size="sm" class="h-6 px-1 text-[11px] text-muted-foreground hover:text-foreground" @click="editDataGridResultBackground = ''">
                      {{ t("settings.reset") }}
                    </Button>
                  </div>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="data-grid-show-whitespace">{{ t("settings.dataGridShowWhitespace") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.dataGridShowWhitespaceDescription") }}</p>
                  </div>
                  <Switch id="data-grid-show-whitespace" v-model="editDataGridShowWhitespace" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="flattening-multi-line">
                      {{ t("settings.flatteningMultiLineText") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.flatteningMultiLineTextDescription") }}
                    </p>
                  </div>
                  <Switch id="flattening-multi-line" v-model="editFlatteningMultiLineText" />
                </div>
              </div>

              <template v-if="!isWeb">
                <div class="space-y-3">
                  <div class="text-sm font-medium text-muted-foreground">DuckDB</div>
                  <div class="settings-item space-y-3 rounded-md border bg-muted/20 px-3 py-2">
                    <div class="flex items-start justify-between gap-4">
                      <div class="space-y-1">
                        <Label for="duckdb-worker-process-isolation">
                          {{ t("settings.duckDbWorkerProcessIsolation") }}
                        </Label>
                        <p class="text-xs text-muted-foreground">
                          {{ t("settings.duckDbWorkerProcessIsolationDescription") }}
                        </p>
                      </div>
                      <Switch id="duckdb-worker-process-isolation" v-model="editDuckDbWorkerProcessIsolation" class="mt-0.5" />
                    </div>
                    <div class="flex items-start justify-between gap-4">
                      <div class="space-y-1">
                        <Label for="duckdb-worker-max-processes">
                          {{ t("settings.duckDbWorkerMaxProcesses") }}
                        </Label>
                        <p class="text-xs text-muted-foreground">
                          {{ t("settings.duckDbWorkerMaxProcessesDescription") }}
                        </p>
                      </div>
                      <Input
                        id="duckdb-worker-max-processes"
                        v-model.number="editDuckDbWorkerMaxProcesses"
                        type="number"
                        class="h-8 w-20 text-right [&::-webkit-inner-spin-button]:appearance-none"
                        :min="DUCKDB_WORKER_MAX_PROCESSES_MIN"
                        :max="DUCKDB_WORKER_MAX_PROCESSES_MAX"
                        :step="1"
                        @blur="editDuckDbWorkerMaxProcesses = normalizeDuckDbWorkerMaxProcesses(editDuckDbWorkerMaxProcesses)"
                      />
                    </div>
                    <div v-if="duckDbWorkerSettingsRequireRestart" class="flex flex-wrap items-center gap-2 border-t pt-2">
                      <p class="text-xs font-medium text-amber-600 dark:text-amber-400">
                        {{ t("settings.duckDbWorkerProcessIsolationRestartRequired") }}
                      </p>
                      <Button type="button" variant="outline" size="sm" class="h-7 gap-1.5 px-2 text-xs" :disabled="duckDbRestarting || hasApplyBlocker" @click="restartDbxForDuckDbIsolation">
                        <Loader2 v-if="duckDbRestarting" class="size-3.5 animate-spin" />
                        <RefreshCw v-else class="size-3.5" />
                        {{ t("settings.restartDbx") }}
                      </Button>
                    </div>
                  </div>
                </div>

                <Separator />
              </template>

              <div data-settings-search-id="global-number-grouping" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2" :class="settingsSearchTargetClass('global-number-grouping')">
                <div class="min-w-0 space-y-1">
                  <Label for="global-number-grouping">{{ t("settings.globalNumberGrouping") }}</Label>
                  <p class="text-xs text-muted-foreground">{{ t("settings.globalNumberGroupingDescription") }}</p>
                </div>
                <Switch id="global-number-grouping" v-model="editGlobalNumberGrouping" />
              </div>

              <div class="space-y-3">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.dateTimeSection") }}
                </div>
                <div class="settings-item grid gap-3 rounded-md border bg-muted/20 px-3 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(220px,0.8fr)] sm:items-center">
                  <div>
                    <Label>{{ t("settings.globalDateTimeDisplayFormat") }}</Label>
                    <p class="mt-1 text-xs text-muted-foreground">
                      {{ t("settings.globalDateTimeDisplayFormatDescription") }}
                    </p>
                  </div>
                  <SearchableSelect
                    v-model="editGlobalDateTimeDisplayFormat"
                    :options="globalDateTimeFormatOptions"
                    :display-name="globalDateTimeRawFormatLabel"
                    :placeholder="t('settings.dateTimeFormatRaw')"
                    :search-placeholder="t('settings.dateTimeFormatSearchPlaceholder')"
                    :empty-text="t('settings.dateTimeFormatEmpty')"
                    :normalize-custom="normalizeSupportedDateTimePattern"
                    allow-custom
                    clearable
                    trigger-variant="outline"
                    trigger-class="h-9 w-full max-w-none justify-between"
                  />
                  <div>
                    <Label>{{ t("settings.globalDateTimeExportFormat") }}</Label>
                    <p class="mt-1 text-xs text-muted-foreground">
                      {{ t("settings.globalDateTimeExportFormatDescription") }}
                    </p>
                  </div>
                  <SearchableSelect
                    v-model="editGlobalDateTimeExportFormat"
                    :options="globalDateTimeFormatOptions"
                    :display-name="globalDateTimeRawFormatLabel"
                    :placeholder="t('settings.dateTimeFormatRaw')"
                    :search-placeholder="t('settings.dateTimeFormatSearchPlaceholder')"
                    :empty-text="t('settings.dateTimeFormatEmpty')"
                    :normalize-custom="normalizeSupportedDateTimePattern"
                    allow-custom
                    clearable
                    trigger-variant="outline"
                    trigger-class="h-9 w-full max-w-none justify-between"
                  />
                  <div>
                    <Label>{{ t("settings.globalDateTimeImportFormat") }}</Label>
                    <p class="mt-1 text-xs text-muted-foreground">
                      {{ t("settings.globalDateTimeImportFormatDescription") }}
                    </p>
                  </div>
                  <SearchableSelect
                    v-model="editGlobalDateTimeImportFormat"
                    :options="globalDateTimeFormatOptions"
                    :display-name="globalDateTimeAutoFormatLabel"
                    :placeholder="t('settings.dateTimeFormatAuto')"
                    :search-placeholder="t('settings.dateTimeFormatSearchPlaceholder')"
                    :empty-text="t('settings.dateTimeFormatEmpty')"
                    :normalize-custom="normalizeSupportedDateTimePattern"
                    allow-custom
                    clearable
                    trigger-variant="outline"
                    trigger-class="h-9 w-full max-w-none justify-between"
                  />
                </div>
              </div>

              <Separator />

              <div id="redis-key-templates" data-settings-search-id="redis-key-templates" class="space-y-3">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.redisKeyTemplatesSection") }}
                </div>
                <div class="space-y-2">
                  <Label for="redis-key-templates-input">{{ t("settings.redisKeyTemplates") }}</Label>
                  <textarea
                    id="redis-key-templates-input"
                    v-model="editRedisKeyTemplates"
                    class="dbx-editor-font-family min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    :placeholder="t('settings.redisKeyTemplatesPlaceholder')"
                    spellcheck="false"
                  />
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.redisKeyTemplatesDescription") }}
                  </p>
                </div>
                <div class="space-y-2">
                  <Label for="redis-database-display-limit-input">{{ t("settings.redisDatabaseDisplayLimit") }}</Label>
                  <div class="flex items-center gap-3">
                    <Input
                      id="redis-database-display-limit-input"
                      type="number"
                      list="redis-database-display-limits"
                      :min="REDIS_DATABASE_DISPLAY_LIMIT_MIN"
                      :max="REDIS_DATABASE_DISPLAY_LIMIT_MAX"
                      step="10"
                      v-model.number="editRedisDatabaseDisplayLimit"
                      class="settings-export-number-input h-9 w-28 [&::-webkit-inner-spin-button]:appearance-none"
                    />
                    <datalist id="redis-database-display-limits">
                      <option v-for="size in REDIS_DATABASE_DISPLAY_LIMIT_OPTIONS" :key="size" :value="size" />
                    </datalist>
                    <span class="text-xs text-muted-foreground">{{ t("settings.redisDatabaseDisplayLimitDescription") }}</span>
                  </div>
                </div>
              </div>

              <Separator />

              <div class="space-y-3">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.exportSection") }}
                </div>
                <div class="flex items-center justify-between gap-4">
                  <Label for="csv-without-bom">{{ t("settings.csvWithoutBom") }}</Label>
                  <Switch id="csv-without-bom" v-model="editCsvWithoutBom" />
                </div>
                <div class="flex items-start justify-between gap-4">
                  <div class="min-w-0 space-y-0.5">
                    <Label for="csv-long-integer-as-text">{{ t("settings.csvLongIntegerAsText") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.csvLongIntegerAsTextDescription") }}</p>
                  </div>
                  <Switch id="csv-long-integer-as-text" v-model="editCsvLongIntegerAsText" />
                </div>
                <div class="flex items-start justify-between gap-4">
                  <div class="min-w-0 space-y-0.5">
                    <Label for="csv-quote-mode">{{ t("settings.csvQuoteMode") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.csvQuoteModeDescription") }}
                    </p>
                  </div>
                  <Select v-model="editCsvQuoteMode">
                    <SelectTrigger id="csv-quote-mode" class="h-8 w-44 shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{{ t("settings.csvQuoteModeAll") }}</SelectItem>
                      <SelectItem value="necessary">{{ t("settings.csvQuoteModeNecessary") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div class="flex items-start justify-between gap-4">
                  <div class="min-w-0 space-y-0.5">
                    <Label for="csv-null-mode">{{ t("settings.csvNullMode") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.csvNullModeDescription") }}
                    </p>
                  </div>
                  <Select v-model="editCsvNullMode">
                    <SelectTrigger id="csv-null-mode" class="h-8 w-44 shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="marker">{{ t("settings.csvNullModeMarker") }}</SelectItem>
                      <SelectItem value="empty">{{ t("settings.csvNullModeEmpty") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-settings-search-id="data-export-file-name-source" :class="['flex items-start justify-between gap-4', settingsSearchTargetClass('data-export-file-name-source')]">
                  <div class="min-w-0 space-y-0.5">
                    <Label for="query-result-export-file-name-source">{{ t("settings.queryResultExportFileNameSource") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.queryResultExportFileNameSourceDescription") }}
                    </p>
                  </div>
                  <Select v-model="editQueryResultExportFileNameSource">
                    <SelectTrigger id="query-result-export-file-name-source" class="h-8 w-56 shrink-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="result-label">{{ t("settings.queryResultExportFileNameSourceResultLabel") }}</SelectItem>
                      <SelectItem value="tab-title">{{ t("settings.queryResultExportFileNameSourceTabTitle") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-settings-search-id="data-export-preferred-path" :class="['space-y-2', settingsSearchTargetClass('data-export-preferred-path')]">
                  <Label for="export-preferred-path">{{ t("settings.preferredExportPath") }}</Label>
                  <div class="flex items-center gap-2">
                    <Input id="export-preferred-path" v-model="editPreferredExportPath" :placeholder="t('settings.preferredExportPathPlaceholder')" class="h-9 flex-1 font-mono text-xs" />
                    <Button v-if="!isWeb" type="button" variant="outline" size="sm" class="h-9 shrink-0 px-2.5" :title="t('settings.preferredExportPathChoose')" :aria-label="t('settings.preferredExportPathChoose')" @click="pickPreferredExportPath">
                      <FolderOpen class="h-4 w-4" />
                    </Button>
                    <Button v-if="editPreferredExportPath" type="button" variant="ghost" size="sm" class="h-9 shrink-0 px-2" :title="t('settings.preferredExportPathClear')" :aria-label="t('settings.preferredExportPathClear')" @click="editPreferredExportPath = ''">
                      <X class="h-4 w-4" />
                    </Button>
                  </div>
                  <p class="text-xs text-muted-foreground">{{ t("settings.preferredExportPathDescription") }}</p>
                </div>
                <div v-if="!isWeb" data-settings-search-id="data-dameng-client-bin-dir" :class="['space-y-2', settingsSearchTargetClass('data-dameng-client-bin-dir')]">
                  <Label for="dameng-client-bin-dir">{{ t("settings.damengClientBinDir") }}</Label>
                  <div class="flex items-center gap-2">
                    <Input id="dameng-client-bin-dir" v-model="editDamengClientBinDir" :placeholder="t('settings.damengClientBinDirPlaceholder')" class="h-9 flex-1 font-mono text-xs" />
                    <Button v-if="!isWeb" type="button" variant="outline" size="sm" class="h-9 shrink-0 px-2.5" :title="t('settings.damengClientBinDirChoose')" :aria-label="t('settings.damengClientBinDirChoose')" @click="pickDamengClientBinDir">
                      <FolderOpen class="h-4 w-4" />
                    </Button>
                    <Button v-if="editDamengClientBinDir" type="button" variant="ghost" size="sm" class="h-9 shrink-0 px-2" :title="t('settings.damengClientBinDirClear')" :aria-label="t('settings.damengClientBinDirClear')" @click="editDamengClientBinDir = ''">
                      <X class="h-4 w-4" />
                    </Button>
                  </div>
                  <p class="text-xs text-muted-foreground">{{ t("settings.damengClientBinDirDescription") }}</p>
                </div>
                <div v-if="!isWeb" data-settings-search-id="data-export-auto-open-folder" :class="['flex items-start justify-between gap-3', settingsSearchTargetClass('data-export-auto-open-folder')]">
                  <div class="space-y-0.5">
                    <Label for="export-auto-open-folder">{{ t("settings.autoOpenExportFolder") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.autoOpenExportFolderDescription") }}
                    </p>
                  </div>
                  <Switch id="export-auto-open-folder" v-model="editAutoOpenExportFolder" class="mt-0.5" />
                </div>
                <div data-settings-search-id="data-export-apply-column-formatters" :class="['flex items-start justify-between gap-3', settingsSearchTargetClass('data-export-apply-column-formatters')]">
                  <div class="space-y-0.5">
                    <Label for="export-apply-column-formatters">{{ t("settings.applyColumnFormattersOnExport") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.applyColumnFormattersOnExportDescription") }}
                    </p>
                  </div>
                  <Switch id="export-apply-column-formatters" v-model="editApplyColumnFormattersOnExport" class="mt-0.5" />
                </div>
                <div class="space-y-2">
                  <Label>{{ t("settings.exportBatchSize") }}</Label>
                  <div class="flex items-center gap-3">
                    <Input type="number" list="export-batch-sizes" min="100" max="100000" step="100" v-model.number="editExportBatchSize" class="settings-export-number-input h-9 w-28 [&::-webkit-inner-spin-button]:appearance-none" />
                    <datalist id="export-batch-sizes">
                      <option value="500" />
                      <option value="1000" />
                      <option value="2000" />
                      <option value="5000" />
                      <option value="10000" />
                    </datalist>
                    <span class="text-xs text-muted-foreground">{{ t("settings.exportBatchSizeDescription") }}</span>
                  </div>
                </div>
                <div class="flex items-start justify-between gap-3">
                  <div class="space-y-0.5">
                    <Label for="export-row-limit-enabled">{{ t("settings.exportRowLimitEnabled") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.exportRowLimitEnabledDescription") }}
                    </p>
                  </div>
                  <Switch id="export-row-limit-enabled" v-model="editExportRowLimitEnabled" class="mt-0.5" />
                </div>
                <div class="space-y-2">
                  <Label for="export-row-limit">{{ t("settings.exportRowLimit") }}</Label>
                  <div class="flex items-center gap-3">
                    <Input id="export-row-limit" type="number" min="100" max="2147483647" step="100" v-model.number="editExportRowLimit" :disabled="!editExportRowLimitEnabled" class="settings-export-number-input h-9 w-32 [&::-webkit-inner-spin-button]:appearance-none" />
                    <span class="text-xs text-muted-foreground">
                      {{ editExportRowLimitEnabled ? t("settings.exportRowLimitDescription") : t("settings.exportRowLimitUnlimited") }}
                    </span>
                  </div>
                </div>
                <div class="flex items-start justify-between gap-3">
                  <div class="space-y-0.5">
                    <Label for="query-export-keyset-enabled">{{ t("settings.queryExportKeysetOptimizationEnabled") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.queryExportKeysetOptimizationEnabledDescription") }}
                    </p>
                  </div>
                  <Switch id="query-export-keyset-enabled" v-model="editQueryExportKeysetOptimizationEnabled" class="mt-0.5" />
                </div>
              </div>

              <Separator />

              <div v-if="isWeb" data-settings-search-id="data-sql-file-upload" :class="['space-y-3', settingsSearchTargetClass('data-sql-file-upload')]">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.sqlFileSection") }}
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2" :class="{ 'settings-item-disabled': !webSqlFileUploadMaxMbLoaded || webSqlFileUploadMaxMbLoading }">
                  <div class="space-y-1">
                    <Label for="web-sql-file-upload-max-mb">
                      {{ t("settings.webSqlFileUploadMaxMb") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.webSqlFileUploadMaxMbDescription", { min: MIN_EXTERNAL_SQL_EDITOR_FILE_MB, max: MAX_EXTERNAL_SQL_EDITOR_FILE_MB }) }}
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center gap-2">
                    <Input
                      id="web-sql-file-upload-max-mb"
                      v-model.number="editWebSqlFileUploadMaxMb"
                      type="number"
                      inputmode="numeric"
                      class="h-7 w-[130px] px-2 text-left text-xs tabular-nums"
                      :min="MIN_EXTERNAL_SQL_EDITOR_FILE_MB"
                      :max="MAX_EXTERNAL_SQL_EDITOR_FILE_MB"
                      :disabled="!webSqlFileUploadMaxMbLoaded || webSqlFileUploadMaxMbLoading"
                      :aria-invalid="webSqlFileUploadMaxMbOutOfRange(editWebSqlFileUploadMaxMb)"
                    />
                    <Button type="button" size="sm" variant="outline" :disabled="!webSqlFileUploadMaxMbLoaded || webSqlFileUploadMaxMbSaving || webSqlFileUploadMaxMbOutOfRange(editWebSqlFileUploadMaxMb)" @click="saveWebSqlFileUploadMaxMbSetting">
                      {{ t("settings.save") }}
                    </Button>
                  </div>
                </div>
              </div>

              <Separator />

              <div data-settings-search-id="data-performance" :class="['space-y-3', settingsSearchTargetClass('data-performance')]">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.performanceSection") }}
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="min-w-0 space-y-1">
                    <Label for="metadata-cache-memory-limit">{{ t("settings.metadataCacheMemoryLimit") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.metadataCacheMemoryLimitDescription") }}
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center gap-2">
                    <Input id="metadata-cache-memory-limit" v-model.number="editMetadataCacheMaxMemoryMb" type="number" :min="METADATA_CACHE_MIN_MEMORY_MB" :max="METADATA_CACHE_HARD_MAX_MEMORY_MB" :step="16" class="h-8 w-24 text-right" />
                    <span class="text-xs text-muted-foreground">MB</span>
                  </div>
                </div>
              </div>

              <Separator />

              <div class="space-y-3">
                <div class="text-sm font-medium text-muted-foreground">
                  {{ t("settings.tableStructureSection") }}
                </div>
                <div data-settings-search-id="hide-common-columns" :class="['settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('hide-common-columns')]">
                  <div class="flex items-start justify-between gap-3">
                    <div class="space-y-1">
                      <Label for="hide-common-columns">{{ t("structureEditor.hideCommonColumns") }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t("structureEditor.hideCommonColumnsDescription") }}</p>
                    </div>
                    <Switch id="hide-common-columns" v-model="editHideCommonColumns" size="sm" />
                  </div>
                  <div v-if="editHideCommonColumns" class="space-y-2">
                    <Label for="hidden-common-column-names">{{ t("structureEditor.commonColumnFilterList") }}</Label>
                    <textarea id="hidden-common-column-names" :value="editHiddenCommonColumnNames ?? presetHiddenCommonColumnNames" rows="4" class="w-full rounded-md border bg-background px-2 py-1 text-sm" @input="editHiddenCommonColumnNames = ($event.target as HTMLTextAreaElement).value" />
                    <Button type="button" variant="outline" size="sm" @click="editHiddenCommonColumnNames = null">
                      {{ t("structureEditor.resetCommonColumnFilter") }}
                    </Button>
                  </div>
                </div>
                <div ref="tableColumnTemplateSectionRef" data-settings-search-id="table-column-templates" :class="['settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('table-column-templates')]">
                  <div class="flex items-start justify-between gap-3">
                    <div class="space-y-1">
                      <Label>{{ t("settings.tableColumnTemplateFields") }}</Label>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.tableColumnTemplateFieldsDescription") }}
                      </p>
                    </div>
                    <div class="flex items-center gap-2">
                      <Select v-model="editTableColumnTemplateDatabaseType">
                        <SelectTrigger class="h-8 w-44 px-2 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent class="max-h-72">
                          <SelectItem v-for="dbType in TABLE_COLUMN_TEMPLATE_DATABASE_TYPES" :key="dbType" :value="dbType">
                            {{ dbType }}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                      <Button type="button" size="sm" variant="outline" @click="addTableColumnTemplateRow">
                        {{ t("settings.tableColumnTemplateAdd") }}
                      </Button>
                    </div>
                  </div>
                  <div class="overflow-x-auto rounded-md border bg-background">
                    <table class="w-full min-w-[900px] border-separate border-spacing-0 text-xs">
                      <thead class="bg-muted/50 text-muted-foreground">
                        <tr>
                          <th class="w-8 border-b px-2 py-1.5" />
                          <th class="border-b px-2 py-1.5 text-left font-medium">
                            {{ t("settings.tableColumnTemplateColumn") }}
                          </th>
                          <th class="border-b px-2 py-1.5 text-left font-medium">
                            {{ t("settings.tableColumnTemplateType") }}
                          </th>
                          <th class="border-b px-2 py-1.5 text-left font-medium">
                            {{ t("settings.tableColumnTemplateLength") }}
                          </th>
                          <th class="border-b px-2 py-1.5 text-left font-medium">
                            {{ t("settings.tableColumnTemplateDefault") }}
                          </th>
                          <th class="border-b px-2 py-1.5 text-left font-medium">
                            {{ t("settings.tableColumnTemplateRequired") }}
                          </th>
                          <th class="border-b px-2 py-1.5 text-left font-medium">
                            {{ t("settings.tableColumnTemplateComment") }}
                          </th>
                          <th class="w-10 border-b px-2 py-1.5" />
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="row in visibleTableColumnTemplateRows" :key="row.id" :data-table-column-template-row-id="row.id" :class="draggedTableColumnTemplateRowId === row.id ? 'opacity-60' : ''">
                          <td class="border-b px-2 py-1.5 align-middle">
                            <button
                              type="button"
                              class="flex h-7 w-6 cursor-grab touch-none items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground active:cursor-grabbing"
                              :aria-label="t('settings.tableColumnTemplateDragHandle')"
                              @pointerdown="startTableColumnTemplateRowDrag(row.id, $event)"
                            >
                              <GripVertical class="h-3.5 w-3.5" />
                            </button>
                          </td>
                          <td class="border-b px-2 py-1.5">
                            <Input v-model="row.name" class="h-7 px-2 text-xs" />
                          </td>
                          <td class="border-b px-2 py-1.5">
                            <SearchableSelect
                              :model-value="tableColumnTemplateBaseTypeForSelectedDatabase(row)"
                              :options="tableColumnTemplateTypeOptions(editTableColumnTemplateDatabaseType)"
                              :placeholder="t('settings.tableColumnTemplateNoPresetType')"
                              :search-placeholder="t('structureEditor.typePlaceholder')"
                              :empty-text="t('structureEditor.noMatchingType')"
                              :loading-text="t('common.loading')"
                              :allow-custom="true"
                              :trigger-class="['h-7 w-full px-2 font-mono text-xs']"
                              @update:model-value="setTableColumnTemplateBaseTypeForSelectedDatabase(row, $event)"
                            />
                          </td>
                          <td class="border-b px-2 py-1.5">
                            <Input :model-value="tableColumnTemplateLengthForSelectedDatabase(row)" class="h-7 w-28 px-2 font-mono text-xs" :disabled="isTableColumnTemplateLengthDisabled(row)" @update:model-value="setTableColumnTemplateLengthForSelectedDatabase(row, String($event))" />
                          </td>
                          <td class="border-b px-2 py-1.5">
                            <Input v-model="row.defaultValue" class="h-7 px-2 font-mono text-xs" />
                          </td>
                          <td class="border-b px-2 py-1.5">
                            <Switch v-model="row.required" />
                          </td>
                          <td class="border-b px-2 py-1.5">
                            <Input v-model="row.comment" class="h-7 px-2 text-xs" />
                          </td>
                          <td class="border-b px-2 py-1.5 text-right">
                            <Button type="button" variant="ghost" size="icon" class="h-7 w-7" @click="removeTableColumnTemplateRow(row.id)">
                              <X class="h-3.5 w-3.5" />
                            </Button>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </section>

            <section v-else-if="activeSettingsTab === 'shortcuts'" data-settings-search-id="shortcuts" :class="['flex flex-col gap-2 py-2', settingsSearchTargetClass('shortcuts')]">
              <div class="flex items-center gap-2">
                <div class="relative min-w-0 flex-1">
                  <Search class="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input v-model="shortcutSearchQuery" autocomplete="off" :placeholder="t('settings.shortcutSearchPlaceholder')" class="h-9 pl-9 text-sm" />
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger as-child>
                    <Button type="button" variant="outline" size="sm" class="h-9 shrink-0">
                      {{ t("settings.shortcutPresets") }}
                      <ChevronDown class="h-3.5 w-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem @select="applyShortcutPreset('dbx')">DBX · {{ t("common.default") }}</DropdownMenuItem>
                    <DropdownMenuItem @select="applyShortcutPreset('jetbrains')">JetBrains</DropdownMenuItem>
                    <DropdownMenuItem @select="applyShortcutPreset('eclipse')">Eclipse</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <!-- #11787：VS Code 式键盘录入。data-shortcut-recorder 只在录入态渲染：
                     App.vue 的两个 capture 阶段全局快捷键处理器按「焦点元素是否带该属性」
                     决定让路，非录入态焦点停在这个按钮上的行为与普通按钮一致。 -->
                <LightTooltip :text="shortcutRecording ? t('settings.shortcutRecordKeysRecordingHint') : t('settings.shortcutRecordKeys')" :open-on-focus="false">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    class="h-9 w-9 shrink-0"
                    :class="shortcutRecording ? 'bg-primary/10 text-primary ring-2 ring-primary/40' : ''"
                    :aria-pressed="shortcutRecording"
                    :aria-label="t('settings.shortcutRecordKeys')"
                    :data-shortcut-recorder="shortcutRecording ? 'active' : undefined"
                    @click="toggleShortcutRecording"
                    @keydown="onShortcutRecorderKeydown"
                    @blur="onShortcutRecorderBlur"
                  >
                    <Keyboard class="h-4 w-4" />
                  </Button>
                </LightTooltip>
                <!-- 冲突摘要只需计数，明细进浮层：不再用整条横幅占掉列表高度。
                     计数随搜索同口径（见 visibleShortcutConflict* computeds）；
                     页脚的应用门禁保持全局，不受搜索影响。 -->
                <LightTooltip v-if="visibleShortcutConflictIds.length > 0" :text="t('settings.shortcutConflictSummaryTooltip', { count: visibleShortcutConflictIds.length, pairs: visibleShortcutConflictPairCount })">
                  <span class="inline-flex h-9 shrink-0 cursor-help items-center gap-1.5 rounded-md border border-destructive/25 bg-destructive/10 px-2 text-[11.5px] font-medium tabular-nums text-destructive">
                    <span class="size-1.5 rounded-full bg-current" aria-hidden="true" />
                    {{ t("settings.shortcutConflictBadge", { count: visibleShortcutConflictIds.length }) }}
                  </span>
                </LightTooltip>
                <LightTooltip v-if="visibleCrossScopeShortcutConflictIds.length > 0" :text="t('settings.shortcutCrossScopeSummaryTooltip', { count: visibleCrossScopeShortcutConflictIds.length, pairs: visibleCrossScopeShortcutPairCount })">
                  <span class="inline-flex h-9 shrink-0 cursor-help items-center gap-1.5 rounded-md border border-warning/30 bg-warning/10 px-2 text-[11.5px] font-medium tabular-nums text-warning">
                    <span class="size-1.5 rounded-full bg-current" aria-hidden="true" />
                    <!-- 黄色徽章按“组”（pairs）计数，避免与行级绑定条目数混淆。 -->
                    {{ t("settings.shortcutCrossScopeBadge", { count: visibleCrossScopeShortcutPairCount }) }}
                  </span>
                </LightTooltip>
              </div>

              <!-- 录入态的操作提示常驻一条：此时焦点在录入按钮上，tooltip 不可用，
                   Esc/Backspace 这两个控制键必须让用户看得见；窗口不在前台时提示要换
                   成「按键会被别的应用先抢走」，否则静默待命看起来就是功能失灵。 -->
              <p v-if="shortcutRecording" class="rounded-md border px-3 py-1.5 text-xs" :class="shortcutRecordingWindowActive ? 'border-primary/30 bg-primary/5 text-muted-foreground' : 'border-warning/40 bg-warning/10 text-warning'" aria-live="polite">
                {{ shortcutRecordingWindowActive ? t("settings.shortcutRecordKeysRecordingHint") : t("settings.shortcutRecordKeysWindowInactive") }}
              </p>

              <div v-if="filteredShortcutDefinitions.length === 0" class="rounded-md border border-border/70 px-3 py-8 text-center text-sm text-muted-foreground">
                {{ t("settings.shortcutSearchNoResults") }}
              </div>

              <!-- 二级归类：按作用域分组，组头吸顶。顺序即运行时优先级（越外层越先响应）。
                   分组容器刻意不用 overflow-hidden —— 它会成为嵌套滚动容器，使组头吸顶失效；
                   圆角改由组头（上）与末行（下）分别承担。 -->
              <div v-else class="flex flex-col gap-2">
                <section v-for="group in shortcutScopeGroups" :key="group.scope" class="rounded-md border border-border/70 bg-background">
                  <header
                    class="sticky top-0 z-10 flex cursor-pointer items-center gap-2 rounded-t-md border-b border-border/70 bg-popover px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    role="button"
                    tabindex="0"
                    :aria-expanded="isShortcutScopeExpanded(group)"
                    :aria-controls="shortcutScopeContentId(group.scope)"
                    :aria-label="`${group.label} · ${isShortcutScopeExpanded(group) ? t('settings.shortcutGroupCollapse') : t('settings.shortcutGroupExpand')}`"
                    @click="toggleShortcutScope(group.scope)"
                    @keydown.enter.prevent="toggleShortcutScope(group.scope)"
                    @keydown.space.prevent="toggleShortcutScope(group.scope)"
                  >
                    <component :is="shortcutScopeIcon(group.scope)" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <h3 class="shrink-0 text-[13px] leading-none font-semibold">{{ group.label }}</h3>
                    <span class="shrink-0 rounded-sm border border-border/80 px-1 font-mono text-[10px] leading-4 text-muted-foreground/75">{{ group.scope }}</span>
                    <span class="shrink-0 text-[11px] tabular-nums text-muted-foreground">{{ t("settings.shortcutGroupCount", { count: group.definitions.length }) }}</span>
                    <LightTooltip v-if="group.unboundCount > 0" :text="t('settings.shortcutGroupUnboundTooltip')">
                      <span class="shrink-0 cursor-help text-[11px] tabular-nums text-muted-foreground/70">
                        {{ t("settings.shortcutGroupUnbound", { count: group.unboundCount }) }}
                      </span>
                    </LightTooltip>
                    <LightTooltip v-if="group.conflictCount > 0" :text="t('settings.shortcutConflictSummaryTooltip', { count: group.conflictCount, pairs: group.conflictPairCount })">
                      <span class="inline-flex shrink-0 cursor-help items-center gap-1 text-[11px] font-medium tabular-nums text-destructive"> <span class="size-[5px] rounded-full bg-current" aria-hidden="true" />{{ group.conflictCount }} </span>
                    </LightTooltip>
                    <LightTooltip v-if="group.crossScopeCount > 0" :text="t('settings.shortcutCrossScopeSummaryTooltip', { count: group.crossScopeCount, pairs: group.crossScopePairCount })">
                      <span class="inline-flex shrink-0 cursor-help items-center gap-1 text-[11px] font-medium tabular-nums text-warning"> <span class="size-[5px] rounded-full bg-current" aria-hidden="true" />{{ group.crossScopeCount }} </span>
                    </LightTooltip>
                    <span class="ml-auto hidden truncate text-[11px] text-muted-foreground xl:block">{{ group.hint }}</span>
                    <ChevronDown class="settings-shortcut-chevron h-3.5 w-3.5 shrink-0 text-muted-foreground" :class="{ 'settings-shortcut-chevron--expanded': isShortcutScopeExpanded(group) }" aria-hidden="true" />
                  </header>
                  <div :id="shortcutScopeContentId(group.scope)" class="settings-shortcut-drawer" :class="{ 'settings-shortcut-drawer--expanded': isShortcutScopeExpanded(group) }" :aria-hidden="!isShortcutScopeExpanded(group)" :inert="!isShortcutScopeExpanded(group)">
                    <div class="settings-shortcut-drawer-inner">
                      <div
                        v-for="(definition, index) in group.definitions"
                        :key="definition.id"
                        class="settings-shortcut-row group grid gap-2 border-t border-border/70 px-3 py-2 transition-colors hover:bg-muted/40 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                        :class="index === group.definitions.length - 1 ? 'rounded-b-md' : ''"
                        :style="{ '--shortcut-row-index': index }"
                        :data-conflict="shortcutConflictMap[definition.id] ? 'true' : undefined"
                        :data-cross-scope="shortcutHasCrossScopeConflict(definition) ? 'true' : undefined"
                      >
                        <div class="settings-shortcut-label min-w-0">
                          <div class="flex min-w-0 items-center gap-2">
                            <Label class="min-w-0 truncate leading-none">{{ t(definition.labelKey) }}</Label>
                            <!-- scope 已由分组标题承载，行内不再重复散章 -->
                            <LightTooltip v-if="isShortcutModified(definition)" :text="t('settings.shortcutModifiedTagTooltip')">
                              <span class="shrink-0 cursor-help rounded-sm border border-border/90 px-1 text-[10px] leading-4 text-muted-foreground">
                                {{ t("settings.shortcutModifiedTag") }}
                              </span>
                            </LightTooltip>
                          </div>
                          <p v-if="shortcutReverseHint(definition)" class="mt-1 truncate text-[11px] text-muted-foreground" data-shortcut-reverse-hint>
                            {{ t("settings.shortcutTabSwitcherReverseHint", { shortcut: shortcutReverseHint(definition) }) }}
                          </p>
                        </div>
                        <div class="settings-shortcut-actions min-w-0 text-right">
                          <div class="settings-shortcut-controls flex items-center justify-end gap-1.5">
                            <!-- 冲突解释改为悬停才出现：默认只留胶囊颜色这一条定位线索。 -->
                            <LightTooltip side="left" :disabled="editingShortcutId === definition.id" :text="shortcutConflictHintText(definition)" content-class="max-w-[320px]">
                              <input
                                :data-shortcut-input="definition.id"
                                :value="editingShortcutId === definition.id ? '' : formatShortcutPill(editShortcuts[definition.id])"
                                :style="{
                                  width: editingShortcutId === definition.id ? shortcutPressShortcutInputWidth : `${Math.max(4, formatShortcutPill(editShortcuts[definition.id]).length + 3)}ch`,
                                }"
                                readonly
                                :aria-invalid="shortcutConflicts.includes(definition.id)"
                                :placeholder="t('settings.shortcutPressShortcut')"
                                class="settings-shortcut-pill h-7 w-auto min-w-12 max-w-64 shrink-0 cursor-default rounded-[6px] border border-transparent bg-muted px-2.5 text-center font-mono text-[13px] font-semibold text-foreground/75 shadow-inner outline-none selection:bg-transparent placeholder:text-muted-foreground aria-invalid:border-destructive/55 aria-invalid:text-destructive"
                                :class="editingShortcutId === definition.id ? 'max-w-64 cursor-text border-border/80 bg-background text-left text-foreground shadow-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35' : ''"
                                @keydown="(event: KeyboardEvent) => onShortcutKeydown(definition.id, event)"
                                @keyup="(event: KeyboardEvent) => onShortcutKeyup(definition.id, event)"
                                @blur="modifierDoubleTapRecorder.reset"
                                @compositionstart="modifierDoubleTapRecorder.cancel"
                                :title="definition.supportsModifierDoubleTap ? t('settings.shortcutModifierDoubleTapHint') : undefined"
                              />
                            </LightTooltip>
                            <Button
                              v-if="editingShortcutId !== definition.id"
                              type="button"
                              variant="ghost"
                              size="icon"
                              class="settings-shortcut-action-button settings-shortcut-action-button--fix h-7 w-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                              :aria-label="t('settings.shortcutPressShortcut')"
                              @click="focusShortcutInput(definition.id)"
                            >
                              <Pencil class="h-4 w-4" />
                            </Button>
                            <Button v-else type="button" variant="ghost" size="sm" class="h-7 shrink-0 px-2 text-sm font-medium text-muted-foreground hover:text-foreground" @click="cancelShortcutEdit">
                              {{ t("settings.cancel") }}
                            </Button>
                            <Button
                              v-if="editingShortcutId !== definition.id"
                              type="button"
                              variant="ghost"
                              size="icon"
                              class="settings-shortcut-action-button settings-shortcut-action-button--fix h-7 w-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                              :aria-label="t('settings.reset')"
                              @click="resetShortcut(definition.id)"
                            >
                              <RotateCcw class="h-4 w-4" />
                            </Button>
                            <Button
                              v-if="editingShortcutId !== definition.id && editShortcuts[definition.id]"
                              type="button"
                              variant="ghost"
                              size="icon"
                              class="settings-shortcut-action-button h-7 w-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
                              :aria-label="t('settings.shortcutClear')"
                              @click="clearShortcut(definition.id)"
                            >
                              <X class="h-4 w-4" />
                            </Button>
                            <span v-else-if="editingShortcutId !== definition.id" class="h-7 w-7 shrink-0" aria-hidden="true" />
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
              </div>

              <div class="mt-6 border-t border-border/70 pt-6" data-settings-search-id="sql-shortcuts">
                <div class="mb-4 flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <h3 class="text-sm font-medium">{{ t("settings.sqlShortcutsTitle") }}</h3>
                    <p class="mt-1 text-sm text-muted-foreground">
                      {{ t("settings.sqlShortcutsDescription") }}
                    </p>
                  </div>
                  <Button variant="outline" size="sm" class="shrink-0" @click="openAddSqlShortcutDialog">
                    <Plus class="mr-2 h-4 w-4" />
                    {{ t("settings.sqlShortcutsAdd") }}
                  </Button>
                </div>

                <div v-if="editSqlShortcuts.length === 0" class="rounded-md border border-dashed border-border/70 px-3 py-8 text-center text-sm text-muted-foreground">
                  {{ t("settings.sqlShortcutsEmpty") }}
                </div>
                <div v-else class="overflow-x-auto rounded-md border">
                  <table class="w-full min-w-[900px] text-sm">
                    <thead>
                      <tr class="border-b bg-muted/50">
                        <th class="px-3 py-2 text-left font-medium whitespace-nowrap">{{ t("settings.sqlShortcutsLabel") }}</th>
                        <th class="px-3 py-2 text-left font-medium whitespace-nowrap">{{ t("settings.sqlShortcutsSource") }}</th>
                        <th class="px-3 py-2 text-left font-medium whitespace-nowrap">{{ t("settings.shortcutPressShortcut") }}</th>
                        <th class="px-3 py-2 text-left font-medium whitespace-nowrap">{{ t("settings.sqlShortcutsDatabaseTypes") }}</th>
                        <th class="px-3 py-2 text-left font-medium whitespace-nowrap">{{ t("settings.snippetsStatus") }}</th>
                        <th class="px-3 py-2 text-left font-medium whitespace-nowrap">{{ t("settings.sqlShortcutsSql") }}</th>
                        <th class="px-3 py-2 w-20"></th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="action in editSqlShortcuts" :key="action.id" class="border-b last:border-b-0 hover:bg-muted/30" :class="action.enabled === false ? 'text-muted-foreground' : ''">
                        <td class="px-3 py-2">{{ sqlShortcutDisplayLabel(action) }}</td>
                        <td class="px-3 py-2">
                          <Badge variant="outline" class="h-5 rounded-md px-1.5 text-[11px]" :class="isBuiltinSqlShortcut(action.id) ? 'border-primary/40 text-primary' : 'text-muted-foreground'">
                            {{ isBuiltinSqlShortcut(action.id) ? t("settings.sqlShortcutsSourceBuiltin") : t("settings.sqlShortcutsSourceCustom") }}
                          </Badge>
                        </td>
                        <td class="px-3 py-2">
                          <Badge variant="outline" class="h-5 rounded-md px-1.5 font-mono text-[11px] text-muted-foreground">
                            {{ action.shortcut ? formatShortcutPill(action.shortcut) : t("settings.sqlShortcutsUnbound") }}
                          </Badge>
                        </td>
                        <td class="max-w-[180px] truncate px-3 py-2 text-xs text-muted-foreground" :title="sqlShortcutDatabaseTypesLabel(action)">
                          {{ sqlShortcutDatabaseTypesLabel(action) }}
                        </td>
                        <td class="px-3 py-2">
                          <div class="flex items-center gap-2">
                            <Switch :id="`sql-shortcut-enabled-${action.id}`" :model-value="action.enabled !== false" size="sm" :aria-label="t('settings.sqlShortcutsToggle')" @update:model-value="(value: boolean) => setSqlShortcutEnabled(action.id, value)" />
                            <Label :for="`sql-shortcut-enabled-${action.id}`" class="text-xs font-normal text-muted-foreground">
                              {{ action.enabled === false ? t("settings.snippetsDisabled") : t("settings.snippetsEnabled") }}
                            </Label>
                          </div>
                        </td>
                        <td class="max-w-[300px] truncate px-3 py-2 font-mono text-xs text-muted-foreground" :title="sqlShortcutListSql(action)">{{ sqlShortcutListSql(action) }}</td>
                        <td class="px-3 py-2">
                          <div class="flex items-center gap-1">
                            <Button variant="ghost" size="icon-xs" @click="openEditSqlShortcutDialog(action)">
                              <Pencil class="size-3.5" />
                            </Button>
                            <Button v-if="!isBuiltinSqlShortcut(action.id)" variant="ghost" size="icon-xs" @click="confirmDeleteSqlShortcut(action)">
                              <Trash2 class="size-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p v-if="hasSqlShortcutConflicts" class="mt-2 text-xs text-destructive">
                  {{ t("settings.shortcutConflict") }}
                </p>
              </div>
            </section>

            <!-- Snippets Tab -->
            <section v-else-if="activeSettingsTab === 'snippets'" data-settings-search-id="snippets" :class="['flex flex-col gap-4 py-2', settingsSearchTargetClass('snippets')]">
              <div class="flex items-center justify-between">
                <p class="text-sm text-muted-foreground">
                  {{ t("settings.snippetsDescription") }}
                </p>
                <div class="flex shrink-0 items-center gap-2">
                  <Button v-if="selectedSnippetCount > 0" variant="outline" size="sm" @click="deleteSelectedSnippets">
                    <Trash2 class="mr-2 h-4 w-4" />
                    {{ t("settings.snippetsDeleteSelected", { count: selectedSnippetCount }) }}
                  </Button>
                  <Button variant="outline" size="sm" :disabled="snippetsImporting" @click="onImportSnippetsClick">
                    <Loader2 v-if="snippetsImporting" class="mr-2 h-4 w-4 animate-spin" />
                    <Upload v-else class="mr-2 h-4 w-4" />
                    {{ t("settings.snippetsImport") }}
                  </Button>
                  <Button variant="outline" size="sm" :disabled="snippetsExporting || editSnippets.length === 0" @click="onExportSnippetsClick">
                    <Loader2 v-if="snippetsExporting" class="mr-2 h-4 w-4 animate-spin" />
                    <Download v-else class="mr-2 h-4 w-4" />
                    {{ t("settings.snippetsExport") }}
                  </Button>
                  <Button variant="outline" size="sm" @click="openAddSnippetDialog">
                    <Plus class="mr-2 h-4 w-4" />
                    {{ t("settings.snippetsAdd") }}
                  </Button>
                </div>
              </div>

              <div data-settings-search-id="snippet-trigger-key" :class="['settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2', settingsSearchTargetClass('snippet-trigger-key')]">
                <div class="min-w-0 space-y-1">
                  <Label>{{ t("settings.snippetTriggerKey") }}</Label>
                  <p class="text-xs leading-tight text-muted-foreground">
                    {{ t("settings.snippetTriggerKeyDescription") }}
                  </p>
                </div>
                <Select :model-value="editSnippetTriggerKey" @update:model-value="onSnippetTriggerKeyChange">
                  <SelectTrigger class="h-8 w-44 shrink-0">
                    <SelectValue :placeholder="t('settings.snippetTriggerKey')" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="tab">{{ t("settings.snippetTriggerKeyTab") }}</SelectItem>
                    <SelectItem value="space">{{ t("settings.snippetTriggerKeySpace") }}</SelectItem>
                    <SelectItem value="both">{{ t("settings.snippetTriggerKeyBoth") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div class="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                <p>{{ t("settings.snippetsPlaceholderHint") }}</p>
                <pre class="mt-2 overflow-x-auto whitespace-pre-wrap rounded bg-background/70 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-foreground">
SELECT t.*
FROM ${1:table} t
WHERE t.del_flag = 0
LIMIT 100;</pre>
              </div>

              <div class="flex items-center gap-2">
                <div class="relative w-full max-w-sm">
                  <Search class="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input v-model="snippetFilter" :placeholder="t('settings.snippetsFilterPlaceholder')" class="pl-8" autocomplete="off" spellcheck="false" />
                </div>
                <p v-if="snippetFilter.trim()" class="whitespace-nowrap text-xs text-muted-foreground">
                  {{ t("settings.snippetsFilterCount", { shown: visibleSnippets.length, total: editSnippets.length }) }}
                </p>
                <Button v-if="snippetFilter" variant="ghost" size="sm" class="h-7 shrink-0 px-2" :aria-label="t('settings.snippetsFilterClear')" @click="snippetFilter = ''">
                  <X class="h-3.5 w-3.5" />
                </Button>
              </div>

              <div class="overflow-x-auto rounded-md border">
                <table class="w-full min-w-[760px] text-sm">
                  <thead>
                    <tr class="border-b bg-muted/50">
                      <th class="px-3 py-2 w-10">
                        <input type="checkbox" class="h-3.5 w-3.5 accent-primary" :checked="allSnippetsSelected" :aria-label="t('settings.snippetsSelectAll')" @change="toggleAllSnippetsSelected(($event.target as HTMLInputElement).checked)" />
                      </th>
                      <th class="px-3 py-2 text-left font-medium whitespace-nowrap">
                        {{ t("settings.snippetsLabel") }}
                      </th>
                      <th class="px-3 py-2 text-left font-medium whitespace-nowrap">
                        {{ t("settings.snippetsPrefix") }}
                      </th>
                      <th class="px-3 py-2 text-left font-medium whitespace-nowrap">
                        {{ t("settings.snippetsStatus") }}
                      </th>
                      <th class="px-3 py-2 text-left font-medium whitespace-nowrap">
                        {{ t("settings.snippetsBody") }}
                      </th>
                      <th class="px-3 py-2 w-20"></th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-if="visibleSnippets.length === 0" class="hover:bg-muted/30">
                      <td colspan="6" class="px-3 py-8 text-center text-sm text-muted-foreground">
                        {{ t("settings.snippetsFilterNoMatch") }}
                      </td>
                    </tr>
                    <tr v-for="snippet in visibleSnippets" :key="snippet.id" class="border-b last:border-b-0 hover:bg-muted/30" :class="snippet.enabled === false ? 'text-muted-foreground' : ''">
                      <td class="px-3 py-2">
                        <input
                          type="checkbox"
                          class="h-3.5 w-3.5 accent-primary"
                          :checked="selectedSnippetIds.has(snippet.id)"
                          :aria-label="t('settings.snippetsSelectSnippet')"
                          @click="handleSnippetCheckboxClick($event, snippet)"
                          @change="handleSnippetCheckboxChange(snippet, ($event.target as HTMLInputElement).checked)"
                        />
                      </td>
                      <td class="px-3 py-2">{{ snippet.label }}</td>
                      <td class="px-3 py-2">
                        <Badge variant="outline" class="h-5 rounded-md px-1.5 text-[11px] font-mono text-muted-foreground">
                          {{ snippet.prefix }}
                        </Badge>
                      </td>
                      <td class="px-3 py-2">
                        <div class="flex items-center gap-2">
                          <Switch :id="`snippet-enabled-${snippet.id}`" :model-value="snippet.enabled !== false" size="sm" :aria-label="t('settings.snippetsToggle')" @update:model-value="(value: boolean) => setSnippetEnabled(snippet.id, value)" />
                          <Label :for="`snippet-enabled-${snippet.id}`" class="text-xs font-normal text-muted-foreground">
                            {{ snippet.enabled === false ? t("settings.snippetsDisabled") : t("settings.snippetsEnabled") }}
                          </Label>
                        </div>
                      </td>
                      <td class="px-3 py-2 font-mono text-xs text-muted-foreground max-w-[300px] truncate">
                        {{ snippet.body }}
                      </td>
                      <td class="px-3 py-2">
                        <div class="flex items-center gap-1">
                          <Button variant="ghost" size="icon-xs" @click="openEditSnippetDialog(snippet)">
                            <Pencil class="size-3.5" />
                          </Button>
                          <Button variant="ghost" size="icon-xs" @click="confirmDeleteSnippet(snippet)">
                            <Trash2 class="size-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <input ref="snippetsFileInputRef" type="file" accept=".json,.code-snippets,application/json" class="hidden" @change="handleSnippetsFileInputChange" />
            </section>

            <section v-else-if="activeSettingsTab === 'backups'" data-settings-search-id="backups" :class="['py-2', settingsSearchTargetClass('backups')]">
              <ScheduledDatabaseBackupSettings />
            </section>

            <section v-else-if="activeSettingsTab === 'sync'" data-settings-search-id="sync" :class="['py-2', settingsSearchTargetClass('sync')]">
              <Tabs v-model="syncMethodTab" class="w-full">
                <TabsList :class="['grid w-full', isWeb ? 'grid-cols-3' : 'grid-cols-4']">
                  <TabsTrigger value="webdav">WebDAV</TabsTrigger>
                  <TabsTrigger value="s3">S3</TabsTrigger>
                  <TabsTrigger value="snippet">{{ t("settings.syncSnippetTitle") }}</TabsTrigger>
                  <TabsTrigger v-if="!isWeb" value="local">{{ t("settings.localBackupTitle") }}</TabsTrigger>
                </TabsList>

                <TabsContent value="webdav" data-settings-search-id="sync-webdav" :class="['mt-5 space-y-5', settingsSearchTargetClass('sync-webdav')]">
                  <div class="space-y-1">
                    <div class="flex items-center gap-2 text-sm font-medium">
                      <Cloud class="h-4 w-4 text-muted-foreground" />
                      {{ t("settings.syncWebDavTitle") }}
                    </div>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.syncWebDavDescription") }}
                    </p>
                    <p v-if="isWeb" class="text-xs text-muted-foreground">
                      {{ t("settings.syncWebDavWebDescription") }}
                    </p>
                  </div>

                  <div class="grid gap-4 md:grid-cols-2">
                    <div class="space-y-2 md:col-span-2">
                      <Label for="webdav-endpoint">{{ t("settings.syncEndpoint") }}</Label>
                      <Input id="webdav-endpoint" v-model="webdavEndpoint" autocomplete="off" placeholder="https://example.com/remote.php/dav/files/user/" />
                    </div>
                    <div class="space-y-2">
                      <Label for="webdav-username">{{ t("settings.syncUsername") }}</Label>
                      <Input id="webdav-username" v-model="webdavUsername" autocomplete="username" />
                    </div>
                    <div class="space-y-2">
                      <Label for="webdav-password">{{ t("settings.syncPassword") }}</Label>
                      <div class="relative">
                        <PasswordInput id="webdav-password" v-model="webdavPassword" :placeholder="webdavHasSavedPassword ? '••••••••' : t('settings.syncPasswordPlaceholder')" :disabled="webdavHasSavedPassword" :show-toggle="!webdavHasSavedPassword" autocomplete="current-password" />
                        <button
                          v-if="webdavHasSavedPassword"
                          type="button"
                          class="absolute right-1 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-3 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                          :title="t('settings.syncClearSavedPassword')"
                          @click="clearWebDavSavedPassword"
                        >
                          <X class="size-3.5" />
                        </button>
                      </div>
                      <div class="flex items-center gap-2 text-xs text-muted-foreground">
                        <label class="flex items-center gap-2">
                          <input v-model="webdavRememberPassword" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                          <span>
                            {{ t("settings.syncRememberWebDavPassword") }}
                            <span v-if="webdavHasSavedPassword">{{ t("settings.syncSavedPassword") }}</span>
                          </span>
                        </label>
                        <HelpTooltip :label="t('settings.syncRememberWebDavPassword')">
                          {{ t("settings.syncRememberWebDavPasswordDescription") }}
                        </HelpTooltip>
                      </div>
                    </div>
                    <div class="space-y-2 md:col-span-2">
                      <Label for="webdav-remote-path">{{ t("settings.syncRemotePath") }}</Label>
                      <Input id="webdav-remote-path" v-model="webdavRemotePath" autocomplete="off" />
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncRemotePathDescription") }}
                      </p>
                    </div>
                    <div class="space-y-2 md:col-span-2">
                      <Label for="webdav-user-agent">{{ t("settings.syncUserAgent") }}</Label>
                      <Input id="webdav-user-agent" v-model="webdavUserAgent" autocomplete="off" placeholder="Zotero/10.0.0" />
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncUserAgentDescription") }}
                      </p>
                    </div>
                    <div class="settings-item space-y-2 md:col-span-2 rounded-md border bg-muted/20 px-3 py-3">
                      <label class="flex items-center gap-2 text-xs">
                        <input v-model="webdavAutoUploadEnabled" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                        <span class="font-medium">{{ t("settings.syncAutoUpload") }}</span>
                      </label>
                      <div class="flex items-center gap-2">
                        <Label for="webdav-auto-upload-interval" class="text-xs text-muted-foreground">{{ t("settings.syncAutoUploadInterval") }}</Label>
                        <Input id="webdav-auto-upload-interval" v-model.number="webdavAutoUploadIntervalMinutes" type="number" min="1" :max="MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES" step="1" class="h-7 w-24 text-xs" :disabled="!webdavAutoUploadEnabled" />
                        <span class="text-xs text-muted-foreground">{{ t("settings.syncAutoUploadMinutes") }}</span>
                      </div>
                      <p class="text-xs text-muted-foreground" aria-live="polite">
                        {{ webdavAutoUploadIntervalHint }}
                      </p>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncAutoUploadDescription") }}
                      </p>
                    </div>
                  </div>

                  <p class="text-xs text-muted-foreground" aria-live="polite">
                    {{ t("settings.syncLastSuccessful", { time: webdavLastSuccessfulSyncText }) }}
                  </p>
                  <div v-if="webdavMessage" class="text-xs" :class="webdavError ? 'text-destructive' : 'text-green-600 dark:text-green-400'">
                    {{ webdavMessage }}
                  </div>
                  <div class="flex flex-wrap items-center justify-end gap-2">
                    <Button variant="outline" size="sm" class="mr-auto" :disabled="!!webdavBusy || !webdavHasConfig" @click="clearWebDavSettings">
                      <Loader2 v-if="webdavBusy === 'clear'" class="mr-1 h-3 w-3 animate-spin" />
                      <Trash2 v-else class="mr-1 h-3 w-3" />
                      {{ t("settings.syncClearConfig") }}
                    </Button>
                    <Button variant="outline" size="sm" :disabled="!webdavReady" @click="testWebDav">
                      <Loader2 v-if="webdavBusy === 'test'" class="mr-1 h-3 w-3 animate-spin" />
                      {{ t("settings.syncTest") }}
                    </Button>
                    <Button variant="outline" size="sm" :disabled="!webdavReady" @click="downloadWebDavSnapshot">
                      <Loader2 v-if="webdavBusy === 'download'" class="mr-1 h-3 w-3 animate-spin" />
                      <Download v-else class="mr-1 h-3 w-3" />
                      {{ t("settings.syncDownload") }}
                    </Button>
                    <Button size="sm" :disabled="!webdavReady" @click="uploadWebDavSnapshot">
                      <Loader2 v-if="webdavBusy === 'upload'" class="mr-1 h-3 w-3 animate-spin" />
                      <Upload v-else class="mr-1 h-3 w-3" />
                      {{ t("settings.syncUpload") }}
                    </Button>
                  </div>
                </TabsContent>

                <TabsContent value="s3" data-settings-search-id="sync-s3" :class="['mt-5 space-y-5', settingsSearchTargetClass('sync-s3')]">
                  <div class="space-y-1">
                    <div class="flex items-center gap-2 text-sm font-medium">
                      <Cloud class="h-4 w-4 text-muted-foreground" />
                      {{ t("settings.syncS3Title") }}
                    </div>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.syncS3Description") }}
                    </p>
                    <p v-if="isWeb" class="text-xs text-muted-foreground">
                      {{ t("settings.syncS3WebDescription") }}
                    </p>
                  </div>

                  <div class="grid gap-4 md:grid-cols-2">
                    <div class="space-y-2 md:col-span-2">
                      <Label for="s3-endpoint">{{ t("settings.syncS3Endpoint") }}</Label>
                      <Input id="s3-endpoint" v-model="s3Endpoint" autocomplete="off" placeholder="https://s3.us-east-1.amazonaws.com" />
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncS3EndpointDescription") }}
                      </p>
                    </div>
                    <div class="space-y-2">
                      <Label for="s3-region">{{ t("settings.syncS3Region") }}</Label>
                      <Input id="s3-region" v-model="s3Region" autocomplete="off" placeholder="us-east-1" />
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncS3RegionDescription") }}
                      </p>
                    </div>
                    <div class="space-y-2">
                      <Label for="s3-bucket">{{ t("settings.syncS3Bucket") }}</Label>
                      <Input id="s3-bucket" v-model="s3Bucket" autocomplete="off" />
                    </div>
                    <div class="space-y-2">
                      <Label for="s3-access-key-id">{{ t("settings.syncS3AccessKeyId") }}</Label>
                      <Input id="s3-access-key-id" v-model="s3AccessKeyId" autocomplete="off" spellcheck="false" />
                    </div>
                    <div class="space-y-2">
                      <Label for="s3-secret-access-key">{{ t("settings.syncS3SecretAccessKey") }}</Label>
                      <div class="relative">
                        <PasswordInput id="s3-secret-access-key" v-model="s3SecretAccessKey" :placeholder="s3HasSavedSecret ? '••••••••' : ''" :disabled="s3HasSavedSecret" :show-toggle="!s3HasSavedSecret" autocomplete="off" />
                        <button
                          v-if="s3HasSavedSecret"
                          type="button"
                          class="absolute right-1 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-3 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                          :title="t('settings.syncClearSavedPassword')"
                          @click="clearS3SavedSecret"
                        >
                          <X class="size-3.5" />
                        </button>
                      </div>
                      <div class="flex items-center gap-2 text-xs text-muted-foreground">
                        <label class="flex items-center gap-2">
                          <input v-model="s3RememberSecret" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                          <span>
                            {{ t("settings.syncS3RememberSecret") }}
                            <span v-if="s3HasSavedSecret">{{ t("settings.syncSavedPassword") }}</span>
                          </span>
                        </label>
                        <HelpTooltip :label="t('settings.syncS3RememberSecret')">
                          {{ t("settings.syncS3RememberSecretDescription") }}
                        </HelpTooltip>
                      </div>
                    </div>
                    <div class="space-y-2 md:col-span-2">
                      <Label for="s3-object-key">{{ t("settings.syncS3ObjectKey") }}</Label>
                      <Input id="s3-object-key" v-model="s3ObjectKey" autocomplete="off" />
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncS3ObjectKeyDescription") }}
                      </p>
                    </div>
                    <div class="space-y-1 md:col-span-2">
                      <label class="flex items-center gap-2 text-xs">
                        <input id="s3-force-path-style" v-model="s3ForcePathStyle" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                        <span class="font-medium">{{ t("settings.syncS3ForcePathStyle") }}</span>
                      </label>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncS3ForcePathStyleDescription") }}
                      </p>
                    </div>
                    <div class="settings-item space-y-2 md:col-span-2 rounded-md border bg-muted/20 px-3 py-3">
                      <label class="flex items-center gap-2 text-xs">
                        <input v-model="s3AutoUploadEnabled" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                        <span class="font-medium">{{ t("settings.syncAutoUpload") }}</span>
                      </label>
                      <div class="flex items-center gap-2">
                        <Label for="s3-auto-upload-interval" class="text-xs text-muted-foreground">{{ t("settings.syncAutoUploadInterval") }}</Label>
                        <Input id="s3-auto-upload-interval" v-model.number="s3AutoUploadIntervalMinutes" type="number" min="1" :max="MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES" step="1" class="h-7 w-24 text-xs" :disabled="!s3AutoUploadEnabled" />
                        <span class="text-xs text-muted-foreground">{{ t("settings.syncAutoUploadMinutes") }}</span>
                      </div>
                      <p class="text-xs text-muted-foreground" aria-live="polite">
                        {{ s3AutoUploadIntervalHint }}
                      </p>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncAutoUploadDescription") }}
                      </p>
                    </div>
                  </div>

                  <p class="text-xs text-muted-foreground" aria-live="polite">
                    {{ t("settings.syncLastSuccessful", { time: s3LastSuccessfulSyncText }) }}
                  </p>
                  <div v-if="s3Message" class="text-xs" :class="s3Error ? 'text-destructive' : 'text-green-600 dark:text-green-400'">
                    {{ s3Message }}
                  </div>
                  <div class="flex flex-wrap justify-end gap-2">
                    <Button variant="outline" size="sm" :disabled="!s3Ready" @click="testS3">
                      <Loader2 v-if="s3Busy === 'test'" class="mr-1 h-3 w-3 animate-spin" />
                      {{ t("settings.syncTest") }}
                    </Button>
                    <Button variant="outline" size="sm" :disabled="!s3Ready" @click="downloadS3Snapshot">
                      <Loader2 v-if="s3Busy === 'download'" class="mr-1 h-3 w-3 animate-spin" />
                      <Download v-else class="mr-1 h-3 w-3" />
                      {{ t("settings.syncDownload") }}
                    </Button>
                    <Button size="sm" :disabled="!s3Ready" @click="uploadS3Snapshot">
                      <Loader2 v-if="s3Busy === 'upload'" class="mr-1 h-3 w-3 animate-spin" />
                      <Upload v-else class="mr-1 h-3 w-3" />
                      {{ t("settings.syncUpload") }}
                    </Button>
                  </div>
                </TabsContent>

                <TabsContent value="snippet" data-settings-search-id="sync-snippet" :class="['mt-5 space-y-5', settingsSearchTargetClass('sync-snippet')]">
                  <div class="space-y-1">
                    <div class="flex items-center justify-between gap-3">
                      <div class="flex items-center gap-2 text-sm font-medium">
                        <Cloud class="h-4 w-4 text-muted-foreground" />
                        {{ t("settings.syncSnippetTitle") }}
                      </div>
                      <Button type="button" variant="ghost" size="sm" class="h-7 px-2 text-xs" @click="openExternalUrl(`https://dbxio.com/${currentLocale() === 'zh-CN' ? 'cn' : 'en'}/docs/cloud-sync`)">
                        <ExternalLink class="mr-1 h-3 w-3" />
                        {{ t("settings.syncSnippetGuide") }}
                      </Button>
                    </div>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.syncSnippetDescription") }}
                    </p>
                  </div>

                  <div class="grid gap-4 rounded-md border p-4 md:grid-cols-2">
                    <div class="space-y-2">
                      <Label>{{ t("settings.syncSnippetProvider") }}</Label>
                      <Select v-model="snippetProvider" :disabled="!!snippetBusy">
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="github">GitHub Gist</SelectItem>
                          <SelectItem value="gitee">{{ t("settings.syncSnippetProviderGitee") }}</SelectItem>
                          <SelectItem value="gitlab">GitLab Snippets</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div v-if="snippetProvider === 'gitlab'" class="space-y-2 md:col-span-2">
                      <Label for="gitlab-instance-url">{{ t("settings.syncGitLabInstance") }}</Label>
                      <Input id="gitlab-instance-url" v-model="snippetInstanceUrl" type="url" autocomplete="url" :disabled="!!snippetBusy" placeholder="https://gitlab.example.com" @blur="commitSnippetInstance" @keydown.enter="commitSnippetInstance" />
                      <p v-if="snippetInstanceError" class="text-xs text-destructive">{{ snippetInstanceError }}</p>
                      <p v-if="activeSnippetInstanceUrl.startsWith('http://')" class="text-xs text-destructive">{{ t("settings.syncGitLabHttpWarning") }}</p>
                    </div>
                    <div class="space-y-2">
                      <Label for="snippet-sync-id">{{ t("settings.syncSnippetId") }}</Label>
                      <Input id="snippet-sync-id" v-model="snippetId" autocomplete="off" :disabled="snippetSyncSettingsLoading || !!snippetBusy" :placeholder="t('settings.syncSnippetIdPlaceholder')" @blur="persistSnippetSyncId" />
                    </div>
                    <div class="space-y-2 md:col-span-2">
                      <Label for="snippet-sync-token">{{ t("settings.syncSnippetToken") }}</Label>
                      <div class="relative">
                        <PasswordInput id="snippet-sync-token" v-model="snippetToken" :placeholder="snippetHasSavedToken ? '••••••••' : ''" :disabled="snippetHasSavedToken" :show-toggle="!snippetHasSavedToken" autocomplete="off" />
                        <button
                          v-if="snippetHasSavedToken"
                          type="button"
                          class="absolute right-1 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                          :title="t('settings.syncClearSavedPassword')"
                          @click="clearSnippetSavedToken"
                        >
                          <X class="size-3.5" />
                        </button>
                      </div>
                      <label class="flex items-center gap-2 text-xs text-muted-foreground">
                        <input v-model="snippetRememberToken" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                        <span>{{ isWeb ? t("settings.syncSnippetRememberTokenWeb") : t("settings.syncSnippetRememberToken") }}</span>
                      </label>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncSnippetTokenDescription") }}
                      </p>
                    </div>
                    <div class="space-y-2 md:col-span-2">
                      <Label for="snippet-sync-passphrase">{{ t("settings.syncSnippetPassphrase") }}</Label>
                      <PasswordInput id="snippet-sync-passphrase" v-model="snippetPassphrase" :placeholder="snippetHasSavedPassphrase ? '••••••••' : ''" :show-toggle="!snippetHasSavedPassphrase || !!snippetPassphrase" autocomplete="new-password" />
                      <div class="flex items-center justify-between gap-3">
                        <label class="flex items-center gap-2 text-xs text-muted-foreground">
                          <input v-model="snippetRememberPassphrase" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                          <span>{{ isWeb ? t("settings.syncSnippetRememberPassphraseWeb") : t("settings.syncSnippetRememberPassphrase") }}</span>
                        </label>
                        <Button v-if="snippetHasSavedPassphrase" type="button" variant="ghost" size="sm" class="h-7 px-2 text-xs" :title="t('settings.syncClearSavedPassword')" @click="clearSnippetSavedPassphrase">
                          <X class="mr-1 size-3.5" />
                          {{ t("settings.syncClearSavedPassword") }}
                        </Button>
                      </div>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncSnippetPassphraseDescription") }}
                      </p>
                      <p class="text-xs text-muted-foreground">
                        {{ isWeb ? t("settings.syncSnippetRememberPassphraseDescriptionWeb") : t("settings.syncSnippetRememberPassphraseDescription") }}
                      </p>
                    </div>
                    <div v-if="!isWeb" class="settings-item space-y-2 md:col-span-2 rounded-md border bg-muted/20 px-3 py-3">
                      <label class="flex items-center gap-2 text-xs">
                        <input v-model="snippetAutoUploadChecked" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" :disabled="!snippetAutoUploadReady && !snippetAutoUploadChecked" />
                        <span class="font-medium">{{ t("settings.syncSnippetAutoUpload") }}</span>
                      </label>
                      <div class="flex items-center gap-2">
                        <Label for="snippet-auto-upload-interval" class="text-xs text-muted-foreground">{{ t("settings.syncSnippetAutoUploadInterval") }}</Label>
                        <Input id="snippet-auto-upload-interval" v-model.number="snippetAutoUploadIntervalMinutes" type="number" min="1" :max="MAX_SNIPPET_AUTO_UPLOAD_INTERVAL_MINUTES" step="1" class="h-7 w-24 text-xs" :disabled="!snippetAutoUploadChecked" />
                        <span class="text-xs text-muted-foreground">{{ t("settings.syncAutoUploadMinutes") }}</span>
                      </div>
                      <p v-if="!snippetAutoUploadProtected" class="text-xs text-muted-foreground" aria-live="polite">
                        {{ snippetAutoUploadIntervalHint }}
                      </p>
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncSnippetAutoUploadDescription") }}
                      </p>
                      <p v-if="!snippetAutoUploadReady" role="status" aria-live="polite" class="border-l-2 border-amber-500 pl-2 text-xs text-amber-700 dark:text-amber-300">
                        {{ snippetAutoUploadSetupHint }}
                      </p>
                    </div>
                    <div class="space-y-2 md:col-span-2">
                      <label class="flex items-center gap-2 text-xs text-muted-foreground">
                        <input v-model="snippetIncludeSecrets" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                        <span>{{ t("settings.syncSnippetIncludeSecrets") }}</span>
                      </label>
                      <label class="flex items-center gap-2 text-xs text-muted-foreground">
                        <input v-model="snippetRestoreSecrets" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                        <span>{{ t("settings.syncSnippetRestoreSecrets") }}</span>
                      </label>
                    </div>
                    <div v-if="snippetIncludeSecrets || snippetRestoreSecrets || legacySnippetId" class="space-y-2 md:col-span-2">
                      <Label for="snippet-sync-secrets-passphrase">{{ t("settings.syncSnippetSecretsPassphrase") }}</Label>
                      <PasswordInput id="snippet-sync-secrets-passphrase" v-model="snippetSecretsPassphrase" autocomplete="new-password" />
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.syncSnippetSecretsPassphraseDescription") }}
                      </p>
                    </div>
                    <div v-if="pendingLegacyCleanupId" class="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive md:col-span-2">
                      <span>{{ t("settings.syncSnippetMigrateLegacyCleanupRequired", { id: pendingLegacyCleanupId }) }}</span>
                      <Button variant="destructive" size="sm" :disabled="!snippetReady" @click="retryLegacySnippetCleanup">
                        <Loader2 v-if="snippetBusy === 'cleanup'" class="mr-1 h-3 w-3 animate-spin" />
                        {{ t("settings.syncSnippetRetryLegacyCleanup") }}
                      </Button>
                    </div>
                    <div class="flex flex-wrap items-center justify-between gap-3 md:col-span-2">
                      <div v-if="snippetMessage || snippetLastUploadDisplay" class="min-w-0 flex-1 space-y-1 text-xs">
                        <p v-if="snippetMessage" :class="snippetError ? 'text-destructive' : 'text-green-600 dark:text-green-400'">{{ snippetMessage }}</p>
                        <p v-if="snippetLastUploadDisplay" class="text-muted-foreground" aria-live="polite">{{ snippetLastUploadDisplay }}</p>
                      </div>
                      <div v-else class="flex-1" />
                      <div class="flex shrink-0 flex-wrap justify-end gap-2">
                        <Button variant="outline" size="sm" :disabled="!snippetReady" @click="testSnippetSync">
                          <Loader2 v-if="snippetBusy === 'test'" class="mr-1 h-3 w-3 animate-spin" />
                          {{ t("settings.syncTest") }}
                        </Button>
                        <Button variant="outline" size="sm" :disabled="!snippetDownloadReady || !snippetId.trim()" @click="downloadSnippetSnapshot">
                          <Loader2 v-if="snippetBusy === 'download'" class="mr-1 h-3 w-3 animate-spin" />
                          <Download v-else class="mr-1 h-3 w-3" />
                          {{ t("settings.syncDownload") }}
                        </Button>
                        <Button size="sm" :disabled="!snippetUploadReady" @click="uploadSnippetSnapshot">
                          <Loader2 v-if="snippetBusy === 'upload'" class="mr-1 h-3 w-3 animate-spin" />
                          <Upload v-else class="mr-1 h-3 w-3" />
                          {{ t("settings.syncUpload") }}
                        </Button>
                        <Button v-if="legacySnippetId" variant="destructive" size="sm" :disabled="!snippetUploadReady" @click="migrateLegacySnippet">
                          <Loader2 v-if="snippetBusy === 'migrate'" class="mr-1 h-3 w-3 animate-spin" />
                          {{ t("settings.syncSnippetMigrateLegacy") }}
                        </Button>
                      </div>
                    </div>
                  </div>
                </TabsContent>

                <TabsContent v-if="!isWeb" value="local" data-settings-search-id="sync-local" :class="['mt-5 space-y-5', settingsSearchTargetClass('sync-local')]">
                  <div class="space-y-1">
                    <div class="flex items-center gap-2 text-sm font-medium">
                      <HardDrive class="h-4 w-4 text-muted-foreground" />
                      {{ t("settings.localBackupTitle") }}
                    </div>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.localBackupDescription") }}
                    </p>
                  </div>

                  <div class="grid gap-4 rounded-md border p-4 md:grid-cols-2">
                    <div class="space-y-2 md:col-span-2">
                      <Label for="local-backup-secrets-passphrase">{{ t("settings.syncSecretsPassphrase") }}</Label>
                      <PasswordInput id="local-backup-secrets-passphrase" v-model="localBackupSecretsPassphrase" autocomplete="new-password" />
                      <p class="text-xs text-muted-foreground">
                        {{ t("settings.localBackupPassphraseDescription") }}
                      </p>
                    </div>
                    <div v-if="localBackupMessage" class="text-xs md:col-span-2" :class="localBackupError ? 'text-destructive' : 'text-green-600 dark:text-green-400'">
                      {{ localBackupMessage }}
                    </div>
                    <div class="flex flex-wrap justify-end gap-2 md:col-span-2">
                      <Button variant="outline" size="sm" :disabled="!!localBackupBusy" @click="chooseLocalBackupImport">
                        <Loader2 v-if="localBackupBusy === 'import'" class="mr-1 h-3 w-3 animate-spin" />
                        <Download v-else class="mr-1 h-3 w-3" />
                        {{ t("settings.localBackupImport") }}
                      </Button>
                      <Button size="sm" :disabled="!!localBackupBusy" @click="chooseLocalBackupExport">
                        <Loader2 v-if="localBackupBusy === 'export'" class="mr-1 h-3 w-3 animate-spin" />
                        <Upload v-else class="mr-1 h-3 w-3" />
                        {{ t("settings.localBackupExport") }}
                      </Button>
                    </div>
                  </div>
                </TabsContent>
              </Tabs>

              <div v-if="syncMethodTab !== 'local'" class="settings-item mt-5 space-y-3 rounded-md border bg-muted/20 px-3 py-3">
                <div class="flex items-center justify-between gap-4">
                  <div class="space-y-1">
                    <Label for="sync-secrets">{{ t("settings.syncSecrets") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t(isWeb ? "settings.syncSecretsDescription" : "settings.syncSecretsSharedDescription") }}
                    </p>
                  </div>
                  <Switch id="sync-secrets" v-model="webdavSyncSecrets" />
                </div>
                <div class="rounded-md border bg-background/60 px-3 py-2 text-xs text-muted-foreground">
                  {{ t("settings.syncSecretNotice") }}
                </div>
                <div v-if="webdavSyncSecrets" class="space-y-2">
                  <Label for="sync-secrets-passphrase">{{ t("settings.syncSecretsPassphrase") }}</Label>
                  <div class="flex items-center gap-2">
                    <PasswordInput id="sync-secrets-passphrase" v-model="webdavSecretsPassphrase" class="min-w-0 flex-1" :placeholder="webdavHasSavedSecretsPassphrase ? '••••••••' : ''" :show-toggle="!webdavHasSavedSecretsPassphrase || !!webdavSecretsPassphrase" autocomplete="new-password" />
                    <Button
                      v-if="webdavHasSavedSecretsPassphrase"
                      type="button"
                      variant="ghost"
                      size="icon"
                      class="h-9 w-9 shrink-0 text-muted-foreground hover:text-foreground"
                      :title="t('settings.syncClearSavedPassword')"
                      :aria-label="t('settings.syncClearSavedPassword')"
                      @click="clearWebDavSyncSecretsPassphrase"
                    >
                      <X class="size-3.5" />
                    </Button>
                  </div>
                  <p class="text-xs text-muted-foreground">
                    {{ t("settings.syncSecretsPassphraseDescription") }}
                  </p>
                </div>
              </div>
              <CloudSyncSelectionDialog
                v-model:open="syncSelectionOpen"
                :mode="syncSelectionMode"
                :catalog="syncSelectionCatalog"
                :default-include-secrets="syncMethodTab === 'snippet' ? (syncSelectionMode === 'restore' ? snippetRestoreSecrets : snippetIncludeSecrets) : syncMethodTab === 'local' ? localBackupCanIncludeSecrets : webdavSyncSecrets"
                :secrets-passphrase-available="syncMethodTab !== 'local' || localBackupCanIncludeSecrets"
                :show-local-export-path="syncMethodTab === 'local' && syncSelectionMode === 'upload'"
                :local-export-path="localBackupPath"
                @choose-local-export-path="chooseLocalBackupPath"
                @confirm="confirmSyncSelection"
              />
            </section>

            <!-- AI Settings Tab -->
            <section v-else-if="activeSettingsTab === 'ai'" data-settings-search-id="ai" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('ai')]">
              <DataMaskingStatusStrip :masking="dataMaskingPolicyDraft" channel="ai_chat" :has-unsaved="dataMaskingDirty" @navigate="navigateToDataMaskingChannel" />
              <!-- Config List View -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-4">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <h3 class="text-sm font-medium">{{ t("ai.configList") }}</h3>
                  <div class="flex flex-wrap items-center justify-end gap-2">
                    <Button type="button" size="sm" @click="aiEnterEditMode()">
                      <Plus class="mr-1 h-3.5 w-3.5" />
                      {{ t("ai.addConfig") }}
                    </Button>
                  </div>
                </div>

                <div v-if="settingsStore.aiConfigs.length === 0" class="rounded-md border border-dashed p-6 text-center">
                  <p class="text-sm text-muted-foreground">
                    {{ t("ai.noAiConfigs") }}
                  </p>
                  <Button type="button" size="sm" class="mt-2" @click="aiEnterEditMode()">
                    <Plus class="mr-1 h-3.5 w-3.5" />
                    {{ t("ai.addConfig") }}
                  </Button>
                </div>

                <div v-else class="space-y-2">
                  <div v-for="config in displayedAiConfigs" :key="config.id" class="flex items-center justify-between rounded-md border p-3" :class="{ 'border-primary bg-primary/5': config.isDefault }">
                    <div class="flex items-center gap-3">
                      <AiProviderLogo :provider="config.provider" :label="getAiProviderPreset(config.provider, config.endpoint).label" :icon-slug="getAiProviderPreset(config.provider, config.endpoint).iconSlug" :icon-path="getAiProviderPreset(config.provider, config.endpoint).iconPath" />
                      <div>
                        <div class="flex items-center gap-2">
                          <span class="text-sm font-medium">{{ config.name }}</span>
                          <Badge v-if="config.isDefault" variant="default" class="h-5 text-[10px]">
                            {{ t("ai.default") }}
                          </Badge>
                        </div>
                        <div class="text-xs text-muted-foreground">
                          {{ getAiProviderPreset(config.provider, config.endpoint).label }}
                        </div>
                      </div>
                    </div>
                    <div class="flex items-center gap-1">
                      <Button v-if="!config.isDefault" type="button" size="sm" variant="ghost" @click="aiSetDefaultConfig(config.id)">
                        {{ t("ai.setDefault") }}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" @click="aiEnterEditMode(config.id)">
                        {{ t("common.edit") }}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" class="text-destructive" @click="aiDeleteConfig(config.id)">
                        {{ t("common.delete") }}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>

              <div v-if="aiConfigListMode === 'list'" data-settings-search-id="ai-typography" class="space-y-3">
                <Separator />
                <div class="settings-item space-y-3 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="flex items-start justify-between gap-3">
                    <div class="space-y-1">
                      <h3 class="text-sm font-medium">{{ t("ai.conversationTypography") }}</h3>
                      <p class="text-xs text-muted-foreground">{{ t("ai.conversationTypographyDescription") }}</p>
                    </div>
                    <Button type="button" size="sm" variant="ghost" class="h-7 shrink-0 gap-1 px-2 text-xs" :disabled="aiTypographySaving || (editAiFontFamily === AI_CONVERSATION_FONT_FAMILY_DEFAULT && Number(editAiFontSize) === AI_CONVERSATION_FONT_SIZE_DEFAULT)" @click="resetAiTypography">
                      <RotateCcw class="h-3.5 w-3.5" />
                      {{ t("settings.reset") }}
                    </Button>
                  </div>
                  <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
                    <div class="min-w-0 space-y-1.5">
                      <Label>{{ t("ai.conversationFontFamily") }}</Label>
                      <SearchableSelect
                        :model-value="editAiFontFamily"
                        :options="aiFontOptions"
                        :placeholder="t('ai.conversationFontFollowInterface')"
                        :search-placeholder="t('settings.searchFont')"
                        :empty-text="t('settings.noFontsFound')"
                        :loading-text="t('settings.loadingFonts')"
                        :disabled="aiTypographySaving"
                        allow-custom
                        clearable
                        :display-name="displayAiFontFamily"
                        :normalize-custom="normalizeAiConversationFontFamilyInput"
                        :trigger-class="appearanceFontSearchTriggerClass"
                        :trigger-icon-class="appearanceFontSearchTriggerIconClass"
                        content-class="w-[var(--reka-popover-trigger-width)] min-w-[260px]"
                        @update:model-value="onAiFontFamilyChange"
                        @update:open="(open: boolean) => open && loadSystemFontOptions()"
                      >
                        <template #trigger-label="{ label, loading }">
                          <span class="truncate" :style="editAiFontFamily ? { fontFamily: editAiFontFamily } : undefined">
                            {{ loading ? t("settings.loadingFonts") : label }}
                          </span>
                        </template>
                        <template #option-label="{ option, label }">
                          <span class="truncate" :style="fontOptionStyle(option, editAiFontFamily)">{{ label }}</span>
                        </template>
                        <template #custom-option-label="{ value }">
                          <span class="truncate" :style="{ fontFamily: value }">
                            {{ t("settings.useCustomFont", { font: readableFontFamily(value) }) }}
                          </span>
                        </template>
                      </SearchableSelect>
                    </div>
                    <div class="space-y-1.5">
                      <Label for="ai-conversation-font-size">{{ t("ai.conversationFontSize") }}</Label>
                      <div class="flex items-center gap-2">
                        <Input
                          id="ai-conversation-font-size"
                          v-model.number="editAiFontSize"
                          type="number"
                          :min="AI_CONVERSATION_FONT_SIZE_MIN"
                          :max="AI_CONVERSATION_FONT_SIZE_MAX"
                          step="1"
                          class="h-8 text-xs"
                          :disabled="aiTypographySaving"
                          @change="commitAiFontSize"
                          @keydown.enter="blurAiFontSizeInput"
                        />
                        <span class="text-xs text-muted-foreground">px</span>
                      </div>
                      <p class="text-[11px] text-muted-foreground">
                        {{ t("ai.conversationFontSizeRange", { min: AI_CONVERSATION_FONT_SIZE_MIN, max: AI_CONVERSATION_FONT_SIZE_MAX }) }}
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              <div v-if="aiConfigListMode === 'list' && !isWeb && !aiCcSwitchPluginAvailable" class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-dashed border-primary/30 bg-primary/5 px-3 py-3">
                <div class="flex min-w-0 items-start gap-3">
                  <PackageSearch class="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <div class="min-w-0 space-y-1">
                    <p class="text-sm font-medium">{{ t("ai.ccSwitchProvider") }}</p>
                    <p class="text-xs leading-relaxed text-muted-foreground">{{ t(aiCcSwitchPluginStatusText) }}</p>
                  </div>
                </div>
                <Button type="button" size="sm" variant="outline" class="shrink-0" @click="emit('open-cc-switch-plugin-center')">
                  <PackageSearch class="mr-1 h-3.5 w-3.5" />
                  {{ t("toolbar.pluginCenter") }}
                </Button>
              </div>

              <!-- Agent Turn Limit (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div>
                  <h3 class="text-sm font-medium">
                    {{ t("ai.maxAgentTurns") }}
                  </h3>
                  <p class="text-xs text-muted-foreground">
                    {{ t("ai.maxAgentTurnsDescription") }}
                  </p>
                </div>
                <div class="flex items-center gap-2">
                  <Input v-model.number="editMaxAgentTurns" type="number" :min="MAX_AGENT_TURNS_MIN" :max="MAX_AGENT_TURNS_MAX" step="1" class="h-8 w-32 text-xs" :placeholder="String(MAX_AGENT_TURNS_DEFAULT)" :disabled="!maxAgentTurnsLoaded || maxAgentTurnsSaving" />
                  <span class="text-xs" :class="maxAgentTurnsOutOfRange(editMaxAgentTurns) ? 'text-destructive' : 'text-muted-foreground'">
                    {{
                      t("ai.maxAgentTurnsRange", {
                        min: MAX_AGENT_TURNS_MIN,
                        max: MAX_AGENT_TURNS_MAX,
                        default: MAX_AGENT_TURNS_DEFAULT,
                      })
                    }}
                  </span>
                  <div class="flex-1"></div>
                  <Button v-if="maxAgentTurnsLoadError" type="button" size="sm" variant="outline" :disabled="maxAgentTurnsLoading" @click="loadMaxAgentTurnsSetting">
                    {{ t("common.retry") }}
                  </Button>
                  <Button type="button" size="sm" :disabled="!maxAgentTurnsLoaded || maxAgentTurnsSaving || maxAgentTurnsOutOfRange(editMaxAgentTurns)" @click="saveMaxAgentTurnsSetting">
                    {{ maxAgentTurnsSaving ? t("common.processing") : t("common.save") }}
                  </Button>
                </div>
              </div>

              <!-- Web Search (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" :class="['space-y-3', settingsSearchTargetClass('ai-web-search')]" data-settings-search-id="ai-web-search">
                <Separator />
                <div>
                  <h3 class="text-sm font-medium">
                    {{ t("ai.webSearchTitle") }}
                  </h3>
                  <p class="text-xs text-muted-foreground">
                    {{ t("ai.webSearchDescription") }}
                  </p>
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="ai-web-search-enabled">
                      {{ t("ai.webSearchEnabled") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("ai.webSearchEnabledDescription") }}
                    </p>
                  </div>
                  <Switch id="ai-web-search-enabled" :model-value="editWebSearchEnabled" :disabled="!webSearchLoaded || webSearchLoading || webSearchSaving" @update:model-value="(value) => (editWebSearchEnabled = Boolean(value))" />
                </div>
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="ai-web-search-toggle-mode">
                      {{ t("ai.webSearchToggleMode") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("ai.webSearchToggleModeDescription") }}
                    </p>
                  </div>
                  <Select :model-value="editWebSearchToggleMode" :disabled="!webSearchLoaded || webSearchSaving" @update:model-value="(value) => (editWebSearchToggleMode = resolveWebSearchToggleMode(value))">
                    <SelectTrigger id="ai-web-search-toggle-mode" class="h-8 w-48 shrink-0 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="per_message">{{ t("ai.webSearchToggleModePerMessage") }}</SelectItem>
                      <SelectItem value="sticky">{{ t("ai.webSearchToggleModeSticky") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div class="grid gap-3 sm:grid-cols-2">
                  <div class="space-y-1.5">
                    <Label for="ai-web-search-provider">{{ t("ai.webSearchProvider") }}</Label>
                    <Select :model-value="editWebSearchProvider" :disabled="!webSearchLoaded || webSearchSaving" @update:model-value="(value) => (editWebSearchProvider = value as WebSearchProviderKind)">
                      <SelectTrigger id="ai-web-search-provider" class="h-8 w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="tavily">{{ t("ai.webSearchProviderTavily") }}</SelectItem>
                        <SelectItem value="exa_mcp">{{ t("ai.webSearchProviderExaMcp") }}</SelectItem>
                        <SelectItem value="deepseek">{{ t("ai.webSearchProviderDeepSeek") }}</SelectItem>
                        <SelectItem value="searxng">{{ t("ai.webSearchProviderSearXng") }}</SelectItem>
                      </SelectContent>
                    </Select>
                    <p class="text-[11px] text-muted-foreground">{{ webSearchProviderDescription }}</p>
                  </div>
                  <div v-if="webSearchSupportsAuth" class="space-y-1.5">
                    <Label for="ai-web-search-auth">{{ t("ai.webSearchAuthMode") }}</Label>
                    <Select :model-value="editWebSearchAuthMode" :disabled="!webSearchLoaded || webSearchSaving" @update:model-value="(value) => (editWebSearchAuthMode = value as TavilyAuthMode | ExaMcpAuthMode)">
                      <SelectTrigger id="ai-web-search-auth" class="h-8 w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <template v-if="editWebSearchProvider === 'tavily'">
                          <SelectItem value="keyless">{{ t("ai.webSearchAuthKeyless") }}</SelectItem>
                          <SelectItem value="api_key">{{ t("ai.webSearchAuthApiKey") }}</SelectItem>
                        </template>
                        <template v-else>
                          <SelectItem value="anonymous">{{ t("ai.webSearchAuthAnonymous") }}</SelectItem>
                          <SelectItem value="api_key">{{ t("ai.webSearchAuthApiKey") }}</SelectItem>
                        </template>
                      </SelectContent>
                    </Select>
                  </div>
                  <div class="space-y-1.5 sm:col-span-2">
                    <Label for="ai-web-search-endpoint">{{ t("ai.webSearchEndpoint") }}</Label>
                    <Input id="ai-web-search-endpoint" v-model="editWebSearchEndpoint" class="h-8 text-xs" :placeholder="webSearchEndpointPlaceholder" :disabled="!webSearchLoaded || webSearchSaving" />
                  </div>
                  <div v-if="webSearchShowApiKey" class="space-y-1.5 sm:col-span-2">
                    <Label for="ai-web-search-api-key">{{ t("ai.webSearchApiKey") }}</Label>
                    <Input id="ai-web-search-api-key" v-model="editWebSearchApiKey" type="password" autocomplete="off" class="h-8 text-xs" :placeholder="webSearchApiKeyPlaceholder" :disabled="!webSearchLoaded || webSearchSaving" />
                  </div>
                </div>
                <p class="text-[11px] text-muted-foreground">{{ t("ai.webSearchPrivacyNote") }}</p>
                <div class="flex items-center justify-end gap-2">
                  <Button v-if="webSearchLoadError" type="button" size="sm" variant="outline" :disabled="webSearchLoading" @click="loadWebSearchSetting">
                    {{ t("common.retry") }}
                  </Button>
                  <Button type="button" size="sm" :disabled="!webSearchLoaded || webSearchSaving" @click="saveWebSearchSetting">
                    {{ webSearchSaving ? t("common.processing") : t("common.save") }}
                  </Button>
                </div>
              </div>

              <!-- Default AI Mode (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div>
                  <h3 class="text-sm font-medium">
                    {{ t("ai.defaultAiMode") }}
                  </h3>
                  <p class="text-xs text-muted-foreground">
                    {{ t("ai.defaultAiModeDescription") }}
                  </p>
                </div>
                <div class="flex items-center gap-2">
                  <div class="flex items-center gap-1 rounded-md border p-0.5">
                    <button type="button" class="rounded-sm px-2.5 py-1 text-xs" :class="settingsStore.defaultAiMode === 'ask' ? 'bg-accent text-accent-foreground font-medium' : 'text-muted-foreground hover:text-foreground'" @click="settingsStore.setDefaultAiMode('ask')">
                      {{ t("ai.modes.ask") }}
                    </button>
                    <button type="button" class="rounded-sm px-2.5 py-1 text-xs" :class="settingsStore.defaultAiMode === 'agent' ? 'bg-accent text-accent-foreground font-medium' : 'text-muted-foreground hover:text-foreground'" @click="settingsStore.setDefaultAiMode('agent')">
                      {{ t("ai.modes.agent") }}
                    </button>
                  </div>
                  <div class="flex-1"></div>
                </div>
              </div>

              <!-- Default auto intent routing (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="ai-default-auto-routing">
                      {{ t("ai.defaultAutoRouting") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("ai.defaultAutoRoutingDescription") }}
                    </p>
                  </div>
                  <Switch id="ai-default-auto-routing" :model-value="settingsStore.defaultAutoRouting" @update:model-value="(value) => settingsStore.setDefaultAutoRouting(Boolean(value))" />
                </div>
              </div>

              <!-- Restore last AI conversation (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="ai-restore-last-conversation">
                      {{ t("ai.restoreLastConversation") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("ai.restoreLastConversationDescription") }}
                    </p>
                  </div>
                  <Switch id="ai-restore-last-conversation" :model-value="settingsStore.restoreLastConversation" @update:model-value="(value) => settingsStore.setRestoreLastConversation(Boolean(value))" />
                </div>
              </div>

              <!-- Send query results to AI (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="ai-include-query-result">
                      {{ t("ai.includeQueryResult") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("ai.includeQueryResultDescription") }}
                    </p>
                  </div>
                  <Switch id="ai-include-query-result" :model-value="settingsStore.includeQueryResult" @update:model-value="(value) => settingsStore.setIncludeQueryResult(Boolean(value))" />
                </div>
              </div>

              <!-- AI SQL Apply Target (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="min-w-0 space-y-1">
                    <Label for="ai-sql-apply-target">
                      {{ t("settings.aiSqlApplyTarget") }}
                    </Label>
                    <p class="text-xs text-muted-foreground">
                      {{ editAiSqlApplyTargetMode === "current" ? t("settings.aiSqlApplyTargetCurrentDescription") : editAiSqlApplyTargetMode === "first" ? t("settings.aiSqlApplyTargetFirstDescription") : t("settings.aiSqlApplyTargetNewDescription") }}
                    </p>
                  </div>
                  <Select
                    :model-value="editAiSqlApplyTargetMode"
                    @update:model-value="
                      (value) => {
                        const mode = value as AiSqlApplyTargetMode;
                        editAiSqlApplyTargetMode = mode;
                        void settingsStore.updateEditorSettingsAndPersist({ aiSqlApplyTargetMode: mode });
                      }
                    "
                  >
                    <SelectTrigger id="ai-sql-apply-target" class="h-8 w-44 shrink-0 px-2 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="current">{{ t("settings.aiSqlApplyTargetCurrent") }}</SelectItem>
                      <SelectItem value="first">{{ t("settings.aiSqlApplyTargetFirst") }}</SelectItem>
                      <SelectItem value="new">{{ t("settings.aiSqlApplyTargetNew") }}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <!-- Custom skill directory (list mode, global, desktop-only) -->
              <div v-if="aiConfigListMode === 'list' && !isWeb" class="space-y-3">
                <Separator />
                <div class="settings-item space-y-2 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="flex items-center justify-between gap-4">
                    <div class="space-y-1">
                      <Label for="ai-custom-skill-root">{{ t("settings.aiSkillRoot") }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t("settings.aiSkillRootDesc") }}</p>
                    </div>
                    <Switch id="ai-custom-skill-root" :model-value="settingsStore.desktopSettings.custom_ai_skill_root_enabled === true" @update:model-value="(value) => settingsStore.updateDesktopSettings({ custom_ai_skill_root_enabled: Boolean(value) })" />
                  </div>
                  <div class="flex items-center gap-2">
                    <Input v-model="customSkillRootDraft" :placeholder="t('settings.aiSkillRootPath')" :disabled="settingsStore.desktopSettings.custom_ai_skill_root_enabled !== true" class="h-8 flex-1 font-mono text-xs" @blur="commitCustomSkillRoot" @keydown.enter="commitCustomSkillRoot" />
                    <Button variant="outline" size="sm" class="h-8 shrink-0 px-2" :disabled="settingsStore.desktopSettings.custom_ai_skill_root_enabled !== true" :aria-label="t('settings.aiSkillRootBrowse')" @click="pickCustomSkillRoot">
                      <FolderOpen class="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                <!-- Default off: a skill listing rides in every request once this is
                     on, even with nothing selected (prd 09-30 Req 5). -->
                <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
                  <div class="space-y-1">
                    <Label for="ai-skill-auto-enabled">{{ t("settings.aiSkillAutoEnabled") }}</Label>
                    <p class="text-xs text-muted-foreground">{{ t("settings.aiSkillAutoEnabledDesc") }}</p>
                  </div>
                  <Switch id="ai-skill-auto-enabled" :model-value="settingsStore.desktopSettings.custom_ai_skill_auto_enabled === true" @update:model-value="(value) => settingsStore.updateDesktopSettings({ custom_ai_skill_auto_enabled: Boolean(value) })" />
                </div>
              </div>

              <!-- Max Retries (list mode, global) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div>
                  <h3 class="text-sm font-medium">
                    {{ t("ai.maxRetriesGlobal") }}
                  </h3>
                  <p class="text-xs text-muted-foreground">
                    {{ t("ai.maxRetriesGlobalDescription") }}
                  </p>
                </div>
                <div class="flex items-center gap-2">
                  <Input v-model.number="editMaxRetries" type="number" min="0" max="10" step="1" class="h-8 w-32 text-xs" placeholder="2" :disabled="!maxRetriesLoaded || maxRetriesSaving" />
                  <span class="text-xs" :class="maxRetriesOutOfRange(editMaxRetries) ? 'text-destructive' : 'text-muted-foreground'">
                    {{ t("ai.maxRetriesRange", { min: 0, max: 10, default: 2 }) }}
                  </span>
                  <div class="flex-1"></div>
                  <Button v-if="maxRetriesLoadError" type="button" size="sm" variant="outline" :disabled="maxRetriesLoading" @click="loadMaxRetriesSetting">
                    {{ t("common.retry") }}
                  </Button>
                  <Button type="button" size="sm" :disabled="!maxRetriesLoaded || maxRetriesSaving || maxRetriesOutOfRange(editMaxRetries)" @click="saveMaxRetriesSetting">
                    {{ maxRetriesSaving ? t("common.processing") : t("common.save") }}
                  </Button>
                </div>
              </div>

              <!-- Global Custom Instructions (list mode) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div>
                  <h3 class="text-sm font-medium">
                    {{ t("ai.globalInstructions") }}
                  </h3>
                  <p class="text-xs text-muted-foreground">
                    {{ t("ai.globalInstructionsDescription") }}
                  </p>
                </div>
                <textarea v-model="editGlobalInstructions" class="w-full rounded-md border bg-background px-3 py-2 text-xs font-mono resize-y min-h-[80px]" rows="4" :placeholder="t('ai.globalInstructionsDescription')"></textarea>
                <div class="flex items-center justify-between">
                  <span class="text-xs" :class="globalInstructionsTooLong() ? 'text-destructive' : 'text-muted-foreground'">
                    {{
                      t("ai.globalInstructionsCharCount", {
                        count: promptTemplateCharacterCount(editGlobalInstructions),
                        max: GLOBAL_INSTRUCTIONS_MAX,
                      })
                    }}
                  </span>
                  <Button type="button" size="sm" :disabled="!promptTemplateStore.isLoaded || globalInstructionsTooLong() || globalInstructionsSaving" @click="saveGlobalInstructions">
                    {{ globalInstructionsSaving ? t("common.processing") : t("ai.globalInstructionsSave") }}
                  </Button>
                </div>
              </div>

              <!-- Prompt Templates Management (list mode) -->
              <div v-if="aiConfigListMode === 'list'" class="space-y-3">
                <Separator />
                <div class="flex items-center justify-between">
                  <div>
                    <h3 class="text-sm font-medium">
                      {{ t("ai.promptTemplates") }}
                    </h3>
                    <p class="text-xs text-muted-foreground">
                      {{ t("ai.promptTemplatesDescription") }}
                    </p>
                  </div>
                  <Button v-if="!templateFormOpen" type="button" size="sm" @click="openNewTemplate">
                    <Plus class="mr-1 h-3.5 w-3.5" />
                    {{ t("ai.promptTemplateNew") }}
                  </Button>
                </div>

                <!-- Template list -->
                <div v-if="!templateFormOpen && promptTemplateStore.templates.length > 0" class="space-y-1.5">
                  <div v-for="tpl in promptTemplateStore.templates" :key="tpl.id" class="flex items-center justify-between rounded-md border p-3">
                    <div class="min-w-0 flex-1">
                      <div class="text-sm font-medium truncate">
                        {{ tpl.name }}
                      </div>
                      <div class="text-xs text-muted-foreground truncate">{{ tpl.content.slice(0, 100) }}{{ tpl.content.length > 100 ? "..." : "" }}</div>
                      <div v-if="defaultDbTypesForTemplate(tpl.id).length > 0" class="mt-1 flex flex-wrap gap-1">
                        <Badge v-for="dbType in defaultDbTypesForTemplate(tpl.id)" :key="dbType" variant="secondary" class="px-1.5 py-0 text-[10px]">
                          {{ dbTypeLabel(dbType) }}
                        </Badge>
                      </div>
                    </div>
                    <div class="flex items-center gap-1 shrink-0 ml-2">
                      <Popover :open="templateDefaultsOpenId === tpl.id" @update:open="(open) => (templateDefaultsOpenId = open ? tpl.id : '')">
                        <PopoverTrigger as-child>
                          <Button type="button" size="sm" variant="ghost" :class="defaultDbTypesForTemplate(tpl.id).length > 0 ? 'text-amber-500' : ''" :title="t('ai.templateSetDefault')" :aria-label="t('ai.templateSetDefault')">
                            <Star class="h-3.5 w-3.5" />
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent align="end" class="w-60 p-2">
                          <p class="mb-1 px-1 text-xs font-medium">{{ t("ai.templateDefaultsTitle") }}</p>
                          <div class="max-h-48 overflow-auto">
                            <button v-for="dbType in dbTypeOptions" :key="dbType" type="button" class="flex w-full items-center gap-2 rounded-sm px-1 py-1 text-xs hover:bg-muted" @click="toggleTemplateDefault(dbType, tpl.id)">
                              <div class="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border" :class="templateHasDefault(dbType, tpl.id) ? 'border-primary bg-primary text-primary-foreground' : ''">
                                <Check v-if="templateHasDefault(dbType, tpl.id)" class="h-3 w-3" />
                              </div>
                              {{ dbTypeLabel(dbType) }}
                            </button>
                          </div>
                          <p v-if="defaultDbTypesForTemplate(tpl.id).length === 0" class="mt-1 px-1 text-[10px] text-muted-foreground">
                            {{ t("ai.templateDefaultsEmpty") }}
                          </p>
                        </PopoverContent>
                      </Popover>
                      <Button type="button" size="sm" variant="ghost" @click="openEditTemplate(tpl)">{{ t("common.edit") }}</Button>
                      <Button type="button" size="sm" variant="ghost" class="text-destructive" @click="templateDeleteConfirm = tpl">{{ t("common.delete") }}</Button>
                    </div>
                  </div>
                </div>

                <div v-if="!templateFormOpen && promptTemplateStore.templates.length === 0" class="rounded-md border border-dashed p-6 text-center">
                  <p class="text-sm text-muted-foreground">
                    {{ t("ai.promptTemplateNoTemplates") }}
                  </p>
                </div>

                <!-- Template Edit Form -->
                <div v-if="templateFormOpen" class="rounded-md border p-4 space-y-3">
                  <div class="flex items-center justify-between">
                    <h4 class="text-sm font-medium">
                      {{ templateFormIsNew ? t("ai.promptTemplateNew") : t("ai.promptTemplateEdit") }}
                    </h4>
                    <Button type="button" variant="ghost" size="sm" @click="closeTemplateForm">
                      <X class="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <div>
                    <Label class="text-xs">{{ t("ai.promptTemplateName") }}</Label>
                    <Input v-model="templateForm.name" class="mt-1 h-8 text-xs" :placeholder="t('ai.promptTemplateNamePlaceholder')" />
                    <div class="flex justify-between mt-0.5">
                      <p v-if="templateNameTooLong()" class="text-xs text-destructive">
                        {{
                          t("ai.promptTemplateNameTooLong", {
                            max: PROMPT_TEMPLATE_NAME_MAX,
                          })
                        }}
                      </p>
                      <p v-else-if="localNameDuplicate()" class="text-xs text-destructive">
                        {{
                          t("ai.promptTemplateNameExists", {
                            name: templateForm.name.trim(),
                          })
                        }}
                      </p>
                      <span v-else></span>
                      <span class="text-xs" :class="templateNameTooLong() ? 'text-destructive' : 'text-muted-foreground'">{{ promptTemplateCharacterCount(templateForm.name) }}/{{ PROMPT_TEMPLATE_NAME_MAX }}</span>
                    </div>
                  </div>
                  <div>
                    <Label class="text-xs">{{ t("ai.promptTemplateContent") }}</Label>
                    <textarea v-model="templateForm.content" class="mt-1 w-full rounded-md border bg-background px-3 py-2 text-xs font-mono resize-y min-h-[80px]" rows="4" :placeholder="t('ai.promptTemplateContentPlaceholder')"></textarea>
                    <div class="flex justify-between mt-0.5">
                      <p v-if="templateContentTooLong()" class="text-xs text-destructive">
                        {{
                          t("ai.promptTemplateTooLong", {
                            max: PROMPT_TEMPLATE_CONTENT_MAX,
                          })
                        }}
                      </p>
                      <span v-else></span>
                      <span class="text-xs" :class="templateContentTooLong() ? 'text-destructive' : 'text-muted-foreground'">{{ promptTemplateCharacterCount(templateForm.content) }}/{{ PROMPT_TEMPLATE_CONTENT_MAX }}</span>
                    </div>
                  </div>
                  <div class="flex justify-end gap-2">
                    <Button type="button" variant="outline" size="sm" @click="closeTemplateForm">{{ t("common.cancel") }}</Button>
                    <Button type="button" size="sm" :disabled="templateSaveDisabled()" @click="saveTemplateForm">
                      {{ templateSaving ? t("common.processing") : t("common.save") }}
                    </Button>
                  </div>
                </div>
              </div>

              <!-- Config Edit View -->
              <div v-else class="space-y-4">
                <div class="flex items-center justify-between">
                  <Button type="button" variant="ghost" size="sm" class="settings-ai-back-button" @click="aiEnterListMode()">
                    <ArrowLeft class="mr-1 h-3.5 w-3.5" />
                    {{ t("common.back") }}
                  </Button>
                  <h3 class="text-sm font-medium">
                    {{ aiEditConfigId ? t("ai.editConfig") : t("ai.addConfig") }}
                  </h3>
                </div>

                <!-- Config Name Input -->
                <div v-if="!aiIsCcSwitchProvider" class="grid grid-cols-3 items-center gap-3">
                  <Label class="text-right text-xs">{{ t("ai.configName") }}</Label>
                  <Input v-model="aiEditConfigName" class="col-span-2 h-8 text-xs" :placeholder="t('ai.configNamePlaceholder')" />
                </div>

                <!-- Provider Selection -->
                <div class="grid grid-cols-3 items-start gap-3">
                  <Label class="text-right text-xs">{{ t("ai.provider") }}</Label>
                  <div class="col-span-2 space-y-2">
                    <Select :model-value="aiEditProviderPresetId" @update:model-value="(v: any) => aiSelectProvider(String(v))">
                      <SelectTrigger inputClass="h-8 text-xs">
                        <SelectValue>
                          <span class="flex items-center gap-2">
                            <img v-if="aiIsCcSwitchProvider" :src="'/ai-config-import/plugin.png'" alt="" aria-hidden="true" class="h-5 w-5 shrink-0 object-contain" />
                            <AiProviderLogo v-else :provider="selectedAiProviderPreset.provider" :label="selectedAiProviderPreset.label" :icon-slug="selectedAiProviderPreset.iconSlug" :icon-path="selectedAiProviderPreset.iconPath" />
                            <span>{{ aiIsCcSwitchProvider ? t("ai.ccSwitchProvider") : selectedAiProviderPreset.label }}</span>
                          </span>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent class="w-[32rem] max-w-[calc(100vw-2rem)]">
                        <div class="grid grid-cols-1 gap-1 sm:grid-cols-2">
                          <SelectGroup class="min-w-0">
                            <SelectLabel>{{ t("ai.builtinProviders") }}</SelectLabel>
                            <SelectItem v-for="provider in builtinAiProviderOptions" :key="provider.presetId" :value="provider.presetId">
                              <span class="flex w-full min-w-0 items-center gap-2">
                                <AiProviderLogo :provider="provider.provider" :label="provider.label" :icon-slug="provider.iconSlug" :icon-path="provider.iconPath" />
                                <span class="truncate">{{ provider.label }}</span>
                              </span>
                            </SelectItem>
                            <SelectItem v-if="!isWeb && aiCcSwitchPluginAvailable" :value="CC_SWITCH_PROVIDER_ID">
                              <span class="flex w-full min-w-0 items-center gap-2">
                                <img :src="'/ai-config-import/plugin.png'" alt="" aria-hidden="true" class="h-5 w-5 shrink-0 object-contain" />
                                <span class="truncate">{{ t("ai.ccSwitchProvider") }}</span>
                              </span>
                            </SelectItem>
                          </SelectGroup>
                          <SelectGroup v-if="partnerAiProviderOptions.length" class="min-w-0 border-border/60 sm:border-l">
                            <SelectLabel>{{ t("ai.partnerProviders") }}</SelectLabel>
                            <SelectItem v-for="provider in partnerAiProviderOptions" :key="provider.id" :value="provider.id">
                              <span class="flex w-full min-w-0 items-center gap-2">
                                <AiProviderLogo :provider="provider.provider" :label="provider.label" :icon-slug="provider.iconSlug" :icon-path="provider.iconPath" />
                                <span class="min-w-0 flex-1 truncate">{{ provider.label }}</span>
                                <Badge v-if="provider.badgeKey" variant="outline" class="h-5 shrink-0 px-1.5 text-[10px] font-normal">{{ t(provider.badgeKey) }}</Badge>
                              </span>
                            </SelectItem>
                          </SelectGroup>
                        </div>
                      </SelectContent>
                    </Select>
                    <div v-if="selectedAiPartnerPreset" class="flex items-center gap-3 rounded-md border border-primary/20 bg-primary/5 px-3 py-2">
                      <div class="min-w-0 flex-1">
                        <p class="whitespace-pre-line text-[11px] leading-4 text-muted-foreground [&_a]:text-primary [&_a]:underline" @click="handleAiMarkdownLinkClick($event, openExternalUrl)" v-html="selectedAiPartnerDescriptionHtml"></p>
                      </div>
                      <Button type="button" variant="ghost" size="icon" class="h-7 w-7 shrink-0" :title="t('ai.visitPartner')" :aria-label="t('ai.visitPartner')" @click="openExternalUrl(selectedAiPartnerPreset.websiteUrl)">
                        <ExternalLink class="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>

                <div v-if="aiIsCcSwitchProvider && !isWeb && aiCcSwitchPluginAvailable" class="rounded-md border border-primary/20 bg-primary/5 px-3 py-3">
                  <div class="flex items-start gap-3">
                    <img :src="'/ai-config-import/plugin.png'" alt="" aria-hidden="true" class="mt-0.5 h-8 w-8 shrink-0 object-contain" />
                    <div class="min-w-0 space-y-1">
                      <div class="flex flex-wrap items-center gap-2">
                        <p class="text-sm font-medium">{{ t("ai.ccSwitchProvider") }}</p>
                        <Badge variant="outline" class="h-5 px-1.5 text-[10px]">v{{ aiCcSwitchPluginVersion || "—" }}</Badge>
                      </div>
                      <p class="text-xs leading-relaxed text-muted-foreground">{{ t("ai.ccSwitchProviderDescription") }}</p>
                    </div>
                  </div>
                  <div class="mt-3 space-y-2 rounded-md border bg-background/70 px-3 py-2.5 text-xs">
                    <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <div class="flex min-w-0 items-center gap-2 font-medium">
                        <Loader2 v-if="aiCcSwitchPluginLoading" class="h-3.5 w-3.5 shrink-0 animate-spin" />
                        <CheckCircle2 v-else class="h-3.5 w-3.5 shrink-0 text-green-600 dark:text-green-400" />
                        <span class="truncate">
                          {{ aiCcSwitchPluginLoading ? t("ai.ccSwitchPluginChecking") : t("ai.ccSwitchPluginReady") }}
                        </span>
                      </div>
                      <Button type="button" size="sm" variant="ghost" class="h-7 shrink-0 px-2 text-xs" :disabled="aiCcSwitchPluginLoading" :title="t('ai.ccSwitchPluginRefresh')" :aria-label="t('ai.ccSwitchPluginRefresh')" @click="refreshCcSwitchPluginAvailability">
                        <RefreshCw class="mr-1 h-3.5 w-3.5" />
                        {{ t("ai.ccSwitchPluginRefresh") }}
                      </Button>
                    </div>
                    <div class="space-y-2">
                      <div class="flex flex-col items-start gap-1.5">
                        <Button type="button" size="sm" variant="outline" :disabled="aiConfigImporting" @click="aiImportCcSwitchConfigs">
                          <Loader2 v-if="aiConfigImportingSource === 'cc-switch'" class="mr-1 h-3.5 w-3.5 animate-spin" />
                          <img v-else :src="'/ai-config-import/cc-switch.png'" alt="" aria-hidden="true" class="mr-1 h-4 w-4 object-contain" />
                          {{ aiConfigImportingSource === "cc-switch" ? t("ai.ccSwitchImporting") : t("ai.ccSwitchImport") }}
                        </Button>
                        <p class="pl-1 text-xs text-muted-foreground">{{ aiImportSourceSummaryText("cc-switch") }}</p>
                      </div>
                      <div class="flex flex-col items-start gap-1.5">
                        <Button type="button" size="sm" variant="outline" :disabled="aiConfigImporting || !aiMagpiePluginAvailable" @click="aiImportMagpieConfigs">
                          <Loader2 v-if="aiConfigImportingSource === 'magpie'" class="mr-1 h-3.5 w-3.5 animate-spin" />
                          <img v-else :src="'/ai-config-import/magpie.png'" alt="" aria-hidden="true" class="mr-1 h-4 w-4 object-contain" />
                          {{ aiConfigImportingSource === "magpie" ? t("ai.magpieImporting") : t("ai.magpieImport") }}
                        </Button>
                        <p class="pl-1 text-xs text-muted-foreground">{{ aiImportSourceSummaryText("magpie") }}</p>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- CLI MCP Status -->
                <div
                  v-if="!aiIsCcSwitchProvider && aiIsCliProvider && !isWeb"
                  class="rounded-md border px-3 py-2.5 text-xs"
                  :class="aiCliMcpNeedsInstall ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300' : 'border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-300'"
                >
                  <div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div class="min-w-0 space-y-1">
                      <div class="flex min-w-0 items-center gap-2 font-medium">
                        <Loader2 v-if="mcpStatusLoading" class="h-3.5 w-3.5 shrink-0 animate-spin" />
                        <AlertTriangle v-else-if="aiCliMcpNeedsInstall || mcpStatus?.error || mcpStatusError" class="h-3.5 w-3.5 shrink-0" />
                        <CheckCircle2 v-else class="h-3.5 w-3.5 shrink-0" />
                        <span>{{ t("ai.cliMcpRequiredTitle") }}</span>
                        <Badge variant="outline" class="h-5 shrink-0 rounded-md border-current/30 px-1.5 text-[11px] font-normal">
                          {{ mcpStatusLabel }}
                        </Badge>
                      </div>
                      <p class="leading-relaxed">
                        {{
                          t("ai.cliMcpRequiredDescription", {
                            provider: aiCliProviderLabel,
                          })
                        }}
                      </p>
                      <p v-if="mcpStatus?.error || mcpStatusError" class="select-text leading-relaxed">
                        {{ mcpStatusError || mcpStatus?.error }}
                      </p>
                    </div>
                    <div class="flex shrink-0 items-center gap-2">
                      <Button type="button" size="sm" variant="outline" class="h-7 bg-background/80 px-2 text-xs" :disabled="mcpStatusLoading" @click="refreshMcpStatus">
                        <Loader2 v-if="mcpStatusLoading" class="mr-1 h-3 w-3 animate-spin" />
                        <RefreshCw v-else class="mr-1 h-3 w-3" />
                        {{ t("settings.mcpRefresh") }}
                      </Button>
                      <Button v-if="aiCliMcpNeedsInstall || mcpStatus?.update_available" type="button" size="sm" class="h-7 px-2 text-xs" :disabled="!aiCliMcpCanInstall" @click="installMcp">
                        <Loader2 v-if="mcpInstalling" class="mr-1 h-3 w-3 animate-spin" />
                        {{ mcpInstalling ? t("settings.mcpInstalling") : aiCliMcpActionLabel }}
                      </Button>
                    </div>
                  </div>
                </div>

                <!-- Authentication -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider && aiSupportsAuthMethod" class="grid grid-cols-3 items-center gap-3">
                  <Label class="text-right text-xs">Authentication</Label>
                  <Select v-model="aiEditAuthMethod">
                    <SelectTrigger class="col-span-2" inputClass="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="api-key">API Key</SelectItem>
                      <SelectItem value="bearer">Auth Token</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <!-- API Key -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-center gap-3">
                  <Label class="text-right text-xs">{{ aiCredentialLabel }}</Label>
                  <div class="col-span-2 flex min-w-0 items-center gap-2">
                    <PasswordInput v-model="aiEditApiKey" autocomplete="off" class="min-w-0 flex-1" inputClass="h-8 text-xs" :placeholder="aiCredentialPlaceholder" />
                    <Button v-if="selectedAiPartnerPreset" type="button" variant="outline" size="sm" class="h-8 shrink-0 gap-1.5 px-3 text-xs" :title="t('ai.getApiKey')" :aria-label="t('ai.getApiKey')" @click="openExternalUrl(selectedAiPartnerPreset.apiKeyUrl)">
                      {{ t("ai.getApiKey") }}
                      <ExternalLink class="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <!-- Endpoint -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-start gap-3">
                  <Label class="pt-2 text-right text-xs">Endpoint</Label>
                  <div class="col-span-2 space-y-1.5">
                    <Input v-model="aiEditEndpoint" :placeholder="aiEndpointPlaceholder" autocomplete="off" class="h-8 text-xs" />
                    <p v-if="aiEndpointHint" class="text-[11px] text-muted-foreground">
                      {{ aiEndpointHint }}
                    </p>
                  </div>
                </div>

                <!-- Custom HTTP headers for API gateways and tenant routing. -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-start gap-3">
                  <Label class="pt-2 text-right text-xs">{{ t("ai.customHeaders") }}</Label>
                  <div class="col-span-2 space-y-2">
                    <div class="space-y-1.5">
                      <div v-for="row in aiEditCustomHeaderRows" :key="row.id" class="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)_2rem] gap-2">
                        <Input v-model="row.name" autocomplete="off" class="h-8 font-mono text-xs" :placeholder="t('ai.customHeadersNamePlaceholder')" />
                        <PasswordInput v-model="row.value" autocomplete="off" class="min-w-0" inputClass="h-8 font-mono text-xs" :placeholder="t('ai.customHeadersValuePlaceholder')" />
                        <Button type="button" variant="ghost" size="icon" class="h-8 w-8" :title="t('common.remove')" :aria-label="t('common.remove')" @click="removeAiCustomHeaderRow(row.id)">
                          <X class="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                    <Button type="button" variant="outline" size="sm" class="h-7 px-2 text-xs" @click="addAiCustomHeaderRow">
                      <Plus class="mr-1 h-3.5 w-3.5" />
                      {{ t("ai.customHeadersAdd") }}
                    </Button>
                    <p v-if="aiHeadersValidationError" class="text-[11px] text-destructive">{{ aiHeadersValidationError }}</p>
                    <p v-else class="text-[11px] text-muted-foreground">{{ t("ai.customHeadersHint") }}</p>
                  </div>
                </div>

                <!-- CLI Path -->
                <div v-if="!aiIsCcSwitchProvider && aiIsCliProvider" class="grid grid-cols-3 items-start gap-3">
                  <Label class="pt-2 text-right text-xs">{{ t("ai.cliPath", { provider: aiCliProviderLabel }) }}</Label>
                  <div class="col-span-2 space-y-1.5">
                    <Input v-model="aiEditCliPath" autocomplete="off" class="h-8 text-xs" :placeholder="aiCliCommandName" />
                    <p class="text-[11px] text-muted-foreground">
                      {{
                        t("ai.cliPathHint", {
                          command: aiCliCommandName,
                          loginCommand: aiCliLoginCommand,
                        })
                      }}
                    </p>
                    <p v-if="aiCliPathError" class="text-[11px] text-destructive">
                      {{ aiCliPathError }}
                    </p>
                  </div>
                </div>

                <!-- OpenCode CLI Version -->
                <div v-if="!aiIsCcSwitchProvider && aiIsOpenCodeCli" class="grid grid-cols-3 items-start gap-3">
                  <Label class="pt-2 text-right text-xs">{{ t("ai.openCodeCliVersion") }}</Label>
                  <div class="col-span-2 space-y-1.5">
                    <Select v-model="aiEditOpenCodeCliVersion">
                      <SelectTrigger class="h-8 text-xs">
                        <SelectValue :placeholder="t('ai.openCodeCliVersionAuto')" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">{{ t("ai.openCodeCliVersionAuto") }}</SelectItem>
                        <SelectItem value="v2">{{ t("ai.openCodeCliVersionV2") }}</SelectItem>
                        <SelectItem value="v1">{{ t("ai.openCodeCliVersionV1") }}</SelectItem>
                      </SelectContent>
                    </Select>
                    <p class="text-[11px] text-muted-foreground">
                      {{ t("ai.openCodeCliVersionHint") }}
                    </p>
                  </div>
                </div>

                <!-- CLI Env -->
                <div v-if="!aiIsCcSwitchProvider && aiIsCliProvider" class="grid grid-cols-3 items-start gap-3">
                  <Label class="pt-2 text-right text-xs">{{ t("ai.cliEnv") }}</Label>
                  <div class="col-span-2 space-y-2">
                    <div class="space-y-1.5">
                      <div v-for="row in aiEditCliEnvRows" :key="row.id" class="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)_2rem] gap-2">
                        <Input v-model="row.key" autocomplete="off" class="h-8 font-mono text-xs" :placeholder="t('ai.cliEnvKeyPlaceholder')" />
                        <Input v-model="row.value" autocomplete="off" class="h-8 font-mono text-xs" :placeholder="t('ai.cliEnvValuePlaceholder')" />
                        <Button type="button" variant="ghost" size="icon" class="h-8 w-8" :title="t('common.remove')" :aria-label="t('common.remove')" @click="removeCliEnvRow(row.id)">
                          <X class="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                    <Button type="button" variant="outline" size="sm" class="h-7 px-2 text-xs" @click="addCliEnvRow">
                      <Plus class="mr-1 h-3.5 w-3.5" />
                      {{ t("ai.cliEnvAdd") }}
                    </Button>
                    <p v-if="aiCliEnvError" class="text-[11px] text-destructive">
                      {{ aiCliEnvError }}
                    </p>
                    <p v-else class="text-[11px] text-muted-foreground">
                      {{ t("ai.cliEnvHint", { provider: aiCliProviderLabel }) }}
                    </p>
                  </div>
                </div>

                <!-- API Style -->
                <div v-if="!aiIsCcSwitchProvider && aiSupportsApiStyle" class="grid grid-cols-3 items-center gap-3">
                  <Label class="text-right text-xs">API</Label>
                  <div class="col-span-2 flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      class="h-8 flex-1 text-xs"
                      :class="{
                        'dbx-choice-selected': aiEditApiStyle === 'completions',
                      }"
                      @click="aiSelectApiStyle('completions')"
                      >/chat/completions</Button
                    >
                    <Button
                      size="sm"
                      variant="outline"
                      class="h-8 flex-1 text-xs"
                      :class="{
                        'dbx-choice-selected': aiEditApiStyle === 'responses',
                      }"
                      @click="aiSelectApiStyle('responses')"
                      >/responses</Button
                    >
                    <Button
                      v-if="aiSupportsAnthropicApiStyle"
                      size="sm"
                      variant="outline"
                      class="h-8 flex-1 text-xs"
                      :class="{
                        'dbx-choice-selected': aiEditApiStyle === 'anthropic-messages',
                      }"
                      @click="aiSelectApiStyle('anthropic-messages')"
                      >/messages</Button
                    >
                  </div>
                </div>

                <!-- Default Model -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-center gap-3">
                  <Label for="ai-default-model" class="text-right text-xs">{{ t("ai.defaultModel") }}</Label>
                  <div class="col-span-2 flex min-w-0 gap-2">
                    <Input id="ai-default-model" v-model="aiEditModel" autocomplete="off" class="h-8 min-w-0 flex-1 text-xs" :placeholder="t('ai.manualModelPlaceholder')" />
                    <SearchableSelect
                      v-model="aiEditModel"
                      :options="aiEditModelOptions"
                      :placeholder="t('ai.selectModel')"
                      :search-placeholder="t('ai.searchModels')"
                      :empty-text="aiEditModelCatalogStatus === 'error' ? t('ai.modelLoadFailed') : t(aiEditModelOptions.length ? 'ai.noModelMatch' : 'ai.noModels')"
                      :loading="aiEditModelCatalogStatus === 'loading'"
                      :loading-text="t('ai.loadingModels')"
                      :disabled="!aiEditEndpoint.trim() || isAiConfigMissingRequiredApiKey(aiEditApiKey, aiRequiresApiKey) || !!aiHeadersValidationError"
                      trigger-class="h-8 w-auto shrink-0 text-xs"
                      list-class="w-72 max-w-[calc(100vw-2rem)]"
                      @update:open="aiOpenDefaultModelPicker"
                    >
                      <template #trigger-label>{{ t("ai.selectModel") }}</template>
                    </SearchableSelect>
                  </div>
                </div>

                <!-- Context Window -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-start gap-3">
                  <Label class="text-right text-xs">{{ t("ai.contextWindow") }}</Label>
                  <div class="col-span-2">
                    <Input v-model.number="aiEditContextWindow" type="number" min="1000" step="1000" class="h-8 text-xs" :placeholder="t('ai.contextWindowAuto')" />
                    <p class="mt-1 text-xs text-muted-foreground">
                      {{ t("ai.contextWindowHint") }}
                    </p>
                  </div>
                </div>
                <!-- Maximum Output Tokens -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-start gap-3">
                  <Label class="text-right text-xs">{{ t("ai.maxOutputTokens") }}</Label>
                  <div class="col-span-2">
                    <Input v-model.number="aiEditMaxOutputTokens" type="number" :min="AI_OUTPUT_TOKENS_MIN" :max="AI_OUTPUT_TOKENS_MAX" step="1000" class="h-8 text-xs" :placeholder="t('ai.maxOutputTokensAuto')" />
                    <p class="mt-1 text-xs text-muted-foreground">
                      {{ t("ai.maxOutputTokensHint", { min: AI_OUTPUT_TOKENS_MIN, max: AI_OUTPUT_TOKENS_MAX }) }}
                    </p>
                  </div>
                </div>

                <!-- Proxy -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-center gap-3">
                  <Label class="text-right text-xs">{{ t("ai.proxy") }}</Label>
                  <label class="col-span-2 flex items-center gap-2 text-xs text-muted-foreground">
                    <input v-model="aiEditProxyEnabled" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                    {{ t("ai.proxyEnable") }}
                  </label>
                </div>

                <!-- Proxy URL -->
                <div v-if="!aiIsCcSwitchProvider && !aiIsCliProvider" class="grid grid-cols-3 items-center gap-3">
                  <Label class="text-right text-xs">{{ t("ai.proxyUrl") }}</Label>
                  <Input v-model="aiEditProxyUrl" autocomplete="off" class="col-span-2" inputClass="h-8 text-xs" placeholder="socks5://127.0.0.1:7890" :disabled="!aiEditProxyEnabled" />
                </div>

                <!-- Skip TLS Verify -->
                <div v-if="!aiIsCcSwitchProvider && aiSupportsSkipTlsVerify" class="grid grid-cols-3 items-start gap-3">
                  <Label class="text-right text-xs">{{ t("ai.sslVerification") }}</Label>
                  <div class="col-span-2">
                    <label class="flex items-center gap-2 text-xs text-muted-foreground">
                      <input v-model="aiEditSkipTlsVerify" type="checkbox" class="h-4 w-4 shrink-0 accent-primary" />
                      {{ t("ai.skipTlsVerify") }}
                    </label>
                    <p class="mt-1 text-xs text-muted-foreground">{{ t("ai.skipTlsVerifyHint") }}</p>
                  </div>
                </div>
              </div>
            </section>

            <section v-else-if="activeSettingsTab === 'mcp'" data-settings-search-id="mcp" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('mcp')]">
              <div class="rounded-lg border border-border/70 bg-card/70 p-4 shadow-[0_1px_2px_hsl(var(--foreground)/0.04)]">
                <div class="flex items-start justify-between gap-4">
                  <div class="min-w-0 space-y-2">
                    <div class="flex items-center gap-2">
                      <PackageSearch class="h-4 w-4 text-muted-foreground" />
                      <Label class="text-base">{{ t("settings.mcpTitle") }}</Label>
                      <HelpTooltip :label="t('settings.mcpTitle')">
                        {{ t("settings.mcpDescription") }}
                      </HelpTooltip>
                    </div>
                  </div>
                  <Badge
                    v-if="!isWeb && mcpManagementTab === 'access' && mcpTransportTab === 'stdio'"
                    variant="outline"
                    class="shrink-0 rounded-md"
                    :class="mcpStatusTone === 'ok' ? 'border-green-500/40 text-green-600 dark:text-green-400' : mcpStatusTone === 'warning' ? 'border-amber-500/40 text-amber-600 dark:text-amber-400' : 'text-muted-foreground'"
                  >
                    <Loader2 v-if="mcpStatusLoading" class="mr-1 h-3 w-3 animate-spin" />
                    <CheckCircle2 v-else-if="mcpStatusTone === 'ok'" class="mr-1 h-3 w-3" />
                    <AlertTriangle v-else-if="mcpStatusTone === 'warning'" class="mr-1 h-3 w-3" />
                    {{ mcpStatusLabel }}
                  </Badge>
                </div>
              </div>

              <DataMaskingStatusStrip :masking="dataMaskingPolicyDraft" channel="mcp" :has-unsaved="dataMaskingDirty" @navigate="navigateToDataMaskingChannel" />

              <Tabs v-model="mcpManagementTab" class="space-y-4">
                <TabsList class="grid h-9 w-full grid-cols-3">
                  <TabsTrigger value="access">{{ t("settings.mcpManagementAccess") }}</TabsTrigger>
                  <TabsTrigger value="capabilities">{{ t("settings.mcpManagementCapabilities") }}</TabsTrigger>
                  <TabsTrigger value="permissions">{{ t("settings.mcpManagementPermissions") }}</TabsTrigger>
                </TabsList>

                <TabsContent value="access" class="m-0 space-y-6">
                  <div class="border-b border-border/60 pb-2 sm:ml-1">
                    <div class="mb-2 flex items-center gap-2">
                      <div class="min-w-0">
                        <p class="text-sm font-semibold text-foreground">{{ t("settings.mcpTransportLabel") }}</p>
                      </div>
                    </div>
                    <Tabs v-model="mcpTransportTab" class="space-y-3">
                      <div class="@container/mcp-transport flex min-w-0 items-center justify-between gap-2">
                        <TabsList variant="line" class="h-8 w-fit min-w-0 shrink justify-start gap-1 border-b border-border/60 bg-transparent p-0">
                          <TabsTrigger value="stdio" class="min-w-0 flex-initial px-3" :title="t('settings.mcpTransportLocalStdio')"
                            ><span class="truncate">{{ t("settings.mcpTransportLocalStdio") }}</span></TabsTrigger
                          >
                          <TabsTrigger value="http" class="min-w-0 flex-initial px-3" :title="t('settings.mcpTransportHttpService')"
                            ><span class="truncate">{{ t("settings.mcpTransportHttpService") }}</span></TabsTrigger
                          >
                        </TabsList>
                        <Button type="button" variant="ghost" size="sm" class="h-7 min-w-8 shrink gap-1.5 text-xs" :aria-label="t('settings.mcpOpenCallHistory')" :title="t('settings.mcpOpenCallHistory')" data-mcp-open-call-history @click="requestMcpCallHistory()">
                          <History class="size-3.5" /><span class="hidden truncate @min-[480px]/mcp-transport:inline">{{ t("settings.mcpOpenCallHistory") }}</span>
                        </Button>
                      </div>
                      <TabsContent value="http" data-settings-search-id="mcp-http" class="m-0 space-y-4">
                        <div v-if="isWeb" class="space-y-4">
                          <div class="space-y-3 border-t border-border/60 pt-3">
                            <div class="flex items-center justify-between gap-3">
                              <Label class="text-base">{{ t("settings.mcpHttpWebServiceTitle") }}</Label>
                              <Badge :variant="webMcpHttpStatus?.enabled ? 'default' : 'outline'">{{ webMcpHttpStatus?.enabled ? t("settings.mcpHttpStatusLabelEnabled") : t("settings.mcpHttpStatusLabelDisabled") }}</Badge>
                            </div>
                            <p class="text-xs text-muted-foreground">{{ t("settings.mcpHttpWebServiceDescription") }}</p>
                            <p v-if="mcpHttpError" class="text-xs text-destructive">{{ mcpHttpError }}</p>
                            <template v-if="webMcpHttpStatus">
                              <p v-if="!webMcpHttpStatus.enabled" class="text-xs text-muted-foreground">{{ t("settings.mcpHttpWebDisabledHint") }}</p>
                              <code v-else class="block overflow-x-auto rounded border bg-background px-2 py-1.5 text-xs">{{ webMcpEndpoint }}</code>
                              <p class="text-[11px] text-muted-foreground">
                                {{
                                  t("settings.mcpHttpWebTokenSourceAndHosts", {
                                    tokenSource: webMcpHttpStatus.tokenSource === "managed" ? t("settings.mcpHttpWebManagedTokenSource") : webMcpHttpStatus.tokenSource || t("settings.mcpHttpNotConfigured"),
                                    hosts: webMcpHttpStatus.allowedHosts.join(", ") || t("settings.mcpHttpNotConfigured"),
                                  })
                                }}
                              </p>
                              <p v-if="webMcpHttpStatus.allowedOrigins.length" class="text-[11px] text-muted-foreground">{{ t("settings.mcpHttpWebAllowedOrigins", { origins: webMcpHttpStatus.allowedOrigins.join(", ") }) }}</p>
                              <p v-if="webMcpHttpStatus.deploymentManaged" class="text-xs text-muted-foreground">{{ t("settings.mcpHttpWebDeploymentManaged") }}</p>
                              <p v-else-if="!webMcpHttpStatus.managementAvailable" class="text-xs text-muted-foreground">{{ t("settings.mcpHttpWebPasswordRequired") }}</p>
                              <template v-else>
                                <div class="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
                                  <Label for="web-mcp-enabled" class="text-sm">{{ t("settings.mcpHttpWebEnableLabel") }}</Label>
                                  <Switch id="web-mcp-enabled" v-model="webMcpEnabledDraft" :disabled="webMcpSaving" />
                                </div>
                                <div class="space-y-1.5">
                                  <Label for="web-mcp-hosts">{{ t("settings.mcpHttpAllowedHostsLabel") }}</Label>
                                  <textarea id="web-mcp-hosts" v-model="webMcpAllowedHostsText" rows="2" :disabled="webMcpSaving" class="min-h-16 w-full rounded-md border bg-background px-3 py-2 font-mono text-xs" placeholder="192.168.0.77:4224" />
                                  <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpHttpHostsHint") }}</p>
                                </div>
                                <div class="space-y-1.5">
                                  <Label for="web-mcp-origins">{{ t("settings.mcpHttpAllowedOriginsLabel") }}</Label>
                                  <textarea id="web-mcp-origins" v-model="webMcpAllowedOriginsText" rows="2" :disabled="webMcpSaving" class="min-h-16 w-full rounded-md border bg-background px-3 py-2 font-mono text-xs" placeholder="https://mcp-client.example.com" />
                                  <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpHttpWebOriginsHint") }}</p>
                                </div>
                                <div v-if="webMcpHttpStatus.enabled && webMcpHttpStatus.accessToken" class="space-y-1.5">
                                  <div class="flex items-center justify-between gap-2">
                                    <Label>Bearer Token</Label>
                                    <Button type="button" variant="outline" size="sm" :disabled="webMcpSaving" @click="rotateWebMcpAccessToken">{{ t("settings.mcpHttpRotateToken") }}</Button>
                                  </div>
                                  <div class="flex min-w-0 items-center gap-2">
                                    <code class="min-w-0 flex-1 overflow-x-auto rounded border bg-background px-2 py-1.5 text-xs">{{ webMcpHttpStatus.accessToken }}</code>
                                    <Button type="button" variant="outline" size="icon" :title="t('common.copy')" @click="copyMcpText('http-token', webMcpHttpStatus.accessToken || '')">
                                      <CheckCircle2 v-if="mcpCopied === 'http-token'" class="h-3.5 w-3.5 text-green-500" />
                                      <Copy v-else class="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                </div>
                                <p v-if="webMcpError" class="text-xs text-destructive">{{ webMcpError }}</p>
                                <div class="flex flex-wrap justify-end gap-2">
                                  <Button type="button" variant="outline" size="sm" :disabled="mcpHttpLoading || webMcpSaving" @click="loadMcpHttpSettings">{{ t("settings.mcpHttpReloadStatus") }}</Button>
                                  <Button type="button" size="sm" :disabled="webMcpSaving || (webMcpEnabledDraft && !mcpHttpList(webMcpAllowedHostsText).length)" @click="saveWebMcpSettings">{{ t("settings.mcpHttpWebSave") }}</Button>
                                </div>
                              </template>
                              <McpHttpClientConfigPanel v-if="webMcpHttpStatus.enabled && webMcpEndpoint" v-model:tab="mcpHttpConfigTab" :endpoint="webMcpEndpoint" :access-token="webMcpHttpStatus.accessToken" :copied-tab="mcpHttpCopiedTab" @copy="onCopyMcpHttpClientConfig" />
                            </template>
                            <Button v-if="!webMcpHttpStatus || webMcpHttpStatus.deploymentManaged" type="button" variant="outline" size="sm" :disabled="mcpHttpLoading" @click="loadMcpHttpSettings">{{ t("settings.mcpHttpReloadStatus") }}</Button>
                          </div>
                        </div>

                        <div v-if="!isWeb" class="space-y-4">
                          <div class="settings-item rounded-md border bg-muted/20 p-4" :class="{ 'settings-item-disabled': mcpHttpLoading || mcpHttpSaving }">
                            <div class="flex items-start justify-between gap-4">
                              <div class="space-y-1">
                                <div class="flex items-center gap-2">
                                  <Label class="text-base">{{ t("settings.mcpHttpServiceTitle") }}</Label>
                                  <Badge :variant="mcpHttpStatus?.running ? 'default' : 'outline'">
                                    {{ mcpHttpStatus?.running ? t("settings.mcpHttpStatusLabelRunning") : mcpHttpSettings.enabled ? t("settings.mcpHttpStatusLabelNotRunning") : t("settings.mcpHttpStatusLabelDisabled") }}
                                  </Badge>
                                </div>
                                <p class="text-xs leading-relaxed text-muted-foreground">{{ t("settings.mcpHttpServiceDescription") }}</p>
                              </div>
                              <Switch id="mcp-http-enabled" v-model="mcpHttpSettings.enabled" :disabled="mcpHttpLoading || mcpHttpSaving" />
                            </div>
                          </div>

                          <template v-if="mcpHttpSettings.enabled">
                            <section class="space-y-3 rounded-md border p-4">
                              <div>
                                <h4 class="text-sm font-medium">{{ t("settings.mcpHttpListenerTitle") }}</h4>
                                <p class="mt-1 text-xs text-muted-foreground">{{ t("settings.mcpHttpListenerHintPrefix") }}<code>127.0.0.1</code>{{ t("settings.mcpHttpListenerHintSuffix") }}</p>
                              </div>
                              <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,0.42fr)]">
                                <div class="space-y-1.5">
                                  <Label for="mcp-http-host">{{ t("settings.mcpHttpHostLabel") }}</Label>
                                  <Input id="mcp-http-host" v-model="mcpHttpSettings.host" :disabled="mcpHttpSaving" placeholder="127.0.0.1" />
                                </div>
                                <div class="space-y-1.5">
                                  <Label for="mcp-http-port">{{ t("settings.mcpHttpPortLabel") }}</Label>
                                  <Input id="mcp-http-port" v-model.number="mcpHttpSettings.port" :disabled="mcpHttpSaving" type="number" min="1" max="65535" />
                                </div>
                                <div class="space-y-1.5 sm:col-span-2">
                                  <Label for="mcp-http-path">{{ t("settings.mcpHttpPathLabel") }}</Label>
                                  <Input id="mcp-http-path" v-model="mcpHttpSettings.path" :disabled="mcpHttpSaving" placeholder="/mcp" />
                                </div>
                              </div>
                            </section>

                            <section class="space-y-3 rounded-md border p-4">
                              <div class="flex items-start justify-between gap-4">
                                <div>
                                  <h4 class="text-sm font-medium">{{ t("settings.mcpHttpRemoteTitle") }}</h4>
                                  <p class="mt-1 text-xs leading-relaxed text-muted-foreground">{{ t("settings.mcpHttpRemoteHintPrefix") }}<code>127.0.0.1</code>{{ t("settings.mcpHttpRemoteHintMiddle") }}<code>::1</code>{{ t("settings.mcpHttpRemoteHintSuffix") }}</p>
                                </div>
                                <Switch id="mcp-http-remote" v-model="mcpHttpSettings.allowRemote" :disabled="mcpHttpSaving" />
                              </div>
                              <div v-if="mcpHttpSettings.allowRemote" class="grid gap-3 sm:grid-cols-2">
                                <div class="space-y-1.5">
                                  <Label for="mcp-http-hosts">{{ t("settings.mcpHttpAllowedHostsLabel") }}</Label>
                                  <textarea id="mcp-http-hosts" v-model="mcpHttpAllowedHostsText" :disabled="mcpHttpSaving" class="min-h-20 w-full rounded-md border bg-background px-3 py-2 font-mono text-xs" placeholder="mcp.example.com&#10;10.0.0.10" />
                                  <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpHttpHostsHint") }}</p>
                                </div>
                                <div class="space-y-1.5">
                                  <Label for="mcp-http-origins">{{ t("settings.mcpHttpAllowedOriginsLabel") }}</Label>
                                  <textarea id="mcp-http-origins" v-model="mcpHttpAllowedOriginsText" :disabled="mcpHttpSaving" class="min-h-20 w-full rounded-md border bg-background px-3 py-2 font-mono text-xs" placeholder="https://mcp.example.com" />
                                  <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpHttpOriginsHintPrefix") }}<code>https://</code>{{ t("settings.mcpHttpOriginsHintSuffix") }}</p>
                                </div>
                              </div>
                              <p v-else class="rounded bg-muted px-3 py-2 text-xs text-muted-foreground">{{ t("settings.mcpHttpRemoteDisabledHint") }}</p>
                            </section>

                            <div v-if="mcpHttpDraftValidationError" class="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                              {{ mcpHttpDraftValidationError }}
                            </div>
                            <div v-if="mcpHttpError" class="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                              {{ mcpHttpError }}
                            </div>

                            <div class="flex flex-col gap-3 rounded-md border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
                              <p class="text-xs text-muted-foreground">
                                {{ mcpHttpHasUnsavedChanges ? t("settings.mcpHttpUnsavedChangesHint") : t("settings.mcpHttpSaveHint") }}
                              </p>
                              <div class="flex shrink-0 justify-end gap-2">
                                <Button type="button" :disabled="mcpHttpLoading || mcpHttpSaving || Boolean(mcpHttpDraftValidationError)" @click="saveMcpHttpSettings">
                                  <Loader2 v-if="mcpHttpSaving" class="mr-2 h-4 w-4 animate-spin" />
                                  {{ t("settings.mcpHttpApply") }}
                                </Button>
                              </div>
                            </div>
                          </template>

                          <div v-else class="flex flex-col gap-3 rounded-md border border-dashed px-4 py-3 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
                            <p>{{ t("settings.mcpHttpDisabledHint") }}</p>
                            <div class="flex shrink-0 justify-end gap-2">
                              <Button type="button" :disabled="mcpHttpLoading || mcpHttpSaving" @click="saveMcpHttpSettings">
                                <Loader2 v-if="mcpHttpSaving" class="mr-2 h-4 w-4 animate-spin" />
                                {{ t("settings.mcpHttpApply") }}
                              </Button>
                            </div>
                          </div>

                          <div v-if="mcpHttpStatus?.lastError" class="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                            {{ mcpHttpStatus.lastError }}
                          </div>

                          <section v-if="mcpHttpStatus?.enabled" class="space-y-3 rounded-md border p-4">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <div class="flex items-center gap-2 text-sm font-medium">
                                <span class="h-2 w-2 rounded-full" :class="mcpHttpStatus.running ? 'bg-green-500' : 'bg-amber-500'" />
                                {{ mcpHttpStatus.running ? t("settings.mcpHttpConnectionInfoTitle") : t("settings.mcpHttpServiceNotRunning") }}
                              </div>
                              <Badge variant="outline" class="font-normal">{{ mcpHttpStatus.running ? t("settings.mcpHttpRunningConfigBadge") : t("settings.mcpHttpLastStatusBadge") }}</Badge>
                            </div>
                            <p v-if="mcpHttpHasUnsavedChanges" class="rounded bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">{{ t("settings.mcpHttpRunningDraftDiffersHint") }}</p>
                            <div v-if="mcpHttpStatus.endpoint" class="space-y-1">
                              <Label>{{ t("settings.mcpHttpEndpointLabel") }}</Label>
                              <div class="flex min-w-0 items-center gap-2">
                                <code class="min-w-0 flex-1 overflow-x-auto rounded border bg-background px-2 py-1.5 text-xs">{{ mcpHttpStatus.endpoint }}</code>
                                <Button type="button" variant="outline" size="icon" :title="t('common.copy')" @click="copyMcpText('http-endpoint', mcpHttpStatus.endpoint || '')">
                                  <CheckCircle2 v-if="mcpCopied === 'http-endpoint'" class="h-3.5 w-3.5 text-green-500" />
                                  <Copy v-else class="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </div>
                            <div v-if="mcpHttpStatus.accessToken" class="space-y-1">
                              <div class="flex items-center justify-between gap-3">
                                <Label>Bearer Token</Label>
                                <Button type="button" variant="outline" size="sm" :disabled="mcpHttpSaving" @click="rotateMcpHttpToken">{{ t("settings.mcpHttpRotateToken") }}</Button>
                              </div>
                              <div class="flex min-w-0 items-center gap-2">
                                <code class="min-w-0 flex-1 overflow-x-auto rounded border bg-background px-2 py-1.5 text-xs">{{ mcpHttpStatus.accessToken }}</code>
                                <Button type="button" variant="outline" size="icon" :title="t('common.copy')" @click="copyMcpText('http-token', mcpHttpStatus.accessToken || '')">
                                  <CheckCircle2 v-if="mcpCopied === 'http-token'" class="h-3.5 w-3.5 text-green-500" />
                                  <Copy v-else class="h-3.5 w-3.5" />
                                </Button>
                              </div>
                              <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpHttpTokenHintPrefix") }}<code>Authorization: Bearer</code>{{ t("settings.mcpHttpTokenHintSuffix") }}</p>
                            </div>
                            <McpHttpClientConfigPanel v-if="mcpHttpStatus.endpoint" v-model:tab="mcpHttpConfigTab" :endpoint="mcpHttpStatus.endpoint" :access-token="mcpHttpStatus.accessToken" :copied-tab="mcpHttpCopiedTab" @copy="onCopyMcpHttpClientConfig" />
                            <details v-if="mcpHttpStatus.recentLogs.length" class="text-xs">
                              <summary class="cursor-pointer text-muted-foreground">{{ t("settings.mcpHttpLogsTitle") }}</summary>
                              <pre class="mt-2 max-h-40 overflow-auto rounded border bg-background p-2 text-[11px] whitespace-pre-wrap">{{ mcpHttpStatus.recentLogs.join("\n") }}</pre>
                            </details>
                          </section>
                        </div>
                      </TabsContent>

                      <TabsContent value="stdio" data-settings-search-id="mcp-stdio" class="m-0 space-y-4">
                        <div
                          v-if="!isWeb && (mcpKeychainNeedsAuthorization || mcpKeychainMessage)"
                          class="space-y-2 rounded-md border px-3 py-2.5 text-xs"
                          :class="mcpKeychainMessage && !mcpKeychainMessageError ? 'border-green-500/40 bg-green-500/10 text-green-700 dark:text-green-300' : 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'"
                        >
                          <template v-if="mcpKeychainNeedsAuthorization">
                            <div class="flex items-center gap-1.5 font-medium">
                              <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
                              {{ t("settings.mcpKeychainTitle") }}
                            </div>
                            <p class="leading-relaxed">{{ t("settings.mcpKeychainDescription") }}</p>
                            <div class="flex flex-wrap items-center gap-2">
                              <Button type="button" size="sm" :disabled="mcpKeychainAuthorizing" @click="authorizeMcpKeychainAccess">
                                <Loader2 v-if="mcpKeychainAuthorizing" class="mr-1 h-3 w-3 animate-spin" />
                                {{ mcpKeychainAuthorizing ? t("settings.mcpKeychainAuthorizing") : t("settings.mcpKeychainAuthorizeButton") }}
                              </Button>
                              <span class="text-[11px] opacity-80">{{ t("settings.mcpKeychainAlwaysAllowHint") }}</span>
                            </div>
                          </template>
                          <p v-if="mcpKeychainMessage" class="select-text leading-relaxed">{{ mcpKeychainMessage }}</p>
                        </div>
                        <div v-if="!isWeb" class="grid gap-3 sm:grid-cols-2">
                          <div class="rounded-md border p-3">
                            <div class="text-xs font-medium uppercase text-muted-foreground">
                              {{ t("settings.mcpCurrent") }}
                            </div>
                            <div class="mt-2 font-mono text-sm">
                              {{ mcpStatus?.current_version ? `v${mcpStatus.current_version}` : mcpWindowsVersionUnknown ? t("settings.mcpVersionUnknown") : t("settings.mcpVersionMissing") }}
                            </div>
                          </div>
                          <div class="rounded-md border p-3">
                            <div class="text-xs font-medium uppercase text-muted-foreground">
                              {{ t("settings.mcpLatest") }}
                            </div>
                            <div class="mt-2 font-mono text-sm">
                              {{ mcpStatus?.latest_version ? `v${mcpStatus.latest_version}` : t("settings.mcpVersionUnknown") }}
                            </div>
                          </div>
                          <div class="rounded-md border p-3">
                            <div class="text-xs font-medium uppercase text-muted-foreground">Node.js</div>
                            <div class="mt-2 font-mono text-sm">
                              {{ mcpStatus?.node_version || t("settings.mcpVersionUnknown") }}
                            </div>
                          </div>
                          <div class="rounded-md border p-3">
                            <div class="text-xs font-medium uppercase text-muted-foreground">npm</div>
                            <div class="mt-2 font-mono text-sm">
                              {{ mcpStatus?.npm_available ? t("settings.mcpAvailable") : t("settings.mcpUnavailable") }}
                            </div>
                          </div>
                        </div>

                        <div v-if="mcpStatus?.bin_path" class="space-y-2">
                          <Label>{{ t("settings.mcpBinPath") }}</Label>
                          <div class="rounded-md border bg-muted/20 px-3 py-2 font-mono text-xs text-muted-foreground">
                            {{ mcpStatus.bin_path }}
                          </div>
                        </div>

                        <McpInstallPanel
                          v-if="!isWeb"
                          :mcp-status="mcpStatus"
                          :busy="mcpUninstalling || mcpStatusLoading"
                          :mcp-installing="mcpInstalling"
                          :mcp-install-message="mcpInstallMessage"
                          :mcp-install-error="mcpInstallError"
                          :mcp-copied="mcpCopied"
                          @install="installMcp"
                          @dismiss="mcpInstallMessage = ''"
                          @copy="copyMcpText"
                        />

                        <div v-if="!isWeb && mcpStatus?.installed" class="space-y-2">
                          <Label>{{ t("settings.mcpUninstallCommand") }}</Label>
                          <div class="flex min-w-0 items-center gap-2">
                            <div class="min-w-0 flex-1 overflow-x-auto rounded-md border bg-background px-3 py-2 font-mono text-xs whitespace-nowrap">
                              {{ mcpUninstallCommand }}
                            </div>
                            <Button type="button" variant="outline" size="icon" :title="t('common.copy')" @click="copyMcpText('uninstall', mcpUninstallCommand)">
                              <CheckCircle2 v-if="mcpCopied === 'uninstall'" class="h-4 w-4 text-green-500" />
                              <Copy v-else class="h-4 w-4" />
                            </Button>
                            <Button type="button" variant="outline" class="text-destructive hover:text-destructive" :disabled="mcpInstalling || mcpUninstalling" @click="uninstallMcp">
                              <Loader2 v-if="mcpUninstalling" class="mr-2 h-4 w-4 animate-spin" />
                              <Trash2 v-else class="mr-2 h-4 w-4" />
                              {{ mcpUninstalling ? t("settings.mcpUninstalling") : t("settings.mcpUninstallButton") }}
                            </Button>
                          </div>
                        </div>

                        <div v-if="!isWeb && mcpStatus?.installation_source !== 'npm' && mcpStatus?.npm_installed" class="rounded-md border border-amber-500/30 bg-amber-500/5 p-3">
                          <div class="flex flex-wrap items-center justify-between gap-3">
                            <p class="min-w-0 flex-1 text-xs text-amber-800 dark:text-amber-200">
                              {{ t("settings.mcpNpmFallbackHint") }}
                            </p>
                            <Button type="button" variant="outline" size="sm" :disabled="mcpInstalling || mcpUninstalling" @click="uninstallNpmMcpFallback">
                              <Loader2 v-if="mcpUninstalling" class="mr-2 h-4 w-4 animate-spin" />
                              <Trash2 v-else class="mr-2 h-4 w-4" />
                              {{ t("settings.mcpRemoveNpmFallbackButton") }}
                            </Button>
                          </div>
                        </div>
                      </TabsContent>
                    </Tabs>
                  </div>
                </TabsContent>

                <TabsContent data-settings-search-id="mcp-capabilities" value="capabilities" class="m-0 space-y-4">
                  <McpCapabilityBrowser
                    ref="mcpCapabilityBrowserRef"
                    v-model="mcpCapabilityBrowserState"
                    :catalog="mcpToolCatalog"
                    :loading="mcpToolCatalogLoading"
                    :load-error="mcpToolCatalogError"
                    :allowed-tool-names="mcpAllowedToolNames"
                    :saved-tool-names="mcpPolicyBaseline.allowedToolNames"
                    :save-toolset="applyMcpToolset"
                    :connections="mcpCoverageConnections"
                    :disabled="mcpPolicyControlsDisabled"
                    :plugins="mcpPluginViews"
                    :plugins-loading="mcpPluginViewsLoading"
                    :plugins-error="mcpPluginViewsError"
                    :pending-plugin-ids="[...mcpPluginSavingIds]"
                    :save-plugin="persistMcpPluginGrant"
                    @set:toolset="onMcpToolsetAllowedChange"
                    @set:tool="onMcpToolAllowedChange"
                    @set:category="onMcpCategoryAllowedChange"
                    @retry="ensureMcpToolCatalog"
                    @refresh:plugins="loadMcpPluginViews"
                  >
                    <template #plugin-warning>
                      <div v-if="mcpPluginToolsBlockedByAllowlist" class="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" data-mcp-plugin-allowlist-blocked>
                        <AlertTriangle class="size-3.5 shrink-0" />
                        <div class="min-w-0 flex-1 space-y-1">
                          <p>{{ t("settings.mcpPluginAllowlistBlocked") }}</p>
                          <p>{{ t("settings.mcpBrowser.draftHint") }}</p>
                        </div>
                        <Button variant="outline" size="sm" class="h-7 shrink-0 text-xs" :disabled="mcpPolicyControlsDisabled" @click="onMcpAllowPluginTools">{{ t("settings.mcpPluginAllowlistAllow") }}</Button>
                      </div>
                      <p v-if="mcpPluginAllowlistPending" role="status" class="text-xs text-muted-foreground" data-mcp-plugin-allowlist-pending>{{ t("settings.mcpBrowser.draftHint") }}</p>
                    </template>
                    <template #advanced>
                      <McpPluginToolsModeSetting :model-value="mcpPolicyDraft.pluginToolsMode" :disabled="mcpPolicyControlsDisabled" @update:model-value="(value) => stageMcpPolicy({ pluginToolsMode: value })" />
                      <section class="rounded-md border p-3" data-mcp-plugin-tool-entries>
                        <h4 class="text-sm font-medium">
                          {{ t("settings.mcpPluginToolEntriesTitle") }} <span class="font-normal text-muted-foreground">({{ mcpCustomToolEntries.length }})</span>
                        </h4>
                        <div class="mt-2 space-y-2">
                          <p class="text-xs text-muted-foreground">{{ t("settings.mcpPluginToolEntriesHint") }}</p>
                          <div class="flex gap-2">
                            <Input v-model="mcpCustomToolInput" class="h-8 flex-1 font-mono text-xs" :placeholder="t('settings.mcpToolCustomPlaceholder')" :disabled="mcpCatalogControlsDisabled" spellcheck="false" @keydown.enter.prevent="onMcpCustomToolAdd" />
                            <Button variant="outline" size="sm" class="h-8 shrink-0" :disabled="mcpCatalogControlsDisabled || !mcpCustomToolInput.trim()" @click="onMcpCustomToolAdd">{{ t("settings.mcpToolCustomAdd") }}</Button>
                          </div>
                          <div v-if="mcpCustomToolEntries.length" class="flex flex-wrap gap-1.5">
                            <span v-for="name in mcpCustomToolEntries" :key="name" class="flex min-w-0 max-w-full items-center gap-1 rounded border bg-background px-2 py-1 font-mono text-xs">
                              <span class="min-w-0 break-all">{{ name }}</span>
                              <button type="button" class="text-muted-foreground transition-colors hover:text-destructive" :disabled="mcpCatalogControlsDisabled" :aria-label="t('settings.mcpToolCustomRemove')" @click="onMcpCustomToolRemove(name)">
                                <X class="size-3" />
                              </button>
                            </span>
                          </div>
                        </div>
                      </section>
                    </template>
                  </McpCapabilityBrowser>
                </TabsContent>

                <TabsContent value="permissions" class="m-0 space-y-4">
                  <p v-if="mcpPolicyLoadError" class="rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                    {{ t("settings.mcpPolicyLoadFailed", { error: mcpPolicyLoadError }) }}
                  </p>
                  <div v-if="mcpAccessPolicyError" role="alert" class="space-y-2 rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                    <p>{{ t("settings.mcpPolicyLoadFailed", { error: mcpAccessPolicyError }) }}</p>
                    <Button variant="outline" size="sm" :disabled="mcpAccessPolicyLoading || mcpPolicyRecovering" @click="loadMcpPluginScopeContext">{{ t("settings.mcpPolicyRetry") }}</Button>
                    <Button v-if="mcpAccessPolicyError.includes('invalid MCP access policy')" variant="outline" size="sm" :disabled="mcpPolicyRecovering || mcpPolicySaving" @click="mcpPolicyRecoveryConfirmation = true">{{ t("settings.mcpPolicyRecover") }}</Button>
                  </div>
                  <McpDefaultAccessPanel v-if="!mcpAccessPolicyError" data-settings-search-id="mcp-overrides" :mode="mcpExecutionMode" :disabled="mcpPolicyControlsDisabled" @set:mode="onMcpExecutionModeChange" />
                  <section v-if="!mcpAccessPolicyError" data-settings-search-id="mcp-connections" class="rounded-md border bg-background p-3 sm:p-4">
                    <p v-if="mcpSelectableConnections.length < connectionStore.connections.length" class="mb-3 text-xs text-muted-foreground">{{ t("settings.mcpAccessTreeOneTimeHint") }}</p>
                    <McpAccessTree
                      :policy="mcpPolicyDraft"
                      :layout="connectionStore.sidebarLayout"
                      :connections="mcpSelectableConnections"
                      :disabled="mcpPolicyControlsDisabled"
                      :load-databases="loadMcpTreeDatabases"
                      :saved-policy="mcpPolicyBaseline"
                      :save-database-access="applyMcpDatabaseAccess"
                      @set:database-access="onMcpDatabaseAccessChange"
                      @set:scope-mode="onMcpTreeScopeMode"
                      @set:group-visible="onMcpTreeGroupVisible"
                      @set:connection-visible="onMcpTreeConnectionVisible"
                      @set:group-level="onMcpGroupExecutionModeChange"
                      @set:connection-level="onMcpConnectionExecutionModeChange"
                      @set:database-scope="onMcpTreeDatabaseScope"
                      @set:database-allowed="onMcpTreeDatabaseAllowed"
                      @set:database-level="onMcpDatabaseExecutionModeChange"
                      @set:salesforce-dml="onMcpConnectionSalesforceDmlChange"
                      :plugin-scopes="mcpPluginScopes"
                      :access-policy="mcpAccessPolicy"
                      :save-plugin-scope="setMcpPluginScopeRule"
                      :list-plugin-scopes="listMcpPluginScopes"
                      @plugin-scope-saved="mcpAccessPolicy = $event"
                    />
                  </section>
                  <McpCallSafetyPanel
                    v-if="!mcpAccessPolicyError"
                    data-settings-search-id="mcp-call-safety"
                    :mode="mcpPolicyDraft.callConfirmation === 'high_risk' ? 'high_risk' : mcpPolicyDraft.promptHighRiskSql ? 'full' : 'off'"
                    :disabled="mcpPolicyControlsDisabled"
                    @set:confirmation="onMcpHighRiskConfirmationChange"
                  />
                  <p class="text-xs text-muted-foreground">{{ t("settings.mcpPermissionsDraftHint") }}</p>
                </TabsContent>
                <div v-if="mcpManagementTab === 'access'" class="space-y-5 border-t border-border/60 pt-5 sm:ml-1">
                  <div data-settings-search-id="mcp-query-timeout" class="space-y-3">
                    <div>
                      <p class="text-sm font-semibold text-foreground">{{ t("settings.mcpRuntimeSettings") }}</p>
                      <p class="mt-1 text-xs text-muted-foreground">{{ t("settings.mcpQueryTimeoutDescription") }}</p>
                    </div>
                    <div class="grid items-center gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(12rem,18rem)]">
                      <Label id="mcp-query-timeout-label">{{ t("settings.mcpQueryTimeout") }}</Label>
                      <div class="space-y-1">
                        <Input id="mcp-query-timeout" v-model="mcpQueryTimeoutInput" type="number" min="0" step="1" inputmode="numeric" placeholder="0" :disabled="mcpPolicyControlsDisabled" @input.capture="onMcpQueryTimeoutInput" />
                      </div>
                    </div>
                  </div>
                  <div v-if="mcpTransportTab === 'stdio'" data-settings-search-id="mcp-client-config" class="space-y-3">
                    <div>
                      <Label>{{ t("settings.mcpConfig") }}</Label>
                      <p class="mt-1 text-xs text-muted-foreground">{{ t("settings.mcpConfigOptionsHint") }}</p>
                    </div>
                    <Tabs v-model="mcpConfigTab" class="space-y-3">
                      <TabsList class="settings-mcp-config-tabs h-auto min-h-8 w-full min-w-0 max-w-full justify-start gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain group-data-horizontal/tabs:h-auto">
                        <TabsTrigger value="claude" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Claude Code</TabsTrigger>
                        <TabsTrigger value="cursor" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Cursor</TabsTrigger>
                        <TabsTrigger value="codebuddy" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">CodeBuddy Code CLI</TabsTrigger>
                        <TabsTrigger value="zcode" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">ZCode</TabsTrigger>
                        <TabsTrigger value="trae" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">TRAE</TabsTrigger>
                        <TabsTrigger value="vscode" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">VS Code</TabsTrigger>
                        <TabsTrigger value="windsurf" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Windsurf</TabsTrigger>
                        <TabsTrigger value="codex" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Codex</TabsTrigger>
                        <TabsTrigger value="deepseek-harness" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">DeepSeek Harness</TabsTrigger>
                        <TabsTrigger value="opencode" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">OpenCode</TabsTrigger>
                        <TabsTrigger value="pi" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Pi</TabsTrigger>
                        <TabsTrigger value="cherry-studio" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Cherry Studio</TabsTrigger>
                        <TabsTrigger value="qoder" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Qoder</TabsTrigger>
                        <TabsTrigger value="workbuddy" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">WorkBuddy</TabsTrigger>
                        <TabsTrigger value="antigravity" class="settings-mcp-config-tab h-7 flex-none shrink-0 px-2.5">Antigravity</TabsTrigger>
                      </TabsList>

                      <TabsContent value="claude" class="m-0">
                        <div class="relative rounded-md border bg-background p-3">
                          <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpJsonRecommendedConfig }}</code></pre>
                          <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('claude-config', mcpJsonRecommendedConfig)">
                            <CheckCircle2 v-if="mcpCopied === 'claude-config'" class="h-3.5 w-3.5 text-green-500" />
                            <Copy v-else class="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TabsContent>

                      <TabsContent value="cursor" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpCursorConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpJsonRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('cursor-config', mcpJsonRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'cursor-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="codebuddy" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpCodeBuddyConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpJsonRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('codebuddy-config', mcpJsonRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'codebuddy-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="zcode" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpZCodeConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpJsonRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('zcode-config', mcpJsonRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'zcode-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="trae" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpTraeConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpTraeRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('trae-config', mcpTraeRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'trae-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="vscode" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpVsCodeConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpVsCodeRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('vscode-config', mcpVsCodeRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'vscode-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="windsurf" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpWindsurfConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpJsonRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('windsurf-config', mcpJsonRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'windsurf-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="codex" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpCodexConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpCodexRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('codex-config', mcpCodexRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'codex-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="deepseek-harness" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpDeepSeekHarnessConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpDeepSeekHarnessRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('deepseek-harness-config', mcpDeepSeekHarnessRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'deepseek-harness-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="opencode" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpOpenCodeConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpOpenCodeRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('opencode-config', mcpOpenCodeRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'opencode-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="pi" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpPiConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpPiRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('pi-config', mcpPiRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'pi-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="cherry-studio" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpCherryStudioConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpCherryStudioRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('cherry-studio-config', mcpCherryStudioRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'cherry-studio-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="qoder" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpQoderConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpQoderRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('qoder-config', mcpQoderRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'qoder-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="workbuddy" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpWorkBuddyConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpWorkBuddyRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('workbuddy-config', mcpWorkBuddyRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'workbuddy-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>

                      <TabsContent value="antigravity" class="m-0">
                        <div class="space-y-2">
                          <div class="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                            {{ t("settings.mcpAntigravityConfigPath") }}
                          </div>
                          <div class="relative rounded-md border bg-background p-3">
                            <pre class="overflow-x-auto whitespace-pre text-xs leading-relaxed"><code>{{ mcpAntigravityRecommendedConfig }}</code></pre>
                            <Button type="button" variant="outline" size="icon" class="absolute right-2 top-2 h-7 w-7" :title="t('common.copy')" @click="copyMcpText('antigravity-config', mcpAntigravityRecommendedConfig)">
                              <CheckCircle2 v-if="mcpCopied === 'antigravity-config'" class="h-3.5 w-3.5 text-green-500" />
                              <Copy v-else class="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      </TabsContent>
                    </Tabs>
                  </div>

                  <div v-if="mcpTransportTab === 'stdio' && (mcpStatus?.error || mcpStatusError)" class="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                    {{ mcpStatusError || mcpStatus?.error }}
                  </div>

                  <div v-if="mcpTransportTab === 'stdio'" class="flex items-center gap-2 text-xs text-muted-foreground">
                    <Terminal class="h-3.5 w-3.5" />
                    <span>{{ t("settings.mcpDetectionTiming") }} {{ t("settings.mcpNativeManagementBoundary") }}</span>
                  </div>
                </div>
              </Tabs>
            </section>

            <section v-else-if="activeSettingsTab === 'masking'" data-settings-search-id="masking" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('masking')]">
              <div v-if="dataMaskingLoadError" role="alert" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                <span>{{ t("settings.mcpPolicyLoadFailed", { error: dataMaskingLoadError }) }}</span>
                <Button variant="outline" size="sm" :disabled="dataMaskingLoading" @click="reloadDataMaskingPolicy">{{ t("settings.mcpPolicyRetry") }}</Button>
              </div>
              <McpDataMaskingPanel
                v-else
                :masking="dataMaskingPolicyDraft"
                :mcp-policy="mcpPolicyDraft"
                :layout="connectionStore.sidebarLayout"
                :connections="mcpSelectableConnections"
                :disabled="dataMaskingControlsDisabled"
                :focus-channel="dataMaskingFocusChannel"
                :focus-channel-revision="dataMaskingFocusRevision"
                :has-unsaved="dataMaskingDirty"
                :load-databases="loadMcpTreeDatabases"
                @update:masking="stageDataMaskingPolicy"
                @apply="applyDataMaskingSettings"
                @discard="discardDataMaskingDraft"
              />
            </section>

            <section v-else-if="activeSettingsTab === 'updates'" data-settings-search-id="updates" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('updates')]">
              <div class="space-y-3 rounded-lg border bg-muted/20 p-4">
                <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div class="min-w-0 space-y-1">
                    <Label>{{ t("settings.updateStatusTitle") }}</Label>
                    <p class="text-sm text-muted-foreground">{{ t("settings.updateStatusDescription") }}</p>
                  </div>
                  <div class="flex shrink-0 items-center gap-2">
                    <Button type="button" variant="outline" size="sm" class="h-8 min-w-20" :disabled="props.checkingUpdates || props.updatingAllUpdates" :aria-label="t('settings.checkUpdates')" @click="emit('check-updates')">
                      <Loader2 v-if="props.checkingUpdates" class="h-3.5 w-3.5 animate-spin" />
                      <span v-else>{{ t("settings.checkUpdates") }}</span>
                    </Button>
                    <Button v-if="hasAnyUpdate" type="button" size="sm" class="h-8" :disabled="props.checkingUpdates || props.updatingAllUpdates" @click="emit('update-all')">
                      <Loader2 v-if="props.updatingAllUpdates" class="h-3.5 w-3.5 animate-spin" />
                      <RefreshCw v-else class="h-3.5 w-3.5" />
                      {{ t("settings.updateAll") }}
                    </Button>
                  </div>
                </div>
                <div class="grid gap-2 sm:grid-cols-2">
                  <div class="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2.5 text-sm">
                    <button type="button" class="min-w-0 space-y-0.5 rounded-sm text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" @click="emit('open-update-center')">
                      <div class="font-medium">{{ t("settings.updateClient") }}</div>
                      <div class="flex items-center gap-1.5" :class="updateCheckLoading.app ? 'text-muted-foreground' : props.appUpdateAvailable ? 'text-primary' : 'text-muted-foreground'">
                        <Loader2 v-if="updateCheckLoading.app" class="h-3 w-3 animate-spin" />
                        <span>{{ updateCheckLoading.app ? t("updates.checking") : appUpdateStatusText }}</span>
                      </div>
                    </button>
                    <div class="flex shrink-0 items-center gap-2">
                      <Label for="auto-update-app" class="text-xs font-normal text-muted-foreground">{{ t("settings.autoUpdate") }}</Label>
                      <Switch id="auto-update-app" v-model="editAutoUpdateApp" :aria-label="t('settings.autoUpdateApp')" />
                    </div>
                  </div>
                  <div class="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2.5 text-sm">
                    <button type="button" class="min-w-0 space-y-0.5 rounded-sm text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" @click="emit('open-driver-store', 'agent')">
                      <div class="font-medium">{{ t("settings.updateDrivers") }}</div>
                      <div class="flex items-center gap-1.5" :class="updateCheckLoading.drivers ? 'text-muted-foreground' : (props.driverUpdateCount || 0) > 0 ? 'text-primary' : 'text-muted-foreground'">
                        <Loader2 v-if="updateCheckLoading.drivers" class="h-3 w-3 animate-spin" />
                        <span>{{ updateCheckLoading.drivers ? t("updates.checking") : (props.driverUpdateCount || 0) > 0 ? t("settings.updateCount", { count: props.driverUpdateCount }) : t("settings.upToDate") }}</span>
                      </div>
                    </button>
                    <div class="flex shrink-0 items-center gap-2">
                      <Label for="auto-update-drivers" class="text-xs font-normal text-muted-foreground">{{ t("settings.autoUpdate") }}</Label>
                      <Switch id="auto-update-drivers" v-model="editAutoUpdateDrivers" :aria-label="t('settings.autoUpdateDrivers')" />
                    </div>
                  </div>
                  <div class="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2.5 text-sm">
                    <button type="button" class="min-w-0 space-y-0.5 rounded-sm text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" @click="emit('open-driver-store', 'jdbc')">
                      <div class="font-medium">{{ t("settings.updateJdbc") }}</div>
                      <div class="flex items-center gap-1.5" :class="updateCheckLoading.jdbc ? 'text-muted-foreground' : props.jdbcUpdateAvailable ? 'text-primary' : 'text-muted-foreground'">
                        <Loader2 v-if="updateCheckLoading.jdbc" class="h-3 w-3 animate-spin" />
                        <span>{{ updateCheckLoading.jdbc ? t("updates.checking") : props.jdbcUpdateAvailable ? t("settings.updateAvailable") : t("settings.upToDate") }}</span>
                      </div>
                    </button>
                    <div class="flex shrink-0 items-center gap-2">
                      <Label for="auto-update-jdbc" class="text-xs font-normal text-muted-foreground">{{ t("settings.autoUpdate") }}</Label>
                      <Switch id="auto-update-jdbc" v-model="editAutoUpdateJdbc" :aria-label="t('settings.autoUpdateJdbc')" />
                    </div>
                  </div>
                  <div class="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2.5 text-sm">
                    <button type="button" class="min-w-0 space-y-0.5 rounded-sm text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" @click="emit('open-mcp-settings')">
                      <div class="font-medium">{{ t("settings.updateMcp") }}</div>
                      <div class="flex items-center gap-1.5" :class="updateCheckLoading.mcp ? 'text-muted-foreground' : props.mcpUpdateAvailable ? 'text-primary' : 'text-muted-foreground'">
                        <Loader2 v-if="updateCheckLoading.mcp" class="h-3 w-3 animate-spin" />
                        <span>{{ updateCheckLoading.mcp ? t("updates.checking") : props.mcpUpdateAvailable ? t("settings.updateAvailable") : t("settings.upToDate") }}</span>
                      </div>
                    </button>
                    <div class="flex shrink-0 items-center gap-2">
                      <Label for="auto-update-mcp" class="text-xs font-normal text-muted-foreground">{{ t("settings.autoUpdate") }}</Label>
                      <Switch id="auto-update-mcp" v-model="editAutoUpdateMcp" :aria-label="t('settings.autoUpdateMcp')" />
                    </div>
                  </div>
                  <div class="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2.5 text-sm">
                    <button type="button" class="min-w-0 space-y-0.5 rounded-sm text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" @click="emit('open-plugin-center')">
                      <div class="font-medium">{{ t("settings.updatePlugins") }}</div>
                      <div class="flex items-center gap-1.5" :class="updateCheckLoading.plugins ? 'text-muted-foreground' : (props.pluginUpdateCount || 0) > 0 ? 'text-primary' : 'text-muted-foreground'">
                        <Loader2 v-if="updateCheckLoading.plugins" class="h-3 w-3 animate-spin" />
                        <span>{{ updateCheckLoading.plugins ? t("updates.checking") : (props.pluginUpdateCount || 0) > 0 ? t("settings.updateCount", { count: props.pluginUpdateCount }) : t("settings.upToDate") }}</span>
                      </div>
                    </button>
                    <div class="flex shrink-0 items-center gap-2">
                      <Label for="auto-update-plugins" class="text-xs font-normal text-muted-foreground">{{ t("settings.autoUpdate") }}</Label>
                      <Switch id="auto-update-plugins" v-model="editAutoUpdatePlugins" :aria-label="t('settings.autoUpdatePlugins')" />
                    </div>
                  </div>
                </div>
                <p class="border-t pt-3 text-xs text-muted-foreground">{{ t("settings.updateRestartHint") }}</p>
              </div>

              <div data-settings-search-id="updates-driver-reminders" :class="['flex items-center justify-between gap-4 rounded-lg border p-4', settingsSearchTargetClass('updates-driver-reminders')]">
                <div class="min-w-0 space-y-1">
                  <Label for="driver-update-notifications">{{ t("settings.driverUpdateNotifications") }}</Label>
                  <p class="text-sm text-muted-foreground">{{ t("settings.driverUpdateNotificationsDescription") }}</p>
                </div>
                <Switch id="driver-update-notifications" v-model="editDriverUpdateNotificationsEnabled" />
              </div>

              <div class="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
                <div class="min-w-0 space-y-1">
                  <Label>{{ t("settings.updateChannel") }}</Label>
                  <p class="text-sm text-muted-foreground">{{ t("settings.updateChannelDescription") }}</p>
                </div>
                <Select :model-value="editUpdateChannel" @update:model-value="onUpdateChannelChange">
                  <SelectTrigger class="h-9 w-full sm:w-[180px]"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stable">{{ t("settings.updateChannelStable") }}</SelectItem>
                    <SelectItem value="beta">{{ t("settings.updateChannelBeta") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div class="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
                <div class="min-w-0 space-y-1">
                  <Label>{{ t("settings.updateDownloadSource") }}</Label>
                  <p class="text-sm text-muted-foreground">{{ t("settings.updateDownloadSourceDescription") }}</p>
                </div>
                <Select :model-value="editUpdateDownloadSource" @update:model-value="onUpdateDownloadSourceChange">
                  <SelectTrigger class="h-9 w-full sm:w-[180px]"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="official">{{ t("settings.updateDownloadSourceOfficial") }}</SelectItem>
                    <SelectItem value="cnb">{{ t("settings.updateDownloadSourceCnb") }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <ChangelogPanel :checking-updates="props.checkingUpdates" @check-updates="emit('check-updates')" />
            </section>

            <section v-else-if="activeSettingsTab === 'security' && isWeb" data-settings-search-id="security" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('security')]">
              <div class="space-y-3">
                <Label class="text-base">{{ t("auth.changePassword") }}</Label>
                <p class="text-sm text-muted-foreground">
                  {{ t("auth.changePasswordDescription") }}
                </p>
                <PasswordInput v-model="oldPassword" :placeholder="t('auth.oldPassword')" inputClass="h-9" autocomplete="off" />
                <PasswordInput v-model="newPassword" :placeholder="t('auth.newPassword')" inputClass="h-9" autocomplete="off" />
                <PasswordInput v-model="confirmNewPassword" :placeholder="t('auth.confirmPassword')" inputClass="h-9" autocomplete="off" />
                <p v-if="passwordMessage" class="text-xs" :class="passwordError ? 'text-destructive' : 'text-green-500'">
                  {{ passwordMessage }}
                </p>
              </div>

              <div class="border-t border-border/60 pt-5 space-y-3">
                <WebLoginCaptchaSetting />
              </div>

              <div class="border-t border-border/60 pt-5 space-y-3">
                <Label class="text-base">{{ t("auth.logout") }}</Label>
                <p class="text-sm text-muted-foreground">
                  {{ t("auth.logoutDescription") }}
                </p>
                <div>
                  <Button variant="outline" class="gap-2 text-destructive hover:text-destructive" @click="emit('logout')">
                    <LogOut class="h-4 w-4" />
                    {{ t("auth.logout") }}
                  </Button>
                </div>
              </div>
            </section>

            <section v-else-if="activeSettingsTab === 'tunnels'" data-settings-search-id="tunnels" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('tunnels')]">
              <TunnelProfileManager />
            </section>

            <section v-else-if="activeSettingsTab === 'about'" data-settings-search-id="about" :class="['flex flex-col gap-5 py-2', settingsSearchTargetClass('about')]">
              <div class="rounded-lg border p-4">
                <div class="settings-about-section-header flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div class="min-w-0 space-y-1">
                    <Label>{{ t("settings.supportInfoTitle") }}</Label>
                    <p class="text-sm text-muted-foreground">
                      {{ t("settings.supportInfoDescription") }}
                    </p>
                  </div>
                  <div class="settings-about-section-actions flex shrink-0 flex-wrap items-center gap-2">
                    <Button type="button" variant="outline" size="sm" class="shrink-0" :disabled="appSupportInfoLoading && !appSupportInfo" @click="copyAppSupportInfo">
                      <Loader2 v-if="appSupportInfoLoading && !appSupportInfo" class="mr-1 h-3.5 w-3.5 animate-spin" />
                      <CheckCircle2 v-else-if="appSupportInfoCopied" class="mr-1 h-3.5 w-3.5" />
                      <Copy v-else class="mr-1 h-3.5 w-3.5" />
                      {{ appSupportInfoCopied ? t("settings.supportInfoCopied") : t("settings.supportInfoCopy") }}
                    </Button>
                  </div>
                </div>
                <TooltipProvider v-if="appSupportInfoRows.length">
                  <div class="mt-4 grid gap-3 sm:grid-cols-4">
                    <Tooltip v-for="row in appSupportInfoRows" :key="row.key">
                      <TooltipTrigger as-child>
                        <div class="min-w-0 rounded-md bg-muted/30 px-3 py-2" :class="row.tooltip ? 'cursor-help' : ''">
                          <div class="text-xs font-medium text-muted-foreground">
                            {{ row.label }}
                          </div>
                          <div class="mt-1 min-w-0 select-text break-words font-mono text-xs text-foreground">
                            {{ row.value }}
                          </div>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent v-if="row.tooltip" class="max-w-[520px] whitespace-pre-line break-words text-xs leading-relaxed" side="top" align="start" :side-offset="8">
                        {{ row.tooltip }}
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </TooltipProvider>
                <p v-else class="mt-4 text-sm text-muted-foreground">
                  {{ t("settings.supportInfoLoading") }}
                </p>
                <p v-if="appSupportInfoError" class="mt-3 text-xs text-destructive">
                  {{
                    t("settings.supportInfoLoadFailed", {
                      message: appSupportInfoError,
                    })
                  }}
                </p>
              </div>

              <SettingsTransferPanel
                :has-unapplied-changes="hasChanges"
                :build-saved-export-payload="buildSettingsExportPayload"
                :build-applied-export-payload="buildAppliedExportPayload"
                :apply-imported-settings="applyImportedEditorSettings"
                :apply-imported-extras="applyImportedExtras"
                :get-draft-conflict-categories="getDraftConflictCategories"
              />

              <div v-if="!isWeb" class="settings-item flex flex-col gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <div class="flex items-center justify-between gap-4">
                  <div class="space-y-1">
                    <Label for="debug-logging-enabled">{{ t("settings.debugLoggingEnabled") }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t("settings.debugLoggingEnabledDescription") }}
                    </p>
                  </div>
                  <Switch id="debug-logging-enabled" v-model="editDebugLoggingEnabled" />
                </div>
                <div class="flex justify-end gap-2">
                  <Button type="button" variant="outline" size="sm" @click="clearDebugLogs">
                    {{ t("settings.debugLogsClear") }}
                  </Button>
                  <Button type="button" variant="outline" size="sm" @click="copyDebugLogs">
                    {{ debugLogCopied ? t("settings.debugLogsCopied") : t("settings.debugLogsCopy") }}
                  </Button>
                  <Button type="button" variant="outline" size="sm" @click="exportDebugLogs">
                    {{ debugLogDownloaded ? t("settings.debugLogsDownloaded") : t("settings.debugLogsDownload") }}
                  </Button>
                </div>
              </div>

              <div class="grid gap-3 sm:grid-cols-3">
                <button type="button" class="rounded-lg border p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" @click="openExternalUrl('https://qm.qq.com/cgi-bin/qm/qr?k=&group_code=244975070')">
                  <div class="flex items-center gap-2 text-sm font-medium">
                    <img
                      src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIGhlaWdodD0iODYiIHdpZHRoPSI4NiIgdmlld0JveD0iMCAwIDEyMCAxNDUiPjxwYXRoIGZpbGw9IiNmYWFiMDciIGQ9Ik02MC41MDMgMTQyLjIzN2MtMTIuNTMzIDAtMjQuMDM4LTQuMTk1LTMxLjQ0NS0xMC40Ni0zLjc2MiAxLjEyNC04LjU3NCAyLjkzMi0xMS42MSA1LjE3NS0yLjYgMS45MTgtMi4yNzUgMy44NzQtMS44MDcgNC42NjMgMi4wNTYgMy40NyAzNS4yNzMgMi4yMTYgNDQuODYyIDEuMTM2em0wIDBjMTIuNTM1IDAgMjQuMDM5LTQuMTk1IDMxLjQ0Ny0xMC40NiAzLjc2IDEuMTI0IDguNTczIDIuOTMyIDExLjYxIDUuMTc1IDIuNTk4IDEuOTE4IDIuMjc0IDMuODc0IDEuODA1IDQuNjYzLTIuMDU2IDMuNDctMzUuMjcyIDIuMjE2LTQ0Ljg2MiAxLjEzNnptMCAwIi8+PHBhdGggZD0iTTYwLjU3NiA2Ny4xMTljMjAuNjk4LS4xNCAzNy4yODYtNC4xNDcgNDIuOTA3LTUuNjgzIDEuMzQtLjM2NyAyLjA1Ni0xLjAyNCAyLjA1Ni0xLjAyNC4wMDUtLjE4OS4wODUtMy4zNy4wODUtNS4wMUMxMDUuNjI0IDI3Ljc2OCA5Mi41OC4wMDEgNjAuNSAwIDI4LjQyLjAwMSAxNS4zNzUgMjcuNzY5IDE1LjM3NSA1NS40MDFjMCAxLjY0Mi4wOCA0LjgyMi4wODYgNS4wMSAwIDAgLjU4My42MTUgMS42NS45MTMgNS4xOSAxLjQ0NCAyMi4wOSA1LjY1IDQzLjMxMiA1Ljc5NXptNTYuMjQ1IDIzLjAyYy0xLjI4My00LjEyOS0zLjAzNC04Ljk0NC00LjgwOC0xMy41NjggMCAwLTEuMDItLjEyNi0xLjUzNy4wMjMtMTUuOTEzIDQuNjIzLTM1LjIwMiA3LjU3LTQ5LjkgNy4zOTJoLS4xNTNjLTE0LjYxNi4xNzUtMzMuNzc0LTIuNzM3LTQ5LjYzNC03LjMxNS0uNjA2LS4xNzUtMS44MDItLjEtMS44MDItLjEtMS43NzQgNC42MjQtMy41MjUgOS40NC00LjgwOCAxMy41NjgtNi4xMTkgMTkuNjktNC4xMzYgMjcuODM4LTIuNjI3IDI4LjAyIDMuMjM5LjM5MiAxMi42MDYtMTQuODIxIDEyLjYwNi0xNC44MjEgMCAxNS40NTkgMTMuOTU3IDM5LjE5NSA0NS45MTggMzkuNDEzaC44NDhjMzEuOTYtLjIxOCA0NS45MTctMjMuOTU0IDQ1LjkxNy0zOS40MTMgMCAwIDkuMzY4IDE1LjIxMyAxMi42MDcgMTQuODIyIDEuNTA4LS4xODMgMy40OTEtOC4zMzItMi42MjctMjguMDIxIi8+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTQ5LjA4NSA0MC44MjRjLTQuMzUyLjE5Ny04LjA3LTQuNzYtOC4zMDQtMTEuMDYzLS4yMzYtNi4zMDUgMy4wOTgtMTEuNTc2IDcuNDUtMTEuNzczIDQuMzQ3LS4xOTUgOC4wNjQgNC43NiA4LjMgMTEuMDY1LjIzOCA2LjMwNi0zLjA5NyAxMS41NzctNy40NDYgMTEuNzcxbTMxLjEzMy0xMS4wNjNjLS4yMzMgNi4zMDItMy45NTEgMTEuMjYtOC4zMDMgMTEuMDYzLTQuMzUtLjE5NS03LjY4NC01LjQ2NS03LjQ0Ni0xMS43Ny4yMzYtNi4zMDUgMy45NTItMTEuMjYgOC4zLTExLjA2NiA0LjM1Mi4xOTcgNy42ODYgNS40NjggNy40NDkgMTEuNzczIi8+PHBhdGggZmlsbD0iI2ZhYWIwNyIgZD0iTTg3Ljk1MiA0OS43MjVDODYuNzkgNDcuMTUgNzUuMDc3IDQ0LjI4IDYwLjU3OCA0NC4yOGgtLjE1NmMtMTQuNSAwLTI2LjIxMiAyLjg3LTI3LjM3NSA1LjQ0NmEuODYzLjg2MyAwIDAwLS4wODUuMzY3Ljg4Ljg4IDAgMDAuMTYuNDk2Yy45OCAxLjQyNyAxMy45ODUgOC40ODcgMjcuMyA4LjQ4N2guMTU2YzEzLjMxNCAwIDI2LjMxOS03LjA1OCAyNy4yOTktOC40ODdhLjg3My44NzMgMCAwMC4xNi0uNDk4Ljg1Ni44NTYgMCAwMC0uMDg1LS4zNjUiLz48cGF0aCBkPSJNNTQuNDM0IDI5Ljg1NGMuMTk5IDIuNDktMS4xNjcgNC43MDItMy4wNDYgNC45NDMtMS44ODMuMjQyLTMuNTY4LTEuNTgtMy43NjgtNC4wNy0uMTk3LTIuNDkyIDEuMTY3LTQuNzA0IDMuMDQzLTQuOTQ0IDEuODg2LS4yNDQgMy41NzQgMS41OCAzLjc3MSA0LjA3bTExLjk1Ni44MzNjLjM4NS0uNjg5IDMuMDA0LTQuMzEyIDguNDI3LTIuOTkzIDEuNDI1LjM0NyAyLjA4NC44NTcgMi4yMjMgMS4wNTcuMjA1LjI5Ni4yNjIuNzE4LjA1MyAxLjI4Ni0uNDEyIDEuMTI2LTEuMjYzIDEuMDk1LTEuNzM0Ljg3NS0uMzA1LS4xNDItNC4wODItMi42Ni03LjU2MiAxLjA5Ny0uMjQuMjU3LS42NjguMzQ2LTEuMDczLjA0LS40MDctLjMwOC0uNTc0LS45My0uMzM0LTEuMzYyIi8+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTYwLjU3NiA4My4wOGgtLjE1M2MtOS45OTYuMTItMjIuMTE2LTEuMjA0LTMzLjg1NC0zLjUxOC0xLjAwNCA1LjgxOC0xLjYxIDEzLjEzMi0xLjA5IDIxLjg1MyAxLjMxNiAyMi4wNDMgMTQuNDA3IDM1LjkgMzQuNjE0IDM2LjFoLjgyYzIwLjIwOC0uMiAzMy4yOTgtMTQuMDU3IDM0LjYxNi0zNi4xLjUyLTguNzIzLS4wODctMTYuMDM1LTEuMDkyLTIxLjg1NC0xMS43MzkgMi4zMTUtMjMuODYyIDMuNjQtMzMuODYgMy41MTgiLz48cGF0aCBmaWxsPSIjZWIxOTIzIiBkPSJNMzIuMTAyIDgxLjIzNXYyMS42OTNzOS45MzcgMi4wMDQgMTkuODkzLjYxNlY4My41MzVjLTYuMzA3LS4zNTctMTMuMTA5LTEuMTUyLTE5Ljg5My0yLjMiLz48cGF0aCBmaWxsPSIjZWIxOTIzIiBkPSJNMTA1LjUzOSA2MC40MTJzLTE5LjMzIDYuMTAyLTQ0Ljk2MyA2LjI3NWgtLjE1M2MtMjUuNTkxLS4xNzItNDQuODk2LTYuMjU1LTQ0Ljk2Mi02LjI3NUw4Ljk4NyA3Ni41N2MxNi4xOTMgNC44ODIgMzYuMjYxIDguMDI4IDUxLjQzNiA3Ljg0NWguMTUzYzE1LjE3NS4xODMgMzUuMjQyLTIuOTYzIDUxLjQzNy03Ljg0NXptMCAwIi8+PC9zdmc+"
                      alt="QQ"
                      class="h-7 w-7 rounded-md bg-white p-1"
                    />
                    {{ t("settings.qqGroup") }}
                    <ExternalLink class="ml-auto h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div class="mt-1 font-mono text-base">244975070</div>
                </button>
                <button type="button" class="rounded-lg border p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" @click="openExternalUrl('https://discord.gg/W7NyVDRt6a')">
                  <div class="flex items-center gap-2 text-sm font-medium">
                    <img src="https://cdn.simpleicons.org/discord/5865F2" alt="Discord" class="h-7 w-7 rounded-md bg-white p-1" />
                    Discord
                    <ExternalLink class="ml-auto h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div class="mt-1 text-sm text-primary">discord.gg/W7NyVDRt6a</div>
                </button>
                <button type="button" class="rounded-lg border p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" @click="openExternalUrl('https://docs.qq.com/doc/DVVhMY0h1ekJqc0tz')">
                  <div class="flex items-center gap-2 text-sm font-medium">
                    <span class="flex h-7 w-7 items-center justify-center rounded-md bg-[#07C160] text-white">
                      <svg class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <path
                          d="M9.5 4C5.36 4 2 6.69 2 10c0 1.89 1.08 3.56 2.78 4.66l-.7 2.1 2.46-1.23c.87.27 1.8.42 2.78.42.24 0 .48-.01.71-.03A5.93 5.93 0 0 1 10 14c0-3.31 3.13-6 7-6 .34 0 .67.03 1 .07C17.27 5.56 13.72 4 9.5 4Zm-3 4.5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm5 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2ZM22 14c0-2.76-2.69-5-6-5s-6 2.24-6 5 2.69 5 6 5c.73 0 1.43-.11 2.09-.3l1.72.86-.49-1.46C20.94 17.07 22 15.64 22 14Zm-7.5-.5a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5Zm4 0a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5Z"
                        />
                      </svg>
                    </span>
                    {{ t("settings.wechatGroup") }}
                    <ExternalLink class="ml-auto h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div class="mt-1 text-sm text-primary">
                    {{ t("settings.wechatGroupInvite") }}
                  </div>
                </button>
                <button
                  type="button"
                  class="rounded-lg border p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  @click="openExternalUrl('https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=30cvb14f-a9b1-4b12-adb6-2ff6d476a227')"
                >
                  <div class="flex items-center gap-2 text-sm font-medium">
                    <span class="flex h-7 w-7 items-center justify-center rounded-md bg-[#3370FF] text-white">
                      <svg class="h-4 w-4" viewBox="164 204 762 617" fill="currentColor" aria-hidden="true">
                        <path
                          d="M559.915 530.453c-46.507-111.786-194.56-248.469-262.806-302.826h333.782c47.146 16.298 87.616 134.677 101.973 191.808-35.499 31.21-119.787 97.109-172.95 111.018zM632.021 452.992c-45.184 60.48-133.546 121.963-172.053 145.13l-2.88 24.278 235.947 63.637c32.213-25.962 103.061-87.296 128.96-124.928 4.394-6.378 68.992-135.914 79.402-151.552-18.24-11.306-42.56-18.261-104.277-21.738-82.56-4.331-116.437 20.864-165.099 65.173zM187.883 712.917V393.515C397.568 599.808 558.315 642.688 641.045 653.76c124.459 5.419 154.667-73.045 181.142-93.099-97.024 153.174-224.64 235.734-384.747 235.734-128.107 0-219.755-55.659-249.557-83.478z"
                        />
                      </svg>
                    </span>
                    {{ t("settings.feishuGroup") }}
                    <ExternalLink class="ml-auto h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div class="mt-1 text-sm text-primary">applink.feishu.cn</div>
                </button>
                <button type="button" class="rounded-lg border p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" @click="openExternalUrl('https://github.com/t8y2/dbx')">
                  <div class="flex items-center gap-2 text-sm font-medium">
                    <img src="https://cdn.simpleicons.org/github/181717" alt="GitHub" class="h-7 w-7 rounded-md bg-white p-1" />
                    {{ t("settings.openSource") }}
                    <ExternalLink class="ml-auto h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div class="mt-1 text-sm text-primary">github.com/t8y2/dbx</div>
                </button>
                <button type="button" class="rounded-lg border p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" @click="openExternalUrl('https://dbxio.com')">
                  <div class="flex items-center gap-2 text-sm font-medium">
                    <AppLogo class="h-7 w-7" />
                    {{ t("settings.officialDocs") }}
                    <ExternalLink class="ml-auto h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div class="mt-1 text-sm text-primary">dbxio.com</div>
                </button>
              </div>
            </section>
          </div>
        </div>
      </div>

      <!--
       * 页脚按钮放在 settings-layout 之外——dialog 变体是第三行网格
       * （grid-rows-[auto_minmax(0,1fr)_auto]），page 变体是 shrink-0 的同级元素——
       * 这样滚动的主体内容永远不会把按钮挤出可视区（issue：界面缩放 ≥165% 时
       * 恢复默认/关闭/应用/应用并关闭 无法点击）。
       -->
      <DialogFooter v-if="hasSettingsApplyFooter(activeSettingsTab as SettingsCategory)" class="shrink-0 mx-0 mb-0 flex-row flex-wrap items-center justify-end gap-2 rounded-none border-t border-border/60 bg-transparent px-0 pb-0 pt-3 sm:flex-row sm:gap-2 [&>button]:w-auto [&>button]:shrink-0">
        <Button variant="outline" @click="resetDefaultsForTab(activeSettingsTab as SettingsCategory)">
          {{ t("settings.resetDefaults") }}
        </Button>
        <!-- 行内冲突说明收进浮层后，“应用为何被禁用”需要一处常驻解释。 -->
        <span v-if="hasBlockingShortcutConflicts" class="inline-flex items-center gap-1.5 text-xs text-destructive">
          <AlertTriangle class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {{ t("settings.shortcutConflictBlocksApply", { count: shortcutConflicts.length, pairs: shortcutConflictPairCount }) }}
        </span>
        <div class="flex-1" />
        <Button variant="outline" @click="closeSettings">
          {{ t("common.close") }}
        </Button>
        <Button :disabled="!hasChanges() || hasApplyBlocker" @click="applySettings">
          {{ t("settings.apply") }}
        </Button>
        <Button :disabled="hasApplyBlocker" @click="applySettingsAndClose">
          {{ t("settings.applyAndClose") }}
        </Button>
      </DialogFooter>

      <DialogFooter v-else-if="activeSettingsTab === 'ai'" class="shrink-0 mx-0 mb-0 flex-row flex-wrap items-center justify-end gap-2 rounded-none border-t border-border/60 bg-transparent px-0 pb-0 pt-3 sm:flex-row sm:gap-2 [&>button]:w-auto [&>button]:shrink-0">
        <template v-if="aiConfigListMode === 'list'">
          <div class="flex-1" />
          <Button variant="outline" @click="closeSettings">{{ t("common.close") }}</Button>
        </template>
        <template v-else>
          <template v-if="aiIsCcSwitchProvider">
            <div class="flex-1" />
            <Button variant="outline" @click="aiEnterListMode()">{{ t("common.cancel") }}</Button>
          </template>
          <template v-else>
            <div class="flex min-w-0 flex-1 items-center gap-2">
              <Button size="sm" variant="outline" :disabled="aiTesting || !!aiCliValidationError || !!aiHeadersValidationError || (!aiIsCliProvider && !aiEditEndpoint?.trim())" @click="aiTestConn">
                <Loader2 v-if="aiTesting" class="h-3 w-3 animate-spin mr-1" />
                {{ t("connection.test") }}
              </Button>
              <span v-if="aiTestResult === 'success'" class="text-xs text-green-500 flex items-center gap-1.5">
                <span>{{ t("connection.testSuccess") }}</span>
                <span v-if="aiTestLatency != null" class="text-green-500/70">{{ aiTestLatency }}ms</span>
              </span>
              <span v-else-if="aiTestResult === 'error'" class="flex min-w-0 max-w-lg items-center gap-1.5 text-xs text-destructive">
                <span class="min-w-0 select-text leading-4" :title="aiTestErrorDisplay">
                  <span v-if="aiTestErrorPresentation.summary" class="block font-medium">{{ aiTestErrorPresentation.summary }}</span>
                  <span class="block truncate text-destructive/80">{{ aiTestErrorPresentation.detail }}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="h-6 w-6 shrink-0 text-destructive/80 hover:text-destructive"
                  :title="aiTestErrorCopied ? t('ai.copied') : t('ai.copyTestResult')"
                  :aria-label="aiTestErrorCopied ? t('ai.copied') : t('ai.copyTestResult')"
                  @click="copyAiTestError"
                >
                  <CheckCircle2 v-if="aiTestErrorCopied" class="h-3.5 w-3.5" />
                  <Copy v-else class="h-3.5 w-3.5" />
                </Button>
              </span>
            </div>
            <Button variant="outline" @click="aiEnterListMode()">{{ t("common.cancel") }}</Button>
            <Button :disabled="!aiEditConfigName.trim() || !!aiCliValidationError" @click="aiSaveConfig">{{ t("settings.apply") }}</Button>
          </template>
        </template>
      </DialogFooter>

      <DialogFooter
        v-else-if="activeSettingsTab === 'sync' || activeSettingsTab === 'backups'"
        class="shrink-0 mx-0 mb-0 flex-row flex-wrap items-center justify-end gap-2 rounded-none border-t border-border/60 bg-transparent px-0 pb-0 pt-3 sm:flex-row sm:gap-2 [&>button]:w-auto [&>button]:shrink-0"
      >
        <Button variant="outline" @click="closeSettings">
          {{ t("common.close") }}
        </Button>
      </DialogFooter>

      <DialogFooter v-else-if="activeSettingsTab === 'mcp'" class="shrink-0 mx-0 mb-0 flex-row flex-wrap items-center justify-end gap-2 rounded-none border-t border-border/60 bg-transparent px-0 pb-0 pt-3 sm:flex-row sm:gap-2 [&>button]:w-auto [&>button]:shrink-0">
        <Button variant="outline" @click="closeSettings">
          {{ t("common.close") }}
        </Button>
        <div class="flex-1" />
        <Button v-if="!isWeb" variant="outline" :disabled="mcpStatusLoading" @click="refreshMcpStatus">
          <Loader2 v-if="mcpStatusLoading" class="mr-1 h-3 w-3 animate-spin" />
          <RefreshCw v-else class="mr-1 h-3 w-3" />
          {{ t("settings.mcpRefresh") }}
        </Button>
        <Button variant="outline" @click="openExternalUrl('https://dbxio.com/cn/docs/mcp')">
          <ExternalLink class="mr-1 h-3 w-3" />
          {{ t("settings.mcpGuide") }}
        </Button>
        <Button :disabled="!hasChanges() || hasApplyBlocker" @click="applySettings">
          {{ t("settings.apply") }}
        </Button>
        <Button :disabled="hasApplyBlocker" @click="applySettingsAndClose">
          {{ t("settings.applyAndClose") }}
        </Button>
      </DialogFooter>

      <DialogFooter v-else-if="activeSettingsTab === 'masking'" class="shrink-0 mx-0 mb-0 flex-row flex-wrap items-center justify-end gap-2 rounded-none border-t border-border/60 bg-transparent px-0 pb-0 pt-3 sm:flex-row sm:gap-2 [&>button]:w-auto [&>button]:shrink-0">
        <Button variant="outline" :disabled="dataMaskingControlsDisabled" @click="resetDataMaskingDefaults">
          {{ t("settings.resetDefaults") }}
        </Button>
        <div class="flex-1" />
        <span v-show="dataMaskingDirty" class="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-200" data-data-masking-footer-unsaved>
          <span class="size-1.5 rounded-full bg-amber-500" />
          <span>{{ t("settings.mcpMasking.unsavedBadge") }}</span>
        </span>
        <Button variant="outline" @click="closeSettings">
          {{ t("common.close") }}
        </Button>
        <Button :disabled="!dataMaskingHasUnsavedChanges() || dataMaskingControlsDisabled" data-data-masking-apply @click="applyDataMaskingSettings">
          {{ t("settings.apply") }}
        </Button>
        <Button :disabled="dataMaskingControlsDisabled" data-data-masking-apply-and-close @click="applyDataMaskingAndClose">
          {{ t("settings.applyAndClose") }}
        </Button>
      </DialogFooter>

      <DialogFooter v-else-if="activeSettingsTab === 'security' && isWeb" class="shrink-0 mx-0 mb-0 flex-row flex-wrap items-center justify-end gap-2 rounded-none border-t border-border/60 bg-transparent px-0 pb-0 pt-3 sm:flex-row sm:gap-2 [&>button]:w-auto [&>button]:shrink-0">
        <Button variant="outline" @click="closeSettings">
          {{ t("common.close") }}
        </Button>
        <Button :disabled="changingPassword || !oldPassword || !newPassword || !confirmNewPassword" @click="changePassword">
          {{ t("auth.changePassword") }}
        </Button>
      </DialogFooter>

      <DialogFooter v-else-if="activeSettingsTab === 'about'" class="shrink-0 mx-0 mb-0 flex-row flex-wrap items-center justify-end gap-2 rounded-none border-t border-border/60 bg-transparent px-0 pb-0 pt-3 sm:flex-row sm:gap-2 [&>button]:w-auto [&>button]:shrink-0">
        <Button variant="outline" @click="resetAllDefaults">
          {{ t("settings.resetAllDefaults") }}
        </Button>
        <div class="flex-1" />
        <Button variant="outline" @click="closeSettings">
          {{ t("common.close") }}
        </Button>
        <Button :disabled="!hasChanges() || hasApplyBlocker" @click="applySettings">
          {{ t("settings.apply") }}
        </Button>
        <Button :disabled="hasApplyBlocker" @click="applySettingsAndClose">
          {{ t("settings.applyAndClose") }}
        </Button>
      </DialogFooter>
    </component>

    <DangerConfirmDialog
      :open="mcpPolicyConfirmationDialog.open"
      :message="mcpPolicyConfirmationDialog.message"
      :confirm-label="mcpPolicyConfirmationDialog.confirmLabel"
      :close-on-confirm="false"
      initial-focus="cancel"
      @update:open="onMcpPolicyConfirmationOpenChange"
      @confirm="confirmMcpPolicyChange"
    />

    <!-- Unsaved settings confirmation: guards every close path (Escape, outside click, the X button, and the footer "Close" button) so an unapplied draft is never silently discarded. -->
    <Dialog :open="showUnsavedSettingsCloseConfirm" @update:open="(value: boolean) => !value && cancelUnsavedSettingsClose()">
      <DialogContent class="sm:max-w-[420px]" @interact-outside.prevent>
        <DialogHeader>
          <DialogTitle>{{ t("settings.unsavedChangesCloseTitle") }}</DialogTitle>
        </DialogHeader>
        <p class="text-sm text-muted-foreground">{{ t("settings.unsavedChangesCloseMessage") }}</p>
        <DialogFooter class="gap-2">
          <Button variant="outline" size="sm" @click="cancelUnsavedSettingsClose">
            {{ t("settings.unsavedChangesCloseCancel") }}
          </Button>
          <Button variant="destructive" size="sm" @click="discardUnsavedSettingsAndClose">
            {{ t("settings.unsavedChangesCloseDiscard") }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- Theme Customizer Dialog -->
    <ThemeCustomizerDialog v-model:open="showThemeCustomizer" :themes="editCustomThemes" :active-theme-id="editActiveCustomThemeId" @save="handleThemeSave" />
    <DataGridTypeColorSchemeDialog v-model:open="showDataGridTypeColorScheme" :schemes="editDataGridTypeColorSchemes" :active-scheme-id="editActiveDataGridTypeColorSchemeId" :theme-scheme-ids="editDataGridThemeTypeColorSchemeIds" @change="handleDataGridTypeColorSchemeChange" />

    <!-- Snippet Add/Edit Dialog -->
    <Dialog :open="snippetDialogOpen" @update:open="snippetDialogOpen = $event">
      <DialogContent class="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>
            {{ snippetEditingId ? t("settings.snippetsEditTitle") : t("settings.snippetsAddTitle") }}
          </DialogTitle>
        </DialogHeader>
        <div class="flex flex-col gap-4 py-2">
          <div class="flex flex-col gap-1.5">
            <Label for="snippet-label">{{ t("settings.snippetsLabel") }}</Label>
            <Input id="snippet-label" v-model="snippetForm.label" :placeholder="t('settings.snippetsLabelPlaceholder')" />
          </div>
          <div class="flex flex-col gap-1.5">
            <Label for="snippet-prefix">{{ t("settings.snippetsPrefix") }}</Label>
            <Input id="snippet-prefix" v-model="snippetForm.prefix" :placeholder="t('settings.snippetsPrefixPlaceholder')" />
            <p v-if="snippetFormPrefixError" class="text-xs text-destructive">
              {{ snippetFormPrefixError }}
            </p>
          </div>
          <div class="flex flex-col gap-1.5">
            <Label for="snippet-body">{{ t("settings.snippetsBody") }}</Label>
            <textarea
              id="snippet-body"
              v-model="snippetForm.body"
              :placeholder="t('settings.snippetsBodyPlaceholder')"
              rows="6"
              class="flex min-h-[120px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm font-mono shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="snippetDialogOpen = false">{{ t("settings.cancel") }}</Button>
          <Button @click="saveSnippet">{{ t("settings.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- SQL Shortcut Add/Edit Dialog -->
    <Dialog :open="sqlShortcutDialogOpen" @update:open="sqlShortcutDialogOpen = $event">
      <DialogContent class="sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle>
            {{ sqlShortcutEditingId ? t("settings.sqlShortcutsEditTitle") : t("settings.sqlShortcutsAddTitle") }}
          </DialogTitle>
        </DialogHeader>
        <div class="flex flex-col gap-4 py-2">
          <div class="flex flex-col gap-1.5">
            <Label for="sql-shortcut-label">{{ t("settings.sqlShortcutsLabel") }}</Label>
            <Input v-if="!sqlShortcutFormIsBuiltin" id="sql-shortcut-label" v-model="sqlShortcutForm.label" :placeholder="t('settings.sqlShortcutsLabelPlaceholder')" />
            <Input v-else id="sql-shortcut-label" :model-value="sqlShortcutFormBuiltinLabel" readonly class="bg-muted" />
            <p v-if="sqlShortcutFormLabelError" class="text-xs text-destructive">
              {{ sqlShortcutFormLabelError }}
            </p>
          </div>
          <div class="flex flex-col gap-1.5">
            <Label for="sql-shortcut-binding">{{ t("settings.shortcutPressShortcut") }}</Label>
            <div class="flex items-center gap-2">
              <input
                id="sql-shortcut-binding"
                data-sql-shortcut-input="dialog"
                :value="editingSqlShortcutInputId === 'dialog' ? '' : formatShortcutPill(sqlShortcutForm.shortcut)"
                :style="{ width: editingSqlShortcutInputId === 'dialog' ? shortcutPressShortcutInputWidth : `${Math.max(4, formatShortcutPill(sqlShortcutForm.shortcut).length + 3)}ch` }"
                readonly
                :placeholder="t('settings.shortcutPressShortcut')"
                class="h-8 w-auto min-w-12 max-w-64 shrink-0 cursor-default rounded-[6px] border border-input bg-muted px-2.5 text-center font-mono text-[13px] font-semibold text-foreground/75 shadow-inner outline-none selection:bg-transparent placeholder:text-muted-foreground"
                :class="editingSqlShortcutInputId === 'dialog' ? 'max-w-64 cursor-text border-border/80 bg-background text-left text-foreground shadow-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35' : ''"
                @keydown="(event: KeyboardEvent) => onSqlShortcutBindingKeydown('dialog', event)"
              />
              <Button v-if="editingSqlShortcutInputId !== 'dialog'" type="button" variant="ghost" size="icon" class="h-8 w-8 shrink-0" :aria-label="t('settings.shortcutPressShortcut')" @click="focusSqlShortcutInput('dialog')">
                <Pencil class="h-4 w-4" />
              </Button>
              <Button v-else type="button" variant="ghost" size="sm" class="h-8 shrink-0 px-2 text-sm font-medium text-muted-foreground hover:text-foreground" @click="cancelSqlShortcutInputEdit">
                {{ t("settings.cancel") }}
              </Button>
              <Button v-if="sqlShortcutForm.shortcut" type="button" variant="ghost" size="icon" class="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive" :aria-label="t('settings.shortcutClear')" @click="clearSqlShortcutBinding">
                <X class="h-4 w-4" />
              </Button>
            </div>
          </div>

          <!-- Built-in select-limit: row count + dialect preview -->
          <template v-if="sqlShortcutFormIsBuiltin && sqlShortcutForm.kind === 'select-limit'">
            <div class="flex flex-col gap-1.5">
              <Label for="sql-shortcut-limit">{{ t("settings.sqlShortcutsLimit") }}</Label>
              <Input id="sql-shortcut-limit" type="number" min="1" max="2147483647" v-model.number="sqlShortcutForm.limit" class="w-32" />
            </div>
            <div class="flex flex-col gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <Label>{{ t("settings.sqlShortcutsPreview") }}</Label>
                <Select v-model="sqlShortcutPreviewDatabaseType">
                  <SelectTrigger class="h-8 w-[160px]">
                    <SelectValue :placeholder="t('settings.sqlShortcutsPreviewDatabase')" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="dbType in dbTypeOptions" :key="dbType" :value="dbType">
                      {{ dbTypeLabel(dbType) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <pre class="overflow-x-auto whitespace-pre-wrap rounded-md border bg-muted/30 px-3 py-2 font-mono text-xs leading-relaxed">{{ sqlShortcutFormPreviewSql }}</pre>
              <p class="text-xs text-muted-foreground">{{ t("settings.sqlShortcutsSelectLimitHint") }}</p>
            </div>
          </template>

          <!-- Built-in count: read-only SQL, rendered through the same preview
               so its keywords follow the formatter case like the inserted body -->
          <div v-else-if="sqlShortcutFormIsBuiltin" class="flex flex-col gap-1.5">
            <Label>{{ t("settings.sqlShortcutsSql") }}</Label>
            <pre class="overflow-x-auto whitespace-pre-wrap rounded-md border bg-muted/30 px-3 py-2 font-mono text-xs leading-relaxed">{{ sqlShortcutFormPreviewSql }}</pre>
            <p class="text-xs text-muted-foreground">
              {{ t("settings.sqlShortcutsVariableHint", { token: SQL_SHORTCUT_TABLE_TOKEN }) }}
            </p>
          </div>

          <!-- Custom add/edit: databases + SQL (optional per-DB body) -->
          <template v-else>
            <div class="flex flex-col gap-1.5">
              <Label>{{ t("settings.sqlShortcutsDatabaseTypes") }}</Label>
              <div class="flex flex-wrap items-center gap-2">
                <Popover :open="sqlShortcutDatabaseTypesOpen" @update:open="(open) => (sqlShortcutDatabaseTypesOpen = open)">
                  <PopoverTrigger as-child>
                    <Button type="button" variant="outline" size="sm" class="h-8">
                      {{ sqlShortcutForm.databaseTypes.length === 0 ? t("settings.sqlShortcutsDatabaseTypesAll") : t("settings.sqlShortcutsDatabaseTypesSelected", { count: sqlShortcutForm.databaseTypes.length }) }}
                      <ChevronDown class="ml-1 h-3.5 w-3.5 opacity-60" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" class="w-64 p-2">
                    <button type="button" class="mb-1 flex w-full items-center gap-2 rounded-sm px-1 py-1 text-xs hover:bg-muted" @click="clearSqlShortcutDatabaseTypes">
                      <div class="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border" :class="sqlShortcutForm.databaseTypes.length === 0 ? 'border-primary bg-primary text-primary-foreground' : ''">
                        <Check v-if="sqlShortcutForm.databaseTypes.length === 0" class="h-3 w-3" />
                      </div>
                      {{ t("settings.sqlShortcutsDatabaseTypesAll") }}
                    </button>
                    <div class="max-h-48 overflow-auto border-t border-border/60 pt-1">
                      <button v-for="dbType in dbTypeOptions" :key="dbType" type="button" class="flex w-full items-center gap-2 rounded-sm px-1 py-1 text-xs hover:bg-muted" @click="toggleSqlShortcutDatabaseType(dbType)">
                        <div class="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border" :class="sqlShortcutForm.databaseTypes.includes(dbType) ? 'border-primary bg-primary text-primary-foreground' : ''">
                          <Check v-if="sqlShortcutForm.databaseTypes.includes(dbType)" class="h-3 w-3" />
                        </div>
                        {{ dbTypeLabel(dbType) }}
                      </button>
                    </div>
                  </PopoverContent>
                </Popover>
              </div>
              <p class="text-xs text-muted-foreground">{{ t("settings.sqlShortcutsDatabaseTypesHint") }}</p>
            </div>
            <div class="flex flex-col gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <Label for="sql-shortcut-sql">{{ t("settings.sqlShortcutsSql") }}</Label>
                <div v-if="sqlShortcutForm.databaseTypes.length > 0" class="flex items-center gap-2">
                  <Select :model-value="sqlShortcutForm.editingDatabaseType || sqlShortcutForm.databaseTypes[0]" @update:model-value="(value) => onSqlShortcutEditingDatabaseTypeChange((value as DatabaseType) || '')">
                    <SelectTrigger class="h-8 w-[160px]">
                      <SelectValue :placeholder="t('settings.sqlShortcutsSqlDatabase')" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem v-for="dbType in sqlShortcutForm.databaseTypes" :key="dbType" :value="dbType">
                        {{ dbTypeLabel(dbType) }}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <Button type="button" variant="outline" size="sm" class="h-8 shrink-0" @click="applySqlShortcutSqlToAllSelected">
                    {{ t("settings.sqlShortcutsApplySqlToAllSelected") }}
                  </Button>
                </div>
              </div>
              <textarea
                id="sql-shortcut-sql"
                v-model="sqlShortcutForm.body"
                :placeholder="t('settings.sqlShortcutsSqlPlaceholder')"
                rows="6"
                class="flex min-h-[120px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm font-mono shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <p class="text-xs text-muted-foreground">
                {{ t("settings.sqlShortcutsVariableHint", { token: SQL_SHORTCUT_TABLE_TOKEN }) }}
              </p>
            </div>
          </template>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="sqlShortcutDialogOpen = false">{{ t("settings.cancel") }}</Button>
          <Button @click="saveSqlShortcut">{{ t("settings.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- AI Config Delete Confirmation -->
    <DangerConfirmDialog v-model:open="aiDeleteConfirmOpen" :title="t('ai.deleteConfigTitle')" :message="t('ai.deleteConfigConfirm')" :confirm-label="t('common.delete')" @confirm="aiConfirmDeleteConfig" />
    <Dialog :open="aiImportDialogOpen" @update:open="(open) => !open && closeAiImportDialog()">
      <DialogContent class="flex max-h-[min(82vh,760px)] flex-col sm:max-w-[680px]">
        <DialogHeader class="shrink-0">
          <DialogTitle>{{ t("ai.aiImportSelectTitle", { source: aiImportMeta?.sourceName ?? "" }) }}</DialogTitle>
          <p class="text-sm text-muted-foreground">{{ t("ai.aiImportSelectDescription") }}</p>
          <p class="text-xs text-muted-foreground">{{ t("ai.aiImportSourceContentsNote") }}</p>
          <p v-if="aiImportMeta?.sourceName === 'Magpie'" class="text-xs text-muted-foreground">{{ t("ai.aiImportMagpieDefaultModelNote") }}</p>
        </DialogHeader>
        <div class="flex shrink-0 items-center justify-between gap-3 border-b pb-3">
          <div class="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" :disabled="aiImportRefreshing || aiImportSaving" @click="refreshAiImportSources">
              <RefreshCw class="mr-1.5 h-3.5 w-3.5" :class="{ 'animate-spin': aiImportRefreshing }" />
              {{ t("ai.aiImportRefresh") }}
            </Button>
            <Button type="button" variant="outline" size="sm" :disabled="aiImportSelectableCount === 0 || aiImportRefreshing || aiImportSaving" @click="aiToggleImportSelectionAll">
              {{ t(aiImportAllSelected ? "ai.aiImportDeselectAll" : "ai.aiImportSelectAll") }}
            </Button>
          </div>
          <span class="text-xs text-muted-foreground">{{ t("ai.aiImportSelectedCount", { count: aiImportSelectedCount }) }}</span>
        </div>
        <div v-if="aiImportDrafts.length === 0 && aiImportSkipped.length === 0" class="min-h-0 overflow-y-auto py-8 text-center text-sm text-muted-foreground">
          {{ t("ai.aiImportNoEntries") }}
        </div>
        <div v-else class="min-h-0 space-y-2 overflow-y-auto pr-1">
          <div
            v-for="draft in aiImportDrafts"
            :key="draft.config.id"
            class="flex gap-3 rounded-md border p-3"
            :class="{
              'border-emerald-500/40 bg-emerald-500/5': draft.disabledReason === 'alreadyImported',
              'opacity-60': !draft.selectable && draft.disabledReason !== 'alreadyImported',
            }"
          >
            <CheckCircle2 v-if="draft.disabledReason === 'alreadyImported'" class="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" role="img" :aria-label="t('ai.aiImportAlreadyImported')" />
            <input v-else v-model="draft.selected" type="checkbox" class="mt-1 h-4 w-4 shrink-0 accent-primary" :disabled="!draft.selectable || aiImportRefreshing || aiImportSaving" :aria-label="t('ai.aiImportSelectConfig', { name: draft.config.name })" />
            <div class="min-w-0 flex-1 space-y-2">
              <div class="flex flex-wrap items-center gap-2">
                <span class="break-all text-sm font-medium">{{ draft.config.name }}</span>
                <Badge variant="outline" class="h-5 px-1.5 text-[10px]">{{ draft.config.provider }}</Badge>
                <Badge variant="outline" class="h-5 px-1.5 text-[10px]">{{ draft.config.apiStyle }}</Badge>
                <Badge v-if="draft.disabledReason === 'alreadyImported'" variant="outline" class="h-5 border-emerald-600/30 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-400">
                  {{ t("ai.aiImportAlreadyImported") }}
                </Badge>
              </div>
              <p v-if="draft.disabledReason" class="text-xs text-muted-foreground">{{ t("ai.aiImportReasonAlreadyImported") }}</p>
              <div v-if="aiImportSelectableModels(draft).length" class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
                <Label class="text-xs">{{ t("ai.defaultModel") }}</Label>
                <Select :disabled="!draft.selectable || aiImportRefreshing || aiImportSaving" :model-value="aiImportModelSelectionValue(draft)" @update:model-value="(value) => aiSetImportDefaultModel(draft, String(value))">
                  <SelectTrigger class="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem :value="AI_IMPORT_NO_DEFAULT_MODEL">{{ t("ai.aiImportNoDefaultModel") }}</SelectItem>
                    <SelectItem v-for="model in aiImportSelectableModels(draft)" :key="model.value" :value="model.value">
                      {{ model.label }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <p v-else class="text-xs text-muted-foreground">{{ t("ai.aiImportNoModelsAvailable") }}</p>
            </div>
          </div>
          <div v-for="(skipped, index) in aiImportSkipped" :key="`${skipped.appType}:${skipped.name}:${index}`" class="flex gap-3 rounded-md border p-3 opacity-60">
            <input type="checkbox" class="mt-1 h-4 w-4 shrink-0 accent-primary" disabled :aria-label="t('ai.aiImportUnsupported')" />
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="break-all text-sm font-medium">{{ skipped.name }}</span>
                <Badge variant="outline" class="h-5 px-1.5 text-[10px]">{{ skipped.appType }}</Badge>
                <Badge variant="outline" class="h-5 px-1.5 text-[10px]">{{ t("ai.aiImportUnsupported") }}</Badge>
              </div>
              <p class="text-xs text-muted-foreground">{{ aiImportSkippedReason(skipped.reason) }}</p>
            </div>
          </div>
        </div>
        <DialogFooter class="shrink-0">
          <Button type="button" variant="outline" :disabled="aiImportSaving || aiImportRefreshing" @click="closeAiImportDialog">{{ t("common.cancel") }}</Button>
          <Button type="button" :disabled="aiImportSaving || aiImportRefreshing || aiImportSelectedCount === 0" @click="confirmAiImportSelection">
            <Loader2 v-if="aiImportSaving" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
            {{ t("ai.aiImportConfirm", { count: aiImportSelectedCount }) }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <DangerConfirmDialog
      v-model:open="templateDeleteConfirmOpen"
      :title="t('ai.promptTemplateDeleteTitle')"
      :message="
        t('ai.promptTemplateDeleteConfirm', {
          name: templateDeleteConfirm?.name ?? '',
        })
      "
      :confirm-label="t('common.delete')"
      @confirm="templateDeleteConfirm && confirmDeleteTemplate(templateDeleteConfirm)"
    />

    <!-- Hidden mirror of the shortcut-capture placeholder: measured to size
         the capture inputs (#9144). Carries the same box + typography classes
         as those inputs (font-mono text-[13px] font-semibold px-2.5 border) so
         its border-box width is exactly what they need, including font-fallback
         advances and letter-spacing that char-count arithmetic cannot predict. -->
    <span ref="shortcutPlaceholderMirrorRef" aria-hidden="true" class="invisible pointer-events-none absolute top-0 left-0 h-0 max-w-64 overflow-hidden whitespace-pre rounded-[6px] border px-2.5 font-mono text-[13px] font-semibold">{{ shortcutPressShortcutLabel }}</span>
  </component>
</template>

<style>
/* The settings search is a search field, so WebKit draws its own cancel
   button and decoration glyph; the dialog already renders its own search icon
   and clear button, so hide the native ones to avoid doubling them. */
[data-settings-global-search]::-webkit-search-cancel-button,
[data-settings-global-search]::-webkit-search-decoration {
  display: none;
}

@media (min-width: 1024px) {
  .settings-layout {
    flex-direction: row !important;
  }

  .settings-category-nav {
    width: 10rem !important;
    flex-direction: column !important;
    overflow-x: hidden !important;
    overflow-y: auto !important;
    border-bottom-width: 0 !important;
    border-right: 1px solid var(--border) !important;
    padding-bottom: 0 !important;
    padding-right: 0.75rem !important;
  }

  .settings-category-button {
    width: 100% !important;
    text-align: left !important;
  }
}

.settings-appearance-top-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  column-gap: 0.75rem;
  row-gap: 1rem;
}

.settings-appearance-section {
  container-type: inline-size;
}

.settings-appearance-field > * + * {
  margin-top: 0.5rem;
}

.settings-appearance-group > * + * {
  margin-top: 0.625rem;
}

.settings-appearance-button-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.settings-appearance-choice-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.625rem;
}

.settings-appearance-theme-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}

@container (max-width: 34rem) {
  .settings-appearance-theme-grid {
    grid-template-columns: 1fr;
  }
}

@container (max-width: 36rem) {
  .settings-icon-theme-grid {
    grid-template-columns: 1fr;
  }
}

.settings-option-stack > * + * {
  margin-top: 0.625rem;
}

.settings-item:not(.settings-item-disabled):not(.opacity-50) {
  transition:
    background-color 150ms ease-out,
    border-color 150ms ease-out;
}

.settings-item:not(.settings-item-disabled):not(.opacity-50):hover {
  border-color: var(--muted-foreground);
  background-color: var(--muted);
}

@supports (background: color-mix(in oklab, black, white)) {
  .settings-item:not(.settings-item-disabled):not(.opacity-50):hover {
    border-color: color-mix(in oklab, var(--border) 80%, var(--muted-foreground));
    background-color: color-mix(in oklab, var(--muted) 40%, var(--background));
  }
}

.settings-editor-live-preview {
  border-bottom: 1px solid color-mix(in oklab, var(--border) 70%, transparent);
  background: var(--background);
}

.settings-editor-live-preview-surface {
  max-height: min(16rem, 34vh);
  overflow: auto;
}

.settings-mcp-config-tabs {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in oklab, var(--muted-foreground) 22%, transparent) transparent;
}

.settings-mcp-config-tabs:hover {
  scrollbar-color: color-mix(in oklab, var(--muted-foreground) 38%, transparent) transparent;
}

.settings-mcp-config-tabs::-webkit-scrollbar {
  height: 3px;
}

.settings-mcp-config-tabs::-webkit-scrollbar-track {
  background: transparent;
}

.settings-mcp-config-tabs::-webkit-scrollbar-thumb {
  border-radius: 9999px;
  background: color-mix(in oklab, var(--muted-foreground) 22%, transparent);
}

.settings-mcp-config-tabs:hover::-webkit-scrollbar-thumb {
  background: color-mix(in oklab, var(--muted-foreground) 38%, transparent);
}

/*
 * 快捷键页签的分组与冲突呈现。
 *
 * 跨作用域同键只给一条细琥珀边作为定位线索（不做光晕）：不同作用域共用组合是
 * 有意的设计（find / focusSearch 默认都是 Mod+F），把它渲染成错误会让用户去改
 * 本来无需处理的键；光晕留给悬停，避免十几行同时发光。
 *
 * 写在这里而不是用 Tailwind 的 border-warning/45，是因为基类里的
 * border-transparent 与它同为单类选择器，谁生效取决于样式表顺序而不是 class
 * 书写顺序；aria-invalid 那条能工作是因为变体在生成顺序上排在基类之后。
 * `:not([aria-invalid="true"])` 保证阻断性冲突（红）优先于提示（琥珀）。
 */
/* Animate only the body: clipping the section would break its sticky header.
   Fractional grid rows follow the content height and reverse smoothly on rapid toggles. */
.settings-shortcut-drawer {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  visibility: hidden;
  transition:
    grid-template-rows 340ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 240ms ease;
}

.settings-shortcut-drawer--expanded {
  grid-template-rows: 1fr;
  opacity: 1;
  visibility: visible;
  transition-duration: 650ms, 420ms;
}

.settings-shortcut-drawer-inner {
  min-height: 0;
  overflow: hidden;
  perspective: 900px;
}

/* Let each shortcut row arrive just after the previous one. The drawer still
   controls the overall height, while these transitions provide the staged,
   drawer-like reveal without delaying long groups excessively. */
.settings-shortcut-drawer-inner > .settings-shortcut-row {
  opacity: 0;
  transform: perspective(700px) rotateX(-72deg) translateY(-6px) scaleY(0.86);
  transform-origin: top center;
  backface-visibility: hidden;
  will-change: opacity, transform;
  transition:
    opacity 240ms ease,
    transform 320ms cubic-bezier(0.22, 1, 0.36, 1);
  transition-delay: 0ms;
}

.settings-shortcut-drawer--expanded .settings-shortcut-drawer-inner > .settings-shortcut-row {
  opacity: 1;
  transform: perspective(700px) rotateX(0deg) translateY(0) scaleY(1);
  transition-duration: 420ms, 650ms;
  transition-delay: min(calc(var(--shortcut-row-index) * 85ms), 850ms);
}

.settings-shortcut-chevron {
  transition: transform 340ms cubic-bezier(0.22, 1, 0.36, 1);
}

.settings-shortcut-chevron--expanded {
  transform: rotate(180deg);
}

@media (prefers-reduced-motion: reduce) {
  .settings-shortcut-drawer,
  .settings-shortcut-chevron,
  .settings-shortcut-drawer-inner > .settings-shortcut-row {
    transition: none;
  }
}

.settings-shortcut-row[data-cross-scope="true"] .settings-shortcut-pill:not([aria-invalid="true"]) {
  border-color: color-mix(in srgb, var(--warning) 45%, transparent);
}

/* 阻断性冲突行常显“改键 / 恢复默认”两个修复入口；清除按钮与普通行一致随悬停出现，
   不在有问题的行上堆叠常驻控件。 */
.settings-shortcut-row[data-conflict="true"] .settings-shortcut-action-button--fix {
  opacity: 1;
}

html.dbx-legacy-webview .settings-shortcut-row:hover .settings-shortcut-action-button,
html.dbx-legacy-webview .settings-shortcut-row:focus-within .settings-shortcut-action-button {
  opacity: 1 !important;
}

html.dbx-legacy-webview .settings-layout [data-slot="select-trigger"][data-size="default"]:not(.h-7) {
  height: 2rem !important;
  min-height: 2rem !important;
  box-sizing: border-box !important;
}

html.dbx-legacy-webview .settings-layout [data-slot="select-trigger"].h-9 {
  height: 2rem !important;
  min-height: 2rem !important;
  box-sizing: border-box !important;
}

html.dbx-legacy-webview .settings-layout [data-slot="select-trigger"][data-size="sm"],
html.dbx-legacy-webview .settings-layout [data-slot="select-trigger"].h-7 {
  height: 1.75rem !important;
  min-height: 1.75rem !important;
  box-sizing: border-box !important;
}

html.dbx-legacy-webview .settings-layout .settings-shortcut-row {
  grid-template-columns: minmax(0, 1fr) auto !important;
  align-items: center !important;
  column-gap: 0.75rem !important;
}

html.dbx-legacy-webview .settings-layout .settings-shortcut-label {
  align-self: center !important;
}

html.dbx-legacy-webview .settings-layout .settings-shortcut-actions {
  justify-self: end !important;
  align-self: center !important;
  text-align: right !important;
}

html.dbx-legacy-webview .settings-layout .settings-shortcut-controls {
  display: flex !important;
  flex-direction: row !important;
  align-items: center !important;
  justify-content: flex-end !important;
  gap: 0.375rem !important;
}

html.dbx-legacy-webview .settings-layout .settings-export-number-input {
  height: 2rem !important;
  min-height: 2rem !important;
  padding-top: 0.25rem !important;
  padding-bottom: 0.25rem !important;
  line-height: 1.25rem !important;
  font-variant-numeric: tabular-nums;
}

html.dbx-legacy-webview .settings-layout .settings-export-number-input::-webkit-inner-spin-button,
html.dbx-legacy-webview .settings-layout .settings-export-number-input::-webkit-outer-spin-button {
  -webkit-appearance: inner-spin-button !important;
  appearance: auto !important;
  min-height: 1.5rem !important;
  opacity: 1 !important;
}

html.dbx-legacy-webview .settings-layout .settings-mcp-config-tabs {
  display: flex !important;
  flex-direction: row !important;
  align-items: center !important;
  justify-content: flex-start !important;
  gap: 0.25rem !important;
  overflow-x: auto !important;
  overflow-y: hidden !important;
  white-space: nowrap !important;
}

html.dbx-legacy-webview .settings-layout .settings-mcp-config-tab {
  display: inline-flex !important;
  flex: 0 0 auto !important;
  width: max-content !important;
  min-width: max-content !important;
  max-width: none !important;
  padding-left: 0.625rem !important;
  padding-right: 0.625rem !important;
  white-space: nowrap !important;
}

html.dbx-legacy-webview .settings-ai-back-button {
  margin-left: -0.625rem !important;
}

html.dbx-legacy-webview .settings-about-section-header {
  display: flex !important;
  flex-direction: row !important;
  align-items: flex-start !important;
  justify-content: space-between !important;
  gap: 0.75rem !important;
}

html.dbx-legacy-webview .settings-about-section-actions {
  display: flex !important;
  flex-wrap: wrap !important;
  align-items: center !important;
  justify-content: flex-end !important;
  margin-left: auto !important;
  gap: 0.5rem !important;
}

@media (max-width: 640px) {
  html.dbx-legacy-webview .settings-about-section-header {
    flex-direction: column !important;
  }

  html.dbx-legacy-webview .settings-about-section-actions {
    justify-content: flex-start !important;
    margin-left: 0 !important;
  }
}

@media (max-width: 760px) {
  .settings-appearance-top-grid,
  .settings-appearance-theme-grid,
  .settings-appearance-choice-grid {
    grid-template-columns: 1fr;
  }
}
</style>
