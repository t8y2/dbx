import { normalizeMainWindowTitle } from "@/lib/settings/mainWindowTitle";
import { normalizeDataMaskingPolicy, type DataMaskingPolicy } from "@/lib/mcp/mcpMasking";
import { sqlDiagnosticsPolicy, sqlDiagnosticsModeForSwitch } from "@/lib/settings/sqlSemanticDiagnostics";
import { normalizeUpdateDownloadSource } from "@/lib/updates/downloadSource";
import { DEFAULT_TOOLBAR_ITEM_ORDER, normalizePinnedToolbarMenuItems, normalizeToolbarItemOrder, type ToolbarItemKey, type ToolbarMenuItemKey } from "@/lib/settings/toolbarCustomization";
import { HOVER_TOOLTIP_DELAY_DEFAULT, SIDEBAR_HOVER_DELAY_DEFAULT, normalizeHoverTooltipDelayMs, normalizeSidebarHoverDelay } from "@/lib/sidebar/sidebarHoverSettings";
import { DEFAULT_OBJECT_BROWSER_COMPACT_WIDTH, normalizeObjectBrowserCompactWidth, type ObjectBrowserCompactWidth } from "@/lib/table/objectBrowserCompactWidth";
import { normalizeModelTemplates, type ModelTemplate } from "@/lib/model/modelTemplates";
import { normalizePluginGraphicsEngineIds } from "@/lib/plugins/pluginGraphicsEngine";
import { normalizePluginShortcutSettings, type PluginShortcutSettings } from "@/lib/plugins/pluginShortcuts";
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { aiConfigToItem, generateId, getConfigKey } from "@/lib/ai/aiConfigList";
import { aiConfigRequiresApiKey } from "@/lib/ai/aiApiKeyPolicy";
import { AI_CONVERSATION_FONT_FAMILY_DEFAULT, AI_CONVERSATION_FONT_SIZE_DEFAULT, normalizeAiConversationFontFamily, normalizeAiConversationFontSize } from "@/lib/ai/aiTypography";
import { DEFAULT_SQL_EDITOR_LINE_HEIGHT, normalizeSqlEditorLineHeight } from "@/lib/editor/sqlEditorLineHeight";
import { DEFAULT_DATA_GRID_FONT_FAMILY, DEFAULT_MONO_FONT_FAMILY, DEFAULT_UI_FONT_FAMILY, LEGACY_PRESET_FONT_MAP, LEGACY_PROPORTIONAL_FONT_MAP } from "@/lib/app/appFonts";
import { emitAlwaysOnTopToolbarVisibilityChanged } from "@/lib/app/windowAlwaysOnTop";
import { defaultBackgroundImageSettings, normalizeBackgroundImageSettings, type BackgroundImageSettings } from "@/lib/app/appBackgroundImage";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { setDebugLoggingEnabled } from "@/lib/backend/debugLog";
import { safeLocalStorageGet, safeLocalStorageRemove } from "@/lib/backend/safeStorage";
import { type ColumnFormatterConfig, type CustomColumnFormatterConfig, normalizeColumnFormatter, normalizeCustomColumnFormatter, normalizeGlobalDateTimePattern } from "@/lib/dataGrid/columnFormatter";
import { type BooleanCellValueStyle, normalizeBooleanCellValueStyle } from "@/lib/dataGrid/dataGridBooleanColumn";
import {
  type DataGridCopyPreference,
  type DataGridCopyExtractorId,
  type DataGridExtractorOptions,
  type DataGridSmartSingleColumnFormat,
  type DataGridSmartMultiColumnFormat,
  DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
  DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION,
  DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
  normalizeDataGridCopyPreference,
  normalizeDataGridSmartSingleColumnFormat,
  normalizeDataGridSmartMultiColumnFormat,
  normalizeDataGridExtractorOptions,
  normalizeVisibleDataGridCopyExtractors,
} from "@/lib/dataGrid/dataGridCopyExtractor";
import { DATA_GRID_TEXT_FILTER_PANEL_HEIGHT_DEFAULT, normalizeDataGridTextFilterPanelHeight } from "@/lib/dataGrid/dataGridTextFilterPanel";
import {
  DATA_GRID_TYPE_COLOR_SCHEME_AUTO_ID,
  DEFAULT_DATA_GRID_THEME_TYPE_COLOR_SCHEME_IDS,
  type DataGridThemeTypeColorSchemeIds,
  type DataGridTypeColorScheme,
  normalizeActiveDataGridTypeColorSchemeId,
  normalizeDataGridThemeTypeColorSchemeIds,
  normalizeDataGridTypeColorSchemes,
} from "@/lib/dataGrid/dataGridTypeColorScheme";
import { normalizeResultPageSize } from "@/lib/dataGrid/paginationPageSize";
import { DEFAULT_QUERY_RESULT_MAX_ROWS, normalizeQueryResultMaxRows } from "@/lib/dataGrid/queryResultRowLimit";
import { normalizeExternalSqlEditorMaxMb } from "@/lib/sql/sqlFileOpen";
import { DEFAULT_KEEPALIVE_INTERVAL_SECS, DEFAULT_QUERY_TIMEOUT_SECS, DEFAULT_WRITE_TIMEOUT_SECS, normalizeConnectTimeoutSecs, normalizeIdleDisconnectSecs, normalizeKeepaliveIntervalSecs, normalizeQueryTimeoutSecs, normalizeWriteTimeoutSecs } from "@/lib/connection/timeoutLimits";
import { needsTabNavigationHistoryShortcutMigration, normalizeShortcutSettings, isReservedShortcut, type ShortcutSettings } from "@/lib/editor/shortcutRegistry";
import type { SavedSqlOpenTargetMode } from "@/lib/savedSql/savedSqlExecutionTarget";
import { type AiSqlApplyTargetMode, normalizeAiSqlApplyTargetMode } from "@/lib/ai/aiSqlTargetTab";
import type { ConnectionListSortMode } from "@/lib/sidebar/connectionListSort";
import { type ColumnNameCopySeparator } from "@/lib/dataGrid/dataGridColumnNameCopy";
import { normalizeRedisValuePreviewLimitKiB, REDIS_VALUE_PREVIEW_LIMIT_KIB_DEFAULT } from "@/lib/redis/redisValuePreviewLimit";
import { normalizeRedisKeyTemplates } from "@/lib/redis/redisKeyTemplates";
import { REDIS_DATABASE_DISPLAY_LIMIT_DEFAULT, REDIS_DATABASE_DISPLAY_LIMIT_MIN, REDIS_DATABASE_DISPLAY_LIMIT_MAX } from "@/lib/redis/redisDatabaseAlias";
import { normalizeSidebarHiddenTablePrefixes } from "@/lib/sidebar/sidebarTableNameDisplay";
import { normalizeSidebarCopyTableNameSeparator } from "@/lib/sidebar/sidebarTableNameCopy";
import { normalizeSidebarTableDoubleClickAction, type SidebarActivation, type SidebarTableDoubleClickAction } from "@/lib/sidebar/treeNodeClick";
import { normalizeCellMenuPreferences, type CellMenuPreferences } from "@/lib/dataGrid/cellMenuPreferences";
import { normalizeTabMenuPreferences, type TabMenuPreferences } from "@/lib/tabs/tabMenuPreferences";
import { normalizeSidebarMenuPinnedActions, normalizeSidebarMenuOrder, type SidebarMenuLayout, type SidebarMenuPinnedActions, type SidebarMenuOrder } from "@/lib/sidebar/sidebarMenuPreferences";
import { DEFAULT_SQL_SNIPPETS } from "@/lib/sql/sqlSnippetTemplates";
import { DEFAULT_SQL_FORMATTER_SETTINGS, normalizeSqlFormatterSettings, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";
import { canonicalSqlShortcutSql, DEFAULT_SQL_SHORTCUTS, deriveSqlShortcutDatabaseTypes, mergeDefaultSqlShortcuts, normalizeSqlShortcutDatabaseTypes, normalizeSqlShortcutKind, normalizeSqlShortcutLimit, normalizeSqlShortcutSqlByDatabaseType } from "@/lib/sql/sqlShortcutActions";
import { normalizeSqlVariableSyntaxOverrides, type SqlVariableSyntaxOverrides } from "@/lib/sql/sqlVariableSyntax";
import { DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS, normalizeHiddenCommonColumnNames, normalizeTableColumnTemplateFields } from "@/lib/table/tableColumnTemplates";
import { type DataTabReuseMode, DEFAULT_DATA_TAB_REUSE_MODE, normalizeDataTabReuseMode } from "@/lib/tabs/dataTabReuseMode";
import { normalizeTableHoverLookupMode, type TableHoverLookupMode } from "@/lib/editor/hoverTableLookup";
import { DEFAULT_DDL_DISPLAY_MODE, normalizeDdlDisplayMode, type DdlDisplayMode } from "@/lib/sql/ddlTextPreferences";
import { normalizePreferredTableAlias } from "@/lib/sql/sqlIdentifier";
import { normalizeCompletionTriggerMode, type SqlCompletionTriggerMode } from "@/lib/sql/sqlCompletionTriggerPolicy";
import { DEFAULT_SQL_COMPLETION_MATCH_MODE, normalizeCompletionMatchMode, type SqlCompletionMatchMode } from "@/lib/sql/sqlCompletionMatchMode";
import { normalizeExcludedCompletionItems } from "@/lib/editor/excludedCompletions";
import { DEFAULT_SQL_TABLE_COMPLETION_SCHEMA_QUALIFICATION, normalizeSqlTableCompletionSchemaQualification, type SqlTableCompletionSchemaQualification } from "@/lib/sql/sqlCompletionSchemaQualification";
import { DEFAULT_CSV_QUOTE_MODE, normalizeCsvQuoteMode, type CsvQuoteMode } from "@/lib/export/csvQuoteMode";
import { DEFAULT_CSV_NULL_MODE, normalizeCsvNullMode, type CsvNullMode } from "@/lib/export/csvNullMode";
import { DEFAULT_QUERY_RESULT_EXPORT_FILE_NAME_SOURCE, normalizeQueryResultExportFileNameSource, type QueryResultExportFileNameSource } from "@/lib/export/saveTextFile";
import { configureMetadataRuntimeCache, METADATA_CACHE_DEFAULT_MEMORY_MB, normalizeMetadataCacheMemoryMb } from "@/lib/metadata/metadataRuntimeCache";
import type { AiApiStyle, AiAssistantMode, AiAuthMethod, AiChatSelectionState, AiConfig, AiConfigItem, AiConfiguredModel, AiEffortLevel, AiEffortSelection, AiModelEffortPreference, AiProvider, AiReasoningLevel, AiTestConnectionResult } from "@/types/ai";
import type { SqlShortcutAction, SqlSnippet, TableInfoTab } from "@/types/database";

export type {
  AiApiStyle,
  AiAuthMethod,
  AiChatSelectionState,
  AiConfig,
  AiConfigItem,
  AiConfiguredModel,
  AiEffortLevel,
  AiEffortSelection,
  AiProvider,
  AiReasoningLevel,
  AiTestConnectionResult,
  CsvQuoteMode,
  CsvNullMode,
  DataTabReuseMode,
  DdlDisplayMode,
  QueryResultExportFileNameSource,
  SavedSqlOpenTargetMode,
  AiSqlApplyTargetMode,
  SqlCompletionMatchMode,
  SqlCompletionTriggerMode,
  SqlTableCompletionSchemaQualification,
  TableHoverLookupMode,
};

export interface DesktopSettings {
  show_tray_icon: boolean;
  minimize_to_tray_on_start: boolean;
  linux_floating_frame_enabled?: boolean;
  icon_theme: DesktopIconTheme;
  quit_on_close: boolean;
  close_action_prompted: boolean;
  debug_logging_enabled: boolean;
  metadata_cache_max_memory_mb: number;
  duckdb_worker_process_isolation: boolean;
  duckdb_worker_max_processes: number;
  saved_sql_sync_dir?: string | null;
  driver_store_dir?: string | null;
  plugin_store_dir?: string | null;
  agent_store_dir?: string | null;
  custom_ai_skill_root_enabled?: boolean | null;
  custom_ai_skill_root?: string | null;
  /** "Allow the AI to use skills automatically" (prd 09-30 Req 5): the built-in
   *  AI then receives the skill listing even with nothing selected. Default off. */
  custom_ai_skill_auto_enabled?: boolean | null;
  sidebar_table_page_size?: number | null;
}

export interface McpGlobalPolicy {
  readOnly: boolean;
  allowDangerousSql: boolean;
  /** Legacy temporary elevation; new confirmation never reuses this flag. */
  promptHighRiskSql: boolean;
  callConfirmation?: "off" | "full" | "high_risk" | null;
  allowedConnectionIds: string[] | null;
  allowedGroupIds: string[];
  allowedToolNames: string[] | null;
  connectionPolicies: McpConnectionPolicy[];
  groupPolicies: McpGroupPolicy[];
  configured: boolean;
  /** MCP query timeout override in seconds. null/undefined = inherit the connection; 0 = no limit. */
  queryTimeoutSecs: number | null;
  pluginToolsMode: "auto" | "flat" | "lazy";
}

export interface McpGroupPolicy {
  groupId: string;
  readOnly: boolean;
  allowDangerousSql: boolean;
}

export interface McpConnectionPolicy {
  connectionId: string;
  readOnly: boolean;
  allowDangerousSql: boolean;
  executionModeConfigured: boolean;
  executionModePolicyVersion: number | null;
  databaseScope: "all" | "selected" | "none";
  allowedDatabases: string[];
  databasePolicies: McpDatabasePolicy[];
  /**
   * Per-connection opt-in for AI-agent writes to a Salesforce org. Off by default and
   * forced off by `readOnly`: SOQL reads need nothing beyond the execution mode, but
   * Salesforce DML has no transaction and no rollback, so it also requires the
   * two-step prepare/apply confirmation on every single write.
   */
  allowSalesforceDml: boolean;
}

export interface McpDatabasePolicy {
  databaseName: string;
  readOnly: boolean;
  allowDangerousSql: boolean;
}

export type DesktopIconTheme = "default" | "black";

export type InterfaceLayout = "separated" | "classic";

/** Content shown when no query tab is open. The intro mode keeps personal workspace data off the landing page. */
export type WelcomePageMode = "intro" | "workspace";

export type UpdateDownloadSource = "official" | "cnb";
export type UpdateChannel = "stable" | "beta";
export type SqlSemanticDiagnosticsMode = "auto" | "enabled" | "disabled";
export type OpenTabsRestoreMode = "all" | "pinned" | "none";
export type AppCloseUnsavedTabsMode = "prompt" | "keep-drafts";
export type DefaultTransactionMode = "auto" | "manual";

export const DEFAULT_SIDEBAR_TABLE_PAGE_SIZE = 1000;
export const DUCKDB_WORKER_MAX_PROCESSES_MIN = 1;
export const DUCKDB_WORKER_MAX_PROCESSES_MAX = 16;
export const DUCKDB_WORKER_MAX_PROCESSES_DEFAULT = 4;

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  show_tray_icon: true,
  minimize_to_tray_on_start: false,
  linux_floating_frame_enabled: true,
  icon_theme: "default",
  quit_on_close: false,
  close_action_prompted: false,
  debug_logging_enabled: false,
  metadata_cache_max_memory_mb: METADATA_CACHE_DEFAULT_MEMORY_MB,
  duckdb_worker_process_isolation: false,
  duckdb_worker_max_processes: DUCKDB_WORKER_MAX_PROCESSES_DEFAULT,
  saved_sql_sync_dir: null,
  driver_store_dir: null,
  plugin_store_dir: null,
  agent_store_dir: null,
  custom_ai_skill_root_enabled: false,
  custom_ai_skill_root: null,
  custom_ai_skill_auto_enabled: false,
  sidebar_table_page_size: DEFAULT_SIDEBAR_TABLE_PAGE_SIZE,
};

export const DEFAULT_MCP_GLOBAL_POLICY: McpGlobalPolicy = {
  readOnly: false,
  allowDangerousSql: false,
  promptHighRiskSql: false,
  allowedConnectionIds: null,
  allowedGroupIds: [],
  allowedToolNames: null,
  connectionPolicies: [],
  groupPolicies: [],
  configured: false,
  queryTimeoutSecs: null,
  pluginToolsMode: "flat",
};

export function normalizeMcpGlobalPolicy(policy: Partial<McpGlobalPolicy> | null | undefined): McpGlobalPolicy {
  const allowedConnectionIds = policy?.allowedConnectionIds === null || policy?.allowedConnectionIds === undefined ? null : [...new Set(policy.allowedConnectionIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))];
  const allowedGroupIds = allowedConnectionIds === null ? [] : [...new Set((policy?.allowedGroupIds ?? []).filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))];
  const allowedToolNames = policy?.allowedToolNames === null || policy?.allowedToolNames === undefined ? null : [...new Set(policy.allowedToolNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0).map((name) => name.trim()))];
  const connectionPolicies = Object.values(
    (policy?.connectionPolicies ?? []).reduce<Record<string, McpConnectionPolicy>>((rules, rule) => {
      if (!rule || typeof rule.connectionId !== "string" || !rule.connectionId.trim()) return rules;
      const databaseScope = rule.databaseScope === "selected" || rule.databaseScope === "none" ? rule.databaseScope : "all";
      const allowedDatabases = databaseScope === "selected" ? [...new Set((rule.allowedDatabases ?? []).filter((database): database is string => typeof database === "string" && database.trim().length > 0).map((database) => database.trim()))] : [];
      const allowedDatabaseNames = new Set(allowedDatabases);
      const databasePolicies = Object.values(
        (databaseScope === "selected" ? (rule.databasePolicies ?? []) : []).reduce<Record<string, McpDatabasePolicy>>((policies, databasePolicy) => {
          if (!databasePolicy || typeof databasePolicy.databaseName !== "string") return policies;
          const databaseName = databasePolicy.databaseName.trim();
          if (!databaseName || !allowedDatabaseNames.has(databaseName)) return policies;
          const current = policies[databaseName];
          const readOnly = current?.readOnly === true || databasePolicy.readOnly === true;
          policies[databaseName] = {
            databaseName,
            readOnly,
            allowDangerousSql: !readOnly && (current ? current.allowDangerousSql && databasePolicy.allowDangerousSql === true : databasePolicy.allowDangerousSql === true),
          };
          return policies;
        }, {}),
      );
      rules[rule.connectionId.trim()] = {
        connectionId: rule.connectionId.trim(),
        readOnly: rule.readOnly === true,
        allowDangerousSql: rule.readOnly !== true && rule.allowDangerousSql === true,
        executionModeConfigured: rule.executionModeConfigured !== false,
        executionModePolicyVersion: rule.executionModePolicyVersion === 1 ? 1 : null,
        databaseScope,
        allowedDatabases,
        databasePolicies,
        // Same fail-closed shape as allowDangerousSql: read-only wins, and a policy
        // saved before the switch existed (field absent) normalizes to off.
        allowSalesforceDml: rule.readOnly !== true && rule.allowSalesforceDml === true,
      };
      return rules;
    }, {}),
  );
  const groupPolicies = Object.values(
    (policy?.groupPolicies ?? []).reduce<Record<string, McpGroupPolicy>>((rules, rule) => {
      if (!rule || typeof rule.groupId !== "string" || !rule.groupId.trim()) return rules;
      const groupId = rule.groupId.trim();
      const current = rules[groupId];
      const readOnly = current?.readOnly === true || rule.readOnly === true;
      rules[groupId] = {
        groupId,
        readOnly,
        allowDangerousSql: !readOnly && (current ? current.allowDangerousSql && rule.allowDangerousSql === true : rule.allowDangerousSql === true),
      };
      return rules;
    }, {}),
  );
  // null / undefined / non-positive => null (inherit connection). 0 is preserved
  // as an explicit "no limit" only here; the UI maps "no limit" <=> 0 and
  // "inherit" <=> null.
  const queryTimeoutSecs = policy?.queryTimeoutSecs === null || policy?.queryTimeoutSecs === undefined ? null : typeof policy.queryTimeoutSecs === "number" && Number.isFinite(policy.queryTimeoutSecs) && policy.queryTimeoutSecs >= 0 ? Math.round(policy.queryTimeoutSecs) : null;
  return {
    readOnly: policy?.readOnly === true,
    allowDangerousSql: policy?.allowDangerousSql === true,
    promptHighRiskSql: policy?.callConfirmation === "full" || (!policy?.callConfirmation && policy?.promptHighRiskSql === true),
    ...(policy?.callConfirmation === "high_risk" ? { callConfirmation: "high_risk" as const } : {}),
    allowedConnectionIds,
    allowedGroupIds,
    allowedToolNames,
    connectionPolicies,
    groupPolicies,
    configured: policy?.configured === true,
    queryTimeoutSecs,
    // A saved policy without this field used automatic discovery before the
    // default changed. Preserve it; only new configurations start in flat mode.
    pluginToolsMode: policy?.pluginToolsMode === "auto" || policy?.pluginToolsMode === "flat" || policy?.pluginToolsMode === "lazy" ? policy.pluginToolsMode : policy?.configured ? "auto" : "flat",
  };
}

export function normalizeDesktopSettings(settings: Partial<DesktopSettings> | null | undefined): DesktopSettings {
  const iconTheme = settings?.icon_theme === "black" ? "black" : DEFAULT_DESKTOP_SETTINGS.icon_theme;
  const sidebarTablePageSize = typeof settings?.sidebar_table_page_size === "number" && settings.sidebar_table_page_size > 0 ? settings.sidebar_table_page_size : DEFAULT_DESKTOP_SETTINGS.sidebar_table_page_size;
  return {
    linux_floating_frame_enabled: settings?.linux_floating_frame_enabled ?? true,
    show_tray_icon: settings?.show_tray_icon ?? DEFAULT_DESKTOP_SETTINGS.show_tray_icon,
    minimize_to_tray_on_start: settings?.minimize_to_tray_on_start ?? false,
    icon_theme: iconTheme,
    quit_on_close: settings?.quit_on_close ?? DEFAULT_DESKTOP_SETTINGS.quit_on_close,
    close_action_prompted: settings?.close_action_prompted ?? DEFAULT_DESKTOP_SETTINGS.close_action_prompted,
    debug_logging_enabled: settings?.debug_logging_enabled ?? DEFAULT_DESKTOP_SETTINGS.debug_logging_enabled,
    metadata_cache_max_memory_mb: normalizeMetadataCacheMemoryMb(settings?.metadata_cache_max_memory_mb),
    duckdb_worker_process_isolation: settings?.duckdb_worker_process_isolation ?? DEFAULT_DESKTOP_SETTINGS.duckdb_worker_process_isolation,
    duckdb_worker_max_processes: normalizeDuckDbWorkerMaxProcesses(settings?.duckdb_worker_max_processes),
    saved_sql_sync_dir: settings?.saved_sql_sync_dir?.trim() || DEFAULT_DESKTOP_SETTINGS.saved_sql_sync_dir,
    driver_store_dir: settings?.driver_store_dir?.trim() || DEFAULT_DESKTOP_SETTINGS.driver_store_dir,
    plugin_store_dir: settings?.plugin_store_dir?.trim() || DEFAULT_DESKTOP_SETTINGS.plugin_store_dir,
    agent_store_dir: settings?.agent_store_dir?.trim() || DEFAULT_DESKTOP_SETTINGS.agent_store_dir,
    custom_ai_skill_root_enabled: settings?.custom_ai_skill_root_enabled ?? DEFAULT_DESKTOP_SETTINGS.custom_ai_skill_root_enabled,
    custom_ai_skill_root: settings?.custom_ai_skill_root?.trim() || DEFAULT_DESKTOP_SETTINGS.custom_ai_skill_root,
    custom_ai_skill_auto_enabled: settings?.custom_ai_skill_auto_enabled ?? DEFAULT_DESKTOP_SETTINGS.custom_ai_skill_auto_enabled,
    sidebar_table_page_size: sidebarTablePageSize,
  };
}

export function normalizeDuckDbWorkerMaxProcesses(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DUCKDB_WORKER_MAX_PROCESSES_DEFAULT;
  return Math.min(DUCKDB_WORKER_MAX_PROCESSES_MAX, Math.max(DUCKDB_WORKER_MAX_PROCESSES_MIN, Math.round(value)));
}

export interface AiProviderPreset extends Omit<AiConfig, "apiKey"> {
  label: string;
  iconSlug?: string;
  iconPath?: string;
  requiresApiKey: boolean;
  group?: "builtin" | "partner";
}

export interface AiBuiltinProviderPreset extends AiProviderPreset {
  id: string;
  group: "builtin";
}

export interface AiPartnerProviderPreset extends AiProviderPreset {
  id: string;
  group: "partner";
  websiteUrl: string;
  apiKeyUrl: string;
  descriptionKey: string;
  /** Locale key of the promo badge shown next to this preset; omit for no badge. */
  badgeKey?: string;
}

export const AI_PROVIDER_PRESETS: Record<AiProvider, AiProviderPreset> = {
  claude: {
    label: "Claude",
    iconSlug: "anthropic",
    provider: "claude",
    endpoint: "https://api.anthropic.com/v1/messages",
    model: "claude-sonnet-4-20250514",
    apiStyle: "completions",
    authMethod: "api-key",
    requiresApiKey: true,
  },
  openai: {
    label: "OpenAI",
    iconSlug: "openai",
    provider: "openai",
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o-mini",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
  },
  gemini: {
    label: "Gemini",
    iconSlug: "googlegemini",
    provider: "gemini",
    endpoint: "https://generativelanguage.googleapis.com",
    model: "gemini-1.5-pro",
    apiStyle: "completions",
    authMethod: "api-key",
    requiresApiKey: true,
  },
  deepseek: {
    label: "DeepSeek",
    iconSlug: "deepseek",
    provider: "deepseek",
    endpoint: "https://api.deepseek.com/v1",
    model: "deepseek-v4-flash",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
  },
  kimi: {
    label: "Kimi",
    provider: "kimi",
    endpoint: "https://api.moonshot.cn/v1",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
  },
  qwen: {
    label: "Qwen",
    iconSlug: "alibabacloud",
    provider: "qwen",
    endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
  },
  zhipu: {
    label: "Zhipu",
    iconSlug: "zhipu",
    provider: "zhipu",
    endpoint: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
  },
  minimax: {
    label: "MiniMax",
    iconSlug: "minimax",
    provider: "minimax",
    endpoint: "https://api.minimax.io/v1",
    model: "MiniMax-M3.1-Flash",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
  },
  ollama: {
    label: "Ollama",
    iconSlug: "ollama",
    provider: "ollama",
    endpoint: "http://localhost:11434/v1",
    model: "llama3.1",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "anthropic-compatible": {
    label: "Anthropic Compatible",
    iconSlug: "anthropic",
    provider: "anthropic-compatible",
    endpoint: "",
    model: "",
    apiStyle: "anthropic-messages",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "openai-compatible": {
    label: "OpenAI Compatible",
    iconSlug: "openai",
    provider: "openai-compatible",
    endpoint: "",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "claude-code-cli": {
    label: "Claude Code CLI",
    iconSlug: "claudecode",
    provider: "claude-code-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "codex-cli": {
    label: "Codex CLI",
    iconSlug: "codex",
    provider: "codex-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "opencode-cli": {
    label: "OpenCode CLI",
    iconSlug: "opencode",
    provider: "opencode-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "cursor-cli": {
    label: "Cursor CLI",
    iconSlug: "cursor",
    provider: "cursor-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "codebuddy-cli": {
    label: "CodeBuddy Code CLI",
    iconSlug: "codebuddy",
    provider: "codebuddy-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "qoder-cli": {
    label: "Qoder CLI",
    provider: "qoder-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "grok-cli": {
    label: "Grok CLI",
    iconSlug: "grok",
    provider: "grok-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  "pi-agent-cli": {
    label: "Pi Coding Agent",
    iconSlug: "pi",
    provider: "pi-agent-cli",
    endpoint: "",
    model: "default",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
  custom: {
    label: "Custom",
    provider: "custom",
    endpoint: "",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: false,
  },
};

/** UI-only entry for the optional CC-SWITCH integration. It must never become an AiConfig provider. */
export const CC_SWITCH_PROVIDER_ID = "cc-switch";
export const CC_SWITCH_PROVIDER_PRESET: AiBuiltinProviderPreset = {
  id: CC_SWITCH_PROVIDER_ID,
  label: "AI Config Importer",
  provider: "custom",
  endpoint: "",
  model: "",
  apiStyle: "completions",
  authMethod: "bearer",
  requiresApiKey: false,
  group: "builtin",
};

/** Brand names stay as preset labels; only the generic "custom" entry is localized. */
export function aiProviderLabel(provider: AiProvider, t: (key: string) => string): string {
  if (provider === "custom") return t("ai.providerCustom");
  return AI_PROVIDER_PRESETS[provider].label;
}

export const AI_PROVIDER_PARTNER_PRESETS: readonly AiPartnerProviderPreset[] = [
  {
    id: "apinebula",
    label: "APINebula",
    iconPath: "/icons/ai/apinebula.png",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://apinebula.ai/v1",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://apinebula.ai/ref/8b5a4897ead99fda",
    apiKeyUrl: "https://apinebula.ai/ref/8b5a4897ead99fda",
    descriptionKey: "ai.apinebulaDescription",
    badgeKey: "ai.apinebulaSponsored",
  },
  {
    id: "modelflare",
    label: "Modelflare",
    iconPath: "/icons/ai/modelflare.png",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://modelflare.dev/v1",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://modelflare.dev/sign-up?utm_source=github&utm_campaign=dbx",
    apiKeyUrl: "https://modelflare.dev/sign-up?utm_source=github&utm_campaign=dbx",
    descriptionKey: "ai.modelflareDescription",
    badgeKey: "ai.modelflareSponsored",
  },
  {
    id: "modelgo",
    label: "ModelGo",
    iconPath: "/icons/ai/modelgo.svg",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://api.modelgo.ai/v1",
    model: "deepseek-flash",
    models: [{ name: "deepseek-flash" }],
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://modelgo.ai/?utm_source=dbx&utm_medium=sponsorship&utm_campaign=app&utm_adgroup=provider",
    apiKeyUrl: "https://modelgo.ai/?utm_source=dbx&utm_medium=sponsorship&utm_campaign=app&utm_adgroup=provider",
    descriptionKey: "ai.modelgoDescription",
    badgeKey: "ai.modelgoSponsored",
  },
  {
    id: "hualong-ai",
    label: "HuaLongAI",
    iconPath: "/icons/ai/hualong-ai.png",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://api.hualong.online/v1",
    model: "deepseek-v4.1-flash",
    models: [{ name: "deepseek-v4.1-flash" }],
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://dbx.hualong.online/",
    apiKeyUrl: "https://dbx.hualong.online/",
    descriptionKey: "ai.hualongDescription",
    badgeKey: "ai.hualongSponsored",
  },
  {
    id: "x6ai",
    label: "x6.ai",
    iconPath: "/icons/ai/x6ai.png",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://api.x6.ai/v1",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://console.x6.ai/register?code=EKNZzDPn",
    apiKeyUrl: "https://console.x6.ai/register?code=EKNZzDPn",
    descriptionKey: "ai.x6aiDescription",
    badgeKey: "ai.x6aiSponsored",
  },
  {
    id: "astraflow",
    label: "AstraFlow",
    iconPath: "/icons/ai/astraflow.png",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://api.modelverse.cn/v1",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://www.ucloud.cn/site/active/astraflow-credit?ytag=geo_waituo_dbx",
    apiKeyUrl: "https://console.ucloud.cn/modelverse/experience/api-keys",
    descriptionKey: "ai.astraflowDescription",
    badgeKey: "ai.astraflowSponsored",
  },
  {
    id: "packyapi",
    label: "PackyCode",
    iconPath: "/icons/ai/packyapi.png",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://www.packyapi.ai/v1",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://www.packyapi.ai/register?aff=wyDA",
    apiKeyUrl: "https://www.packyapi.ai/register?aff=wyDA",
    descriptionKey: "ai.packyapiDescription",
    badgeKey: "ai.packyapiSponsored",
  },
  {
    id: "shengsuanyun",
    label: "胜算云",
    iconPath: "/icons/ai/shengsuanyun.png",
    group: "partner",
    provider: "openai-compatible",
    endpoint: "https://router.shengsuanyun.com/api/v1",
    model: "",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
    websiteUrl: "https://www.shengsuanyun.com/?from=dbx",
    apiKeyUrl: "https://www.shengsuanyun.com/?from=dbx",
    descriptionKey: "ai.shengsuanyunDescription",
    badgeKey: "ai.shengsuanyunSponsored",
  },
];

/**
 * Extra picker entries that reuse a built-in provider with a different endpoint,
 * so the backend keeps treating them as that provider. `internationalEndpoint`
 * is the endpoint used when the UI locale is not zh-CN.
 */
export interface AiVariantProviderPreset extends AiBuiltinProviderPreset {
  internationalEndpoint: string;
}

export const AI_PROVIDER_VARIANT_PRESETS: readonly AiVariantProviderPreset[] = [
  {
    id: "zhipu-coding-plan",
    label: "Zhipu Coding Plan",
    iconSlug: "zhipu",
    group: "builtin",
    provider: "zhipu",
    endpoint: "https://open.bigmodel.cn/api/coding/paas/v4",
    internationalEndpoint: "https://api.z.ai/api/coding/paas/v4",
    model: "glm-5.3",
    apiStyle: "completions",
    authMethod: "bearer",
    requiresApiKey: true,
  },
];

function normalizeAiProviderEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, "").toLowerCase();
}

export function getAiProviderPreset(provider: AiProvider, endpoint = ""): AiProviderPreset | AiPartnerProviderPreset {
  const normalizedEndpoint = normalizeAiProviderEndpoint(endpoint);
  const partnerPreset = AI_PROVIDER_PARTNER_PRESETS.find((preset) => preset.provider === provider && normalizeAiProviderEndpoint(preset.endpoint) === normalizedEndpoint);
  const variantPreset = AI_PROVIDER_VARIANT_PRESETS.find((preset) => preset.provider === provider && [preset.endpoint, preset.internationalEndpoint].some((candidate) => normalizeAiProviderEndpoint(candidate) === normalizedEndpoint));
  return partnerPreset ?? variantPreset ?? AI_PROVIDER_PRESETS[provider];
}

export function getAiProviderPresetOption(id: string): AiProviderPreset | AiBuiltinProviderPreset | AiPartnerProviderPreset {
  return id === CC_SWITCH_PROVIDER_ID ? CC_SWITCH_PROVIDER_PRESET : (AI_PROVIDER_PARTNER_PRESETS.find((preset) => preset.id === id) ?? AI_PROVIDER_VARIANT_PRESETS.find((preset) => preset.id === id) ?? AI_PROVIDER_PRESETS[id as AiProvider] ?? AI_PROVIDER_PRESETS.custom);
}

export function getAiProviderPresetDefaultEndpoint(preset: AiProviderPreset | AiBuiltinProviderPreset | AiPartnerProviderPreset | AiVariantProviderPreset, locale: string): string {
  if (preset.provider === "minimax" && locale === "zh-CN") {
    return "https://api.minimaxi.com/v1";
  }
  if ("internationalEndpoint" in preset && locale !== "zh-CN") {
    return preset.internationalEndpoint;
  }
  if (preset.provider === "zhipu" && locale !== "zh-CN") {
    return "https://api.z.ai/api/paas/v4";
  }
  return preset.endpoint;
}

export function getAiProviderPresetId(provider: AiProvider, endpoint = ""): string {
  const preset = getAiProviderPreset(provider, endpoint);
  return "id" in preset ? preset.id : provider;
}

export { aiConfigRequiresApiKey };

export function isAiPartnerProviderPreset(preset: AiProviderPreset | AiPartnerProviderPreset): preset is AiPartnerProviderPreset {
  return preset.group === "partner";
}

const defaultConfigs: Record<AiProvider, Omit<AiConfig, "apiKey">> = Object.fromEntries(
  Object.entries(AI_PROVIDER_PRESETS).map(([provider, preset]) => {
    const { label: _label, iconSlug: _iconSlug, iconPath: _iconPath, group: _group, requiresApiKey: _requiresApiKey, ...config } = preset;
    return [provider, config];
  }),
) as Record<AiProvider, Omit<AiConfig, "apiKey">>;

const AI_REASONING_LEVELS: AiReasoningLevel[] = ["default", "minimal", "low", "medium", "high", "xhigh", "max"];
export const AI_OUTPUT_TOKENS_MIN = 256;
export const AI_OUTPUT_TOKENS_MAX = 1_000_000;
const AI_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function normalizeAiReasoningLevel(value: unknown): AiReasoningLevel {
  return typeof value === "string" && AI_REASONING_LEVELS.includes(value as AiReasoningLevel) ? (value as AiReasoningLevel) : "default";
}

export function normalizeAiEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key || !AI_ENV_KEY_RE.test(key)) continue;
    result[key] = rawValue == null ? "" : String(rawValue);
  }
  return result;
}

export function normalizeAiHeaders(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim();
    if (!name) continue;
    result[name] = rawValue == null ? "" : String(rawValue);
  }
  return result;
}

export function normalizeAiConfig(config: Partial<AiConfig> | null | undefined): AiConfig {
  const provider = config?.provider && config.provider in AI_PROVIDER_PRESETS ? config.provider : inferAiProviderFromConfig(config);
  const rawMaxOutputTokens = config?.maxOutputTokens;
  const maxOutputTokens = typeof rawMaxOutputTokens === "number" && Number.isFinite(rawMaxOutputTokens) && rawMaxOutputTokens >= AI_OUTPUT_TOKENS_MIN ? Math.min(AI_OUTPUT_TOKENS_MAX, Math.round(rawMaxOutputTokens)) : undefined;
  return {
    ...defaultConfigs[provider],
    ...config,
    provider,
    apiKey: (config?.apiKey ?? "").trim(),
    apiStyle: config?.apiStyle ?? defaultConfigs[provider].apiStyle,
    customHeaders: normalizeAiHeaders(config?.customHeaders),
    authMethod: config?.authMethod ?? defaultConfigs[provider].authMethod,
    proxyEnabled: !!config?.proxyEnabled,
    proxyUrl: config?.proxyUrl ?? "",
    skipTlsVerify: !!config?.skipTlsVerify,
    enableThinking: config?.enableThinking ?? true,
    reasoningLevel: normalizeAiReasoningLevel(config?.reasoningLevel),
    maxOutputTokens,
    contextWindow: config?.contextWindow ?? undefined,
    codexCliPath: config?.codexCliPath?.trim() || undefined,
    codexCliEnv: normalizeAiEnv(config?.codexCliEnv),
    claudeCodeCliPath: config?.claudeCodeCliPath?.trim() || undefined,
    claudeCodeCliEnv: normalizeAiEnv(config?.claudeCodeCliEnv),
    piAgentCliPath: config?.piAgentCliPath?.trim() || undefined,
    piAgentCliEnv: normalizeAiEnv(config?.piAgentCliEnv),
    opencodeCliPath: config?.opencodeCliPath?.trim() || undefined,
    opencodeCliEnv: normalizeAiEnv(config?.opencodeCliEnv),
    opencodeCliVersion: config?.opencodeCliVersion?.trim() || undefined,
    cursorCliPath: config?.cursorCliPath?.trim() || undefined,
    cursorCliEnv: normalizeAiEnv(config?.cursorCliEnv),
    grokCliPath: config?.grokCliPath?.trim() || undefined,
    grokCliEnv: normalizeAiEnv(config?.grokCliEnv),
    codebuddyCliPath: config?.codebuddyCliPath?.trim() || undefined,
    codebuddyCliEnv: normalizeAiEnv(config?.codebuddyCliEnv),
    qoderCliPath: config?.qoderCliPath?.trim() || undefined,
    qoderCliEnv: normalizeAiEnv(config?.qoderCliEnv),
  };
}

function normalizeAiConfigItem(config: AiConfigItem): AiConfigItem {
  return { ...config, ...normalizeAiConfig(config) };
}

function inferAiProviderFromConfig(config: Partial<AiConfig> | null | undefined): AiProvider {
  const endpoint = config?.endpoint?.toLowerCase() ?? "";
  const model = config?.model?.toLowerCase() ?? "";
  if (endpoint.includes("deepseek") || model.includes("deepseek")) return "deepseek";
  if (endpoint.includes("moonshot") || endpoint.includes("kimi.com") || model.includes("kimi")) return "kimi";
  if (endpoint.includes("dashscope") || endpoint.includes("aliyuncs") || model.includes("qwen")) return "qwen";
  if (endpoint.includes("bigmodel.cn") || endpoint.includes("api.z.ai") || model.startsWith("glm-")) return "zhipu";
  if (endpoint.includes("generativelanguage.googleapis.com") || model.includes("gemini")) return "gemini";
  if (endpoint.includes("minimax.io") || endpoint.includes("minimaxi.com") || model.includes("minimax")) return "minimax";
  if (endpoint.includes("localhost:11434") || endpoint.includes("127.0.0.1:11434")) return "ollama";
  if (endpoint.includes("openai.com") || model.startsWith("gpt-")) return "openai";
  return "claude";
}

export type EditorTheme =
  | "app"
  | "one-dark"
  | "vscode-dark"
  | "vscode-light"
  | "nord"
  | "okaidia"
  | "material"
  | "duotone-light"
  | "duotone-dark"
  | "xcode"
  | "xcode-dark"
  | "idea-light"
  | "idea-dark"
  | "jetbrains-light"
  | "jetbrains-dark"
  | "cursor-light"
  | "cursor-dark"
  | "claude-light"
  | "claude-dark"
  | "custom";

const STRUCTURE_EDITOR_DENSITIES = ["compact", "standard", "comfortable"] as const;
export type StructureEditorDensity = (typeof STRUCTURE_EDITOR_DENSITIES)[number];
const COLUMN_WIDTH_DENSITIES = ["compact", "standard", "comfortable"] as const;
export type ColumnWidthDensity = (typeof COLUMN_WIDTH_DENSITIES)[number];
export const SIDEBAR_DENSITIES = ["default", "compact"] as const;
export type SidebarDensity = (typeof SIDEBAR_DENSITIES)[number];

export function isSidebarDensity(value: unknown): value is SidebarDensity {
  return typeof value === "string" && (SIDEBAR_DENSITIES as readonly string[]).includes(value);
}
export const SIDEBAR_CONNECTION_ICON_STYLES = ["classic", "badge"] as const;
export type SidebarConnectionIconStyle = (typeof SIDEBAR_CONNECTION_ICON_STYLES)[number];

export function isSidebarConnectionIconStyle(value: unknown): value is SidebarConnectionIconStyle {
  return value === "classic" || value === "badge";
}

const DATA_GRID_COLUMN_WIDTH_MODES = ["fill", "content"] as const;
export type DataGridColumnWidthMode = (typeof DATA_GRID_COLUMN_WIDTH_MODES)[number];
const CELL_DETAIL_PANEL_LAYOUTS = ["bottom", "right", "right-pinned"] as const;
export type CellDetailPanelLayout = (typeof CELL_DETAIL_PANEL_LAYOUTS)[number];
const TAB_LAYOUT_MODES = ["scroll", "wrap"] as const;
export type TabLayoutMode = (typeof TAB_LAYOUT_MODES)[number];
const TAB_PLACEMENTS = ["top", "bottom", "left", "right"] as const;
export type TabPlacement = (typeof TAB_PLACEMENTS)[number];
const CONNECTION_TAB_COLOR_SCOPES = ["all", "active"] as const;
export type ConnectionTabColorScope = (typeof CONNECTION_TAB_COLOR_SCOPES)[number];
const TAB_GROUP_MODES = ["none", "database-type", "database", "connection", "sidebar"] as const;
export type TabGroupMode = (typeof TAB_GROUP_MODES)[number];
export interface TabGroupCustomization {
  name?: string;
  color?: string;
}
const TAB_SORT_MODES = ["manual", "created-asc", "recent-desc", "title-asc"] as const;
export type TabSortMode = (typeof TAB_SORT_MODES)[number];
const TAB_GROUP_ROW_MODES = ["single", "two-row"] as const;
export type TabGroupRowMode = (typeof TAB_GROUP_ROW_MODES)[number];
const DATA_GRID_RENDER_MODES = ["dom", "canvas"] as const;
export type DataGridRenderMode = (typeof DATA_GRID_RENDER_MODES)[number];
const DATA_GRID_SEARCH_MODES = ["filter", "highlight"] as const;
export type DataGridSearchMode = (typeof DATA_GRID_SEARCH_MODES)[number];
const DATA_GRID_SELECTION_SUMMARY_METRICS = ["sum", "average", "median", "min", "max", "count", "distinct", "cells", "rows"] as const;
export type DataGridSelectionSummaryMetric = (typeof DATA_GRID_SELECTION_SUMMARY_METRICS)[number];
const DATA_GRID_ROW_NUMBER_MODES = ["view", "source"] as const;
export type DataGridRowNumberMode = (typeof DATA_GRID_ROW_NUMBER_MODES)[number];
/** How a double click inside a SQL string literal picks text: the whole string value, or just one word. */
export const DOUBLE_CLICK_STRING_SELECTION_MODES = ["content", "word"] as const;
export type DoubleClickStringSelectionMode = (typeof DOUBLE_CLICK_STRING_SELECTION_MODES)[number];
export type DataGridFilterEditorView = "quick" | "conditions" | "text";
export type DataGridToolbarLayout = "single" | "split";
const RESULT_RUN_DISPLAY_MODES = ["tabs", "list"] as const;
export type ResultRunDisplayMode = (typeof RESULT_RUN_DISPLAY_MODES)[number];
export const RESULT_TAB_NAMING_MODES = ["source", "ordinal", "comment"] as const;
export type ResultTabNamingMode = (typeof RESULT_TAB_NAMING_MODES)[number];
const NON_TABULAR_OUTPUTS = ["auto", "summary", "messages"] as const;
const MULTI_STATEMENT_DEFAULT_VIEWS = ["result", "summary"] as const;
export type NonTabularOutput = (typeof NON_TABULAR_OUTPUTS)[number];
export type MultiStatementDefaultView = (typeof MULTI_STATEMENT_DEFAULT_VIEWS)[number];
export const DEFAULT_EXPLAIN_VIEWS = ["canvas", "tree", "summary", "table", "raw"] as const;
export type DefaultExplainView = (typeof DEFAULT_EXPLAIN_VIEWS)[number];
export const TABLE_FONT_SIZE_MIN = 8;
// Table font size has no product upper bound. The sentinel keeps the View Options controls unchanged.
export const TABLE_FONT_SIZE_MAX = Number.POSITIVE_INFINITY;
export const TABLE_FONT_SIZE_DEFAULT = 13;
export const DATA_GRID_ROW_PADDING_MAX = 12;

export function isDataGridRowPadding(value: unknown): value is number | "auto" {
  return value === "auto" || (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= DATA_GRID_ROW_PADDING_MAX);
}

export const SIDEBAR_FONT_SIZE_MIN = 9;
export const SIDEBAR_FONT_SIZE_MAX = 24;
export const SIDEBAR_FONT_SIZE_DEFAULT = 14;
export const SIDEBAR_INDENT_MIN = 4;
export const SIDEBAR_INDENT_MAX = 32;
export const SIDEBAR_INDENT_DEFAULT = 16;
const DISCONNECT_TAB_HANDLING_MODES = ["close-tabs", "keep-tabs-clear-results", "keep-tabs-keep-results"] as const;
export type DisconnectTabHandlingMode = (typeof DISCONNECT_TAB_HANDLING_MODES)[number];

/**
 * 删除连接（连接配置已从磁盘移除，无法再重连）时，对该连接已打开页签的处理策略。
 * 与 {@link DisconnectTabHandlingMode} 分开：断开连接仍可重连，删除则不会。
 */
const DELETE_CONNECTION_TAB_HANDLING_MODES = ["close-tabs", "keep-sql-tabs", "keep-pinned-sql-tabs", "keep-all-tabs"] as const;
export type DeleteConnectionTabHandlingMode = (typeof DELETE_CONNECTION_TAB_HANDLING_MODES)[number];

const CLICK_TABLE_NAVIGATION_TARGETS = ["data", "structure", "ddl", "sidebar"] as const;
export type ClickTableNavigationTarget = (typeof CLICK_TABLE_NAVIGATION_TARGETS)[number];

/**
 * 通过连接深链（`dbx://connection/new`）打开连接时，哪些情况跳过确认直接保存。
 *
 * - `always`：新建与更新都要在弹窗里确认（默认）
 * - `create`：仅新建连接免确认；带 `id` 的更新链接仍要确认（更新会改动已保存的配置）
 * - `update`：仅带 `id` 的更新链接免确认；新建仍要确认
 * - `all`：所有连接深链都免确认
 */
const DEEP_LINK_CONNECTION_CONFIRM_MODES = ["always", "create", "update", "all"] as const;
export type DeepLinkConnectionConfirmMode = (typeof DEEP_LINK_CONNECTION_CONFIRM_MODES)[number];

/**
 * 标签页标题重名时，用哪种后缀区分。
 *
 * - `ordinal`：对象名 + 序号（`users 1`、`users 2`），历史默认行为
 * - `connection`：对象名 + 连接名（`users prod-db`）；当同一连接下存在多个同名
 *   标签，或标题本身已带连接名时，整组退回序号，避免仍然无法区分或出现重复文字
 * - `none`：不区分，不自动添加序号或连接名后缀（手动设置的自定义后缀仍保留）
 */
const DUPLICATE_TAB_TITLE_MODES = ["ordinal", "connection", "none"] as const;
export type DuplicateTabTitleMode = (typeof DUPLICATE_TAB_TITLE_MODES)[number];

/**
 * 数据库连接页签标题中连接标识的显示格式。
 *
 * - `connection`：仅显示连接名（默认，保持历史行为）
 * - `user-at-connection`：显示为 `用户名@连接名`（如 `dev@order-db`）；
 *   无用户名的连接（如 SQLite、未配置用户名的 Redis 等）自动回退为连接名。
 */
const CONNECTION_TAB_TITLE_FORMATS = ["connection", "user-at-connection"] as const;
export type ConnectionTabTitleFormat = (typeof CONNECTION_TAB_TITLE_FORMATS)[number];

export interface CustomThemeColors {
  keyword: string;
  field: string;
  function: string;
  string: string;
  number: string;
  comment: string;
  table: string;
  schema?: string;
  alias?: string;
  operator: string;
  type: string;
  builtin: string;
  background?: string;
  foreground?: string;
  activeLine?: string;
  selection?: string;
  cursor?: string;
  gutterBackground?: string;
  lineNumber?: string;
  matchingBracket?: string;
}

export const DEFAULT_CUSTOM_THEME_OPTIONAL_COLORS: Partial<Record<keyof CustomThemeColors, string>> = {
  background: "#1e1e2e",
  foreground: "#cdd6f4",
  activeLine: "#313244",
  selection: "#313244",
  cursor: "#f5e0dc",
  gutterBackground: "#181825",
  lineNumber: "#6c7086",
  matchingBracket: "#45475a",
};

export const DEFAULT_CUSTOM_THEME_COLORS: CustomThemeColors = {
  keyword: "#cba6f7",
  field: "#f9e2af",
  function: "#89dceb",
  string: "#a6e3a1",
  number: "#fab387",
  comment: "#6c7086",
  table: "#a6e3a1",
  operator: "#89b4fa",
  type: "#89b4fa",
  builtin: "#f38ba8",
};

export interface CustomThemeDdlColors {
  addedRowBg: string;
  addedRowBgAlpha: number;
  removedRowBg: string;
  removedRowBgAlpha: number;
  modifiedRowBg: string;
  modifiedRowBgAlpha: number;
  modifiedCharBg: string;
  modifiedCharBgAlpha: number;
}

export const DEFAULT_CUSTOM_THEME_DDL_COLORS: CustomThemeDdlColors = {
  addedRowBg: "#22c55e",
  addedRowBgAlpha: 10,
  removedRowBg: "#ef4444",
  removedRowBgAlpha: 10,
  modifiedRowBg: "#eab308",
  modifiedRowBgAlpha: 10,
  modifiedCharBg: "#f59e0b",
  modifiedCharBgAlpha: 50,
};

export interface CustomTheme {
  id: string;
  name: string;
  colors: CustomThemeColors;
  ddlColors: CustomThemeDdlColors;
}

export const DEFAULT_CUSTOM_THEMES: CustomTheme[] = [
  {
    id: "default",
    name: "Custom",
    colors: { ...DEFAULT_CUSTOM_THEME_COLORS },
    ddlColors: { ...DEFAULT_CUSTOM_THEME_DDL_COLORS },
  },
];

export type SidebarObjectInfoMode = "comment-inline" | "comment-aligned" | "comment-right" | "comment-below" | "size" | "comment-and-size" | "hidden";

/**
 * 删除连接时记住的「连接名 → 数据库」。带上 `dbType` 是为了只在新建同名**同类型**
 * 连接时回填——像 "test"/"local" 这类名字常被不同数据库类型复用，跨类型回填会把
 * 无意义的库名写进新连接配置。
 */
export interface RememberedConnectionDatabase {
  database: string;
  dbType: string;
}

export type SnippetTriggerKey = "tab" | "space" | "both";

export type WebLogoPosition = "left" | "right" | "hidden";
export type WindowControlsStyle = "native" | "traffic-lights";

export interface EditorSettings {
  snippetTriggerKey: SnippetTriggerKey;
  fontFamily: string;
  fontSize: number;
  sqlLineHeight: number;
  uiFontFamily: string;
  aiFontFamily: string;
  aiFontSize: number;
  uiScale: number;
  /** macOS-style font smoothing (antialiased + grayscale); off keeps the platform default. */
  fontSmoothing: boolean;
  theme: EditorTheme;
  backgroundImage: BackgroundImageSettings;
  customThemeColors: CustomThemeColors;
  customThemes: CustomTheme[];
  activeCustomThemeId: string;
  executeMode: "all" | "current";
  executeModeDefaultVersion: number;
  executeAllOnBlankLine: boolean;
  /** Whether DBX blocks Redis commands classified as high risk. */
  blockDangerousRedisCommands: boolean;
  globalConnectTimeoutSecs: number;
  connectTimeoutInheritConnectionIds: string[];
  globalQueryTimeoutSecs: number;
  queryTimeoutInheritConnectionIds: string[];
  globalWriteTimeoutSecs: number;
  writeTimeoutInheritConnectionIds: string[];
  globalIdleDisconnectSecs: number;
  idleDisconnectInheritConnectionIds: string[];
  globalKeepaliveIntervalSecs: number;
  keepaliveIntervalInheritConnectionIds: string[];
  timeoutInheritanceMigrationVersion: number;
  showExecutionTargetPicker: boolean;
  showStatementRunButtons: boolean;
  locateCursorOnGutterExecute: boolean;
  notifySlowQueryCompletion: boolean;
  showLineNumbers: boolean;
  showStatementEndFoldMarkers: boolean;
  showCurrentStatementFrame: boolean;
  showInsertValueHints: boolean;
  /** Whether the query toolbar connection picker shows the full group path. */
  showConnectionGroupPath: boolean;
  autoAliasTables: boolean;
  preferredTableAlias: string;
  qualifyColumnCompletions: boolean;
  batchColumnSelectionIncludeComments: boolean;
  batchColumnSelectionEnabled: boolean;
  tableCompletionSchemaQualification: SqlTableCompletionSchemaQualification;
  insertSpaceAfterCompletion: boolean;
  /** Insert built-in snippet bodies on one line instead of their authored multi-line template. */
  snippetCompletionSingleLine: boolean;
  sqlServerSpaceConfirmsCompletion: boolean;
  functionCompletionIncludeParams: boolean;
  sequenceCompletionEnabled: boolean;
  sortCompletionColumnsAlphabetically: boolean;
  selectFirstCompletionOnOpen: boolean;
  /** Delay before the completion popup opens after typing, in milliseconds (#15340). */
  completionAutoActivationDelayMs: number;
  completionAutoActivationDelayDefaultVersion: number;
  wordWrap: boolean;
  showWhitespace: boolean;
  tableDdlWordWrap: boolean;
  ddlOpenMode: "dialog" | "tab";
  ddlDisplayMode: DdlDisplayMode;
  refreshDdlOnOpen: boolean;
  includeDdlStorage: boolean;
  compactDdlSql: boolean;
  separateDdlIndexes: boolean;
  includeDdlSchema: boolean;
  vimModeEnabled: boolean;
  /** 是否允许按 F7 切换浏览器的插入光标浏览模式（关闭时拦截 F7 避免误触）。 */
  caretBrowsingEnabled: boolean;
  /** Double click inside a string literal selects the whole value ("content") or a single word ("word"). */
  doubleClickStringSelectionMode: DoubleClickStringSelectionMode;
  autoCloseBrackets: boolean;
  /** 粘贴从 Java/JS/Python 等源码里复制的字符串拼接 SQL 时，自动还原为普通 SQL。 */
  restoreSqlFromSourcePasteEnabled: boolean;
  sqlSemanticDiagnosticsMode: SqlSemanticDiagnosticsMode;
  sqlSemanticDiagnosticsEnabled: boolean;
  confirmDangerousSqlExecution: boolean;
  blockDdlExecution: boolean;
  confirmUnsavedSqlClose: boolean;
  appCloseUnsavedTabsMode: AppCloseUnsavedTabsMode;
  savedSqlOpenTargetMode: SavedSqlOpenTargetMode;
  aiSqlApplyTargetMode: AiSqlApplyTargetMode;
  welcomePageMode: WelcomePageMode;
  welcomePageModeDefaultVersion: number;
  compactTabTitle: boolean;
  hideProcedureTabSignatures: boolean;
  compactTabTitleDefaultVersion: number;
  crossWindowTabDragPreviewEnabled: boolean;
  /** 重名标签页的区分方式：序号、连接名或不区分。见 {@link DuplicateTabTitleMode}。 */
  duplicateTabTitleMode: DuplicateTabTitleMode;
  /** 数据库连接标签页中连接名称的显示格式：连接名或 `用户名@连接名`。见 {@link ConnectionTabTitleFormat}。 */
  connectionTabTitleFormat: ConnectionTabTitleFormat;
  tabLayout: TabLayoutMode;
  tabWrapMaxRows: number;
  tabPlacement: TabPlacement;
  queryResultsOnRight: boolean;
  colorizeConnectionSidebar: boolean;
  colorizeConnectionTabs: boolean;
  colorizeConnectionTabsScope: ConnectionTabColorScope;
  tabGroupMode: TabGroupMode;
  tabGroupCustomizations: Record<string, TabGroupCustomization>;
  tabGroupOrders: Partial<Record<TabGroupMode, string[]>>;
  tabSortMode: TabSortMode;
  /** 水平标签页最大显示宽度（像素，0 表示不限制）。 */
  tabMaxWidth: number;
  tabDoubleClickAction: "default" | "close" | "none";
  /** 分组标签在水平标签栏中的行数：single 为分组与标签混排一行，two-row 为分组独占一行。 */
  tabGroupRows: TabGroupRowMode;
  mainWindowTitle: string;
  tabGroupFollowsSidebar: boolean;
  allowSmallMainWindow: boolean;
  appLayout: "separated" | "classic";
  webLogoPosition: WebLogoPosition;
  windowControlsStyle: WindowControlsStyle;
  pageSize: number;
  tableOpenPageSize: number;
  tableOpenSortMode: "none" | "database" | "local";
  tableDatabaseSortDirection: "asc" | "desc";
  tableLocalSortDirection: "asc" | "desc";
  queryResultMaxRowsEnabled: boolean;
  queryResultMaxRows: number;
  externalSqlEditorMaxMb: number;
  infiniteScroll: boolean;
  /** Preserved for downgrade compatibility; current clients use queryResultMaxRows. */
  infiniteScrollMaxRows: number;
  flatteningMultiLineText: boolean;
  dataGridShowWhitespace: boolean;
  regexMaxMatchCount: number;
  autoCalculateTotalRows: boolean;
  mongoViewMode: "document" | "table";
  showColumnCommentsInHeader: boolean;
  dataGridColumnCommentsInInfoArea: boolean;
  showColumnTypesInHeader: boolean;
  showColumnHeaderTooltips: boolean;
  /** 结果集页签/结果列表的名称是否带上库名（关闭后只显示表名，完整名称仍在悬浮提示中）。 */
  showResultSourceDatabase: boolean;
  /** Show SQL in the footer of query results and table data grids. */
  showDataGridStatusSql: boolean;
  dataGridSelectionSummaryMetric: DataGridSelectionSummaryMetric;
  dataGridExportInToolbar: boolean;
  dataGridLoadAllInToolbar: boolean;
  showSaveResult: boolean;
  warnIncompleteExport: boolean;
  defaultExportMode: "immediate" | "queued";
  dataGridHideToolbarLabels: boolean;
  /**
   * Global Oracle Instant Client location (the directory that contains
   * oci.dll / libclnts). Shared by every Oracle connection whose driver mode
   * is OCI; the connection dialog backfills it and edits write it back here.
   */
  oracleOciClientPath: string;
  /**
   * Dameng client bin directory (the directory that contains dexp/dimp).
   * Shared by every Dameng connection's native .dmp export/import; the tools
   * ship with the DM client install and are not bundled with DBX.
   */
  damengClientBinDir: string;
  /**
   * Client character set for OCI connections, injected as the NLS_LANG
   * environment variable when the OCI agent starts. Empty keeps the OCI
   * default; Chinese environments usually want AL32UTF8 (matching the
   * database charset) to avoid mojibake.
   */
  oracleOciNlsLang: string;
  /**
   * Global TNS_ADMIN directory for OCI connections (tnsnames.ora / sqlnet.ora
   * / wallet), injected as the TNS_ADMIN environment variable when the OCI
   * agent starts. A connection-level override wins over this default; this is
   * what makes ADB wallets and sqlnet.ora network options work without
   * switching the connection to the TNS form.
   */
  oracleOciTnsAdmin: string;
  /** Naming strategy for query result execution and result-set tabs. */
  resultTabNamingMode: ResultTabNamingMode;
  /** Prefer SQL preamble comments in source naming mode, preserving the original naming behavior. */
  resultTabPreferComments: boolean;
  dataGridShowTransposeFieldMetadata: boolean;
  dataGridTransposeMetadataInInfoColumn: boolean;
  colorizeDataGridCellTypes: boolean;
  dataGridTypeColorSchemes: DataGridTypeColorScheme[];
  activeDataGridTypeColorSchemeId: string;
  dataGridThemeTypeColorSchemeIds: DataGridThemeTypeColorSchemeIds;
  showIndexIndicatorsInHeader: boolean;
  compactColumnHeaderActions: boolean;
  queryResultHeaderClickOpensFilter: boolean;
  hideColumnHeaderActions: boolean;
  columnWidthDensity: ColumnWidthDensity;
  dataGridColumnWidthMode: DataGridColumnWidthMode;
  dataGridQuickEntry: boolean;
  dataGridFilterEditorView: DataGridFilterEditorView;
  dataGridToolbarLayout: DataGridToolbarLayout;
  /** Opens Conditions/Text filter editors initially; users can still collapse them. */
  dataGridKeepFilterEditorExpanded: boolean;
  dataGridTextFilterPanelHeight: number;
  dataGridOrderByVisible: boolean;
  dataGridWhereRatio: number;
  localFilterPopoverWidth: number;
  dataGridRenderMode: DataGridRenderMode;
  dataGridSearchMode: DataGridSearchMode;
  dataGridRowNumberMode: DataGridRowNumberMode;
  dataGridCopyExtractor: DataGridCopyPreference;
  dataGridSmartSingleColumnFormat: DataGridSmartSingleColumnFormat;
  dataGridSmartMultiColumnFormat: DataGridSmartMultiColumnFormat;
  dataGridExtractorOptions: DataGridExtractorOptions;
  dataGridVisibleCopyExtractors: DataGridCopyExtractorId[];
  dataGridVisibleCopyExtractorsMigrationVersion: number;
  dataGridExtractorOptionsMigrationVersion: number;
  resultRunDisplayMode: ResultRunDisplayMode;
  showQueryResultDdlButton: boolean;
  defaultAutoKeepResults: boolean;
  pinResultTabOnClick: boolean;
  nonTabularOutput: NonTabularOutput;
  multiStatementDefaultView: MultiStatementDefaultView;
  defaultExplainView: DefaultExplainView;
  dataGridAutoTransposeSingleRow: boolean;
  dataGridAutoLoadTableText: boolean;
  dataGridCellDetailButtonVisible: boolean;
  dataGridCellDetailDialogDefault: boolean;
  dataGridSqlPreviewDialogDefault: boolean;
  dataGridCrosshairHighlight: boolean;
  dataGridCrosshairRowBg: string;
  dataGridCrosshairColBg: string;
  /** Structural column colors (Settings → Grid): tint primary-key / NOT NULL columns. Colors are palette ids or hex; empty = default. */
  dataGridPrimaryKeyColumnColorEnabled: boolean;
  dataGridPrimaryKeyColumnColor: string;
  dataGridNotNullColumnColorEnabled: boolean;
  dataGridNotNullColumnColor: string;
  dataGridRowPadding: number | "auto";
  dataGridConnectionColors: boolean;
  dataGridStripedRows: boolean;
  dataGridZebraRowBg: string;
  dataGridResultBackground: string;
  dataGridMultiRowTranspose: boolean;
  dataGridHideNullColumns: boolean;
  dataGridHideEmptyColumns: boolean;
  dataGridFreezeFirstColumn: boolean;
  dataGridConfirmColumnHeaderReorder: boolean;
  dataGridBooleanDisplayMode: "dropdown" | "checkbox";
  dataGridBooleanValueStyle: BooleanCellValueStyle;
  numericColumnRightAlign: boolean;
  tableFontFamily: string;
  tableFontSize: number;
  structureEditorDensity: StructureEditorDensity;
  tableInfoActiveTab: TableInfoTab;
  tableInfoDrawerPinned: boolean;
  tableInfoDrawerWidth: number;
  goToColumnPanelPinned: boolean;
  cellDetailDrawerWidth: number;
  cellDetailPanelLayout: CellDetailPanelLayout;
  cellDetailJsonFormatted: boolean;
  cellDetailMetadataCollapsed: boolean;
  shortcuts: ShortcutSettings;
  sqlFormatter: SqlFormatterSettings;
  sidebarActivation: SidebarActivation;
  sidebarColumnDoubleClickAction: "structure" | "query";
  cellMenuPreferences: CellMenuPreferences;
  tabMenuPreferences: TabMenuPreferences;
  sidebarMenuLayout: SidebarMenuLayout;
  sidebarMenuPinnedActions: SidebarMenuPinnedActions;
  sidebarMenuHiddenPrimaryActions: SidebarMenuPinnedActions;
  sidebarMenuOrder: SidebarMenuOrder;
  sidebarConnectionSortMode: ConnectionListSortMode;
  sidebarSearchMatchMode: "fuzzy" | "contains" | "exact";
  sidebarObjectDisplay: "grouped" | "simple";
  sidebarSimpleHideIndexes: boolean;
  routineSourceOpenMode: "query-tab" | "dialog";
  sidebarTableSearchEnabled: boolean;
  sidebarTableSearchLocal: boolean;
  sidebarGlobalSearchLocal: boolean;
  sidebarSearchOpenedDatabasesOnly: boolean;
  /** 是否启用搜索框历史（侧边栏/对象浏览器/编辑器查找/Redis 键搜索），默认关闭。 */
  searchHistoryEnabled: boolean;
  autoSelectActiveSidebarNode: boolean;
  sidebarPinDefaultDatabase: boolean;
  sidebarBrowseObjectsOnDatabaseActivation: boolean;
  sidebarAutoExpandOnDatabaseActivation: boolean;
  sidebarPreloadSqlServerLinkedServers: boolean;
  sidebarTableDoubleClickAction: SidebarTableDoubleClickAction;
  openQueryOnConnectionOpen: boolean;
  sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: number;
  openTabsRestoreMode: OpenTabsRestoreMode;
  autoReloadRestoredDataTabsOnOpen: boolean;
  disconnectTabHandlingMode: DisconnectTabHandlingMode;
  disconnectConnectionsOnExit: boolean;
  deleteConnectionTabHandlingMode: DeleteConnectionTabHandlingMode;
  /** 删除连接时记住「连接名 → 数据库名」，新建同名同类型连接时自动回填并重绑保留的 SQL 页签。 */
  rememberConnectionDatabaseOnDelete: boolean;
  /** 已记住的「连接名 → { 数据库名, 数据库类型 }」映射，用于新建同名连接时自动选中数据库。 */
  rememberedConnectionDatabases: Record<string, RememberedConnectionDatabase>;
  /**
   * 通过连接深链（`dbx://connection/new`，含带 `id` 的更新链接）打开连接时，
   * 哪些情况跳过确认直接保存。见 {@link DeepLinkConnectionConfirmMode}。
   */
  deepLinkConnectionConfirmMode: DeepLinkConnectionConfirmMode;
  dataTabReuseMode: DataTabReuseMode;
  openDataTabsNextToActive: boolean;
  openTablesInDetachedWindow: boolean;
  prefillNewQueryWithSelect: boolean;
  generateSqlIncludeDatabaseName: boolean;
  generateSqlQuoteIdentifiers: boolean;
  formatSqlOnSqlFileSave: boolean;
  /** Legacy alias retained for settings-file compatibility. Mirrors autoUpdateApp. */
  updateNotificationsEnabled: boolean;
  /** Legacy setting retained for compatibility. Mirrors autoUpdateApp after the centralized update controls are enabled. */
  autoDownloadUpdates: boolean;
  autoUpdateApp: boolean;
  driverUpdateNotificationsEnabled: boolean;
  autoUpdateDrivers: boolean;
  autoUpdateJdbc: boolean;
  autoUpdateMcp: boolean;
  autoUpdatePlugins: boolean;
  sidebarHiddenTablePrefixes: string[];
  sidebarCopyTableNameSeparator: ColumnNameCopySeparator;
  sidebarCopyTableNameIncludeSchema: boolean;
  sidebarObjectInfoMode: SidebarObjectInfoMode;
  sidebarShowConnectionNotes: boolean;
  sidebarShowConnectionEndpoints: boolean;
  sidebarShowGroupConnectionCounts: boolean;
  sidebarEmacsNavigation: boolean;
  sidebarShowPinnedObjects: boolean;
  sidebarHoverEnabled: boolean;
  sidebarHoverDelay: number;
  hoverTooltipDelayMs: number;
  sidebarShowTooltips: boolean;
  /** Legacy input for the one-time connection visibility migration. */
  sidebarShowUserAdmin?: boolean;
  sidebarAllowHorizontalScroll: boolean;
  sidebarIndent: number;
  sidebarFontSize: number;
  sidebarDensity: SidebarDensity;
  sidebarConnectionIconStyle: SidebarConnectionIconStyle;
  columnFormatters: Record<string, ColumnFormatterConfig>;
  customColumnFormatters: Record<string, CustomColumnFormatterConfig>;
  globalNumberGrouping: boolean;
  globalDateTimeDisplayFormat: string;
  globalDateTimeExportFormat: string;
  globalDateTimeImportFormat: string;
  snippets: SqlSnippet[];
  sqlShortcuts: SqlShortcutAction[];
  modelGenerationTemplates: ModelTemplate[];
  hideCommonColumns: boolean;
  hiddenCommonColumnNames: string[] | null;
  tableColumnTemplateFields: string[];
  exportBatchSize: number;
  preferredExportPath: string;
  autoOpenExportFolder: boolean;
  applyColumnFormattersOnExport: boolean;
  csvWithoutBom: boolean;
  csvLongIntegerAsText: boolean;
  csvQuoteMode: CsvQuoteMode;
  csvNullMode: CsvNullMode;
  queryResultExportFileNameSource: QueryResultExportFileNameSource;
  /** Global Redis key-search templates; overridden by non-empty connection templates. */
  redisKeyTemplates: string[];
  /** Sidebar database-list cap for Redis connections; the rest are revealed via "load more". */
  redisDatabaseDisplayLimit: number;
  /** Maximum Redis String/Bitmap preview size in KiB. */
  redisValuePreviewLimitKiB: number;
  exportRowLimitEnabled: boolean;
  exportRowLimit: number;
  queryExportKeysetOptimizationEnabled: boolean;
  updateDownloadSource: UpdateDownloadSource;
  updateChannel: UpdateChannel;
  ignoredUpdateVersion: string;
  pluginShortcuts: PluginShortcutSettings;
  /** Plugin ids the user granted `script-src 'unsafe-eval'` in the workbench sandbox. */
  pluginGraphicsEngineIds: string[];
  toolbarItems: ToolbarItems;
  toolbarItemOrder: ToolbarItemKey[];
  objectBrowserShowCheckbox: boolean;
  objectBrowserViewMode: "list" | "grid" | "compact";
  objectBrowserCompactWidth: ObjectBrowserCompactWidth;
  objectBrowserAutoOpenDetailPanel: boolean;
  sqlVariableSubstitutionEnabled: boolean;
  sqlVariableSyntaxOverrides: SqlVariableSyntaxOverrides;
  continueOnErrorOnBatch: boolean;
  showTableDdlHoverPreview: boolean;
  tableHoverLookupMode: TableHoverLookupMode;
  clickTableNavigationTarget: ClickTableNavigationTarget;
  completionMatchMode: SqlCompletionMatchMode;
  completionTriggerMode: SqlCompletionTriggerMode;
  /** Completion labels (case-insensitive) the user never wants suggested. */
  excludedCompletionItems: string[];
  defaultTransactionMode: DefaultTransactionMode;
  /** Auto-commit (`Tx:A`) tabs with a MySQL-family connection: keep a
   *  transaction the user opens explicitly (`BEGIN` / `START TRANSACTION`) open
   *  across executions until COMMIT / ROLLBACK instead of rolling it back when
   *  each execution ends. Off by default: the rollback is what stops a leftover
   *  transaction from pinning the tab's read snapshot (#9479). */
  keepExplicitTransactionInAutoCommit: boolean;
}

export interface ToolbarItems {
  newConnection: boolean;
  newQuery: boolean;
  openSql: boolean;
  recentClosedTabs: boolean;
  pinnedMenuItems: ToolbarMenuItemKey[];
  databaseBackups: boolean;
  mcpSettings: boolean;
  exportProgress: boolean;
  settings: boolean;
  logout: boolean;

  immediateSync: boolean;
  dataTransfer: boolean;
  driverManager: boolean;
  pluginCenter: boolean;
  sqlFile: boolean;
  schemaDiff: boolean;
  dataCompare: boolean;
  checkUpdates: boolean;
  sqlLibrary: boolean;
  sqlFileTree: boolean;
  history: boolean;
  ai: boolean;
  theme: boolean;
  github: boolean;
  /** Always-on-top window control. Off by default: the toolbar's right side is
   *  the most crowded strip in the app and keeping a window above every other
   *  application is not a day-to-day action, so the button is opt-in. */
  alwaysOnTop: boolean;
  exclusiveRightSidebarPanels: boolean;
}

export const DEFAULT_TOOLBAR_ITEMS: ToolbarItems = {
  newConnection: true,
  newQuery: true,
  openSql: true,
  recentClosedTabs: true,
  pinnedMenuItems: [],
  databaseBackups: true,
  mcpSettings: true,
  exportProgress: true,
  settings: true,
  logout: true,

  immediateSync: false,
  dataTransfer: true,
  driverManager: true,
  pluginCenter: true,
  sqlFile: true,
  schemaDiff: true,
  dataCompare: true,
  checkUpdates: true,
  sqlLibrary: true,
  sqlFileTree: true,
  history: true,
  ai: true,
  theme: true,
  github: true,
  alwaysOnTop: false,
  exclusiveRightSidebarPanels: true,
};

export const RIGHT_SIDEBAR_PANEL_IDS = ["ai", "history", "sqlLibrary", "sqlFile"] as const;
export type RightSidebarPanelId = (typeof RIGHT_SIDEBAR_PANEL_IDS)[number];
export type RightSidebarPanelState = Record<RightSidebarPanelId, boolean>;

export function transitionRightSidebarPanels(current: RightSidebarPanelState, panel: RightSidebarPanelId, open: boolean, exclusive: boolean): RightSidebarPanelState {
  const next = { ...current };
  if (open && exclusive) {
    for (const panelId of RIGHT_SIDEBAR_PANEL_IDS) next[panelId] = false;
  }
  next[panel] = open;
  return next;
}

export function enforceRightSidebarPanelExclusivity(current: RightSidebarPanelState, preferred?: RightSidebarPanelId): RightSidebarPanelState {
  const panelToKeep = preferred && current[preferred] ? preferred : RIGHT_SIDEBAR_PANEL_IDS.find((panelId) => current[panelId]);
  if (!panelToKeep) return { ...current };
  return transitionRightSidebarPanels(current, panelToKeep, true, true);
}

export const EDITOR_THEMES: {
  value: EditorTheme;
  label: string;
  dark: boolean;
}[] = [
  { value: "app", label: "Follow app theme", dark: false },
  { value: "one-dark", label: "One Dark", dark: true },
  { value: "vscode-dark", label: "VS Dark+", dark: true },
  { value: "vscode-light", label: "VS Light+", dark: false },
  { value: "nord", label: "Nord", dark: true },
  { value: "okaidia", label: "Okaidia", dark: true },
  { value: "material", label: "Material", dark: true },
  { value: "duotone-light", label: "Duotone Light", dark: false },
  { value: "duotone-dark", label: "Duotone Dark", dark: true },
  { value: "xcode", label: "Xcode", dark: false },
  { value: "xcode-dark", label: "Xcode Dark", dark: true },
  { value: "idea-light", label: "IDEA Light", dark: false },
  { value: "idea-dark", label: "IDEA Darcula", dark: true },
  { value: "jetbrains-light", label: "JetBrains Light", dark: false },
  { value: "jetbrains-dark", label: "JetBrains Dark", dark: true },
  { value: "cursor-light", label: "Cursor Light", dark: false },
  { value: "cursor-dark", label: "Cursor Dark", dark: true },
  { value: "claude-light", label: "Claude Code Light", dark: false },
  { value: "claude-dark", label: "Claude Code Dark", dark: true },
  { value: "custom", label: "Custom", dark: true },
];

const EDITOR_THEME_VALUES = new Set<EditorTheme>(EDITOR_THEMES.map((theme) => theme.value));

export const EXECUTE_MODE_CURRENT_DEFAULT_VERSION = 1;
export const SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION = 1;
// v1: the welcome page default moved from "intro" back to "workspace"; persisted
// blobs from the intro-default builds lack this marker and are migrated.
export const WELCOME_PAGE_DEFAULT_VERSION = 1;
// v1: compact tab titles became the default. A stored `compactTabTitle: false`
// cannot be told apart from the old default, so this marker separates the two:
// blobs written by the unwrapped-title builds lack it and migrate to the new
// default, while an explicit toggle afterwards stamps the marker and wins.
export const COMPACT_TAB_TITLE_DEFAULT_VERSION = 1;

// v1: the completion auto-activation delay default dropped from 500ms to 50ms.
// Every blob written while 500 was the default carries that value, so a stored
// 500 without this marker is the old default rather than a choice and migrates
// to the new default; any other stored value was set deliberately and is kept.
// Saving the setting afterwards stamps the marker, so an explicit 500 sticks.
export const COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION = 1;
const LEGACY_DEFAULT_COMPLETION_AUTO_ACTIVATION_DELAY_MS = 500;

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  fontFamily: DEFAULT_MONO_FONT_FAMILY,
  fontSize: 13,
  sqlLineHeight: DEFAULT_SQL_EDITOR_LINE_HEIGHT,
  uiFontFamily: DEFAULT_UI_FONT_FAMILY,
  aiFontFamily: AI_CONVERSATION_FONT_FAMILY_DEFAULT,
  aiFontSize: AI_CONVERSATION_FONT_SIZE_DEFAULT,
  uiScale: 1,
  fontSmoothing: false,
  theme: "app",
  backgroundImage: defaultBackgroundImageSettings(),
  customThemeColors: { ...DEFAULT_CUSTOM_THEME_COLORS },
  customThemes: [...DEFAULT_CUSTOM_THEMES],
  activeCustomThemeId: "default",
  executeMode: "current",
  executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
  executeAllOnBlankLine: false,
  blockDangerousRedisCommands: true,
  globalConnectTimeoutSecs: 10,
  connectTimeoutInheritConnectionIds: [],
  globalQueryTimeoutSecs: DEFAULT_QUERY_TIMEOUT_SECS,
  queryTimeoutInheritConnectionIds: [],
  globalWriteTimeoutSecs: DEFAULT_WRITE_TIMEOUT_SECS,
  writeTimeoutInheritConnectionIds: [],
  globalIdleDisconnectSecs: 0,
  idleDisconnectInheritConnectionIds: [],
  globalKeepaliveIntervalSecs: DEFAULT_KEEPALIVE_INTERVAL_SECS,
  keepaliveIntervalInheritConnectionIds: [],
  timeoutInheritanceMigrationVersion: 2,
  showExecutionTargetPicker: false,
  showStatementRunButtons: true,
  locateCursorOnGutterExecute: true,
  notifySlowQueryCompletion: false,
  showLineNumbers: true,
  showStatementEndFoldMarkers: true,
  showCurrentStatementFrame: true,
  showInsertValueHints: true,
  showConnectionGroupPath: false,
  autoAliasTables: true,
  preferredTableAlias: "",
  qualifyColumnCompletions: true,
  batchColumnSelectionIncludeComments: true,
  batchColumnSelectionEnabled: true,
  tableCompletionSchemaQualification: DEFAULT_SQL_TABLE_COMPLETION_SCHEMA_QUALIFICATION,
  insertSpaceAfterCompletion: true,
  snippetCompletionSingleLine: false,
  sqlServerSpaceConfirmsCompletion: false,
  functionCompletionIncludeParams: true,
  sequenceCompletionEnabled: true,
  snippetTriggerKey: "tab",
  sortCompletionColumnsAlphabetically: true,
  selectFirstCompletionOnOpen: true,
  completionAutoActivationDelayMs: 50,
  completionAutoActivationDelayDefaultVersion: COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION,
  wordWrap: false,
  showWhitespace: false,
  tableDdlWordWrap: true,
  ddlOpenMode: "dialog",
  ddlDisplayMode: DEFAULT_DDL_DISPLAY_MODE,
  refreshDdlOnOpen: false,
  includeDdlStorage: false,
  compactDdlSql: true,
  separateDdlIndexes: false,
  includeDdlSchema: true,
  vimModeEnabled: false,
  caretBrowsingEnabled: false,
  doubleClickStringSelectionMode: "content",
  autoCloseBrackets: true,
  restoreSqlFromSourcePasteEnabled: true,
  sqlSemanticDiagnosticsMode: "auto",
  sqlSemanticDiagnosticsEnabled: sqlDiagnosticsPolicy("auto").active,
  confirmDangerousSqlExecution: true,
  blockDdlExecution: false,
  confirmUnsavedSqlClose: true,
  appCloseUnsavedTabsMode: "keep-drafts",
  savedSqlOpenTargetMode: "saved",
  aiSqlApplyTargetMode: "current",
  welcomePageMode: "workspace",
  welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION,
  compactTabTitle: true,
  hideProcedureTabSignatures: false,
  compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION,
  crossWindowTabDragPreviewEnabled: true,
  duplicateTabTitleMode: "ordinal",
  connectionTabTitleFormat: "connection",
  tabLayout: "scroll",
  tabWrapMaxRows: 0,
  tabPlacement: "top",
  queryResultsOnRight: false,
  colorizeConnectionSidebar: true,
  colorizeConnectionTabs: true,
  colorizeConnectionTabsScope: "all",
  tabGroupMode: "none",
  tabGroupCustomizations: {},
  tabGroupOrders: {},
  tabSortMode: "manual",
  tabMaxWidth: 0,
  tabDoubleClickAction: "default",
  tabGroupRows: "single",
  mainWindowTitle: "",
  tabGroupFollowsSidebar: false,
  allowSmallMainWindow: false,
  appLayout: "classic",
  webLogoPosition: "left",
  windowControlsStyle: "native",
  pageSize: 100,
  tableOpenPageSize: 100,
  tableOpenSortMode: "none",
  tableDatabaseSortDirection: "asc",
  tableLocalSortDirection: "asc",
  queryResultMaxRowsEnabled: true,
  queryResultMaxRows: DEFAULT_QUERY_RESULT_MAX_ROWS,
  externalSqlEditorMaxMb: 64,
  infiniteScroll: false,
  infiniteScrollMaxRows: 5000,
  flatteningMultiLineText: false,
  dataGridShowWhitespace: false,
  regexMaxMatchCount: 1000,
  autoCalculateTotalRows: false,
  mongoViewMode: "document",
  showColumnCommentsInHeader: true,
  dataGridColumnCommentsInInfoArea: false,
  showColumnTypesInHeader: true,
  showColumnHeaderTooltips: true,
  showResultSourceDatabase: true,
  showDataGridStatusSql: true,
  dataGridSelectionSummaryMetric: "sum",
  dataGridExportInToolbar: false,
  dataGridLoadAllInToolbar: false,
  showSaveResult: true,
  warnIncompleteExport: true,
  defaultExportMode: "immediate",
  dataGridHideToolbarLabels: false,
  oracleOciClientPath: "",
  damengClientBinDir: "",
  oracleOciNlsLang: "",
  oracleOciTnsAdmin: "",
  resultTabNamingMode: "source",
  resultTabPreferComments: true,
  dataGridShowTransposeFieldMetadata: true,
  dataGridTransposeMetadataInInfoColumn: false,
  colorizeDataGridCellTypes: false,
  dataGridTypeColorSchemes: [],
  activeDataGridTypeColorSchemeId: DATA_GRID_TYPE_COLOR_SCHEME_AUTO_ID,
  dataGridThemeTypeColorSchemeIds: { ...DEFAULT_DATA_GRID_THEME_TYPE_COLOR_SCHEME_IDS },
  showIndexIndicatorsInHeader: true,
  compactColumnHeaderActions: true,
  queryResultHeaderClickOpensFilter: false,
  hideColumnHeaderActions: false,
  columnWidthDensity: "standard",
  dataGridColumnWidthMode: "content",
  dataGridQuickEntry: false,
  dataGridFilterEditorView: "quick",
  dataGridToolbarLayout: "single",
  dataGridKeepFilterEditorExpanded: false,
  dataGridTextFilterPanelHeight: DATA_GRID_TEXT_FILTER_PANEL_HEIGHT_DEFAULT,
  dataGridOrderByVisible: true,
  dataGridWhereRatio: 0.5,
  localFilterPopoverWidth: 360,
  dataGridRenderMode: "canvas",
  dataGridSearchMode: "filter",
  dataGridRowNumberMode: "view",
  dataGridCopyExtractor: "smart",
  dataGridSmartSingleColumnFormat: "default",
  dataGridSmartMultiColumnFormat: "default",
  dataGridExtractorOptions: normalizeDataGridExtractorOptions(DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS),
  dataGridVisibleCopyExtractors: normalizeVisibleDataGridCopyExtractors(undefined),
  dataGridVisibleCopyExtractorsMigrationVersion: DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION,
  dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
  resultRunDisplayMode: "tabs",
  showQueryResultDdlButton: true,
  defaultAutoKeepResults: false,
  pinResultTabOnClick: true,
  nonTabularOutput: "auto",
  multiStatementDefaultView: "result",
  defaultExplainView: "canvas",
  dataGridAutoTransposeSingleRow: false,
  dataGridAutoLoadTableText: false,
  dataGridCellDetailButtonVisible: true,
  dataGridCellDetailDialogDefault: false,
  dataGridSqlPreviewDialogDefault: false,
  dataGridCrosshairHighlight: false,
  dataGridCrosshairRowBg: "",
  dataGridCrosshairColBg: "",
  dataGridPrimaryKeyColumnColorEnabled: false,
  dataGridPrimaryKeyColumnColor: "",
  dataGridNotNullColumnColorEnabled: false,
  dataGridNotNullColumnColor: "",
  dataGridRowPadding: "auto",
  dataGridConnectionColors: false,
  dataGridStripedRows: true,
  dataGridZebraRowBg: "",
  dataGridResultBackground: "",
  dataGridMultiRowTranspose: false,
  dataGridHideNullColumns: false,
  dataGridHideEmptyColumns: false,
  dataGridFreezeFirstColumn: false,
  dataGridConfirmColumnHeaderReorder: false,
  dataGridBooleanDisplayMode: "dropdown",
  dataGridBooleanValueStyle: "true-false",
  numericColumnRightAlign: true,
  tableFontFamily: DEFAULT_DATA_GRID_FONT_FAMILY,
  tableFontSize: TABLE_FONT_SIZE_DEFAULT,
  structureEditorDensity: "compact",
  tableInfoActiveTab: "ddl",
  tableInfoDrawerPinned: false,
  tableInfoDrawerWidth: 320,
  goToColumnPanelPinned: false,
  cellDetailDrawerWidth: 380,
  cellDetailPanelLayout: "bottom",
  cellDetailJsonFormatted: false,
  cellDetailMetadataCollapsed: false,
  shortcuts: normalizeShortcutSettings(),
  sqlFormatter: normalizeSqlFormatterSettings(DEFAULT_SQL_FORMATTER_SETTINGS),
  sidebarActivation: "single",
  sidebarColumnDoubleClickAction: "structure",
  cellMenuPreferences: { placements: {}, order: [] },
  tabMenuPreferences: { placements: {}, order: [] },
  sidebarMenuLayout: "grouped",
  sidebarMenuPinnedActions: {},
  sidebarMenuHiddenPrimaryActions: {},
  sidebarMenuOrder: {},
  sidebarConnectionSortMode: "manual",
  sidebarSearchMatchMode: "fuzzy",
  sidebarObjectDisplay: "grouped",
  sidebarSimpleHideIndexes: false,
  routineSourceOpenMode: "query-tab",
  sidebarTableSearchEnabled: false,
  sidebarTableSearchLocal: true,
  sidebarGlobalSearchLocal: false,
  sidebarSearchOpenedDatabasesOnly: true,
  searchHistoryEnabled: false,
  autoSelectActiveSidebarNode: false,
  sidebarPinDefaultDatabase: true,
  sidebarBrowseObjectsOnDatabaseActivation: false,
  sidebarAutoExpandOnDatabaseActivation: true,
  sidebarPreloadSqlServerLinkedServers: true,
  sidebarTableDoubleClickAction: "default",
  openQueryOnConnectionOpen: false,
  sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
  openTabsRestoreMode: "all",
  autoReloadRestoredDataTabsOnOpen: false,
  disconnectTabHandlingMode: "close-tabs",
  disconnectConnectionsOnExit: false,
  deleteConnectionTabHandlingMode: "close-tabs",
  rememberConnectionDatabaseOnDelete: true,
  rememberedConnectionDatabases: {},
  deepLinkConnectionConfirmMode: "always",
  dataTabReuseMode: DEFAULT_DATA_TAB_REUSE_MODE,
  openDataTabsNextToActive: false,
  openTablesInDetachedWindow: false,
  prefillNewQueryWithSelect: true,
  generateSqlIncludeDatabaseName: false,
  generateSqlQuoteIdentifiers: true,
  formatSqlOnSqlFileSave: false,
  updateNotificationsEnabled: true,
  autoDownloadUpdates: true,
  autoUpdateApp: true,
  driverUpdateNotificationsEnabled: true,
  autoUpdateDrivers: true,
  autoUpdateJdbc: true,
  autoUpdateMcp: true,
  autoUpdatePlugins: true,
  sidebarHiddenTablePrefixes: [],
  sidebarCopyTableNameSeparator: "comma",
  sidebarCopyTableNameIncludeSchema: false,
  sidebarObjectInfoMode: "comment-inline",
  sidebarShowConnectionNotes: false,
  sidebarShowConnectionEndpoints: false,
  sidebarShowGroupConnectionCounts: true,
  sidebarEmacsNavigation: false,
  sidebarShowPinnedObjects: true,
  sidebarHoverEnabled: true,
  sidebarHoverDelay: SIDEBAR_HOVER_DELAY_DEFAULT,
  hoverTooltipDelayMs: HOVER_TOOLTIP_DELAY_DEFAULT,
  sidebarShowTooltips: true,
  sidebarAllowHorizontalScroll: false,
  sidebarIndent: SIDEBAR_INDENT_DEFAULT,
  sidebarFontSize: SIDEBAR_FONT_SIZE_DEFAULT,
  sidebarDensity: "default",
  sidebarConnectionIconStyle: "classic",
  columnFormatters: {},
  customColumnFormatters: {},
  globalNumberGrouping: false,
  globalDateTimeDisplayFormat: "",
  globalDateTimeExportFormat: "",
  globalDateTimeImportFormat: "",
  snippets: DEFAULT_SQL_SNIPPETS,
  sqlShortcuts: DEFAULT_SQL_SHORTCUTS,
  modelGenerationTemplates: [],
  hideCommonColumns: false,
  hiddenCommonColumnNames: null,
  tableColumnTemplateFields: [...DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS],
  exportBatchSize: 2000,
  preferredExportPath: "",
  autoOpenExportFolder: false,
  applyColumnFormattersOnExport: true,
  csvWithoutBom: false,
  csvLongIntegerAsText: false,
  csvQuoteMode: DEFAULT_CSV_QUOTE_MODE,
  csvNullMode: DEFAULT_CSV_NULL_MODE,
  queryResultExportFileNameSource: DEFAULT_QUERY_RESULT_EXPORT_FILE_NAME_SOURCE,
  redisKeyTemplates: [],
  redisDatabaseDisplayLimit: REDIS_DATABASE_DISPLAY_LIMIT_DEFAULT,
  redisValuePreviewLimitKiB: REDIS_VALUE_PREVIEW_LIMIT_KIB_DEFAULT,
  exportRowLimitEnabled: false,
  exportRowLimit: 100000,
  queryExportKeysetOptimizationEnabled: true,
  get updateDownloadSource() {
    return normalizeUpdateDownloadSource(undefined);
  },
  updateChannel: "stable",
  ignoredUpdateVersion: "",
  pluginShortcuts: normalizePluginShortcutSettings(undefined),
  pluginGraphicsEngineIds: [],
  toolbarItems: { ...DEFAULT_TOOLBAR_ITEMS },
  toolbarItemOrder: [...DEFAULT_TOOLBAR_ITEM_ORDER],
  objectBrowserShowCheckbox: false,
  objectBrowserViewMode: "list",
  objectBrowserCompactWidth: DEFAULT_OBJECT_BROWSER_COMPACT_WIDTH,
  objectBrowserAutoOpenDetailPanel: true,
  sqlVariableSubstitutionEnabled: true,
  sqlVariableSyntaxOverrides: {},
  continueOnErrorOnBatch: false,
  showTableDdlHoverPreview: true,
  tableHoverLookupMode: "fallback",
  clickTableNavigationTarget: "data",
  completionMatchMode: DEFAULT_SQL_COMPLETION_MATCH_MODE,
  completionTriggerMode: "positional",
  excludedCompletionItems: [],
  defaultTransactionMode: "auto",
  keepExplicitTransactionInAutoCommit: false,
};

export const STORAGE_KEY = "dbx-editor-settings";
const OLD_FONT_SIZE_KEY = "dbx-query-editor-font-size";
const EXPORT_BATCH_SIZE_DEFAULT_MIGRATION_KEY = "dbx-export-batch-size-default-migrated-v1";
const LEGACY_DEFAULT_EXPORT_BATCH_SIZE = 10000;
const MIN_UI_SCALE = 0.7;
const MAX_UI_SCALE = 2;

export function normalizeGlobalQueryTimeoutSecs(value: unknown): number {
  return normalizeQueryTimeoutSecs(value);
}

export function normalizeGlobalConnectTimeoutSecs(value: unknown): number {
  return normalizeConnectTimeoutSecs(value);
}

export function normalizeGlobalWriteTimeoutSecs(value: unknown): number {
  return normalizeWriteTimeoutSecs(value);
}

export function normalizeGlobalIdleDisconnectSecs(value: unknown): number {
  return normalizeIdleDisconnectSecs(value);
}

export function normalizeGlobalKeepaliveIntervalSecs(value: unknown): number {
  return normalizeKeepaliveIntervalSecs(value);
}

function normalizeInheritConnectionIds(ids: unknown): string[] {
  return Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))] : [];
}

function normalizeUiScale(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_EDITOR_SETTINGS.uiScale;
  return Math.min(MAX_UI_SCALE, Math.max(MIN_UI_SCALE, Math.round(value * 100) / 100));
}

export const MIN_COMPLETION_AUTO_ACTIVATION_DELAY_MS = 0;
export const MAX_COMPLETION_AUTO_ACTIVATION_DELAY_MS = 5000;

export function normalizeCompletionAutoActivationDelay(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_EDITOR_SETTINGS.completionAutoActivationDelayMs;
  return Math.min(MAX_COMPLETION_AUTO_ACTIVATION_DELAY_MS, Math.max(MIN_COMPLETION_AUTO_ACTIVATION_DELAY_MS, Math.round(value)));
}

function normalizeFontFamily(value: unknown, fallback: string, migrateMonoPresets = false): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return (migrateMonoPresets ? LEGACY_PRESET_FONT_MAP[trimmed] : undefined) ?? trimmed;
}

function normalizeProportionalFontFamily(value: unknown, fallback: string): string {
  const normalized = normalizeFontFamily(value, fallback);
  return Object.prototype.hasOwnProperty.call(LEGACY_PROPORTIONAL_FONT_MAP, normalized) ? LEGACY_PROPORTIONAL_FONT_MAP[normalized]! : normalized;
}

function normalizeDrawerWidth(value: unknown, min: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(900, Math.max(min, Math.round(value)));
}

function normalizeStructureEditorDensity(value: unknown): StructureEditorDensity {
  return STRUCTURE_EDITOR_DENSITIES.includes(value as StructureEditorDensity) ? (value as StructureEditorDensity) : DEFAULT_EDITOR_SETTINGS.structureEditorDensity;
}
function normalizeColumnWidthDensity(value: unknown): ColumnWidthDensity {
  return COLUMN_WIDTH_DENSITIES.includes(value as ColumnWidthDensity) ? (value as ColumnWidthDensity) : DEFAULT_EDITOR_SETTINGS.columnWidthDensity;
}

function normalizeDataGridColumnWidthMode(value: unknown): DataGridColumnWidthMode {
  return DATA_GRID_COLUMN_WIDTH_MODES.includes(value as DataGridColumnWidthMode) ? (value as DataGridColumnWidthMode) : DEFAULT_EDITOR_SETTINGS.dataGridColumnWidthMode;
}

export const TAB_WRAP_ROW_LIMITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

function normalizeTabWrapMaxRows(value: unknown): number {
  return typeof value === "number" && TAB_WRAP_ROW_LIMITS.includes(value) ? value : DEFAULT_EDITOR_SETTINGS.tabWrapMaxRows;
}

function normalizeTabLayout(value: unknown): TabLayoutMode {
  return TAB_LAYOUT_MODES.includes(value as TabLayoutMode) ? (value as TabLayoutMode) : DEFAULT_EDITOR_SETTINGS.tabLayout;
}

export function normalizeWebLogoPosition(value: unknown): WebLogoPosition {
  return value === "right" || value === "hidden" ? value : "left";
}

export function normalizeWindowControlsStyle(value: unknown): WindowControlsStyle {
  return value === "traffic-lights" ? "traffic-lights" : "native";
}

function normalizeTabPlacement(value: unknown): TabPlacement {
  return TAB_PLACEMENTS.includes(value as TabPlacement) ? (value as TabPlacement) : DEFAULT_EDITOR_SETTINGS.tabPlacement;
}

function normalizeConnectionTabColorScope(value: unknown): ConnectionTabColorScope {
  return CONNECTION_TAB_COLOR_SCOPES.includes(value as ConnectionTabColorScope) ? (value as ConnectionTabColorScope) : DEFAULT_EDITOR_SETTINGS.colorizeConnectionTabsScope;
}

function normalizeTabGroupMode(value: unknown): TabGroupMode {
  return TAB_GROUP_MODES.includes(value as TabGroupMode) ? (value as TabGroupMode) : DEFAULT_EDITOR_SETTINGS.tabGroupMode;
}

export function normalizeTabGroupCustomizations(value: unknown): Record<string, TabGroupCustomization> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const customizations: Record<string, TabGroupCustomization> = {};
  for (const [rawKey, rawCustomization] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
    const key = rawKey.trim().slice(0, 512);
    if (!key || !rawCustomization || typeof rawCustomization !== "object" || Array.isArray(rawCustomization)) continue;
    const customization = rawCustomization as Record<string, unknown>;
    const name = typeof customization.name === "string" ? customization.name.trim().slice(0, 80) : "";
    const color = typeof customization.color === "string" && /^#[0-9a-f]{6}$/i.test(customization.color.trim()) ? customization.color.trim().toLowerCase() : "";
    if (name || color) customizations[key] = { ...(name ? { name } : {}), ...(color ? { color } : {}) };
  }
  return customizations;
}

function normalizeTabGroupOrders(value: unknown): EditorSettings["tabGroupOrders"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const orders = value as Record<string, unknown>;
  const normalized: EditorSettings["tabGroupOrders"] = {};
  for (const mode of TAB_GROUP_MODES) {
    const order = orders[mode];
    if (mode === "none" || !Array.isArray(order)) continue;
    const keys = [...new Set(order.filter((key): key is string => typeof key === "string"))];
    if (keys.length) normalized[mode] = keys;
  }
  return normalized;
}

function normalizeTabSortMode(value: unknown): TabSortMode {
  return TAB_SORT_MODES.includes(value as TabSortMode) ? (value as TabSortMode) : DEFAULT_EDITOR_SETTINGS.tabSortMode;
}

export function normalizeTabDoubleClickAction(value: unknown): EditorSettings["tabDoubleClickAction"] {
  return value === "close" || value === "none" ? value : DEFAULT_EDITOR_SETTINGS.tabDoubleClickAction;
}

export function normalizeTabMaxWidth(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1200) {
    return Math.round(value);
  }
  return DEFAULT_EDITOR_SETTINGS.tabMaxWidth;
}

function normalizeTabGroupRows(value: unknown): TabGroupRowMode {
  return TAB_GROUP_ROW_MODES.includes(value as TabGroupRowMode) ? (value as TabGroupRowMode) : DEFAULT_EDITOR_SETTINGS.tabGroupRows;
}

function normalizeDataGridResultBackground(value: unknown): string {
  const color = typeof value === "string" ? value.trim() : "";
  return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : "";
}

function normalizeCellDetailPanelLayout(value: unknown): CellDetailPanelLayout {
  return CELL_DETAIL_PANEL_LAYOUTS.includes(value as CellDetailPanelLayout) ? (value as CellDetailPanelLayout) : DEFAULT_EDITOR_SETTINGS.cellDetailPanelLayout;
}

function normalizeDataGridRenderMode(value: unknown): DataGridRenderMode {
  return DATA_GRID_RENDER_MODES.includes(value as DataGridRenderMode) ? (value as DataGridRenderMode) : DEFAULT_EDITOR_SETTINGS.dataGridRenderMode;
}

function normalizeDataGridSearchMode(value: unknown): DataGridSearchMode {
  return DATA_GRID_SEARCH_MODES.includes(value as DataGridSearchMode) ? (value as DataGridSearchMode) : DEFAULT_EDITOR_SETTINGS.dataGridSearchMode;
}

function normalizeDataGridSelectionSummaryMetric(value: unknown): DataGridSelectionSummaryMetric {
  return DATA_GRID_SELECTION_SUMMARY_METRICS.includes(value as DataGridSelectionSummaryMetric) ? (value as DataGridSelectionSummaryMetric) : DEFAULT_EDITOR_SETTINGS.dataGridSelectionSummaryMetric;
}

function normalizeDataGridRowNumberMode(value: unknown): DataGridRowNumberMode {
  return DATA_GRID_ROW_NUMBER_MODES.includes(value as DataGridRowNumberMode) ? (value as DataGridRowNumberMode) : DEFAULT_EDITOR_SETTINGS.dataGridRowNumberMode;
}

function normalizeDataGridBooleanValueStyle(value: unknown): BooleanCellValueStyle {
  return normalizeBooleanCellValueStyle(value);
}

function normalizeDoubleClickStringSelectionMode(value: unknown): DoubleClickStringSelectionMode {
  return DOUBLE_CLICK_STRING_SELECTION_MODES.includes(value as DoubleClickStringSelectionMode) ? (value as DoubleClickStringSelectionMode) : DEFAULT_EDITOR_SETTINGS.doubleClickStringSelectionMode;
}

function normalizeDataGridFilterEditorView(value: unknown): DataGridFilterEditorView {
  return value === "conditions" || value === "text" ? value : DEFAULT_EDITOR_SETTINGS.dataGridFilterEditorView;
}

function normalizeDataGridToolbarLayout(value: unknown): DataGridToolbarLayout {
  return value === "single" || value === "split" ? value : DEFAULT_EDITOR_SETTINGS.dataGridToolbarLayout;
}

function normalizeResultRunDisplayMode(value: unknown): ResultRunDisplayMode {
  return RESULT_RUN_DISPLAY_MODES.includes(value as ResultRunDisplayMode) ? (value as ResultRunDisplayMode) : DEFAULT_EDITOR_SETTINGS.resultRunDisplayMode;
}

function normalizeResultTabNamingMode(value: unknown): ResultTabNamingMode {
  return RESULT_TAB_NAMING_MODES.includes(value as ResultTabNamingMode) ? (value as ResultTabNamingMode) : DEFAULT_EDITOR_SETTINGS.resultTabNamingMode;
}

function normalizeNonTabularOutput(value: unknown): NonTabularOutput {
  return NON_TABULAR_OUTPUTS.includes(value as NonTabularOutput) ? (value as NonTabularOutput) : DEFAULT_EDITOR_SETTINGS.nonTabularOutput;
}

function normalizeMultiStatementDefaultView(value: unknown): MultiStatementDefaultView {
  return MULTI_STATEMENT_DEFAULT_VIEWS.includes(value as MultiStatementDefaultView) ? (value as MultiStatementDefaultView) : DEFAULT_EDITOR_SETTINGS.multiStatementDefaultView;
}

function normalizeDefaultExplainView(value: unknown): DefaultExplainView {
  return DEFAULT_EXPLAIN_VIEWS.includes(value as DefaultExplainView) ? (value as DefaultExplainView) : DEFAULT_EDITOR_SETTINGS.defaultExplainView;
}

function normalizeTableFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return TABLE_FONT_SIZE_DEFAULT;
  return Math.max(TABLE_FONT_SIZE_MIN, Math.round(value));
}

function normalizeSidebarFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return SIDEBAR_FONT_SIZE_DEFAULT;
  return Math.min(SIDEBAR_FONT_SIZE_MAX, Math.max(SIDEBAR_FONT_SIZE_MIN, Math.round(value)));
}

function normalizeSidebarIndent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return SIDEBAR_INDENT_DEFAULT;
  return Math.min(SIDEBAR_INDENT_MAX, Math.max(SIDEBAR_INDENT_MIN, Math.round(value)));
}

function normalizeSidebarDensity(value: unknown): SidebarDensity {
  return isSidebarDensity(value) ? value : DEFAULT_EDITOR_SETTINGS.sidebarDensity;
}

function normalizeSidebarConnectionIconStyle(value: unknown): SidebarConnectionIconStyle {
  return isSidebarConnectionIconStyle(value) ? value : DEFAULT_EDITOR_SETTINGS.sidebarConnectionIconStyle;
}

function normalizeUpdateChannel(value: unknown): UpdateChannel {
  return value === "beta" ? "beta" : "stable";
}

function normalizeSqlSemanticDiagnosticsMode(value: unknown, legacyEnabled?: unknown): SqlSemanticDiagnosticsMode {
  if (value === "auto" || value === "enabled" || value === "disabled") return value;
  if (typeof legacyEnabled === "boolean") return sqlDiagnosticsModeForSwitch(legacyEnabled);
  return DEFAULT_EDITOR_SETTINGS.sqlSemanticDiagnosticsMode;
}

function normalizeDisconnectTabHandlingMode(value: unknown, legacyCloseTabsOnDisconnect?: unknown): DisconnectTabHandlingMode {
  if (DISCONNECT_TAB_HANDLING_MODES.includes(value as DisconnectTabHandlingMode)) {
    return value as DisconnectTabHandlingMode;
  }
  if (value === "clear-state") return "keep-tabs-clear-results";
  if (value === "keep-tabs") return "keep-tabs-keep-results";
  if (typeof legacyCloseTabsOnDisconnect === "boolean") {
    return legacyCloseTabsOnDisconnect ? "close-tabs" : "keep-tabs-clear-results";
  }
  return DEFAULT_EDITOR_SETTINGS.disconnectTabHandlingMode;
}

function normalizeDeleteConnectionTabHandlingMode(value: unknown): DeleteConnectionTabHandlingMode {
  if (DELETE_CONNECTION_TAB_HANDLING_MODES.includes(value as DeleteConnectionTabHandlingMode)) {
    return value as DeleteConnectionTabHandlingMode;
  }
  // 兼容早期试验值：把「保留页签」统一收敛到最接近的正式取值。
  if (value === "keep-tabs" || value === "keep-sql") return "keep-sql-tabs";
  if (value === "keep-pinned" || value === "keep-fixed-tabs") return "keep-pinned-sql-tabs";
  if (value === "keep-all") return "keep-all-tabs";
  return DEFAULT_EDITOR_SETTINGS.deleteConnectionTabHandlingMode;
}

/**
 * 深链免确认模式。
 *
 * `legacyAutoCreate` 是上一版布尔开关 `deepLinkConnectionAutoCreate` 的值：
 * 它只覆盖新建连接，所以 `true` 收敛成 `create`、`false` 收敛成 `always`。
 */
function normalizeDeepLinkConnectionConfirmMode(value: unknown, legacyAutoCreate?: unknown): DeepLinkConnectionConfirmMode {
  if (DEEP_LINK_CONNECTION_CONFIRM_MODES.includes(value as DeepLinkConnectionConfirmMode)) {
    return value as DeepLinkConnectionConfirmMode;
  }
  // 兼容早期试验值。
  if (value === "never" || value === "none") return "always";
  if (value === "create-only") return "create";
  if (value === "update-only") return "update";
  if (legacyAutoCreate === true) return "create";
  return DEFAULT_EDITOR_SETTINGS.deepLinkConnectionConfirmMode;
}

/** 重名标签页后缀策略：只接受白名单取值，其余一律回落默认（历史行为 = 序号）。 */
export function normalizeDuplicateTabTitleMode(value: unknown): DuplicateTabTitleMode {
  return DUPLICATE_TAB_TITLE_MODES.includes(value as DuplicateTabTitleMode) ? (value as DuplicateTabTitleMode) : DEFAULT_EDITOR_SETTINGS.duplicateTabTitleMode;
}

/** 数据库连接页签标题格式：只接受白名单取值，其余一律回落默认（仅连接名）。 */
export function normalizeConnectionTabTitleFormat(value: unknown): ConnectionTabTitleFormat {
  return CONNECTION_TAB_TITLE_FORMATS.includes(value as ConnectionTabTitleFormat) ? (value as ConnectionTabTitleFormat) : DEFAULT_EDITOR_SETTINGS.connectionTabTitleFormat;
}

/** 记住的连接名 → 数据库映射：只保留合法条目，并限制条目数量避免无限增长。 */
const REMEMBERED_CONNECTION_DATABASES_LIMIT = 200;

function normalizeRememberedConnectionDatabases(value: unknown): Record<string, RememberedConnectionDatabase> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: [string, RememberedConnectionDatabase][] = [];
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    const key = name.trim();
    if (!key || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { database, dbType } = entry as { database?: unknown; dbType?: unknown };
    if (typeof database !== "string" || !database.trim() || typeof dbType !== "string") continue;
    entries.push([key, { database, dbType }]);
  }
  if (entries.length <= REMEMBERED_CONNECTION_DATABASES_LIMIT) return Object.fromEntries(entries);
  // 超出上限时保留最后写入的部分（对象插入顺序即写入顺序）。
  return Object.fromEntries(entries.slice(entries.length - REMEMBERED_CONNECTION_DATABASES_LIMIT));
}

function normalizeClickTableNavigationTarget(value: unknown): ClickTableNavigationTarget {
  return value === "data" || value === "structure" || value === "ddl" || value === "sidebar" ? value : DEFAULT_EDITOR_SETTINGS.clickTableNavigationTarget;
}

function normalizeDefaultTransactionMode(value: unknown): DefaultTransactionMode {
  return value === "manual" ? value : DEFAULT_EDITOR_SETTINGS.defaultTransactionMode;
}

function normalizeOpenTabsRestoreMode(value: unknown, legacyRestoreOpenTabsOnLaunch?: unknown): OpenTabsRestoreMode {
  if (value === "all" || value === "pinned" || value === "none") return value;
  if (typeof legacyRestoreOpenTabsOnLaunch === "boolean") return legacyRestoreOpenTabsOnLaunch ? "all" : "none";
  return DEFAULT_EDITOR_SETTINGS.openTabsRestoreMode;
}

function normalizeAppCloseUnsavedTabsMode(value: unknown): AppCloseUnsavedTabsMode {
  return value === "prompt" || value === "keep-drafts" ? value : DEFAULT_EDITOR_SETTINGS.appCloseUnsavedTabsMode;
}

function normalizeConnectionListSortMode(value: unknown): ConnectionListSortMode {
  return value === "asc" || value === "desc" ? value : "manual";
}

function normalizeSidebarObjectInfoMode(value: unknown, legacyCommentLayout?: unknown, legacyHideTableComments?: unknown, legacyShowDatabaseSizes?: unknown): SidebarObjectInfoMode {
  if (value === "comment-inline" || value === "comment-aligned" || value === "comment-right" || value === "comment-below" || value === "size" || value === "comment-and-size" || value === "hidden") return value;
  if (legacyCommentLayout === "hidden" || legacyHideTableComments === true) return "hidden";
  if (legacyShowDatabaseSizes === true) return "size";
  if (legacyCommentLayout === "aligned") return "comment-aligned";
  return DEFAULT_EDITOR_SETTINGS.sidebarObjectInfoMode;
}

function normalizeColumnFormatters(value: unknown): Record<string, ColumnFormatterConfig> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const formatters: Record<string, ColumnFormatterConfig> = {};
  for (const [key, formatter] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeColumnFormatter(formatter);
    if (normalized) formatters[key] = normalized;
  }
  return formatters;
}

function normalizeCustomColumnFormatters(value: unknown): Record<string, CustomColumnFormatterConfig> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const formatters: Record<string, CustomColumnFormatterConfig> = {};
  for (const formatter of Object.values(value as Record<string, unknown>)) {
    const normalized = normalizeCustomColumnFormatter(formatter);
    if (normalized) formatters[normalized.id] = normalized;
  }
  return formatters;
}

function normalizeSqlSnippets(value: unknown, existing?: SqlSnippet[]): SqlSnippet[] {
  if (!Array.isArray(value)) return existing ?? DEFAULT_SQL_SNIPPETS;
  if (value.length === 0) return [];
  const valid: SqlSnippet[] = [];
  const seenPrefixes = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id || typeof item.label !== "string" || !item.label || typeof item.prefix !== "string" || !item.prefix || typeof item.body !== "string") {
      continue;
    }
    if (seenPrefixes.has(item.prefix)) continue;
    seenPrefixes.add(item.prefix);
    // Older settings do not have this field; only an explicit false disables a snippet.
    valid.push({
      id: item.id,
      label: item.label,
      prefix: item.prefix,
      body: item.body,
      enabled: item.enabled !== false,
    });
  }
  if (valid.length === 0) return existing ?? DEFAULT_SQL_SNIPPETS;
  return valid;
}

function normalizeSqlShortcuts(value: unknown, existing?: SqlShortcutAction[]): SqlShortcutAction[] {
  if (!Array.isArray(value)) return existing ?? DEFAULT_EDITOR_SETTINGS.sqlShortcuts;
  const valid: SqlShortcutAction[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id || typeof item.label !== "string" || !item.label || typeof item.shortcut !== "string" || typeof item.sql !== "string") {
      continue;
    }
    const shortcut = item.shortcut.trim();
    // SQL 快捷键走 createQueryEditorSqlShortcutDomHandler：匹配后 preventDefault，
    // 与普通动作一样会重新劫持 macOS 的 ⌘H。此处直接丢弃保留组合——SQL 快捷键
    // 没有“平台默认值”这一概念（它是用户自定义模板的专属触发键），清空即视为未绑定。
    const normalizedShortcut = isReservedShortcut(shortcut) ? "" : shortcut;
    const kind = normalizeSqlShortcutKind(item.kind);
    let databaseTypes = normalizeSqlShortcutDatabaseTypes(item.databaseTypes);
    const entry: SqlShortcutAction = {
      id: item.id,
      label: item.label,
      shortcut: normalizedShortcut,
      sql: item.sql,
      enabled: item.enabled !== false,
    };
    const sqlByDatabaseType = normalizeSqlShortcutSqlByDatabaseType(item.sqlByDatabaseType);
    if (sqlByDatabaseType && kind !== "select-limit") entry.sqlByDatabaseType = sqlByDatabaseType;
    databaseTypes = deriveSqlShortcutDatabaseTypes(databaseTypes, entry.sqlByDatabaseType);
    if (databaseTypes) entry.databaseTypes = databaseTypes;
    if (kind === "select-limit") {
      entry.kind = "select-limit";
      entry.limit = normalizeSqlShortcutLimit(item.limit);
      entry.sql = canonicalSqlShortcutSql(entry);
      delete entry.databaseTypes;
      delete entry.sqlByDatabaseType;
    }
    valid.push(entry);
  }
  if (valid.length === 0) return DEFAULT_SQL_SHORTCUTS.map((action) => ({ ...action }));
  return mergeDefaultSqlShortcuts(valid);
}

function normalizeToolbarItems(items: Partial<ToolbarItems> | undefined): ToolbarItems {
  const defaults = DEFAULT_TOOLBAR_ITEMS;
  if (!items || typeof items !== "object") return { ...defaults };
  return {
    newConnection: items.newConnection ?? defaults.newConnection,
    newQuery: items.newQuery ?? defaults.newQuery,
    openSql: items.openSql ?? defaults.openSql,
    recentClosedTabs: items.recentClosedTabs ?? defaults.recentClosedTabs,
    pinnedMenuItems: normalizePinnedToolbarMenuItems(items.pinnedMenuItems),
    databaseBackups: items.databaseBackups ?? defaults.databaseBackups,
    mcpSettings: items.mcpSettings ?? defaults.mcpSettings,
    exportProgress: items.exportProgress ?? defaults.exportProgress,
    settings: items.settings ?? defaults.settings,
    logout: items.logout ?? defaults.logout,
    immediateSync: items.immediateSync ?? defaults.immediateSync,
    dataTransfer: items.dataTransfer ?? defaults.dataTransfer,
    driverManager: items.driverManager ?? defaults.driverManager,
    pluginCenter: items.pluginCenter ?? defaults.pluginCenter,
    sqlFile: items.sqlFile ?? defaults.sqlFile,
    schemaDiff: items.schemaDiff ?? defaults.schemaDiff,
    dataCompare: items.dataCompare ?? defaults.dataCompare,
    checkUpdates: items.checkUpdates ?? defaults.checkUpdates,
    sqlLibrary: items.sqlLibrary ?? defaults.sqlLibrary,
    sqlFileTree: items.sqlFileTree ?? defaults.sqlFileTree,
    history: items.history ?? defaults.history,
    ai: items.ai ?? defaults.ai,
    theme: items.theme ?? defaults.theme,
    github: items.github ?? defaults.github,
    // Unlike the entries above, a newly added toolbar button stays hidden until
    // the user asks for it, so upgrading never adds another control to the
    // crowded right side of the toolbar.
    alwaysOnTop: items.alwaysOnTop === true,
    // Saved settings from before right-sidebar exclusivity must adopt the new default.
    exclusiveRightSidebarPanels: items.exclusiveRightSidebarPanels !== false,
  };
}

const TABLE_INFO_TABS = new Set<TableInfoTab>(["info", "ddl", "columns", "indexes", "foreignKeys", "constraints", "triggers", "partitions", "layout", "relations"]);

function normalizeTableInfoTab(value: unknown): TableInfoTab {
  return typeof value === "string" && TABLE_INFO_TABS.has(value as TableInfoTab) ? (value as TableInfoTab) : DEFAULT_EDITOR_SETTINGS.tableInfoActiveTab;
}

export function normalizeEditorSettings(settings: Partial<EditorSettings>, existing?: EditorSettings): EditorSettings {
  const legacyExcludeDdlStorage = (settings as { excludeDdlStorage?: unknown }).excludeDdlStorage;
  const legacyTimeoutSettings = settings as Partial<EditorSettings> & { queryTimeoutSecs?: unknown; queryTimeoutInheritanceMigrationVersion?: unknown };
  const legacySidebarOpenDatabaseOnSingleClick = (settings as Partial<EditorSettings> & { sidebarOpenDatabaseOnSingleClick?: unknown }).sidebarOpenDatabaseOnSingleClick;
  const legacySidebarTableClickNavigation = (settings as Partial<EditorSettings> & { sidebarTableClickNavigation?: unknown }).sidebarTableClickNavigation;
  const legacyDataGridAutoHideFilterBuilder = (settings as Partial<EditorSettings> & { dataGridAutoHideFilterBuilder?: unknown }).dataGridAutoHideFilterBuilder;
  const hasDataGridKeepFilterEditorExpanded = Object.prototype.hasOwnProperty.call(settings, "dataGridKeepFilterEditorExpanded");
  const sqlSemanticDiagnosticsMode = normalizeSqlSemanticDiagnosticsMode(settings.sqlSemanticDiagnosticsMode, settings.sqlSemanticDiagnosticsEnabled);
  const savedExecuteModeDefaultVersion = settings.executeModeDefaultVersion;
  const executeModeDefaultVersion = typeof savedExecuteModeDefaultVersion === "number" && savedExecuteModeDefaultVersion >= EXECUTE_MODE_CURRENT_DEFAULT_VERSION ? savedExecuteModeDefaultVersion : EXECUTE_MODE_CURRENT_DEFAULT_VERSION;
  const hasCurrentExecuteModeDefault = executeModeDefaultVersion === savedExecuteModeDefaultVersion;
  const savedWelcomePageDefaultVersion = settings.welcomePageModeDefaultVersion;
  const welcomePageModeDefaultVersion = typeof savedWelcomePageDefaultVersion === "number" && savedWelcomePageDefaultVersion >= WELCOME_PAGE_DEFAULT_VERSION ? savedWelcomePageDefaultVersion : WELCOME_PAGE_DEFAULT_VERSION;
  const hasCurrentWelcomePageDefault = welcomePageModeDefaultVersion === savedWelcomePageDefaultVersion;
  const savedCompactTabTitleDefaultVersion = settings.compactTabTitleDefaultVersion;
  const compactTabTitleDefaultVersion = typeof savedCompactTabTitleDefaultVersion === "number" && savedCompactTabTitleDefaultVersion >= COMPACT_TAB_TITLE_DEFAULT_VERSION ? savedCompactTabTitleDefaultVersion : COMPACT_TAB_TITLE_DEFAULT_VERSION;
  const hasCurrentCompactTabTitleDefault = compactTabTitleDefaultVersion === savedCompactTabTitleDefaultVersion;
  const savedCompletionDelayDefaultVersion = settings.completionAutoActivationDelayDefaultVersion;
  const completionAutoActivationDelayDefaultVersion = typeof savedCompletionDelayDefaultVersion === "number" && savedCompletionDelayDefaultVersion >= COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION ? savedCompletionDelayDefaultVersion : COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION;
  const hasCurrentCompletionDelayDefault = completionAutoActivationDelayDefaultVersion === savedCompletionDelayDefaultVersion;
  // The active id can only be validated once the scheme list it points into is known.
  const dataGridTypeColorSchemes = normalizeDataGridTypeColorSchemes(settings.dataGridTypeColorSchemes);
  const savedExtractorMigrationVersion = settings.dataGridExtractorOptionsMigrationVersion;
  const savedVisibleCopyExtractorsMigrationVersion = settings.dataGridVisibleCopyExtractorsMigrationVersion;
  const isLegacyVisibleCopyExtractors = typeof savedVisibleCopyExtractorsMigrationVersion !== "number" || savedVisibleCopyExtractorsMigrationVersion < DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION;
  const normalizedExtractorOptions = normalizeDataGridExtractorOptions(settings.dataGridExtractorOptions);
  const isLegacyExtractorOptions = typeof savedExtractorMigrationVersion !== "number" || savedExtractorMigrationVersion < DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION;
  const dataGridExtractorOptions = (() => {
    if (!isLegacyExtractorOptions) return normalizedExtractorOptions;
    // v1：旧的 "NULL" 文本迁移为空串
    const nullTextMigrated = normalizedExtractorOptions.dsv.nullText === "NULL" ? { ...normalizedExtractorOptions, dsv: { ...normalizedExtractorOptions.dsv, nullText: "" } } : normalizedExtractorOptions;
    // v3：复制/导出 SQL 的「包含数据库名称」默认恢复开启（带库名/模式名，#12146），
    // 历史在 v2 中被强制归位为 false 的持久化配置重新提升到新默认 true。
    return !nullTextMigrated.sql.includeDatabaseName ? { ...nullTextMigrated, sql: { ...nullTextMigrated.sql, includeDatabaseName: true } } : nullTextMigrated;
  })();
  // Preserve the explicit intent behind the legacy update controls. Disabling
  // update reminders was a full opt-out; disabling automatic downloads only
  // opted out of downloading the DBX package itself.
  const legacyUpdateOptOut = settings.updateNotificationsEnabled === false;
  const legacyAutoDownload = typeof settings.autoDownloadUpdates === "boolean" ? settings.autoDownloadUpdates : undefined;
  const autoUpdateApp = typeof settings.autoUpdateApp === "boolean" ? settings.autoUpdateApp : legacyUpdateOptOut ? false : (legacyAutoDownload ?? DEFAULT_EDITOR_SETTINGS.autoUpdateApp);
  const normalizedVisibleCopyExtractors = normalizeVisibleDataGridCopyExtractors(settings.dataGridVisibleCopyExtractors);
  const dataGridVisibleCopyExtractors =
    isLegacyVisibleCopyExtractors && Array.isArray(settings.dataGridVisibleCopyExtractors) && settings.dataGridVisibleCopyExtractors.length > 0 ? normalizeVisibleDataGridCopyExtractors([...settings.dataGridVisibleCopyExtractors, "sql-deletes"]) : normalizedVisibleCopyExtractors;
  const autoDownloadUpdates = autoUpdateApp;
  const autoUpdateDrivers = typeof settings.autoUpdateDrivers === "boolean" ? settings.autoUpdateDrivers : legacyUpdateOptOut ? false : DEFAULT_EDITOR_SETTINGS.autoUpdateDrivers;
  const autoUpdateJdbc = typeof settings.autoUpdateJdbc === "boolean" ? settings.autoUpdateJdbc : legacyUpdateOptOut ? false : DEFAULT_EDITOR_SETTINGS.autoUpdateJdbc;
  const autoUpdateMcp = typeof settings.autoUpdateMcp === "boolean" ? settings.autoUpdateMcp : legacyUpdateOptOut ? false : DEFAULT_EDITOR_SETTINGS.autoUpdateMcp;
  const autoUpdatePlugins = typeof settings.autoUpdatePlugins === "boolean" ? settings.autoUpdatePlugins : legacyUpdateOptOut ? false : DEFAULT_EDITOR_SETTINGS.autoUpdatePlugins;
  const customThemes = (() => {
    if (Array.isArray(settings.customThemes) && settings.customThemes.length > 0) {
      return settings.customThemes.map((theme) => {
        const renamed = theme.name === "默认" ? { ...theme, name: "Custom" } : { ...theme };
        return {
          ...renamed,
          colors: { ...DEFAULT_CUSTOM_THEME_COLORS, ...renamed.colors },
          ddlColors: {
            ...DEFAULT_CUSTOM_THEME_DDL_COLORS,
            ...(renamed as any).ddlColors,
          },
        };
      });
    }
    if (settings.customThemeColors && Object.keys(settings.customThemeColors).length > 0) {
      return [
        {
          id: "migrated",
          name: "Migrated",
          colors: {
            ...DEFAULT_CUSTOM_THEME_COLORS,
            ...settings.customThemeColors,
          },
          ddlColors: { ...DEFAULT_CUSTOM_THEME_DDL_COLORS },
        },
      ];
    }
    return [...DEFAULT_CUSTOM_THEMES];
  })();
  const activeCustomThemeId = settings.activeCustomThemeId && customThemes.some((t) => t.id === settings.activeCustomThemeId) ? settings.activeCustomThemeId : (customThemes[0]?.id ?? "default");
  return {
    fontFamily: normalizeFontFamily(settings.fontFamily, DEFAULT_EDITOR_SETTINGS.fontFamily, true),
    fontSize: settings.fontSize ?? DEFAULT_EDITOR_SETTINGS.fontSize,
    sqlLineHeight: normalizeSqlEditorLineHeight(settings.sqlLineHeight),
    uiFontFamily: normalizeProportionalFontFamily(settings.uiFontFamily, DEFAULT_EDITOR_SETTINGS.uiFontFamily),
    aiFontFamily: normalizeAiConversationFontFamily(settings.aiFontFamily),
    aiFontSize: normalizeAiConversationFontSize(settings.aiFontSize),
    uiScale: normalizeUiScale(settings.uiScale),
    fontSmoothing: settings.fontSmoothing === true,
    theme: settings.theme && EDITOR_THEME_VALUES.has(settings.theme) ? settings.theme : DEFAULT_EDITOR_SETTINGS.theme,
    customThemeColors: {
      ...DEFAULT_CUSTOM_THEME_COLORS,
      ...settings.customThemeColors,
    },
    customThemes,
    activeCustomThemeId,
    executeMode: hasCurrentExecuteModeDefault && (settings.executeMode === "all" || settings.executeMode === "current") ? settings.executeMode : DEFAULT_EDITOR_SETTINGS.executeMode,
    executeModeDefaultVersion,
    executeAllOnBlankLine: settings.executeAllOnBlankLine === true,
    blockDangerousRedisCommands: typeof settings.blockDangerousRedisCommands === "boolean" ? settings.blockDangerousRedisCommands : DEFAULT_EDITOR_SETTINGS.blockDangerousRedisCommands,
    globalConnectTimeoutSecs: normalizeGlobalConnectTimeoutSecs(settings.globalConnectTimeoutSecs),
    connectTimeoutInheritConnectionIds: normalizeInheritConnectionIds(settings.connectTimeoutInheritConnectionIds),
    globalQueryTimeoutSecs: normalizeGlobalQueryTimeoutSecs(settings.globalQueryTimeoutSecs ?? legacyTimeoutSettings.queryTimeoutSecs),
    queryTimeoutInheritConnectionIds: normalizeInheritConnectionIds(settings.queryTimeoutInheritConnectionIds),
    globalWriteTimeoutSecs: normalizeGlobalWriteTimeoutSecs(settings.globalWriteTimeoutSecs),
    writeTimeoutInheritConnectionIds: normalizeInheritConnectionIds(settings.writeTimeoutInheritConnectionIds),
    globalIdleDisconnectSecs: normalizeGlobalIdleDisconnectSecs(settings.globalIdleDisconnectSecs),
    idleDisconnectInheritConnectionIds: normalizeInheritConnectionIds(settings.idleDisconnectInheritConnectionIds),
    globalKeepaliveIntervalSecs: normalizeGlobalKeepaliveIntervalSecs(settings.globalKeepaliveIntervalSecs),
    keepaliveIntervalInheritConnectionIds: normalizeInheritConnectionIds(settings.keepaliveIntervalInheritConnectionIds),
    timeoutInheritanceMigrationVersion:
      typeof settings.timeoutInheritanceMigrationVersion === "number" && settings.timeoutInheritanceMigrationVersion >= 1
        ? Math.floor(settings.timeoutInheritanceMigrationVersion)
        : typeof legacyTimeoutSettings.queryTimeoutInheritanceMigrationVersion === "number" && legacyTimeoutSettings.queryTimeoutInheritanceMigrationVersion >= 1
          ? 1
          : 0,
    showExecutionTargetPicker: settings.showExecutionTargetPicker ?? DEFAULT_EDITOR_SETTINGS.showExecutionTargetPicker,
    showStatementRunButtons: typeof settings.showStatementRunButtons === "boolean" ? settings.showStatementRunButtons : DEFAULT_EDITOR_SETTINGS.showStatementRunButtons,
    notifySlowQueryCompletion: settings.notifySlowQueryCompletion === true,
    locateCursorOnGutterExecute: typeof settings.locateCursorOnGutterExecute === "boolean" ? settings.locateCursorOnGutterExecute : DEFAULT_EDITOR_SETTINGS.locateCursorOnGutterExecute,
    showLineNumbers: typeof settings.showLineNumbers === "boolean" ? settings.showLineNumbers : DEFAULT_EDITOR_SETTINGS.showLineNumbers,
    showStatementEndFoldMarkers: typeof settings.showStatementEndFoldMarkers === "boolean" ? settings.showStatementEndFoldMarkers : DEFAULT_EDITOR_SETTINGS.showStatementEndFoldMarkers,
    showCurrentStatementFrame: typeof settings.showCurrentStatementFrame === "boolean" ? settings.showCurrentStatementFrame : DEFAULT_EDITOR_SETTINGS.showCurrentStatementFrame,
    showInsertValueHints: typeof settings.showInsertValueHints === "boolean" ? settings.showInsertValueHints : DEFAULT_EDITOR_SETTINGS.showInsertValueHints,
    showConnectionGroupPath: typeof settings.showConnectionGroupPath === "boolean" ? settings.showConnectionGroupPath : DEFAULT_EDITOR_SETTINGS.showConnectionGroupPath,
    autoAliasTables: settings.autoAliasTables ?? DEFAULT_EDITOR_SETTINGS.autoAliasTables,
    preferredTableAlias: normalizePreferredTableAlias(settings.preferredTableAlias),
    qualifyColumnCompletions: typeof settings.qualifyColumnCompletions === "boolean" ? settings.qualifyColumnCompletions : DEFAULT_EDITOR_SETTINGS.qualifyColumnCompletions,
    batchColumnSelectionIncludeComments: typeof settings.batchColumnSelectionIncludeComments === "boolean" ? settings.batchColumnSelectionIncludeComments : DEFAULT_EDITOR_SETTINGS.batchColumnSelectionIncludeComments,
    batchColumnSelectionEnabled: typeof settings.batchColumnSelectionEnabled === "boolean" ? settings.batchColumnSelectionEnabled : DEFAULT_EDITOR_SETTINGS.batchColumnSelectionEnabled,
    tableCompletionSchemaQualification: normalizeSqlTableCompletionSchemaQualification(settings.tableCompletionSchemaQualification),
    insertSpaceAfterCompletion: typeof settings.insertSpaceAfterCompletion === "boolean" ? settings.insertSpaceAfterCompletion : DEFAULT_EDITOR_SETTINGS.insertSpaceAfterCompletion,
    snippetCompletionSingleLine: typeof settings.snippetCompletionSingleLine === "boolean" ? settings.snippetCompletionSingleLine : DEFAULT_EDITOR_SETTINGS.snippetCompletionSingleLine,
    sqlServerSpaceConfirmsCompletion: typeof settings.sqlServerSpaceConfirmsCompletion === "boolean" ? settings.sqlServerSpaceConfirmsCompletion : DEFAULT_EDITOR_SETTINGS.sqlServerSpaceConfirmsCompletion,
    functionCompletionIncludeParams: typeof settings.functionCompletionIncludeParams === "boolean" ? settings.functionCompletionIncludeParams : DEFAULT_EDITOR_SETTINGS.functionCompletionIncludeParams,
    sequenceCompletionEnabled: typeof settings.sequenceCompletionEnabled === "boolean" ? settings.sequenceCompletionEnabled : DEFAULT_EDITOR_SETTINGS.sequenceCompletionEnabled,
    snippetTriggerKey: settings.snippetTriggerKey === "space" || settings.snippetTriggerKey === "both" ? settings.snippetTriggerKey : DEFAULT_EDITOR_SETTINGS.snippetTriggerKey,
    sortCompletionColumnsAlphabetically: typeof settings.sortCompletionColumnsAlphabetically === "boolean" ? settings.sortCompletionColumnsAlphabetically : DEFAULT_EDITOR_SETTINGS.sortCompletionColumnsAlphabetically,
    selectFirstCompletionOnOpen: typeof settings.selectFirstCompletionOnOpen === "boolean" ? settings.selectFirstCompletionOnOpen : DEFAULT_EDITOR_SETTINGS.selectFirstCompletionOnOpen,
    completionAutoActivationDelayMs:
      !hasCurrentCompletionDelayDefault && settings.completionAutoActivationDelayMs === LEGACY_DEFAULT_COMPLETION_AUTO_ACTIVATION_DELAY_MS ? DEFAULT_EDITOR_SETTINGS.completionAutoActivationDelayMs : normalizeCompletionAutoActivationDelay(settings.completionAutoActivationDelayMs),
    completionAutoActivationDelayDefaultVersion,
    wordWrap: settings.wordWrap ?? DEFAULT_EDITOR_SETTINGS.wordWrap,
    showWhitespace: typeof settings.showWhitespace === "boolean" ? settings.showWhitespace : DEFAULT_EDITOR_SETTINGS.showWhitespace,
    tableDdlWordWrap: typeof settings.tableDdlWordWrap === "boolean" ? settings.tableDdlWordWrap : DEFAULT_EDITOR_SETTINGS.tableDdlWordWrap,
    includeDdlStorage: typeof settings.includeDdlStorage === "boolean" ? settings.includeDdlStorage : typeof legacyExcludeDdlStorage === "boolean" ? !legacyExcludeDdlStorage : DEFAULT_EDITOR_SETTINGS.includeDdlStorage,
    compactDdlSql: typeof settings.compactDdlSql === "boolean" ? settings.compactDdlSql : DEFAULT_EDITOR_SETTINGS.compactDdlSql,
    separateDdlIndexes: typeof settings.separateDdlIndexes === "boolean" ? settings.separateDdlIndexes : DEFAULT_EDITOR_SETTINGS.separateDdlIndexes,
    includeDdlSchema: typeof settings.includeDdlSchema === "boolean" ? settings.includeDdlSchema : DEFAULT_EDITOR_SETTINGS.includeDdlSchema,
    ddlOpenMode: settings.ddlOpenMode === "tab" ? "tab" : DEFAULT_EDITOR_SETTINGS.ddlOpenMode,
    ddlDisplayMode: normalizeDdlDisplayMode(settings.ddlDisplayMode),
    refreshDdlOnOpen: typeof settings.refreshDdlOnOpen === "boolean" ? settings.refreshDdlOnOpen : DEFAULT_EDITOR_SETTINGS.refreshDdlOnOpen,
    vimModeEnabled: typeof settings.vimModeEnabled === "boolean" ? settings.vimModeEnabled : DEFAULT_EDITOR_SETTINGS.vimModeEnabled,
    caretBrowsingEnabled: typeof settings.caretBrowsingEnabled === "boolean" ? settings.caretBrowsingEnabled : DEFAULT_EDITOR_SETTINGS.caretBrowsingEnabled,
    doubleClickStringSelectionMode: normalizeDoubleClickStringSelectionMode(settings.doubleClickStringSelectionMode),
    autoCloseBrackets: typeof settings.autoCloseBrackets === "boolean" ? settings.autoCloseBrackets : DEFAULT_EDITOR_SETTINGS.autoCloseBrackets,
    restoreSqlFromSourcePasteEnabled: typeof settings.restoreSqlFromSourcePasteEnabled === "boolean" ? settings.restoreSqlFromSourcePasteEnabled : DEFAULT_EDITOR_SETTINGS.restoreSqlFromSourcePasteEnabled,
    sqlSemanticDiagnosticsMode,
    sqlSemanticDiagnosticsEnabled: sqlDiagnosticsPolicy(sqlSemanticDiagnosticsMode).active,
    confirmDangerousSqlExecution: settings.confirmDangerousSqlExecution ?? DEFAULT_EDITOR_SETTINGS.confirmDangerousSqlExecution,
    blockDdlExecution: (settings.confirmDangerousSqlExecution ?? DEFAULT_EDITOR_SETTINGS.confirmDangerousSqlExecution) && (typeof settings.blockDdlExecution === "boolean" ? settings.blockDdlExecution : DEFAULT_EDITOR_SETTINGS.blockDdlExecution),
    confirmUnsavedSqlClose: settings.confirmUnsavedSqlClose ?? DEFAULT_EDITOR_SETTINGS.confirmUnsavedSqlClose,
    appCloseUnsavedTabsMode: normalizeAppCloseUnsavedTabsMode(settings.appCloseUnsavedTabsMode),
    savedSqlOpenTargetMode: settings.savedSqlOpenTargetMode === "current" ? "current" : DEFAULT_EDITOR_SETTINGS.savedSqlOpenTargetMode,
    aiSqlApplyTargetMode: normalizeAiSqlApplyTargetMode(settings.aiSqlApplyTargetMode, DEFAULT_EDITOR_SETTINGS.aiSqlApplyTargetMode),
    welcomePageMode: hasCurrentWelcomePageDefault && (settings.welcomePageMode === "intro" || settings.welcomePageMode === "workspace") ? settings.welcomePageMode : DEFAULT_EDITOR_SETTINGS.welcomePageMode,
    welcomePageModeDefaultVersion,
    compactTabTitle: hasCurrentCompactTabTitleDefault ? settings.compactTabTitle === true : DEFAULT_EDITOR_SETTINGS.compactTabTitle,
    hideProcedureTabSignatures: settings.hideProcedureTabSignatures === true,
    compactTabTitleDefaultVersion,
    crossWindowTabDragPreviewEnabled: typeof settings.crossWindowTabDragPreviewEnabled === "boolean" ? settings.crossWindowTabDragPreviewEnabled : DEFAULT_EDITOR_SETTINGS.crossWindowTabDragPreviewEnabled,
    tabLayout: normalizeTabLayout(settings.tabLayout),
    tabWrapMaxRows: normalizeTabWrapMaxRows(settings.tabWrapMaxRows),
    tabPlacement: normalizeTabPlacement(settings.tabPlacement),
    queryResultsOnRight: settings.queryResultsOnRight === true,
    colorizeConnectionSidebar: typeof settings.colorizeConnectionSidebar === "boolean" ? settings.colorizeConnectionSidebar : DEFAULT_EDITOR_SETTINGS.colorizeConnectionSidebar,
    colorizeConnectionTabs: typeof settings.colorizeConnectionTabs === "boolean" ? settings.colorizeConnectionTabs : DEFAULT_EDITOR_SETTINGS.colorizeConnectionTabs,
    colorizeConnectionTabsScope: normalizeConnectionTabColorScope(settings.colorizeConnectionTabsScope),
    tabGroupMode: normalizeTabGroupMode(settings.tabGroupMode),
    tabGroupCustomizations: normalizeTabGroupCustomizations(settings.tabGroupCustomizations),
    tabGroupOrders: normalizeTabGroupOrders(settings.tabGroupOrders),
    tabSortMode: normalizeTabSortMode(settings.tabSortMode),
    tabMaxWidth: normalizeTabMaxWidth(settings.tabMaxWidth),
    tabDoubleClickAction: normalizeTabDoubleClickAction(settings.tabDoubleClickAction),
    tabGroupRows: normalizeTabGroupRows(settings.tabGroupRows),
    mainWindowTitle: normalizeMainWindowTitle(settings.mainWindowTitle),
    tabGroupFollowsSidebar: settings.tabGroupFollowsSidebar === true,
    allowSmallMainWindow: settings.allowSmallMainWindow === true,
    appLayout: settings.appLayout ?? DEFAULT_EDITOR_SETTINGS.appLayout,
    webLogoPosition: normalizeWebLogoPosition(settings.webLogoPosition),
    windowControlsStyle: normalizeWindowControlsStyle(settings.windowControlsStyle),
    pageSize: normalizeResultPageSize(settings.pageSize),
    tableOpenPageSize: normalizeResultPageSize(settings.tableOpenPageSize, DEFAULT_EDITOR_SETTINGS.tableOpenPageSize),
    tableOpenSortMode: settings.tableOpenSortMode === "database" || settings.tableOpenSortMode === "local" ? settings.tableOpenSortMode : "none",
    tableDatabaseSortDirection: settings.tableDatabaseSortDirection === "desc" ? "desc" : "asc",
    tableLocalSortDirection: settings.tableLocalSortDirection === "desc" ? "desc" : "asc",
    queryResultMaxRowsEnabled: settings.queryResultMaxRowsEnabled !== false,
    queryResultMaxRows: normalizeQueryResultMaxRows(settings.queryResultMaxRows),
    externalSqlEditorMaxMb: normalizeExternalSqlEditorMaxMb(settings.externalSqlEditorMaxMb),
    infiniteScroll: settings.infiniteScroll ?? DEFAULT_EDITOR_SETTINGS.infiniteScroll,
    infiniteScrollMaxRows: typeof settings.infiniteScrollMaxRows === "number" && settings.infiniteScrollMaxRows >= 1000 && settings.infiniteScrollMaxRows <= 50000 ? Math.round(settings.infiniteScrollMaxRows) : DEFAULT_EDITOR_SETTINGS.infiniteScrollMaxRows,
    flatteningMultiLineText: settings.flatteningMultiLineText ?? DEFAULT_EDITOR_SETTINGS.flatteningMultiLineText,
    dataGridShowWhitespace: settings.dataGridShowWhitespace ?? DEFAULT_EDITOR_SETTINGS.dataGridShowWhitespace,
    regexMaxMatchCount: typeof settings.regexMaxMatchCount === "number" && Number.isFinite(settings.regexMaxMatchCount) && settings.regexMaxMatchCount >= 100 && settings.regexMaxMatchCount <= 10000 ? Math.round(settings.regexMaxMatchCount) : DEFAULT_EDITOR_SETTINGS.regexMaxMatchCount,
    autoCalculateTotalRows: settings.autoCalculateTotalRows ?? DEFAULT_EDITOR_SETTINGS.autoCalculateTotalRows,
    mongoViewMode: settings.mongoViewMode === "table" ? "table" : DEFAULT_EDITOR_SETTINGS.mongoViewMode,
    showColumnCommentsInHeader: settings.showColumnCommentsInHeader ?? DEFAULT_EDITOR_SETTINGS.showColumnCommentsInHeader,
    dataGridColumnCommentsInInfoArea: settings.dataGridColumnCommentsInInfoArea ?? DEFAULT_EDITOR_SETTINGS.dataGridColumnCommentsInInfoArea,
    showColumnTypesInHeader: settings.showColumnTypesInHeader ?? DEFAULT_EDITOR_SETTINGS.showColumnTypesInHeader,
    showColumnHeaderTooltips: settings.showColumnHeaderTooltips ?? DEFAULT_EDITOR_SETTINGS.showColumnHeaderTooltips,
    showResultSourceDatabase: settings.showResultSourceDatabase ?? DEFAULT_EDITOR_SETTINGS.showResultSourceDatabase,
    showDataGridStatusSql: settings.showDataGridStatusSql !== false,
    dataGridSelectionSummaryMetric: normalizeDataGridSelectionSummaryMetric(settings.dataGridSelectionSummaryMetric),
    dataGridExportInToolbar: settings.dataGridExportInToolbar === true,
    dataGridLoadAllInToolbar: settings.dataGridLoadAllInToolbar === true,
    showSaveResult: settings.showSaveResult !== false,
    warnIncompleteExport: settings.warnIncompleteExport !== false,
    defaultExportMode: settings.defaultExportMode === "queued" ? "queued" : "immediate",
    dataGridHideToolbarLabels: settings.dataGridHideToolbarLabels === true,
    oracleOciNlsLang: typeof settings.oracleOciNlsLang === "string" ? settings.oracleOciNlsLang.trim() : "",
    oracleOciTnsAdmin: typeof settings.oracleOciTnsAdmin === "string" ? settings.oracleOciTnsAdmin.trim() : "",
    oracleOciClientPath: typeof settings.oracleOciClientPath === "string" ? settings.oracleOciClientPath.trim() : "",
    damengClientBinDir: typeof settings.damengClientBinDir === "string" ? settings.damengClientBinDir.trim() : "",
    resultTabNamingMode: normalizeResultTabNamingMode(settings.resultTabNamingMode),
    resultTabPreferComments: settings.resultTabPreferComments !== false,
    dataGridShowTransposeFieldMetadata: settings.dataGridShowTransposeFieldMetadata ?? DEFAULT_EDITOR_SETTINGS.dataGridShowTransposeFieldMetadata,
    dataGridTransposeMetadataInInfoColumn: settings.dataGridTransposeMetadataInInfoColumn === true,
    colorizeDataGridCellTypes: settings.colorizeDataGridCellTypes ?? DEFAULT_EDITOR_SETTINGS.colorizeDataGridCellTypes,
    dataGridTypeColorSchemes,
    activeDataGridTypeColorSchemeId: normalizeActiveDataGridTypeColorSchemeId(dataGridTypeColorSchemes, settings.activeDataGridTypeColorSchemeId),
    dataGridThemeTypeColorSchemeIds: normalizeDataGridThemeTypeColorSchemeIds(dataGridTypeColorSchemes, settings.dataGridThemeTypeColorSchemeIds),
    showIndexIndicatorsInHeader: settings.showIndexIndicatorsInHeader ?? DEFAULT_EDITOR_SETTINGS.showIndexIndicatorsInHeader,
    compactColumnHeaderActions: settings.compactColumnHeaderActions ?? DEFAULT_EDITOR_SETTINGS.compactColumnHeaderActions,
    queryResultHeaderClickOpensFilter: settings.queryResultHeaderClickOpensFilter === true,
    hideColumnHeaderActions: settings.hideColumnHeaderActions === true,
    columnWidthDensity: normalizeColumnWidthDensity(settings.columnWidthDensity),
    dataGridColumnWidthMode: normalizeDataGridColumnWidthMode(settings.dataGridColumnWidthMode),
    dataGridQuickEntry: settings.dataGridQuickEntry ?? DEFAULT_EDITOR_SETTINGS.dataGridQuickEntry,
    dataGridFilterEditorView: normalizeDataGridFilterEditorView(settings.dataGridFilterEditorView),
    dataGridToolbarLayout: normalizeDataGridToolbarLayout(settings.dataGridToolbarLayout),
    dataGridKeepFilterEditorExpanded: typeof settings.dataGridKeepFilterEditorExpanded === "boolean" ? settings.dataGridKeepFilterEditorExpanded : hasDataGridKeepFilterEditorExpanded ? false : legacyDataGridAutoHideFilterBuilder === false,
    dataGridTextFilterPanelHeight: normalizeDataGridTextFilterPanelHeight(settings.dataGridTextFilterPanelHeight),
    dataGridOrderByVisible: settings.dataGridOrderByVisible !== false,
    dataGridWhereRatio: typeof settings.dataGridWhereRatio === "number" && Number.isFinite(settings.dataGridWhereRatio) && settings.dataGridWhereRatio >= 0.2 && settings.dataGridWhereRatio <= 0.85 ? settings.dataGridWhereRatio : DEFAULT_EDITOR_SETTINGS.dataGridWhereRatio,
    localFilterPopoverWidth: normalizeDrawerWidth(settings.localFilterPopoverWidth, 240, DEFAULT_EDITOR_SETTINGS.localFilterPopoverWidth),
    dataGridRenderMode: normalizeDataGridRenderMode(settings.dataGridRenderMode),
    dataGridSearchMode: normalizeDataGridSearchMode(settings.dataGridSearchMode),
    dataGridRowNumberMode: normalizeDataGridRowNumberMode(settings.dataGridRowNumberMode),
    dataGridCopyExtractor: normalizeDataGridCopyPreference(settings.dataGridCopyExtractor),
    dataGridSmartSingleColumnFormat: normalizeDataGridSmartSingleColumnFormat(settings.dataGridSmartSingleColumnFormat),
    dataGridSmartMultiColumnFormat: normalizeDataGridSmartMultiColumnFormat(settings.dataGridSmartMultiColumnFormat),
    dataGridExtractorOptions,
    dataGridVisibleCopyExtractors,
    dataGridVisibleCopyExtractorsMigrationVersion: DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION,
    dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
    resultRunDisplayMode: normalizeResultRunDisplayMode(settings.resultRunDisplayMode),
    showQueryResultDdlButton: settings.showQueryResultDdlButton !== false,
    defaultAutoKeepResults: settings.defaultAutoKeepResults === true,
    pinResultTabOnClick: settings.pinResultTabOnClick !== false,
    nonTabularOutput: normalizeNonTabularOutput(settings.nonTabularOutput),
    multiStatementDefaultView: normalizeMultiStatementDefaultView(settings.multiStatementDefaultView),
    defaultExplainView: normalizeDefaultExplainView(settings.defaultExplainView),
    dataGridAutoTransposeSingleRow: settings.dataGridAutoTransposeSingleRow === true,
    dataGridAutoLoadTableText: settings.dataGridAutoLoadTableText === true,
    dataGridCellDetailButtonVisible: typeof settings.dataGridCellDetailButtonVisible === "boolean" ? settings.dataGridCellDetailButtonVisible : DEFAULT_EDITOR_SETTINGS.dataGridCellDetailButtonVisible,
    dataGridCellDetailDialogDefault: settings.dataGridCellDetailDialogDefault === true,
    dataGridSqlPreviewDialogDefault: settings.dataGridSqlPreviewDialogDefault === true,
    dataGridCrosshairHighlight: typeof settings.dataGridCrosshairHighlight === "boolean" ? settings.dataGridCrosshairHighlight : DEFAULT_EDITOR_SETTINGS.dataGridCrosshairHighlight,
    dataGridCrosshairRowBg: typeof settings.dataGridCrosshairRowBg === "string" ? settings.dataGridCrosshairRowBg.trim() : DEFAULT_EDITOR_SETTINGS.dataGridCrosshairRowBg,
    dataGridCrosshairColBg: typeof settings.dataGridCrosshairColBg === "string" ? settings.dataGridCrosshairColBg.trim() : DEFAULT_EDITOR_SETTINGS.dataGridCrosshairColBg,
    dataGridPrimaryKeyColumnColorEnabled: typeof settings.dataGridPrimaryKeyColumnColorEnabled === "boolean" ? settings.dataGridPrimaryKeyColumnColorEnabled : DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColorEnabled,
    dataGridPrimaryKeyColumnColor: typeof settings.dataGridPrimaryKeyColumnColor === "string" ? settings.dataGridPrimaryKeyColumnColor.trim() : DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColor,
    dataGridNotNullColumnColorEnabled: typeof settings.dataGridNotNullColumnColorEnabled === "boolean" ? settings.dataGridNotNullColumnColorEnabled : DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColorEnabled,
    dataGridNotNullColumnColor: typeof settings.dataGridNotNullColumnColor === "string" ? settings.dataGridNotNullColumnColor.trim() : DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColor,
    dataGridRowPadding: isDataGridRowPadding(settings.dataGridRowPadding) ? settings.dataGridRowPadding : DEFAULT_EDITOR_SETTINGS.dataGridRowPadding,
    dataGridConnectionColors: typeof settings.dataGridConnectionColors === "boolean" ? settings.dataGridConnectionColors : DEFAULT_EDITOR_SETTINGS.dataGridConnectionColors,
    dataGridStripedRows: typeof settings.dataGridStripedRows === "boolean" ? settings.dataGridStripedRows : DEFAULT_EDITOR_SETTINGS.dataGridStripedRows,
    dataGridZebraRowBg: typeof settings.dataGridZebraRowBg === "string" ? settings.dataGridZebraRowBg.trim() : DEFAULT_EDITOR_SETTINGS.dataGridZebraRowBg,
    dataGridResultBackground: normalizeDataGridResultBackground(settings.dataGridResultBackground),
    dataGridMultiRowTranspose: settings.dataGridMultiRowTranspose === true,
    dataGridHideNullColumns: settings.dataGridHideNullColumns === true,
    dataGridHideEmptyColumns: settings.dataGridHideEmptyColumns === true,
    dataGridFreezeFirstColumn: settings.dataGridFreezeFirstColumn === true,
    dataGridConfirmColumnHeaderReorder: settings.dataGridConfirmColumnHeaderReorder === true,
    dataGridBooleanDisplayMode: settings.dataGridBooleanDisplayMode === "checkbox" ? "checkbox" : "dropdown",
    dataGridBooleanValueStyle: normalizeDataGridBooleanValueStyle(settings.dataGridBooleanValueStyle),
    numericColumnRightAlign: typeof settings.numericColumnRightAlign === "boolean" ? settings.numericColumnRightAlign : DEFAULT_EDITOR_SETTINGS.numericColumnRightAlign,
    tableFontFamily: normalizeProportionalFontFamily(settings.tableFontFamily, DEFAULT_EDITOR_SETTINGS.tableFontFamily),
    tableFontSize: normalizeTableFontSize(settings.tableFontSize),
    structureEditorDensity: normalizeStructureEditorDensity(settings.structureEditorDensity),
    tableInfoActiveTab: normalizeTableInfoTab(settings.tableInfoActiveTab),
    tableInfoDrawerPinned: settings.tableInfoDrawerPinned === true,
    tableInfoDrawerWidth: normalizeDrawerWidth(settings.tableInfoDrawerWidth, 240, DEFAULT_EDITOR_SETTINGS.tableInfoDrawerWidth),
    goToColumnPanelPinned: settings.goToColumnPanelPinned === true,
    cellDetailDrawerWidth: normalizeDrawerWidth(settings.cellDetailDrawerWidth, 260, DEFAULT_EDITOR_SETTINGS.cellDetailDrawerWidth),
    cellDetailPanelLayout: normalizeCellDetailPanelLayout(settings.cellDetailPanelLayout),
    cellDetailJsonFormatted: typeof settings.cellDetailJsonFormatted === "boolean" ? settings.cellDetailJsonFormatted : DEFAULT_EDITOR_SETTINGS.cellDetailJsonFormatted,
    cellDetailMetadataCollapsed: typeof settings.cellDetailMetadataCollapsed === "boolean" ? settings.cellDetailMetadataCollapsed : DEFAULT_EDITOR_SETTINGS.cellDetailMetadataCollapsed,
    shortcuts: normalizeShortcutSettings(settings.shortcuts),
    sqlFormatter: normalizeSqlFormatterSettings(settings.sqlFormatter),
    sidebarActivation: settings.sidebarActivation === "single" || settings.sidebarActivation === "double" ? settings.sidebarActivation : DEFAULT_EDITOR_SETTINGS.sidebarActivation,
    sidebarColumnDoubleClickAction: settings.sidebarColumnDoubleClickAction === "query" ? "query" : "structure",
    cellMenuPreferences: normalizeCellMenuPreferences(settings.cellMenuPreferences),
    tabMenuPreferences: normalizeTabMenuPreferences(settings.tabMenuPreferences),
    sidebarMenuLayout: settings.sidebarMenuLayout === "full" ? "full" : "grouped",
    sidebarMenuPinnedActions: normalizeSidebarMenuPinnedActions(settings.sidebarMenuPinnedActions),
    sidebarMenuHiddenPrimaryActions: normalizeSidebarMenuPinnedActions(settings.sidebarMenuHiddenPrimaryActions),
    sidebarMenuOrder: normalizeSidebarMenuOrder(settings.sidebarMenuOrder),
    sidebarConnectionSortMode: normalizeConnectionListSortMode(settings.sidebarConnectionSortMode),
    sidebarSearchMatchMode: settings.sidebarSearchMatchMode === "contains" || settings.sidebarSearchMatchMode === "exact" ? settings.sidebarSearchMatchMode : "fuzzy",
    sidebarObjectDisplay: settings.sidebarObjectDisplay === "simple" || settings.sidebarObjectDisplay === "grouped" ? settings.sidebarObjectDisplay : DEFAULT_EDITOR_SETTINGS.sidebarObjectDisplay,
    sidebarSimpleHideIndexes: settings.sidebarSimpleHideIndexes === true,
    routineSourceOpenMode: settings.routineSourceOpenMode === "query-tab" || settings.routineSourceOpenMode === "dialog" ? settings.routineSourceOpenMode : DEFAULT_EDITOR_SETTINGS.routineSourceOpenMode,
    sidebarTableSearchEnabled: typeof settings.sidebarTableSearchEnabled === "boolean" ? settings.sidebarTableSearchEnabled : DEFAULT_EDITOR_SETTINGS.sidebarTableSearchEnabled,
    sidebarTableSearchLocal: typeof settings.sidebarTableSearchLocal === "boolean" ? settings.sidebarTableSearchLocal : DEFAULT_EDITOR_SETTINGS.sidebarTableSearchLocal,
    sidebarGlobalSearchLocal: typeof settings.sidebarGlobalSearchLocal === "boolean" ? settings.sidebarGlobalSearchLocal : DEFAULT_EDITOR_SETTINGS.sidebarGlobalSearchLocal,
    sidebarSearchOpenedDatabasesOnly: typeof settings.sidebarSearchOpenedDatabasesOnly === "boolean" ? settings.sidebarSearchOpenedDatabasesOnly : DEFAULT_EDITOR_SETTINGS.sidebarSearchOpenedDatabasesOnly,
    searchHistoryEnabled: typeof settings.searchHistoryEnabled === "boolean" ? settings.searchHistoryEnabled : DEFAULT_EDITOR_SETTINGS.searchHistoryEnabled,
    autoSelectActiveSidebarNode: settings.autoSelectActiveSidebarNode ?? DEFAULT_EDITOR_SETTINGS.autoSelectActiveSidebarNode,
    sidebarPinDefaultDatabase: typeof settings.sidebarPinDefaultDatabase === "boolean" ? settings.sidebarPinDefaultDatabase : DEFAULT_EDITOR_SETTINGS.sidebarPinDefaultDatabase,
    sidebarTableDoubleClickAction: normalizeSidebarTableDoubleClickAction(settings.sidebarTableDoubleClickAction, legacySidebarTableClickNavigation),
    openQueryOnConnectionOpen: typeof settings.openQueryOnConnectionOpen === "boolean" ? settings.openQueryOnConnectionOpen : DEFAULT_EDITOR_SETTINGS.openQueryOnConnectionOpen,
    sidebarAutoExpandOnDatabaseActivation: typeof settings.sidebarAutoExpandOnDatabaseActivation === "boolean" ? settings.sidebarAutoExpandOnDatabaseActivation : DEFAULT_EDITOR_SETTINGS.sidebarAutoExpandOnDatabaseActivation,
    sidebarPreloadSqlServerLinkedServers: settings.sidebarPreloadSqlServerLinkedServers !== false,
    sidebarBrowseObjectsOnDatabaseActivation:
      typeof settings.sidebarBrowseObjectsOnDatabaseActivation === "boolean"
        ? settings.sidebarBrowseObjectsOnDatabaseActivation
        : typeof legacySidebarOpenDatabaseOnSingleClick === "boolean"
          ? // The legacy false value only disabled single-click browsing; double-click still opened the browser.
            true
          : DEFAULT_EDITOR_SETTINGS.sidebarBrowseObjectsOnDatabaseActivation,
    sidebarBrowseObjectsOnDatabaseActivationMigrationVersion:
      typeof settings.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion === "number" && settings.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion >= SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION
        ? Math.floor(settings.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion)
        : SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
    openTabsRestoreMode: normalizeOpenTabsRestoreMode(
      (settings as Partial<EditorSettings>).openTabsRestoreMode,
      (
        settings as Partial<EditorSettings> & {
          restoreOpenTabsOnLaunch?: boolean;
        }
      ).restoreOpenTabsOnLaunch,
    ),
    autoReloadRestoredDataTabsOnOpen: settings.autoReloadRestoredDataTabsOnOpen === true,
    disconnectConnectionsOnExit: settings.disconnectConnectionsOnExit === true,
    disconnectTabHandlingMode: normalizeDisconnectTabHandlingMode(
      (settings as Partial<EditorSettings>).disconnectTabHandlingMode,
      (
        settings as Partial<EditorSettings> & {
          closeQueryTabsOnDisconnect?: boolean;
        }
      ).closeQueryTabsOnDisconnect,
    ),
    deleteConnectionTabHandlingMode: normalizeDeleteConnectionTabHandlingMode(settings.deleteConnectionTabHandlingMode),
    rememberConnectionDatabaseOnDelete: typeof settings.rememberConnectionDatabaseOnDelete === "boolean" ? settings.rememberConnectionDatabaseOnDelete : DEFAULT_EDITOR_SETTINGS.rememberConnectionDatabaseOnDelete,
    rememberedConnectionDatabases: normalizeRememberedConnectionDatabases(settings.rememberedConnectionDatabases),
    deepLinkConnectionConfirmMode: normalizeDeepLinkConnectionConfirmMode(
      settings.deepLinkConnectionConfirmMode,
      // 上一版布尔开关，已从类型里移除，只在这里读一次做迁移。
      (settings as { deepLinkConnectionAutoCreate?: unknown }).deepLinkConnectionAutoCreate,
    ),
    duplicateTabTitleMode: normalizeDuplicateTabTitleMode(settings.duplicateTabTitleMode),
    connectionTabTitleFormat: normalizeConnectionTabTitleFormat(settings.connectionTabTitleFormat),
    dataTabReuseMode: normalizeDataTabReuseMode(
      settings.dataTabReuseMode,
      (
        settings as Partial<EditorSettings> & {
          reuseDataTab?: boolean;
        }
      ).reuseDataTab,
    ),
    openDataTabsNextToActive: typeof settings.openDataTabsNextToActive === "boolean" ? settings.openDataTabsNextToActive : DEFAULT_EDITOR_SETTINGS.openDataTabsNextToActive,
    openTablesInDetachedWindow: typeof settings.openTablesInDetachedWindow === "boolean" ? settings.openTablesInDetachedWindow : DEFAULT_EDITOR_SETTINGS.openTablesInDetachedWindow,
    prefillNewQueryWithSelect: typeof settings.prefillNewQueryWithSelect === "boolean" ? settings.prefillNewQueryWithSelect : DEFAULT_EDITOR_SETTINGS.prefillNewQueryWithSelect,
    generateSqlIncludeDatabaseName: settings.generateSqlIncludeDatabaseName === true,
    generateSqlQuoteIdentifiers: typeof settings.generateSqlQuoteIdentifiers === "boolean" ? settings.generateSqlQuoteIdentifiers : DEFAULT_EDITOR_SETTINGS.generateSqlQuoteIdentifiers,
    formatSqlOnSqlFileSave: settings.formatSqlOnSqlFileSave === true,
    updateNotificationsEnabled: autoUpdateApp,
    autoDownloadUpdates,
    autoUpdateApp,
    driverUpdateNotificationsEnabled: typeof settings.driverUpdateNotificationsEnabled === "boolean" ? settings.driverUpdateNotificationsEnabled : DEFAULT_EDITOR_SETTINGS.driverUpdateNotificationsEnabled,
    autoUpdateDrivers,
    autoUpdateJdbc,
    autoUpdateMcp,
    autoUpdatePlugins,
    sidebarHiddenTablePrefixes: normalizeSidebarHiddenTablePrefixes(settings.sidebarHiddenTablePrefixes),
    sidebarCopyTableNameSeparator: normalizeSidebarCopyTableNameSeparator(settings.sidebarCopyTableNameSeparator),
    sidebarCopyTableNameIncludeSchema: settings.sidebarCopyTableNameIncludeSchema === true,
    sidebarObjectInfoMode: normalizeSidebarObjectInfoMode(
      settings.sidebarObjectInfoMode,
      (
        settings as Partial<EditorSettings> & {
          sidebarTableCommentLayout?: string;
        }
      ).sidebarTableCommentLayout,
      (
        settings as Partial<EditorSettings> & {
          sidebarHideTableComments?: boolean;
        }
      ).sidebarHideTableComments,
      (
        settings as Partial<EditorSettings> & {
          sidebarShowDatabaseSizes?: boolean;
        }
      ).sidebarShowDatabaseSizes,
    ),
    sidebarShowConnectionNotes: settings.sidebarShowConnectionNotes === true,
    sidebarShowConnectionEndpoints: settings.sidebarShowConnectionEndpoints === true,
    sidebarShowGroupConnectionCounts: typeof settings.sidebarShowGroupConnectionCounts === "boolean" ? settings.sidebarShowGroupConnectionCounts : DEFAULT_EDITOR_SETTINGS.sidebarShowGroupConnectionCounts,
    sidebarEmacsNavigation: settings.sidebarEmacsNavigation === true,
    sidebarShowPinnedObjects: typeof settings.sidebarShowPinnedObjects === "boolean" ? settings.sidebarShowPinnedObjects : DEFAULT_EDITOR_SETTINGS.sidebarShowPinnedObjects,
    sidebarHoverEnabled: typeof settings.sidebarHoverEnabled === "boolean" ? settings.sidebarHoverEnabled : DEFAULT_EDITOR_SETTINGS.sidebarHoverEnabled,
    sidebarHoverDelay: normalizeSidebarHoverDelay(settings.sidebarHoverDelay),
    hoverTooltipDelayMs: normalizeHoverTooltipDelayMs(settings.hoverTooltipDelayMs),
    sidebarShowTooltips: settings.sidebarShowTooltips ?? DEFAULT_EDITOR_SETTINGS.sidebarShowTooltips,
    ...(typeof settings.sidebarShowUserAdmin === "boolean" ? { sidebarShowUserAdmin: settings.sidebarShowUserAdmin } : {}),
    sidebarAllowHorizontalScroll: settings.sidebarAllowHorizontalScroll ?? DEFAULT_EDITOR_SETTINGS.sidebarAllowHorizontalScroll,
    sidebarIndent: normalizeSidebarIndent(settings.sidebarIndent),
    sidebarFontSize: normalizeSidebarFontSize(settings.sidebarFontSize),
    sidebarDensity: normalizeSidebarDensity(settings.sidebarDensity),
    sidebarConnectionIconStyle: normalizeSidebarConnectionIconStyle(settings.sidebarConnectionIconStyle),
    columnFormatters: normalizeColumnFormatters(settings.columnFormatters),
    customColumnFormatters: normalizeCustomColumnFormatters(settings.customColumnFormatters),
    globalNumberGrouping: settings.globalNumberGrouping === true,
    globalDateTimeDisplayFormat: normalizeGlobalDateTimePattern(settings.globalDateTimeDisplayFormat),
    globalDateTimeExportFormat: normalizeGlobalDateTimePattern(settings.globalDateTimeExportFormat),
    globalDateTimeImportFormat: normalizeGlobalDateTimePattern(settings.globalDateTimeImportFormat),
    snippets: normalizeSqlSnippets(settings.snippets, existing?.snippets),
    sqlShortcuts: normalizeSqlShortcuts(settings.sqlShortcuts, existing?.sqlShortcuts),
    modelGenerationTemplates: normalizeModelTemplates(settings.modelGenerationTemplates),
    hideCommonColumns: settings.hideCommonColumns === true,
    hiddenCommonColumnNames: normalizeHiddenCommonColumnNames(settings.hiddenCommonColumnNames),
    tableColumnTemplateFields: normalizeTableColumnTemplateFields(settings.tableColumnTemplateFields),
    exportBatchSize: typeof settings.exportBatchSize === "number" && settings.exportBatchSize >= 100 && settings.exportBatchSize <= 100000 ? Math.round(settings.exportBatchSize) : DEFAULT_EDITOR_SETTINGS.exportBatchSize,
    preferredExportPath: typeof settings.preferredExportPath === "string" ? settings.preferredExportPath.trim() : DEFAULT_EDITOR_SETTINGS.preferredExportPath,
    autoOpenExportFolder: typeof settings.autoOpenExportFolder === "boolean" ? settings.autoOpenExportFolder : DEFAULT_EDITOR_SETTINGS.autoOpenExportFolder,
    applyColumnFormattersOnExport: typeof settings.applyColumnFormattersOnExport === "boolean" ? settings.applyColumnFormattersOnExport : DEFAULT_EDITOR_SETTINGS.applyColumnFormattersOnExport,
    csvWithoutBom: settings.csvWithoutBom === true,
    csvLongIntegerAsText: settings.csvLongIntegerAsText === true,
    csvQuoteMode: normalizeCsvQuoteMode(settings.csvQuoteMode),
    csvNullMode: normalizeCsvNullMode(settings.csvNullMode),
    queryResultExportFileNameSource: normalizeQueryResultExportFileNameSource(settings.queryResultExportFileNameSource),
    redisKeyTemplates: normalizeRedisKeyTemplates(settings.redisKeyTemplates),
    redisValuePreviewLimitKiB: normalizeRedisValuePreviewLimitKiB(settings.redisValuePreviewLimitKiB),
    redisDatabaseDisplayLimit:
      typeof settings.redisDatabaseDisplayLimit === "number" && settings.redisDatabaseDisplayLimit >= REDIS_DATABASE_DISPLAY_LIMIT_MIN && settings.redisDatabaseDisplayLimit <= REDIS_DATABASE_DISPLAY_LIMIT_MAX
        ? Math.round(settings.redisDatabaseDisplayLimit)
        : DEFAULT_EDITOR_SETTINGS.redisDatabaseDisplayLimit,
    exportRowLimitEnabled: typeof settings.exportRowLimitEnabled === "boolean" ? settings.exportRowLimitEnabled : DEFAULT_EDITOR_SETTINGS.exportRowLimitEnabled,
    exportRowLimit: typeof settings.exportRowLimit === "number" && settings.exportRowLimit >= 100 && settings.exportRowLimit <= 2147483647 ? Math.round(settings.exportRowLimit) : DEFAULT_EDITOR_SETTINGS.exportRowLimit,
    queryExportKeysetOptimizationEnabled: typeof settings.queryExportKeysetOptimizationEnabled === "boolean" ? settings.queryExportKeysetOptimizationEnabled : DEFAULT_EDITOR_SETTINGS.queryExportKeysetOptimizationEnabled,
    updateDownloadSource: normalizeUpdateDownloadSource(settings.updateDownloadSource),
    updateChannel: normalizeUpdateChannel(settings.updateChannel),
    ignoredUpdateVersion: typeof settings.ignoredUpdateVersion === "string" ? settings.ignoredUpdateVersion : DEFAULT_EDITOR_SETTINGS.ignoredUpdateVersion,
    pluginShortcuts: normalizePluginShortcutSettings(settings.pluginShortcuts),
    pluginGraphicsEngineIds: normalizePluginGraphicsEngineIds(settings.pluginGraphicsEngineIds),
    toolbarItems: normalizeToolbarItems(settings.toolbarItems),
    toolbarItemOrder: normalizeToolbarItemOrder(settings.toolbarItemOrder),
    objectBrowserShowCheckbox: typeof settings.objectBrowserShowCheckbox === "boolean" ? settings.objectBrowserShowCheckbox : DEFAULT_EDITOR_SETTINGS.objectBrowserShowCheckbox,
    objectBrowserCompactWidth: normalizeObjectBrowserCompactWidth(settings.objectBrowserCompactWidth),
    objectBrowserViewMode: settings.objectBrowserViewMode === "grid" || settings.objectBrowserViewMode === "compact" ? settings.objectBrowserViewMode : DEFAULT_EDITOR_SETTINGS.objectBrowserViewMode,
    objectBrowserAutoOpenDetailPanel: typeof settings.objectBrowserAutoOpenDetailPanel === "boolean" ? settings.objectBrowserAutoOpenDetailPanel : DEFAULT_EDITOR_SETTINGS.objectBrowserAutoOpenDetailPanel,
    sqlVariableSubstitutionEnabled: typeof settings.sqlVariableSubstitutionEnabled === "boolean" ? settings.sqlVariableSubstitutionEnabled : DEFAULT_EDITOR_SETTINGS.sqlVariableSubstitutionEnabled,
    sqlVariableSyntaxOverrides: normalizeSqlVariableSyntaxOverrides(settings.sqlVariableSyntaxOverrides),
    continueOnErrorOnBatch: settings.continueOnErrorOnBatch === true,
    showTableDdlHoverPreview: typeof settings.showTableDdlHoverPreview === "boolean" ? settings.showTableDdlHoverPreview : DEFAULT_EDITOR_SETTINGS.showTableDdlHoverPreview,
    tableHoverLookupMode: normalizeTableHoverLookupMode(settings.tableHoverLookupMode, DEFAULT_EDITOR_SETTINGS.tableHoverLookupMode),
    clickTableNavigationTarget: normalizeClickTableNavigationTarget(settings.clickTableNavigationTarget),
    completionMatchMode: normalizeCompletionMatchMode(settings.completionMatchMode),
    completionTriggerMode: normalizeCompletionTriggerMode(settings.completionTriggerMode),
    excludedCompletionItems: normalizeExcludedCompletionItems(settings.excludedCompletionItems),
    defaultTransactionMode: normalizeDefaultTransactionMode(settings.defaultTransactionMode),
    keepExplicitTransactionInAutoCommit: settings.keepExplicitTransactionInAutoCommit === true,
    backgroundImage: normalizeBackgroundImageSettings(settings.backgroundImage),
  };
}

/**
 * Cloud snapshots are applied as partial settings updates rather than loaded
 * through `normalizeEditorSettings`, so keys that were removed or renamed since
 * the snapshot was written must be translated here. Each legacy key is dropped
 * from the returned patch so it never reaches apply/mark/save.
 */
function migrateLegacyEditorSettingsPatch(partial: Partial<EditorSettings>): Partial<EditorSettings> {
  const patch = partial as Partial<EditorSettings> & { dataGridAutoHideFilterBuilder?: unknown; excludeDdlStorage?: unknown; sidebarTableClickNavigation?: unknown };
  const { dataGridAutoHideFilterBuilder: legacyAutoHide, excludeDdlStorage: legacyExcludeStorage, sidebarTableClickNavigation: legacyTableClickNavigation, ...current } = patch;
  if (!Object.prototype.hasOwnProperty.call(patch, "dataGridKeepFilterEditorExpanded") && typeof legacyAutoHide === "boolean") {
    current.dataGridKeepFilterEditorExpanded = !legacyAutoHide;
  }
  if (typeof current.includeDdlStorage !== "boolean" && typeof legacyExcludeStorage === "boolean") {
    current.includeDdlStorage = !legacyExcludeStorage;
  }
  // Restored pre-enum snapshots (cloud sync / local backup) carry the removed
  // boolean; fold it into the enum unless the same patch already provides the
  // current key.
  if (!Object.prototype.hasOwnProperty.call(patch, "sidebarTableDoubleClickAction") && typeof legacyTableClickNavigation === "boolean") {
    current.sidebarTableDoubleClickAction = legacyTableClickNavigation ? "new-tab" : "default";
  }
  return current;
}

function loadLegacyEditorSettings(): EditorSettings | null {
  const raw = safeLocalStorageGet(STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<EditorSettings>;
      if (parsed.exportBatchSize === LEGACY_DEFAULT_EXPORT_BATCH_SIZE && safeLocalStorageGet(EXPORT_BATCH_SIZE_DEFAULT_MIGRATION_KEY) !== "1") {
        parsed.exportBatchSize = DEFAULT_EDITOR_SETTINGS.exportBatchSize;
      }
      return normalizeEditorSettings(parsed);
    } catch {
      return null;
    }
  }

  const oldSize = safeLocalStorageGet(OLD_FONT_SIZE_KEY);
  if (!oldSize) return null;
  const parsed = parseInt(oldSize, 10);
  return Number.isNaN(parsed) ? null : normalizeEditorSettings({ fontSize: parsed });
}

function clearLegacyEditorSettings() {
  safeLocalStorageRemove(STORAGE_KEY);
  safeLocalStorageRemove(OLD_FONT_SIZE_KEY);
  safeLocalStorageRemove(EXPORT_BATCH_SIZE_DEFAULT_MIGRATION_KEY);
}

function editorSettingsSnapshot(settings: EditorSettings): EditorSettings {
  return JSON.parse(JSON.stringify(settings)) as EditorSettings;
}

function editorSettingsPatchSnapshot(settings: Partial<EditorSettings>): Partial<EditorSettings> {
  return JSON.parse(JSON.stringify(settings)) as Partial<EditorSettings>;
}

async function emitSharedSettingsChanged(event: "dbx:editor-settings-changed" | "dbx:desktop-settings-changed", snapshot: EditorSettings | DesktopSettings): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit(event, snapshot);
  } catch (error) {
    // A notification cannot undo a durable settings write.
    console.warn("[DBX][settings:notify]", error);
  }
}

/** Keep only well-formed, non-empty template id lists keyed by db_type. */
function normalizeTemplateIdsByDbType(value?: Record<string, string[]>): Record<string, string[]> {
  if (!value) return {};
  const out: Record<string, string[]> = {};
  for (const [dbType, ids] of Object.entries(value)) {
    if (!Array.isArray(ids)) continue;
    const cleaned = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim()))];
    if (cleaned.length > 0) out[dbType] = cleaned;
  }
  return out;
}

export interface SettingsNavigationRequest {
  id: number;
  tab: string;
  section?: string;
}

export const useSettingsStore = defineStore("settings", () => {
  const settingsPageActive = ref(false);
  const settingsNavigationRequest = ref<SettingsNavigationRequest | null>(null);
  const activeModel = ref<{ configId: string; modelId: string } | null>(null);
  const effortPreferences = ref<AiModelEffortPreference[]>([]);
  const defaultAiMode = ref<AiAssistantMode>("ask");
  // Opt-in (#9118): new conversations land on the `auto` picker entry only when
  // the user turned the default on in Settings > AI.
  const defaultAutoRouting = ref(false);
  const restoreLastConversation = ref(false);
  // Whether to include query result data previews in AI context (#12757).
  // Defaults to false to prevent leaking sensitive row data to AI.
  const includeQueryResult = ref(false);
  const excludeQueryResult = computed({
    get: () => !includeQueryResult.value,
    set: (val: boolean) => setIncludeQueryResult(!val),
  });
  // Per-db_type prompt template defaults (explicit opt-in) and last-used
  // fallback; both resolved when an AI panel mounts or its namespace changes.
  const aiDefaultTemplatesByDbType = ref<Record<string, string[]>>({});
  const aiLastUsedTemplatesByDbType = ref<Record<string, string[]>>({});
  const isAiConfigLoaded = ref(false);
  const aiConfigs = ref<AiConfigItem[]>([]);
  const desktopSettings = ref<DesktopSettings>({ ...DEFAULT_DESKTOP_SETTINGS });
  const mcpGlobalPolicy = ref<McpGlobalPolicy>({
    ...DEFAULT_MCP_GLOBAL_POLICY,
  });
  const dataMaskingPolicy = ref<DataMaskingPolicy>(normalizeDataMaskingPolicy(null));
  const isDesktopSettingsLoaded = ref(false);
  const isMcpGlobalPolicyLoaded = ref(false);
  const isDataMaskingPolicyLoaded = ref(false);
  const isEditorSettingsLoaded = ref(false);
  let initEditorSettingsPromise: Promise<void> | null = null;
  let initAiConfigsPromise: Promise<void> | null = null;
  let pendingEditorSettingsPatches: Partial<EditorSettings>[] = [];
  let editorSettingsOperationQueue: Promise<void> | null = null;
  let editorSettingsPatchRevision = 0;
  const editorSettingsFieldRevisions = new Map<keyof EditorSettings, number>();
  const pendingSharedSettingsFields = new Map<keyof EditorSettings, number>();
  const customColumnFormatterDeleteVersions = new Map<string, number>();
  let pendingAiChatSelection: AiChatSelectionState | null = null;
  let aiChatSelectionSaveRunning = false;

  const editorSettings = ref<EditorSettings>(normalizeEditorSettings({}));
  let persistedAlwaysOnTopToolbarVisibility = editorSettings.value.toolbarItems.alwaysOnTop;

  function syncAlwaysOnTopToolbarVisibility(visible: boolean) {
    editorSettings.value.toolbarItems.alwaysOnTop = visible;
    persistedAlwaysOnTopToolbarVisibility = visible;
  }

  // Whether the editor-settings blob loaded from disk actually carried a global
  // timeout value. A normalized number is not enough to tell a user's saved
  // choice apart from the built-in default filled in by normalizeEditorSettings,
  // and the timeout-inheritance migration relies on that distinction: a persisted
  // value must win over the localStorage backup, while a value that was never on
  // disk (a downgrade, where the older build predated the setting) is recovered
  // from the backup. Tracked here at load time and read by the migration.
  const persistedGlobalTimeoutScopes = ref({ connect: false, query: false });

  function hasPersistedGlobalTimeout(scope: "connect" | "query"): boolean {
    return persistedGlobalTimeoutScopes.value[scope];
  }

  function enqueueEditorSettingsOperation<T>(operation: () => Promise<T>): Promise<T> {
    const queuedOperation = editorSettingsOperationQueue ? editorSettingsOperationQueue.then(operation) : operation();
    const trackedOperation = queuedOperation.then(
      () => undefined,
      () => undefined,
    );
    editorSettingsOperationQueue = trackedOperation;
    void trackedOperation.finally(() => {
      if (editorSettingsOperationQueue === trackedOperation) editorSettingsOperationQueue = null;
    });
    return queuedOperation;
  }

  async function persistCurrentEditorSettings(): Promise<void> {
    const snapshot = editorSettingsSnapshot(editorSettings.value);
    const fields = new Map(pendingSharedSettingsFields);
    const patch = Object.fromEntries([...fields.keys()].map((key) => [key, snapshot[key]]));
    const saved = isTauriRuntime() && fields.size ? await api.saveEditorSettings(snapshot, patch) : await api.saveEditorSettings(snapshot);
    for (const [key, revision] of fields) {
      if (pendingSharedSettingsFields.get(key) === revision) pendingSharedSettingsFields.delete(key);
    }
    // Older development binaries return no canonical value. Keep their open
    // windows synchronized while the updated native host is being built.
    if (isTauriRuntime() && saved == null) {
      await emitSharedSettingsChanged("dbx:editor-settings-changed", snapshot);
    }
    const visible = snapshot.toolbarItems.alwaysOnTop;
    if (visible !== persistedAlwaysOnTopToolbarVisibility) {
      persistedAlwaysOnTopToolbarVisibility = visible;
      await emitAlwaysOnTopToolbarVisibilityChanged(visible);
    }
  }

  function enqueueEditorSettingsSave(): Promise<void> {
    return enqueueEditorSettingsOperation(persistCurrentEditorSettings);
  }

  function saveEditorSettings() {
    void enqueueEditorSettingsSave().catch(() => {});
  }

  function markEditorSettingsPatch(partial: Partial<EditorSettings>): number {
    const revision = ++editorSettingsPatchRevision;
    for (const key of Object.keys(partial) as (keyof EditorSettings)[]) {
      if (partial[key] !== undefined) {
        editorSettingsFieldRevisions.set(key, revision);
        pendingSharedSettingsFields.set(key, revision);
      }
    }
    return revision;
  }

  function requestSettingsNavigation(tab: string, section?: string) {
    settingsNavigationRequest.value = {
      id: Date.now(),
      tab,
      section,
    };
  }

  function clearSettingsNavigationRequest(id: number) {
    if (settingsNavigationRequest.value?.id === id) settingsNavigationRequest.value = null;
  }

  function completeEditorSettingsInitialization() {
    const pendingPatches = pendingEditorSettingsPatches;
    pendingEditorSettingsPatches = [];
    for (const patch of pendingPatches) applyEditorSettingsPatch(patch);
    isEditorSettingsLoaded.value = true;
    if (pendingPatches.length) saveEditorSettings();
  }

  async function initEditorSettings() {
    if (isEditorSettingsLoaded.value) return;
    if (!initEditorSettingsPromise) {
      initEditorSettingsPromise = (async () => {
        // A read failure is not the same as an empty settings record. Keeping the
        // store unloaded prevents startup migrations from persisting defaults over
        // settings that are temporarily unavailable.
        const saved = await api.loadEditorSettings();
        if (saved && typeof saved === "object" && !Array.isArray(saved)) {
          const savedSettings = saved as Partial<EditorSettings>;
          const normalized = normalizeEditorSettings(savedSettings);
          const needsSidebarBrowseObjectsMigration = typeof savedSettings.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion !== "number" || savedSettings.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion < SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION;
          if (needsSidebarBrowseObjectsMigration) {
            // Before this migration, a false value still preserved double-click browsing.
            normalized.sidebarBrowseObjectsOnDatabaseActivation = true;
            normalized.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion = SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION;
          }
          editorSettings.value = normalized;
          persistedAlwaysOnTopToolbarVisibility = normalized.toolbarItems.alwaysOnTop;
          persistedGlobalTimeoutScopes.value = {
            connect: typeof savedSettings.globalConnectTimeoutSecs === "number",
            query: typeof savedSettings.globalQueryTimeoutSecs === "number" || typeof (savedSettings as { queryTimeoutSecs?: unknown }).queryTimeoutSecs === "number",
          };
          const needsExecuteModeDefaultMigration = typeof savedSettings.executeModeDefaultVersion !== "number" || savedSettings.executeModeDefaultVersion < EXECUTE_MODE_CURRENT_DEFAULT_VERSION;
          const needsWelcomePageDefaultMigration = typeof savedSettings.welcomePageModeDefaultVersion !== "number" || savedSettings.welcomePageModeDefaultVersion < WELCOME_PAGE_DEFAULT_VERSION;
          const needsCompactTabTitleDefaultMigration = typeof savedSettings.compactTabTitleDefaultVersion !== "number" || savedSettings.compactTabTitleDefaultVersion < COMPACT_TAB_TITLE_DEFAULT_VERSION;
          const needsCompletionDelayDefaultMigration = typeof savedSettings.completionAutoActivationDelayDefaultVersion !== "number" || savedSettings.completionAutoActivationDelayDefaultVersion < COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION;
          const needsTabNavigationShortcutMigration = needsTabNavigationHistoryShortcutMigration(savedSettings.shortcuts);
          const savedNullText = (savedSettings.dataGridExtractorOptions as Partial<DataGridExtractorOptions> | undefined)?.dsv?.nullText;
          // v3 also resets a historically persisted includeDatabaseName=false (from v2), so
          // trigger the eager persist for that stale disk value even when the
          // v1 "NULL" marker is already migrated away.
          const savedSqlIncludeDatabaseName = (savedSettings.dataGridExtractorOptions as Partial<DataGridExtractorOptions> | undefined)?.sql?.includeDatabaseName;
          const needsDataGridExtractorOptionsMigration =
            (typeof savedSettings.dataGridExtractorOptionsMigrationVersion !== "number" || savedSettings.dataGridExtractorOptionsMigrationVersion < DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION) && (savedNullText === "NULL" || savedSqlIncludeDatabaseName === false);
          const needsDataGridVisibleCopyExtractorsMigration =
            (typeof savedSettings.dataGridVisibleCopyExtractorsMigrationVersion !== "number" || savedSettings.dataGridVisibleCopyExtractorsMigrationVersion < DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION) &&
            Array.isArray(savedSettings.dataGridVisibleCopyExtractors) &&
            savedSettings.dataGridVisibleCopyExtractors.length > 0;
          const savedUpdateDownloadSource = (saved as { updateDownloadSource?: unknown }).updateDownloadSource;
          const savedUpdateChannel = (saved as { updateChannel?: unknown }).updateChannel;
          if (
            savedUpdateDownloadSource === "atomgit" ||
            savedUpdateChannel !== normalizeUpdateChannel(savedUpdateChannel) ||
            needsExecuteModeDefaultMigration ||
            needsWelcomePageDefaultMigration ||
            needsCompactTabTitleDefaultMigration ||
            needsCompletionDelayDefaultMigration ||
            needsTabNavigationShortcutMigration ||
            needsSidebarBrowseObjectsMigration ||
            needsDataGridExtractorOptionsMigration ||
            needsDataGridVisibleCopyExtractorsMigration
          ) {
            // Persist one-time migrations so removed or unsafe defaults cannot reappear.
            await enqueueEditorSettingsSave().catch(() => {});
          }
          completeEditorSettingsInitialization();
          return;
        }

        const legacy = loadLegacyEditorSettings();
        if (legacy) {
          editorSettings.value = legacy;
          persistedAlwaysOnTopToolbarVisibility = legacy.toolbarItems.alwaysOnTop;
          try {
            await enqueueEditorSettingsSave();
            // Existing desktop users keep settings in localStorage; remove them only
            // after the async store has accepted the migrated value.
            clearLegacyEditorSettings();
          } catch {
            /* keep legacy values for a later migration attempt */
          }
        }
        completeEditorSettingsInitialization();
      })().finally(() => {
        initEditorSettingsPromise = null;
      });
    }
    await initEditorSettingsPromise;
  }

  async function initDesktopSettings() {
    if (isDesktopSettingsLoaded.value) return;
    desktopSettings.value = normalizeDesktopSettings(await api.loadDesktopSettings().catch(() => null));
    setDebugLoggingEnabled(desktopSettings.value.debug_logging_enabled);
    configureMetadataRuntimeCache(desktopSettings.value.metadata_cache_max_memory_mb);
    isDesktopSettingsLoaded.value = true;
  }

  function applySharedEditorSettings(raw: Partial<EditorSettings>) {
    const next = normalizeEditorSettings(raw);
    for (const key of pendingSharedSettingsFields.keys()) {
      (next as unknown as Record<string, unknown>)[key] = editorSettings.value[key];
    }
    editorSettings.value = next;
    persistedAlwaysOnTopToolbarVisibility = next.toolbarItems.alwaysOnTop;
  }

  function applySharedDesktopSettings(raw: DesktopSettings) {
    desktopSettings.value = normalizeDesktopSettings(raw);
    setDebugLoggingEnabled(desktopSettings.value.debug_logging_enabled);
    configureMetadataRuntimeCache(desktopSettings.value.metadata_cache_max_memory_mb);
  }

  async function updateDesktopSettings(partial: Partial<DesktopSettings>) {
    const previous = desktopSettings.value;
    const next = {
      ...desktopSettings.value,
      ...partial,
    };
    desktopSettings.value = normalizeDesktopSettings(next);
    setDebugLoggingEnabled(desktopSettings.value.debug_logging_enabled);
    configureMetadataRuntimeCache(desktopSettings.value.metadata_cache_max_memory_mb);
    try {
      await api.saveDesktopSettings(desktopSettings.value);
      await emitSharedSettingsChanged("dbx:desktop-settings-changed", desktopSettings.value);
    } catch (error) {
      desktopSettings.value = previous;
      setDebugLoggingEnabled(previous.debug_logging_enabled);
      configureMetadataRuntimeCache(previous.metadata_cache_max_memory_mb);
      throw error;
    }
  }

  async function initMcpGlobalPolicy(force = false) {
    if (isMcpGlobalPolicyLoaded.value && !force) return;
    mcpGlobalPolicy.value = normalizeMcpGlobalPolicy(await api.loadMcpGlobalPolicy());
    isMcpGlobalPolicyLoaded.value = true;
  }

  async function updateMcpGlobalPolicy(partial: Partial<Omit<McpGlobalPolicy, "configured">>) {
    const previous = mcpGlobalPolicy.value;
    const next = normalizeMcpGlobalPolicy({
      ...previous,
      ...partial,
      configured: true,
    });
    mcpGlobalPolicy.value = next;
    try {
      await api.saveMcpGlobalPolicy({
        readOnly: next.readOnly,
        allowDangerousSql: next.allowDangerousSql,
        promptHighRiskSql: next.promptHighRiskSql,
        ...(next.callConfirmation ? { callConfirmation: next.callConfirmation } : {}),
        allowedConnectionIds: next.allowedConnectionIds,
        allowedGroupIds: next.allowedGroupIds,
        allowedToolNames: next.allowedToolNames,
        connectionPolicies: next.connectionPolicies,
        groupPolicies: next.groupPolicies,
        queryTimeoutSecs: next.queryTimeoutSecs,
        pluginToolsMode: next.pluginToolsMode,
      });
    } catch (error) {
      mcpGlobalPolicy.value = previous;
      throw error;
    }
  }

  async function initDataMaskingPolicy(force = false) {
    if (isDataMaskingPolicyLoaded.value && !force) return;
    dataMaskingPolicy.value = normalizeDataMaskingPolicy(await api.loadDataMaskingPolicy());
    isDataMaskingPolicyLoaded.value = true;
  }

  async function updateDataMaskingPolicy(partial: Partial<DataMaskingPolicy>) {
    const previous = dataMaskingPolicy.value;
    const next = normalizeDataMaskingPolicy({
      ...previous,
      ...partial,
    });
    dataMaskingPolicy.value = next;
    try {
      await api.saveDataMaskingPolicy(next);
    } catch (error) {
      dataMaskingPolicy.value = previous;
      throw error;
    }
  }

  async function initAiConfigs(): Promise<void> {
    if (isAiConfigLoaded.value) return;
    if (!initAiConfigsPromise) {
      initAiConfigsPromise = loadAiConfigurationState().finally(() => {
        initAiConfigsPromise = null;
      });
    }
    await initAiConfigsPromise;
  }

  async function loadAiConfigurationState(): Promise<void> {
    // 尝试加载新格式
    const newConfigs = await api.loadAiConfigs();

    if (newConfigs.length > 0) {
      aiConfigs.value = newConfigs.map(normalizeAiConfigItem);
    } else {
      // 迁移旧格式
      aiConfigs.value = [];
      await migrateToMultiConfig();
    }

    const savedSelection = await api.loadAiChatSelection().catch(() => null);
    effortPreferences.value = (savedSelection?.effortPreferences ?? []).filter((preference) => aiConfigs.value.some((config) => config.id === preference.configId));
    defaultAiMode.value = savedSelection?.defaultMode ?? "ask";
    defaultAutoRouting.value = savedSelection?.defaultAutoRouting ?? false;
    restoreLastConversation.value = savedSelection?.restoreLastConversation ?? false;
    if (savedSelection?.includeQueryResult !== undefined) {
      includeQueryResult.value = Boolean(savedSelection.includeQueryResult);
    } else if (savedSelection?.excludeQueryResult !== undefined) {
      includeQueryResult.value = !savedSelection.excludeQueryResult;
    } else {
      includeQueryResult.value = false;
    }
    aiDefaultTemplatesByDbType.value = normalizeTemplateIdsByDbType(savedSelection?.defaultTemplatesByDbType);
    aiLastUsedTemplatesByDbType.value = normalizeTemplateIdsByDbType(savedSelection?.lastUsedTemplatesByDbType);

    const savedActive = savedSelection?.active;
    const savedConfig = savedActive ? aiConfigs.value.find((config) => config.id === savedActive.configId) : undefined;
    if (savedConfig && savedActive?.modelId.trim()) {
      activeModel.value = {
        configId: savedConfig.id,
        modelId: savedActive.modelId.trim(),
      };
    } else {
      const fallback = aiConfigs.value.find((config) => config.isDefault) || aiConfigs.value[0];
      activeModel.value = fallback?.model.trim() ? { configId: fallback.id, modelId: fallback.model.trim() } : null;
      if (activeModel.value) persistAiChatSelection();
    }

    isAiConfigLoaded.value = true;
  }

  async function reloadAiConfigs(): Promise<void> {
    isAiConfigLoaded.value = false;
    await initAiConfigs();
  }

  async function migrateToMultiConfig(): Promise<void> {
    const oldActiveConfig = await api.loadAiConfig().catch(() => null);
    const oldProviderConfigs = await api.loadAiProviderConfigs().catch(() => null);

    if (!oldActiveConfig && (!oldProviderConfigs || Object.keys(oldProviderConfigs).length === 0)) {
      return;
    }

    const newConfigs: AiConfigItem[] = [];
    const seenKeys = new Set<string>();

    if (oldActiveConfig) {
      const item = aiConfigToItem(normalizeAiConfig(oldActiveConfig), generateId(), oldActiveConfig.provider);
      item.isDefault = true;
      newConfigs.push(item);
      seenKeys.add(getConfigKey(oldActiveConfig));
    }

    if (oldProviderConfigs) {
      for (const [provider, config] of Object.entries(oldProviderConfigs)) {
        const key = getConfigKey(config);
        if (!seenKeys.has(key)) {
          const item = aiConfigToItem(normalizeAiConfig(config), generateId(), provider);
          item.isDefault = false;
          newConfigs.push(item);
          seenKeys.add(key);
        }
      }
    }

    if (newConfigs.length > 0) {
      await api.saveAiConfigs(newConfigs);
      aiConfigs.value = newConfigs;
    }
  }

  async function createAiConfig(config: AiConfigItem): Promise<void> {
    const normalized = normalizeAiConfigItem(config);
    await api.saveAiConfigItem(normalized);
    aiConfigs.value.push(normalized);
    if (aiConfigs.value.length === 1 && normalized.model.trim()) {
      activeModel.value = {
        configId: normalized.id,
        modelId: normalized.model,
      };
      persistAiChatSelection();
    }
  }

  async function updateAiConfigItem(id: string, config: Partial<AiConfigItem>): Promise<void> {
    const index = aiConfigs.value.findIndex((c) => c.id === id);
    if (index !== -1) {
      const previous = aiConfigs.value[index];
      const updated = normalizeAiConfigItem({ ...previous, ...config });
      await api.saveAiConfigItem(updated);
      aiConfigs.value[index] = updated;
      if (previous.provider !== updated.provider) {
        effortPreferences.value = effortPreferences.value.filter((preference) => preference.configId !== id);
        if (activeModel.value?.configId === id) activeModel.value = null;
        persistAiChatSelection();
      }
    }
  }

  async function deleteAiConfig(id: string): Promise<void> {
    await api.deleteAiConfig(id);
    aiConfigs.value = aiConfigs.value.filter((c) => c.id !== id);
    effortPreferences.value = effortPreferences.value.filter((preference) => preference.configId !== id);
    if (activeModel.value?.configId === id) {
      const fallback = aiConfigs.value.find((config) => config.isDefault) || aiConfigs.value[0];
      activeModel.value = fallback?.model.trim() ? { configId: fallback.id, modelId: fallback.model.trim() } : null;
    }
    persistAiChatSelection();
  }

  async function setDefaultAiConfig(id: string): Promise<void> {
    await api.setDefaultAiConfig(id);
    aiConfigs.value.forEach((c) => {
      c.isDefault = c.id === id;
    });
  }

  function updateActiveModel(model: { configId: string; modelId: string } | null) {
    activeModel.value = model ? { configId: model.configId, modelId: model.modelId.trim() } : null;
    persistAiChatSelection();
  }

  const activeEffort = computed<AiEffortSelection | null>(() => {
    const active = activeModel.value;
    if (!active) return null;
    return effortPreferences.value.find((preference) => preference.configId === active.configId && preference.modelId === active.modelId)?.selection ?? null;
  });

  function updateActiveEffort(selection: AiEffortSelection | null) {
    const active = activeModel.value;
    if (!active) return;
    effortPreferences.value = effortPreferences.value.filter((preference) => preference.configId !== active.configId || preference.modelId !== active.modelId);
    if (selection) {
      effortPreferences.value.push({
        configId: active.configId,
        modelId: active.modelId,
        selection,
      });
    }
    persistAiChatSelection();
  }

  function setDefaultAiMode(mode: AiAssistantMode) {
    if (mode === defaultAiMode.value) return;
    defaultAiMode.value = mode;
    persistAiChatSelection();
  }

  function setDefaultAutoRouting(value: boolean) {
    if (value === defaultAutoRouting.value) return;
    defaultAutoRouting.value = value;
    persistAiChatSelection();
  }

  function setRestoreLastConversation(value: boolean) {
    if (value === restoreLastConversation.value) return;
    restoreLastConversation.value = value;
    persistAiChatSelection();
  }

  function setIncludeQueryResult(value: boolean) {
    if (value === includeQueryResult.value) return;
    includeQueryResult.value = value;
    persistAiChatSelection();
  }

  function setExcludeQueryResult(value: boolean) {
    setIncludeQueryResult(!value);
  }

  /** Empty id list clears the db_type entry so unsetting a default is expressible. */
  function setDefaultTemplatesForDbType(dbType: string, templateIds: string[]) {
    if (!dbType) return;
    const next = { ...aiDefaultTemplatesByDbType.value };
    const cleaned = [...new Set(templateIds.map((id) => id.trim()).filter((id) => id !== ""))];
    if (cleaned.length === 0) delete next[dbType];
    else next[dbType] = cleaned;
    aiDefaultTemplatesByDbType.value = next;
    persistAiChatSelection();
  }

  /**
   * Called on send: a non-empty selection is remembered for the db_type, while
   * sending with every template deselected is an explicit choice that clears
   * the remembered selection — otherwise the stale entry would resurrect the
   * old templates the next time a panel opens.
   */
  function recordLastUsedTemplates(dbType: string, templateIds: string[]) {
    if (!dbType) return;
    if (templateIds.length === 0) {
      if (!(dbType in aiLastUsedTemplatesByDbType.value)) return;
      const next = { ...aiLastUsedTemplatesByDbType.value };
      delete next[dbType];
      aiLastUsedTemplatesByDbType.value = next;
      persistAiChatSelection();
      return;
    }
    aiLastUsedTemplatesByDbType.value = { ...aiLastUsedTemplatesByDbType.value, [dbType]: [...templateIds] };
    persistAiChatSelection();
  }

  function removeTemplateFromDefaultAndLastUsed(templateId: string) {
    const strip = (record: Record<string, string[]>): Record<string, string[]> => {
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const [dbType, ids] of Object.entries(record)) {
        const filtered = ids.filter((id) => id !== templateId);
        if (filtered.length !== ids.length) changed = true;
        if (filtered.length > 0) next[dbType] = filtered;
      }
      // Identity-preserving no-op lets the caller skip a needless persist.
      return changed ? next : record;
    };
    const nextDefaults = strip(aiDefaultTemplatesByDbType.value);
    const nextLastUsed = strip(aiLastUsedTemplatesByDbType.value);
    if (nextDefaults === aiDefaultTemplatesByDbType.value && nextLastUsed === aiLastUsedTemplatesByDbType.value) return;
    aiDefaultTemplatesByDbType.value = nextDefaults;
    aiLastUsedTemplatesByDbType.value = nextLastUsed;
    persistAiChatSelection();
  }

  function persistAiChatSelection() {
    pendingAiChatSelection = {
      version: 1,
      active: activeModel.value ? { ...activeModel.value } : undefined,
      effortPreferences: effortPreferences.value.map((preference) => ({
        ...preference,
        selection: { ...preference.selection },
      })),
      defaultMode: defaultAiMode.value,
      defaultAutoRouting: defaultAutoRouting.value,
      restoreLastConversation: restoreLastConversation.value,
      ...(includeQueryResult.value ? { includeQueryResult: true } : {}),
      // Match the backend's skip_serializing_if(empty): omit the per-db_type
      // records entirely while nothing is configured so the payload stays
      // identical to the pre-defaults format for users without template picks.
      ...(Object.keys(aiDefaultTemplatesByDbType.value).length > 0 ? { defaultTemplatesByDbType: aiDefaultTemplatesByDbType.value } : {}),
      ...(Object.keys(aiLastUsedTemplatesByDbType.value).length > 0 ? { lastUsedTemplatesByDbType: aiLastUsedTemplatesByDbType.value } : {}),
    };
    if (!aiChatSelectionSaveRunning) void flushAiChatSelection();
  }

  async function flushAiChatSelection() {
    aiChatSelectionSaveRunning = true;
    try {
      while (pendingAiChatSelection) {
        const selection = pendingAiChatSelection;
        pendingAiChatSelection = null;
        await api.saveAiChatSelection(selection).catch(() => {});
      }
    } finally {
      aiChatSelectionSaveRunning = false;
      if (pendingAiChatSelection) void flushAiChatSelection();
    }
  }

  const isConfigured = computed((): boolean => {
    if (!activeModel.value) return false;
    const config = aiConfigs.value.find((c) => c.id === activeModel.value!.configId);
    if (!config) return false;
    const requiresApiKey = aiConfigRequiresApiKey(config.provider, config.endpoint);
    if (
      config.provider === "codex-cli" ||
      config.provider === "claude-code-cli" ||
      config.provider === "pi-agent-cli" ||
      config.provider === "opencode-cli" ||
      config.provider === "cursor-cli" ||
      config.provider === "grok-cli" ||
      config.provider === "codebuddy-cli" ||
      config.provider === "qoder-cli"
    )
      return true;
    return !!config.endpoint && !!activeModel.value!.modelId && (!requiresApiKey || !!config.apiKey);
  });

  function applyEditorSettingsPatch(partial: Partial<EditorSettings>) {
    if (partial.fontFamily !== undefined) editorSettings.value.fontFamily = normalizeFontFamily(partial.fontFamily, DEFAULT_EDITOR_SETTINGS.fontFamily);
    if (partial.fontSize !== undefined) editorSettings.value.fontSize = partial.fontSize;
    if (partial.sqlLineHeight !== undefined) editorSettings.value.sqlLineHeight = normalizeSqlEditorLineHeight(partial.sqlLineHeight);
    if (partial.uiFontFamily !== undefined) editorSettings.value.uiFontFamily = normalizeProportionalFontFamily(partial.uiFontFamily, DEFAULT_EDITOR_SETTINGS.uiFontFamily);
    if (partial.aiFontFamily !== undefined) editorSettings.value.aiFontFamily = normalizeAiConversationFontFamily(partial.aiFontFamily);
    if (partial.aiFontSize !== undefined) editorSettings.value.aiFontSize = normalizeAiConversationFontSize(partial.aiFontSize);
    if (partial.uiScale !== undefined) editorSettings.value.uiScale = normalizeUiScale(partial.uiScale);
    if (partial.fontSmoothing !== undefined) editorSettings.value.fontSmoothing = partial.fontSmoothing === true;
    if (partial.backgroundImage !== undefined) editorSettings.value.backgroundImage = normalizeBackgroundImageSettings(partial.backgroundImage);
    if (partial.theme !== undefined) editorSettings.value.theme = partial.theme;
    if (partial.customThemeColors !== undefined) {
      editorSettings.value.customThemeColors = {
        ...editorSettings.value.customThemeColors,
        ...partial.customThemeColors,
      };
    }
    if (partial.customThemes !== undefined) {
      editorSettings.value.customThemes = Array.isArray(partial.customThemes) && partial.customThemes.length > 0 ? partial.customThemes : [...DEFAULT_CUSTOM_THEMES];
    }
    if (partial.activeCustomThemeId !== undefined) {
      editorSettings.value.activeCustomThemeId = partial.activeCustomThemeId;
    }
    if (partial.customThemes !== undefined || partial.activeCustomThemeId !== undefined) {
      const themes = editorSettings.value.customThemes;
      const activeId = editorSettings.value.activeCustomThemeId;
      const activeTheme = themes.find((t) => t.id === activeId) || themes[0];
      if (activeTheme) {
        editorSettings.value.customThemeColors = { ...activeTheme.colors };
        editorSettings.value.activeCustomThemeId = activeTheme.id;
      }
    }
    if (partial.executeMode !== undefined) editorSettings.value.executeMode = partial.executeMode;
    if (partial.executeAllOnBlankLine !== undefined) editorSettings.value.executeAllOnBlankLine = partial.executeAllOnBlankLine === true;
    if (partial.blockDangerousRedisCommands !== undefined) editorSettings.value.blockDangerousRedisCommands = partial.blockDangerousRedisCommands === true;
    if (partial.globalConnectTimeoutSecs !== undefined) editorSettings.value.globalConnectTimeoutSecs = normalizeGlobalConnectTimeoutSecs(partial.globalConnectTimeoutSecs);
    if (partial.connectTimeoutInheritConnectionIds !== undefined) {
      editorSettings.value.connectTimeoutInheritConnectionIds = normalizeInheritConnectionIds(partial.connectTimeoutInheritConnectionIds);
    }
    if (partial.globalQueryTimeoutSecs !== undefined) editorSettings.value.globalQueryTimeoutSecs = normalizeGlobalQueryTimeoutSecs(partial.globalQueryTimeoutSecs);
    if (partial.queryTimeoutInheritConnectionIds !== undefined) {
      editorSettings.value.queryTimeoutInheritConnectionIds = normalizeInheritConnectionIds(partial.queryTimeoutInheritConnectionIds);
    }
    if (partial.globalWriteTimeoutSecs !== undefined) editorSettings.value.globalWriteTimeoutSecs = normalizeGlobalWriteTimeoutSecs(partial.globalWriteTimeoutSecs);
    if (partial.writeTimeoutInheritConnectionIds !== undefined) {
      editorSettings.value.writeTimeoutInheritConnectionIds = normalizeInheritConnectionIds(partial.writeTimeoutInheritConnectionIds);
    }
    if (partial.globalIdleDisconnectSecs !== undefined) editorSettings.value.globalIdleDisconnectSecs = normalizeGlobalIdleDisconnectSecs(partial.globalIdleDisconnectSecs);
    if (partial.idleDisconnectInheritConnectionIds !== undefined) {
      editorSettings.value.idleDisconnectInheritConnectionIds = normalizeInheritConnectionIds(partial.idleDisconnectInheritConnectionIds);
    }
    if (partial.globalKeepaliveIntervalSecs !== undefined) editorSettings.value.globalKeepaliveIntervalSecs = normalizeGlobalKeepaliveIntervalSecs(partial.globalKeepaliveIntervalSecs);
    if (partial.keepaliveIntervalInheritConnectionIds !== undefined) {
      editorSettings.value.keepaliveIntervalInheritConnectionIds = normalizeInheritConnectionIds(partial.keepaliveIntervalInheritConnectionIds);
    }
    if (partial.timeoutInheritanceMigrationVersion !== undefined) editorSettings.value.timeoutInheritanceMigrationVersion = Math.max(0, Math.floor(partial.timeoutInheritanceMigrationVersion));
    if (partial.showExecutionTargetPicker !== undefined) editorSettings.value.showExecutionTargetPicker = partial.showExecutionTargetPicker;
    if (partial.showStatementRunButtons !== undefined) editorSettings.value.showStatementRunButtons = partial.showStatementRunButtons === true;
    if (partial.locateCursorOnGutterExecute !== undefined) editorSettings.value.locateCursorOnGutterExecute = partial.locateCursorOnGutterExecute === true;
    if (partial.notifySlowQueryCompletion !== undefined) editorSettings.value.notifySlowQueryCompletion = partial.notifySlowQueryCompletion === true;
    if (partial.showLineNumbers !== undefined) editorSettings.value.showLineNumbers = partial.showLineNumbers === true;
    if (partial.showStatementEndFoldMarkers !== undefined) editorSettings.value.showStatementEndFoldMarkers = partial.showStatementEndFoldMarkers === true;
    if (partial.showCurrentStatementFrame !== undefined) editorSettings.value.showCurrentStatementFrame = partial.showCurrentStatementFrame === true;
    if (partial.showInsertValueHints !== undefined) editorSettings.value.showInsertValueHints = partial.showInsertValueHints === true;
    if (partial.showConnectionGroupPath !== undefined) editorSettings.value.showConnectionGroupPath = partial.showConnectionGroupPath === true;
    if (partial.autoAliasTables !== undefined) editorSettings.value.autoAliasTables = partial.autoAliasTables;
    if (partial.preferredTableAlias !== undefined) editorSettings.value.preferredTableAlias = normalizePreferredTableAlias(partial.preferredTableAlias);
    if (partial.qualifyColumnCompletions !== undefined) editorSettings.value.qualifyColumnCompletions = partial.qualifyColumnCompletions === true;
    if (partial.batchColumnSelectionIncludeComments !== undefined) editorSettings.value.batchColumnSelectionIncludeComments = partial.batchColumnSelectionIncludeComments === true;
    if (partial.batchColumnSelectionEnabled !== undefined) editorSettings.value.batchColumnSelectionEnabled = partial.batchColumnSelectionEnabled === true;
    if (partial.tableCompletionSchemaQualification !== undefined) editorSettings.value.tableCompletionSchemaQualification = normalizeSqlTableCompletionSchemaQualification(partial.tableCompletionSchemaQualification);
    if (partial.insertSpaceAfterCompletion !== undefined) editorSettings.value.insertSpaceAfterCompletion = partial.insertSpaceAfterCompletion === true;
    if (partial.snippetCompletionSingleLine !== undefined) editorSettings.value.snippetCompletionSingleLine = partial.snippetCompletionSingleLine === true;
    if (partial.sqlServerSpaceConfirmsCompletion !== undefined) editorSettings.value.sqlServerSpaceConfirmsCompletion = partial.sqlServerSpaceConfirmsCompletion === true;
    if (partial.functionCompletionIncludeParams !== undefined) editorSettings.value.functionCompletionIncludeParams = partial.functionCompletionIncludeParams === true;
    if (partial.sequenceCompletionEnabled !== undefined) editorSettings.value.sequenceCompletionEnabled = partial.sequenceCompletionEnabled === true;
    if (partial.snippetTriggerKey !== undefined) editorSettings.value.snippetTriggerKey = partial.snippetTriggerKey === "space" || partial.snippetTriggerKey === "both" ? partial.snippetTriggerKey : "tab";
    if (partial.sortCompletionColumnsAlphabetically !== undefined) editorSettings.value.sortCompletionColumnsAlphabetically = partial.sortCompletionColumnsAlphabetically === true;
    if (partial.selectFirstCompletionOnOpen !== undefined) editorSettings.value.selectFirstCompletionOnOpen = partial.selectFirstCompletionOnOpen === true;
    if (partial.completionAutoActivationDelayMs !== undefined) {
      editorSettings.value.completionAutoActivationDelayMs = normalizeCompletionAutoActivationDelay(partial.completionAutoActivationDelayMs);
      // Stamping the current version marks this as a deliberate choice (see
      // COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION).
      editorSettings.value.completionAutoActivationDelayDefaultVersion = COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION;
    }
    if (partial.wordWrap !== undefined) editorSettings.value.wordWrap = partial.wordWrap;
    if (partial.showWhitespace !== undefined) editorSettings.value.showWhitespace = partial.showWhitespace === true;
    if (partial.tableDdlWordWrap !== undefined) editorSettings.value.tableDdlWordWrap = partial.tableDdlWordWrap === true;
    if (partial.includeDdlStorage !== undefined) editorSettings.value.includeDdlStorage = partial.includeDdlStorage === true;
    if (partial.compactDdlSql !== undefined) editorSettings.value.compactDdlSql = partial.compactDdlSql === true;
    if (partial.separateDdlIndexes !== undefined) editorSettings.value.separateDdlIndexes = partial.separateDdlIndexes === true;
    if (partial.includeDdlSchema !== undefined) editorSettings.value.includeDdlSchema = partial.includeDdlSchema === true;
    if (partial.ddlOpenMode !== undefined) editorSettings.value.ddlOpenMode = partial.ddlOpenMode === "tab" ? "tab" : "dialog";
    if (partial.ddlDisplayMode !== undefined) editorSettings.value.ddlDisplayMode = normalizeDdlDisplayMode(partial.ddlDisplayMode);
    if (partial.refreshDdlOnOpen !== undefined) editorSettings.value.refreshDdlOnOpen = partial.refreshDdlOnOpen === true;
    if (partial.vimModeEnabled !== undefined) editorSettings.value.vimModeEnabled = partial.vimModeEnabled === true;
    if (partial.caretBrowsingEnabled !== undefined) editorSettings.value.caretBrowsingEnabled = partial.caretBrowsingEnabled === true;
    if (partial.doubleClickStringSelectionMode !== undefined) editorSettings.value.doubleClickStringSelectionMode = normalizeDoubleClickStringSelectionMode(partial.doubleClickStringSelectionMode);
    if (partial.autoCloseBrackets !== undefined) editorSettings.value.autoCloseBrackets = partial.autoCloseBrackets === true;
    if (partial.restoreSqlFromSourcePasteEnabled !== undefined) editorSettings.value.restoreSqlFromSourcePasteEnabled = partial.restoreSqlFromSourcePasteEnabled === true;
    if (partial.sqlSemanticDiagnosticsMode !== undefined || partial.sqlSemanticDiagnosticsEnabled !== undefined) {
      const nextMode = normalizeSqlSemanticDiagnosticsMode(partial.sqlSemanticDiagnosticsMode, partial.sqlSemanticDiagnosticsEnabled);
      editorSettings.value.sqlSemanticDiagnosticsMode = nextMode;
      editorSettings.value.sqlSemanticDiagnosticsEnabled = sqlDiagnosticsPolicy(nextMode).active;
    }
    if (partial.confirmDangerousSqlExecution !== undefined) {
      editorSettings.value.confirmDangerousSqlExecution = partial.confirmDangerousSqlExecution;
      if (!partial.confirmDangerousSqlExecution) {
        editorSettings.value.blockDdlExecution = false;
      }
    }
    if (partial.blockDdlExecution !== undefined) {
      editorSettings.value.blockDdlExecution = editorSettings.value.confirmDangerousSqlExecution && partial.blockDdlExecution === true;
    }
    if (partial.confirmUnsavedSqlClose !== undefined) editorSettings.value.confirmUnsavedSqlClose = partial.confirmUnsavedSqlClose;
    if (partial.appCloseUnsavedTabsMode !== undefined) editorSettings.value.appCloseUnsavedTabsMode = normalizeAppCloseUnsavedTabsMode(partial.appCloseUnsavedTabsMode);
    if (partial.savedSqlOpenTargetMode !== undefined) editorSettings.value.savedSqlOpenTargetMode = partial.savedSqlOpenTargetMode === "current" ? "current" : "saved";
    if (partial.aiSqlApplyTargetMode !== undefined) editorSettings.value.aiSqlApplyTargetMode = normalizeAiSqlApplyTargetMode(partial.aiSqlApplyTargetMode, DEFAULT_EDITOR_SETTINGS.aiSqlApplyTargetMode);
    if (partial.welcomePageMode !== undefined) editorSettings.value.welcomePageMode = partial.welcomePageMode === "intro" || partial.welcomePageMode === "workspace" ? partial.welcomePageMode : DEFAULT_EDITOR_SETTINGS.welcomePageMode;
    if (partial.hideProcedureTabSignatures !== undefined) editorSettings.value.hideProcedureTabSignatures = partial.hideProcedureTabSignatures === true;
    if (partial.compactTabTitle !== undefined) {
      editorSettings.value.compactTabTitle = partial.compactTabTitle;
      // Stamping the current version marks this as a deliberate choice, so a
      // later default change must not overwrite it (see normalizeEditorSettings).
      editorSettings.value.compactTabTitleDefaultVersion = COMPACT_TAB_TITLE_DEFAULT_VERSION;
    }
    if (partial.crossWindowTabDragPreviewEnabled !== undefined) editorSettings.value.crossWindowTabDragPreviewEnabled = partial.crossWindowTabDragPreviewEnabled === true;
    if (partial.tabLayout !== undefined) editorSettings.value.tabLayout = normalizeTabLayout(partial.tabLayout);
    if (partial.tabWrapMaxRows !== undefined) editorSettings.value.tabWrapMaxRows = normalizeTabWrapMaxRows(partial.tabWrapMaxRows);
    if (partial.tabPlacement !== undefined) editorSettings.value.tabPlacement = normalizeTabPlacement(partial.tabPlacement);
    if (partial.queryResultsOnRight !== undefined) editorSettings.value.queryResultsOnRight = partial.queryResultsOnRight === true;
    if (partial.colorizeConnectionSidebar !== undefined) editorSettings.value.colorizeConnectionSidebar = partial.colorizeConnectionSidebar === true;
    if (partial.colorizeConnectionTabs !== undefined) editorSettings.value.colorizeConnectionTabs = partial.colorizeConnectionTabs === true;
    if (partial.colorizeConnectionTabsScope !== undefined) editorSettings.value.colorizeConnectionTabsScope = normalizeConnectionTabColorScope(partial.colorizeConnectionTabsScope);
    if (partial.tabGroupMode !== undefined) editorSettings.value.tabGroupMode = normalizeTabGroupMode(partial.tabGroupMode);
    if (partial.tabGroupCustomizations !== undefined) editorSettings.value.tabGroupCustomizations = normalizeTabGroupCustomizations(partial.tabGroupCustomizations);
    if (partial.tabGroupOrders !== undefined) editorSettings.value.tabGroupOrders = normalizeTabGroupOrders(partial.tabGroupOrders);
    if (partial.tabSortMode !== undefined) editorSettings.value.tabSortMode = normalizeTabSortMode(partial.tabSortMode);
    if (partial.tabMaxWidth !== undefined) editorSettings.value.tabMaxWidth = normalizeTabMaxWidth(partial.tabMaxWidth);
    if (partial.tabDoubleClickAction !== undefined) editorSettings.value.tabDoubleClickAction = normalizeTabDoubleClickAction(partial.tabDoubleClickAction);
    if (partial.tabGroupRows !== undefined) editorSettings.value.tabGroupRows = normalizeTabGroupRows(partial.tabGroupRows);
    if (partial.mainWindowTitle !== undefined) editorSettings.value.mainWindowTitle = normalizeMainWindowTitle(partial.mainWindowTitle);
    if (partial.tabGroupFollowsSidebar !== undefined) editorSettings.value.tabGroupFollowsSidebar = partial.tabGroupFollowsSidebar === true;
    if (partial.allowSmallMainWindow !== undefined) editorSettings.value.allowSmallMainWindow = partial.allowSmallMainWindow === true;
    if (partial.appLayout !== undefined) editorSettings.value.appLayout = partial.appLayout;
    if (partial.webLogoPosition !== undefined) editorSettings.value.webLogoPosition = normalizeWebLogoPosition(partial.webLogoPosition);
    if (partial.windowControlsStyle !== undefined) editorSettings.value.windowControlsStyle = normalizeWindowControlsStyle(partial.windowControlsStyle);
    if (partial.pageSize !== undefined) editorSettings.value.pageSize = normalizeResultPageSize(partial.pageSize);
    if (partial.tableOpenPageSize !== undefined) editorSettings.value.tableOpenPageSize = normalizeResultPageSize(partial.tableOpenPageSize, DEFAULT_EDITOR_SETTINGS.tableOpenPageSize);
    if (partial.tableOpenSortMode !== undefined) editorSettings.value.tableOpenSortMode = partial.tableOpenSortMode === "database" || partial.tableOpenSortMode === "local" ? partial.tableOpenSortMode : "none";
    if (partial.tableDatabaseSortDirection !== undefined) editorSettings.value.tableDatabaseSortDirection = partial.tableDatabaseSortDirection === "desc" ? "desc" : "asc";
    if (partial.tableLocalSortDirection !== undefined) editorSettings.value.tableLocalSortDirection = partial.tableLocalSortDirection === "desc" ? "desc" : "asc";
    if (partial.queryResultMaxRowsEnabled !== undefined) editorSettings.value.queryResultMaxRowsEnabled = Boolean(partial.queryResultMaxRowsEnabled);
    if (partial.queryResultMaxRows !== undefined) editorSettings.value.queryResultMaxRows = normalizeQueryResultMaxRows(partial.queryResultMaxRows, editorSettings.value.queryResultMaxRows);
    if (partial.externalSqlEditorMaxMb !== undefined) editorSettings.value.externalSqlEditorMaxMb = normalizeExternalSqlEditorMaxMb(partial.externalSqlEditorMaxMb);
    if (partial.infiniteScroll !== undefined) editorSettings.value.infiniteScroll = partial.infiniteScroll;
    if (partial.infiniteScrollMaxRows !== undefined)
      editorSettings.value.infiniteScrollMaxRows = typeof partial.infiniteScrollMaxRows === "number" && partial.infiniteScrollMaxRows >= 1000 && partial.infiniteScrollMaxRows <= 50000 ? Math.round(partial.infiniteScrollMaxRows) : DEFAULT_EDITOR_SETTINGS.infiniteScrollMaxRows;
    if (partial.regexMaxMatchCount !== undefined)
      editorSettings.value.regexMaxMatchCount =
        typeof partial.regexMaxMatchCount === "number" && Number.isFinite(partial.regexMaxMatchCount) && partial.regexMaxMatchCount >= 100 && partial.regexMaxMatchCount <= 10000 ? Math.round(partial.regexMaxMatchCount) : DEFAULT_EDITOR_SETTINGS.regexMaxMatchCount;
    if (partial.autoCalculateTotalRows !== undefined) editorSettings.value.autoCalculateTotalRows = partial.autoCalculateTotalRows === true;
    if (partial.mongoViewMode !== undefined) editorSettings.value.mongoViewMode = partial.mongoViewMode;
    if (partial.showColumnCommentsInHeader !== undefined) editorSettings.value.showColumnCommentsInHeader = partial.showColumnCommentsInHeader;
    if (partial.dataGridColumnCommentsInInfoArea !== undefined) editorSettings.value.dataGridColumnCommentsInInfoArea = partial.dataGridColumnCommentsInInfoArea;
    if (partial.showColumnTypesInHeader !== undefined) editorSettings.value.showColumnTypesInHeader = partial.showColumnTypesInHeader;
    if (partial.showColumnHeaderTooltips !== undefined) editorSettings.value.showColumnHeaderTooltips = partial.showColumnHeaderTooltips;
    if (partial.showResultSourceDatabase !== undefined) editorSettings.value.showResultSourceDatabase = partial.showResultSourceDatabase;
    if (partial.dataGridSelectionSummaryMetric !== undefined) editorSettings.value.dataGridSelectionSummaryMetric = normalizeDataGridSelectionSummaryMetric(partial.dataGridSelectionSummaryMetric);
    if (partial.showDataGridStatusSql !== undefined) editorSettings.value.showDataGridStatusSql = partial.showDataGridStatusSql !== false;
    if (partial.dataGridExportInToolbar !== undefined) editorSettings.value.dataGridExportInToolbar = partial.dataGridExportInToolbar === true;
    if (partial.dataGridLoadAllInToolbar !== undefined) editorSettings.value.dataGridLoadAllInToolbar = partial.dataGridLoadAllInToolbar === true;
    if (partial.showSaveResult !== undefined) editorSettings.value.showSaveResult = partial.showSaveResult !== false;
    if (partial.warnIncompleteExport !== undefined) editorSettings.value.warnIncompleteExport = partial.warnIncompleteExport !== false;
    if (partial.defaultExportMode !== undefined) editorSettings.value.defaultExportMode = partial.defaultExportMode === "queued" ? "queued" : "immediate";
    if (partial.dataGridHideToolbarLabels !== undefined) editorSettings.value.dataGridHideToolbarLabels = partial.dataGridHideToolbarLabels === true;
    if (partial.oracleOciNlsLang !== undefined) editorSettings.value.oracleOciNlsLang = partial.oracleOciNlsLang.trim();
    if (partial.oracleOciTnsAdmin !== undefined) editorSettings.value.oracleOciTnsAdmin = partial.oracleOciTnsAdmin.trim();
    if (partial.oracleOciClientPath !== undefined) editorSettings.value.oracleOciClientPath = partial.oracleOciClientPath.trim();
    if (partial.damengClientBinDir !== undefined) editorSettings.value.damengClientBinDir = partial.damengClientBinDir.trim();
    if (partial.resultTabNamingMode !== undefined) editorSettings.value.resultTabNamingMode = normalizeResultTabNamingMode(partial.resultTabNamingMode);
    if (partial.resultTabPreferComments !== undefined) editorSettings.value.resultTabPreferComments = partial.resultTabPreferComments !== false;
    if (partial.dataGridShowTransposeFieldMetadata !== undefined) editorSettings.value.dataGridShowTransposeFieldMetadata = partial.dataGridShowTransposeFieldMetadata === true;
    if (partial.dataGridTransposeMetadataInInfoColumn !== undefined) editorSettings.value.dataGridTransposeMetadataInInfoColumn = partial.dataGridTransposeMetadataInInfoColumn === true;
    if (partial.colorizeDataGridCellTypes !== undefined) editorSettings.value.colorizeDataGridCellTypes = partial.colorizeDataGridCellTypes === true;
    if (partial.dataGridTypeColorSchemes !== undefined) {
      editorSettings.value.dataGridTypeColorSchemes = normalizeDataGridTypeColorSchemes(partial.dataGridTypeColorSchemes);
      // Dropping the scheme the grid is painting with has to fall back to the theme defaults.
      editorSettings.value.activeDataGridTypeColorSchemeId = normalizeActiveDataGridTypeColorSchemeId(editorSettings.value.dataGridTypeColorSchemes, editorSettings.value.activeDataGridTypeColorSchemeId);
    }
    if (partial.activeDataGridTypeColorSchemeId !== undefined) {
      editorSettings.value.activeDataGridTypeColorSchemeId = normalizeActiveDataGridTypeColorSchemeId(editorSettings.value.dataGridTypeColorSchemes, partial.activeDataGridTypeColorSchemeId);
    }
    if (partial.dataGridTypeColorSchemes !== undefined || partial.dataGridThemeTypeColorSchemeIds !== undefined) {
      editorSettings.value.dataGridThemeTypeColorSchemeIds = normalizeDataGridThemeTypeColorSchemeIds(editorSettings.value.dataGridTypeColorSchemes, partial.dataGridThemeTypeColorSchemeIds ?? editorSettings.value.dataGridThemeTypeColorSchemeIds);
    }
    if (partial.showIndexIndicatorsInHeader !== undefined) editorSettings.value.showIndexIndicatorsInHeader = partial.showIndexIndicatorsInHeader;
    if (partial.compactColumnHeaderActions !== undefined) editorSettings.value.compactColumnHeaderActions = partial.compactColumnHeaderActions;
    if (partial.queryResultHeaderClickOpensFilter !== undefined) editorSettings.value.queryResultHeaderClickOpensFilter = partial.queryResultHeaderClickOpensFilter === true;
    if (partial.hideColumnHeaderActions !== undefined) editorSettings.value.hideColumnHeaderActions = partial.hideColumnHeaderActions === true;
    if (partial.columnWidthDensity !== undefined) editorSettings.value.columnWidthDensity = normalizeColumnWidthDensity(partial.columnWidthDensity);
    if (partial.dataGridColumnWidthMode !== undefined) editorSettings.value.dataGridColumnWidthMode = normalizeDataGridColumnWidthMode(partial.dataGridColumnWidthMode);
    if (partial.dataGridQuickEntry !== undefined) editorSettings.value.dataGridQuickEntry = partial.dataGridQuickEntry;
    if (partial.dataGridFilterEditorView !== undefined) editorSettings.value.dataGridFilterEditorView = normalizeDataGridFilterEditorView(partial.dataGridFilterEditorView);
    if (partial.dataGridToolbarLayout !== undefined) editorSettings.value.dataGridToolbarLayout = normalizeDataGridToolbarLayout(partial.dataGridToolbarLayout);
    if (partial.dataGridKeepFilterEditorExpanded !== undefined) editorSettings.value.dataGridKeepFilterEditorExpanded = partial.dataGridKeepFilterEditorExpanded === true;
    if (partial.dataGridTextFilterPanelHeight !== undefined) editorSettings.value.dataGridTextFilterPanelHeight = normalizeDataGridTextFilterPanelHeight(partial.dataGridTextFilterPanelHeight);
    if (partial.dataGridOrderByVisible !== undefined) editorSettings.value.dataGridOrderByVisible = partial.dataGridOrderByVisible !== false;
    if (partial.dataGridWhereRatio !== undefined)
      editorSettings.value.dataGridWhereRatio = typeof partial.dataGridWhereRatio === "number" && Number.isFinite(partial.dataGridWhereRatio) && partial.dataGridWhereRatio >= 0.2 && partial.dataGridWhereRatio <= 0.85 ? partial.dataGridWhereRatio : DEFAULT_EDITOR_SETTINGS.dataGridWhereRatio;
    if (partial.localFilterPopoverWidth !== undefined) editorSettings.value.localFilterPopoverWidth = normalizeDrawerWidth(partial.localFilterPopoverWidth, 240, DEFAULT_EDITOR_SETTINGS.localFilterPopoverWidth);
    if (partial.dataGridRenderMode !== undefined) editorSettings.value.dataGridRenderMode = normalizeDataGridRenderMode(partial.dataGridRenderMode);
    if (partial.dataGridSearchMode !== undefined) editorSettings.value.dataGridSearchMode = normalizeDataGridSearchMode(partial.dataGridSearchMode);
    if (partial.dataGridRowNumberMode !== undefined) editorSettings.value.dataGridRowNumberMode = normalizeDataGridRowNumberMode(partial.dataGridRowNumberMode);
    if (partial.dataGridCopyExtractor !== undefined) editorSettings.value.dataGridCopyExtractor = normalizeDataGridCopyPreference(partial.dataGridCopyExtractor);
    if (partial.dataGridSmartSingleColumnFormat !== undefined) editorSettings.value.dataGridSmartSingleColumnFormat = normalizeDataGridSmartSingleColumnFormat(partial.dataGridSmartSingleColumnFormat);
    if (partial.dataGridSmartMultiColumnFormat !== undefined) editorSettings.value.dataGridSmartMultiColumnFormat = normalizeDataGridSmartMultiColumnFormat(partial.dataGridSmartMultiColumnFormat);
    if (partial.dataGridExtractorOptions !== undefined) editorSettings.value.dataGridExtractorOptions = normalizeDataGridExtractorOptions(partial.dataGridExtractorOptions);
    if (partial.dataGridVisibleCopyExtractors !== undefined) editorSettings.value.dataGridVisibleCopyExtractors = normalizeVisibleDataGridCopyExtractors(partial.dataGridVisibleCopyExtractors);
    if (partial.dataGridVisibleCopyExtractorsMigrationVersion !== undefined) editorSettings.value.dataGridVisibleCopyExtractorsMigrationVersion = DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION;
    if (partial.dataGridExtractorOptionsMigrationVersion !== undefined) editorSettings.value.dataGridExtractorOptionsMigrationVersion = DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION;
    if (partial.resultRunDisplayMode !== undefined) editorSettings.value.resultRunDisplayMode = normalizeResultRunDisplayMode(partial.resultRunDisplayMode);
    if (partial.showQueryResultDdlButton !== undefined) editorSettings.value.showQueryResultDdlButton = partial.showQueryResultDdlButton !== false;
    if (partial.defaultAutoKeepResults !== undefined) editorSettings.value.defaultAutoKeepResults = partial.defaultAutoKeepResults === true;
    if (partial.pinResultTabOnClick !== undefined) editorSettings.value.pinResultTabOnClick = partial.pinResultTabOnClick !== false;
    if (partial.nonTabularOutput !== undefined) editorSettings.value.nonTabularOutput = normalizeNonTabularOutput(partial.nonTabularOutput);
    if (partial.multiStatementDefaultView !== undefined) editorSettings.value.multiStatementDefaultView = normalizeMultiStatementDefaultView(partial.multiStatementDefaultView);
    if (partial.defaultExplainView !== undefined) editorSettings.value.defaultExplainView = normalizeDefaultExplainView(partial.defaultExplainView);
    if (partial.dataGridAutoTransposeSingleRow !== undefined) editorSettings.value.dataGridAutoTransposeSingleRow = partial.dataGridAutoTransposeSingleRow === true;
    if (partial.dataGridAutoLoadTableText !== undefined) editorSettings.value.dataGridAutoLoadTableText = partial.dataGridAutoLoadTableText === true;
    if (partial.dataGridCellDetailButtonVisible !== undefined) editorSettings.value.dataGridCellDetailButtonVisible = typeof partial.dataGridCellDetailButtonVisible === "boolean" ? partial.dataGridCellDetailButtonVisible : DEFAULT_EDITOR_SETTINGS.dataGridCellDetailButtonVisible;
    if (partial.dataGridCellDetailDialogDefault !== undefined) editorSettings.value.dataGridCellDetailDialogDefault = partial.dataGridCellDetailDialogDefault === true;
    if (partial.dataGridSqlPreviewDialogDefault !== undefined) editorSettings.value.dataGridSqlPreviewDialogDefault = partial.dataGridSqlPreviewDialogDefault === true;
    if (partial.dataGridCrosshairHighlight !== undefined) editorSettings.value.dataGridCrosshairHighlight = typeof partial.dataGridCrosshairHighlight === "boolean" ? partial.dataGridCrosshairHighlight : DEFAULT_EDITOR_SETTINGS.dataGridCrosshairHighlight;
    if (partial.dataGridCrosshairRowBg !== undefined) editorSettings.value.dataGridCrosshairRowBg = typeof partial.dataGridCrosshairRowBg === "string" ? partial.dataGridCrosshairRowBg.trim() : DEFAULT_EDITOR_SETTINGS.dataGridCrosshairRowBg;
    if (partial.dataGridCrosshairColBg !== undefined) editorSettings.value.dataGridCrosshairColBg = typeof partial.dataGridCrosshairColBg === "string" ? partial.dataGridCrosshairColBg.trim() : DEFAULT_EDITOR_SETTINGS.dataGridCrosshairColBg;
    if (partial.dataGridPrimaryKeyColumnColorEnabled !== undefined)
      editorSettings.value.dataGridPrimaryKeyColumnColorEnabled = typeof partial.dataGridPrimaryKeyColumnColorEnabled === "boolean" ? partial.dataGridPrimaryKeyColumnColorEnabled : DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColorEnabled;
    if (partial.dataGridPrimaryKeyColumnColor !== undefined) editorSettings.value.dataGridPrimaryKeyColumnColor = typeof partial.dataGridPrimaryKeyColumnColor === "string" ? partial.dataGridPrimaryKeyColumnColor.trim() : DEFAULT_EDITOR_SETTINGS.dataGridPrimaryKeyColumnColor;
    if (partial.dataGridNotNullColumnColorEnabled !== undefined) editorSettings.value.dataGridNotNullColumnColorEnabled = typeof partial.dataGridNotNullColumnColorEnabled === "boolean" ? partial.dataGridNotNullColumnColorEnabled : DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColorEnabled;
    if (partial.dataGridNotNullColumnColor !== undefined) editorSettings.value.dataGridNotNullColumnColor = typeof partial.dataGridNotNullColumnColor === "string" ? partial.dataGridNotNullColumnColor.trim() : DEFAULT_EDITOR_SETTINGS.dataGridNotNullColumnColor;
    if (isDataGridRowPadding(partial.dataGridRowPadding)) editorSettings.value.dataGridRowPadding = partial.dataGridRowPadding;
    if (partial.dataGridConnectionColors !== undefined) editorSettings.value.dataGridConnectionColors = typeof partial.dataGridConnectionColors === "boolean" ? partial.dataGridConnectionColors : DEFAULT_EDITOR_SETTINGS.dataGridConnectionColors;
    if (partial.dataGridStripedRows !== undefined) editorSettings.value.dataGridStripedRows = typeof partial.dataGridStripedRows === "boolean" ? partial.dataGridStripedRows : DEFAULT_EDITOR_SETTINGS.dataGridStripedRows;
    if (partial.dataGridZebraRowBg !== undefined) editorSettings.value.dataGridZebraRowBg = typeof partial.dataGridZebraRowBg === "string" ? partial.dataGridZebraRowBg.trim() : DEFAULT_EDITOR_SETTINGS.dataGridZebraRowBg;
    if (partial.dataGridResultBackground !== undefined) editorSettings.value.dataGridResultBackground = normalizeDataGridResultBackground(partial.dataGridResultBackground);
    if (partial.dataGridMultiRowTranspose !== undefined) editorSettings.value.dataGridMultiRowTranspose = partial.dataGridMultiRowTranspose === true;
    if (partial.dataGridHideNullColumns !== undefined) editorSettings.value.dataGridHideNullColumns = partial.dataGridHideNullColumns === true;
    if (partial.dataGridHideEmptyColumns !== undefined) editorSettings.value.dataGridHideEmptyColumns = partial.dataGridHideEmptyColumns === true;
    if (partial.dataGridFreezeFirstColumn !== undefined) editorSettings.value.dataGridFreezeFirstColumn = partial.dataGridFreezeFirstColumn === true;
    if (partial.dataGridConfirmColumnHeaderReorder !== undefined) editorSettings.value.dataGridConfirmColumnHeaderReorder = partial.dataGridConfirmColumnHeaderReorder === true;
    if (partial.dataGridBooleanValueStyle !== undefined) editorSettings.value.dataGridBooleanValueStyle = normalizeDataGridBooleanValueStyle(partial.dataGridBooleanValueStyle);
    if (partial.dataGridBooleanDisplayMode !== undefined) editorSettings.value.dataGridBooleanDisplayMode = partial.dataGridBooleanDisplayMode === "dropdown" ? "dropdown" : "checkbox";
    if (partial.numericColumnRightAlign !== undefined) editorSettings.value.numericColumnRightAlign = partial.numericColumnRightAlign === true;
    if (partial.tableFontFamily !== undefined) editorSettings.value.tableFontFamily = normalizeProportionalFontFamily(partial.tableFontFamily, DEFAULT_EDITOR_SETTINGS.tableFontFamily);
    if (partial.tableFontSize !== undefined) editorSettings.value.tableFontSize = normalizeTableFontSize(partial.tableFontSize);
    if (partial.structureEditorDensity !== undefined) editorSettings.value.structureEditorDensity = normalizeStructureEditorDensity(partial.structureEditorDensity);
    if (partial.tableInfoActiveTab !== undefined) editorSettings.value.tableInfoActiveTab = normalizeTableInfoTab(partial.tableInfoActiveTab);
    if (partial.tableInfoDrawerPinned !== undefined) editorSettings.value.tableInfoDrawerPinned = partial.tableInfoDrawerPinned === true;
    if (partial.tableInfoDrawerWidth !== undefined) editorSettings.value.tableInfoDrawerWidth = normalizeDrawerWidth(partial.tableInfoDrawerWidth, 240, DEFAULT_EDITOR_SETTINGS.tableInfoDrawerWidth);
    if (partial.goToColumnPanelPinned !== undefined) editorSettings.value.goToColumnPanelPinned = partial.goToColumnPanelPinned === true;
    if (partial.cellDetailDrawerWidth !== undefined) editorSettings.value.cellDetailDrawerWidth = normalizeDrawerWidth(partial.cellDetailDrawerWidth, 260, DEFAULT_EDITOR_SETTINGS.cellDetailDrawerWidth);
    if (partial.cellDetailPanelLayout !== undefined) editorSettings.value.cellDetailPanelLayout = normalizeCellDetailPanelLayout(partial.cellDetailPanelLayout);
    if (partial.cellDetailJsonFormatted !== undefined) editorSettings.value.cellDetailJsonFormatted = partial.cellDetailJsonFormatted === true;
    if (partial.cellDetailMetadataCollapsed !== undefined) editorSettings.value.cellDetailMetadataCollapsed = partial.cellDetailMetadataCollapsed === true;
    if (partial.shortcuts !== undefined) editorSettings.value.shortcuts = normalizeShortcutSettings(partial.shortcuts);
    if (partial.sqlFormatter !== undefined) editorSettings.value.sqlFormatter = normalizeSqlFormatterSettings(partial.sqlFormatter);
    if (partial.sidebarActivation !== undefined) editorSettings.value.sidebarActivation = partial.sidebarActivation;
    if (partial.sidebarColumnDoubleClickAction !== undefined) editorSettings.value.sidebarColumnDoubleClickAction = partial.sidebarColumnDoubleClickAction === "query" ? "query" : "structure";
    if (partial.cellMenuPreferences !== undefined) editorSettings.value.cellMenuPreferences = normalizeCellMenuPreferences(partial.cellMenuPreferences);
    if (partial.tabMenuPreferences !== undefined) editorSettings.value.tabMenuPreferences = normalizeTabMenuPreferences(partial.tabMenuPreferences);
    if (partial.sidebarMenuLayout !== undefined) editorSettings.value.sidebarMenuLayout = partial.sidebarMenuLayout === "full" ? "full" : "grouped";
    if (partial.sidebarMenuPinnedActions !== undefined) editorSettings.value.sidebarMenuPinnedActions = normalizeSidebarMenuPinnedActions(partial.sidebarMenuPinnedActions);
    if (partial.sidebarMenuHiddenPrimaryActions !== undefined) editorSettings.value.sidebarMenuHiddenPrimaryActions = normalizeSidebarMenuPinnedActions(partial.sidebarMenuHiddenPrimaryActions);
    if (partial.sidebarMenuOrder !== undefined) editorSettings.value.sidebarMenuOrder = normalizeSidebarMenuOrder(partial.sidebarMenuOrder);
    if (partial.sidebarConnectionSortMode !== undefined) editorSettings.value.sidebarConnectionSortMode = normalizeConnectionListSortMode(partial.sidebarConnectionSortMode);
    if (partial.sidebarSearchMatchMode !== undefined) editorSettings.value.sidebarSearchMatchMode = partial.sidebarSearchMatchMode === "contains" || partial.sidebarSearchMatchMode === "exact" ? partial.sidebarSearchMatchMode : "fuzzy";
    if (partial.sidebarObjectDisplay !== undefined) editorSettings.value.sidebarObjectDisplay = partial.sidebarObjectDisplay;
    if (partial.sidebarSimpleHideIndexes !== undefined) editorSettings.value.sidebarSimpleHideIndexes = partial.sidebarSimpleHideIndexes === true;
    if (partial.routineSourceOpenMode !== undefined) editorSettings.value.routineSourceOpenMode = partial.routineSourceOpenMode;
    if (partial.sidebarTableSearchEnabled !== undefined) editorSettings.value.sidebarTableSearchEnabled = partial.sidebarTableSearchEnabled;
    if (partial.sidebarTableSearchLocal !== undefined) editorSettings.value.sidebarTableSearchLocal = partial.sidebarTableSearchLocal;
    if (partial.sidebarGlobalSearchLocal !== undefined) editorSettings.value.sidebarGlobalSearchLocal = partial.sidebarGlobalSearchLocal;
    if (partial.sidebarSearchOpenedDatabasesOnly !== undefined) editorSettings.value.sidebarSearchOpenedDatabasesOnly = partial.sidebarSearchOpenedDatabasesOnly;
    if (partial.searchHistoryEnabled !== undefined) editorSettings.value.searchHistoryEnabled = partial.searchHistoryEnabled === true;
    if (partial.autoSelectActiveSidebarNode !== undefined) editorSettings.value.autoSelectActiveSidebarNode = partial.autoSelectActiveSidebarNode;
    if (partial.sidebarPinDefaultDatabase !== undefined) editorSettings.value.sidebarPinDefaultDatabase = partial.sidebarPinDefaultDatabase === true;
    if (partial.sidebarBrowseObjectsOnDatabaseActivation !== undefined) editorSettings.value.sidebarBrowseObjectsOnDatabaseActivation = partial.sidebarBrowseObjectsOnDatabaseActivation === true;
    if (partial.sidebarAutoExpandOnDatabaseActivation !== undefined) editorSettings.value.sidebarAutoExpandOnDatabaseActivation = partial.sidebarAutoExpandOnDatabaseActivation === true;
    if (partial.sidebarPreloadSqlServerLinkedServers !== undefined) editorSettings.value.sidebarPreloadSqlServerLinkedServers = partial.sidebarPreloadSqlServerLinkedServers !== false;
    if (partial.sidebarTableDoubleClickAction !== undefined) editorSettings.value.sidebarTableDoubleClickAction = normalizeSidebarTableDoubleClickAction(partial.sidebarTableDoubleClickAction);
    if (partial.openQueryOnConnectionOpen !== undefined) editorSettings.value.openQueryOnConnectionOpen = partial.openQueryOnConnectionOpen === true;
    if (partial.openTabsRestoreMode !== undefined) editorSettings.value.openTabsRestoreMode = normalizeOpenTabsRestoreMode(partial.openTabsRestoreMode);
    if (partial.autoReloadRestoredDataTabsOnOpen !== undefined) editorSettings.value.autoReloadRestoredDataTabsOnOpen = partial.autoReloadRestoredDataTabsOnOpen === true;
    if (partial.disconnectTabHandlingMode !== undefined) editorSettings.value.disconnectTabHandlingMode = normalizeDisconnectTabHandlingMode(partial.disconnectTabHandlingMode);
    if (partial.disconnectConnectionsOnExit !== undefined) editorSettings.value.disconnectConnectionsOnExit = partial.disconnectConnectionsOnExit === true;
    if (partial.deleteConnectionTabHandlingMode !== undefined) editorSettings.value.deleteConnectionTabHandlingMode = normalizeDeleteConnectionTabHandlingMode(partial.deleteConnectionTabHandlingMode);
    if (partial.rememberConnectionDatabaseOnDelete !== undefined) editorSettings.value.rememberConnectionDatabaseOnDelete = partial.rememberConnectionDatabaseOnDelete === true;
    if (partial.rememberedConnectionDatabases !== undefined) editorSettings.value.rememberedConnectionDatabases = normalizeRememberedConnectionDatabases(partial.rememberedConnectionDatabases);
    if (partial.deepLinkConnectionConfirmMode !== undefined) editorSettings.value.deepLinkConnectionConfirmMode = normalizeDeepLinkConnectionConfirmMode(partial.deepLinkConnectionConfirmMode);
    if (partial.duplicateTabTitleMode !== undefined) editorSettings.value.duplicateTabTitleMode = normalizeDuplicateTabTitleMode(partial.duplicateTabTitleMode);
    if (partial.connectionTabTitleFormat !== undefined) editorSettings.value.connectionTabTitleFormat = normalizeConnectionTabTitleFormat(partial.connectionTabTitleFormat);
    if (partial.dataTabReuseMode !== undefined) editorSettings.value.dataTabReuseMode = normalizeDataTabReuseMode(partial.dataTabReuseMode);
    if (partial.openDataTabsNextToActive !== undefined) editorSettings.value.openDataTabsNextToActive = partial.openDataTabsNextToActive === true;
    if (partial.openTablesInDetachedWindow !== undefined) editorSettings.value.openTablesInDetachedWindow = partial.openTablesInDetachedWindow === true;
    if (partial.prefillNewQueryWithSelect !== undefined) editorSettings.value.prefillNewQueryWithSelect = partial.prefillNewQueryWithSelect;
    if (partial.generateSqlIncludeDatabaseName !== undefined) editorSettings.value.generateSqlIncludeDatabaseName = partial.generateSqlIncludeDatabaseName === true;
    if (partial.generateSqlQuoteIdentifiers !== undefined) editorSettings.value.generateSqlQuoteIdentifiers = partial.generateSqlQuoteIdentifiers === true;
    if (partial.formatSqlOnSqlFileSave !== undefined) editorSettings.value.formatSqlOnSqlFileSave = partial.formatSqlOnSqlFileSave === true;
    if (partial.updateNotificationsEnabled !== undefined) {
      editorSettings.value.updateNotificationsEnabled = partial.updateNotificationsEnabled;
      editorSettings.value.autoUpdateApp = partial.updateNotificationsEnabled;
      editorSettings.value.autoDownloadUpdates = partial.updateNotificationsEnabled;
    }
    if (partial.autoUpdateApp !== undefined) {
      editorSettings.value.autoUpdateApp = partial.autoUpdateApp;
      editorSettings.value.updateNotificationsEnabled = partial.autoUpdateApp;
      editorSettings.value.autoDownloadUpdates = partial.autoUpdateApp;
    }
    if (partial.autoDownloadUpdates !== undefined) {
      editorSettings.value.autoDownloadUpdates = partial.autoDownloadUpdates === true;
      editorSettings.value.autoUpdateApp = partial.autoDownloadUpdates === true;
      editorSettings.value.updateNotificationsEnabled = partial.autoDownloadUpdates === true;
    }
    if (partial.driverUpdateNotificationsEnabled !== undefined) editorSettings.value.driverUpdateNotificationsEnabled = partial.driverUpdateNotificationsEnabled === true;
    if (partial.autoUpdateDrivers !== undefined) editorSettings.value.autoUpdateDrivers = partial.autoUpdateDrivers;
    if (partial.autoUpdateJdbc !== undefined) editorSettings.value.autoUpdateJdbc = partial.autoUpdateJdbc;
    if (partial.autoUpdateMcp !== undefined) editorSettings.value.autoUpdateMcp = partial.autoUpdateMcp;
    if (partial.autoUpdatePlugins !== undefined) editorSettings.value.autoUpdatePlugins = partial.autoUpdatePlugins;
    if (partial.sidebarHiddenTablePrefixes !== undefined) editorSettings.value.sidebarHiddenTablePrefixes = normalizeSidebarHiddenTablePrefixes(partial.sidebarHiddenTablePrefixes);
    if (partial.sidebarCopyTableNameSeparator !== undefined) editorSettings.value.sidebarCopyTableNameSeparator = normalizeSidebarCopyTableNameSeparator(partial.sidebarCopyTableNameSeparator);
    if (partial.sidebarCopyTableNameIncludeSchema !== undefined) editorSettings.value.sidebarCopyTableNameIncludeSchema = partial.sidebarCopyTableNameIncludeSchema === true;
    if (partial.sidebarObjectInfoMode !== undefined) editorSettings.value.sidebarObjectInfoMode = normalizeSidebarObjectInfoMode(partial.sidebarObjectInfoMode);
    if (partial.sidebarShowConnectionNotes !== undefined) editorSettings.value.sidebarShowConnectionNotes = partial.sidebarShowConnectionNotes === true;
    if (partial.sidebarShowConnectionEndpoints !== undefined) editorSettings.value.sidebarShowConnectionEndpoints = partial.sidebarShowConnectionEndpoints === true;
    if (partial.sidebarShowGroupConnectionCounts !== undefined) editorSettings.value.sidebarShowGroupConnectionCounts = partial.sidebarShowGroupConnectionCounts === true;
    if (partial.sidebarEmacsNavigation !== undefined) editorSettings.value.sidebarEmacsNavigation = partial.sidebarEmacsNavigation === true;
    if (partial.sidebarShowPinnedObjects !== undefined) editorSettings.value.sidebarShowPinnedObjects = partial.sidebarShowPinnedObjects === true;
    if (partial.sidebarHoverEnabled !== undefined) editorSettings.value.sidebarHoverEnabled = partial.sidebarHoverEnabled === true;
    if (partial.sidebarHoverDelay !== undefined) editorSettings.value.sidebarHoverDelay = normalizeSidebarHoverDelay(partial.sidebarHoverDelay);
    if (partial.hoverTooltipDelayMs !== undefined) editorSettings.value.hoverTooltipDelayMs = normalizeHoverTooltipDelayMs(partial.hoverTooltipDelayMs);
    if (partial.sidebarShowTooltips !== undefined) editorSettings.value.sidebarShowTooltips = partial.sidebarShowTooltips;
    if (partial.sidebarAllowHorizontalScroll !== undefined) editorSettings.value.sidebarAllowHorizontalScroll = partial.sidebarAllowHorizontalScroll;
    if (partial.sidebarIndent !== undefined) editorSettings.value.sidebarIndent = normalizeSidebarIndent(partial.sidebarIndent);
    if (partial.sidebarFontSize !== undefined) editorSettings.value.sidebarFontSize = normalizeSidebarFontSize(partial.sidebarFontSize);
    if (partial.sidebarDensity !== undefined) editorSettings.value.sidebarDensity = normalizeSidebarDensity(partial.sidebarDensity);
    if (partial.sidebarConnectionIconStyle !== undefined) editorSettings.value.sidebarConnectionIconStyle = normalizeSidebarConnectionIconStyle(partial.sidebarConnectionIconStyle);
    if (partial.columnFormatters !== undefined) editorSettings.value.columnFormatters = partial.columnFormatters;
    if (partial.customColumnFormatters !== undefined) editorSettings.value.customColumnFormatters = partial.customColumnFormatters;
    if (partial.globalNumberGrouping !== undefined) editorSettings.value.globalNumberGrouping = partial.globalNumberGrouping === true;
    if (partial.globalDateTimeDisplayFormat !== undefined) editorSettings.value.globalDateTimeDisplayFormat = normalizeGlobalDateTimePattern(partial.globalDateTimeDisplayFormat);
    if (partial.globalDateTimeExportFormat !== undefined) editorSettings.value.globalDateTimeExportFormat = normalizeGlobalDateTimePattern(partial.globalDateTimeExportFormat);
    if (partial.globalDateTimeImportFormat !== undefined) editorSettings.value.globalDateTimeImportFormat = normalizeGlobalDateTimePattern(partial.globalDateTimeImportFormat);
    if (partial.snippets !== undefined) editorSettings.value.snippets = normalizeSqlSnippets(partial.snippets);
    if (partial.sqlShortcuts !== undefined) editorSettings.value.sqlShortcuts = normalizeSqlShortcuts(partial.sqlShortcuts);
    if (partial.modelGenerationTemplates !== undefined) editorSettings.value.modelGenerationTemplates = normalizeModelTemplates(partial.modelGenerationTemplates);
    if (partial.hideCommonColumns !== undefined) editorSettings.value.hideCommonColumns = partial.hideCommonColumns === true;
    if (partial.hiddenCommonColumnNames !== undefined) editorSettings.value.hiddenCommonColumnNames = normalizeHiddenCommonColumnNames(partial.hiddenCommonColumnNames);
    if (partial.tableColumnTemplateFields !== undefined) editorSettings.value.tableColumnTemplateFields = normalizeTableColumnTemplateFields(partial.tableColumnTemplateFields);
    if (partial.exportBatchSize !== undefined) editorSettings.value.exportBatchSize = Math.min(100000, Math.max(100, Math.round(partial.exportBatchSize)));
    if (partial.preferredExportPath !== undefined) editorSettings.value.preferredExportPath = typeof partial.preferredExportPath === "string" ? partial.preferredExportPath.trim() : "";
    if (partial.autoOpenExportFolder !== undefined) editorSettings.value.autoOpenExportFolder = partial.autoOpenExportFolder === true;
    if (partial.applyColumnFormattersOnExport !== undefined) editorSettings.value.applyColumnFormattersOnExport = partial.applyColumnFormattersOnExport === true;
    if (partial.csvWithoutBom !== undefined) editorSettings.value.csvWithoutBom = partial.csvWithoutBom === true;
    if (partial.csvLongIntegerAsText !== undefined) editorSettings.value.csvLongIntegerAsText = partial.csvLongIntegerAsText === true;
    if (partial.csvQuoteMode !== undefined) editorSettings.value.csvQuoteMode = normalizeCsvQuoteMode(partial.csvQuoteMode);
    if (partial.csvNullMode !== undefined) editorSettings.value.csvNullMode = normalizeCsvNullMode(partial.csvNullMode);
    if (partial.queryResultExportFileNameSource !== undefined) editorSettings.value.queryResultExportFileNameSource = normalizeQueryResultExportFileNameSource(partial.queryResultExportFileNameSource);
    if (partial.redisValuePreviewLimitKiB !== undefined) editorSettings.value.redisValuePreviewLimitKiB = normalizeRedisValuePreviewLimitKiB(partial.redisValuePreviewLimitKiB);
    if (partial.redisKeyTemplates !== undefined) editorSettings.value.redisKeyTemplates = normalizeRedisKeyTemplates(partial.redisKeyTemplates);
    if (partial.redisDatabaseDisplayLimit !== undefined) editorSettings.value.redisDatabaseDisplayLimit = Math.min(REDIS_DATABASE_DISPLAY_LIMIT_MAX, Math.max(REDIS_DATABASE_DISPLAY_LIMIT_MIN, Math.round(partial.redisDatabaseDisplayLimit)));
    if (partial.exportRowLimitEnabled !== undefined) editorSettings.value.exportRowLimitEnabled = partial.exportRowLimitEnabled;
    if (partial.exportRowLimit !== undefined) editorSettings.value.exportRowLimit = Math.min(2147483647, Math.max(100, Math.round(partial.exportRowLimit)));
    if (partial.queryExportKeysetOptimizationEnabled !== undefined) editorSettings.value.queryExportKeysetOptimizationEnabled = partial.queryExportKeysetOptimizationEnabled;
    if (partial.updateDownloadSource !== undefined) editorSettings.value.updateDownloadSource = normalizeUpdateDownloadSource(partial.updateDownloadSource);
    if (partial.updateChannel !== undefined) editorSettings.value.updateChannel = normalizeUpdateChannel(partial.updateChannel);
    if (partial.ignoredUpdateVersion !== undefined) editorSettings.value.ignoredUpdateVersion = typeof partial.ignoredUpdateVersion === "string" ? partial.ignoredUpdateVersion : "";
    if (partial.pluginShortcuts !== undefined) editorSettings.value.pluginShortcuts = normalizePluginShortcutSettings(partial.pluginShortcuts);
    if (partial.pluginGraphicsEngineIds !== undefined) editorSettings.value.pluginGraphicsEngineIds = normalizePluginGraphicsEngineIds(partial.pluginGraphicsEngineIds);
    if (partial.toolbarItems !== undefined) editorSettings.value.toolbarItems = normalizeToolbarItems(partial.toolbarItems);
    if (partial.toolbarItemOrder !== undefined) editorSettings.value.toolbarItemOrder = normalizeToolbarItemOrder(partial.toolbarItemOrder);
    if (partial.objectBrowserShowCheckbox !== undefined) editorSettings.value.objectBrowserShowCheckbox = partial.objectBrowserShowCheckbox === true;
    if (partial.objectBrowserCompactWidth !== undefined) editorSettings.value.objectBrowserCompactWidth = normalizeObjectBrowserCompactWidth(partial.objectBrowserCompactWidth);
    if (partial.objectBrowserViewMode !== undefined) editorSettings.value.objectBrowserViewMode = partial.objectBrowserViewMode === "grid" || partial.objectBrowserViewMode === "compact" ? partial.objectBrowserViewMode : "list";
    if (partial.objectBrowserAutoOpenDetailPanel !== undefined) editorSettings.value.objectBrowserAutoOpenDetailPanel = partial.objectBrowserAutoOpenDetailPanel === true;
    if (partial.sqlVariableSubstitutionEnabled !== undefined) editorSettings.value.sqlVariableSubstitutionEnabled = partial.sqlVariableSubstitutionEnabled === true;
    if (partial.sqlVariableSyntaxOverrides !== undefined) editorSettings.value.sqlVariableSyntaxOverrides = normalizeSqlVariableSyntaxOverrides(partial.sqlVariableSyntaxOverrides);
    if (partial.continueOnErrorOnBatch !== undefined) editorSettings.value.continueOnErrorOnBatch = partial.continueOnErrorOnBatch === true;
    if (partial.showTableDdlHoverPreview !== undefined) editorSettings.value.showTableDdlHoverPreview = partial.showTableDdlHoverPreview === true;
    if (partial.tableHoverLookupMode !== undefined) editorSettings.value.tableHoverLookupMode = normalizeTableHoverLookupMode(partial.tableHoverLookupMode, DEFAULT_EDITOR_SETTINGS.tableHoverLookupMode);
    if (partial.clickTableNavigationTarget !== undefined) editorSettings.value.clickTableNavigationTarget = normalizeClickTableNavigationTarget(partial.clickTableNavigationTarget);
    if (partial.completionMatchMode !== undefined) editorSettings.value.completionMatchMode = normalizeCompletionMatchMode(partial.completionMatchMode);
    if (partial.completionTriggerMode !== undefined) editorSettings.value.completionTriggerMode = normalizeCompletionTriggerMode(partial.completionTriggerMode);
    if (partial.excludedCompletionItems !== undefined) editorSettings.value.excludedCompletionItems = normalizeExcludedCompletionItems(partial.excludedCompletionItems);
    if (partial.defaultTransactionMode !== undefined) editorSettings.value.defaultTransactionMode = normalizeDefaultTransactionMode(partial.defaultTransactionMode);
    if (partial.keepExplicitTransactionInAutoCommit !== undefined) editorSettings.value.keepExplicitTransactionInAutoCommit = partial.keepExplicitTransactionInAutoCommit === true;
    if (partial.flatteningMultiLineText !== undefined) editorSettings.value.flatteningMultiLineText = partial.flatteningMultiLineText;
    if (partial.dataGridShowWhitespace !== undefined) editorSettings.value.dataGridShowWhitespace = partial.dataGridShowWhitespace;
  }

  function updateEditorSettings(partial: Partial<EditorSettings>) {
    const patch = migrateLegacyEditorSettingsPatch(partial);
    applyEditorSettingsPatch(patch);
    markEditorSettingsPatch(patch);
    if (!isEditorSettingsLoaded.value) {
      pendingEditorSettingsPatches.push(editorSettingsPatchSnapshot(patch));
      return;
    }
    saveEditorSettings();
  }

  async function persistEditorSettings(): Promise<void> {
    await initEditorSettings();
    await enqueueEditorSettingsSave();
  }

  async function enqueueEditorSettingsAtomicMutation<T>(mutation: () => Promise<T>): Promise<T> {
    await initEditorSettings();
    return enqueueEditorSettingsOperation(mutation);
  }

  function updateEditorSettingsAndPersist(partial: Partial<EditorSettings>): Promise<void> {
    return enqueueEditorSettingsAtomicMutation(async () => {
      await initEditorSettings();
      const previous = editorSettingsSnapshot(editorSettings.value);
      const patch = migrateLegacyEditorSettingsPatch(partial);
      applyEditorSettingsPatch(patch);
      const revision = markEditorSettingsPatch(patch);
      try {
        await persistCurrentEditorSettings();
      } catch (error) {
        const restored = editorSettingsSnapshot(editorSettings.value) as unknown as Record<string, unknown>;
        const previousSettings = previous as unknown as Record<string, unknown>;
        let changed = false;
        for (const key of Object.keys(patch) as (keyof EditorSettings)[]) {
          if (patch[key] === undefined || editorSettingsFieldRevisions.get(key) !== revision) continue;
          restored[key] = previousSettings[key];
          editorSettingsFieldRevisions.set(key, ++editorSettingsPatchRevision);
          changed = true;
        }
        if (changed) editorSettings.value = normalizeEditorSettings(restored);
        throw error;
      }
    });
  }

  /**
   * 批量记住「连接名 → 数据库名 + 类型」；数据库名或类型为空表示清除该条目。
   * 删除连接时写入，新建同名同类型连接时回填。整体只触发一次设置落盘。
   */
  function rememberConnectionDatabases(entries: Iterable<readonly [string, string | undefined, string | undefined]>) {
    const next = { ...editorSettings.value.rememberedConnectionDatabases };
    let changed = false;
    for (const [connectionName, database, dbType] of entries) {
      const name = connectionName.trim();
      const value = database?.trim();
      if (!name || !value || !dbType) {
        if (name && name in next) {
          delete next[name];
          changed = true;
        }
        continue;
      }
      const previous = next[name];
      if (previous?.database === value && previous.dbType === dbType) continue;
      // 重新插入以刷新写入顺序，让上限裁剪优先淘汰最旧的条目。
      delete next[name];
      next[name] = { database: value, dbType };
      changed = true;
    }
    if (!changed) return;
    updateEditorSettings({ rememberedConnectionDatabases: next });
  }

  /** 只在连接名与数据库类型都匹配时返回记住的数据库；类型不同视为无关记录。 */
  function rememberedDatabaseForConnection(connectionName: string, dbType: string): string {
    const name = connectionName.trim();
    if (!name || !dbType) return "";
    const entry = editorSettings.value.rememberedConnectionDatabases[name];
    return entry && entry.dbType === dbType ? entry.database : "";
  }

  function clearRememberedConnectionDatabases() {
    updateEditorSettings({ rememberedConnectionDatabases: {} });
  }

  function updateColumnFormatter(key: string, formatter: ColumnFormatterConfig | undefined) {
    const columnFormatters = { ...editorSettings.value.columnFormatters };
    const normalized = normalizeColumnFormatter(formatter);
    if (normalized) {
      columnFormatters[key] = normalized;
    } else {
      delete columnFormatters[key];
    }
    updateEditorSettings({ columnFormatters });
  }

  function customColumnFormatterDeleteVersion(id: string): number {
    return customColumnFormatterDeleteVersions.get(id) ?? 0;
  }

  async function upsertCustomColumnFormatter(formatter: CustomColumnFormatterConfig, expectedDeleteVersion?: number): Promise<CustomColumnFormatterConfig | undefined> {
    const normalized = normalizeCustomColumnFormatter(formatter);
    if (!normalized) return undefined;
    return enqueueEditorSettingsAtomicMutation(async () => {
      await initEditorSettings();
      if (expectedDeleteVersion !== undefined && customColumnFormatterDeleteVersion(normalized.id) !== expectedDeleteVersion) return undefined;
      const previous = editorSettings.value.customColumnFormatters[normalized.id];
      const partial = {
        customColumnFormatters: {
          ...editorSettings.value.customColumnFormatters,
          [normalized.id]: normalized,
        },
      } satisfies Partial<EditorSettings>;
      applyEditorSettingsPatch(partial);
      markEditorSettingsPatch(partial);
      try {
        await persistCurrentEditorSettings();
      } catch (error) {
        const customColumnFormatters = {
          ...editorSettings.value.customColumnFormatters,
        };
        const current = customColumnFormatters[normalized.id];
        if (current?.name === normalized.name && current.template === normalized.template) {
          if (previous) {
            customColumnFormatters[normalized.id] = previous;
          } else {
            delete customColumnFormatters[normalized.id];
          }
          const rollback = { customColumnFormatters } satisfies Partial<EditorSettings>;
          applyEditorSettingsPatch(rollback);
          markEditorSettingsPatch(rollback);
        }
        throw error;
      }
      return normalized;
    });
  }

  async function deleteCustomColumnFormatter(id: string): Promise<void> {
    return enqueueEditorSettingsAtomicMutation(async () => {
      await initEditorSettings();
      const previousDeleteVersion = customColumnFormatterDeleteVersion(id);
      const deleteVersion = previousDeleteVersion + 1;
      customColumnFormatterDeleteVersions.set(id, deleteVersion);
      const previousFormatter = editorSettings.value.customColumnFormatters[id];
      const customColumnFormatters = {
        ...editorSettings.value.customColumnFormatters,
      };
      delete customColumnFormatters[id];
      const removedColumnFormatters = Object.fromEntries(
        Object.entries(editorSettings.value.columnFormatters).filter(([, formatter]) => {
          return formatter.kind === "custom-ref" && formatter.formatterId === id;
        }),
      );
      const columnFormatters = Object.fromEntries(
        Object.entries(editorSettings.value.columnFormatters).filter(([, formatter]) => {
          return formatter.kind !== "custom-ref" || formatter.formatterId !== id;
        }),
      );
      const partial = { customColumnFormatters, columnFormatters } satisfies Partial<EditorSettings>;
      applyEditorSettingsPatch(partial);
      markEditorSettingsPatch(partial);
      try {
        await persistCurrentEditorSettings();
      } catch (error) {
        if (customColumnFormatterDeleteVersion(id) === deleteVersion) {
          if (previousDeleteVersion === 0) {
            customColumnFormatterDeleteVersions.delete(id);
          } else {
            customColumnFormatterDeleteVersions.set(id, previousDeleteVersion);
          }
        }
        const restoredCustomColumnFormatters = {
          ...editorSettings.value.customColumnFormatters,
        };
        if (previousFormatter && !restoredCustomColumnFormatters[id]) restoredCustomColumnFormatters[id] = previousFormatter;
        const restoredColumnFormatters = {
          ...editorSettings.value.columnFormatters,
        };
        for (const [key, formatter] of Object.entries(removedColumnFormatters)) {
          if (!restoredColumnFormatters[key]) restoredColumnFormatters[key] = formatter;
        }
        const rollback = {
          customColumnFormatters: restoredCustomColumnFormatters,
          columnFormatters: restoredColumnFormatters,
        } satisfies Partial<EditorSettings>;
        applyEditorSettingsPatch(rollback);
        markEditorSettingsPatch(rollback);
        throw error;
      }
    });
  }

  return {
    settingsPageActive,
    settingsNavigationRequest,
    requestSettingsNavigation,
    clearSettingsNavigationRequest,
    activeModel,
    activeEffort,
    defaultAiMode,
    setDefaultAiMode,
    defaultAutoRouting,
    setDefaultAutoRouting,
    restoreLastConversation,
    setRestoreLastConversation,
    includeQueryResult,
    excludeQueryResult,
    setIncludeQueryResult,
    setExcludeQueryResult,
    aiDefaultTemplatesByDbType,
    aiLastUsedTemplatesByDbType,
    setDefaultTemplatesForDbType,
    recordLastUsedTemplates,
    removeTemplateFromDefaultAndLastUsed,
    isAiConfigLoaded,
    aiConfigs,
    initAiConfigs,
    reloadAiConfigs,
    migrateToMultiConfig,
    createAiConfig,
    updateAiConfigItem,
    deleteAiConfig,
    setDefaultAiConfig,
    updateActiveModel,
    updateActiveEffort,
    isConfigured,
    isEditorSettingsLoaded,
    editorSettings,
    hasPersistedGlobalTimeout,
    desktopSettings,
    mcpGlobalPolicy,
    dataMaskingPolicy,
    isDataMaskingPolicyLoaded,
    initEditorSettings,
    applySharedEditorSettings,
    applySharedDesktopSettings,
    syncAlwaysOnTopToolbarVisibility,
    updateEditorSettings,
    updateEditorSettingsAndPersist,
    persistEditorSettings,
    initDesktopSettings,
    updateDesktopSettings,
    initMcpGlobalPolicy,
    updateMcpGlobalPolicy,
    initDataMaskingPolicy,
    updateDataMaskingPolicy,
    updateColumnFormatter,
    rememberConnectionDatabases,
    rememberedDatabaseForConnection,
    clearRememberedConnectionDatabases,
    customColumnFormatterDeleteVersion,
    upsertCustomColumnFormatter,
    deleteCustomColumnFormatter,
  };
});
