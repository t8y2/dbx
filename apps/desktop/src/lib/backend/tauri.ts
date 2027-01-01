import { runRedisValueScan, type RedisValueScanControls } from "./redisValueScan";
import type { MarkdownColumnComments, TransposedMarkdownLabels } from "@/lib/dataGrid/transposedMarkdown";
import { readSnippetRemoteContentHash } from "@/lib/cloudSync/snippetAutoUploadConfig";
import type { MongoDeleteId } from "@/lib/mongo/mongoDocumentValues";
import type { StarRocksAlterOptions } from "@/lib/table/starrocksAlterOptions";
import type { AppThemeMode } from "@/lib/app/appTheme";
import { disconnectConnectionsBeforeQuit, type DisconnectConnectionsBeforeQuitOptions } from "@/lib/app/appQuitCleanup";
import type { SavedSqlEditorPositionsUpdate } from "@/lib/app/savedSqlEditorPosition";
import type { CreateTableDialectOptions } from "@/lib/table/starrocksPhysicalOptions";
import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { notifySavedSqlLibraryChanged } from "@/lib/savedSql/savedSqlLibraryEvents";
import { Channel, Resource } from "@tauri-apps/api/core";
import { SnapshotCompletionError, unwrapSnapshotCompletion } from "@/lib/export/snapshotCompletion";
import type { MongoDumpFormat, MongoDumpSourceInput, MongoDumpCatalog, MongoRestoreSourcePreview, MongoDatabaseDumpRequest, MongoDatabaseRestoreRequest, MongoDatabaseDumpProgress } from "./mongodbDumpTypes";
import type { MongoRestoreUpload, MongoSourceReadOptions } from "./mongodbDumpTypes";
import type { DamengDumpKind, DamengDumpRequest, DamengDumpProgress } from "./damengDumpTypes";
import type { OracleDatapumpRequest, OracleDatapumpProgress, OracleDatapumpDirectory } from "./oracleDatapumpTypes";
import type { UserSkillRootSettings, UserSkillsListResult, UserSkillsReadResult } from "@/types/userSkills";
import type { McpAccessPolicy, McpAccessRule, McpSubScopeMode, McpToolCatalog, PluginMcpGrant, PluginMcpView } from "@/types/mcpCatalog";
import type { DatabaseBackupCommand, DatabaseBackupBackgroundStatus } from "@/lib/backup/backgroundDatabaseBackup";
import type { NativeJobContext, NativeJobDetails, NativeJobList, NativeJobListRequest, NativeJobRequest, NativeJobOperationStatus, NativeJobPreparedPlan, NativeJobRef, NativeJobReferenceCatalog, NativeJobReferenceListRequest } from "@/lib/database/nativeJobs";
import { functionDiffsToWire, functionInfoFromWire, schemaDiffPreparationFromWire, schemaDiffPreparationToWire, type FunctionInfoWire, type SchemaDiffPreparationWire } from "./functionInfoTransport";
import type { OracleRoutineSnapshot, OracleRoutineOperation, OracleRoutineOperationObservation, OracleRoutineSaveInput, OracleRoutinePlanInput, OracleRoutinePlan, OracleRoutineReadOptions, OracleRoutineIdentity } from "@/types/schemaDiff";
import type { SchemaDiffTableMetadataBatch } from "@/lib/schema/schemaDiffMetadataLoad";
import type { PlDebugBootstrap, PlDebugSessionRef, PlDebugStartIntent, PlDebugOperationRequest, PlDebugReadRequest, PlDebugReceipt, PlDebugSnapshot } from "@/lib/debug/plDebugProtocol";
import type { PlDebugInspectRequest, PlDebugInspectResult, PlDebugCompileIntent, PlDebugCompileRef, PlDebugCompileReceipt } from "@/lib/debug/plDebugProtocol";
import type { SqlStatementSyntaxDialect } from "@/lib/sql/sqlParameters";
import { HOST_OBSERVATION_EVENT, HOST_OBSERVATION_GAP_EVENT, type PluginHostObservationEvent, type PluginHostObservationGap } from "@/types/pluginObservation";

import type { PlRoutineCancelScope, PlRoutineInspectRequest, PlRoutineInspectResult, PlRoutineExecuteRequest, PlRoutineSnapshot, PlRoutineResultPage } from "./pl-routine";

export function plRoutineSupports(connectionId: string, database: string): Promise<boolean> {
  return invoke("pl_routine_supports", { connectionId, database });
}

export function plRoutineInspect(request: PlRoutineInspectRequest): Promise<PlRoutineInspectResult> {
  return invoke("pl_routine_inspect", { request });
}
export function plRoutineExecute(request: PlRoutineExecuteRequest): Promise<PlRoutineSnapshot> {
  return invokeBackend("pl_routine_execute", { request });
}
export function plRoutineStatus(connectionId: string, executionId: string): Promise<PlRoutineSnapshot> {
  return invoke("pl_routine_status", { connectionId, executionId });
}
export function plRoutineCancel(connectionId: string, executionId: string, scope: PlRoutineCancelScope): Promise<boolean> {
  return invoke("pl_routine_cancel", { connectionId, executionId, scope });
}
export function plRoutineGetResultPage(connectionId: string, executionId: string, generation: string, resultId: string, offset: number, limit: number): Promise<PlRoutineResultPage> {
  return invoke("pl_routine_result_page", { connectionId, executionId, generation, resultId, offset, limit });
}
export function plRoutineReleaseResults(connectionId: string, executionId: string): Promise<void> {
  return invoke("pl_routine_release_results", { connectionId, executionId });
}

export function plDebugBootstrap(): Promise<PlDebugBootstrap> {
  return invoke("pl_debug_bootstrap");
}

export function plDebugInspect(request: PlDebugInspectRequest): Promise<PlDebugInspectResult> {
  return invoke("pl_debug_inspect", { request });
}

export function plDebugCompile(request: PlDebugCompileIntent): Promise<PlDebugCompileReceipt> {
  return invokeBackend("pl_debug_compile", { request });
}

export function plDebugCompileStatus(reference: PlDebugCompileRef): Promise<PlDebugCompileReceipt> {
  return invoke("pl_debug_compile_status", { reference });
}

export function plDebugList(serverEpoch: string, connectionId: string): Promise<PlDebugSnapshot[]> {
  return invoke("pl_debug_list", { serverEpoch, connectionId });
}

export function plDebugStart(request: PlDebugStartIntent): Promise<PlDebugReceipt> {
  return invokeBackend("pl_debug_start", { request });
}

export function plDebugStatus(reference: PlDebugSessionRef, refresh = false): Promise<PlDebugSnapshot> {
  return invoke("pl_debug_status", { reference, refresh });
}

export function plDebugHeartbeat(reference: PlDebugSessionRef): Promise<PlDebugSnapshot> {
  return invoke("pl_debug_heartbeat", { reference });
}

export function plDebugOperation(reference: PlDebugSessionRef, operationId: string): Promise<PlDebugReceipt> {
  return invoke("pl_debug_operation", { reference, operationId });
}

export function plDebugOperate(request: PlDebugOperationRequest): Promise<PlDebugReceipt> {
  return invokeBackend("pl_debug_operate", { request });
}

export function plDebugRead(request: PlDebugReadRequest): Promise<Record<string, unknown> | unknown[]> {
  return invoke("pl_debug_read", { request });
}

export function plDebugDiscardResults(reference: PlDebugSessionRef, generation: number): Promise<void> {
  return invoke("pl_debug_discard_results", { reference, generation });
}

export function databaseBackupCommand<T = unknown>(command: DatabaseBackupCommand): Promise<T> {
  return invoke("database_backup_command", { command });
}

export function databaseBackupBackground(enabled?: boolean): Promise<DatabaseBackupBackgroundStatus> {
  return invoke("database_backup_background", { enabled });
}

export async function downloadDatabaseBackupFile(_runId: string, _index: number): Promise<void> {
  throw new Error("Use the file manager to access desktop backup files");
}

export function prepareDatabaseBackupRestore(id: string, index: number): Promise<string | SqlFilePreview> {
  return invoke("database_backup_command", { command: { action: "file", id, index } });
}
import { assertUpdateAllowsCommand } from "@/lib/app/updatePreparation";
import { collectBrowserSupportInfo } from "@/lib/app/supportInfo";
// Re-exported below so the HTTP transport shares one definition; imported here
// for this module's own signatures (a re-export does not bind local names).
import type { PluginPlanCapabilities, PluginPlanRequest, PluginPlanResult } from "@/types/pluginPlan";
import type { PluginTableMetadata, PluginTableMetadataRequest } from "@/types/pluginSchemaMetadata";
import type { PluginDataGrant, PluginDataQueryRequest, PluginDataQueryResult } from "@/types/pluginData";
import type { AiToolApprovalOutcome, PluginToolPreview } from "@/types/pluginAiTools";

function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  assertUpdateAllowsCommand(command);
  return options !== undefined ? tauriInvoke<T>(command, args, options) : tauriInvoke<T>(command, args);
}

import type { MigrationPreflight, MigrationReport, CredentialResetPreparation, CredentialResetReport } from "./migration";
export type { MigrationPreflight, MigrationReport } from "./migration";
export const openTemporaryWorkspace = (): Promise<void> => invoke("open_temporary_workspace");
export const migrationStatus = (retry = false): Promise<MigrationPreflight> => invoke("migration_status", { retry });
export const migrationStart = (): Promise<MigrationReport> => invoke("migration_start");
export const migrationRetry = (): Promise<MigrationReport> => invoke("migration_retry");
export const migrationCleanupBackups = (): Promise<void> => invoke("migration_cleanup_backups");
import type { DetachedTabHandoff } from "@/lib/app/detachedTabHandoff";
import { BackendErrorException, type BackendError } from "@/lib/backend/errorUtils";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { normalizeRustMongoCommand, type MongoCommand } from "@/lib/mongo/mongoShellCommand";
import type { MongoBulkWriteResult } from "@/lib/mongo/mongoShellCommand";
import { ExternalSqlFileTooLargeError } from "@/lib/sql/sqlFileOpen";
import { appendDebugLog, isDebugLoggingEnabled } from "@/lib/backend/debugLog";
import { decodeMeilisearchDocumentPage, decodeMeilisearchSearchResult, type MeilisearchDocumentPage, type MeilisearchDocumentPageWire, type MeilisearchSearchResult, type MeilisearchSearchWireResult } from "@/lib/backend/meilisearchTransport";
import type { XuguTablespaceInfo } from "@/types/database";
import type { CreatedKey, EnqueuedTaskSummary, KeyCreateInput, KeyListItem, KeyPage, KeyUpdateInput, MeilisearchCreateIndexInput, MeilisearchSystemOverview, MeilisearchTask, TaskListInput, TaskPage, TaskSelector } from "@/types/meilisearchManagement";
import type { CsvExportMode } from "@/lib/export/csvQuoteMode";
import type { SqlExportColumnSelection, SqlInsertDialect, SqlInsertMode } from "@/lib/export/sqlInsertMode";

/** Normalize Tauri rejections once at the public backend boundary. */
async function invokeBackend<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw error instanceof BackendErrorException ? error : new BackendErrorException(error);
  }
}
import type {
  ConnectionConfig,
  ConnectionConnectResult,
  ConnectionTestResult,
  DatabaseConnectionInfo,
  DatabaseInfo,
  DatabaseStorageInfo,
  SqlServerCompletionContext,
  SchemaInfo,
  LinkedServerInfo,
  CatalogInfo,
  TableInfo,
  ObjectInfo,
  CompletionAssistantRequest,
  CompletionAssistantResponse,
  ObjectStatistics,
  CustomTypeDetails,
  OracleTypeManagementSnapshot,
  OracleTypeManagementObjectKey,
  OracleTypeManagementSqlInput,
  OracleTypeManagementSqlResult,
  OracleTypeDataRequest,
  OracleTypeDataResult,
  OracleTypeEvolutionRequest,
  OracleTypeEvolutionManifest,
  ObjectSource,
  ObjectSourceKind,
  MysqlEventInfo,
  ColumnInfo,
  SqlServerColumnMetadata,
  IndexInfo,
  ReferenceKeyInfo,
  ForeignKeyInfo,
  TriggerInfo,
  ConstraintInfo,
  PartitionInfo,
  SubpartitionInfo,
  FunctionInfo,
  SequenceInfo,
  RuleInfo,
  OwnerInfo,
  ExtensionInfo,
  EventTriggerInfo,
  QueryResult,
  SqlReferenceAnalysis,
  SqlSyntaxDiagnostic,
  SqlEditorAnalysis,
  DatabaseType,
  InstalledPlugin,
  JdbcDriverInfo,
  JdbcLocalBundleInfo,
  JdbcMavenBundleInfo,
  JdbcPluginStatus,
  SavedSqlFile,
  SavedSqlTargetUpdate,
  SavedSqlFolder,
  SavedSqlLibrary,
  SshConfigHostEntry,
  LocalSshKey,
  SshAgentIdentity,
  TunnelProfile,
  TransactionLog,
  ExternalSqlFileVersion,
} from "@/types/database";
import { isTauriCommandUnavailable, normalizeConnectionTestResult } from "@/lib/connection/connectionDatabaseInfo";
import type { AnnotationFile, SchemaSnapshot } from "@/docs/types";
import type { CollectionInfo } from "@/types/database";
import type { SidebarObjectKind } from "@/lib/database/databaseObjectCapabilities";
import type { AiChatSelectionState, AiConfig, AiConfigItem, AiEffortCapability, AiEffortLevel, AiTestConnectionResult, CcSwitchImportResult } from "@/types/ai";
import type { SalesforceCurrentUser, SalesforceOAuthAuthorizeParams, SalesforceOAuthDevicePollResult, SalesforceOAuthDeviceStartResult, SalesforceOAuthRefreshResult, SalesforceOAuthToken } from "@/types/salesforce";
import type { QueryEditability } from "@/lib/sql/sqlAnalysis";
import { isTerminalTransferProgress } from "@/lib/backend/transferProgress";
import type {
  ActivePluginSession,
  ConnectionIdleClosedEvent,
  ConnectionLivenessMessage,
  PluginBinaryEvent,
  PluginConnectionActionResult,
  PluginEvent,
  PluginFilesystemListResult,
  PluginFilesystemMutationResult,
  PluginFilesystemReadResult,
  PluginInstallResult,
  PluginMarketplaceInstallRequest,
  PluginRepository,
  PluginRepositoryCatalogResult,
  PluginRollbackResult,
  PluginTrustedKey,
  PluginUiAssetPayload,
  TableVGroupLayout,
} from "@/types/database";
import type {
  DataGridColumnDistinctValuesSqlOptions,
  DataGridColumnValueFilterConditionOptions,
  DataGridColumnValuesFilterConditionOptions,
  DataGridContextFilterConditionOptions,
  DataGridConditionalUpdateSqlOptions,
  DataGridCountSqlOptions,
  DataGridCopyInsertStatementOptions,
  DataGridCopyUpdateStatementOptions,
  DataGridSaveStatementOptions,
  HiveTablePropertiesSqlOptions,
} from "@/lib/dataGrid/dataGridSql";
import type { DmlChangePreviewSqlOptions, DmlChangePreviewSqlResult } from "@/lib/sql/dmlChangePreview";
import type { DataGridExtractRequest, DataGridExtractResult } from "@/lib/dataGrid/dataGridCopyExtractor";
import type { DataCompareFromTablesOptions, DataCompareFromTablesPreparation, DataCompareSyncPlan, DataCompareSyncPlanOptions, DataComparePreparation, DataComparePreparationOptions } from "@/lib/dataGrid/dataCompare";
import type { SchemaDiffPreparation, SchemaDiffPreparationOptions, SchemaSyncSqlPlan, SelectedSchemaDiffInput, GenerateSchemaSyncPlanOptions, TableDiff, FunctionDiff, SequenceDiff, RuleDiff, OwnerDiff } from "@/lib/schema/schemaDiff";
import type {
  BuildCreatePartitionedTableSqlOptions,
  BuildTableOwnerChangeSqlOptions,
  BuildTableStructureChangeSqlOptions,
  BuildSingleColumnAlterSqlOptions,
  MysqlTableCharsetChange,
  SqliteTableStructureChangePreview,
  TablePartitionSqlOptions,
  TableStructureChangeSql,
} from "@/lib/table/tableStructureEditorSql";
import type { BuildTableSelectSqlOptions } from "@/lib/table/tableSelectSql";
import type { DatabaseSearchSql, DatabaseSearchSqlOptions, SearchResultWhereOptions } from "@/lib/database/databaseSearch";
import type { DatabaseStructureSearchSql, DatabaseStructureSearchSqlOptions } from "@/lib/database/databaseStructureSearch";
import type { BuildEditableObjectSourceSqlInput, BuildRoutineRenameObjectSourceInput, FingerprintOracleRoutineObjectSourceInput, NewObjectSourceStatements, RewriteOracleRoutineReferencesInput, ValidateOracleExecutableObjectSourceInput } from "@/lib/table/objectSourceEditor";
import type { OracleTriggerSqlInput, PreparedOracleTriggerSql } from "@/lib/database/oracleTriggerSql";
import type { OracleTableReferenceRewriteInput, OracleViewRenameSource, OracleViewRenameSourceInput, OracleViewRenameSourceReview } from "@/types/database";
import type { BuildViewDdlInput } from "@/lib/table/viewDdl";
import type { BuildRenameObjectSqlOptions, MysqlRenameDatabaseSqlOptions, MysqlRenameDatabaseStatements } from "@/lib/table/objectRenameSql";
import type { CreateDatabaseSqlOptions } from "@/lib/database/createDatabaseSql";
import type {
  DatabaseNameSqlOptions,
  DatabasePropertyEditSqlOptions,
  DropTableChildObjectSqlOptions,
  DropObjectSqlOptions,
  DuplicateTableStructureSqlOptions,
  CopyTableDataSqlOptions,
  MysqlAutoIncrementSqlOptions,
  SchemaNameSqlOptions,
  TableAdminSqlOptions,
  VacuumTableSqlOptions,
} from "@/lib/database/dbAdminSql";
import type { BuildDatabaseSqlExportOptions, BuildExportInsertStatementsOptions, BuildExportSqlInsertOptions } from "@/lib/export/databaseExport";

export interface SshPromptResolution {
  id: string;
  action: "accept" | "reject" | "secret";
  remember?: boolean;
  secret?: string;
}

export interface AgentDriverInfo {
  db_type: string;
  label: string;
  version: string;
  size: number;
  installed: boolean;
  installed_version: string | null;
  update_available: boolean;
  requires_java_runtime?: boolean;
  jre: string;
  jre_installed: boolean;
}

export interface AgentDriverUpdateIssue {
  db_type: string;
  error: string;
}

export interface UpgradeAllAgentDriversResult {
  upgraded: number;
  /** Drivers whose install was aborted by a user cancel (single-driver or batch). */
  cancelled: number;
  failed: AgentDriverUpdateIssue[];
}

export interface AgentUpdateBlocker {
  db_type: string;
  label: string;
  connections: string[];
}

export type AgentOfflineArtifactKind = "jar" | "native";

export type AgentOfflineExportUnavailableReason = "unmanagedInstall" | "localInstall" | "launchConfig" | "missingArtifact" | "invalidArtifact" | "unsafeSource" | "externalDriverRequired" | "missingManagedJre" | "invalidManagedJre";

export interface AgentOfflineExportCandidate {
  dbType: string;
  label: string;
  version: string;
  size: number;
  artifactKind: AgentOfflineArtifactKind | null;
  requiredJre: string | null;
  eligible: boolean;
  unavailableReason: AgentOfflineExportUnavailableReason | null;
}

export interface AgentOfflineExportPreview {
  platform: string;
  candidates: AgentOfflineExportCandidate[];
}

export interface AgentOfflineExportResult {
  platform: string;
  driverCount: number;
  jreCount: number;
  bytes: number;
}

export interface AgentOfflineImportResult {
  count: number;
  jreCount: number;
  /** Items the package could not install; the rest of the import still ran. */
  failures: AgentOfflineImportFailure[];
}

export interface AgentOfflineImportFailure {
  /** Managed JRE key (e.g. "21") or driver key (e.g. "oracle"). */
  key: string;
  /** True when the failed item is a managed JRE runtime rather than a driver. */
  is_jre: boolean;
  /** Failure text, including the underlying OS error when there is one. */
  error: string;
}

export type JavaRuntimeMode = "managed" | "system" | "custom";

export interface JavaRuntimeConfig {
  mode: JavaRuntimeMode;
  custom_java_path: string | null;
}

export interface DriverStoreUsageItem {
  id: string;
  bytes: number;
}

export interface DriverStoreUsage {
  total_bytes: number;
  jre_bytes: number;
  agent_driver_bytes: number;
  download_cache_bytes?: number;
  jdbc_plugin_bytes: number;
  jdbc_driver_bytes: number;
  jres: DriverStoreUsageItem[];
  agent_drivers: DriverStoreUsageItem[];
}

export type DriverRuntimeHealth = "healthy" | "warning" | "error";
export type DriverRuntimeStatus = "running" | "stopped" | "error" | "unknown";

export interface DriverRuntimeInfo {
  id: string;
  driver_key: string;
  label: string;
  kind: string;
  source: string;
  status: DriverRuntimeStatus;
  pid: number | null;
  memory_bytes: number | null;
  cpu_percent: number | null;
  uptime_seconds: number | null;
  version: string | null;
  last_error: string | null;
  can_stop: boolean;
  can_restart: boolean;
  control_unavailable_reason: string | null;
  protocol_mode: "multi_session" | "legacy" | null;
  active_sessions: number | null;
}

export interface DriverRuntimeSummary {
  running_count: number;
  total_memory_bytes: number;
  last_error: string | null;
  health: DriverRuntimeHealth;
  runtimes: DriverRuntimeInfo[];
}

export interface DesktopSettings {
  show_tray_icon: boolean;
  minimize_to_tray_on_start: boolean;
  app_theme_mode?: AppThemeMode;
  linux_floating_frame_enabled?: boolean;
  icon_theme: "default" | "black";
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
  custom_ai_skill_auto_enabled?: boolean | null;
  sidebar_table_page_size?: number | null;
}

export interface McpGlobalPolicy {
  readOnly: boolean;
  allowDangerousSql: boolean;
  promptHighRiskSql: boolean;
  callConfirmation?: "off" | "full" | "high_risk" | null;
  allowedConnectionIds: string[] | null;
  allowedGroupIds: string[];
  allowedToolNames: string[] | null;
  connectionPolicies: McpConnectionPolicy[];
  groupPolicies: McpGroupPolicy[];
  configured: boolean;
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
  /** Opt-in for AI-agent DML against a Salesforce org; forced off by `readOnly`. */
  allowSalesforceDml: boolean;
}

export interface McpDatabasePolicy {
  databaseName: string;
  readOnly: boolean;
  allowDangerousSql: boolean;
}

export interface SavedSqlSyncEntry {
  folderName?: string;
  fileName: string;
  sql: string;
}

export interface SavedSqlSyncRequest {
  targetDir: string;
  entries: SavedSqlSyncEntry[];
}

export interface SavedSqlClipboardFile {
  fileName: string;
  sql: string;
}

export interface SavedSqlClipboardRequest {
  files: SavedSqlClipboardFile[];
}

export interface WebDavConfig {
  endpoint: string;
  username?: string;
  password?: string;
  remotePath?: string;
  userAgent?: string;
}

export interface WebDavSyncSummary {
  remotePath: string;
  bytes: number;
  exportedAt?: string;
  appVersion?: string;
}

export interface SyncCatalogItem {
  id: string;
  label: string;
}

export interface PluginUiStorageItemRef {
  pluginId: string;
  key: string;
  pluginName?: string;
}

export interface SyncSelection {
  connections?: string[];
  connectionSecrets?: string[];
  tunnelProfiles?: string[];
  tunnelSecrets?: string[];
  savedSqlFolders?: string[];
  savedSqlFiles?: string[];
  desktopSettings?: string[];
  editorSettings?: string[];
  aiConfigs?: string[];
  pluginUiStorage?: PluginUiStorageItemRef[];
  sidebarLayout?: boolean;
  pinnedTreeNodeIds?: boolean;
  includeSecrets: boolean;
  syncCredentials: boolean;
}

export interface SyncSnapshotCatalog {
  exportedAt: string;
  appVersion: string;
  hasEncryptedSecrets: boolean;
  connections: SyncCatalogItem[];
  connectionSecrets: string[];
  tunnelProfiles: SyncCatalogItem[];
  tunnelSecrets: string[];
  savedSqlFolders: SyncCatalogItem[];
  savedSqlFiles: SyncCatalogItem[];
  desktopSettings: SyncCatalogItem[];
  editorSettings: SyncCatalogItem[];
  aiConfigs: SyncCatalogItem[];
  aiConfigsLocked: boolean;
  pluginUiStorage: PluginUiStorageItemRef[];
  pluginUiStorageLocked: boolean;
  hasSidebarLayout: boolean;
  hasPinnedTreeNodeIds: boolean;
  selection?: SyncSelection;
}

export interface WebDavDownloadResult {
  summary: WebDavSyncSummary;
  editorSettings?: unknown;
  desktopSettings: DesktopSettings;
  applySummary: {
    encryptedSecretsPresent: boolean;
    secretsApplied: boolean;
  };
}

export interface LocalBackupImportResult {
  editorSettings?: unknown;
  desktopSettings: DesktopSettings;
  applySummary: WebDavDownloadResult["applySummary"];
}

export interface LocalBackupExportSummary {
  bytes: number;
}

export interface WebDavPasswordStatus {
  hasSavedPassword: boolean;
}

export interface WebDavSyncSecretsStatus {
  enabled: boolean;
  hasSavedPassphrase: boolean;
}

export interface S3Config {
  endpoint?: string;
  region?: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey?: string;
  objectKey?: string;
  forcePathStyle?: boolean;
}

export interface S3SyncSummary {
  bucket: string;
  objectKey: string;
  bytes: number;
  exportedAt?: string;
  appVersion?: string;
}

export interface S3SecretStatus {
  hasSavedSecret: boolean;
}

export interface S3DownloadResult {
  summary: S3SyncSummary;
  editorSettings?: unknown;
  desktopSettings: DesktopSettings;
  applySummary: WebDavDownloadResult["applySummary"];
}

export type SnippetProvider = "github" | "gitee" | "gitlab";

export interface SnippetSyncConfig {
  provider: SnippetProvider;
  instanceUrl?: string;
  token?: string;
  snippetId?: string;
  replaceLegacySnippet?: boolean;
}

export interface SnippetSyncSettings {
  snippetId?: string;
  legacyCleanupRequiredId?: string;
}

export interface SnippetSyncSummary {
  provider: SnippetProvider;
  snippetId: string;
  bytes: number;
  exportedAt?: string;
  appVersion?: string;
  remoteContentHash?: string;
  encryptedSecretsPresent?: boolean;
  unchanged: boolean;
  legacyCleanupRequiredId?: string;
}

export interface SnippetDownloadResult {
  summary: SnippetSyncSummary;
  editorSettings?: unknown;
  desktopSettings: DesktopSettings;
  applySummary: WebDavDownloadResult["applySummary"];
}

export interface SnippetTokenStatus {
  hasSavedToken: boolean;
}

export interface SnippetPassphraseStatus {
  hasSavedPassphrase: boolean;
}

export interface AppSupportInfo {
  appVersion: string;
  runtime: "desktop" | "web";
  osName: string;
  osVersion?: string | null;
  arch: string;
  /** Linux only. A null value means no desktop session could be identified. */
  desktopEnvironment?: string | null;
  userAgent?: string;
  kylin?: { glibc: string; gtk: string; webkit: string; packages?: string[] };
  databaseTypes?: string[];
  localDriverVersions?: Array<{ dbType: string; version: string }>;
  aiProviders?: string[];
}

export interface QueryPagination {
  limit: number;
  offset: number;
  sessionId?: string;
}

export interface QueryPaginationExecutionPlanOptions {
  sql: string;
  queryBaseSql: string;
  databaseType?: DatabaseType;
  pagination: QueryPagination;
  useAgentCursor: boolean;
  firstPageUsesActualSql?: boolean;
  /** Force the first page onto an Agent result session so multi-page exports
   *  stay on one stable result set without changing interactive grid paging. */
  forceAgentCursor?: boolean;
  /** Optimizer hint injected into the generated count (dbx_count) and page (dbx_page) SQL.
   *  Example: GaussDB parallel execution hint: + set(query_dop 8). */
  executionHint?: string;
  /** Connected server version (e.g. ShardingSphere-Proxy) used to avoid proxy-unsafe SQL rewrites. */
  serverVersion?: string;
  /** Connected server comment (`@@version_comment`), used alongside `serverVersion` for proxy detection. */
  serverComment?: string;
}

export interface QueryPaginationExecutionPlan {
  sqlToExecute: string;
  /** Optional N+1 SQL page approved by the backend's strict read-only proof. */
  pageProbeSql?: string;
  pageSql?: string;
  pageLimit?: number;
  pageOffset?: number;
  countSql?: string;
  exactQueryRowBound?: number;
  useAgentResultSession: boolean;
  paginationRowNumberColumn?: string;
  paginationError?: string;
  /** The statement changes data: it has no pages and must not run again unasked. */
  changesData?: boolean;
}

export type QuerySortDirection = "asc" | "desc";

export interface SortedQuerySqlOptions {
  originalSql: string;
  databaseType?: DatabaseType;
  resultColumns: string[];
  columnIndex: number;
  column: string;
  direction: QuerySortDirection;
  tieBreakerColumnIndexes?: number[];
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (GaussDB M/B/MYSQL mode reports a backtick). */
  identifierQuote?: string;
}

export interface QuerySqlBuildResult {
  ok: boolean;
  sql?: string;
  reason?: "empty" | "multi" | "not_select" | "unsupported" | "with";
}

export interface BuildExplainSqlOptions {
  databaseType?: DatabaseType;
  sql: string;
  /** MySQL can return either the existing JSON plan or its native tabular plan. */
  format?: "json" | "standard";
  /** PostgreSQL only: run the statement so the plan carries measured rows and timings. */
  analyze?: boolean;
}

export interface ExplainSqlBuildResult {
  ok: boolean;
  sql?: string;
  reason?: "unsupported" | "empty" | "unsafe";
}

export interface DroppedFilePreviewSqlOptions {
  path: string;
  limit?: number;
}

export type XlsxCellValue = string | number | boolean | null;

export interface DriverInstallProgress {
  operation_id?: string;
  step: string;
  downloaded?: number;
  total?: number;
  db_type?: string;
  current?: number;
  total_drivers?: number;
}

export interface AiMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  /** Transient images for this message. Persisted conversation history intentionally omits them. */
  images?: Array<{
    mediaType: string;
    data: string;
  }>;
  /** For `role: "tool"`: the call this message answers. */
  toolCallId?: string;
  /** For `role: "assistant"`: the calls this turn made. The panel builds one of
   *  these per request to replay a loaded skill as a real tool round; it is never
   *  written to a conversation record. */
  toolCalls?: AiToolCallRef[];
}

/** Mirrors `ToolCallRef` in `crates/dbx-ai-provider/src/ai.rs`. `providerPayload`
 *  is provider-private replay data (Gemini thought signatures) that only a real
 *  provider round can produce; a panel-built call leaves it unset. */
export interface AiToolCallRef {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  providerPayload?: unknown;
}

export interface AiTaskContract {
  action?: string;
  mode?: string;
  userRequest?: string;
}

export interface AiCompletionRequest {
  config: AiConfig;
  systemPrompt: string;
  messages: AiMessage[];
  taskContract?: AiTaskContract;
  maxTokens?: number;
  /** Stable per-conversation key used by the Responses API prompt cache. */
  promptCacheKey?: string;
}

export interface AiModelInfo {
  id: string;
  displayName?: string;
  supportedEffortLevels?: AiEffortLevel[];
  effortCapability?: AiEffortCapability;
}

export async function aiComplete(request: AiCompletionRequest): Promise<string> {
  return invoke("ai_complete", { request });
}

export interface AiStreamChunk {
  session_id: string;
  delta: string;
  reasoning_delta?: string;
  finish_reason?: string;
  done: boolean;
  /** Web-only explicit terminal error; Tauri reports invoke failures directly. */
  error?: string;
}

export async function aiStream(sessionId: string, request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void): Promise<void> {
  const unlisten: UnlistenFn = await listen<AiStreamChunk>("ai-stream-chunk", (event) => {
    if (event.payload.session_id === sessionId) {
      onChunk(event.payload);
      if (event.payload.done) unlisten();
    }
  });
  try {
    await invoke("ai_stream", { sessionId, request });
  } catch (e) {
    unlisten();
    throw e;
  }
}

export type AgentEvent =
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; delta: string }
  | { type: "write_sql_confirmation_required"; sql: string }
  | { type: "production_write_blocked"; sql: string }
  | { type: "reasoning_delta"; delta: string }
  | {
      type: "tool_call_start";
      tool_call_id: string;
      tool_name: string;
      args: Record<string, unknown>;
    }
  | {
      /** A plugin tool call that may change state waits for the user's approval; the run is paused. */
      type: "tool_approval_required";
      approval_id: string;
      tool_call_id: string;
      tool_name: string;
      plugin_id: string;
      plugin_name: string;
      plugin_tool: string;
      connection_id: string;
      connection_name: string;
      /** Exactly the arguments DBX forwards if the user approves. */
      args: Record<string, unknown>;
      timeout_secs: number;
    }
  | { type: "tool_approval_resolved"; approval_id: string; tool_call_id: string; outcome: AiToolApprovalOutcome }
  | {
      type: "tool_call_end";
      tool_call_id: string;
      tool_name: string;
      result: unknown;
      is_error: boolean;
    }
  | { type: "turn_end"; turn: number }
  | {
      /**
       * The reply stream is fully consumed but the run is NOT yet confirmed
       * successful — the CLI process may still exit non-zero or hang after
       * closing stdout. Non-terminal: the UI may stop the reply animation on
       * it, but must keep listening for the real `agent_end` (success) /
       * `error` (failure).
       */
      type: "response_complete";
    }
  | { type: "output_truncated"; finish_reason: string }
  | { type: "agent_end"; input_tokens?: number; output_tokens?: number }
  | {
      type: "context_compacted";
      summary: string;
      summary_tokens: number;
      compacted_messages: number;
      estimated_before: number;
      estimated_after: number;
    }
  | { type: "error"; message: string };

type TauriAgentEvent = AgentEvent & {
  session_id?: string;
};

export async function aiAgentStream(
  sessionId: string,
  request: AiCompletionRequest,
  connectionId: string,
  database: string,
  schema: string | undefined,
  dbType: string,
  onEvent: (event: AgentEvent) => void,
  mode?: string,
  allowWriteSql = false,
  confirmedWriteSql?: string,
  confirmedConnectionId?: string,
  confirmedDatabase?: string,
  confirmedSchema?: string,
  _signal?: AbortSignal,
  selectedDatabases?: string[],
  allowSkills = false,
  pluginConnectionIds: string[] = [],
  webSearchEnabled = false,
): Promise<string> {
  const unlisten: UnlistenFn = await listen<TauriAgentEvent>("ai-agent-event", (event) => {
    const payload = event.payload;
    if (payload.session_id && payload.session_id !== sessionId) return;
    onEvent(payload);
    if (payload.type === "agent_end" || payload.type === "error") {
      unlisten();
    }
  });
  try {
    return await invoke("ai_agent_stream", {
      sessionId,
      request,
      connectionId,
      database,
      schema,
      dbType,
      mode,
      allowWriteSql,
      confirmedWriteSql,
      confirmedConnectionId,
      confirmedDatabase,
      confirmedSchema,
      selectedDatabases,
      allowSkills,
      pluginConnectionIds,
      webSearchEnabled,
    });
  } catch (e) {
    unlisten();
    throw e;
  }
}

export async function loadWebSearchConfig(): Promise<import("@/types/ai").WebSearchConfig> {
  return invoke("load_web_search_config");
}

export async function loadWebSearchStatus(): Promise<import("@/types/ai").WebSearchStatus> {
  return invoke("load_web_search_status");
}

export async function saveWebSearchConfig(config: import("@/types/ai").WebSearchConfig): Promise<void> {
  return invoke("save_web_search_config", { config });
}

export async function saveAiConfig(config: AiConfig): Promise<void> {
  return invoke("save_ai_config", { config });
}

export async function saveAiProviderConfig(provider: string, config: AiConfig): Promise<void> {
  return invoke("save_ai_provider_config", { provider, config });
}

export async function loadAiProviderConfigs(): Promise<Record<string, AiConfig>> {
  return invoke("load_ai_provider_configs");
}

export interface AiExcelAttachmentImage {
  name: string;
  mediaType: string;
  data: string;
  sizeBytes: number;
  sheetName?: string;
}

export interface AiExcelAttachmentParse {
  name: string;
  content: string;
  truncated: boolean;
  sizeBytes: number;
  sheetNames: string[];
  hasPictures: boolean;
  pictureCount: number;
  hasCharts: boolean;
  images: AiExcelAttachmentImage[];
}

export interface AiExcelAttachmentParseRequest {
  name: string;
  path?: string;
  file?: File;
  bytes?: Uint8Array<ArrayBuffer> | ArrayBuffer;
  maxChars: number;
}

function encodeUtf8JsonHeader(payload: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function parseAiExcelAttachment(request: AiExcelAttachmentParseRequest): Promise<AiExcelAttachmentParse> {
  if (request.path && request.path.trim()) {
    return invoke("parse_ai_excel_attachment", {
      request: { name: request.name, path: request.path, maxChars: request.maxChars },
    });
  }
  let body: ArrayBuffer | Uint8Array;
  if (request.file) {
    body = await request.file.arrayBuffer();
  } else if (request.bytes) {
    body = request.bytes;
  } else {
    throw new Error("Excel attachment is missing file data");
  }
  return invoke("parse_ai_excel_attachment", body, {
    headers: {
      "x-dbx-excel-attachment": encodeUtf8JsonHeader({
        name: request.name,
        maxChars: request.maxChars,
      }),
    },
  });
}

export async function aiTestConnection(config: AiConfig): Promise<AiTestConnectionResult> {
  return invoke("ai_test_connection", { config });
}

export async function aiListModels(config: AiConfig): Promise<AiModelInfo[]> {
  return invoke("ai_list_models", { config });
}

export async function aiResolveModelEffort(config: AiConfig, modelId: string): Promise<AiEffortCapability> {
  return invoke("ai_resolve_model_effort", { config, modelId });
}

export async function saveAiChatSelection(selection: AiChatSelectionState): Promise<void> {
  return invoke("save_ai_chat_selection", { selection });
}

export async function loadAiChatSelection(): Promise<AiChatSelectionState | null> {
  return invoke("load_ai_chat_selection");
}

export async function aiCancelStream(sessionId: string): Promise<boolean> {
  return invoke("ai_cancel_stream", { sessionId });
}

/** Answers a pending plugin tool approval of the agent run `sessionId`; false when nothing was waiting. */
export async function resolveAiToolApproval(sessionId: string, approvalId: string, approved: boolean): Promise<boolean> {
  return invoke("ai_resolve_tool_approval", { sessionId, approvalId, approved });
}

/** Plugin ids whose MCP tools the built-in AI agent may call. */
export async function getAiPluginToolPlugins(): Promise<string[]> {
  return invoke("get_ai_plugin_tool_plugins");
}

export async function setAiPluginToolPluginEnabled(pluginId: string, enabled: boolean): Promise<string[]> {
  return invoke("set_ai_plugin_tool_plugin_enabled", { pluginId, enabled });
}

/** Tools the built-in AI would get from a plugin (may start its sidecar). */
export async function previewPluginAiTools(pluginId: string): Promise<PluginToolPreview> {
  return invoke("preview_plugin_ai_tools", { pluginId });
}

export async function saveAiConfigs(configs: AiConfigItem[]): Promise<void> {
  return invoke("save_ai_configs", { configs });
}

export async function loadAiConfigs(): Promise<AiConfigItem[]> {
  return invoke("load_ai_configs");
}

export async function setDefaultAiConfig(configId: string): Promise<void> {
  return invoke("set_default_ai_config", { configId });
}

export async function saveAiConfigItem(config: AiConfigItem): Promise<void> {
  return invoke("save_ai_config_item", { config });
}

export async function deleteAiConfig(configId: string): Promise<void> {
  return invoke("delete_ai_config", { configId });
}

export async function loadCcSwitchAiConfigs(): Promise<CcSwitchImportResult> {
  return invoke("load_cc_switch_ai_configs");
}

export async function loadMagpieAiConfigs(): Promise<CcSwitchImportResult> {
  return invoke("load_magpie_ai_configs");
}

export async function loadAiConfig(): Promise<AiConfig | null> {
  return invoke("load_ai_config");
}

export async function loadDesktopSettings(): Promise<DesktopSettings> {
  return invoke("load_desktop_settings");
}

export async function saveDesktopSettings(settings: DesktopSettings): Promise<void> {
  return invoke("save_desktop_settings", { settings });
}

export async function loadMcpGlobalPolicy(): Promise<McpGlobalPolicy> {
  return invoke("load_mcp_global_policy");
}

export async function saveMcpGlobalPolicy(policy: Omit<McpGlobalPolicy, "configured">): Promise<void> {
  return invoke("save_mcp_global_policy", { policy });
}

export async function loadMcpToolCatalog(): Promise<McpToolCatalog> {
  return invoke("load_mcp_tool_catalog");
}

export async function loadMcpAccessPolicy(): Promise<McpAccessPolicy> {
  return invoke("load_mcp_access_policy");
}

export async function resetInvalidMcpAccessPolicy(): Promise<void> {
  return invoke("reset_invalid_mcp_access_policy");
}

export async function setMcpPluginScopeRule(connectionId: string, kind: string, value: string | null, rule: McpAccessRule | null, subScope: McpSubScopeMode | null): Promise<McpAccessPolicy> {
  return invoke("set_mcp_plugin_scope_rule", { connectionId, kind, value, rule, subScope });
}

export async function listPluginMcpViews(): Promise<PluginMcpView[]> {
  return invoke("list_plugin_mcp_views");
}

export async function loadPluginMcpView(pluginId: string): Promise<PluginMcpView> {
  return invoke("load_plugin_mcp_view", { pluginId });
}

export async function listMcpPluginScopes(pluginId: string, connectionId: string): Promise<{ values: string[] }> {
  return invoke("list_mcp_plugin_scopes", { pluginId, connectionId });
}

export async function savePluginMcpGrant(pluginId: string, grant: PluginMcpGrant, approveCurrent: boolean): Promise<PluginMcpView> {
  return invoke("save_plugin_mcp_grant", { pluginId, grant, approveCurrent });
}

export interface McpHttpServerSettings {
  enabled: boolean;
  host: string;
  port: number;
  path: string;
  allowRemote: boolean;
  allowedHosts: string[];
  allowedOrigins: string[];
}

export interface McpHttpServerStatus {
  enabled: boolean;
  running: boolean;
  endpoint: string | null;
  accessToken: string | null;
  lastError: string | null;
  recentLogs: string[];
}

export interface WebMcpHttpStatus {
  enabled: boolean;
  endpointPath: string;
  tokenSource: "environment" | "file" | "managed" | null;
  allowedHosts: string[];
  allowedOrigins: string[];
  deploymentManaged: boolean;
  managementAvailable: boolean;
  accessToken: string | null;
}

export interface WebMcpHttpSettings {
  enabled: boolean;
  allowedHosts: string[];
  allowedOrigins: string[];
}

export interface WebCapabilities {
  passwordViewerEnabled: boolean;
}

export async function loadMcpHttpServerSettings(): Promise<McpHttpServerSettings> {
  return invoke("load_mcp_http_server_settings");
}

export async function saveMcpHttpServerSettings(settings: McpHttpServerSettings): Promise<McpHttpServerStatus> {
  return invoke("save_mcp_http_server_settings", { settings });
}

export async function mcpHttpServerStatus(): Promise<McpHttpServerStatus> {
  return invoke("mcp_http_server_status");
}

export async function rotateMcpHttpServerToken(): Promise<McpHttpServerStatus> {
  return invoke("rotate_mcp_http_server_token");
}

export async function loadWebMcpHttpStatus(): Promise<WebMcpHttpStatus> {
  return { enabled: false, endpointPath: "/mcp", tokenSource: null, allowedHosts: [], allowedOrigins: [], deploymentManaged: false, managementAvailable: false, accessToken: null };
}

export async function saveWebMcpHttpSettings(_settings: WebMcpHttpSettings): Promise<WebMcpHttpStatus> {
  throw new Error("Web MCP settings are available only in DBX Web");
}

export async function rotateWebMcpToken(): Promise<WebMcpHttpStatus> {
  throw new Error("Web MCP settings are available only in DBX Web");
}

export async function loadWebCapabilities(): Promise<WebCapabilities> {
  return { passwordViewerEnabled: true };
}

export async function loadMaxAgentTurns(): Promise<number> {
  return invoke("load_max_agent_turns");
}

export async function loadSqlFileUploadMaxBytes(): Promise<number> {
  return 200 * 1024 * 1024;
}

export async function saveSqlFileUploadMaxMb(_sqlFileUploadMaxMb: number): Promise<void> {
  // No-op on desktop: SQL files are streamed directly from disk, no server upload cap applies.
}

export async function saveMaxAgentTurns(maxAgentTurns: number): Promise<void> {
  return invoke("save_max_agent_turns", { maxAgentTurns });
}

export async function loadHistoryRetentionLimit(): Promise<number> {
  return invoke("load_history_retention_limit");
}

export async function saveHistoryRetentionLimit(limit: number): Promise<void> {
  return invoke("save_history_retention_limit", { limit });
}

export async function loadMcpHistoryRetentionLimit(): Promise<number> {
  return invoke("load_mcp_history_retention_limit");
}

export async function saveMcpHistoryRetentionLimit(limit: number): Promise<void> {
  return invoke("save_mcp_history_retention_limit", { limit });
}

export async function loadMaxRetries(): Promise<number> {
  return invoke("load_max_retries");
}

export async function saveMaxRetries(maxRetries: number): Promise<void> {
  return invoke("save_max_retries", { maxRetries });
}

export type { OpenTabsStatePayload, PersistedEditorGroup } from "@/lib/app/openTabsPersistence";
/** Shared with `@/lib/plugins/pluginHostBridge`; re-exported so the HTTP transport reuses one definition. */
export type { PluginPlanCapabilities, PluginPlanRequest, PluginPlanResult } from "@/types/pluginPlan";
export type { PluginColumnMetadata, PluginMetadataFieldAvailability, PluginMetadataFieldCapabilities, PluginTableMetadata, PluginTableMetadataRequest } from "@/types/pluginSchemaMetadata";
import type { OpenTabsStatePayload } from "@/lib/app/openTabsPersistence";
import { uuid } from "@/lib/common/utils";

export async function loadEditorSettings(): Promise<unknown | null> {
  return invoke("load_editor_settings");
}

export async function saveEditorSettings(settings: unknown, patch?: unknown): Promise<unknown> {
  return invoke("save_editor_settings", { settings, ...(patch ? { patch } : {}) });
}

export interface GlobalSearchSettings {
  roots: string[];
  extensions: string[];
  matchMode?: "precise" | "enhanced";
  showQuickFilters?: boolean;
  itemTypes?: Record<string, boolean>;
  indexMaxItems?: number;
  indexColumns?: boolean;
}

export function loadGlobalSearchSettings(): Promise<GlobalSearchSettings | null> {
  return invoke("load_global_search_settings");
}

export function saveGlobalSearchSettings(settings: GlobalSearchSettings): Promise<void> {
  return invoke("save_global_search_settings", { settings });
}

export interface BackgroundImageInfo {
  storedPath: string;
  fileName: string;
}

export async function saveBackgroundImage(sourcePath: string): Promise<BackgroundImageInfo> {
  return invoke("save_background_image", { sourcePath });
}

export async function clearBackgroundImage(storedPath: string): Promise<void> {
  return invoke("clear_background_image", { storedPath });
}

export async function readBackgroundImage(storedPath: string): Promise<string> {
  return invoke("read_background_image", { storedPath });
}

export async function checkBackgroundImage(storedPath: string): Promise<boolean> {
  return invoke("check_background_image", { storedPath });
}

export async function loadOpenTabsState(): Promise<OpenTabsStatePayload | null> {
  return invoke("load_open_tabs_state");
}

export async function saveOpenTabsState(payload: OpenTabsStatePayload): Promise<void> {
  return invoke("save_open_tabs_state", { payload });
}

export async function saveDetachedTabHandoff(tabId: string, handoff: DetachedTabHandoff): Promise<void> {
  return invoke("save_detached_tab_handoff", { tabId, handoff });
}

export async function loadDetachedTabHandoff(tabId: string): Promise<DetachedTabHandoff | null> {
  return invoke("load_detached_tab_handoff", { tabId });
}

export async function listDetachedTabHandoffs(): Promise<DetachedTabHandoff[]> {
  return invoke("list_detached_tab_handoffs");
}

export async function deleteDetachedTabHandoff(tabId: string): Promise<void> {
  return invoke("delete_detached_tab_handoff", { tabId });
}

export async function approveDetachedWindowClose(): Promise<void> {
  return invoke("approve_detached_window_close");
}

export async function loadSavedSqlEditorPositions(): Promise<unknown[] | null> {
  return invoke("load_saved_sql_editor_positions");
}

export async function loadSqlDocumentBookmarks(documentKey: string): Promise<unknown | null> {
  return invoke("load_sql_document_bookmarks", { documentKey });
}

export async function saveSqlDocumentBookmarks(documentKey: string, bookmarks: unknown): Promise<void> {
  return invoke("save_sql_document_bookmarks", { documentKey, bookmarks });
}

export async function saveSavedSqlEditorPositions(update: SavedSqlEditorPositionsUpdate): Promise<void> {
  return invoke("save_saved_sql_editor_positions", { update });
}

export async function loadTransferTaskLibrary(): Promise<unknown | null> {
  return invoke("load_transfer_task_library");
}

export async function saveTransferTaskLibrary(library: unknown): Promise<void> {
  return invoke("save_transfer_task_library", { library });
}

export async function completeAppClose(action: "quit" | "hide", quitRequestId?: string, cleanup?: DisconnectConnectionsBeforeQuitOptions): Promise<void> {
  const disconnectConnectionIds = action === "quit" && cleanup?.enabled ? [...cleanup.connectionIds] : undefined;
  const plan = await invoke<{ requestId: string; connectionIds: string[] } | null>("complete_app_close", { action, quitRequestId, disconnectConnectionIds });
  if (!plan) return;

  // Only the last approving window receives the combined connection list.
  await disconnectConnectionsBeforeQuit({ enabled: true, connectionIds: plan.connectionIds, disconnect: cleanup?.disconnect ?? disconnectDb, timeoutMs: cleanup?.timeoutMs });
  await invoke("complete_app_close", { action, quitRequestId: plan.requestId });
}

export async function completeWindowClose(): Promise<void> {
  return invoke("complete_window_close");
}

export async function requestAppClose(): Promise<void> {
  return invoke("request_app_close_from_window_controls");
}

/**
 * #11787：告诉宿主快捷键录入态是否开启。Windows 上宿主据此关掉 WebView2 的浏览器加速键
 * （F5/Ctrl+R 重载、Ctrl+F 查找、Ctrl+P 打印、Ctrl+± 缩放、F12 DevTools……），让这批键
 * 在录入期间落到页面被录入态吞掉；退出录入即恢复。其余平台是空实现。
 */
export async function setShortcutRecording(recording: boolean): Promise<void> {
  return invoke("set_shortcut_recording", { recording });
}

export interface DriverStoreMigrationResult {
  driver_store_dir: string | null;
  plugin_store_dir: string | null;
  agent_store_dir: string | null;
  plugins_dir: string;
  agents_dir: string;
  migrated_plugins: boolean;
  migrated_agents: boolean;
}

export async function setDriverStoreDir(newDir: string | null): Promise<DriverStoreMigrationResult> {
  return invoke("set_driver_store_dir", { newDir });
}

export async function setPluginStoreDir(newDir: string | null): Promise<DriverStoreMigrationResult> {
  return invoke("set_plugin_store_dir", { newDir });
}

export async function setAgentStoreDir(newDir: string | null): Promise<DriverStoreMigrationResult> {
  return invoke("set_agent_store_dir", { newDir });
}

export interface DriverStorePathInfo {
  driver_store_dir: string | null;
  plugin_store_dir: string | null;
  agent_store_dir: string | null;
  plugins_dir: string;
  agents_dir: string;
}

export async function getDriverStorePath(): Promise<DriverStorePathInfo> {
  return invoke("get_driver_store_path");
}

export async function webdavSyncTest(config: WebDavConfig): Promise<void> {
  return invoke("webdav_sync_test", { config });
}

export async function webdavPasswordStatus(config: WebDavConfig): Promise<WebDavPasswordStatus> {
  return invoke("webdav_password_status", { config });
}

export async function saveWebdavSavedPassword(config: WebDavConfig, password: string): Promise<void> {
  return invoke("save_webdav_saved_password", { config, password });
}

export async function forgetWebdavSavedPassword(config: WebDavConfig): Promise<void> {
  return invoke("forget_webdav_saved_password", { config });
}

export async function webdavSyncSecretsStatus(): Promise<WebDavSyncSecretsStatus> {
  return invoke("webdav_sync_secrets_status");
}

export async function saveWebdavSyncSecretsPreference(enabled: boolean, passphrase?: string): Promise<void> {
  return invoke("save_webdav_sync_secrets_preference", { enabled, passphrase });
}

export async function forgetWebdavSyncSecretsPassphrase(): Promise<void> {
  return invoke("forget_webdav_sync_secrets_passphrase");
}

export async function cloudSyncLocalCatalog(editorSettings?: unknown): Promise<SyncSnapshotCatalog> {
  return invoke("cloud_sync_local_catalog", { editorSettings });
}

export async function localBackupExport(path: string, editorSettings: unknown, secretsPassphrase: string | undefined, selection: SyncSelection): Promise<LocalBackupExportSummary> {
  return invoke("local_backup_export", { path, editorSettings, secretsPassphrase, selection });
}

export async function localBackupInspect(path: string, secretsPassphrase?: string): Promise<SyncSnapshotCatalog> {
  return invoke("local_backup_inspect", { path, secretsPassphrase });
}

export async function localBackupImport(path: string, secretsPassphrase: string | undefined, restoreSecrets: boolean, selection: SyncSelection): Promise<LocalBackupImportResult> {
  return invoke("local_backup_import", { path, secretsPassphrase, restoreSecrets, selection });
}

export async function webdavSyncInspect(config: WebDavConfig, secretsPassphrase?: string): Promise<SyncSnapshotCatalog> {
  return invoke("webdav_sync_inspect", { config, secretsPassphrase });
}

export async function webdavSyncUpload(config: WebDavConfig, editorSettings?: unknown, secretsPassphrase?: string, includeSecrets = false, selection?: SyncSelection): Promise<WebDavSyncSummary> {
  return invoke("webdav_sync_upload", {
    config,
    editorSettings,
    secretsPassphrase,
    includeSecrets,
    selection,
  });
}

export async function webdavSyncDownload(config: WebDavConfig, secretsPassphrase?: string, restoreSecrets = true, selection?: SyncSelection): Promise<WebDavDownloadResult> {
  return invoke("webdav_sync_download", { config, secretsPassphrase, restoreSecrets, selection });
}

export async function s3SyncTest(config: S3Config): Promise<void> {
  return invoke("s3_sync_test", { config });
}

export async function s3SecretStatus(config: S3Config): Promise<S3SecretStatus> {
  return invoke("s3_secret_status", { config });
}

export async function saveS3SavedSecret(config: S3Config, secretAccessKey: string): Promise<void> {
  return invoke("save_s3_saved_secret", { config, secretAccessKey });
}

export async function forgetS3SavedSecret(config: S3Config): Promise<void> {
  return invoke("forget_s3_saved_secret", { config });
}

export async function s3SyncInspect(config: S3Config, secretsPassphrase?: string): Promise<SyncSnapshotCatalog> {
  return invoke("s3_sync_inspect", { config, secretsPassphrase });
}

export async function s3SyncUpload(config: S3Config, editorSettings?: unknown, secretsPassphrase?: string, includeSecrets = false, selection?: SyncSelection): Promise<S3SyncSummary> {
  return invoke("s3_sync_upload", { config, editorSettings, secretsPassphrase, includeSecrets, selection });
}

export async function s3SyncDownload(config: S3Config, secretsPassphrase?: string, restoreSecrets = true, selection?: SyncSelection): Promise<S3DownloadResult> {
  return invoke("s3_sync_download", { config, secretsPassphrase, restoreSecrets, selection });
}

export async function snippetSyncTest(config: SnippetSyncConfig): Promise<void> {
  return invoke("snippet_sync_test", { config });
}

export async function snippetTokenStatus(config: SnippetSyncConfig): Promise<SnippetTokenStatus> {
  return invoke("snippet_token_status", { config });
}

export async function saveSnippetSavedToken(config: SnippetSyncConfig, token: string): Promise<void> {
  return invoke("save_snippet_saved_token", { config, token });
}

export async function forgetSnippetSavedToken(config: SnippetSyncConfig): Promise<void> {
  return invoke("forget_snippet_saved_token", { config });
}

export async function snippetPassphraseStatus(config: SnippetSyncConfig): Promise<SnippetPassphraseStatus> {
  return invoke("snippet_passphrase_status", { config });
}

export async function saveSnippetSavedPassphrase(config: SnippetSyncConfig, passphrase: string): Promise<void> {
  return invoke("save_snippet_saved_passphrase", { config, passphrase });
}

export async function forgetSnippetSavedPassphrase(config: SnippetSyncConfig): Promise<void> {
  return invoke("forget_snippet_saved_passphrase", { config });
}

export async function snippetSyncSettings(provider: SnippetProvider, instanceUrl?: string): Promise<SnippetSyncSettings> {
  return invoke("snippet_sync_settings", { provider, instanceUrl });
}

export async function saveSnippetSyncId(provider: SnippetProvider, snippetId?: string, instanceUrl?: string): Promise<void> {
  return invoke("save_snippet_sync_id", { provider, snippetId, instanceUrl });
}

export async function initializeSnippetSyncId(provider: SnippetProvider, snippetId: string, instanceUrl?: string): Promise<boolean> {
  return invoke("initialize_snippet_sync_id", { provider, snippetId, instanceUrl });
}

export async function retrySnippetLegacyCleanup(config: SnippetSyncConfig, expectedLegacyId?: string): Promise<SnippetSyncSettings> {
  return invoke("retry_snippet_legacy_cleanup", { config, expectedLegacyId });
}

export async function snippetSyncInspect(config: SnippetSyncConfig, snippetPassphrase?: string, secretsPassphrase?: string): Promise<SyncSnapshotCatalog> {
  return invoke("snippet_sync_inspect", { config, snippetPassphrase, secretsPassphrase });
}

export async function snippetSyncUpload(config: SnippetSyncConfig, editorSettings?: unknown, snippetPassphrase?: string, includeSecrets = false, secretsPassphrase?: string, selection?: SyncSelection, expectedRemoteContentHash?: string, automatic = false): Promise<SnippetSyncSummary> {
  return invoke("snippet_sync_upload", {
    config,
    editorSettings,
    snippetPassphrase,
    includeSecrets,
    secretsPassphrase,
    selection,
    expectedRemoteContentHash: expectedRemoteContentHash ?? (config.snippetId?.trim() ? readSnippetRemoteContentHash(config.provider, config.instanceUrl, config.snippetId) : undefined),
    automatic,
  });
}

export async function snippetSyncDownload(config: SnippetSyncConfig, snippetPassphrase?: string, restoreSecrets = false, secretsPassphrase?: string, selection?: SyncSelection): Promise<SnippetDownloadResult> {
  return invoke("snippet_sync_download", { config, snippetPassphrase, restoreSecrets, secretsPassphrase, selection });
}

export async function loadPinnedTreeNodeIds(): Promise<string[]> {
  return invoke("load_pinned_tree_node_ids");
}

export async function savePinnedTreeNodeIds(ids: string[]): Promise<void> {
  return invoke("save_pinned_tree_node_ids", { ids });
}

export async function listSystemFonts(): Promise<string[]> {
  return invoke("list_system_fonts");
}

export async function listSshConfigHosts(): Promise<SshConfigHostEntry[]> {
  return invoke("list_ssh_config_hosts");
}

export async function listLocalSshKeys(): Promise<LocalSshKey[]> {
  return invoke("list_local_ssh_keys");
}

export async function pendingOpenSqlFiles(): Promise<string[]> {
  return invoke("pending_open_sql_files");
}

export async function pendingOpenDbFiles(): Promise<string[]> {
  return invoke("pending_open_db_files");
}

export async function pendingOpenConnectionLinks(): Promise<string[]> {
  return invoke("pending_open_connection_links");
}

export async function pendingOpenAiConfigLinks(): Promise<string[]> {
  return invoke("pending_open_ai_config_links");
}

export async function pendingOpenPluginInstallLinks(): Promise<string[]> {
  return invoke("pending_open_plugin_install_links");
}

export interface ExternalSqlFileSnapshot {
  content: string;
  version: ExternalSqlFileVersion;
  encoding?: import("@/types/database").QueryTab["externalSqlEncoding"];
}

export type ExternalSqlFileStatus = { kind: "present"; sizeBytes: number; modifiedNs: string } | { kind: "missing" };

export type ExternalSqlFileWriteResult = { kind: "written"; version: ExternalSqlFileVersion } | { kind: "conflict"; currentVersion: ExternalSqlFileVersion } | { kind: "missing" };

export async function readExternalSqlFileSnapshot(path: string, maxSizeBytes?: number, encoding?: string): Promise<ExternalSqlFileSnapshot> {
  const result = await invoke<{ kind: "content"; content: string; version: ExternalSqlFileVersion; encoding?: ExternalSqlFileSnapshot["encoding"] } | { kind: "tooLarge"; sizeBytes: number; maxSizeBytes: number }>("read_external_sql_file", { path, maxSizeBytes, encoding: encoding ?? null });
  if (result.kind === "tooLarge") {
    throw new ExternalSqlFileTooLargeError(result.sizeBytes, result.maxSizeBytes);
  }
  return { content: result.content, version: result.version, ...(result.encoding ? { encoding: result.encoding } : {}) };
}

export async function readExternalSqlFile(path: string, maxSizeBytes?: number, encoding?: string): Promise<string> {
  return (await readExternalSqlFileSnapshot(path, maxSizeBytes, encoding)).content;
}

export async function inspectExternalSqlFile(path: string): Promise<ExternalSqlFileStatus> {
  return invoke("inspect_external_sql_file", { path });
}

export async function writeExternalSqlFile(path: string, content: string, options: { expectedContentHash?: string; expectedMissing?: boolean; encoding?: string } = {}): Promise<ExternalSqlFileWriteResult> {
  return invoke("write_external_sql_file", {
    path,
    content,
    expectedContentHash: options.expectedContentHash ?? null,
    expectedMissing: options.expectedMissing ?? false,
    encoding: options.encoding ?? "utf8",
  });
}

export async function saveExternalSqlFile(defaultFileName: string, content: string, filterExtension?: string, encoding?: string, defaultDirectory?: string, saveInDefaultDirectory?: boolean): Promise<{ path: string; version: ExternalSqlFileVersion } | null> {
  return invoke("save_external_sql_file", { defaultFileName, content, filterExtension, encoding: encoding ?? "utf8", defaultDirectory, ...(saveInDefaultDirectory ? { saveInDefaultDirectory } : {}) });
}

export interface SqlFileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  children: SqlFileEntry[];
  /** Last filesystem modification time in Unix milliseconds. */
  modified_at?: number;
}

export async function listSqlFilesInFolder(folderPath: string, fileFilter?: string, includeEmptyDirectories?: boolean): Promise<SqlFileEntry[]> {
  return invoke("list_sql_files_in_folder", { folderPath, fileFilter, includeEmptyDirectories });
}

export type SqlFileContentMatch = import("@/lib/savedSql/savedSqlSearch").SavedSqlSearchMatchResult & {
  path: string;
  contentHash?: string;
};

export interface SqlFileContentSearchResult {
  files: SqlFileContentMatch[];
  skippedFiles: { path: string; reason: string }[];
  truncated: boolean;
}

export async function searchSqlFileContents(roots: string[], query: string, fileFilter?: string, includeContentHash?: boolean): Promise<SqlFileContentSearchResult> {
  return invoke("search_sql_file_contents", { roots, query, fileFilter, includeContentHash });
}

export async function createSqlFileInFolder(rootPath: string, directoryPath: string, fileName: string): Promise<string> {
  return invoke("create_sql_file_in_folder", { rootPath, directoryPath, fileName });
}

export async function renameSqlFileInFolder(rootPath: string, filePath: string, fileName: string): Promise<string> {
  return invoke("rename_sql_file_in_folder", { rootPath, filePath, fileName });
}

export async function deleteSqlFileInFolder(rootPath: string, filePath: string): Promise<void> {
  return invoke("delete_sql_file_in_folder", { rootPath, filePath });
}

export async function moveSqlFileInFolder(rootPath: string, filePath: string, targetRootPath: string, directoryPath: string): Promise<string> {
  return invoke("move_sql_file_in_folder", { rootPath, filePath, targetRootPath, directoryPath });
}

export async function watchSqlFileFolder(folderPath: string, recursive: boolean, onChange: () => void): Promise<() => Promise<void>> {
  const channel = new Channel<null>();
  channel.onmessage = onChange;
  const rid = await invoke<number>("watch_sql_file_folder", { folderPath, recursive, onChange: channel });
  const resource = new Resource(rid);
  return () => resource.close();
}

export async function createSqlFolderInFolder(rootPath: string, directoryPath: string, folderName: string): Promise<string> {
  return invoke("create_sql_folder_in_folder", { rootPath, directoryPath, folderName });
}

export async function renameSqlFolderInFolder(rootPath: string, folderPath: string, folderName: string): Promise<string> {
  return invoke("rename_sql_folder_in_folder", { rootPath, folderPath, folderName });
}

export async function deleteSqlFolderInFolder(rootPath: string, folderPath: string): Promise<void> {
  return invoke("delete_sql_folder_in_folder", { rootPath, folderPath });
}

export interface GlobalSearchRequest {
  roots: string[];
  query: string;
  extensions?: string[];
  caseSensitive?: boolean;
  useRegex?: boolean;
  wholeWord?: boolean;
  limit?: number;
  /**
   * Whether the backend walker skips hidden paths and honors ignore files.
   * Omit (or `true`) for the default Quick Open behavior; pass `false` to search
   * exactly the files a raw directory listing shows (SQL file panel).
   */
  respectIgnoreRules?: boolean;
  /**
   * Maximum traversal depth using `WalkBuilder` semantics: the root itself is
   * depth 0 and its direct entries are depth 1. Omit for an unbounded walk
   * (Quick Open behavior).
   */
  maxDepth?: number;
  /** Client generated identifier used to cancel an in-flight scan. */
  searchId?: string;
}

export interface GlobalSearchMatch {
  path: string;
  fileName: string;
  /** 1-based line number. */
  line: number;
  /** 1-based char column within the line (for CodeMirror). */
  column: number;
  matchText: string;
  lineText: string;
}

export interface GlobalSearchError {
  path: string;
  message: string;
}

export interface GlobalSearchResponse {
  matches: GlobalSearchMatch[];
  errors: GlobalSearchError[];
}

export async function globalSearch(request: GlobalSearchRequest): Promise<GlobalSearchResponse> {
  return invoke("global_search", { request });
}

export async function cancelGlobalSearch(searchId: string): Promise<void> {
  return invoke("cancel_global_search", { searchId });
}

// --- AI Conversations ---

export interface AiChatMessage {
  role: string;
  content: string;
  mentions?: unknown[];
  reasoning?: string;
  kind?: "contextSummary" | "writeSqlConfirmation" | "productionWriteBlocked" | "outputTruncated";
  /** Set on the assistant message whose generation failed; persisted (mirrors dbx-core `AiChatMessage.failed`). */
  failed?: boolean;
  /** Target frozen when this assistant turn started, retained for confirmation. */
  sourceBinding?: import("@/lib/ai/aiConversationBinding").AiConversationBinding;
  /**
   * Footprint of a turn that carried a context selection (#10058). The selection
   * text is never persisted (it can be 12 000 chars and records are
   * cloud-synced), so this boolean is all a reloaded transcript has left to say
   * the turn was not empty. Absent on records written before the field existed.
   */
  selectionsOmitted?: boolean;
  /**
   * Skills this conversation has had loaded (prd 09-30 Req 13), carried on the
   * newest assistant turn of each snapshot.
   *
   * Only the fact, never the body: a body can reach 1 MiB per skill, the stored
   * message array is an unbounded column with no per-message cap, and it is
   * re-serialized in full on every save. Bodies stay in memory and are re-read
   * from disk when a request needs them — the same shape as the #10058 selection
   * footprint above, which keeps a flag instead of its payload.
   */
  loadedSkillIds?: string[];
}

export interface AiConversation {
  pluginContext?: import("@/lib/ai/aiPluginConversation").AiPluginContext;
  id: string;
  title: string;
  connectionName: string;
  /** Connection this conversation is bound to (#9902). The binding belongs to
   *  the conversation, not to whichever editor tab is active.
   *  Empty means "unbound": either persisted before session-scoped binding
   *  existed and its `connectionName` matched zero or several saved connections
   *  (names are not unique), or the bound connection was deleted. Consumers must
   *  ask the user rather than fall back to the active tab. */
  connectionId: string;
  database: string;
  /** Schema for schema-scoped engines (Postgres, Dameng); absent otherwise. */
  schema?: string;
  messages: AiChatMessage[];
  /** One editable "send later" input saved while an active run occupies the
   *  conversation (parent PRD §5). Persisted with the conversation. */
  queuedInput?: string;
  /** Ask/Agent mode the user picked for THIS conversation (#12075). Written
   *  only by a picker operation, so a capability limit (vector DB, plugin
   *  without a connection) never replaces it. Absent means "never picked": the
   *  panel then falls back to the plugin context's mode and the settings
   *  default. Plain string on purpose — a future mode must not need a schema
   *  migration, so unknown values are validated in the frontend instead. */
  assistantMode?: string;
  /** Picker action entry for this conversation, `auto` included (#9118 / R8):
   *  the record keeps the ENTRY the user chose, not the action a send routed
   *  to. Same semantics as `assistantMode`. */
  assistantAction?: string;
  /** Plugin connections the user attached to this conversation's agent runs.
   *  Plugin tools are scoped to these open connections (plus the target when it
   *  is itself a plugin connection); absent/empty means nothing is attached,
   *  which is the safe default for records written before this field existed. */
  pluginConnectionIds?: string[];
  /** Pinned to the top of the history list (#14226). Absent means unpinned, so
   *  legacy records and records written before the field existed load fine. */
  pinned?: boolean;
  /** When the user pinned it. Deliberately separate from `updatedAt` so pinning
   *  an old conversation does not make it the restore-last target. */
  pinnedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type AiRunStatus = "preparing" | "queued" | "running" | "awaiting_write_confirmation" | "completed" | "failed" | "cancelled" | "interrupted" | "pending_recoverable";

export type AiRunFifoCategory = "normal_send" | "write_confirmation_resume";

export interface AiRun {
  runId: string;
  conversationId: string;
  sessionIds: string[];
  status: AiRunStatus;
  connectionId: string;
  database: string;
  schema?: string;
  pendingConfirmation?: unknown;
  fifoCategory?: AiRunFifoCategory;
  pendingInput?: string;
  /** Highest event seq assigned to this run across all its sessions (parent
   *  PRD §8). Drives the unread baseline and the "updates while you were away"
   *  separator anchor. */
  maxSeq?: number;
  createdAt: string;
  updatedAt: string;
}

export async function saveAiConversation(conversation: AiConversation): Promise<void> {
  return invoke("save_ai_conversation", { conversation });
}

/** Patches only the plugin attachment list, so an old transcript snapshot is
 *  never re-written over newer messages (attachment toggles + repair path). */
export async function updateAiConversationPluginConnections(conversationId: string, pluginConnectionIds: string[]): Promise<void> {
  return invoke("update_ai_conversation_plugin_connections", { conversationId, pluginConnectionIds });
}

/** Writes only the pin columns (#14226). Pinning is a property toggle, so it must
 *  not rewrite the transcript: a whole-record write races every streaming
 *  snapshot and would make a failed pin stick on disk via the snapshot path.
 *  Resolves `false` when the conversation no longer exists, so the caller drops
 *  its stale row instead of confirming a pin nothing on disk carries. */
export async function saveAiConversationPin(id: string, pinned: boolean, pinnedAt?: string): Promise<boolean> {
  return invoke<boolean>("save_ai_conversation_pin", { id, pinned, pinnedAt: pinnedAt ?? null });
}

export async function loadAiConversations(): Promise<AiConversation[]> {
  return invoke("load_ai_conversations");
}

export async function deleteAiConversation(id: string): Promise<void> {
  return invoke("delete_ai_conversation", { id });
}

export async function saveAiRun(run: AiRun): Promise<void> {
  return invoke("save_ai_run", { run });
}

export async function saveAiRunState(conversation: AiConversation, run: AiRun): Promise<void> {
  return invoke("save_ai_run_state", { conversation, run });
}

export async function loadAiRuns(): Promise<AiRun[]> {
  return invoke("load_ai_runs");
}

// --- Prompt Templates ---

export interface PromptTemplate {
  id: string;
  name: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export async function loadPromptTemplates(): Promise<PromptTemplate[]> {
  return invoke("load_prompt_templates");
}

export async function savePromptTemplate(id: string, name: string, content: string): Promise<PromptTemplate> {
  return invoke("save_prompt_template", { id, name, content });
}

export async function deletePromptTemplate(id: string): Promise<void> {
  return invoke("delete_prompt_template", { id });
}

export async function getAiGlobalCustomInstructions(): Promise<string> {
  return invoke("get_ai_global_custom_instructions");
}

export async function setAiGlobalCustomInstructions(content: string): Promise<void> {
  return invoke("set_ai_global_custom_instructions", { content });
}

export async function listUserSkills(settings: UserSkillRootSettings): Promise<UserSkillsListResult> {
  return invoke("list_user_skills", { customRootEnabled: settings.customRootEnabled, customRoot: settings.customRoot });
}

export async function readUserSkills(ids: string[], settings: UserSkillRootSettings): Promise<UserSkillsReadResult> {
  return invoke("read_user_skills", { ids, customRootEnabled: settings.customRootEnabled, customRoot: settings.customRoot });
}

export async function testConnection(config: ConnectionConfig): Promise<string> {
  return invokeBackend("test_connection", { config });
}

export async function connectionParameters(config: ConnectionConfig): Promise<import("@/lib/connection/connectionParameterCatalog").ConnectionParameterMetadata> {
  return invokeBackend("connection_parameters", { config });
}

export async function testSshTunnel(config: ConnectionConfig): Promise<string> {
  return invokeBackend("test_ssh_tunnel", { config });
}

export async function testConnectionWithInfo(config: ConnectionConfig): Promise<ConnectionTestResult> {
  try {
    const result = await invoke<unknown>("test_connection_with_info", {
      config,
    });
    return normalizeConnectionTestResult(result, config);
  } catch (error) {
    if (!isTauriCommandUnavailable(error, "test_connection_with_info")) throw error;
    return normalizeConnectionTestResult(await testConnection(config), config);
  }
}

export async function changeExpiredPassword(config: ConnectionConfig, newPassword: string): Promise<void> {
  return invokeBackend("change_expired_password", { config, newPassword });
}

// ---------------------------------------------------------------------------
// Salesforce OAuth (browser redirect + device-code flows)
// ---------------------------------------------------------------------------

export async function salesforceOauthBrowserAuthorize(params: SalesforceOAuthAuthorizeParams): Promise<SalesforceOAuthToken> {
  return invokeBackend("salesforce_oauth_browser_authorize", { params });
}

export async function salesforceOauthDeviceStart(params: SalesforceOAuthAuthorizeParams): Promise<SalesforceOAuthDeviceStartResult> {
  return invokeBackend("salesforce_oauth_device_start", { params });
}

export async function salesforceOauthDevicePoll(params: SalesforceOAuthAuthorizeParams, deviceCode: string, intervalSecs: number): Promise<SalesforceOAuthDevicePollResult> {
  return invokeBackend("salesforce_oauth_device_poll", { params, deviceCode, intervalSecs });
}

export async function salesforceOauthRefresh(params: SalesforceOAuthAuthorizeParams, refreshToken: string): Promise<SalesforceOAuthRefreshResult> {
  return invokeBackend("salesforce_oauth_refresh", { params, refreshToken });
}

export async function salesforceOauthPasswordLogin(params: SalesforceOAuthAuthorizeParams, username: string, password: string): Promise<SalesforceOAuthToken> {
  return invokeBackend("salesforce_oauth_password_login", { params, username, password });
}

/** Identity of the user an established Salesforce connection is authenticated as (cached backend-side). */
export async function salesforceCurrentUser(connectionId: string): Promise<SalesforceCurrentUser> {
  return invokeBackend("salesforce_current_user", { connectionId });
}

export async function connectDb(config: ConnectionConfig, clientAttempt?: number): Promise<string> {
  return invokeBackend("connect_db", { config, clientAttempt });
}

export async function connectDbWithInfo(config: ConnectionConfig, clientAttempt?: number): Promise<ConnectionConnectResult> {
  try {
    return await invokeBackend("connect_db_with_info", { config, clientAttempt });
  } catch (error) {
    if (!isTauriCommandUnavailable(error, "connect_db_with_info")) throw error;
    return { id: await connectDb(config, clientAttempt) };
  }
}

export async function connectionDatabaseInfo(connectionId: string, database?: string): Promise<DatabaseConnectionInfo | undefined> {
  const info = await invokeBackend<DatabaseConnectionInfo | null>("connection_database_info", { connectionId, database });
  return info ?? undefined;
}

export async function saveConnectionDatabaseInfo(connectionId: string, databaseInfo: DatabaseConnectionInfo): Promise<void> {
  return invokeBackend("save_connection_database_info", {
    connectionId,
    databaseInfo,
  });
}

export interface WriteUnlockState {
  remainingMs: number;
}

export async function unlockConnectionWrites(connectionId: string, durationSecs: number): Promise<number> {
  const state = await invokeBackend<WriteUnlockState>("unlock_connection_writes", { connectionId, durationSecs });
  return state.remainingMs;
}

export async function lockConnectionWrites(connectionId: string): Promise<void> {
  return invokeBackend("lock_connection_writes", { connectionId });
}

export async function connectionWriteUnlockState(connectionId: string): Promise<number> {
  const state = await invokeBackend<WriteUnlockState>("connection_write_unlock_state", { connectionId });
  return state.remainingMs;
}

export async function connectionFinalProxyPort(config: ConnectionConfig): Promise<number> {
  return invokeBackend("connection_final_proxy_port", { config });
}

export async function disconnectDb(connectionId: string, clientAttempt?: number): Promise<void> {
  return invokeBackend("disconnect_db", { connectionId, clientAttempt });
}

export async function sessionCredentialStatus(connectionId: string): Promise<boolean> {
  return invokeBackend("session_credential_status", { connectionId });
}

export async function forgetSessionCredential(connectionId: string): Promise<void> {
  return invokeBackend("forget_session_credential", { connectionId });
}

export async function replaceNacosSessionCredential(connectionId: string, username: string, password: string): Promise<void> {
  return invokeBackend("replace_nacos_session_credential", { connectionId, username, password });
}

export async function checkConnectionHealth(connectionId: string): Promise<void> {
  return invokeBackend("check_connection_health", { connectionId });
}

/**
 * Read-only counterpart of `checkConnectionHealth`: reports whether the connection still has a
 * pool, without probing or mutating anything (#4339).
 *
 * Liveness events must be confirmed through this, never through `checkConnectionHealth`: the
 * latter removes unhealthy pools and is the path `ensureConnected` uses to trigger a reconnect.
 */
export async function connectionIsOpen(connectionId: string): Promise<boolean> {
  return invokeBackend("connection_is_open", { connectionId });
}

export async function prewarmConnection(connectionId: string, database?: string, catalog?: string, clientSessionId?: string): Promise<void> {
  return invokeBackend("prewarm_connection", { connectionId, database, catalog, clientSessionId });
}

export async function connectionIdentifierQuote(connectionId: string, database?: string): Promise<string | undefined> {
  const quote = await invoke<string | null>("connection_identifier_quote", {
    connectionId,
    database,
  });
  return quote ?? undefined;
}

export async function closeDatabaseConnection(connectionId: string, database: string): Promise<boolean> {
  return invoke("close_database_connection", { connectionId, database });
}

export async function listDatabases(connectionId: string): Promise<DatabaseInfo[]> {
  return invoke("list_databases", { connectionId });
}

export async function listSqlServerSidebarDatabases(connectionId: string): Promise<DatabaseInfo[] | null> {
  return invoke("list_sqlserver_sidebar_databases", { connectionId });
}

export async function listDatabaseMetadata(connectionId: string): Promise<DatabaseInfo[]> {
  return invoke("list_database_metadata", { connectionId });
}

export async function listDatabaseStorage(connectionId: string, databases: string[]): Promise<DatabaseStorageInfo[]> {
  return invoke("list_database_storage", { connectionId, databases });
}

export async function listXuguTablespaces(connectionId: string, database?: string): Promise<XuguTablespaceInfo[]> {
  return invoke("list_xugu_tablespaces", { connectionId, database });
}

export async function getSqlServerCompletionContext(connectionId: string, database: string): Promise<SqlServerCompletionContext> {
  return invoke("get_sqlserver_completion_context", { connectionId, database });
}

export async function listDorisCatalogs(connectionId: string): Promise<CatalogInfo[]> {
  return invoke("list_doris_catalogs", { connectionId });
}

export async function listDorisCatalogDatabases(connectionId: string, catalog: string): Promise<DatabaseInfo[]> {
  return invoke("list_doris_catalog_databases", { connectionId, catalog });
}

export async function listSqlServerLinkedServers(connectionId: string): Promise<LinkedServerInfo[]> {
  return invoke("list_sqlserver_linked_servers", { connectionId });
}

export async function listSqlServerLinkedServerCatalogs(connectionId: string, server: string): Promise<DatabaseInfo[]> {
  return invoke("list_sqlserver_linked_server_catalogs", {
    connectionId,
    server,
  });
}

export async function listSqlServerLinkedServerSchemas(connectionId: string, server: string, catalog: string): Promise<string[]> {
  return invoke("list_sqlserver_linked_server_schemas", {
    connectionId,
    server,
    catalog,
  });
}

export async function listSqlServerLinkedServerTables(connectionId: string, server: string, catalog: string, schema: string, filter?: string, limit?: number, offset?: number): Promise<TableInfo[]> {
  return invoke("list_sqlserver_linked_server_tables", {
    connectionId,
    server,
    catalog,
    schema,
    filter,
    limit,
    offset,
  });
}

export async function saveSchemaCache(cacheKey: string, payload: unknown): Promise<void> {
  return invoke("save_schema_cache", { cacheKey, payload });
}

export async function loadSchemaCache<T = unknown>(cacheKey: string): Promise<T | null> {
  return invoke("load_schema_cache", { cacheKey });
}

export async function deleteSchemaCachePrefix(prefix: string): Promise<void> {
  return invoke("delete_schema_cache_prefix", { prefix });
}

export async function listTables(
  connectionId: string,
  database: string,
  schema: string,
  filter?: string,
  limit?: number,
  offset?: number,
  objectTypes?: SidebarObjectKind[],
  catalog?: string,
  tableNameFilter?: import("@/types/database").TableNameFilter,
  exactIdentity?: boolean,
  pageTableRoots?: boolean,
): Promise<TableInfo[]> {
  return invoke("list_tables", {
    connectionId,
    database,
    schema,
    filter,
    limit,
    offset,
    objectTypes,
    catalog,
    tableNameFilter,
    ...(exactIdentity ? { exactIdentity: true } : {}),
    ...(pageTableRoots ? { pageTableRoots: true } : {}),
  });
}

/** Child tables of one parent table (TDengine super table), paged on demand. */
export async function listTableChildren(connectionId: string, database: string, schema: string, parentName: string, limit?: number, offset?: number): Promise<TableInfo[]> {
  return invoke("list_table_children", { connectionId, database, schema, parentName, limit, offset });
}

export async function getTableComment(connectionId: string, database: string, schema: string, table: string, catalog?: string, exactIdentity?: boolean): Promise<string | null> {
  return invoke("get_table_comment", {
    connectionId,
    database,
    schema,
    table,
    catalog,
    ...(exactIdentity ? { exactIdentity: true } : {}),
  });
}

export async function getMysqlTableAutoIncrement(connectionId: string, database: string, table: string): Promise<string | null> {
  return invoke("get_mysql_table_auto_increment", { connectionId, database, table });
}

export async function listObjects(
  connectionId: string,
  database: string,
  schema: string,
  objectTypes?: (SidebarObjectKind | "EVENT")[],
  filter?: string,
  limit?: number,
  offset?: number,
  catalog?: string,
  tableNameFilter?: import("@/types/database").TableNameFilter,
  executionId?: string,
  options?: boolean | import("@/types/database").MetadataReadOptions,
): Promise<ObjectInfo[]> {
  const readOptions = typeof options === "object" ? options : undefined;
  return invoke("list_objects", {
    connectionId,
    database,
    schema,
    objectTypes,
    filter,
    limit,
    offset,
    catalog: readOptions?.catalog ?? catalog,
    tableNameFilter,
    executionId,
    ...(readOptions?.identityMode ? { identityMode: readOptions.identityMode } : {}),
    ...(readOptions?.lightweight !== undefined ? { lightweight: readOptions.lightweight } : {}),
    ...(options === true ? { exactIdentity: true } : {}),
  });
}

export async function listObjectStatistics(connectionId: string, database: string, schema: string, exactIdentity?: boolean): Promise<ObjectStatistics[]> {
  return invoke("list_object_statistics", { connectionId, database, schema, ...(exactIdentity ? { exactIdentity: true } : {}) });
}

export async function listCompletionObjects(connectionId: string, database: string, schema: string): Promise<ObjectInfo[]> {
  return invoke("list_completion_objects", { connectionId, database, schema });
}

export async function completionAssistantSearch(request: CompletionAssistantRequest): Promise<CompletionAssistantResponse> {
  return invoke("completion_assistant_search", { request });
}

export async function getObjectSource(connectionId: string, database: string, schema: string, name: string, objectType: ObjectSourceKind, signature?: string, relationName?: string, options?: import("@/types/database").MetadataReadOptions): Promise<ObjectSource> {
  return invoke("get_object_source", {
    connectionId,
    database,
    schema,
    name,
    objectType,
    signature,
    relationName,
    ...(options?.identityMode ? { identityMode: options.identityMode } : {}),
    ...(options?.catalog !== undefined ? { catalog: options.catalog } : {}),
  });
}

export async function getEventInfo(connectionId: string, database: string, schema: string, name: string): Promise<MysqlEventInfo> {
  return invoke("get_event_info", { connectionId, database, schema, name });
}

export async function listSchemas(connectionId: string, database: string, applyVisibleFilter = false): Promise<string[]> {
  return invoke("list_schemas", { connectionId, database, applyVisibleFilter });
}

export async function listSchemaInfos(connectionId: string, database: string): Promise<SchemaInfo[]> {
  return invoke("list_schema_infos", { connectionId, database });
}

export async function getCustomTypeDetails(connectionId: string, database: string, schema: string, name: string): Promise<CustomTypeDetails> {
  return invoke("get_custom_type_details", { connectionId, database, schema, name });
}

export function nativeJobOpenContext(connectionId: string, database: string): Promise<NativeJobContext> {
  return invokeBackend("native_job_open_context", { connectionId, database });
}
export function nativeJobList(request: NativeJobListRequest): Promise<NativeJobList> {
  return invokeBackend("native_job_list", { request });
}
export function nativeJobReferences(request: NativeJobReferenceListRequest): Promise<NativeJobReferenceCatalog> {
  return invokeBackend("native_job_references", { request });
}
export function nativeJobRead(target: NativeJobRef): Promise<NativeJobDetails> {
  return invokeBackend("native_job_read", { target });
}
export function nativeJobPrepare(mutation: NativeJobRequest): Promise<NativeJobPreparedPlan> {
  return invokeBackend("native_job_prepare", { mutation });
}
export function nativeJobApply(planId: string): Promise<NativeJobOperationStatus> {
  return invokeBackend("native_job_apply", { planId });
}
export function nativeJobStatus(operationId: string, observe?: boolean): Promise<NativeJobOperationStatus> {
  return invokeBackend("native_job_status", { operationId, ...(observe ? { observe: true } : {}) });
}
export function nativeJobCancel(operationId: string): Promise<NativeJobOperationStatus> {
  return invokeBackend("native_job_cancel", { operationId });
}

export async function getOracleTypeManagementSnapshot(connectionId: string, database: string, owner: string, name: string, knownObjects: OracleTypeManagementObjectKey[] = []): Promise<OracleTypeManagementSnapshot> {
  return invoke("get_oracle_type_management_snapshot", { connectionId, database, owner, name, knownObjects });
}
export function buildOracleTypeManagementSql(input: OracleTypeManagementSqlInput): Promise<OracleTypeManagementSqlResult> {
  return invoke("build_oracle_type_management_sql", { input });
}
export function verifyOracleTypeData(input: OracleTypeDataRequest): Promise<OracleTypeDataResult> {
  return invoke("verify_oracle_type_data", { input });
}
export function prepareOracleTypeEvolution(input: OracleTypeEvolutionRequest): Promise<OracleTypeEvolutionManifest> {
  return invoke("prepare_oracle_type_evolution", { input });
}
export async function getColumns(connectionId: string, database: string, schema: string, table: string, catalog?: string, clientSessionId?: string, currentSchema?: string, exactIdentity?: boolean): Promise<ColumnInfo[]> {
  return invoke("get_columns", {
    connectionId,
    database,
    schema,
    table,
    catalog,
    clientSessionId,
    currentSchema,
    ...(exactIdentity ? { exactIdentity: true } : {}),
  });
}

export interface TableMetadataBatchRequest {
  columnsAndIndexesOnly?: boolean;
  connectionId: string;
  database: string;
  tables: { schema: string; name: string }[];
}
export interface TableMetadataBatchEntry {
  table: { schema: string; name: string };
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
}
export async function getTableMetadataBatch(request: TableMetadataBatchRequest): Promise<TableMetadataBatchEntry[]> {
  return invoke("get_table_metadata_batch", { request });
}

export async function getPluginTableMetadata(request: PluginTableMetadataRequest): Promise<PluginTableMetadata> {
  return invoke("get_plugin_table_metadata", { request });
}

export async function getSqlServerColumnMetadata(connectionId: string, database: string, schema: string, table: string): Promise<SqlServerColumnMetadata[]> {
  return invoke("get_sqlserver_column_metadata", {
    connectionId,
    database,
    schema,
    table,
  });
}

export async function loadSchemaDiffMetadata(connectionId: string, database: string, schema: string, tables: readonly string[]): Promise<SchemaDiffTableMetadataBatch> {
  return invoke("load_schema_diff_metadata", {
    connectionId,
    database,
    schema,
    tables: [...tables],
  });
}

export interface TableColumnsResult {
  table_name: string;
  columns: ColumnInfo[];
  error?: string;
}

export async function getAllColumns(connectionId: string, database: string, schema: string): Promise<TableColumnsResult[]> {
  return invoke("get_all_columns", { connectionId, database, schema });
}

export async function listDataTypes(connectionId: string, database: string): Promise<string[]> {
  return invoke("list_data_types", { connectionId, database });
}

export async function executeQuery(
  connectionId: string,
  database: string,
  sql: string,
  schema?: string,
  executionId?: string,
  options?: {
    maxRows?: number;
    catalog?: string;
    fetchSize?: number;
    pageSize?: number;
    rowOffset?: number;
    resultSessionId?: string;
    clientSessionId?: string;
    timeoutSecs?: number;
    executionMode?: "simple" | "postgres_read_only_transaction";
  },
): Promise<QueryResult> {
  try {
    return await invoke("execute_query", {
      connectionId,
      database,
      sql,
      schema,
      executionId,
      ...options,
    });
  } catch (error) {
    throw new BackendErrorException(error);
  }
}

export async function executeConditionalUpdate(
  connectionId: string,
  database: string,
  sql: string,
  schema?: string,
  executionId?: string,
  options?: {
    maxRows?: number;
    catalog?: string;
    fetchSize?: number;
    pageSize?: number;
    rowOffset?: number;
    resultSessionId?: string;
    clientSessionId?: string;
    timeoutSecs?: number;
    executionMode?: "simple" | "postgres_read_only_transaction";
    typeRecovery?: import("@/types/database").TypeRecoveryContext;
  },
): Promise<QueryResult> {
  try {
    return await invoke("execute_conditional_update", {
      connectionId,
      database,
      sql,
      schema,
      executionId,
      ...options,
    });
  } catch (error) {
    throw new BackendErrorException(error);
  }
}

export async function executeMulti(
  connectionId: string,
  database: string,
  sql: string,
  schema?: string,
  executionId?: string,
  options?: {
    /** Local-only precondition, never serialized. */
    assertDestination?: () => void;
    maxRows?: number;
    catalog?: string;
    fetchSize?: number;
    pageSize?: number;
    rowOffset?: number;
    maxResultBytes?: number;
    resultKeyColumns?: string[];
    tableDataPreview?: boolean;
    deferLobs?: boolean;
    resultSessionId?: string;
    clientSessionId?: string;
    timeoutSecs?: number;
    useTransaction?: boolean;
    continueOnError?: boolean;
    executionMode?: "simple";
    /** MySQL auto-commit tabs: keep a transaction the user opened explicitly
     *  (`BEGIN` / `START TRANSACTION`) open across executions until COMMIT /
     *  ROLLBACK instead of rolling it back when the batch ends. */
    preserveExplicitTransaction?: boolean;
    /** Oracle SQL editor: fail a statement whose PL/SQL object stays INVALID. */
    reportCompilationErrors?: boolean;
  },
): Promise<QueryResult[]> {
  const { assertDestination, ...invokeOptions } = options ?? {};
  assertDestination?.();
  const diagnosticsEnabled = isDebugLoggingEnabled();
  const startedAt = diagnosticsEnabled ? performance.now() : 0;
  try {
    const results = await invoke<QueryResult[]>("execute_multi", {
      connectionId,
      database,
      sql,
      schema,
      executionId,
      ...invokeOptions,
    });
    if (diagnosticsEnabled) {
      appendDebugLog("info", "[DBX][query-transport:tauri]", {
        traceId: executionId?.slice(0, 8),
        totalMs: Math.round(performance.now() - startedAt),
        resultCount: results.length,
        rowCounts: results.map((result) => result.rows.length),
        columnCounts: results.map((result) => result.columns.length),
      });
    }
    return results;
  } catch (error) {
    if (diagnosticsEnabled) {
      appendDebugLog("warn", "[DBX][query-transport:tauri:error]", {
        traceId: executionId?.slice(0, 8),
        totalMs: Math.round(performance.now() - startedAt),
      });
    }
    throw new BackendErrorException(error);
  }
}

export interface ExecuteMultiProgress {
  executionId: string;
  statementIndex: number;
  completed: number;
  total: number;
  success: boolean;
  executionTimeMs: number;
  affectedRows: number;
  error?: BackendError;
}

export async function subscribeQueryMessages(executionId: string, onMessages: (messages: import("@/types/database").QueryMessage[]) => void): Promise<() => void> {
  return listen<{ executionId: string; messages: import("@/types/database").QueryMessage[] }>("query-messages", (event) => {
    if (event.payload.executionId === executionId) onMessages(event.payload.messages);
  });
}

export async function executeMultiWithProgress(
  connectionId: string,
  database: string,
  sql: string,
  onProgress: (progress: ExecuteMultiProgress) => void,
  schema?: string,
  options?: {
    assertDestination?: () => void;
    maxRows?: number;
    catalog?: string;
    fetchSize?: number;
    pageSize?: number;
    rowOffset?: number;
    maxResultBytes?: number;
    resultKeyColumns?: string[];
    tableDataPreview?: boolean;
    deferLobs?: boolean;
    resultSessionId?: string;
    clientSessionId?: string;
    timeoutSecs?: number;
    useTransaction?: boolean;
    continueOnError?: boolean;
    executionMode?: "simple";
    preserveExplicitTransaction?: boolean;
    /** Oracle SQL editor: fail a statement whose PL/SQL object stays INVALID. */
    reportCompilationErrors?: boolean;
    executionId?: string;
  },
): Promise<QueryResult[]> {
  const executionId = options?.executionId ?? uuid();
  const { executionId: _executionId, assertDestination, ...invokeOptions } = options ?? {};
  const unlisten = await listen<ExecuteMultiProgress>("query-batch-progress", (event) => {
    if (event.payload.executionId === executionId) onProgress(event.payload);
  });
  try {
    assertDestination?.();
    return await invoke("execute_multi", { connectionId, database, sql, schema, executionId, ...invokeOptions });
  } catch (error) {
    throw new BackendErrorException(error);
  } finally {
    unlisten();
  }
}

export async function refreshConnections(): Promise<void> {
  return invoke("refresh_connections");
}

export async function cancelQueryAndWait(executionId: string): Promise<{ requested: boolean; terminal: boolean }> {
  return invokeBackend("cancel_conditional_update", { executionId });
}

export async function cancelQuery(executionId: string): Promise<boolean> {
  return invoke("cancel_query", { executionId });
}

export interface ConditionalUpdateCancellationResult {
  requested: boolean;
  terminal: boolean;
  databaseTerminal?: boolean;
}

export async function cancelConditionalUpdate(executionId: string, options?: { cancel?: boolean; typeRecovery?: import("@/types/database").TypeExecutionBinding }): Promise<ConditionalUpdateCancellationResult> {
  return invoke("cancel_conditional_update", { executionId, ...options });
}

export async function readLargeValueChunk(request: import("./http").LargeValueRequest, reportOutcome = false): Promise<import("./http").LargeValueChunk> {
  if (reportOutcome) {
    const { unwrapSnapshotCompletion } = await import("@/lib/export/snapshotCompletion");
    return unwrapSnapshotCompletion(await invoke("read_large_value_chunk", { request, reportOutcome: true }));
  }
  return invoke("read_large_value_chunk", { request });
}

export async function releaseLargeValue(request: import("./http").LargeValueRequest): Promise<boolean> {
  return invoke("release_large_value", { request });
}

export async function downloadLargeValue(request: import("./http").LargeValueRequest, filePath: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await invoke("download_large_value", { request, filePath });
  // A native command may already have persisted the file; this only retires its local caller.
  signal?.throwIfAborted();
}

export async function exportSnapshotResult(request: import("./http").SnapshotExportRequest, filePath: string, signal?: AbortSignal, reportOutcome = false): Promise<void> {
  signal?.throwIfAborted();
  if (reportOutcome) {
    const { unwrapSnapshotCompletion } = await import("@/lib/export/snapshotCompletion");
    unwrapSnapshotCompletion(await invoke("export_snapshot_result", { request, filePath, reportOutcome: true }));
    return;
  }
  await invoke("export_snapshot_result", { request, filePath });
  signal?.throwIfAborted();
}

export async function closeQuerySession(connectionId: string, database: string, sessionId: string, clientSessionId?: string, catalog?: string, txnSessionId?: string): Promise<boolean> {
  return invoke("close_query_session", {
    connectionId,
    database,
    sessionId,
    clientSessionId,
    catalog,
    txnSessionId,
  });
}

export async function closeClientConnectionSession(connectionId: string, database: string, clientSessionId: string, catalog?: string, reportCompletion = false): Promise<boolean> {
  return invoke("close_client_connection_session", {
    connectionId,
    database,
    clientSessionId,
    catalog,
    ...(reportCompletion ? { reportCompletion: true } : {}),
  });
}

export async function executeBatch(connectionId: string, database: string, statements: string[], schema?: string, timeoutSecs?: number, useTransaction?: boolean, boundStatements?: BlobBoundStatement[]): Promise<QueryResult> {
  return invoke("execute_batch", {
    connectionId,
    database,
    statements,
    schema,
    timeoutSecs,
    useTransaction,
    boundStatements,
  });
}

export async function executeScript(connectionId: string, database: string, sql: string, schema?: string): Promise<QueryResult> {
  return invoke("execute_script", { connectionId, database, sql, schema });
}

export async function executeScriptWith2pc(connectionId: string, database: string, statements: string[], schema?: string, destructiveConfirmed = false): Promise<TransactionLog> {
  return invoke("execute_script_with_2pc", {
    connectionId,
    database,
    statements,
    schema,
    destructiveConfirmed,
  });
}

export async function executeInTransaction(connectionId: string, database: string, statements: string[], schema?: string, catalog?: string, boundStatements?: BlobBoundStatement[]): Promise<QueryResult> {
  return invoke("execute_in_transaction", {
    connectionId,
    database,
    statements,
    schema,
    catalog,
    boundStatements,
  });
}

export async function beginManualTransaction(connectionId: string, database: string, schema?: string, catalog?: string, workspaceClientSessionId?: string): Promise<string> {
  return invokeBackend("begin_manual_transaction", { connectionId, database, schema, catalog, ...(workspaceClientSessionId === undefined ? {} : { workspaceClientSessionId }) });
}

export async function executeInManualTransaction(
  txnSessionId: string,
  sql: string,
  database: string,
  schema?: string,
  maxRows?: number,
  tableDataPreview?: boolean,
  pageSize?: number,
  resultSessionId?: string,
  classificationSql?: string,
  executionId?: string,
  timeoutSecs?: number,
  boundStatements?: BlobBoundStatement[],
  deferLobs?: boolean,
  reportCompilationErrors?: boolean,
  preservePartialResults?: boolean,
): Promise<QueryResult[]> {
  return invokeBackend("execute_in_manual_transaction", {
    txnSessionId,
    sql,
    database,
    schema,
    maxRows,
    tableDataPreview,
    pageSize,
    resultSessionId,
    classificationSql,
    executionId,
    timeoutSecs,
    boundStatements,
    deferLobs,
    reportCompilationErrors,
    preservePartialResults,
  });
}

export async function commitManualTransaction(txnSessionId: string): Promise<QueryResult> {
  return invokeBackend("commit_manual_transaction", { txnSessionId });
}

export async function rollbackManualTransaction(txnSessionId: string): Promise<QueryResult> {
  return invokeBackend("rollback_manual_transaction", { txnSessionId });
}

export async function analyzeSqlReferences(sql: string, dialect?: string): Promise<SqlReferenceAnalysis> {
  return invoke("analyze_sql_references", { sql, dialect });
}

export async function analyzeSqlSyntax(sql: string, dialect?: string): Promise<SqlSyntaxDiagnostic[]> {
  return invoke("analyze_sql_syntax", { sql, dialect });
}

export async function analyzeSqlEditor(sql: string, dialect?: string): Promise<SqlEditorAnalysis> {
  return invoke("analyze_sql_editor", { sql, dialect });
}

export async function findStatementAtCursor(sql: string, cursorPos: number, databaseType?: DatabaseType, syntaxDialect?: SqlStatementSyntaxDialect): Promise<string> {
  return invoke("find_statement_at_cursor", { sql, cursorPos, databaseType, syntaxDialect });
}

export async function prepareQueryPaginationExecutionPlan(options: QueryPaginationExecutionPlanOptions): Promise<QueryPaginationExecutionPlan> {
  return invoke("prepare_query_pagination_execution_plan", { options });
}

export async function buildSortedQuerySql(options: SortedQuerySqlOptions): Promise<QuerySqlBuildResult> {
  return invoke("build_sorted_query_sql", { options });
}

export async function buildExplainSql(options: BuildExplainSqlOptions): Promise<ExplainSqlBuildResult> {
  return invoke("build_explain_sql", { options });
}

export async function buildCreateUserSql(username: string, password: string, tablespace: string): Promise<string> {
  return invoke("build_create_user_sql", { username, password, tablespace });
}

export async function getExplainInfo(connectionId: string, database: string | undefined, schema: string | undefined, sql: string, mode: string, executionId?: string, timeoutSecs?: number): Promise<string | undefined> {
  // Preserve Agent/driver errors so the explain view can show the actionable cause.
  return invoke<string>("get_explain_info", {
    connectionId,
    database,
    schema,
    sql,
    mode,
    ...(executionId ? { executionId } : {}),
    ...(timeoutSecs === undefined ? {} : { timeoutSecs }),
  });
}

/** Plugin Host API: what the host and this connection can plan. Never connects. */
export async function getPluginPlanCapabilities(connectionId: string): Promise<PluginPlanCapabilities> {
  return invoke<PluginPlanCapabilities>("get_plugin_plan_capabilities", { connectionId });
}

/**
 * Plugin Host API: acquires the estimated plan for caller-supplied SQL. The
 * backend generates and owns the EXPLAIN statement; the request cannot carry one.
 */
export async function getPluginEstimatedPlan(request: PluginPlanRequest): Promise<PluginPlanResult> {
  return invoke<PluginPlanResult>("get_plugin_estimated_plan", { request });
}

/**
 * Plugin Host API (`host.data:read`): one read-only statement on a connection
 * the user granted to `pluginId`. The backend enforces permission, grant, and gate.
 */
export async function queryPluginData(pluginId: string, request: PluginDataQueryRequest): Promise<PluginDataQueryResult> {
  return invoke<PluginDataQueryResult>("query_plugin_data", { pluginId, request });
}

export async function getPluginDataGrants(pluginId: string): Promise<PluginDataGrant[]> {
  return invoke<PluginDataGrant[]>("get_plugin_data_grants", { pluginId });
}

export async function setPluginDataGrant(pluginId: string, connectionId: string, granted: boolean): Promise<PluginDataGrant[]> {
  return invoke<PluginDataGrant[]>("set_plugin_data_grant", { pluginId, connectionId, granted });
}

export async function buildDroppedFilePreviewSql(options: DroppedFilePreviewSqlOptions): Promise<string | undefined> {
  const result = await invoke<string | null>("build_dropped_file_preview_sql", {
    options,
  });
  return result ?? undefined;
}

export async function buildTableSelectSql(options: BuildTableSelectSqlOptions): Promise<string> {
  return invoke("build_table_select_sql", { options, includeDatabaseName: options.includeDatabaseName === true });
}

export async function buildDatabaseSearchSql(options: DatabaseSearchSqlOptions): Promise<DatabaseSearchSql | null> {
  return invoke("build_database_search_sql", { options });
}

export async function buildDatabaseSearchColumnsSql(options: import("@/lib/database/databaseSearchColumns").DatabaseSearchColumnsSqlOptions): Promise<{ sql: string } | null> {
  return invoke("build_database_search_columns_sql", { options });
}

export async function buildDatabaseSearchProbeSql(options: import("@/lib/database/databaseSearchProbe").DatabaseSearchProbeSqlOptions): Promise<{ sql: string; includedIndices: number[] } | null> {
  return invoke("build_database_search_probe_sql", { options });
}

export async function buildDatabaseStructureSearchSql(options: DatabaseStructureSearchSqlOptions): Promise<DatabaseStructureSearchSql | null> {
  return invoke("build_database_structure_search_sql", { options });
}

export async function supportsDatabaseStructureSearch(databaseType?: DatabaseType, driverProfile?: string): Promise<boolean> {
  return invoke("supports_database_structure_search", { databaseType, driverProfile });
}

export async function buildSearchResultWhere(options: SearchResultWhereOptions): Promise<string> {
  return invoke("build_search_result_where", { options });
}

export async function buildRenameObjectSql(options: BuildRenameObjectSqlOptions): Promise<string> {
  return invoke("build_rename_object_sql", { options });
}

export async function buildRenameDatabaseSql(options: { databaseType?: DatabaseType; oldName: string; newName: string; terminateConnections: boolean; identifierQuote?: string }): Promise<string> {
  return invoke("build_rename_database_sql", {
    databaseType: options.databaseType,
    oldName: options.oldName,
    newName: options.newName,
    terminateConnections: options.terminateConnections,
    identifierQuote: options.identifierQuote,
  });
}

export async function buildMysqlRenameDatabaseSql(options: MysqlRenameDatabaseSqlOptions): Promise<MysqlRenameDatabaseStatements> {
  return invoke("build_mysql_rename_database_sql", { options });
}

export async function buildRenameDatabasePreflightSql(options: { databaseType?: DatabaseType; databaseName: string }): Promise<string> {
  return invoke("build_rename_database_preflight_sql", {
    databaseType: options.databaseType,
    databaseName: options.databaseName,
  });
}

export async function buildCreateDatabaseSql(options: CreateDatabaseSqlOptions): Promise<string> {
  return invoke("build_create_database_sql", { options });
}

export async function buildDuckDbAttachDatabaseSql(path: string, name: string): Promise<string> {
  return invoke("build_duckdb_attach_database_sql", {
    options: { path, name },
  });
}

export async function buildSqliteAttachDatabaseSql(path: string, name: string): Promise<string> {
  return invoke("build_sqlite_attach_database_sql", {
    options: { path, name },
  });
}

export async function buildDropObjectSql(options: DropObjectSqlOptions): Promise<string> {
  return invoke("build_drop_object_sql", { options });
}

export async function buildDropTableSql(options: TableAdminSqlOptions): Promise<string> {
  return invoke("build_drop_table_sql", { options });
}

export async function buildDropTableChildObjectSql(options: DropTableChildObjectSqlOptions): Promise<string> {
  return invoke("build_drop_table_child_object_sql", { options });
}

export async function buildEmptyTableSql(options: TableAdminSqlOptions): Promise<string> {
  return invoke("build_empty_table_sql", { options });
}

export async function buildTruncateTableSql(options: TableAdminSqlOptions): Promise<string> {
  return invoke("build_truncate_table_sql", { options });
}

export async function buildVacuumTableSql(options: VacuumTableSqlOptions): Promise<string> {
  return invoke("build_vacuum_table_sql", { options });
}

export async function buildMysqlAutoIncrementSql(options: MysqlAutoIncrementSqlOptions): Promise<string> {
  return invoke("build_mysql_auto_increment_sql", { options });
}

export async function buildDropDatabaseSql(options: DatabaseNameSqlOptions): Promise<string> {
  return invoke("build_drop_database_sql", { options });
}

export async function buildCreateSchemaSql(options: SchemaNameSqlOptions): Promise<string> {
  return invoke("build_create_schema_sql", { options });
}

export async function buildUpdateDatabasePropertiesSql(options: DatabasePropertyEditSqlOptions): Promise<string> {
  return invoke("build_update_database_properties_sql", { options });
}

export async function buildDropSchemaSql(options: SchemaNameSqlOptions): Promise<string> {
  return invoke("build_drop_schema_sql", { options });
}

export async function buildDuplicateTableStructureSql(options: DuplicateTableStructureSqlOptions): Promise<string> {
  return invoke("build_duplicate_table_structure_sql", { options });
}

export async function buildCopyTableDataSql(options: CopyTableDataSqlOptions): Promise<string> {
  return invoke("build_copy_table_data_sql", { options });
}

export async function buildExecutableObjectSourceStatements(input: BuildEditableObjectSourceSqlInput): Promise<string[]> {
  return invoke("build_executable_object_source_statements", { input });
}

export async function buildNewObjectSourceStatements(input: BuildEditableObjectSourceSqlInput): Promise<NewObjectSourceStatements> {
  return invoke("build_new_object_source_statements", { input });
}

export async function validateOracleExecutableObjectSource(input: ValidateOracleExecutableObjectSourceInput): Promise<void> {
  return invoke("validate_oracle_executable_object_source", { input });
}

export async function prepareOracleTriggerSql(input: OracleTriggerSqlInput): Promise<PreparedOracleTriggerSql> {
  return invoke("prepare_oracle_trigger_sql", { input });
}

export async function fingerprintOracleRoutineObjectSource(input: FingerprintOracleRoutineObjectSourceInput): Promise<string> {
  return invoke("fingerprint_oracle_routine_object_source", { input });
}

export async function buildExecutableObjectSourceSql(input: BuildEditableObjectSourceSqlInput): Promise<string> {
  return invoke("build_executable_object_source_sql", { input });
}

export async function buildEditableObjectSource(input: BuildEditableObjectSourceSqlInput): Promise<string> {
  return invoke("build_editable_object_source", { input });
}

export async function buildOracleObjectExportSql(input: BuildEditableObjectSourceSqlInput): Promise<string> {
  return invoke("build_oracle_object_export_sql", { input });
}

export async function buildRoutineRenameObjectSourceStatements(input: BuildRoutineRenameObjectSourceInput): Promise<string[]> {
  return invoke("build_routine_rename_object_source_statements", { input });
}

export async function rewriteOracleRoutineReferences(input: RewriteOracleRoutineReferencesInput): Promise<string> {
  return invoke("rewrite_oracle_routine_references", { input });
}

export async function rewriteOracleTableReferences(input: OracleTableReferenceRewriteInput): Promise<string> {
  return invoke("rewrite_oracle_table_references", { input });
}

export async function buildViewDdlSql(input: BuildViewDdlInput): Promise<string> {
  return invoke("build_view_ddl_sql", { input });
}

export async function parseOracleObjectName(input: string): Promise<string> {
  return invoke("parse_oracle_object_name", { input });
}

export async function buildOracleViewRenameSource(input: OracleViewRenameSourceInput): Promise<OracleViewRenameSource> {
  return invoke("build_oracle_view_rename_source", { input });
}

export async function reviewOracleViewRenameSource(input: OracleViewRenameSourceInput): Promise<OracleViewRenameSourceReview> {
  return invoke("review_oracle_view_rename_source", { input });
}

export async function buildTableStructureChangeSql(options: BuildTableStructureChangeSqlOptions, starrocks?: StarRocksAlterOptions, mysqlTableCharset?: MysqlTableCharsetChange): Promise<TableStructureChangeSql> {
  return invoke("build_table_structure_change_sql", { options, starrocks, mysqlTableCharset });
}

export async function buildTableOwnerChangeSql(options: BuildTableOwnerChangeSqlOptions): Promise<TableStructureChangeSql> {
  return invoke("build_table_owner_change_sql", { options });
}

export async function buildTablePartitionOperationSql(options: TablePartitionSqlOptions): Promise<TableStructureChangeSql> {
  return invoke("build_table_partition_operation_sql", { options });
}

export async function buildCreatePartitionedTableSql(options: BuildCreatePartitionedTableSqlOptions): Promise<TableStructureChangeSql> {
  return invoke("build_create_partitioned_table_sql", { options: options.options, partitioning: options.partitioning });
}

export async function previewSqliteTableStructureChange(connectionId: string, database: string, options: BuildTableStructureChangeSqlOptions): Promise<SqliteTableStructureChangePreview> {
  return invoke("preview_sqlite_table_structure_change", {
    connectionId,
    database,
    options,
  });
}

export async function applySqliteTableStructureChange(connectionId: string, database: string, options: BuildTableStructureChangeSqlOptions, schemaRevision: string): Promise<QueryResult> {
  return invoke("apply_sqlite_table_structure_change", {
    connectionId,
    database,
    options,
    schemaRevision,
  });
}

export async function buildCreateTableSql(options: BuildTableStructureChangeSqlOptions, serverVersion?: string, dialectOptions?: CreateTableDialectOptions): Promise<TableStructureChangeSql> {
  return invoke("build_create_table_sql", { options, serverVersion, dialectOptions });
}

export async function buildSingleColumnAlterSql(options: BuildSingleColumnAlterSqlOptions): Promise<TableStructureChangeSql> {
  return invoke("build_single_column_alter_sql", { options });
}

export async function analyzeEditableQueryEditability(sql: string): Promise<QueryEditability> {
  return invoke("analyze_editable_query_editability", { sql });
}

/// A server-side check that must pass before `statements` may run. Without a
/// primary key a row is addressed by matching every column value, so the same
/// predicate can match rows outside the loaded page; `sql` counts the matches
/// of a predicate the save actually sends, and the save must be refused with
/// `message` unless the returned count is at most `maxMatchedRows`.
export interface DataGridSaveGuard {
  sql: string;
  maxMatchedRows: number;
  /** Set for predicates built from a physical row locator that must still match. */
  minMatchedRows?: number;
  message: string;
  minMessage?: string;
}

export interface BlobBoundStatement {
  previewSql: string;
  sql: string;
  blobParameters: string[];
}

export type DataGridRollbackUnavailableReason = "missing_primary_key" | "generated_insert_key" | "unrestorable_deleted_row" | "unsupported_engine" | "no_rollback_sql";

export interface DataGridSavePreparation {
  validationError?: string;
  statements: string[];
  rollbackStatements: string[];
  executionSchema?: string;
  keylessGuards?: DataGridSaveGuard[];
  boundStatements?: BlobBoundStatement[];
  rollbackGuards?: DataGridSaveGuard[];
  rollbackExpectedAffectedRows?: number;
  rollbackUnavailableReason?: DataGridRollbackUnavailableReason;
  rollbackBoundStatements?: BlobBoundStatement[];
}

export async function prepareDataGridSave(options: DataGridSaveStatementOptions, driverProfile?: string): Promise<DataGridSavePreparation> {
  const { quoteIdentifiers = true, ...saveOptions } = options;
  return invoke("prepare_data_grid_save", { options: saveOptions, driverProfile, quoteIdentifiers });
}

export async function extractDataGridSelection(request: DataGridExtractRequest): Promise<DataGridExtractResult> {
  return invoke("extract_data_grid_selection", { request });
}

export async function buildDataGridCopyUpdateStatements(options: DataGridCopyUpdateStatementOptions): Promise<string[]> {
  return invoke("build_data_grid_copy_update_statements", { options });
}

export async function buildDataGridCopyInsertStatement(options: DataGridCopyInsertStatementOptions): Promise<string | undefined> {
  const result = await invoke<string | null>("build_data_grid_copy_insert_statement", { options });
  return result ?? undefined;
}

export async function buildDataGridContextFilterCondition(options: DataGridContextFilterConditionOptions): Promise<string | undefined> {
  const result = await invoke<string | null>("build_data_grid_context_filter_condition", { options });
  return result ?? undefined;
}

export async function buildDmlChangePreviewSql(options: DmlChangePreviewSqlOptions): Promise<DmlChangePreviewSqlResult> {
  return invoke("build_dml_change_preview_sql", { options });
}

export async function buildDataGridColumnValueFilterCondition(options: DataGridColumnValueFilterConditionOptions): Promise<string | undefined> {
  const result = await invoke<string | null>("build_data_grid_column_value_filter_condition", { options });
  return result ?? undefined;
}

export async function buildDataGridColumnValuesFilterCondition(options: DataGridColumnValuesFilterConditionOptions): Promise<string | undefined> {
  const result = await invoke<string | null>("build_data_grid_column_values_filter_condition", { options });
  return result ?? undefined;
}

export async function buildDataGridColumnDistinctValuesSql(options: DataGridColumnDistinctValuesSqlOptions): Promise<string> {
  return invoke("build_data_grid_column_distinct_values_sql", { options });
}

export async function buildDataGridCountSql(options: DataGridCountSqlOptions): Promise<string> {
  return invoke("build_data_grid_count_sql", { options });
}

export async function buildDataGridConditionalUpdateSql(options: DataGridConditionalUpdateSqlOptions): Promise<string | undefined> {
  const result = await invoke<string | null>("build_data_grid_conditional_update_sql", { options });
  return result ?? undefined;
}

export async function buildHiveTablePropertiesSql(options: HiveTablePropertiesSqlOptions): Promise<string> {
  return invoke("build_hive_table_properties_sql", { options });
}

export async function buildExportInsertStatements(options: BuildExportInsertStatementsOptions): Promise<string[]> {
  return invoke("build_export_insert_statements", { options });
}

export async function buildExportSqlInsert(options: BuildExportSqlInsertOptions): Promise<string> {
  return invoke("build_export_sql_insert", { options });
}

export async function buildDatabaseSqlExport(options: BuildDatabaseSqlExportOptions): Promise<string> {
  return invoke("build_database_sql_export", { options });
}

export async function prepareDataCompare(options: DataComparePreparationOptions): Promise<DataComparePreparation> {
  return invoke("prepare_data_compare", { options });
}

export async function prepareDataCompareFromTables(options: DataCompareFromTablesOptions): Promise<DataCompareFromTablesPreparation> {
  return invoke("prepare_data_compare_from_tables", { options });
}

export async function prepareDataCompareMissingTarget(options: import("@/lib/dataGrid/dataCompare").DataCompareMissingTargetOptions): Promise<DataCompareFromTablesPreparation> {
  return invoke("prepare_data_compare_missing_target", { options });
}

export async function buildDataCompareSyncPlan(options: DataCompareSyncPlanOptions): Promise<DataCompareSyncPlan> {
  return invoke("build_data_compare_sync_plan", { options });
}

export async function listIndexes(connectionId: string, database: string, schema: string, table: string, catalog?: string, exactIdentity?: boolean): Promise<IndexInfo[]> {
  return invoke("list_indexes", {
    connectionId,
    database,
    schema,
    table,
    catalog,
    ...(exactIdentity ? { exactIdentity: true } : {}),
  });
}

export async function listReferenceKeyColumns(connectionId: string, database: string, schema: string, table: string, catalog?: string): Promise<string[]> {
  return invoke("list_reference_key_columns", {
    connectionId,
    database,
    schema,
    table,
    catalog,
  });
}

export async function listReferenceKeys(connectionId: string, database: string, schema: string, table: string, catalog?: string): Promise<ReferenceKeyInfo[]> {
  return invoke("list_reference_keys", {
    connectionId,
    database,
    schema,
    table,
    catalog,
  });
}

export async function listForeignKeys(connectionId: string, database: string, schema: string, table: string, catalog?: string, exactIdentity?: boolean): Promise<ForeignKeyInfo[]> {
  return invoke("list_foreign_keys", {
    connectionId,
    database,
    schema,
    table,
    catalog,
    ...(exactIdentity ? { exactIdentity: true } : {}),
  });
}

export async function listForeignKeysForDatabase(connectionId: string, database: string, schema: string, catalog?: string, executionId?: string): Promise<Record<string, ForeignKeyInfo[]>> {
  return invoke("list_foreign_keys_for_database", { connectionId, database, schema, catalog, executionId });
}

export async function listTriggers(connectionId: string, database: string, schema: string, table: string, catalog?: string, options?: boolean | import("@/types/database").MetadataReadOptions): Promise<TriggerInfo[]> {
  const readOptions = typeof options === "object" ? options : undefined;
  return invoke("list_triggers", {
    connectionId,
    database,
    schema,
    table,
    catalog: readOptions?.catalog ?? catalog,
    ...(readOptions?.identityMode ? { identityMode: readOptions.identityMode } : {}),
    ...(options === true ? { exactIdentity: true } : {}),
  });
}

export async function listConstraints(connectionId: string, database: string, schema: string, table: string, catalog?: string, exactIdentity?: boolean): Promise<ConstraintInfo[]> {
  return invoke("list_constraints", {
    connectionId,
    database,
    schema,
    table,
    catalog,
    ...(exactIdentity ? { exactIdentity: true } : {}),
  });
}

export async function listPartitions(connectionId: string, database: string, schema: string, table: string, catalog?: string): Promise<PartitionInfo[]> {
  return invoke("list_partitions", {
    connectionId,
    database,
    schema,
    table,
    catalog,
  });
}

export interface TablePartitionStatus {
  isPartitionedParent: boolean;
  isPartition: boolean;
  isForeign: boolean;
}

export async function getTablePartitionStatus(connectionId: string, database: string, schema: string, table: string): Promise<TablePartitionStatus> {
  return invoke("get_table_partition_status", {
    connectionId,
    database,
    schema,
    table,
  });
}

export async function getTablePartitioning(connectionId: string, database: string, schema: string, table: string): Promise<import("@/types/database").PgTablePartitioning> {
  return invoke("get_table_partitioning", {
    connectionId,
    database,
    schema,
    table,
  });
}

export async function listDorisPartitions(connectionId: string, database: string, schema: string, table: string, catalog?: string): Promise<import("@/types/database").DorisPartitionsResult> {
  return invoke("list_doris_partitions", {
    connectionId,
    database,
    schema,
    table,
    catalog,
  });
}

export async function listInvalidIndexes(connectionId: string, database: string, schema: string, table: string): Promise<string[]> {
  return invoke("list_invalid_indexes", {
    connectionId,
    database,
    schema,
    table,
  });
}

export async function listSubpartitions(connectionId: string, database: string, schema: string, table: string, catalog?: string): Promise<SubpartitionInfo[]> {
  return invoke("list_subpartitions", {
    connectionId,
    database,
    schema,
    table,
    catalog,
  });
}

export async function getTableDdl(connectionId: string, database: string, schema: string, table: string, objectType?: ObjectSourceKind, catalog?: string, portable = false, exactIdentity?: boolean, separateIndexes?: boolean, explicitOwner?: string): Promise<string> {
  return invoke("get_table_ddl", {
    connectionId,
    database,
    schema,
    table,
    objectType,
    catalog,
    portable,
    ...(exactIdentity ? { exactIdentity: true } : {}),
    ...(separateIndexes ? { separateIndexes: true } : {}),
    ...(explicitOwner !== undefined ? { explicitOwner } : {}),
  });
}

export async function getTableDisplayDdl(connectionId: string, database: string, schema: string, table: string, objectType?: ObjectSourceKind, catalog?: string, separateIndexes?: boolean, explicitOwner?: string): Promise<string> {
  return invoke("get_table_ddl", {
    connectionId,
    database,
    schema,
    table,
    objectType,
    catalog,
    includePostgresAccess: true,
    ...(separateIndexes ? { separateIndexes: true } : {}),
    ...(explicitOwner !== undefined ? { explicitOwner } : {}),
    portable: false,
  });
}

export async function getOpenGaussIntervalPartitionSnapshot(connectionId: string, database: string, schema: string, table: string): Promise<string> {
  return invoke("get_table_ddl", { connectionId, database, schema, table, intervalPartitionSnapshotOnly: true });
}

export async function prepareSchemaDiff(options: SchemaDiffPreparationOptions): Promise<SchemaDiffPreparation> {
  return schemaDiffPreparationFromWire(await invoke<SchemaDiffPreparationWire>("prepare_schema_diff", { options: schemaDiffPreparationToWire(options) }));
}

export async function listDialectDataTypes(dialectName: string): Promise<string[]> {
  return invoke("list_dialect_data_types", { dialectName });
}

export async function generateSchemaSyncSql(
  diffs: TableDiff[],
  databaseType: DatabaseType,
  targetSchema?: string,
  functionDiffs?: FunctionDiff[],
  sequenceDiffs?: SequenceDiff[],
  ruleDiffs?: RuleDiff[],
  ownerDiffs?: OwnerDiff[],
  cascadeDelete?: boolean,
  compareCharset?: boolean,
  targetServerVersion?: string,
): Promise<string> {
  return invoke("generate_schema_sync_sql", {
    diffs,
    databaseType,
    targetSchema,
    functionDiffs: functionDiffsToWire(functionDiffs ?? []),
    sequenceDiffs: sequenceDiffs ?? [],
    ruleDiffs: ruleDiffs ?? [],
    ownerDiffs: ownerDiffs ?? [],
    cascadeDelete: cascadeDelete ?? false,
    compareCharset: compareCharset ?? true,
    ...(targetServerVersion ? { targetServerVersion } : {}),
  });
}

export async function generateSchemaSyncPlan(input: SelectedSchemaDiffInput, options: GenerateSchemaSyncPlanOptions): Promise<SchemaSyncSqlPlan> {
  return invoke("generate_schema_sync_plan", {
    ...input,
    ...options,
    functionDiffs: functionDiffsToWire(input.functionDiffs),
  });
}

export async function listFunctions(connectionId: string, database: string, schema: string): Promise<FunctionInfo[]> {
  return (await invoke<FunctionInfoWire[]>("list_functions", { connectionId, database, schema })).map(functionInfoFromWire);
}

export function loadSchemaDiffRoutines(connectionId: string, database: string, schema: string, selectedRoutines?: string[], options?: OracleRoutineReadOptions): Promise<OracleRoutineSnapshot> {
  return invoke("load_schema_diff_routines", { connectionId, database, schema, ...(selectedRoutines === undefined ? {} : { selectedRoutines }), ...options });
}

export function prepareOracleRoutineSave(input: OracleRoutineSaveInput): Promise<OracleRoutineOperation> {
  return invoke("prepare_oracle_routine_save", { input });
}

export function prepareOracleRoutinePlan(input: OracleRoutinePlanInput): Promise<OracleRoutinePlan> {
  return invoke("prepare_oracle_routine_plan", { input });
}

export function prepareOracleRoutineRecovery(operationId: string): Promise<OracleRoutinePlan> {
  return invoke("prepare_oracle_routine_recovery", { operationId });
}

export function executeOracleRoutineOperation(operationId: string, approvedSql: string): Promise<OracleRoutineOperation> {
  return invoke("execute_oracle_routine_operation", { operationId, approvedSql });
}

export function observeOracleRoutineOperation(operationId: string, refreshReadback = false): Promise<OracleRoutineOperationObservation> {
  return invoke("observe_oracle_routine_operation", { operationId, refreshReadback });
}

export function updateOracleRoutineOperationReferences(retainOperationIds: string[], releaseOperationIds: string[]): Promise<void> {
  return invoke("update_oracle_routine_operation_references", { retainOperationIds, releaseOperationIds });
}

export async function listSequences(connectionId: string, database: string, schema: string, withLastValues: boolean): Promise<SequenceInfo[]> {
  return invoke("list_sequences", {
    connectionId,
    database,
    schema,
    withLastValues,
  });
}

export async function listRules(connectionId: string, database: string, schema: string): Promise<RuleInfo[]> {
  return invoke("list_rules", { connectionId, database, schema });
}

export async function listOwners(connectionId: string, database: string, schema: string): Promise<OwnerInfo[]> {
  return invoke("list_owners", { connectionId, database, schema });
}

export async function getTableOwner(connectionId: string, database: string, schema: string, table: string): Promise<string | null> {
  return invoke("get_table_owner", { connectionId, database, schema, table });
}

export async function listExtensions(connectionId: string, database: string, schema?: string): Promise<ExtensionInfo[]> {
  return invoke("list_extensions", { connectionId, database, schema });
}

export async function listAvailableExtensions(connectionId: string, database: string): Promise<ExtensionInfo[]> {
  return invoke("list_available_extensions", { connectionId, database });
}

export async function listEventTriggers(connectionId: string, database: string): Promise<EventTriggerInfo[]> {
  return invoke("list_event_triggers", { connectionId, database });
}

// --- Docs ---

export async function collectDocsSnapshot(connectionId: string, database: string, schemas: string[], tables: string[], projectName?: string): Promise<SchemaSnapshot> {
  return invoke("docs_collect_snapshot", { connectionId, database, schemas, tables, projectName });
}

export interface DocsCollectProgress {
  completed: number;
  total: number;
  current: string;
}

export async function collectDocsSnapshotForExport(connectionId: string, database: string, schemas: string[], tables: string[], onProgress: (progress: DocsCollectProgress) => void): Promise<SchemaSnapshot> {
  const channel = new Channel<DocsCollectProgress>();
  channel.onmessage = onProgress;
  return invoke("docs_collect_snapshot_for_export", { connectionId, database, schemas, tables, projectName: database, onProgress: channel });
}

export async function loadDocsAnnotations(connectionId: string): Promise<AnnotationFile | null> {
  return invoke("docs_load_annotations", { connectionId });
}

export async function applyDocsAnnotations(connectionId: string, snapshot: SchemaSnapshot, annotations: AnnotationFile): Promise<SchemaSnapshot> {
  return invoke("docs_apply_annotations", { connectionId, snapshot, annotations });
}

export async function saveDocsAnnotations(connectionId: string, annotations: AnnotationFile): Promise<void> {
  return invoke("docs_save_annotations", { connectionId, annotations });
}

export async function exportDocsHtml(filePath: string, snapshot: SchemaSnapshot, annotations: AnnotationFile, lang: string): Promise<void> {
  return invoke("docs_export_html", { filePath, snapshot, annotations, lang });
}

export async function saveConnections(configs: ConnectionConfig[], removedIds: string[] = []): Promise<void> {
  return invoke("save_connections", { configs, removedIds });
}

export async function loadConnections(legacySidebarShowUserAdmin?: boolean): Promise<ConnectionConfig[]> {
  return legacySidebarShowUserAdmin === undefined ? invoke("load_connections") : invoke("load_connections", { legacySidebarShowUserAdmin });
}

export async function loadTunnelProfiles(): Promise<TunnelProfile[]> {
  return invoke("load_tunnel_profiles");
}

export async function saveTunnelProfiles(profiles: TunnelProfile[]): Promise<void> {
  return invoke("save_tunnel_profiles", { profiles });
}

export async function testTunnelProfile(profile: TunnelProfile): Promise<string> {
  return invoke("test_tunnel_profile", { profile });
}

export async function listSshAgentIdentities(sshAgentSockPath: string): Promise<SshAgentIdentity[]> {
  return invoke("list_ssh_agent_identities", { sshAgentSockPath });
}

export async function resolveSshPrompt(resolution: SshPromptResolution): Promise<void> {
  await invoke("resolve_ssh_prompt", { resolution });
}

export async function readKeychainPassword(service: string): Promise<string> {
  return invoke("read_keychain_password", { service, account: null });
}

export async function readKeychainPasswords(services: string[]): Promise<[string, string][]> {
  return invoke("read_keychain_passwords", { services });
}

export async function decryptConfig(payload: unknown, passphrase: string): Promise<string> {
  const { decryptConfig: decryptConfigPayload } = await import("@/lib/backend/configCrypto");
  return decryptConfigPayload(payload as any, passphrase);
}

export async function listPlugins(): Promise<InstalledPlugin[]> {
  return invoke("list_plugins");
}

export async function listPluginTrustedKeys(): Promise<PluginTrustedKey[]> {
  return invoke("list_plugin_trusted_keys");
}

export async function savePluginTrustedKey(keyId: string, publicKey: string): Promise<PluginTrustedKey[]> {
  return invoke("save_plugin_trusted_key", { keyId, publicKey });
}

export async function removePluginTrustedKey(keyId: string): Promise<PluginTrustedKey[]> {
  return invoke("remove_plugin_trusted_key", { keyId });
}

export async function listPluginRepositories(): Promise<PluginRepository[]> {
  return invoke("list_plugin_repositories");
}

export async function savePluginRepository(repository: PluginRepository): Promise<PluginRepository[]> {
  return invoke("save_plugin_repository", { repository });
}

export async function removePluginRepository(repositoryId: string): Promise<PluginRepository[]> {
  return invoke("remove_plugin_repository", { repositoryId });
}

export async function fetchPluginMarketplaceCatalogs(): Promise<PluginRepositoryCatalogResult[]> {
  return invoke("fetch_plugin_marketplace_catalogs");
}

export async function installMarketplacePlugin(request: PluginMarketplaceInstallRequest): Promise<PluginInstallResult> {
  return invoke("install_marketplace_plugin", { request });
}

export async function installPluginPackage(pathOrFile: string | File, allowUnsigned = false): Promise<PluginInstallResult> {
  if (typeof pathOrFile !== "string") throw new Error("Desktop plugin installation requires a local .dbxp file path");
  return invoke("install_plugin_package", { path: pathOrFile, allowUnsigned });
}

export async function installPluginPackageFromUrl(url: string, allowUnsigned = false): Promise<PluginInstallResult> {
  return invoke("install_plugin_package_from_url", { url, allowUnsigned });
}

export async function rollbackPlugin(pluginId: string): Promise<PluginRollbackResult> {
  return invoke("rollback_plugin", { pluginId });
}

export async function uninstallPlugin(pluginId: string): Promise<InstalledPlugin[]> {
  return invoke("uninstall_plugin", { pluginId });
}

export async function activatePlugin(pluginId: string): Promise<ActivePluginSession[]> {
  return invoke("activate_plugin", { pluginId });
}

export async function listActivePlugins(): Promise<ActivePluginSession[]> {
  return invoke("list_active_plugins");
}

export async function stopPlugin(pluginId: string): Promise<void> {
  return invoke("stop_plugin", { pluginId });
}

export async function invokePlugin<T = unknown>(pluginId: string, method: string, params: unknown = null, timeoutMs?: number): Promise<T> {
  return invoke("invoke_plugin", { pluginId, method, params, timeoutMs });
}

export async function invokePluginConnectionAction(config: ConnectionConfig, actionId: string): Promise<PluginConnectionActionResult> {
  return invoke("invoke_plugin_connection_action", { config, actionId });
}

export async function notifyPlugin(pluginId: string, method: string, params: unknown = null): Promise<void> {
  return invoke("notify_plugin", { pluginId, method, params });
}

export async function sendPluginBinary(pluginId: string, channel: string, dataBase64: string): Promise<void> {
  return invoke("send_plugin_binary", { pluginId, channel, dataBase64 });
}

export interface PluginLocalFileHandle {
  /** Opaque uuid string from the Rust registry — never a number (JS doubles lose precision above 2^53). */
  handleId: string;
  name: string;
  size: number;
  contentType: string;
  write: boolean;
  /** Only for files expanded out of a dropped folder: '/'-separated path relative to the dropped folder root. */
  relativePath?: string;
}

export interface PluginLocalFileChunk {
  dataBase64: string;
  length: number;
  eof: boolean;
}

export interface PluginLocalFileWriteResult {
  written: number;
  nextOffset: number;
}

// The native open/save dialogs run on the Rust side: the host never passes
// paths into the plugin-file registry, it only receives handles for what the
// user picked. Only the OS drop flow goes through openDroppedPluginLocalFiles:
// the Rust command accepts exactly the paths its own drop pipeline granted to
// this webview (one open attempt per granted path); a granted folder expands
// to its contained files on the Rust side, and `truncated` flags any cap
// cutoff so partial delivery is visible to the plugin.
export interface PluginDroppedFilesResult {
  dropId: string;
  files: PluginLocalFileHandle[];
  truncated: boolean;
}

export async function openDroppedPluginLocalFiles(pluginId: string, paths: string[]): Promise<PluginDroppedFilesResult> {
  return invoke("plugin_file_open_dropped", { pluginId, paths });
}

export async function pickPluginLocalFiles(pluginId: string, multiple: boolean): Promise<PluginLocalFileHandle[]> {
  return invoke("plugin_file_pick_files", { pluginId, multiple });
}

export async function savePluginLocalFileAs(pluginId: string, defaultFileName: string): Promise<PluginLocalFileHandle | null> {
  return invoke("plugin_file_save_as", { pluginId, defaultFileName });
}

export async function readPluginLocalFileChunk(pluginId: string, handleId: string, offset: number, length?: number): Promise<PluginLocalFileChunk> {
  return invoke("plugin_file_read", { pluginId, handleId, offset, length });
}

export async function writePluginLocalFileChunk(pluginId: string, handleId: string, offset: number, dataBase64: string): Promise<PluginLocalFileWriteResult> {
  return invoke("plugin_file_write", { pluginId, handleId, offset, dataBase64 });
}

export async function closePluginLocalFile(pluginId: string, handleId: string): Promise<void> {
  return invoke("plugin_file_close", { pluginId, handleId });
}

export async function pickPluginLocalFolder(pluginId: string, sessionId: string, readOnly?: boolean, defaultRef?: string): Promise<{ folderHandleId: string; name: string; id?: string; label: string } | null> {
  return invoke("plugin_file_pick_folder", {
    pluginId,
    sessionId,
    readOnly: readOnly === true,
    defaultRef: defaultRef || null,
  });
}

/** Recently granted project folders as opaque ids plus masked labels; paths stay in the host. */
export async function recentPluginLocalFolders(pluginId: string): Promise<Array<{ id: string; name: string; label: string; needsConfirmation?: boolean }>> {
  return invoke("plugin_file_recent_folders", { pluginId });
}

/** Revoke one saved folder grant, releasing live handles opened through it. */
export async function forgetPluginLocalFolderGrant(pluginId: string, reference: string): Promise<boolean> {
  return invoke("plugin_file_forget_folder_grant", { pluginId, reference });
}

/** Reopen a previously granted folder by opaque id without a dialog; the host re-validates the grant and rejects (it never resolves null) when the reference is unknown, the directory is gone or its identity changed. */
export async function openPluginLocalFolderByRef(pluginId: string, reference: string, sessionId: string): Promise<{ folderHandleId: string; name: string; id?: string; label: string }> {
  return invoke("plugin_file_open_folder_ref", { pluginId, sessionId, reference });
}

/** Release the folder grants created by one workbench session; sibling workbenches keep theirs. */
export async function closePluginSessionFolders(pluginId: string, sessionId: string): Promise<number> {
  return invoke("plugin_file_folder_close_session", { pluginId, sessionId });
}

export async function listPluginLocalFolder(pluginId: string, folderHandleId: string, options?: { subPath?: string; extensions?: string[] }): Promise<{ entries: Array<{ name: string; relativePath: string; kind: "file" | "directory"; size?: number; modifiedAt?: number }>; truncated: boolean }> {
  return invoke("plugin_file_folder_list", {
    pluginId,
    folderHandleId,
    subPath: options?.subPath ?? null,
    extensions: options?.extensions ?? null,
  });
}

export async function readPluginLocalFolderText(pluginId: string, folderHandleId: string, relativePath: string): Promise<string> {
  return invoke("plugin_file_folder_read_text", { pluginId, folderHandleId, relativePath });
}

export async function readPluginLocalFolderBinary(pluginId: string, folderHandleId: string, relativePath: string): Promise<string> {
  return invoke("plugin_file_folder_read_binary", { pluginId, folderHandleId, relativePath });
}

/** Reads a granted folder entry for an editor tab. The text, encoding and
 *  version come from the descriptor Rust verified, so an entry replaced after the
 *  check cannot change what the tab shows. Handing the file to another
 *  application is deliberately not offered: that hand-off can only carry a name,
 *  which the other process would re-open. */
export async function readPluginLocalFolderEditorEntry(pluginId: string, folderHandleId: string, relativePath: string, maxSizeBytes?: number, encoding?: string): Promise<{ path: string; content: string; version: ExternalSqlFileVersion; encoding: NonNullable<ExternalSqlFileSnapshot["encoding"]> }> {
  return invoke("plugin_file_folder_open_entry", { pluginId, folderHandleId, relativePath, maxSizeBytes: maxSizeBytes ?? null, encoding: encoding ?? null });
}

export async function inspectPluginLocalFolderEditorEntry(pluginId: string, folderHandleId: string, relativePath: string): Promise<ExternalSqlFileStatus> {
  return invoke("plugin_file_folder_inspect_entry", { pluginId, folderHandleId, relativePath });
}

export async function writePluginLocalFolderText(pluginId: string, folderHandleId: string, relativePath: string, content: string, create = true): Promise<void> {
  return invoke("plugin_file_folder_write_text", { pluginId, folderHandleId, relativePath, content, create });
}

export async function writePluginLocalFolderEditorEntry(pluginId: string, folderHandleId: string, relativePath: string, content: string, encoding = "auto", options: { expectedContentHash?: string; expectedMissing?: boolean } = {}): Promise<ExternalSqlFileWriteResult> {
  return invoke("plugin_file_folder_write_editor_entry", {
    pluginId,
    folderHandleId,
    relativePath,
    content,
    encoding,
    expectedContentHash: options.expectedContentHash ?? null,
    expectedMissing: options.expectedMissing ?? false,
  });
}

export async function writePluginLocalFolderBinary(pluginId: string, folderHandleId: string, relativePath: string, dataBase64: string, create = true, offset?: number, finish?: boolean): Promise<void> {
  // An offset means a chunked write for large files: chunks are staged and the
  // chunk carrying `finish` replaces the destination. Without an offset the
  // whole file is replaced atomically.
  return invoke("plugin_file_folder_write_binary", {
    pluginId,
    folderHandleId,
    relativePath,
    dataBase64,
    create,
    ...(offset === undefined ? {} : { offset }),
    ...(finish === undefined ? {} : { finish }),
  });
}

export async function closePluginLocalFolder(pluginId: string, folderHandleId: string): Promise<void> {
  return invoke("plugin_file_folder_close", { pluginId, folderHandleId });
}

export async function openPluginMedia(pluginId: string, method: string, params: Record<string, unknown>): Promise<string> {
  return invoke("plugin_media_open", { pluginId, method, params });
}

export async function closePluginMedia(pluginId: string, token: string): Promise<void> {
  return invoke("plugin_media_close", { pluginId, token });
}

export async function getPluginUiStorage(pluginId: string, key: string): Promise<unknown> {
  return invoke("plugin_ui_storage_get", { pluginId, key });
}

export async function setPluginUiStorage(pluginId: string, key: string, value: unknown): Promise<void> {
  return invoke("plugin_ui_storage_set", { pluginId, key, value });
}

export async function deletePluginUiStorage(pluginId: string, key: string): Promise<void> {
  return invoke("plugin_ui_storage_delete", { pluginId, key });
}

export async function listPluginFilesystemEntries(pluginId: string, providerId: string, options: { connectionId?: string; uri?: string; cursor?: string; limit?: number } = {}): Promise<PluginFilesystemListResult> {
  return invoke("list_plugin_filesystem_entries", { pluginId, providerId, ...options });
}

export async function readPluginFilesystemFile(pluginId: string, providerId: string, uri: string, options: { connectionId?: string; maxBytes?: number } = {}): Promise<PluginFilesystemReadResult> {
  return invoke("read_plugin_filesystem_file", { pluginId, providerId, uri, ...options });
}

export async function writePluginFilesystemFile(pluginId: string, providerId: string, uri: string, dataBase64: string, options: { connectionId?: string; create?: boolean; overwrite?: boolean; etag?: string } = {}): Promise<PluginFilesystemMutationResult> {
  return invoke("write_plugin_filesystem_file", { pluginId, providerId, uri, dataBase64, create: options.create === true, overwrite: options.overwrite === true, connectionId: options.connectionId, etag: options.etag });
}

export async function createPluginFilesystemDirectory(pluginId: string, providerId: string, uri: string, connectionId?: string): Promise<PluginFilesystemMutationResult> {
  return invoke("create_plugin_filesystem_directory", { pluginId, providerId, uri, connectionId });
}

export async function deletePluginFilesystemEntry(pluginId: string, providerId: string, uri: string, options: { connectionId?: string; recursive?: boolean } = {}): Promise<PluginFilesystemMutationResult> {
  return invoke("delete_plugin_filesystem_entry", { pluginId, providerId, uri, connectionId: options.connectionId, recursive: options.recursive === true });
}

export async function renamePluginFilesystemEntry(pluginId: string, providerId: string, sourceUri: string, targetUri: string, options: { connectionId?: string; overwrite?: boolean } = {}): Promise<PluginFilesystemMutationResult> {
  return invoke("rename_plugin_filesystem_entry", { pluginId, providerId, sourceUri, targetUri, connectionId: options.connectionId, overwrite: options.overwrite === true });
}

export async function readPluginAsset(pluginId: string, path: string): Promise<PluginUiAssetPayload> {
  return invoke("read_plugin_asset", { pluginId, path });
}

export async function readPluginUiEntry(pluginId: string): Promise<PluginUiAssetPayload> {
  return invoke("read_plugin_ui_entry", { pluginId });
}

export async function readPluginUiAsset(pluginId: string, path: string): Promise<PluginUiAssetPayload> {
  return invoke("read_plugin_ui_asset", { pluginId, path });
}

export async function subscribePluginEvents(onEvent: (event: PluginEvent) => void, onBinary?: (event: PluginBinaryEvent) => void): Promise<UnlistenFn> {
  const unlistenEvent = await listen<PluginEvent>("dbx-plugin-event", (event) => onEvent(event.payload));
  const unlistenBinary = await listen<PluginBinaryEvent>("dbx-plugin-binary", (event) => onBinary?.(event.payload));
  return () => {
    unlistenEvent();
    unlistenBinary();
  };
}

/**
 * Subscribe to host observation events (`host.observe:*`). The plugin bridge
 * filters each event by the workbench plugin's declared permissions; the
 * sidecar fan-out lives in the Rust shell.
 *
 * `onGap` receives the host's explicit drop notices when the bus could not
 * keep up. Event `id` gaps are not drop signals: ids are host-global while
 * delivery is permission-filtered.
 */
export async function subscribeHostObservations(onEvent: (event: PluginHostObservationEvent) => void, onGap?: (gap: PluginHostObservationGap) => void): Promise<UnlistenFn> {
  const unlistenEvent = await listen<PluginHostObservationEvent>(HOST_OBSERVATION_EVENT, (event) => onEvent(event.payload));
  const unlistenGap = onGap ? await listen<PluginHostObservationGap>(HOST_OBSERVATION_GAP_EVENT, (event) => onGap(event.payload)) : undefined;
  return () => {
    unlistenEvent();
    unlistenGap?.();
  };
}

/**
 * Register a plugin workbench as an observer of the host observation bus.
 *
 * The shell's bridges stay subscribed for the whole process, so the Rust bus
 * cannot infer observers from its receivers; it only builds payloads for
 * categories with registered interest. `ownerId` is per workbench mount (two
 * tabs of one plugin are refcounted separately); the permissions are read from
 * the installed manifest on the Rust side.
 */
export async function setPluginObservationInterest(ownerId: string, pluginId: string): Promise<void> {
  await invoke("set_plugin_observation_interest", { ownerId, pluginId });
}

/** Drop the interest registered by `setPluginObservationInterest`. */
export async function clearPluginObservationInterest(ownerId: string): Promise<void> {
  await invoke("clear_plugin_observation_interest", { ownerId });
}

/**
 * Subscribe to backend connection-liveness messages (#4339).
 *
 * The listener receives the message unwrapped; the web transport's SSE handler parses the same
 * shape, so the store can stay transport-agnostic.
 */
export async function subscribeConnectionLiveness(onEvent: (event: ConnectionLivenessMessage) => void): Promise<UnlistenFn> {
  return listen<ConnectionLivenessMessage>("dbx-connection-liveness", (event) => onEvent(event.payload));
}

/**
 * 订阅后端「空闲自动断开」事件（issue #12112）。
 *
 * 后端在连接池因空闲超过 `idle_disconnect_secs` 关闭时发送 `dbx:connection-idle-closed`；
 * 监听器收到的就是载荷本身（前端把该连接标记为未连接并保留已打开页签）。
 */
export async function subscribeConnectionIdleClosed(onEvent: (event: ConnectionIdleClosedEvent) => void): Promise<UnlistenFn> {
  return listen<ConnectionIdleClosedEvent>("dbx:connection-idle-closed", (event) => onEvent(event.payload));
}

export async function listJdbcDrivers(): Promise<JdbcDriverInfo[]> {
  return invoke("list_jdbc_drivers");
}

export async function listJdbcMavenBundles(): Promise<JdbcMavenBundleInfo[]> {
  return invoke("list_jdbc_maven_bundles");
}

export async function listJdbcLocalBundles(): Promise<JdbcLocalBundleInfo[]> {
  return invoke("list_jdbc_local_bundles");
}

export async function importJdbcDrivers(paths: (string | File)[]): Promise<JdbcDriverInfo[]> {
  if (paths.some((path) => typeof path !== "string")) {
    throw new Error("Desktop JDBC driver import requires local file paths");
  }
  return invoke("import_jdbc_drivers", { paths });
}

export async function installJdbcDriverFromMaven(coordinate: string, repositories: string[] = []): Promise<JdbcDriverInfo[]> {
  return invoke("install_jdbc_driver_from_maven", {
    request: { coordinate, repositories },
  });
}

export async function installPrestoSqlJdbcDriver(): Promise<JdbcDriverInfo[]> {
  return invoke("install_prestosql_jdbc_driver");
}

export async function deleteJdbcDriver(path: string): Promise<JdbcDriverInfo[]> {
  return invoke("delete_jdbc_driver", { path });
}

export async function deleteJdbcMavenBundle(bundleId: string): Promise<JdbcDriverInfo[]> {
  return invoke("delete_jdbc_maven_bundle", { bundleId });
}

export async function deleteJdbcLocalBundle(bundleId: string): Promise<JdbcDriverInfo[]> {
  return invoke("delete_jdbc_local_bundle", { bundleId });
}

export async function jdbcPluginStatus(): Promise<JdbcPluginStatus> {
  return invoke("jdbc_plugin_status");
}

export async function installJdbcPlugin(): Promise<JdbcPluginStatus> {
  return invoke("install_jdbc_plugin");
}

export async function installJdbcPluginLocal(path: string | File): Promise<JdbcPluginStatus> {
  if (typeof path !== "string") {
    throw new Error("Desktop JDBC plugin install requires a local file path");
  }
  return invoke("install_jdbc_plugin_local", { path });
}

export async function uninstallJdbcPlugin(): Promise<JdbcPluginStatus> {
  return invoke("uninstall_jdbc_plugin");
}

export async function listInstalledAgentsLocal(): Promise<AgentDriverInfo[]> {
  return invoke("list_installed_agents_local");
}

export async function listInstalledAgents(source?: UpdateDownloadSource): Promise<AgentDriverInfo[]> {
  return invoke("list_installed_agents", { source });
}

export async function isAgentInstalled(dbType: string): Promise<boolean> {
  return invoke("is_agent_installed", { dbType });
}

export async function getDriverStoreUsage(): Promise<DriverStoreUsage> {
  return invoke("get_driver_store_usage");
}

export async function clearDriverDownloadCache(): Promise<void> {
  return invoke("clear_driver_download_cache");
}

export async function getDriverRuntimeSummary(): Promise<DriverRuntimeSummary> {
  return invoke("get_driver_runtime_summary");
}

export async function stopDriverRuntime(runtimeId: string): Promise<void> {
  return invoke("stop_driver_runtime", { runtimeId });
}

export async function restartDriverRuntime(runtimeId: string): Promise<void> {
  return invoke("restart_driver_runtime", { runtimeId });
}

export async function installAgent(dbType: string, source?: UpdateDownloadSource, operationId?: string): Promise<void> {
  return invoke("install_agent", { dbType, source, operationId });
}

export async function upgradeAllAgents(source?: UpdateDownloadSource, operationId?: string): Promise<UpgradeAllAgentDriversResult> {
  return invoke("upgrade_all_agents", { source, operationId });
}

export async function cancelAgentInstall(dbType: string, operationId?: string): Promise<void> {
  return invoke("cancel_agent_install", { dbType, operationId });
}

export async function cancelAgentUpgradeAll(operationId?: string): Promise<void> {
  return invoke("cancel_agent_upgrade_all", { operationId });
}

export async function checkAgentUpdateBlockers(dbTypes: string[]): Promise<AgentUpdateBlocker[]> {
  return invoke("check_agent_update_blockers", { dbTypes });
}

export async function uninstallAgent(dbType: string): Promise<void> {
  return invoke("uninstall_agent", { dbType });
}

export async function getAgentJavaRuntimeConfig(): Promise<JavaRuntimeConfig> {
  return invoke("get_agent_java_runtime_config");
}

export async function setAgentJavaRuntimeConfig(config: JavaRuntimeConfig): Promise<JavaRuntimeConfig> {
  return invoke("set_agent_java_runtime_config", { config });
}

export async function invalidateAgentRegistryCache(): Promise<void> {
  return invoke("invalidate_agent_registry_cache");
}

export async function importAgentsFromZip(path: string | File, operationId?: string): Promise<AgentOfflineImportResult> {
  if (typeof path !== "string") {
    throw new Error("Desktop offline package import requires a local file path");
  }
  return invoke("import_agents_from_zip", { path, operationId });
}

export async function previewAgentOfflineExport(): Promise<AgentOfflineExportPreview> {
  return invoke("preview_agent_offline_export");
}

export async function exportAgentsOffline(path: string, driverKeys: string[], includeJres = true): Promise<AgentOfflineExportResult> {
  return invoke("export_agents_offline", { path, driverKeys, includeJres });
}

export async function importAgentDriver(dbType: string, path: string | File): Promise<void> {
  if (typeof path !== "string") {
    throw new Error("Desktop driver import requires a local file path");
  }
  return invoke("import_agent_driver_cmd", { dbType, path });
}

export const importAgentJar = importAgentDriver;

export async function reinstallJre(jreKey?: string, source?: UpdateDownloadSource, operationId?: string): Promise<void> {
  return invoke("reinstall_jre", { jreKey, source, operationId });
}

export async function uninstallJre(jreKey: string): Promise<void> {
  return invoke("uninstall_jre", { jreKey });
}

export async function listenAgentInstallProgress(handler: (progress: DriverInstallProgress) => void): Promise<UnlistenFn> {
  return listen<DriverInstallProgress>("agent-install-progress", (event) => handler(event.payload));
}

export async function loadSavedSqlLibrary(): Promise<SavedSqlLibrary> {
  return invoke("load_saved_sql_library");
}

export async function loadSavedSqlFilesForSync(): Promise<SavedSqlFile[]> {
  return invoke("load_saved_sql_files_for_sync");
}

export async function loadSavedSqlFile(id: string): Promise<SavedSqlFile | null> {
  return invoke("load_saved_sql_file", { id });
}

export async function saveSavedSqlFolder(folder: SavedSqlFolder): Promise<SavedSqlFolder> {
  const saved = await invoke<SavedSqlFolder>("save_saved_sql_folder", { folder });
  await notifySavedSqlLibraryChanged();
  return saved;
}

export async function deleteSavedSqlFolder(id: string): Promise<void> {
  await invoke("delete_saved_sql_folder", { id });
  await notifySavedSqlLibraryChanged();
}

export async function saveSavedSqlFile(file: SavedSqlFile, restore = false): Promise<SavedSqlFile> {
  const saved = await invoke<SavedSqlFile>("save_saved_sql_file", restore ? { file, restore } : { file });
  await notifySavedSqlLibraryChanged();
  return saved;
}

export async function updateSavedSqlTargets(updates: SavedSqlTargetUpdate[]): Promise<(string | null)[]> {
  const errors = await invoke<(string | null)[]>("update_saved_sql_targets", { updates });
  if (errors.some((error) => error === null)) await notifySavedSqlLibraryChanged();
  return errors;
}

export async function saveDefaultQueryContent(id: string, sql: string, updatedAt: string): Promise<void> {
  await invoke("save_default_query_content", { id, sql, updatedAt });
  await notifySavedSqlLibraryChanged();
}

export async function deleteSavedSqlFile(id: string, undoSnapshot = false): Promise<SavedSqlFile | null> {
  const file = await invoke<SavedSqlFile | null>("delete_saved_sql_file", undoSnapshot ? { id, undoSnapshot } : { id });
  await notifySavedSqlLibraryChanged();
  return file;
}

export async function restoreSavedSqlFileLocation(id: string, fromFolderId: string | undefined, toFolderId: string | undefined, orderIndex: number): Promise<void> {
  await invoke("restore_saved_sql_file_location", { id, fromFolderId, toFolderId, orderIndex });
  await notifySavedSqlLibraryChanged();
}

export async function savedSqlStorageDir(): Promise<string> {
  return invoke("saved_sql_storage_dir");
}

export async function openSavedSqlStorageDir(dir?: string | null): Promise<void> {
  return invoke("open_saved_sql_storage_dir", { dir });
}

export async function revealPathInFileManager(path: string): Promise<void> {
  return invoke("reveal_path_in_file_manager", { path });
}

export async function openPathWithDefaultApp(path: string): Promise<void> {
  return invoke("open_path_with_default_app", { path });
}

export async function deleteDatabaseBackupFiles(paths: string[], allowedRoots: string[] = []): Promise<number> {
  return invoke("delete_database_backup_files", { paths, allowedRoots });
}

export async function isSqliteDatabaseFile(path: string): Promise<boolean> {
  return invoke("is_sqlite_database_file", { path });
}

export async function backupSqliteDatabase(connectionId: string, destinationPath: string): Promise<void> {
  return invoke("backup_sqlite_database", { connectionId, destinationPath });
}

export async function restoreSqliteDatabase(connectionId: string, sourcePath: string): Promise<void> {
  return invoke("restore_sqlite_database", { connectionId, sourcePath });
}

export async function syncSavedSqlDirectory(request: SavedSqlSyncRequest): Promise<void> {
  return invoke("sync_saved_sql_directory", { request });
}

export async function copySavedSqlFilesToClipboard(request: SavedSqlClipboardRequest): Promise<void> {
  return invoke("copy_saved_sql_files_to_clipboard", { request });
}

export async function copyFilePathsToClipboard(paths: string[]): Promise<void> {
  return invoke("copy_file_paths_to_clipboard", { paths });
}

export async function saveSidebarLayout(layout: import("@/types/database").SidebarLayout): Promise<void> {
  return invoke("save_sidebar_layout", { layout });
}

export async function loadSidebarLayout(): Promise<import("@/types/database").SidebarLayout | null> {
  return invoke("load_sidebar_layout");
}

export async function saveTableVGroups(scopeKey: string, layout: TableVGroupLayout): Promise<void> {
  return invoke("save_table_vgroups", { scopeKey, layout });
}

export async function loadTableVGroups(): Promise<Record<string, import("@/types/database").TableVGroupLayout>> {
  return invoke("load_table_vgroups");
}

export async function deleteTableVGroupsForConnection(connectionId: string): Promise<void> {
  return invoke("delete_table_vgroups_for_connection", { connectionId });
}

// --- Updates ---
export interface UpdateInfo {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  portable_mode: boolean;
  manual_update_only: boolean;
  release_name: string;
  release_url: string;
  release_notes: string;
  channel?: "stable" | "beta";
  release_tag?: string;
  is_promoted?: boolean;
  promoted_from?: string;
}

export type UpdateDownloadSource = "official" | "cnb";
export type UpdateChannel = "stable" | "beta";

export interface DownloadedUpdate {
  cache_id: string;
  version: string;
  portable_mode: boolean;
  release_url: string;
  release_notes: string;
  downloaded_at: number;
  channel?: UpdateChannel;
  release_tag?: string;
  is_promoted?: boolean;
}

export interface UpdateDownloadRoute {
  source: string;
  fallback_from: string | null;
  rate_limited: boolean;
  retry: { attempt: number; limit: number; seconds: number } | null;
}

export interface UpdateDownloadProgress {
  route?: UpdateDownloadRoute;
  attempt_id: string;
  version: string;
  downloaded: number;
  total: number | null;
}

export type UpdateDownloadState = { state: "idle" | "installing" } | { state: "downloading"; attempt_id: string; version: string; progress: UpdateDownloadProgress | null } | { state: "ready"; update: DownloadedUpdate };

export interface McpServerStatus {
  windows_native_platform?: "win32-x64" | "win32-arm64" | null;
  installed: boolean;
  installation_source: "native" | "homebrew" | "npm" | null;
  npm_available: boolean;
  npm_installed: boolean;
  node_path: string | null;
  node_version: string | null;
  current_version: string | null;
  latest_version: string | null;
  update_available: boolean;
  bin_path: string | null;
  native_bin_path: string | null;
  script_path: string | null;
  data_dir: string | null;
  local_key_policy?: "platform" | "managed" | null;
  install_command: string;
  update_command: string;
  uninstall_command: string;
  error: string | null;
}

export async function checkMcpServerStatus(): Promise<McpServerStatus> {
  return invoke("check_mcp_server_status");
}

export type McpKeychainAccess = "authorized" | "needs_authorization" | "key_missing" | "unknown" | "not_applicable";

export async function checkMcpKeychainAccess(): Promise<McpKeychainAccess> {
  return invoke("check_mcp_keychain_access");
}

export async function authorizeMcpKeychain(): Promise<string> {
  return invoke("authorize_mcp_keychain");
}

export async function installMcpServer(targetVersion?: string): Promise<string> {
  return invoke("install_mcp_server", targetVersion ? { targetVersion } : undefined);
}

export async function installNativeMcpServer(targetVersion?: string): Promise<string> {
  return invoke("install_native_mcp_server", targetVersion ? { targetVersion } : undefined);
}

export async function uninstallMcpServer(): Promise<string> {
  return invoke("uninstall_mcp_server");
}

export async function uninstallNpmMcpServer(): Promise<string> {
  return invoke("uninstall_npm_mcp_server");
}

export async function checkForUpdates(locale?: string, source?: UpdateDownloadSource, channel: UpdateChannel = "stable"): Promise<UpdateInfo> {
  return invoke("check_for_updates", { locale, source, channel });
}

export async function fetchChangelog(lang?: string): Promise<import("@/lib/app/changelog").ChangelogData> {
  return invoke("fetch_changelog", { lang });
}

export async function fetchChangelogIndex(lang?: string): Promise<import("@/lib/app/changelog").ChangelogIndexData> {
  return invoke("fetch_changelog_index", { lang });
}

export async function fetchChangelogRelease(lang: string | undefined, tag: string): Promise<import("@/lib/app/changelog").ChangelogRelease> {
  return invoke("fetch_changelog_release", { lang, tag });
}

export async function getSystemProxyUrl(): Promise<string | null> {
  return invoke("get_system_proxy_url");
}

export async function downloadUpdate(source: UpdateDownloadSource, latestVersion: string, attemptId: string, releaseNotes?: string, channel: UpdateChannel = "stable", releaseTag?: string): Promise<DownloadedUpdate> {
  return invoke("download_update", { source, channel, latestVersion, attemptId, releaseNotes, releaseTag });
}

export async function cancelUpdateDownload(attemptId: string): Promise<void> {
  return invoke("cancel_update_download", { attemptId });
}

export async function getUpdateDownloadState(): Promise<UpdateDownloadState> {
  return invoke("get_update_download_state");
}

export async function getDownloadedUpdate(): Promise<DownloadedUpdate | null> {
  return invoke("get_downloaded_update");
}

export async function discardDownloadedUpdate(cacheId: string): Promise<void> {
  return invoke("discard_downloaded_update", { cacheId });
}

export async function installDownloadedUpdate(cacheId: string, expectedVersion: string): Promise<void> {
  return invoke("install_downloaded_update", { cacheId, expectedVersion });
}

export async function relaunchApp(): Promise<void> {
  // macOS relaunches through LaunchServices so the new process keeps its local-network grant.
  return invoke("relaunch_app");
}

export async function getAppVersion(): Promise<string> {
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}

export async function getAppSupportInfo(): Promise<AppSupportInfo> {
  const info = await invoke<AppSupportInfo>("get_app_support_info");
  return { ...info, userAgent: collectBrowserSupportInfo() };
}

// --- Redis ---
export interface RedisKeyInfo {
  key_display: string;
  key_raw: string;
  key_type?: string;
  ttl?: number;
  size?: number;
  value_preview?: string;
}

/** TYPE + TTL of one key, resolved for an explicit list of keys. */
export interface RedisKeyMetadata {
  key_raw: string;
  key_type?: string;
  ttl: number;
  string_preview?: RedisBlob;
}

export interface RedisDatabaseInfo {
  db: number;
  /** 该库的键数量；服务端无法给出可信数量时（如 kvrocks 未执行过 DBSIZE SCAN）缺省。 */
  keys?: number;
}

export type RedisBlobEncoding = "utf8" | "binary";

export interface RedisBlob {
  raw_base64: string;
  encoding: RedisBlobEncoding;
}

export interface RedisListItem {
  index: number;
  value: RedisBlob;
}

export interface RedisSetItem {
  member: RedisBlob;
}

export interface RedisHashItem {
  field: RedisBlob;
  value: RedisBlob;
  field_ttl?: number;
}

export interface RedisZsetItem {
  score: string;
  member: RedisBlob;
}

export interface RedisKeysExpiryResult {
  applied: number;
  missing_key_raws: string[];
}

export interface RedisStreamField {
  field: string;
  value: string;
}

export interface RedisStreamEntry {
  id: string;
  fields: RedisStreamField[];
}

export interface RedisStreamPage {
  entries: RedisStreamEntry[];
  next_cursor?: string;
}

// Redis counters above Number.MAX_SAFE_INTEGER are transported as decimal strings.
export type RedisStreamMetric = number | string;

export interface RedisStreamGroup {
  name: RedisBlob;
  consumers: RedisStreamMetric;
  pending: RedisStreamMetric;
  last_delivered_id: string;
  entries_read?: RedisStreamMetric;
  lag?: RedisStreamMetric;
}

export interface RedisStreamConsumer {
  name: RedisBlob;
  pending: RedisStreamMetric;
  idle_ms: RedisStreamMetric;
  inactive_ms?: RedisStreamMetric;
}

export interface RedisStreamPendingEntry {
  id: string;
  consumer: RedisBlob;
  idle_ms: RedisStreamMetric;
  deliveries: RedisStreamMetric;
}

export interface RedisStreamPendingPage {
  entries: RedisStreamPendingEntry[];
  next_cursor?: string;
}

export type RedisValueData =
  | { kind: "string"; content: RedisBlob; total_bytes?: number; truncated?: boolean }
  | { kind: "json"; value: string }
  | {
      kind: "list";
      items: RedisListItem[];
      total: number;
      scan_cursor?: number;
    }
  | { kind: "set"; items: RedisSetItem[]; total: number; scan_cursor?: number }
  | {
      kind: "hash";
      items: RedisHashItem[];
      total: number;
      scan_cursor?: number;
    }
  | {
      kind: "zset";
      items: RedisZsetItem[];
      total: number;
      scan_cursor?: number;
    }
  | { kind: "stream"; entries: RedisStreamEntry[]; total?: number; next_cursor?: string }
  // kvrocks 把位图/HLL 实现为独立类型（TYPE 返回 bitmap / hyperloglog），
  // 这里单独建模，避免落到 unknown 后界面显示不出值。
  | { kind: "bitmap"; content: RedisBlob; total_bytes?: number; truncated?: boolean; set_bits?: number }
  | { kind: "hyperloglog"; count?: number }
  | { kind: "unknown"; redis_type: string };

export interface RedisValue {
  key_display: string;
  key_raw: string;
  ttl: number;
  redis_type: string;
  data: RedisValueData;
}

export type RedisCollectionPage = { kind: "list"; items: RedisListItem[]; scan_cursor?: number } | { kind: "set"; items: RedisSetItem[]; scan_cursor?: number } | { kind: "hash"; items: RedisHashItem[]; scan_cursor?: number } | { kind: "zset"; items: RedisZsetItem[]; scan_cursor?: number };

export interface RedisScanResult {
  cursor: number;
  keys: RedisKeyInfo[];
  total_keys: number;
  cancelled?: boolean;
}

export type RedisCommandSafety = "allowed" | "write" | "confirm" | "blocked";

export interface RedisCommandResult {
  command: string;
  safety: RedisCommandSafety;
  value: any;
}

export interface RedisSlowlogEntry {
  id: number;
  timestamp: number;
  duration_micros: number;
  command: string;
  client_addr: string | null;
  client_name: string | null;
}

export interface RedisNodeEndpoint {
  host: string;
  port: number;
}

export async function redisListDatabases(connectionId: string): Promise<RedisDatabaseInfo[]> {
  return invoke("redis_list_databases", { connectionId });
}

export async function redisScanKeys(connectionId: string, db: number, cursor: number, pattern: string, count: number): Promise<RedisScanResult> {
  return invoke("redis_scan_keys", {
    connectionId,
    db,
    cursor,
    pattern,
    count,
  });
}

export async function redisScanKeysBatch(connectionId: string, db: number, cursor: number, pattern: string, count: number, maxIterations: number, includeTypes = true): Promise<RedisScanResult> {
  return invoke("redis_scan_keys_batch", {
    connectionId,
    db,
    cursor,
    pattern,
    count,
    maxIterations,
    includeTypes,
  });
}

export async function redisKeyMetadataBatch(connectionId: string, db: number, keyRaws: string[], includeStringPreview?: boolean): Promise<RedisKeyMetadata[]> {
  return invoke("redis_key_metadata_batch", {
    connectionId,
    db,
    keyRaws,
    includeStringPreview,
  });
}

export async function redisScanValues(connectionId: string, db: number, cursor: number, pattern: string, query: string, count: number, includeKeyMatches = false, controls?: RedisValueScanControls): Promise<RedisScanResult> {
  const request = { connectionId, db, cursor, pattern, query, includeKeyMatches, count };
  if (!controls) return invoke("redis_scan_values", request);
  return runRedisValueScan(controls, {
    start: () => invoke("redis_start_value_scan", { request }),
    next: (scanId) => invoke("redis_next_value_scan", { scanId }),
    cancel: (scanId) => invoke("redis_cancel_value_scan", { scanId }),
  });
}

export async function redisGetValue(connectionId: string, db: number, keyRaw: string, previewLimitBytes?: number): Promise<RedisValue> {
  return invoke("redis_get_value", { connectionId, db, keyRaw, previewLimitBytes });
}

export async function redisGetRawValue(connectionId: string, db: number, keyRaw: string): Promise<RedisBlob> {
  return invoke("redis_get_raw_value", { connectionId, db, keyRaw });
}

export async function redisGetTtl(connectionId: string, db: number, keyRaw: string): Promise<number> {
  return invoke("redis_get_ttl", { connectionId, db, keyRaw });
}

export async function redisGetStreamEntries(connectionId: string, db: number, keyRaw: string, cursor?: string, newestFirst?: boolean): Promise<RedisStreamPage> {
  return invoke("redis_get_stream_entries", { connectionId, db, keyRaw, cursor, ...(newestFirst ? { newestFirst } : {}) });
}

export async function redisGetStreamGroups(connectionId: string, db: number, keyRaw: string): Promise<RedisStreamGroup[]> {
  return invoke("redis_get_stream_groups", { connectionId, db, keyRaw });
}

export async function redisGetStreamConsumers(connectionId: string, db: number, keyRaw: string, groupRaw: string): Promise<RedisStreamConsumer[]> {
  return invoke("redis_get_stream_consumers", {
    connectionId,
    db,
    keyRaw,
    groupRaw,
  });
}

export async function redisGetStreamPending(connectionId: string, db: number, keyRaw: string, groupRaw: string, cursor?: string, consumerRaw?: string): Promise<RedisStreamPendingPage> {
  return invoke("redis_get_stream_pending", {
    connectionId,
    db,
    keyRaw,
    groupRaw,
    cursor,
    ...(consumerRaw === undefined ? {} : { consumerRaw }),
  });
}

export async function redisSetString(connectionId: string, db: number, keyRaw: string, value: string, ttl?: number): Promise<void> {
  return invoke("redis_set_string", { connectionId, db, keyRaw, value, ttl });
}

export async function redisDeleteKey(connectionId: string, db: number, keyRaw: string): Promise<void> {
  return invoke("redis_delete_key", { connectionId, db, keyRaw });
}

export async function redisRenameKey(connectionId: string, db: number, keyRaw: string, newKeyRaw: string): Promise<void> {
  return invoke("redis_rename_key", { connectionId, db, keyRaw, newKeyRaw });
}

export async function redisHashSet(connectionId: string, db: number, keyRaw: string, field: string, value: string, ttl?: number): Promise<void> {
  return invoke("redis_hash_set", {
    connectionId,
    db,
    keyRaw,
    field,
    value,
    ttl,
  });
}

export async function redisHashDel(connectionId: string, db: number, keyRaw: string, field: string): Promise<void> {
  return invoke("redis_hash_del", { connectionId, db, keyRaw, field });
}

export async function redisHashFieldUpdate(connectionId: string, db: number, keyRaw: string, oldField: string, newField: string, value: string): Promise<void> {
  return invoke("redis_hash_field_update", {
    connectionId,
    db,
    keyRaw,
    oldField,
    newField,
    value,
  });
}

export async function redisHashFieldSetTtl(connectionId: string, db: number, keyRaw: string, field: string, ttl: number): Promise<void> {
  return invoke("redis_hash_field_set_ttl", { connectionId, db, keyRaw, field, ttl });
}

export async function redisHashFieldSetExpireAt(connectionId: string, db: number, keyRaw: string, field: string, expireAt: number): Promise<void> {
  return invoke("redis_hash_field_set_expire_at", { connectionId, db, keyRaw, field, expireAt });
}

export async function redisListPush(connectionId: string, db: number, keyRaw: string, value: string, ttl?: number, side?: "left" | "right"): Promise<void> {
  return invoke("redis_list_push", { connectionId, db, keyRaw, value, ttl, side });
}

export async function redisListSet(connectionId: string, db: number, keyRaw: string, index: number, value: string): Promise<void> {
  return invoke("redis_list_set", { connectionId, db, keyRaw, index, value });
}

export async function redisListRemove(connectionId: string, db: number, keyRaw: string, index: number): Promise<void> {
  return invoke("redis_list_remove", { connectionId, db, keyRaw, index });
}

export async function redisSetAdd(connectionId: string, db: number, keyRaw: string, member: string, ttl?: number): Promise<void> {
  return invoke("redis_set_add", { connectionId, db, keyRaw, member, ttl });
}

export async function redisSetRemove(connectionId: string, db: number, keyRaw: string, member: string): Promise<void> {
  return invoke("redis_set_remove", { connectionId, db, keyRaw, member });
}

export async function redisZadd(connectionId: string, db: number, keyRaw: string, member: string, score: number, ttl?: number): Promise<void> {
  return invoke("redis_zadd", { connectionId, db, keyRaw, member, score, ttl });
}

export async function redisZrem(connectionId: string, db: number, keyRaw: string, member: string): Promise<void> {
  return invoke("redis_zrem", { connectionId, db, keyRaw, member });
}

export async function redisZsetUpdate(connectionId: string, db: number, keyRaw: string, originalMember: string, expectedScore: string, member: string, score: string): Promise<boolean> {
  return invoke("redis_zset_update", { connectionId, db, keyRaw, originalMember, expectedScore, member, score });
}

export async function redisStreamAdd(connectionId: string, db: number, keyRaw: string, entryId: string, fields: [string, string][], ttl?: number): Promise<void> {
  return invoke("redis_stream_add", {
    connectionId,
    db,
    keyRaw,
    entryId,
    fields,
    ttl,
  });
}

export async function redisJsonSet(connectionId: string, db: number, keyRaw: string, value: string, ttl?: number): Promise<void> {
  return invoke("redis_json_set", { connectionId, db, keyRaw, value, ttl });
}

export async function redisCheckJsonModule(connectionId: string, db: number): Promise<boolean> {
  return invoke("redis_check_json_module", { connectionId, db });
}

export async function redisSetTtl(connectionId: string, db: number, keyRaw: string, ttl: number): Promise<void> {
  return invoke("redis_set_ttl", { connectionId, db, keyRaw, ttl });
}

export async function redisSetExpireAt(connectionId: string, db: number, keyRaw: string, expireAt: number): Promise<void> {
  return invoke("redis_set_expire_at", { connectionId, db, keyRaw, expireAt });
}

export type RedisTransfer = { kind: "copy"; target: number; replace: boolean } | { kind: "move"; target: number } | { kind: "dump" } | { kind: "restore"; payload: string; ttl_ms: number; replace: boolean };

export type RedisTransferResult = { status: "applied" | "skipped" } | { status: "failed"; message: string } | { status: "dumped"; payload: string; ttl_ms: number };

export async function redisTransferKeys(connectionId: string, db: number, keyRaws: string[], action: RedisTransfer): Promise<RedisTransferResult[]> {
  return invoke("redis_transfer_keys", { connectionId, db, keyRaws, action });
}

export async function redisSetKeysTtl(connectionId: string, db: number, keyRaws: string[], ttl: number): Promise<RedisKeysExpiryResult> {
  return invoke("redis_set_keys_ttl", { connectionId, db, keyRaws, ttl });
}

export async function redisSetKeysExpireAt(connectionId: string, db: number, keyRaws: string[], expireAt: number): Promise<RedisKeysExpiryResult> {
  return invoke("redis_set_keys_expire_at", { connectionId, db, keyRaws, expireAt });
}

export async function redisDeleteKeys(connectionId: string, db: number, keyRaws: string[]): Promise<number> {
  return invoke("redis_delete_keys", { connectionId, db, keyRaws });
}

export async function redisDeleteKeysByPattern(connectionId: string, db: number, pattern: string): Promise<number> {
  return invoke("redis_delete_keys_by_pattern", { connectionId, db, pattern });
}

export async function redisFlushDb(connectionId: string, db: number): Promise<void> {
  return invoke("redis_flush_db", { connectionId, db });
}

export async function redisExecuteCommand(connectionId: string, db: number, command: string, skipSafetyCheck?: boolean): Promise<RedisCommandResult> {
  return invoke("redis_execute_command", {
    connectionId,
    db,
    command,
    skipSafetyCheck: skipSafetyCheck ?? false,
  });
}

export async function redisLoadMore(connectionId: string, db: number, keyRaw: string, keyType: string, cursor: number, count: number, filter?: string, sortDirection?: "asc" | "desc"): Promise<RedisCollectionPage> {
  return invoke("redis_load_more", {
    connectionId,
    db,
    keyRaw,
    keyType,
    cursor,
    count,
    filter,
    sortDirection,
  });
}

export async function redisPubSubPublish(connectionId: string, db: number, channel: string, message: string): Promise<{ subscribers: number }> {
  return invoke("redis_pubsub_publish", { connectionId, db, channel, message });
}

export async function redisPubSubConnect(connectionId: string, monitor = false): Promise<WebSocket> {
  const port = await invoke<number>("redis_pubsub_server_port");
  return new WebSocket(`ws://127.0.0.1:${port}/api/redis/pubsub/ws?connectionId=${encodeURIComponent(connectionId)}&monitor=${monitor}`);
}

export async function redisSlowlogGet(connectionId: string, count: number, nodeHost?: string, nodePort?: number): Promise<RedisSlowlogEntry[]> {
  return invoke("redis_slowlog_get", {
    connectionId,
    count,
    nodeHost,
    nodePort,
  });
}

export async function redisClusterMasterNodes(connectionId: string): Promise<RedisNodeEndpoint[]> {
  return invoke("redis_cluster_master_nodes", { connectionId });
}

// --- etcd ---
export type KvValueEncoding = "utf8" | "base64";
export type KvInt64 = string;

export interface KvValue {
  encoding: KvValueEncoding;
  data: string;
}

export interface KvKeyMetadata {
  createRevision?: KvInt64 | number | null;
  modRevision?: KvInt64 | number | null;
  version?: KvInt64 | number | null;
  lease?: KvInt64 | number | null;
  ttl?: number | null;
  valueSize?: number | null;
  czxid?: number | null;
  mzxid?: number | null;
  pzxid?: number | null;
  ctime?: number | null;
  mtime?: number | null;
  cversion?: number | null;
  aversion?: number | null;
  ephemeralOwner?: number | null;
  dataLength?: number | null;
  numChildren?: number | null;
  flags?: KvInt64 | number | null;
  lockIndex?: KvInt64 | number | null;
  session?: string | null;
}

export interface KvKeySummary extends KvKeyMetadata {
  key: string;
  keyIdentity?: string | null;
  keyBytes?: KvValue | null;
  value?: KvValue | null;
}

export interface KvListPrefixResponse {
  keys: KvKeySummary[];
  continuation?: string | null;
  revision?: KvInt64 | number | null;
  filteredByAcls?: boolean | null;
}

export interface KvListPrefixOptions {
  recursive?: boolean | null;
  revision?: KvInt64 | null;
  includeValues?: boolean | null;
}

export interface KvGetResponse {
  found: boolean;
  key?: string | null;
  keyIdentity?: string | null;
  keyBytes?: KvValue | null;
  value?: KvValue | null;
  metadata?: KvKeyMetadata | null;
}

export interface KvGetOptions {
  metadataOnly?: boolean | null;
  keyBytes?: KvValue | null;
  revision?: KvInt64 | null;
}

export interface KvPutResponse {
  revision?: number | null;
  version?: number | null;
  mtime?: number | null;
  key?: string | null;
  createdKey?: string | null;
}

export type KvWriteMode = "upsert" | "create" | "update";
export type KvCreateMode = "persistent" | "ephemeral" | "persistent_sequential" | "ephemeral_sequential";

export interface KvPutOptions {
  lease?: KvInt64 | number | null;
  ttl?: number | null;
  preserveLease?: boolean | null;
  writeMode?: KvWriteMode | null;
  createMode?: KvCreateMode | null;
  keyBytes?: KvValue | null;
  expectedModRevision?: KvInt64 | null;
  expectedCreateRevision?: KvInt64 | null;
  flags?: KvInt64 | null;
}

export interface KvDeleteOptions {
  keyBytes?: KvValue | null;
  expectedModRevision?: KvInt64 | null;
}

export interface KvDeleteResponse {
  deleted: number;
  revision?: KvInt64 | number | null;
}

export type KvHistoryEventType = "put" | "delete";
export interface KvHistoryEvent {
  eventType: KvHistoryEventType;
  revision: KvInt64;
  value?: KvValue | null;
  previousValue?: KvValue | null;
  metadata?: KvKeyMetadata | null;
}
export interface KvHistoryResponse {
  events: KvHistoryEvent[];
  observedRevision: KvInt64;
  truncated: boolean;
}
export interface KvStatusMember {
  endpoint: string;
  memberId?: KvInt64 | null;
  name?: string | null;
  version?: string | null;
  leaderId?: KvInt64 | null;
  revision?: KvInt64 | null;
  raftTerm?: KvInt64 | null;
  raftIndex?: KvInt64 | null;
  raftAppliedIndex?: KvInt64 | null;
  dbSize?: KvInt64 | null;
  dbSizeInUse?: KvInt64 | null;
  learner: boolean;
  reachable: boolean;
  latencyMs?: number | null;
  errors: string[];
}
export interface KvPrometheusMetrics {
  available: boolean;
  sourceUrl?: string | null;
  error?: string | null;
  collectedAtMs?: number | null;
  sampleCount?: number | null;
  serverVersion?: string | null;
  clusterVersion?: string | null;
  goVersion?: string | null;
  authRevision?: number | null;
  hasLeader?: number | null;
  isLeader?: number | null;
  leaderChangesTotal?: number | null;
  proposalsCommittedTotal?: number | null;
  proposalsAppliedTotal?: number | null;
  proposalsPending?: number | null;
  proposalsFailedTotal?: number | null;
  grpcRequestsTotal?: number | null;
  grpcFailuresTotal?: number | null;
  grpcMethodRequestsTotal: Record<string, number>;
  grpcMethodFailuresTotal: Record<string, number>;
  requestDurationSecondsSumByType: Record<string, number>;
  requestDurationSecondsCountByType: Record<string, number>;
  mvccPutTotal?: number | null;
  mvccDeleteTotal?: number | null;
  mvccRangeTotal?: number | null;
  mvccTxnTotal?: number | null;
  mvccCurrentRevision?: number | null;
  mvccCompactRevision?: number | null;
  mvccKeysTotal?: number | null;
  mvccEventsTotal?: number | null;
  mvccPendingEventsTotal?: number | null;
  mvccSlowWatcherTotal?: number | null;
  mvccWatchStreamTotal?: number | null;
  mvccWatcherTotal?: number | null;
  mvccTotalPutSizeBytes?: number | null;
  openReadTransactions?: number | null;
  leaseGrantedTotal?: number | null;
  leaseRenewedTotal?: number | null;
  leaseRevokedTotal?: number | null;
  leaseExpiredTotal?: number | null;
  leaseTtlSecondsSum?: number | null;
  leaseTtlSecondsCount?: number | null;
  clientReceivedBytesTotal?: number | null;
  clientSentBytesTotal?: number | null;
  peerReceivedBytesTotal?: number | null;
  peerSentBytesTotal?: number | null;
  peerReceivedFailuresTotal?: number | null;
  peerSentFailuresTotal?: number | null;
  walFsyncDurationSecondsSum?: number | null;
  walFsyncDurationSecondsCount?: number | null;
  walWriteBytesTotal?: number | null;
  walWriteDurationSecondsSum?: number | null;
  walWriteDurationSecondsCount?: number | null;
  backendCommitDurationSecondsSum?: number | null;
  backendCommitDurationSecondsCount?: number | null;
  backendSnapshotDurationSecondsSum?: number | null;
  backendSnapshotDurationSecondsCount?: number | null;
  backendDefragDurationSecondsSum?: number | null;
  backendDefragDurationSecondsCount?: number | null;
  diskDefragInflight?: number | null;
  snapshotApplyInProgress?: number | null;
  quotaBackendBytes?: number | null;
  knownPeers?: number | null;
  heartbeatSendFailuresTotal?: number | null;
  readIndexesFailedTotal?: number | null;
  slowApplyTotal?: number | null;
  slowReadIndexesTotal?: number | null;
  healthSuccessTotal?: number | null;
  healthFailuresTotal?: number | null;
  residentMemoryBytes?: number | null;
  virtualMemoryBytes?: number | null;
  cpuSecondsTotal?: number | null;
  processStartTimeSeconds?: number | null;
  processReceivedBytesTotal?: number | null;
  processTransmittedBytesTotal?: number | null;
  openFds?: number | null;
  maxFds?: number | null;
  goroutines?: number | null;
  goThreads?: number | null;
  goMaxProcs?: number | null;
  goHeapAllocBytes?: number | null;
  goHeapInuseBytes?: number | null;
  goHeapSysBytes?: number | null;
  goHeapObjects?: number | null;
  goNextGcBytes?: number | null;
  goGcDurationSecondsSum?: number | null;
  goGcDurationSecondsCount?: number | null;
  dbSizeMetricBytes?: number | null;
  dbSizeInUseMetricBytes?: number | null;
}
export interface KvStatusResponse {
  clusterId?: KvInt64 | null;
  revision?: KvInt64 | null;
  leaderId?: KvInt64 | null;
  keyCount?: KvInt64 | null;
  alarms: string[];
  members: KvStatusMember[];
  metrics?: KvPrometheusMetrics | null;
}

export interface EtcdDefragMemberResult {
  endpoint: string;
  status: "succeeded" | "failed" | "not_executed";
  durationMs?: number | null;
  error?: string | null;
}
export interface EtcdDefragResponse {
  members: EtcdDefragMemberResult[];
}
export interface EtcdWatchStartRequest {
  key: string;
  keyBytes?: KvValue | null;
  scope: "key" | "prefix";
  startRevision?: KvInt64 | null;
  includePrevKv: boolean;
}
export interface EtcdWatchStartResponse {
  watchId: string;
  startedRevision: KvInt64;
}
export interface EtcdWatchPollResponse {
  watchId: string;
  batches: Array<{ revision: KvInt64; events: Array<{ eventType: "put" | "delete"; revision: KvInt64; key: string; keyBytes?: KvValue | null; value?: KvValue | null; previousValue?: KvValue | null; metadata?: KvKeyMetadata | null }> }>;
  terminal?: { reason: string; message?: string; compactedRevision?: KvInt64 | null } | null;
}
export interface EtcdLeaseListResponse {
  leases: Array<{ id: KvInt64; ttl: number; grantedTtl?: number }>;
  partial: boolean;
  nextContinuation?: string | null;
}
export interface EtcdLeaseDetail {
  id: KvInt64;
  ttl: number;
  grantedTtl?: number;
  keys: KvValue[];
  truncated: boolean;
}
export interface EtcdAuthUserListResponse {
  users: string[];
}
export interface EtcdAuthUserDetail {
  user: string;
  roles: string[];
  authEnabled?: boolean;
}
export interface EtcdAuthPermission {
  access: "read" | "write" | "readwrite";
  key: KvValue;
  rangeEnd: KvValue;
  resource: "all" | "key" | "prefix";
}
export interface EtcdAuthRoleListResponse {
  roles: string[];
}
export interface EtcdAuthRoleDetail {
  role: string;
  permissions: EtcdAuthPermission[];
}
export interface EtcdPreflightResponse {
  token: string;
  action: string;
  confirmationText: string;
  expiresAtMs: number;
  clusterId?: KvInt64 | null;
}
export interface EtcdDangerousApproval {
  preflightToken: string;
  confirmationText: string;
}

export async function etcdListPrefix(connectionId: string, prefix: string, limit: number, continuation?: string | null, options?: KvListPrefixOptions | null): Promise<KvListPrefixResponse> {
  return invoke("etcd_list_prefix", {
    connectionId,
    prefix,
    limit,
    continuation,
    revision: options?.revision ?? null,
    includeValues: options?.includeValues ?? null,
  });
}

export async function etcdSupportsTtl(connectionId: string): Promise<boolean> {
  return invoke("etcd_supports_ttl", { connectionId });
}

export async function etcdGet(connectionId: string, key: string, options?: KvGetOptions | null): Promise<KvGetResponse> {
  return invoke("etcd_get", {
    connectionId,
    key,
    keyBytes: options?.keyBytes ?? null,
    revision: options?.revision ?? null,
    metadataOnly: options?.metadataOnly ?? null,
  });
}

export async function etcdPut(connectionId: string, key: string, value: KvValue, options?: KvPutOptions | number | null): Promise<KvPutResponse> {
  const legacyLease = typeof options === "number" ? options : null;
  const putOptions = typeof options === "object" ? options : null;
  return invoke("etcd_put", {
    connectionId,
    key,
    value,
    lease: legacyLease ?? putOptions?.lease ?? null,
    ttl: putOptions?.ttl ?? null,
    preserveLease: putOptions?.preserveLease ?? null,
    keyBytes: putOptions?.keyBytes ?? null,
    expectedModRevision: putOptions?.expectedModRevision ?? null,
    expectedCreateRevision: putOptions?.expectedCreateRevision ?? null,
  });
}

export async function etcdDelete(connectionId: string, key: string, options?: KvDeleteOptions | null): Promise<KvDeleteResponse> {
  return invoke("etcd_delete", {
    connectionId,
    key,
    keyBytes: options?.keyBytes ?? null,
    expectedModRevision: options?.expectedModRevision ?? null,
  });
}

export async function etcdRename(
  connectionId: string,
  request: {
    key: string;
    keyBytes?: KvValue | null;
    newKey: string;
    expectedModRevision?: KvInt64 | null;
  },
): Promise<{ renamed: boolean; revision?: KvInt64 | null }> {
  return invoke("etcd_rename", { connectionId, request });
}
export async function etcdHistory(
  connectionId: string,
  request: {
    key: string;
    keyBytes?: KvValue | null;
    startRevision?: KvInt64 | null;
    endRevision?: KvInt64 | null;
    limit: number;
  },
): Promise<KvHistoryResponse> {
  return invoke("etcd_history", { connectionId, request });
}
export async function etcdStatus(connectionId: string): Promise<KvStatusResponse> {
  return invoke("etcd_status", { connectionId });
}
export async function etcdPreflight(connectionId: string, action: string, params: Record<string, unknown>): Promise<EtcdPreflightResponse> {
  return invoke("etcd_preflight", { connectionId, request: { action, params } });
}
export async function etcdCompact(connectionId: string, revision: KvInt64, approval: EtcdDangerousApproval): Promise<{ revision: KvInt64 }> {
  return invoke("etcd_compact", { connectionId, revision, ...approval });
}
export async function etcdDefrag(connectionId: string, endpoints: string[], approval: EtcdDangerousApproval): Promise<EtcdDefragResponse> {
  return invoke("etcd_defrag", { connectionId, endpoints, ...approval });
}
export async function etcdWatchStart(connectionId: string, request: EtcdWatchStartRequest): Promise<EtcdWatchStartResponse> {
  return invoke("etcd_watch_start", { connectionId, request });
}
export async function etcdWatchPoll(connectionId: string, watchId: string): Promise<EtcdWatchPollResponse> {
  return invoke("etcd_watch_poll", { connectionId, watchId });
}
export async function etcdWatchStop(connectionId: string, watchId: string): Promise<{ stopped: boolean }> {
  return invoke("etcd_watch_stop", { connectionId, watchId });
}
export async function etcdLeaseList(connectionId: string, limit = 100, continuation?: string | null): Promise<EtcdLeaseListResponse> {
  return invoke("etcd_lease_list", { connectionId, limit, continuation: continuation ?? null });
}
export async function etcdLeaseCall<T = unknown>(connectionId: string, operation: "get" | "grant" | "keepalive" | "revoke", params: Record<string, unknown>, approval?: EtcdDangerousApproval): Promise<T> {
  return invoke("etcd_lease_call", { connectionId, operation, params, ...approval });
}
export async function etcdAuthCall<T = unknown>(connectionId: string, operation: string, params: Record<string, unknown>, approval?: EtcdDangerousApproval): Promise<T> {
  return invoke("etcd_auth_call", { connectionId, operation, params, ...approval });
}

// --- ZooKeeper ---
export async function zookeeperListPrefix(connectionId: string, prefix: string, limit: number, continuation?: string | null, options?: KvListPrefixOptions | null): Promise<KvListPrefixResponse> {
  return invoke("zookeeper_list_prefix", {
    connectionId,
    prefix,
    limit,
    continuation,
    recursive: options?.recursive ?? null,
  });
}

export async function zookeeperGet(connectionId: string, key: string): Promise<KvGetResponse> {
  return invoke("zookeeper_get", { connectionId, key });
}

export async function zookeeperPut(connectionId: string, key: string, value: KvValue, options?: KvPutOptions | null): Promise<KvPutResponse> {
  return invoke("zookeeper_put", {
    connectionId,
    key,
    value,
    options: options ?? null,
  });
}

export async function zookeeperDelete(connectionId: string, key: string): Promise<KvDeleteResponse> {
  return invoke("zookeeper_delete", { connectionId, key });
}

// --- Consul KV ---
export async function consulCapabilities(connectionId: string): Promise<import("@/types/consul").ConsulCapabilities> {
  return invoke("consul_capabilities", { connectionId });
}

export async function consulTxn(connectionId: string, request: import("@/types/consul").ConsulTxnRequest): Promise<import("@/types/consul").ConsulTxnResult> {
  return invoke("consul_txn", { connectionId, request });
}

export async function consulRenameKey(connectionId: string, source: string, target: string, expectedModifyIndex: KvInt64, copy = false): Promise<import("@/types/consul").ConsulTxnResult> {
  return invoke("consul_rename_key", { connectionId, source, target, expectedModifyIndex, copy });
}

export async function consulBlockingQuery(connectionId: string, request: import("@/types/consul").ConsulBlockingRequest): Promise<import("@/types/consul").ConsulBlockingResponse> {
  return invoke("consul_blocking_query", { connectionId, request });
}

export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "catalogServices" } }): Promise<import("@/types/consul").ConsulDomainWatchResponse<Record<string, string[]>>>;
export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "catalogNodes" } }): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulCatalogNode[]>>;
export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "catalogServiceNodes"; service: string } }): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulCatalogServiceNode[]>>;
export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "catalogNodeServices"; node: string } }): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulNodeServices>>;
export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "healthNode"; node: string } }): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulHealthCheck[]>>;
export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "healthServiceChecks"; service: string } }): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulHealthCheck[]>>;
export function consulDomainWatch(
  connectionId: string,
  request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "healthServiceInstances"; service: string; passing: boolean | null } },
): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulServiceInstance[]>>;
export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest & { target: { kind: "healthState"; state: string } }): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulHealthCheck[]>>;
export function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulDomainWatchItems>>;
export async function consulDomainWatch(connectionId: string, request: import("@/types/consul").ConsulDomainWatchRequest): Promise<import("@/types/consul").ConsulDomainWatchResponse<import("@/types/consul").ConsulDomainWatchItems>> {
  return invoke("consul_domain_watch", { connectionId, request });
}

export async function consulCancelBlocking(connectionId: string, scope: import("@/types/consul").ConsulScope, generation: number, operationId: string): Promise<boolean> {
  return invoke("consul_cancel_blocking", { connectionId, scope, generation, operationId });
}

export async function consulWatchStart(connectionId: string, request: import("@/types/consul").ConsulBlockingRequest): Promise<string> {
  return invoke("consul_watch_start", { connectionId, request });
}

export async function consulListRecursive(connectionId: string, prefix: string, maxEntries = 10_000, maxValueBytes = 32 * 1024 * 1024): Promise<import("@/types/consul").ConsulRecursiveListResponse> {
  return invoke("consul_list_recursive", { connectionId, prefix, maxEntries, maxValueBytes });
}

export async function consulSearch(connectionId: string, request: import("@/types/consul").ConsulSearchRequest): Promise<import("@/types/consul").ConsulSearchResponse> {
  return invoke("consul_search", { connectionId, request });
}

export async function consulSearchProgress(connectionId: string, requestId: string, scope: import("@/types/consul").ConsulScope, generation: number): Promise<import("@/types/consul").ConsulSearchProgress> {
  return invoke("consul_search_progress", { connectionId, requestId, scope, generation });
}

export async function consulCancelSearch(connectionId: string, requestId: string, scope: import("@/types/consul").ConsulScope, generation: number): Promise<boolean> {
  return invoke("consul_cancel_search", { connectionId, requestId, scope, generation });
}

export async function consulExportBundle(connectionId: string, request: import("@/types/consul").ConsulExportRequest): Promise<import("@/types/consul").ConsulKvBundle> {
  return invoke("consul_export_bundle", { connectionId, request });
}

export async function consulImportPreview(connectionId: string, request: import("@/types/consul").ConsulImportRequest): Promise<import("@/types/consul").ConsulImportPreview> {
  return invoke("consul_import_preview", { connectionId, request });
}

export async function consulImportExecute(connectionId: string, request: import("@/types/consul").ConsulImportRequest): Promise<import("@/types/consul").ConsulImportReport> {
  return invoke("consul_import_execute", { connectionId, request });
}

export async function consulDeletePrefixPreview(connectionId: string, prefix: string): Promise<import("@/types/consul").ConsulDeletePrefixPreview> {
  return invoke("consul_delete_prefix_preview", { connectionId, prefix });
}

export async function consulDeletePrefixExecute(connectionId: string, request: import("@/types/consul").ConsulDeletePrefixRequest): Promise<import("@/types/consul").ConsulDeletePrefixReport> {
  return invoke("consul_delete_prefix_execute", { connectionId, request });
}

export async function consulListPrefix(connectionId: string, prefix: string, limit: number, continuation?: string | null): Promise<KvListPrefixResponse> {
  return invoke("consul_list_prefix", { connectionId, prefix, limit, continuation: continuation ?? null });
}

export async function consulGet(connectionId: string, key: string): Promise<KvGetResponse> {
  return invoke("consul_get", { connectionId, key });
}

export async function consulPut(connectionId: string, key: string, value: KvValue, options?: KvPutOptions | null): Promise<KvPutResponse> {
  return invoke("consul_put", { connectionId, key, value, options: options ?? null });
}

export async function consulDelete(connectionId: string, key: string, options?: KvDeleteOptions | null): Promise<KvDeleteResponse> {
  return invoke("consul_delete", { connectionId, key, options: options ?? null });
}

export async function consulPreparedQueryList(connectionId: string): Promise<import("@/types/consul").ConsulPreparedQuery[]> {
  return invoke("consul_prepared_query_list", { connectionId });
}
export async function consulPreparedQueryRead(connectionId: string, id: string): Promise<import("@/types/consul").ConsulPreparedQuery> {
  return invoke("consul_prepared_query_read", { connectionId, id });
}
export async function consulPreparedQueryCreate(connectionId: string, input: import("@/types/consul").ConsulPreparedQueryInput): Promise<string> {
  return invoke("consul_prepared_query_create", { connectionId, input });
}
export async function consulPreparedQueryUpdate(connectionId: string, id: string, input: import("@/types/consul").ConsulPreparedQueryInput): Promise<void> {
  return invoke("consul_prepared_query_update", { connectionId, id, input });
}
export async function consulPreparedQueryDelete(connectionId: string, id: string): Promise<void> {
  return invoke("consul_prepared_query_delete", { connectionId, id });
}
export async function consulPreparedQueryExecute(connectionId: string, request: import("@/types/consul").ConsulPreparedQueryExecuteRequest): Promise<import("@/types/consul").ConsulPreparedQueryExecuteResponse> {
  return invoke("consul_prepared_query_execute", { connectionId, request });
}
export async function consulPreparedQueryExplain(connectionId: string, query: string): Promise<unknown> {
  return invoke("consul_prepared_query_explain", { connectionId, query });
}
export async function consulEventList(connectionId: string, name?: string | null): Promise<import("@/types/consul").ConsulEvent[]> {
  return invoke("consul_event_list", { connectionId, name: name ?? null });
}
export async function consulEventFire(connectionId: string, request: import("@/types/consul").ConsulEventFireRequest): Promise<import("@/types/consul").ConsulEvent> {
  return invoke("consul_event_fire", { connectionId, request });
}
export async function consulCoordinateNodes(connectionId: string): Promise<import("@/types/consul").ConsulCoordinate[]> {
  return invoke("consul_coordinate_nodes", { connectionId });
}
export async function consulOperatorRead(connectionId: string, kind: import("@/types/consul").ConsulOperatorReadKind): Promise<import("@/types/consul").ConsulOperatorDocument> {
  return invoke("consul_operator_read", { connectionId, kind });
}
export async function consulSnapshotGenerate(connectionId: string): Promise<import("@/types/consul").ConsulSnapshot> {
  return invoke("consul_snapshot_generate", { connectionId });
}
export async function consulSnapshotRestore(connectionId: string, request: import("@/types/consul").ConsulSnapshotRestoreRequest): Promise<void> {
  return invoke("consul_snapshot_restore", { connectionId, request });
}
export async function consulAutopilotUpdate(connectionId: string, update: import("@/types/consul").ConsulAutopilotUpdate, confirmation: string): Promise<void> {
  return invoke("consul_autopilot_update", { connectionId, update, confirmation });
}
export async function consulRaftTransfer(connectionId: string, request: import("@/types/consul").ConsulRaftWriteRequest): Promise<void> {
  return invoke("consul_raft_transfer", { connectionId, request });
}
export async function consulRaftRemove(connectionId: string, request: import("@/types/consul").ConsulRaftWriteRequest): Promise<void> {
  return invoke("consul_raft_remove", { connectionId, request });
}
export async function consulKeyringWrite(connectionId: string, request: import("@/types/consul").ConsulKeyringWriteRequest): Promise<void> {
  return invoke("consul_keyring_write", { connectionId, request });
}
export async function consulLicenseWrite(connectionId: string, request: import("@/types/consul").ConsulLicenseWriteRequest): Promise<void> {
  return invoke("consul_license_write", { connectionId, request });
}

export async function consulStatusLeader(connectionId: string): Promise<string> {
  return invoke("consul_status_leader", { connectionId });
}
export async function consulStatusPeers(connectionId: string): Promise<string[]> {
  return invoke("consul_status_peers", { connectionId });
}
export async function consulAgentSelf(connectionId: string): Promise<import("@/types/consul").ConsulAgentIdentity> {
  return invoke("consul_agent_self", { connectionId });
}
export async function consulAgentMembers(connectionId: string, wan = false, segment?: string | null): Promise<import("@/types/consul").ConsulAgentMember[]> {
  return invoke("consul_agent_members", { connectionId, wan, segment: segment ?? null });
}
export async function consulAgentMetrics(connectionId: string): Promise<unknown> {
  return invoke("consul_agent_metrics", { connectionId });
}
export async function consulCatalogDatacenters(connectionId: string): Promise<string[]> {
  return invoke("consul_catalog_datacenters", { connectionId });
}
export async function consulCatalogNodes(connectionId: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulCatalogNode[]>> {
  return invoke("consul_catalog_nodes", { connectionId, options });
}
export async function consulCatalogServices(connectionId: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<Record<string, string[]>>> {
  return invoke("consul_catalog_services", { connectionId, options });
}
export async function consulCatalogServiceNodes(connectionId: string, service: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulCatalogServiceNode[]>> {
  return invoke("consul_catalog_service_nodes", { connectionId, service, options });
}
export async function consulCatalogNodeServices(connectionId: string, node: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulNodeServices>> {
  return invoke("consul_catalog_node_services", { connectionId, node, options });
}
export async function consulHealthNode(connectionId: string, node: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulHealthCheck[]>> {
  return invoke("consul_health_node", { connectionId, node, options });
}
export async function consulHealthChecks(connectionId: string, service: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulHealthCheck[]>> {
  return invoke("consul_health_checks", { connectionId, service, options });
}
export async function consulHealthService(connectionId: string, service: string, passing: boolean | null = null, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulServiceInstance[]>> {
  return invoke("consul_health_service", { connectionId, service, passing, options });
}
export async function consulHealthState(connectionId: string, healthState: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulHealthCheck[]>> {
  return invoke("consul_health_state", { connectionId, healthState, options });
}
export async function consulAgentServices(connectionId: string): Promise<Record<string, import("@/types/consul").ConsulAgentService>> {
  return invoke("consul_agent_services", { connectionId });
}
export async function consulAgentService(connectionId: string, id: string): Promise<import("@/types/consul").ConsulAgentService> {
  return invoke("consul_agent_service", { connectionId, id });
}
export async function consulAgentChecks(connectionId: string): Promise<Record<string, import("@/types/consul").ConsulHealthCheck>> {
  return invoke("consul_agent_checks", { connectionId });
}
export async function consulAgentRegisterService(connectionId: string, registration: import("@/types/consul").ConsulAgentServiceRegistration): Promise<import("@/types/consul").ConsulAgentWriteResult> {
  return invoke("consul_agent_register_service", { connectionId, registration });
}
export async function consulAgentDeregisterService(connectionId: string, id: string): Promise<import("@/types/consul").ConsulAgentWriteResult> {
  return invoke("consul_agent_deregister_service", { connectionId, id });
}
export async function consulAgentServiceMaintenance(connectionId: string, id: string, enable: boolean, reason?: string | null): Promise<import("@/types/consul").ConsulAgentWriteResult> {
  return invoke("consul_agent_service_maintenance", { connectionId, id, enable, reason: reason ?? null });
}
export async function consulAgentRegisterCheck(connectionId: string, registration: import("@/types/consul").ConsulAgentCheckRegistration): Promise<import("@/types/consul").ConsulAgentWriteResult> {
  return invoke("consul_agent_register_check", { connectionId, registration });
}
export async function consulAgentDeregisterCheck(connectionId: string, id: string): Promise<import("@/types/consul").ConsulAgentWriteResult> {
  return invoke("consul_agent_deregister_check", { connectionId, id });
}
export async function consulAgentUpdateTtl(connectionId: string, id: string, status: import("@/types/consul").ConsulCheckStatus, output?: string | null): Promise<import("@/types/consul").ConsulAgentWriteResult> {
  return invoke("consul_agent_update_ttl", { connectionId, id, status, output: output ?? null });
}
export async function consulSessions(connectionId: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulSession[]>> {
  return invoke("consul_sessions", { connectionId, options });
}
export async function consulNodeSessions(connectionId: string, node: string, options: import("@/types/consul").ConsulReadOptions = {}): Promise<import("@/types/consul").ConsulListResponse<import("@/types/consul").ConsulSession[]>> {
  return invoke("consul_node_sessions", { connectionId, node, options });
}
export async function consulSession(connectionId: string, id: string): Promise<import("@/types/consul").ConsulSession | null> {
  return invoke("consul_session", { connectionId, id });
}
export async function consulSessionKeys(connectionId: string, id: string): Promise<import("@/types/consul").ConsulSessionKeysResponse> {
  return invoke("consul_session_keys", { connectionId, id });
}
export async function consulSessionDestroyImpact(connectionId: string, id: string): Promise<import("@/types/consul").ConsulSessionDestroyImpact> {
  return invoke("consul_session_destroy_impact", { connectionId, id });
}
export async function consulCreateSession(connectionId: string, request: import("@/types/consul").ConsulSessionCreateRequest): Promise<import("@/types/consul").ConsulSession> {
  return invoke("consul_create_session", { connectionId, request });
}
export async function consulRenewSession(connectionId: string, id: string): Promise<import("@/types/consul").ConsulSession> {
  return invoke("consul_renew_session", { connectionId, id });
}
export async function consulDestroySession(connectionId: string, request: import("@/types/consul").ConsulSessionDestroyRequest): Promise<boolean> {
  return invoke("consul_destroy_session", { connectionId, request });
}
export async function consulAcquireLock(connectionId: string, request: import("@/types/consul").ConsulLockRequest): Promise<import("@/types/consul").ConsulLockResponse> {
  return invoke("consul_acquire_lock", { connectionId, request });
}
export async function consulReleaseLock(connectionId: string, key: string, session: string): Promise<import("@/types/consul").ConsulLockResponse> {
  return invoke("consul_release_lock", { connectionId, key, session });
}

export async function consulAclList(connectionId: string, kind: import("@/types/consul").ConsulAclKind): Promise<import("@/types/consul").ConsulAclList> {
  return invoke("consul_acl_list", { connectionId, kind });
}
export async function consulAclTokenSelf(connectionId: string): Promise<import("@/types/consul").ConsulAclToken> {
  return invoke("consul_acl_token_self", { connectionId });
}
export async function consulAclTokenClone(connectionId: string, accessorId: string, description: string): Promise<import("@/types/consul").ConsulAclToken> {
  return invoke("consul_acl_token_clone", { connectionId, accessorId, request: { Description: description } });
}
export async function consulAclGet(connectionId: string, kind: import("@/types/consul").ConsulAclKind, id: string): Promise<import("@/types/consul").ConsulAclItem> {
  return invoke("consul_acl_get", { connectionId, kind, id });
}
export async function consulAclApply(connectionId: string, id: string | null, value: import("@/types/consul").ConsulAclWrite): Promise<import("@/types/consul").ConsulAclItem> {
  return invoke("consul_acl_apply", { connectionId, id, value });
}
export async function consulAclReferences(connectionId: string, kind: import("@/types/consul").ConsulAclKind, id: string): Promise<import("@/types/consul").ConsulAclReferences> {
  return invoke("consul_acl_references", { connectionId, kind, id });
}
export async function consulAclDelete(connectionId: string, kind: import("@/types/consul").ConsulAclKind, id: string): Promise<import("@/types/consul").ConsulAclReferences> {
  return invoke("consul_acl_delete", { connectionId, kind, id });
}
export async function consulEnterpriseList(connectionId: string, kind: import("@/types/consul").ConsulEnterpriseKind): Promise<import("@/types/consul").ConsulEnterpriseList> {
  return invoke("consul_enterprise_list", { connectionId, kind });
}
export async function consulEnterpriseGet(connectionId: string, kind: import("@/types/consul").ConsulEnterpriseKind, name: string): Promise<import("@/types/consul").ConsulEnterpriseItem> {
  return invoke("consul_enterprise_get", { connectionId, kind, name });
}
export async function consulEnterpriseApply(connectionId: string, existingName: string | null, item: import("@/types/consul").ConsulEnterpriseWrite): Promise<import("@/types/consul").ConsulEnterpriseItem> {
  return invoke("consul_enterprise_apply", { connectionId, existingName, item });
}
export async function consulEnterpriseImpact(connectionId: string, kind: import("@/types/consul").ConsulEnterpriseKind, name: string): Promise<import("@/types/consul").ConsulScopeImpact> {
  return invoke("consul_enterprise_impact", { connectionId, kind, name });
}
export async function consulEnterpriseDelete(connectionId: string, kind: import("@/types/consul").ConsulEnterpriseKind, name: string): Promise<import("@/types/consul").ConsulScopeImpact> {
  return invoke("consul_enterprise_delete", { connectionId, kind, name });
}
export async function consulMeshConfigList(connectionId: string, kind: string): Promise<import("@/types/consul").ConsulConfigEntry[]> {
  return invoke("consul_mesh_config_list", { connectionId, kind });
}
export async function consulMeshConfigGet(connectionId: string, kind: string, name: string): Promise<import("@/types/consul").ConsulConfigEntry> {
  return invoke("consul_mesh_config_get", { connectionId, kind, name });
}
export async function consulMeshConfigApply(connectionId: string, request: import("@/types/consul").ConsulConfigEntryApply): Promise<import("@/types/consul").ConsulConfigEntry> {
  return invoke("consul_mesh_config_apply", { connectionId, request });
}
export async function consulMeshConfigDelete(connectionId: string, kind: string, name: string, expectedModifyIndex: number): Promise<boolean> {
  return invoke("consul_mesh_config_delete", { connectionId, kind, name, expectedModifyIndex });
}
export async function consulMeshIntentionsList(connectionId: string): Promise<import("@/types/consul").ConsulIntention[]> {
  return invoke("consul_mesh_intentions_list", { connectionId });
}
export async function consulMeshIntentionGet(connectionId: string, id: string): Promise<import("@/types/consul").ConsulIntention> {
  return invoke("consul_mesh_intention_get", { connectionId, id });
}
export async function consulMeshIntentionGetExact(connectionId: string, request: import("@/types/consul").ConsulIntentionExactRequest): Promise<import("@/types/consul").ConsulIntention> {
  return invoke("consul_mesh_intention_get_exact", { connectionId, request });
}
export async function consulMeshIntentionUpsert(connectionId: string, item: import("@/types/consul").ConsulIntention): Promise<import("@/types/consul").ConsulIntention> {
  return invoke("consul_mesh_intention_upsert", { connectionId, item });
}
export async function consulMeshIntentionDelete(connectionId: string, id: string): Promise<boolean> {
  return invoke("consul_mesh_intention_delete", { connectionId, id });
}
export async function consulMeshIntentionDeleteExact(connectionId: string, request: import("@/types/consul").ConsulIntentionExactRequest): Promise<boolean> {
  return invoke("consul_mesh_intention_delete_exact", { connectionId, request });
}
export async function consulMeshIntentionMatch(connectionId: string, request: import("@/types/consul").ConsulIntentionMatchRequest): Promise<import("@/types/consul").ConsulIntention[]> {
  return invoke("consul_mesh_intention_match", { connectionId, request });
}
export async function consulMeshIntentionCheck(connectionId: string, request: import("@/types/consul").ConsulIntentionCheckRequest): Promise<import("@/types/consul").ConsulIntentionCheckResponse> {
  return invoke("consul_mesh_intention_check", { connectionId, request });
}
export async function consulMeshDiscoveryChain(connectionId: string, service: string): Promise<import("@/types/consul").ConsulDiscoveryChain> {
  return invoke("consul_mesh_discovery_chain", { connectionId, service });
}
export async function consulMeshPeeringList(connectionId: string): Promise<import("@/types/consul").ConsulPeering[]> {
  return invoke("consul_mesh_peering_list", { connectionId });
}
export async function consulMeshPeeringGet(connectionId: string, name: string): Promise<import("@/types/consul").ConsulPeering> {
  return invoke("consul_mesh_peering_get", { connectionId, name });
}
export async function consulMeshPeeringGenerateToken(connectionId: string, request: import("@/types/consul").ConsulPeeringGenerateRequest): Promise<import("@/types/consul").ConsulPeeringToken> {
  return invoke("consul_mesh_peering_generate_token", { connectionId, request });
}
export async function consulMeshPeeringEstablish(connectionId: string, request: import("@/types/consul").ConsulPeeringEstablishRequest): Promise<import("@/types/consul").ConsulPeering> {
  return invoke("consul_mesh_peering_establish", { connectionId, request });
}
export async function consulMeshPeeringDelete(connectionId: string, name: string): Promise<boolean> {
  return invoke("consul_mesh_peering_delete", { connectionId, name });
}
export async function consulMeshExportedServicesList(connectionId: string): Promise<import("@/types/consul").ConsulExportedService[]> {
  return invoke("consul_mesh_exported_services_list", { connectionId });
}
export async function consulMeshExportedServicesApply(connectionId: string, name: string, expectedModifyIndex: number, raw: Record<string, unknown>): Promise<import("@/types/consul").ConsulConfigEntry> {
  return invoke("consul_mesh_exported_services_apply", { connectionId, name, expectedModifyIndex, raw });
}

// --- HBase ---
export async function hbaseGetTableSchema(connectionId: string, namespace: string, table: string): Promise<import("@/types/hbase").HBaseTableSchema> {
  return invoke("hbase_get_table_schema", { connectionId, namespace, table });
}

export async function hbaseScanRows(connectionId: string, namespace: string, table: string, rowKeyPrefix: string | undefined, limit: number): Promise<import("@/types/hbase").HBaseScanResult> {
  return invoke("hbase_scan_rows", {
    connectionId,
    namespace,
    table,
    rowKeyPrefix,
    limit,
  });
}

export async function hbaseGetRow(connectionId: string, namespace: string, table: string, rowKey: string, rowKeyEncoding?: import("@/types/hbase").HBaseValueEncoding): Promise<import("@/types/hbase").HBaseRow | null> {
  return invoke("hbase_get_row", {
    connectionId,
    namespace,
    table,
    rowKey,
    rowKeyEncoding,
  });
}

export async function hbasePutRow(connectionId: string, namespace: string, table: string, input: import("@/types/hbase").HBasePutRowInput): Promise<void> {
  return invoke("hbase_put_row", { connectionId, namespace, table, input });
}

export async function hbaseDeleteRow(connectionId: string, namespace: string, table: string, rowKey: string, rowKeyEncoding?: import("@/types/hbase").HBaseValueEncoding): Promise<void> {
  return invoke("hbase_delete_row", {
    connectionId,
    namespace,
    table,
    rowKey,
    rowKeyEncoding,
  });
}

export async function hbaseCreateTable(connectionId: string, namespace: string, table: string, columnFamilies: string[]): Promise<void> {
  return invoke("hbase_create_table", {
    connectionId,
    namespace,
    table,
    columnFamilies,
  });
}

export async function hbaseDeleteTable(connectionId: string, namespace: string, table: string): Promise<void> {
  return invoke("hbase_delete_table", { connectionId, namespace, table });
}

// --- Document stores ---
export interface DocumentQueryResult {
  documents: any[];
  raw_documents?: string[];
  extended_documents?: any[];
  total: number;
  total_is_exact?: boolean;
  next_cursor?: string;
}

export interface DynamoDbKeyInfo {
  name: string;
  attributeType: "S" | "N" | "B" | string;
}

export interface DynamoDbIndexInfo {
  name: string;
  kind: "global" | "local" | string;
  partitionKey: DynamoDbKeyInfo;
  sortKey?: DynamoDbKeyInfo;
  projectionType: "ALL" | "KEYS_ONLY" | "INCLUDE" | string;
  nonKeyAttributes: string[];
}

export interface DynamoDbTableDescription {
  name: string;
  status: string;
  itemCount: number;
  sizeBytes: number;
  partitionKey: DynamoDbKeyInfo;
  sortKey?: DynamoDbKeyInfo;
  indexes: DynamoDbIndexInfo[];
}

// Kept for callers that are specifically using MongoDB APIs.
export type MongoDocumentResult = DocumentQueryResult;

export interface MongoCollectionStatsResult {
  count: unknown;
  size: unknown;
  avgObjSize: unknown;
  storageSize: unknown;
  totalIndexSize: unknown;
  nindexes: unknown;
}

export interface MongoDropIndexFailure {
  name: string;
  message: string;
}

export interface MongoDropIndexesResult {
  dropped_names: string[];
  affected_rows: number;
  failures?: MongoDropIndexFailure[];
}

export interface MongoIndexKey {
  field: string;
  /** `1`, `-1`, or a MongoDB key type such as `text` / `2dsphere` / `hashed`. */
  direction: string;
}

/** Full MongoDB index specification, carrying the options `IndexInfo` cannot hold. */
export interface MongoIndexSpec {
  name: string;
  keys: MongoIndexKey[];
  is_unique: boolean;
  is_primary: boolean;
  is_sparse: boolean;
  /** TTL in seconds; null when the index does not expire. */
  expire_after_seconds: number | null;
  partial_filter_expression: string | null;
  /** Ignored by MongoDB 4.2+, still reported by older servers. */
  background: boolean;
  /** Only meaningful for geoHaystack indexes, removed in MongoDB 4.4+. */
  bucket_size: number | null;
  hidden: boolean;
  /** False when the driver could not report the properties above (Legacy Agent). */
  properties_complete: boolean;
  extra_options: string | null;
}

export interface MongoCloneCollectionResult {
  documents_copied: number;
  indexes_copied: number;
}

export interface MongoGridFsFileInfo {
  id: string;
  filename?: string;
  length: number;
  chunkSize: number;
  uploadDate?: string;
  metadata?: any;
  md5?: string;
  contentType?: string;
  aliases?: string[];
}

export interface MongoGridFsBucketInfo {
  name: string;
  fileCount: number;
  totalBytes: number;
}

export async function documentListDatabases(connectionId: string): Promise<string[]> {
  return invoke("document_list_databases", { connectionId });
}

export async function mongoListDatabases(connectionId: string): Promise<string[]> {
  return documentListDatabases(connectionId);
}

export async function documentListCollections(connectionId: string, database: string): Promise<CollectionInfo[]> {
  return invoke("document_list_collections", { connectionId, database });
}

export async function mongoListCollections(connectionId: string, database: string): Promise<CollectionInfo[]> {
  return documentListCollections(connectionId, database);
}

export async function vectorGetCollectionDetail(connectionId: string, database: string, collection: string): Promise<CollectionInfo> {
  return invoke("vector_collection_detail", {
    connectionId,
    database,
    collection,
  });
}

export async function mongoCreateDatabase(connectionId: string, database: string): Promise<void> {
  return invoke("mongo_create_database", { connectionId, database });
}

export async function mongoCreateCollection(connectionId: string, database: string, collection: string): Promise<void> {
  return invoke("mongo_create_collection", { connectionId, database, collection });
}

export async function mongoDropDatabase(connectionId: string, database: string): Promise<void> {
  return invoke("mongo_drop_database", { connectionId, database });
}

export async function mongoDropCollection(connectionId: string, database: string, collection: string): Promise<void> {
  return invoke("mongo_drop_collection", {
    connectionId,
    database,
    collection,
  });
}

export async function mongoRenameCollection(connectionId: string, database: string, collection: string, newName: string): Promise<void> {
  return invoke("mongo_rename_collection", {
    connectionId,
    database,
    collection,
    newName,
  });
}

export async function mongoCloneCollection(connectionId: string, database: string, sourceCollection: string, targetCollection: string): Promise<MongoCloneCollectionResult> {
  return invoke("mongo_clone_collection", {
    connectionId,
    database,
    sourceCollection,
    targetCollection,
  });
}

export async function vectorDropDatabase(connectionId: string, database: string): Promise<void> {
  return invoke("vector_drop_database", { connectionId, database });
}

export async function vectorDropCollection(connectionId: string, database: string, collection: string): Promise<void> {
  return invoke("vector_drop_collection", { connectionId, database, collection });
}

export async function vectorRenameCollection(connectionId: string, database: string, collection: string, newName: string): Promise<void> {
  return invoke("vector_rename_collection", { connectionId, database, collection, newName });
}

export async function elasticsearchListIndices(connectionId: string): Promise<string[]> {
  const collections = await documentListCollections(connectionId, "default");
  return [...new Set(collections.flatMap((collection) => [collection.name, ...(collection.aliases ?? [])].filter((name) => name.trim())))];
}

/** Lists every Meilisearch index visible to the current connection credentials. */
export async function meilisearchListIndexes(connectionId: string): Promise<string[]> {
  const collections = await documentListCollections(connectionId, "default");
  return collections.map((collection) => collection.name);
}

export async function vectorListCollections(connectionId: string, database?: string): Promise<CollectionInfo[]> {
  return documentListCollections(connectionId, database || "default");
}

export async function mongoFindDocuments(connectionId: string, database: string, collection: string, skip: number, limit: number, filter?: string, projection?: string, sort?: string, collation?: string, executionId?: string, includeTotal?: boolean): Promise<MongoDocumentResult> {
  return documentFindDocuments(connectionId, database, collection, skip, limit, filter, projection, sort, collation, executionId, undefined, undefined, includeTotal);
}

export async function mongoFindOne(connectionId: string, database: string, collection: string, filter?: string, projection?: string, options?: string, executionId?: string): Promise<MongoDocumentResult> {
  return invoke("mongo_find_one", {
    connectionId,
    database,
    collection,
    filter,
    projection,
    options,
    executionId,
  });
}

export async function mongoParseShellCommand(source: string): Promise<MongoCommand> {
  const raw = await invoke<Record<string, unknown>>("mongo_parse_shell_command", { source });
  return normalizeRustMongoCommand(raw);
}

export async function documentFindDocuments(
  connectionId: string,
  database: string,
  collection: string,
  skip: number,
  limit: number,
  filter?: string,
  projection?: string,
  sort?: string,
  collation?: string,
  executionId?: string,
  cursor?: string,
  cursorPagination?: boolean,
  includeTotal?: boolean,
): Promise<DocumentQueryResult> {
  return invoke("document_find_documents", {
    connectionId,
    database,
    collection,
    skip,
    limit,
    filter,
    projection,
    sort,
    collation,
    cursor,
    cursorPagination,
    includeTotal,
    executionId,
  });
}

export async function documentCountDocuments(connectionId: string, collection: string, filter?: string, executionId?: string): Promise<number> {
  return invoke("document_count_documents", {
    connectionId,
    collection,
    filter,
    executionId,
  });
}

export async function dynamodbDescribeTable(connectionId: string, table: string): Promise<DynamoDbTableDescription> {
  return invoke("dynamodb_describe_table", { connectionId, table });
}

export async function elasticsearchCountDocuments(connectionId: string, index: string, filter?: string, executionId?: string): Promise<number> {
  return invoke("elasticsearch_count_documents", {
    connectionId,
    index,
    filter,
    executionId,
  });
}

/** Read-only index metadata endpoints exposed on the Elasticsearch index context menu. */
export type ElasticsearchIndexMetadataKind = "mapping" | "settings" | "stats";

/** Outcome of clearing an index: mapping and settings are kept, documents are not. */
export interface ElasticsearchDeleteByQueryResult {
  total: number;
  deleted: number;
  versionConflicts: number;
  timedOut: boolean;
  failures: string[];
}

export async function elasticsearchGetIndexMetadata(connectionId: string, index: string, kind: ElasticsearchIndexMetadataKind): Promise<Record<string, unknown>> {
  return invoke("elasticsearch_get_index_metadata", {
    connectionId,
    index,
    kind,
  });
}

export async function elasticsearchDeleteAllDocuments(connectionId: string, index: string): Promise<ElasticsearchDeleteByQueryResult> {
  return invoke("elasticsearch_delete_all_documents", {
    connectionId,
    index,
  });
}

export async function mongoCountDocuments(connectionId: string, database: string, collection: string, filter?: string, mode?: "accurate" | "legacy", executionId?: string): Promise<number> {
  return invoke("mongo_count_documents", {
    connectionId,
    database,
    collection,
    filter,
    mode,
    executionId,
  });
}

export async function documentListGridFsFiles(connectionId: string, database: string, bucket: string, filter?: string, sort?: string): Promise<MongoGridFsFileInfo[]> {
  return invoke("document_list_gridfs_files", {
    connectionId,
    database,
    bucket,
    filter,
    sort,
  });
}

export async function documentListGridFsBuckets(connectionId: string, database: string, filter?: string, sort?: string): Promise<MongoGridFsBucketInfo[]> {
  return invoke("document_list_gridfs_buckets", {
    connectionId,
    database,
    filter,
    sort,
  });
}

export async function documentCreateGridFsBucket(connectionId: string, database: string, bucket: string): Promise<void> {
  return invoke("document_create_gridfs_bucket", {
    connectionId,
    database,
    bucket,
  });
}

export async function documentDeleteGridFsBucket(connectionId: string, database: string, bucket: string): Promise<void> {
  return invoke("document_delete_gridfs_bucket", {
    connectionId,
    database,
    bucket,
  });
}

export async function documentDownloadGridFsFile(connectionId: string, database: string, bucket: string, fileId: string): Promise<Uint8Array> {
  const data = await invoke<number[]>("document_download_gridfs_file", {
    connectionId,
    database,
    bucket,
    fileId,
  });
  return new Uint8Array(data);
}

export async function documentUploadGridFsFile(connectionId: string, database: string, bucket: string, fileName: string, data: Uint8Array, contentType?: string): Promise<string> {
  return invoke("document_upload_gridfs_file", {
    connectionId,
    database,
    bucket,
    fileName,
    data: Array.from(data),
    contentType,
  });
}

export async function documentDeleteGridFsFile(connectionId: string, database: string, bucket: string, fileId: string): Promise<void> {
  return invoke("document_delete_gridfs_file", {
    connectionId,
    database,
    bucket,
    fileId,
  });
}

export async function mongoServerVersion(connectionId: string, database: string, executionId?: string): Promise<string> {
  return invoke("mongo_server_version", {
    connectionId,
    database,
    executionId,
  });
}

export async function mongoAggregateDocuments(connectionId: string, database: string, collection: string, pipelineJson: string, maxRows?: number, optionsJson?: string, executionId?: string): Promise<MongoDocumentResult> {
  return invoke("mongo_aggregate_documents", {
    connectionId,
    database,
    collection,
    pipelineJson,
    maxRows,
    optionsJson,
    executionId,
  });
}

export async function mongoDistinct(connectionId: string, database: string, collection: string, field: string, filter?: string, executionId?: string): Promise<MongoDocumentResult> {
  return invoke("mongo_distinct", {
    connectionId,
    database,
    collection,
    field,
    filter,
    executionId,
  });
}

export async function mongoCollectionStats(connectionId: string, database: string, collection: string, scale?: number, executionId?: string): Promise<MongoCollectionStatsResult> {
  return invoke("mongo_collection_stats", {
    connectionId,
    database,
    collection,
    scale,
    executionId,
  });
}

export async function mongoListIndexSpecs(connectionId: string, database: string, collection: string): Promise<MongoIndexSpec[]> {
  return invoke("mongo_list_index_specs", {
    connectionId,
    database,
    collection,
  });
}

export async function mongoCreateIndex(connectionId: string, database: string, collection: string, keysJson: string, optionsJson?: string): Promise<{ name: string }> {
  return invoke("mongo_create_index", {
    connectionId,
    database,
    collection,
    keysJson,
    optionsJson,
  });
}

export async function mongoCreateUser(connectionId: string, database: string, userJson: string, writeConcernJson?: string): Promise<{ affected_rows: number }> {
  return invoke("mongo_create_user", {
    connectionId,
    database,
    userJson,
    writeConcernJson,
  });
}

export async function mongoRunCommand(connectionId: string, database: string, commandJson: string, executionId?: string): Promise<MongoDocumentResult> {
  return invoke("mongo_run_command", {
    connectionId,
    database,
    commandJson,
    executionId,
  });
}

export async function mongoDropIndexes(connectionId: string, database: string, collection: string, indexesJson?: string, single = false): Promise<MongoDropIndexesResult> {
  return invoke("mongo_drop_indexes", {
    connectionId,
    database,
    collection,
    indexesJson,
    single,
  });
}

export async function mongoInsertDocument(connectionId: string, database: string, collection: string, docJson: string, routing?: string): Promise<string> {
  return documentInsertDocument(connectionId, database, collection, docJson, routing);
}

export async function documentInsertDocument(connectionId: string, database: string, collection: string, docJson: string, routing?: string, preserveBsonTypes?: boolean): Promise<string> {
  return invoke("document_insert_document", {
    connectionId,
    database,
    collection,
    docJson,
    routing,
    preserveBsonTypes,
  });
}

export async function mongoInsertDocuments(connectionId: string, database: string, collection: string, docsJson: string): Promise<{ affected_rows: number }> {
  const affectedRows = await invoke<number>("mongo_insert_documents", {
    connectionId,
    database,
    collection,
    docsJson,
  });
  return { affected_rows: affectedRows };
}

export async function mongoUpdateDocument(connectionId: string, database: string, collection: string, id: string, docJson: string, routing?: string): Promise<number> {
  return documentUpdateDocument(connectionId, database, collection, id, docJson, routing);
}

export async function documentUpdateDocument(connectionId: string, database: string, collection: string, id: string, docJson: string, routing?: string): Promise<number> {
  return invoke("document_update_document", {
    connectionId,
    database,
    collection,
    id,
    docJson,
    routing,
  });
}

export async function mongoExplainFind(connectionId: string, database: string, collection: string, options: { skip: number; limit: number; filter?: string; projection?: string; sort?: string; collation?: string; verbosity?: string }, executionId?: string): Promise<unknown> {
  return invoke<unknown>("mongo_explain_find", {
    connectionId,
    database,
    collection,
    skip: options.skip,
    limit: options.limit,
    filter: options.filter,
    projection: options.projection,
    sort: options.sort,
    collation: options.collation,
    verbosity: options.verbosity,
    executionId,
  });
}

export async function mongoBulkWrite(connectionId: string, database: string, collection: string, operationsJson: string, optionsJson?: string): Promise<MongoBulkWriteResult> {
  return invoke<MongoBulkWriteResult>("mongo_bulk_write", {
    connectionId,
    database,
    collection,
    operationsJson,
    optionsJson,
  });
}

export async function mongoReplaceDocument(connectionId: string, database: string, collection: string, filterJson: string, replacementJson: string, optionsJson?: string): Promise<{ affected_rows: number }> {
  const affectedRows = await invoke<number>("mongo_replace_document", {
    connectionId,
    database,
    collection,
    filterJson,
    replacementJson,
    optionsJson,
  });
  return { affected_rows: affectedRows };
}

export async function mongoUpdateDocuments(connectionId: string, database: string, collection: string, filterJson: string, updateJson: string, many: boolean, optionsJson?: string): Promise<{ affected_rows: number }> {
  const affectedRows = await invoke<number>("mongo_update_documents", {
    connectionId,
    database,
    collection,
    filterJson,
    updateJson,
    many,
    optionsJson,
  });
  return { affected_rows: affectedRows };
}

export async function mongoDeleteDocument(connectionId: string, database: string, collection: string, id: MongoDeleteId, routing?: string): Promise<number> {
  return documentDeleteDocument(connectionId, database, collection, id, routing);
}

export async function documentDeleteDocument(connectionId: string, database: string, collection: string, id: MongoDeleteId, routing?: string, documentType?: string): Promise<number> {
  return invoke("document_delete_document", {
    connectionId,
    database,
    collection,
    id,
    routing,
    documentType,
  });
}

export async function documentSaveMeilisearchBatch(connectionId: string, collection: string, updates: Array<{ id: string; docJson: string }>, deleteIds: string[], inserts: string[]): Promise<number> {
  return invoke("document_save_meilisearch_batch", {
    connectionId,
    collection,
    updates,
    deleteIds,
    inserts,
  });
}

export async function meilisearchSearchDocuments(
  connectionId: string,
  index: string,
  params: { q?: string | null; filter?: string | null; sort?: string | null; limit: number; offset: number; hybridEmbedder?: string | null; hybridSemanticRatio?: number | null; showRankingScore?: boolean; rankingScoreThreshold?: number | null },
): Promise<MeilisearchSearchResult> {
  const result = await invoke<MeilisearchSearchWireResult>("meilisearch_search_documents", {
    connectionId,
    index,
    q: params.q ?? null,
    filter: params.filter ?? null,
    sort: params.sort ?? null,
    limit: params.limit,
    offset: params.offset,
    hybridEmbedder: params.hybridEmbedder ?? null,
    hybridSemanticRatio: params.hybridSemanticRatio ?? null,
    showRankingScore: params.showRankingScore ?? false,
    rankingScoreThreshold: params.rankingScoreThreshold ?? null,
  });
  return decodeMeilisearchSearchResult(result);
}

export async function meilisearchFetchDocuments(connectionId: string, index: string, params: { filter?: string | null; sort?: string | null; limit: number; offset: number }): Promise<MeilisearchDocumentPage> {
  const page = await invoke<MeilisearchDocumentPageWire>("meilisearch_fetch_documents", {
    connectionId,
    index,
    filter: params.filter ?? null,
    sort: params.sort ?? null,
    limit: params.limit,
    offset: params.offset,
  });
  return decodeMeilisearchDocumentPage(page);
}

export async function meilisearchGetDocument(connectionId: string, index: string, id: string): Promise<string> {
  return invoke("meilisearch_get_document", {
    connectionId,
    index,
    id,
  });
}

export async function meilisearchGetIndexSettings(connectionId: string, index: string): Promise<MeilisearchIndexSettings> {
  return invoke("meilisearch_get_index_settings", {
    connectionId,
    index,
  });
}

export async function meilisearchUpdateIndexSettings(connectionId: string, index: string, settings: Record<string, unknown>): Promise<void> {
  return invoke("meilisearch_update_index_settings", {
    connectionId,
    index,
    settings,
  });
}

export async function meilisearchGetIndexStats(connectionId: string, index: string): Promise<{ numberOfDocuments: number; isIndexing: boolean; fieldDistribution: Record<string, number> } & Record<string, unknown>> {
  return invoke("meilisearch_get_index_stats", {
    connectionId,
    index,
  });
}

export interface MeilisearchIndexSettings {
  [key: string]: unknown;
  pagination?: {
    maxTotalHits?: number;
  };
}

export interface MeilisearchIndexOverview {
  uid: string;
  primaryKey: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  numberOfDocuments: number;
  isIndexing: boolean;
  /** Raw document store size of this index (Meilisearch >= 1.14); null on older servers. */
  documentSize: number | null;
  /** Average document size of this index (Meilisearch >= 1.14); null on older servers. */
  avgDocumentSize: number | null;
  /** Instance-wide database size; every index shares it, so it is only a fallback. */
  databaseSize: number | null;
}

export async function meilisearchGetIndexOverview(connectionId: string, index: string): Promise<MeilisearchIndexOverview> {
  return invoke("meilisearch_get_index_overview", {
    connectionId,
    index,
  });
}

export async function meilisearchCreateIndex(connectionId: string, input: MeilisearchCreateIndexInput): Promise<void> {
  return invoke("meilisearch_create_index", { connectionId, input });
}

export async function meilisearchDeleteIndex(connectionId: string, index: string): Promise<void> {
  return invoke("meilisearch_delete_index", {
    connectionId,
    index,
  });
}

export async function meilisearchDeleteAllDocuments(connectionId: string, index: string): Promise<void> {
  return invoke("meilisearch_delete_all_documents", {
    connectionId,
    index,
  });
}

export async function meilisearchGetSystemOverview(connectionId: string): Promise<MeilisearchSystemOverview> {
  return invokeBackend("meilisearch_get_system_overview", { connectionId });
}

export async function meilisearchListKeys(connectionId: string, offset = 0, limit = 20): Promise<KeyPage> {
  return invokeBackend("meilisearch_list_keys", { connectionId, offset, limit });
}

export async function meilisearchGetKey(connectionId: string, uid: string): Promise<KeyListItem> {
  return invokeBackend("meilisearch_get_key", { connectionId, uid });
}

export async function meilisearchCreateKey(connectionId: string, input: KeyCreateInput): Promise<CreatedKey> {
  return invokeBackend("meilisearch_create_key", { connectionId, input });
}

export async function meilisearchUpdateKey(connectionId: string, uid: string, input: KeyUpdateInput): Promise<KeyListItem> {
  return invokeBackend("meilisearch_update_key", { connectionId, uid, input });
}

export async function meilisearchDeleteKey(connectionId: string, uid: string): Promise<void> {
  return invokeBackend("meilisearch_delete_key", { connectionId, uid });
}

export async function meilisearchGetTasks(connectionId: string, input: TaskListInput): Promise<TaskPage> {
  return invokeBackend("meilisearch_get_tasks", { connectionId, input });
}

export async function meilisearchGetTask(connectionId: string, uid: number, expectedIndexUid?: string): Promise<MeilisearchTask> {
  return invokeBackend("meilisearch_get_task", { connectionId, uid, expectedIndexUid: expectedIndexUid ?? null });
}

export async function meilisearchCancelTasks(connectionId: string, selector: TaskSelector): Promise<EnqueuedTaskSummary> {
  return invokeBackend("meilisearch_cancel_tasks", { connectionId, selector });
}

export async function meilisearchDeleteTasks(connectionId: string, selector: TaskSelector): Promise<EnqueuedTaskSummary> {
  return invokeBackend("meilisearch_delete_tasks", { connectionId, selector });
}

export async function mongoDeleteDocuments(connectionId: string, database: string, collection: string, filterJson: string, many: boolean): Promise<{ affected_rows: number }> {
  const affectedRows = await invoke<number>("mongo_delete_documents", {
    connectionId,
    database,
    collection,
    filterJson,
    many,
  });
  return { affected_rows: affectedRows };
}

export async function mongoFindOneAndUpdate(connectionId: string, database: string, collection: string, filterJson: string, updateJson: string, optionsJson?: string): Promise<MongoDocumentResult> {
  return invoke("mongo_find_one_and_update", {
    connectionId,
    database,
    collection,
    filterJson,
    updateJson,
    optionsJson,
  });
}

export async function mongoFindOneAndReplace(connectionId: string, database: string, collection: string, filterJson: string, replacementJson: string, optionsJson?: string): Promise<MongoDocumentResult> {
  return invoke("mongo_find_one_and_replace", {
    connectionId,
    database,
    collection,
    filterJson,
    replacementJson,
    optionsJson,
  });
}

export async function mongoFindOneAndDelete(connectionId: string, database: string, collection: string, filterJson: string, optionsJson?: string): Promise<MongoDocumentResult> {
  return invoke("mongo_find_one_and_delete", {
    connectionId,
    database,
    collection,
    filterJson,
    optionsJson,
  });
}

// --- History ---
export interface HistoryEntry {
  id: string;
  connection_id?: string;
  connection_name: string;
  database: string;
  sql: string;
  executed_at: string;
  execution_time_ms: number;
  success: boolean;
  error?: string;
  activity_kind?: "query" | "data_change" | "schema_change" | "import" | "transfer" | "redis_command";
  operation?: string;
  target?: string;
  affected_rows?: number | null;
  rollback_sql?: string | null;
  details_json?: string | null;
  source?: "sql" | "mcp" | "other";
  mcp_tool_name?: string | null;
  mcp_request_json?: string | null;
  mcp_response_json?: string | null;
  mcp_session_id?: string | null;
}

export interface HistoryConnectionFilter {
  connection_id: string;
  connection_name: string;
}

export interface HistoryDatabaseFilter extends HistoryConnectionFilter {
  database: string;
}

export interface HistoryCursor {
  executed_at: string;
  id: string;
}

export interface HistorySearchRequest {
  search_text: string;
  connections: HistoryConnectionFilter[];
  databases: HistoryDatabaseFilter[];
  activity_kind?: string;
  success?: boolean;
  started_at?: string;
  ended_at?: string;
  cursor?: HistoryCursor;
  limit: number;
  source?: "sql" | "mcp" | "other";
  mcp_tool_name?: string;
}

export interface HistorySearchResult {
  entries: HistoryEntry[];
  next_cursor?: HistoryCursor | null;
  total: number;
}

export interface HistoryConnectionOption extends HistoryConnectionFilter {
  databases: string[];
}

export type TaskType = "transfer";
export type TaskLifecycleOwner = "tauri" | "web";
export type TaskRunStatus = "running" | "succeeded" | "partial_failed" | "failed" | "cancelled";
export type TaskItemKind = "table" | "view" | "materialized_view" | "procedure" | "function" | "package" | "package_body" | "trigger" | "sequence" | "event" | "object";
export type TaskItemStatus = "pending" | "running" | "succeeded" | "skipped" | "failed" | "cancelled" | "not_started" | "incomplete";
export type TaskRowCountState = "not_applicable" | "known" | "unknown" | "incomplete";
export type TransferRunContent = "structure_and_data" | "structure_only" | "data_only";
export type TransferRunMode = "append" | "overwrite" | "upsert" | "skip_duplicates";
export type TransferRunObjectSelectionMode = "unspecified" | "explicit";

export interface TaskEndpointSnapshot {
  connectionId: string;
  databaseType: string;
  database: string;
  schema: string;
  catalog?: string | null;
}

export interface TaskRun {
  runId: string;
  taskType: TaskType;
  lifecycleOwner: TaskLifecycleOwner;
  status: TaskRunStatus;
  createdAt: string;
  startedAt: string;
  finishedAt?: string | null;
  ownerInstanceId: string;
  errorCode?: string | null;
  safeErrorSummary?: string | null;
  historyComplete: boolean;
  source: TaskEndpointSnapshot;
  target: TaskEndpointSnapshot;
}

export interface TransferRunDetails {
  runId: string;
  content: TransferRunContent;
  mode: TransferRunMode;
  batchSize: number;
  createTable: boolean;
  dropTargetBeforeCreate: boolean;
  targetTableNameCase: "preserve" | "lower" | "upper";
  quoteTargetColumnNames: boolean;
  ownershipPolicy: "preserve" | "skip" | "reassign_missing";
  filteredTableCount: number;
  tableTotal: number;
  objectSelectionMode: TransferRunObjectSelectionMode;
  selectedObjectCount?: number | null;
}

export interface TaskRunDetail {
  run: TaskRun;
  transfer?: TransferRunDetails | null;
}

export interface TaskRunCursor {
  createdAt: string;
  runId: string;
}

export interface TaskRunListQuery {
  limit?: number;
  cursor?: TaskRunCursor | null;
  taskType?: TaskType;
  status?: TaskRunStatus;
}

export interface TaskRunPage {
  items: TaskRun[];
  nextCursor?: TaskRunCursor | null;
}

export interface TaskRunItem {
  runId: string;
  itemIndex: number;
  itemKind: TaskItemKind;
  sourceObject: string;
  targetObject: string;
  status: TaskItemStatus;
  sourceRowCount?: number | null;
  movedRowCount?: number | null;
  targetRowCount?: number | null;
  rowCountState: TaskRowCountState;
  hasTableFilter: boolean;
  safeErrorSummary?: string | null;
}

export interface TaskRunItemsQuery {
  limit?: number;
  afterItemIndex?: number;
}

export interface TaskRunItemsPage {
  items: TaskRunItem[];
  nextAfterItemIndex?: number | null;
}

export async function loadTaskRuns(query: TaskRunListQuery = {}): Promise<TaskRunPage> {
  return invoke("load_task_runs", { query });
}

export async function loadTaskRun(runId: string): Promise<TaskRunDetail | null> {
  return invoke("load_task_run", { runId });
}

export async function loadTaskRunItems(runId: string, query: TaskRunItemsQuery = {}): Promise<TaskRunItemsPage> {
  return invoke("load_task_run_items", { runId, query });
}

export async function saveHistory(entry: HistoryEntry): Promise<void> {
  return invoke("save_history", { entry });
}

export async function loadHistory(limit: number, offset: number, activityKind?: string): Promise<HistoryEntry[]> {
  return invoke("load_history", {
    limit,
    offset,
    activityKind: activityKind ?? null,
  });
}

export async function searchHistory(request: HistorySearchRequest): Promise<HistorySearchResult> {
  return invoke("search_history", { request });
}

export async function loadHistoryConnectionOptions(): Promise<HistoryConnectionOption[]> {
  return invoke("load_history_connection_options");
}

export async function loadRedisHistory(limit = 100, offset = 0): Promise<HistoryEntry[]> {
  return loadHistory(limit, offset, "redis_command");
}

export async function clearHistory(): Promise<void> {
  return invoke("clear_history");
}

export async function clearHistoryBySource(source: string): Promise<void> {
  return invoke("clear_history_by_source", { source });
}

export async function cleanupMcpHistoryRetention(): Promise<number> {
  return invoke("cleanup_mcp_history_retention");
}

export async function clearRedisHistory(): Promise<void> {
  const entries = await loadRedisHistory(1000, 0);
  await Promise.all(entries.map((e) => deleteHistoryEntry(e.id)));
}

export async function deleteHistoryEntry(id: string): Promise<void> {
  return invoke("delete_history_entry", { id });
}

// --- SQL File Execution ---
export type SqlFileStatus = "started" | "running" | "statementDone" | "statementFailed" | "done" | "error" | "cancelled";

export type SqlFileEncoding = "auto" | "utf8" | "gbk" | "windows1252" | "utf16Le" | "utf16Be";

export interface SqlFileRequest {
  resolveIncludes?: boolean;
  encoding?: SqlFileEncoding;
  executionId: string;
  connectionId: string;
  database: string;
  schema?: string;
  filePath: string;
  continueOnError: boolean;
  txnSessionId?: string;
  mysqlDisableAutocommit?: boolean;
  selectedTables?: SqlFileTable[];
  partCooldownMs?: number;
  skipRelationalConstraints?: boolean;
}

export interface SqlFileTable {
  database: string | null;
  name: string;
}

export async function inspectSqlFileTables(filePath: string, encoding?: SqlFileEncoding): Promise<SqlFileTable[]> {
  return invoke("inspect_sql_file_tables", { filePath, encoding });
}

export interface SqlFilePreview {
  fileName: string;
  filePath: string;
  sizeBytes: number;
  preview: string;
  canExecuteWithoutSelectedDatabase: boolean;
  establishesDatabaseContext?: boolean;
  packageFilePaths?: string[];
  packagePartCount?: number;
  cleanupToken?: string;
}

export async function refreshSqlFilePreview(filePath: string, encoding: SqlFileEncoding): Promise<Pick<SqlFilePreview, "preview" | "canExecuteWithoutSelectedDatabase" | "establishesDatabaseContext">> {
  const result = await previewSqlFile(filePath, encoding);
  return { preview: result.preview, canExecuteWithoutSelectedDatabase: result.canExecuteWithoutSelectedDatabase, establishesDatabaseContext: result.establishesDatabaseContext };
}

export async function releaseSqlFilePreview(_cleanupToken: string): Promise<void> {}

export interface SqlFileProgress {
  executionId: string;
  status: SqlFileStatus;
  statementIndex: number;
  successCount: number;
  failureCount: number;
  affectedRows: number;
  elapsedMs: number;
  statementSummary: string;
  error?: string | null;
  bytesRead?: number;
  totalBytes?: number;
  phase?: "preparing" | "reading" | "executing";
  fileIndex?: number;
  fileName?: string;
}

export async function previewSqlFile(filePath: string, encoding?: SqlFileEncoding): Promise<SqlFilePreview> {
  return invoke("preview_sql_file", { filePath, encoding });
}

export type SqlFileFailureLogStatus = "available" | "degraded" | "unavailable";

/** Health of one execution's failure log (dbx#11619). */
export interface SqlFileFailureLogInfo {
  status: SqlFileFailureLogStatus;
  reason?: string;
  /** Desktop only: the local log file, used by "open log folder". */
  path?: string;
}

/** Stable identity of one failure row, matching what the backend logged. */
export interface SqlFileFailureLogKey {
  fileIndex: number;
  statementIndex: number;
}

export interface SqlFileFailureLogTextPayload {
  text?: string;
  /** The derived text exceeded `limitBytes`; the caller should export to a file. */
  tooLarge: boolean;
  limitBytes: number;
}

export interface SqlFileFailureLogExportPayload {
  records: number;
  bytes: number;
  format: string;
}

export async function sqlFileFailureLogInfo(executionId: string): Promise<SqlFileFailureLogInfo | null> {
  return invoke("sql_file_failure_log_info", { executionId });
}

export async function exportSqlFileFailureLog(executionId: string, format: string, targetPath: string, keys?: SqlFileFailureLogKey[]): Promise<SqlFileFailureLogExportPayload> {
  return invoke("export_sql_file_failure_log", { executionId, format, targetPath, keys });
}

export async function readSqlFileFailureLogText(executionId: string, format?: string, keys?: SqlFileFailureLogKey[]): Promise<SqlFileFailureLogTextPayload> {
  return invoke("read_sql_file_failure_log_text", { executionId, format, keys });
}

export async function executeSqlFile(request: SqlFileRequest): Promise<void> {
  return invoke("execute_sql_file", { request });
}

export async function executeSqlFiles(request: SqlFileRequest, filePaths: string[]): Promise<void> {
  return invoke("execute_sql_files", { request, filePaths });
}

export async function cancelSqlFileExecution(executionId: string): Promise<boolean> {
  return invoke("cancel_sql_file_execution", { executionId });
}

export async function listenSqlFileProgress(handler: (progress: SqlFileProgress) => void): Promise<UnlistenFn> {
  return listen<SqlFileProgress>("sql-file-progress", (event) => handler(event.payload));
}

// --- Data Transfer ---
export type TransferMode = "append" | "overwrite" | "upsert" | "skipDuplicates";
export type TransferTableNameCase = "preserve" | "lower" | "upper";
export type TransferColumnNameCase = "preserve" | "lower" | "upper";
export type TransferOwnershipPolicy = "preserve" | "skip" | "reassignMissing";
export type TransferContent = "structureAndData" | "structureOnly" | "dataOnly";
export type TransferObjectKind = "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | "PROCEDURE" | "FUNCTION" | "TRIGGER" | "SEQUENCE" | "EVENT" | "PACKAGE" | "PACKAGE_BODY" | "SYNONYM";

export interface TransferObjectSelection {
  objectType: TransferObjectKind;
  names: string[];
}

export interface TransferRequest {
  transferId: string;
  sourceConnectionId: string;
  sourceDatabase: string;
  sourceSchema: string;
  sourceCatalog?: string;
  targetConnectionId: string;
  targetDatabase: string;
  targetSchema: string;
  targetCatalog?: string;
  tables: string[];
  createTable: boolean;
  content: TransferContent;
  objects: TransferObjectSelection[];
  mode: TransferMode;
  targetTableNameCase: TransferTableNameCase;
  targetColumnNameCase?: TransferColumnNameCase;
  quoteTargetColumnNames: boolean;
  /** When true, omit NOT NULL constraints on non-primary-key columns when creating target tables. */
  stripNotNull?: boolean;
  transactionPerTable?: boolean;
  ownershipPolicy?: TransferOwnershipPolicy;
  batchSize: number;
  /** Per-operation timeout for this transfer. Undefined inherits each connection; 0 disables the limit. */
  operationTimeoutSecs?: number;
  skipTargetForeignKeyChecks?: boolean;
  /**
   * Optional per-source-table transfer filter.
   * Key = source table name; value = a bare `WHERE` predicate
   * (`id <= 90000`) or a complete `SELECT`
   * (`select * from t_order where id <= 90000`). Missing/empty = full table.
   */
  tableFilters?: Record<string, string>;
  /**
   * Optional explicit target table name per source table (key = source table name).
   * Wins over `targetTableNameCase`; tables without an entry keep the case option's name.
   */
  targetTableNames?: Record<string, string>;
  dropTargetBeforeCreate: boolean;
  dropTargetConfirmed: boolean;
  oraclePackages?: OraclePackageTransferRequest;
}

export interface OraclePackageTransferRequest {
  input?: OracleRoutinePlanInput;
  operationIds?: string[];
  pendingTables?: OraclePackagePendingTables;
}

export interface OraclePackagePendingTables {
  source: OracleRoutinePlanInput["source"]["endpoint"];
  target: OracleRoutinePlanInput["target"]["endpoint"];
  tables: unknown[];
  dependencyManifest: unknown;
  tableEvidence: unknown[];
}

export interface OraclePackageTransferPreview {
  input: OracleRoutinePlanInput;
  plan: OracleRoutinePlan;
  skipped: OracleRoutineIdentity[];
  pendingTables?: OraclePackagePendingTables;
}

export interface TransferStructurePreviewTable {
  sourceTable: string;
  targetTable: string;
  /** The target table already exists, so this transfer plans no structure DDL for it. */
  preexisting: boolean;
  sql: string;
}

export type TransferStructureOperationKind = "createSchema" | "createTable" | "skipExistingTable" | "rebuildTable" | "createIndex" | "addForeignKey" | "createSequence" | "bindSequence" | "addComment";

export interface TransferStructureOperation {
  kind: TransferStructureOperationKind;
  objectName?: string;
  sourceTable?: string;
  targetTable?: string;
}

export interface TransferStructurePreview {
  sql: string;
  tables: TransferStructurePreviewTable[];
  operations: TransferStructureOperation[];
  /** Whether selected non-table schema objects are expanded in the SQL preview. */
  schemaObjectsExpanded: boolean;
}

export interface TransferOwnershipPreview {
  missingOwners: string[];
  targetOwner: string;
  rebuild?: {
    sql: string;
    tables: Array<{ sourceTable: string; targetTable: string; backupTable?: string }>;
    /** The rename phase on its own, so the structure plan can sit between rename and cleanup. */
    backupSql?: string;
    /** The drop-backups phase on its own. */
    cleanupSql?: string;
  };
  /** Structure-plan preview: present for structure-only transfers. */
  structure?: TransferStructurePreview;
  oraclePackages?: OraclePackageTransferPreview;
}

export interface TransferProgress {
  oraclePackageApproval?: OraclePackageTransferPreview;
  oraclePackagePreflight?: OraclePackageTransferPreview;
  oracleRoutineOperation?: OracleRoutineOperation;
  transferId: string;
  table: string;
  tableIndex: number;
  totalTables: number;
  rowsTransferred: number;
  totalRows: number | null;
  status: "running" | "tableDone" | "done" | "error" | "cancelled";
  error: string | null;
  terminal: boolean;
  transferFailuresOmitted?: number;
}

export async function startTransfer(request: TransferRequest, onProgress: (progress: TransferProgress) => void, onStarted?: () => void): Promise<void> {
  const { operationTimeoutSecs, skipTargetForeignKeyChecks, ...backendRequest } = request;
  return new Promise((resolve, reject) => {
    let unlisten: UnlistenFn | null = null;
    void (async () => {
      try {
        unlisten = await listen<TransferProgress>("transfer-progress", (event) => {
          if (event.payload.transferId !== request.transferId) return;
          onProgress(event.payload);
          if (isTerminalTransferProgress(event.payload)) {
            unlisten?.();
            resolve();
          }
        });

        await invoke("start_transfer", { request: backendRequest, operationTimeoutSecs, ...(skipTargetForeignKeyChecks ? { skipTargetForeignKeyChecks } : {}) });
        onStarted?.();
      } catch (e) {
        unlisten?.();
        reject(e instanceof BackendErrorException ? e : new BackendErrorException(e));
      }
    })();
  });
}

export async function cancelTransfer(transferId: string): Promise<void> {
  return invoke("cancel_transfer", { transferId });
}

export interface TransferPreviewProgress {
  foreignKeys: boolean;
  completed: number;
  total: number;
}

export async function previewTransferOwnership(request: TransferRequest, onProgress?: (progress: TransferPreviewProgress) => void, signal?: AbortSignal): Promise<TransferOwnershipPreview> {
  const channel = new Channel<TransferPreviewProgress>();
  const cancel = () => {
    const window = getCurrentWebviewWindow();
    void window.emitTo({ kind: "WebviewWindow", label: window.label }, "transfer-preview-cancel", request.transferId).catch(() => {});
  };
  channel.onmessage = (progress) => {
    if (signal?.aborted) cancel();
    else onProgress?.(progress);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await invoke("preview_transfer_ownership", { request, onProgress: channel });
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export interface SortTablesByFkOptions {
  connectionId: string;
  database: string;
  schema: string;
  tables: string[];
  parentsFirst: boolean;
}

export async function sortTablesByFkDependency(options: SortTablesByFkOptions): Promise<string[]> {
  return invoke("sort_tables_by_fk_dependency", {
    connectionId: options.connectionId,
    database: options.database,
    schema: options.schema,
    tables: options.tables,
    parentsFirst: options.parentsFirst,
  });
}

// --- Table File Import ---
export type TableImportMode = "append" | "truncate";
export type TableImportConflictPolicy = "error" | "skip" | "updateExisting";
export type TableImportStatus = "running" | "done" | "error" | "cancelled";
export type TableImportPhase = "preparing" | "detectingEncoding" | "reading" | "writing" | "finalizing" | "done";
export type TableImportSourceFormat = "csv" | "tsv" | "delimited" | "json" | "excel" | "sql" | "parquet";
export type TableImportJsonShape = "auto" | "objects" | "arrays";
export type TableImportTextEncoding = "auto" | "utf8" | "gbk" | "windows1252" | "utf16Le" | "utf16Be";

export interface TableImportColumnMapping {
  sourceColumn: string;
  targetColumn: string;
  targetDataType?: string | null;
  generator?: string | null;
}

export interface TableImportParseOptions {
  delimiter?: string | null;
  decimalSeparator?: string | null;
  encoding?: TableImportTextEncoding | null;
  hasHeader?: boolean | null;
  titleRow?: number | null;
  dataStartRow?: number | null;
  lastDataRow?: number | null;
  trimValues?: boolean | null;
  decodeFormulaGuard?: boolean | null;
  emptyStringAsNull?: boolean | null;
  /** 分隔文本里代表 NULL 的字面量。缺省表示用后端默认值 `\N`；空串表示关闭字面量，退回「空字段即 NULL」。 */
  nullLiteral?: string | null;
  sheetName?: string | null;
  sheetIndex?: number | null;
  jsonShape?: TableImportJsonShape | null;
  sqlDialect?: DatabaseType | null;
}

export interface TableImportPreviewRequest {
  filePath: string;
  connectionId?: string | null;
  database?: string | null;
  sourceRef?: string | null;
  sourceFormat?: TableImportSourceFormat | null;
  parseOptions?: TableImportParseOptions | null;
  previewLimit?: number | null;
}

export interface TableImportCreateTablePreviewRequest {
  connectionId: string;
  database?: string | null;
  schema: string;
  table: string;
  sourceColumns: string[];
  mappings: TableImportColumnMapping[];
}

export interface TableImportPreview {
  fileName: string;
  filePath: string;
  sourceRef?: string | null;
  fileType: string;
  sizeBytes: number;
  columns: string[];
  rows: unknown[][];
  additionalInferenceRows?: unknown[][];
  totalRows: number;
  totalRowsExact?: boolean;
  sourceFingerprint: string;
  effectiveEncoding?: TableImportTextEncoding | null;
  sheets?: string[];
}

export interface TableImportSqlPreviewRequest {
  connectionId: string;
  database: string;
  filePath: string;
  sourceFormat: TableImportSourceFormat;
  parseOptions: TableImportParseOptions;
  schema: string;
  table: string;
  mappings: TableImportColumnMapping[];
  targetColumnTypes: [string, string][];
  primaryKeyColumns: string[];
  mode: TableImportMode;
  conflictPolicy: TableImportConflictPolicy;
  batchSize: number;
  dateTimeFormat?: string;
}

export interface TableImportPreparedSource {
  fingerprint: string;
  columns: string[];
  rows: unknown[][];
  totalRows: number;
  totalRowsExact?: boolean;
  effectiveEncoding?: TableImportTextEncoding | null;
}

export interface TableImportRequest {
  importId: string;
  connectionId: string;
  database: string;
  schema: string;
  table: string;
  filePath: string;
  sourceRef?: string | null;
  sourceFormat?: TableImportSourceFormat | null;
  parseOptions?: TableImportParseOptions | null;
  mappings: TableImportColumnMapping[];
  mode: TableImportMode;
  createTable?: boolean;
  batchSize: number;
  dateTimeFormat?: string;
  preparedSource?: TableImportPreparedSource | null;
  retainSource?: boolean;
  conflictPolicy?: TableImportConflictPolicy;
  skipDuplicateRows?: boolean;
  continueOnError?: boolean;
}

export interface TableImportFailure {
  /** Target table, so a batch import can label each failed row. */
  table: string;
  /** 1-based data row number in the source (the header row is not counted). */
  row: number;
  error: string;
}

export interface TableImportSummary {
  importId: string;
  rowsImported: number;
  totalRows: number;
  elapsedMs: number;
  // Absent from older web backends, so the dialog treats them as "no failures".
  rowsFailed?: number;
  failures?: TableImportFailure[];
  failuresTruncated?: boolean;
}

export interface TableImportProgress {
  importId: string;
  status: TableImportStatus;
  phase?: TableImportPhase;
  rowsImported: number;
  totalRows: number;
  totalRowsExact?: boolean;
  bytesRead?: number;
  totalBytes?: number;
  elapsedMs: number;
  error?: string | null;
  rowsFailed?: number;
  failures?: TableImportFailure[];
  failuresTruncated?: boolean;
}

export async function previewTableImportFile(filePathOrRequest: string | File | TableImportPreviewRequest, options: Partial<TableImportPreviewRequest> = {}): Promise<TableImportPreview> {
  if (typeof filePathOrRequest !== "string" && !("filePath" in filePathOrRequest)) {
    throw new Error("previewTableImportFile in desktop mode requires a file path, not a File object");
  }
  const request: TableImportPreviewRequest = typeof filePathOrRequest === "string" ? { ...options, filePath: filePathOrRequest } : filePathOrRequest;
  return invoke("preview_table_import_file", { request });
}

export interface TableImportSqlPreview {
  sql: string;
  sampleRows: number;
}

export function previewTableImportWriteSql(request: TableImportSqlPreviewRequest): Promise<TableImportSqlPreview> {
  return invoke("preview_table_import_write_sql", { request });
}

export async function previewTableImportCreateSql(request: TableImportCreateTablePreviewRequest): Promise<string> {
  return invoke("preview_table_import_create_sql", { request });
}

export async function importTableFile(request: TableImportRequest, onProgress: (progress: TableImportProgress) => void): Promise<TableImportSummary> {
  const unlisten: UnlistenFn = await listen<TableImportProgress>("table-import-progress", (event) => {
    if (event.payload.importId === request.importId) {
      onProgress(event.payload);
      if (event.payload.status === "done" || event.payload.status === "error" || event.payload.status === "cancelled") {
        unlisten();
      }
    }
  });
  try {
    const summary = await invoke<TableImportSummary>("import_table_file", {
      request,
    });
    unlisten();
    return summary;
  } catch (e) {
    unlisten();
    throw e instanceof BackendErrorException ? e : new BackendErrorException(e);
  }
}

export async function cancelTableImport(importId: string): Promise<boolean> {
  return invoke("cancel_table_import", { importId });
}

export async function releaseTableImportSource(_sourceRef: string): Promise<boolean> {
  return false;
}

export function inspectMongodbDatabaseDump(connectionId: string, database: string): Promise<MongoDumpCatalog> {
  return invoke("inspect_mongodb_database_dump", { connectionId, database });
}
export function prepareMongodbRestoreSource(source: MongoDumpSourceInput, format: MongoDumpFormat, gzip: boolean, _options?: MongoSourceReadOptions): Promise<MongoRestoreSourcePreview> {
  if (typeof source !== "string") throw new Error("Desktop restores require a file or directory path");
  return invoke("prepare_mongodb_restore_source", { request: { path: source, format, gzip } });
}
export function releaseMongodbRestoreSource(sourceRef: string): Promise<boolean> {
  return invoke("release_mongodb_restore_source", { sourceRef });
}
async function runMongodbDatabaseTask(command: string, request: MongoDatabaseDumpRequest | MongoDatabaseRestoreRequest, onProgress: (progress: MongoDatabaseDumpProgress) => void): Promise<MongoDatabaseDumpProgress> {
  const unlisten = await listen<MongoDatabaseDumpProgress>("mongo-database-dump-progress", (event) => {
    if (event.payload.taskId === request.taskId) onProgress(event.payload);
  });
  try {
    return await invoke(command, { request });
  } finally {
    unlisten();
  }
}
export function dumpMongodbDatabase(request: MongoDatabaseDumpRequest, onProgress: (progress: MongoDatabaseDumpProgress) => void) {
  return runMongodbDatabaseTask("dump_mongodb_database", request, onProgress);
}
export function restoreMongodbDatabase(request: MongoDatabaseRestoreRequest, onProgress: (progress: MongoDatabaseDumpProgress) => void, _upload?: MongoRestoreUpload) {
  return runMongodbDatabaseTask("restore_mongodb_database", request, onProgress);
}
export function cancelMongodbDatabaseDump(taskId: string): Promise<boolean> {
  return invoke("cancel_mongodb_database_dump", { taskId });
}

export type MongoImportFormat = "csv" | "json" | "ndjson" | "bson";
export type MongoImportTypeMode = "string" | "auto" | "extendedJson";
export type MongoImportInferredType = "boolean" | "integer" | "decimal" | "date" | "objectId" | "object" | "array" | "mixed" | "string";
export type MongoImportStatus = "running" | "done" | "error" | "cancelled";
export type MongoImportPhase = "preparing" | "parsing" | "writing" | "done";
export type MongoExportFormat = "csv" | "ndjson" | "bson" | "js";
export type MongoExportStatus = "running" | "done" | "error" | "cancelled";

export interface MongoImportIssue {
  code: string;
  message: string;
  row?: number | null;
  column?: string | null;
  value?: string | null;
  batch?: number | null;
  retryable?: boolean;
}

export interface MongoImportParseOptions {
  encoding?: TableImportTextEncoding | null;
  delimiter?: string | null;
  hasHeader?: boolean | null;
  trim?: boolean | null;
  emptyAsNull?: boolean | null;
  typeMode?: MongoImportTypeMode | null;
  recognizeObjectIdHex?: boolean | null;
  skipErrorRows?: boolean | null;
  columnTypes?: Partial<Record<string, MongoImportInferredType>> | null;
}

export interface MongoImportPreviewRequest {
  filePath: string;
  sourceRef?: string | null;
  format: MongoImportFormat;
  parseOptions?: MongoImportParseOptions;
  previewLimit?: number | null;
}

export interface MongoImportColumn {
  name: string;
  inferredType: MongoImportInferredType;
  sampleValues?: unknown[];
}

export interface MongoImportPreview {
  sourceRef?: string | null;
  format: MongoImportFormat;
  detectedEncoding?: TableImportTextEncoding | null;
  fileName: string;
  filePath: string;
  sizeBytes: number;
  columns: MongoImportColumn[];
  rows: Record<string, unknown>[];
  rowNumbers?: number[];
  warnings: MongoImportIssue[];
  errors: MongoImportIssue[];
  estimatedRows?: number | null;
  estimatedRowsExact: boolean;
}

export interface MongoImportRequest {
  importId: string;
  connectionId: string;
  database: string;
  collection: string;
  filePath: string;
  sourceRef?: string | null;
  format: MongoImportFormat;
  parseOptions?: MongoImportParseOptions;
  batchSize: number;
  executionId?: string | null;
}

export interface MongoImportProgress {
  importId: string;
  phase: MongoImportPhase;
  status: MongoImportStatus;
  rowsRead: number;
  rowsInserted: number;
  rowsFailed: number;
  batchesCommitted: number;
  totalRows?: number | null;
  errorRows?: MongoImportIssue[];
  errorMessage?: string | null;
  elapsedMs: number;
}

export interface MongoImportSummary {
  importId: string;
  rowsInserted: number;
  rowsFailed: number;
  batchesCommitted: number;
  elapsedMs: number;
}

export interface MongoExportRequest {
  exportId: string;
  connectionId: string;
  database: string;
  collection: string;
  filter?: string | null;
  sort?: string | null;
  projection?: string | null;
  collation?: string | null;
  format: MongoExportFormat;
  includeHeader?: boolean;
  gzip?: boolean;
  filePath: string;
  executionId?: string | null;
}

export interface MongoExportProgress {
  exportId: string;
  status: MongoExportStatus;
  documentsRead: number;
  bytesWritten: number;
  totalDocuments?: number | null;
  errorMessage?: string | null;
  elapsedMs: number;
}

export interface MongoExportSummary {
  exportId: string;
  documentsExported: number;
  filePath: string;
  elapsedMs: number;
}

export async function previewMongodbImportFile(filePathOrRequest: string | File | MongoImportPreviewRequest, options: Partial<MongoImportPreviewRequest> = {}): Promise<MongoImportPreview> {
  if (typeof filePathOrRequest !== "string" && !("filePath" in filePathOrRequest)) {
    throw new Error("previewMongodbImportFile in desktop mode requires a file path, not a File object");
  }
  const request: MongoImportPreviewRequest = typeof filePathOrRequest === "string" ? { format: options.format ?? "csv", ...options, filePath: filePathOrRequest } : filePathOrRequest;
  return invoke("preview_mongodb_import_file", { request });
}

export async function importMongodbFile(request: MongoImportRequest, onProgress: (progress: MongoImportProgress) => void): Promise<MongoImportSummary> {
  const unlisten: UnlistenFn = await listen<MongoImportProgress>("mongo-import-progress", (event) => {
    if (event.payload.importId === request.importId) {
      onProgress(event.payload);
      if (event.payload.status === "done" || event.payload.status === "error" || event.payload.status === "cancelled") {
        unlisten();
      }
    }
  });
  try {
    const summary = await invoke<MongoImportSummary>("import_mongodb_file", { request });
    unlisten();
    return summary;
  } catch (e) {
    unlisten();
    throw e instanceof BackendErrorException ? e : new BackendErrorException(e);
  }
}

export async function cancelMongodbImport(importId: string): Promise<boolean> {
  return invoke("cancel_mongodb_import", { importId });
}

export async function releaseMongodbImportSource(_sourceRef: string): Promise<boolean> {
  return false;
}

export async function exportMongodbQuery(request: MongoExportRequest, onProgress: (progress: MongoExportProgress) => void, reportOutcome = false): Promise<MongoExportSummary> {
  let unlisten: UnlistenFn;
  try {
    unlisten = await listen<MongoExportProgress>("mongo-export-progress", (event) => {
      if (event.payload.exportId === request.exportId) {
        onProgress(event.payload);
        if (event.payload.status === "done" || event.payload.status === "error" || event.payload.status === "cancelled") {
          unlisten();
        }
      }
    });
  } catch (error) {
    if (reportOutcome) throw new SnapshotCompletionError("failed", String(error));
    throw error;
  }
  try {
    if (reportOutcome) {
      return unwrapSnapshotCompletion<MongoExportSummary>(await invoke("export_mongodb_query", { request, reportOutcome: true }));
    }
    const summary = await invoke<MongoExportSummary>("export_mongodb_query", { request });
    return summary;
  } catch (e) {
    if (reportOutcome) throw e;
    throw e instanceof BackendErrorException ? e : new BackendErrorException(e);
  } finally {
    unlisten();
  }
}

export async function cancelMongodbExport(exportId: string): Promise<boolean> {
  return invoke("cancel_mongodb_export", { exportId });
}

// --- Database Export ---
/** An object picked in the object browser for "export selected". */
export interface DatabaseExportSelectedObject {
  objectType: string;
  name: string;
  signature?: string;
}

export interface DatabaseExportRequest {
  exportId: string;
  connectionId: string;
  database: string;
  schema: string;
  filePath: string;
  selectedTables?: string[];
  /** Typed object browser selection; takes precedence over `selectedTables`, and an empty list is rejected. */
  selectedObjects?: DatabaseExportSelectedObject[];
  excludedTables?: string[];
  includeStructure: boolean;
  includeData: boolean;
  includeObjects: boolean;
  includeCreateDatabase?: boolean;
  dropTableIfExists?: boolean;
  omitAutoIncrement?: boolean;
  omitDatabaseQualifier?: boolean;
  preserveOriginalLanguage?: boolean;
  failOnError?: boolean;
  preventOverwrite?: boolean;
  outputCompression?: "none" | "gzip" | "nb3" | "zipByTable";
  insertDialect?: SqlInsertDialect;
  insertMode?: "batch" | "single";
  snapshotSessionId?: string;
  batchSize: number;
  splitMaxMb?: number;
  /**
   * Cap each exported table at this many data rows (#14750). `undefined` keeps
   * the unlimited behavior; the backend rejects zero.
   */
  rowLimitPerTable?: number;
  /**
   * Sort column the per-table cap takes the first/last N rows by (review on
   * #14799). `undefined`/empty keeps the export's existing read order; the
   * backend falls back per table with a dump comment when the column is absent.
   */
  rowLimitSortColumn?: string;
  /** `true` takes the newest rows by `rowLimitSortColumn`; only sent with a column. */
  rowLimitSortDescending?: boolean;
}

export interface DatabaseBackupSnapshot {
  sessionId: string;
  schemas: string[];
}

export interface ExportProgress {
  exportId: string;
  currentObject: string;
  objectIndex: number;
  totalObjects: number;
  rowsExported: number;
  totalRows: number | null;
  status: "Running" | "Done" | "Error" | "Cancelled" | "Unknown";
  error: string | null;
  /** True while listing schema / prefetching metadata before objects are written. */
  preparing?: boolean;
  /** Per-object failures written into the file as `-- ERROR` comments (lenient mode). */
  errorCount?: number;
  /** First lenient failure, for completion warnings without opening the file. */
  errorSummary?: string | null;
}

// --- Table Export ---
export type TableExportStatus = "PreparingSnapshot" | "Running" | "Writing" | "Done" | "Error" | "Cancelled" | "Unknown";

export interface TableExportRequest {
  exportId: string;
  connectionId: string;
  database: string;
  schema?: string;
  identifierQuote?: string;
  tableName: string;
  filePath: string;
  format: "csv" | "xlsx" | "json" | "markdown" | "sql" | "txt";
  insertMode?: SqlInsertMode;
  insertDialect?: SqlInsertDialect;
  csvWithoutBom?: boolean;
  csvQuoteMode?: CsvExportMode;
  /** CSV 里 NULL 写成什么。缺省表示用后端默认值 `\N`；空串表示关闭字面量。 */
  nullLiteral?: string;
  columns?: string[];
  selectedColumns?: SqlExportColumnSelection[];
  columnTypes?: Array<string | null | undefined>;
  /** 与 `columns` 对齐的列 EXTRA 元数据（identity 等），用于 SQL INSERT 导出的 `SET IDENTITY_INSERT`。 */
  columnExtras?: Array<string | null | undefined>;
  columnComments?: Array<string | null> | null;
  /** xlsx 专用：注释作为第二行表头（第 1 行列名、第 2 行注释、数据从第 3 行开始）。 */
  headerCommentRows?: boolean;
  bigintAsText?: boolean;
  xlsxFontFamily?: string;
  primaryKeys?: string[];
  /** SQL INSERT 导出使用的数据提取器主键模式。 */
  primaryKeyMode?: "include" | "exclude-generated" | "exclude-all";
  whereInput?: string;
  orderBy?: string;
  skipCount?: boolean;
  batchSize?: number;
  rowLimit?: number | null;
  dateTimeFormat?: string;
  numericColumnRightAlign?: boolean;
  autoFilter?: boolean;
  splitMaxMb?: number;
  /**
   * SQL 导出时省略 INSERT 目标的库/模式限定（前端按「生成 SQL 时包含数据库名」设置 +
   * `dropsSchemaQualifier` 引擎规则解析；仅影响 INSERT 目标，读取 SQL 不变）。
   */
  omitDatabaseQualifier?: boolean;
}

export interface TableCsvExportOptions {
  filePath: string;
  connectionId: string;
  database: string;
  schema?: string;
  tableName: string;
  columns?: string[];
  pageSize?: number;
  timeoutSecs?: number;
  csvWithoutBom?: boolean;
  csvQuoteMode?: CsvExportMode;
  /** CSV 里 NULL 写成什么。缺省表示用后端默认值 `\N`；空串表示关闭字面量。 */
  nullLiteral?: string;
}

export interface TableExportProgress {
  exportId: string;
  tableName: string;
  rowsExported: number;
  totalRows: number | null;
  status: TableExportStatus;
  errorMessage?: string;
  webQueryResultDownloadGeneration?: string;
}

export interface QueryResultExportRequest {
  exportId: string;
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
  sql: string;
  queryBaseSql: string;
  setupSql?: string[];
  databaseType: DatabaseType;
  useAgentCursor: boolean;
  filePath: string;
  format: "csv" | "xlsx" | "json" | "txt" | "sql";
  insertMode?: SqlInsertMode;
  csvWithoutBom?: boolean;
  csvQuoteMode?: CsvExportMode;
  /** CSV 里 NULL 写成什么。缺省表示用后端默认值 `\N`；空串表示关闭字面量。 */
  nullLiteral?: string;
  includeSqlSheet?: boolean;
  pageSize: number;
  rowLimit?: number | null;
  totalRows?: number | null;
  timeoutSecs?: number;
  keysetOptimizationEnabled: boolean;
  clientSessionId?: string;
  /** MySQL source session, borrowed while streaming without transferring ownership. */
  sourceClientSessionId?: string;
  sourceClientSessionToken?: string;
  /** Open manual transaction to read through, so the export sees its uncommitted changes. */
  txnSessionId?: string;
  executionId?: string;
  dateTimeFormat?: string;
  exportTableName?: string;
  /** Explicit INSERT target schema; separate from `schema`, which scopes query execution. */
  exportSchema?: string;
  exportColumnTypes?: Array<string | null | undefined>;
  selectedColumns?: SqlExportColumnSelection[];
  /**
   * 结果列对应的原表 EXTRA 元数据（identity 等）。后端据此为 SQL INSERT 导出
   * 补上 `SET IDENTITY_INSERT` 包裹，缺省表示未知。
   */
  exportColumnExtras?: Array<string | null | undefined>;
  numericColumnRightAlign?: boolean;
  columnComments?: Array<string | null> | null;
  /** xlsx 专用：注释作为第二行表头（第 1 行列名、第 2 行注释、数据从第 3 行开始）。 */
  headerCommentRows?: boolean;
  bigintAsText?: boolean;
  xlsxFontFamily?: string;
  autoFilter?: boolean;
  identifierQuote?: string;
  /** SQL INSERT 导出使用的数据提取器主键模式。 */
  primaryKeyMode?: "include" | "exclude-generated" | "exclude-all";
  /** 结果集对应的原表主键列名，由前端从表元数据带入。 */
  primaryKeys?: string[];
}

const activeTableExports = new Map<string, { started: Promise<boolean>; cancelRequested: boolean }>();

export async function startTableExport(request: TableExportRequest, onProgress: (progress: TableExportProgress) => void, reportCompletion = false): Promise<TableExportProgress> {
  if (activeTableExports.has(request.exportId)) throw new BackendErrorException("A table export with this ID is already running");
  let finishStarting: (accepted: boolean) => void = () => {};
  const operation = { started: new Promise<boolean>((resolve) => (finishStarting = resolve)), cancelRequested: false };
  activeTableExports.set(request.exportId, operation);
  let unlisten: UnlistenFn | undefined;
  let invoked = false;
  let settled = false;
  let resolveTerminal: (progress: TableExportProgress) => void = () => {};
  let rejectTerminal: (error: unknown) => void = () => {};

  const terminalProgress = new Promise<TableExportProgress>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });

  const finish = (callback: () => void) => {
    if (settled) return;
    settled = true;
    unlisten?.();
    callback();
  };

  let accepted = false;
  try {
    try {
      unlisten = await listen<TableExportProgress>(
        "table-export-progress",
        (event) => {
          if (event.payload.exportId !== request.exportId) return;
          onProgress(event.payload);
          if (event.payload.status === "Unknown") {
            finish(() => rejectTerminal(new SnapshotCompletionError("unknown", event.payload.errorMessage || "Export cleanup completion was not confirmed")));
          } else if (event.payload.status === "Done" || event.payload.status === "Error" || event.payload.status === "Cancelled") {
            if (event.payload.status === "Error") {
              finish(() => rejectTerminal(new BackendErrorException(event.payload.errorMessage || "Export failed")));
            } else {
              finish(() => resolveTerminal(event.payload));
            }
          }
        },
        { target: { kind: "WebviewWindow", label: getCurrentWebviewWindow().label } },
      );
      if (operation.cancelRequested) {
        const cancelled: TableExportProgress = { exportId: request.exportId, tableName: request.tableName, rowsExported: 0, totalRows: null, status: "Cancelled" };
        finish(() => {
          onProgress(cancelled);
          resolveTerminal(cancelled);
        });
      } else {
        invoked = true;
        await invoke("start_table_export", { request });
        accepted = true;
      }
    } finally {
      finishStarting(accepted);
    }
    return await terminalProgress;
  } catch (error) {
    if (!settled) {
      settled = true;
      unlisten?.();
    }
    if (reportCompletion && !invoked) {
      throw new SnapshotCompletionError("failed", error instanceof Error ? error.message : String(error));
    }
    throw error instanceof BackendErrorException ? error : new BackendErrorException(error);
  } finally {
    activeTableExports.delete(request.exportId);
  }
}

export async function cancelTableExport(exportId: string): Promise<void> {
  // The native side only accepts cancellation for an active task. Let this
  // window finish registering its invocation before forwarding an early click.
  const operation = activeTableExports.get(exportId);
  if (!operation) return;
  operation.cancelRequested = true;
  if (!(await operation.started)) return;
  return invoke("cancel_table_export", { exportId });
}

export async function startQueryResultExport(request: QueryResultExportRequest, onProgress: (progress: TableExportProgress) => void, reportCompletion = false): Promise<TableExportProgress> {
  let unlisten: UnlistenFn | undefined;
  let invoked = false;
  let settled = false;
  let resolveTerminal: (progress: TableExportProgress) => void = () => {};
  let rejectTerminal: (error: unknown) => void = () => {};

  const terminalProgress = new Promise<TableExportProgress>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });

  const finish = (callback: () => void) => {
    if (settled) return;
    settled = true;
    unlisten?.();
    callback();
  };

  try {
    unlisten = await listen<TableExportProgress>("query-result-export-progress", (event) => {
      if (event.payload.exportId !== request.exportId) return;
      onProgress(event.payload);
      if (event.payload.status === "Unknown") {
        finish(() => rejectTerminal(new SnapshotCompletionError("unknown", event.payload.errorMessage || "Export cleanup completion was not confirmed")));
      } else if (event.payload.status === "Done" || event.payload.status === "Error" || event.payload.status === "Cancelled") {
        if (event.payload.status === "Error") {
          finish(() => rejectTerminal(new BackendErrorException(event.payload.errorMessage || "Export failed")));
        } else {
          finish(() => resolveTerminal(event.payload));
        }
      }
    });
    invoked = true;
    await invoke("start_query_result_export", { request });
    return await terminalProgress;
  } catch (error) {
    if (!settled) {
      settled = true;
      unlisten?.();
    }
    if (reportCompletion && !invoked) {
      throw new SnapshotCompletionError("failed", error instanceof Error ? error.message : String(error));
    }
    throw error instanceof BackendErrorException ? error : new BackendErrorException(error);
  }
}

export async function cancelQueryResultExport(exportId: string, executionId?: string): Promise<void> {
  return invoke("cancel_query_result_export", {
    exportId,
    executionId: executionId || null,
  });
}

export async function createQueryResultTempFile(extension = "xlsx"): Promise<string> {
  return invoke("create_query_result_temp_file", { extension });
}

export async function beginDatabaseBackupSnapshot(connectionId: string, database: string, exportId?: string): Promise<DatabaseBackupSnapshot> {
  return invoke("begin_database_backup_snapshot", { connectionId, database, exportId: exportId || null });
}

export async function exportDatabaseSql(request: DatabaseExportRequest, onProgress: (progress: ExportProgress) => void, reportCompletion = false): Promise<void> {
  let unlisten: UnlistenFn | undefined;
  let invoked = false;
  try {
    unlisten = await listen<ExportProgress>("database-export-progress", (event) => {
      if (event.payload.exportId === request.exportId) {
        onProgress(event.payload);
        if (event.payload.status === "Done" || event.payload.status === "Error" || event.payload.status === "Cancelled" || event.payload.status === "Unknown") {
          unlisten?.();
        }
      }
    });
    invoked = true;
    await invoke("export_database_sql", { request });
  } catch (error) {
    unlisten?.();
    if (reportCompletion && !invoked) throw new SnapshotCompletionError("failed", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export async function cancelDatabaseExport(exportId: string): Promise<void> {
  await invoke("cancel_database_export", { exportId });
}

export async function clearDatabaseExportCancellation(exportId: string): Promise<void> {
  await invoke("clear_database_export_cancellation", { exportId });
}

export async function databaseExportDestinationNeedsConfirmation(directory: string): Promise<boolean> {
  return invoke("database_export_destination_needs_confirmation", { directory });
}

export async function recordDatabaseExportDestination(directory: string): Promise<void> {
  await invoke("record_database_export_destination", { directory });
}

export async function startDamengDump(request: DamengDumpRequest, onProgress: (progress: DamengDumpProgress) => void): Promise<DamengDumpProgress> {
  let unlisten: UnlistenFn | undefined;
  let settled = false;
  let resolveTerminal: (progress: DamengDumpProgress) => void = () => {};
  let rejectTerminal: (error: unknown) => void = () => {};

  const terminalProgress = new Promise<DamengDumpProgress>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });

  const finish = (callback: () => void) => {
    if (settled) return;
    settled = true;
    unlisten?.();
    callback();
  };

  try {
    unlisten = await listen<DamengDumpProgress>("dameng-dump-progress", (event) => {
      if (event.payload.taskId !== request.taskId) return;
      onProgress(event.payload);
      if (event.payload.status === "error") {
        finish(() => rejectTerminal(new BackendErrorException(event.payload.error || "Dameng dump failed")));
      } else if (event.payload.status === "done" || event.payload.status === "cancelled") {
        finish(() => resolveTerminal(event.payload));
      }
    });
    await invoke("start_dameng_dump", { request });
    return await terminalProgress;
  } catch (error) {
    if (!settled) {
      settled = true;
      unlisten?.();
    }
    throw error instanceof BackendErrorException ? error : new BackendErrorException(error);
  }
}

export async function cancelDamengDump(taskId: string): Promise<void> {
  await invoke("cancel_dameng_dump", { taskId });
}

export async function resolveDamengDumpTool(binDir: string, kind: DamengDumpKind): Promise<string> {
  return invoke("resolve_dameng_dump_tool", { binDir, kind });
}

// Oracle Data Pump（agent 调 DBMS_DATAPUMP）——与达梦 dump 相同的
// "先订阅后调用"编排：进度事件按 taskId 过滤，返回的 Promise 在第一个
// 终态事件上落定。
export async function startOracleDatapump(request: OracleDatapumpRequest, onProgress: (progress: OracleDatapumpProgress) => void): Promise<OracleDatapumpProgress> {
  let unlisten: UnlistenFn | undefined;
  let settled = false;
  let resolveTerminal: (progress: OracleDatapumpProgress) => void = () => {};
  let rejectTerminal: (error: unknown) => void = () => {};

  const terminalProgress = new Promise<OracleDatapumpProgress>((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });

  const finish = (callback: () => void) => {
    if (settled) return;
    settled = true;
    unlisten?.();
    callback();
  };

  try {
    unlisten = await listen<OracleDatapumpProgress>("oracle-datapump-progress", (event) => {
      if (event.payload.taskId !== request.taskId) return;
      onProgress(event.payload);
      if (event.payload.status === "Error") {
        finish(() => rejectTerminal(new BackendErrorException(event.payload.error || "Oracle Data Pump task failed")));
      } else if (event.payload.status === "Done" || event.payload.status === "Cancelled") {
        finish(() => resolveTerminal(event.payload));
      }
    });
    await invoke("start_oracle_datapump", { request });
    return await terminalProgress;
  } catch (error) {
    if (!settled) {
      settled = true;
      unlisten?.();
    }
    throw error instanceof BackendErrorException ? error : new BackendErrorException(error);
  }
}

export async function cancelOracleDatapump(taskId: string): Promise<void> {
  await invoke("cancel_oracle_datapump", { taskId });
}

export async function listOracleDatapumpDirectories(connectionId: string, database: string | null): Promise<OracleDatapumpDirectory[]> {
  return invoke("list_oracle_datapump_directories", { connectionId, database });
}

export async function createOracleDatapumpDirectory(connectionId: string, database: string | null, name: string, path: string): Promise<void> {
  await invoke("create_oracle_datapump_directory", { connectionId, database, name, path });
}

export async function dropOracleDatapumpDirectory(connectionId: string, database: string | null, name: string): Promise<void> {
  await invoke("drop_oracle_datapump_directory", { connectionId, database, name });
}

export async function exportQueryResultCsv(filePath: string, columns: string[], rows: readonly (readonly XlsxCellValue[])[], csvQuoteMode: CsvExportMode = "all", nullLiteral?: string, csvWithoutBom = false): Promise<void> {
  return invoke("export_query_result_csv", {
    request: {
      filePath,
      columns,
      rows,
      csvQuoteMode,
      csvWithoutBom,
      ...(nullLiteral === undefined ? {} : { nullLiteral }),
    },
  });
}

export async function exportTableDataCsv(options: TableCsvExportOptions): Promise<number> {
  return invoke("export_table_data_csv", { request: options });
}

export async function exportQueryResultXlsx(
  filePath: string,
  sheetName: string | undefined,
  columns: string[],
  columnTypes: string[],
  columnComments: readonly (string | null)[] | undefined,
  rows: readonly (readonly XlsxCellValue[])[],
  numericColumnRightAlign?: boolean,
  autoFilter?: boolean,
  dateTimeFormat?: string,
  headerCommentRows?: boolean,
  bigintAsText?: boolean,
  fontFamily?: string,
): Promise<void> {
  return invoke("export_query_result_xlsx", {
    request: {
      filePath,
      sheetName,
      columns,
      columnTypes,
      columnComments,
      rows,
      numericColumnRightAlign,
      autoFilter,
      dateTimeFormat,
      headerCommentRows,
      ...(bigintAsText && { bigintAsText }),
      ...(fontFamily && { fontFamily }),
    },
  });
}

export async function exportQueryResultsXlsx(
  filePath: string,
  worksheets: readonly {
    sheetName?: string;
    columns: readonly string[];
    columnTypes?: readonly string[];
    columnComments?: readonly (string | null)[];
    rows: readonly (readonly XlsxCellValue[])[];
    numericColumnRightAlign?: boolean;
    autoFilter?: boolean;
    headerCommentRows?: boolean;
  }[],
  autoFilter?: boolean,
  dateTimeFormat?: string,
  bigintAsText?: boolean,
  fontFamily?: string,
): Promise<void> {
  return invoke("export_query_results_xlsx", {
    request: {
      filePath,
      worksheets,
      autoFilter,
      dateTimeFormat,
      ...(bigintAsText && { bigintAsText }),
      ...(fontFamily && { fontFamily }),
    },
  });
}

export async function exportQueryResultJson(filePath: string, columns: string[], rows: readonly (readonly XlsxCellValue[])[]): Promise<void> {
  return invoke("export_query_result_json", {
    request: {
      filePath,
      columns,
      rows,
    },
  });
}

export async function exportQueryResultMarkdown(filePath: string, columns: string[], rows: readonly (readonly XlsxCellValue[])[], transposedMarkdown?: TransposedMarkdownLabels, columnComments?: MarkdownColumnComments): Promise<void> {
  return invoke("export_query_result_markdown", {
    request: {
      filePath,
      columns,
      rows,
      transposedMarkdown,
    },
    ...(columnComments && { columnComments }),
  });
}

export async function exportQueryResultHtml(filePath: string, title: string | undefined, columns: string[], rows: readonly (readonly XlsxCellValue[])[]): Promise<void> {
  return invoke("export_query_result_html", {
    request: {
      filePath,
      title,
      columns,
      rows,
    },
  });
}

export * from "@/lib/backend/mq-tauri";
export * from "@/lib/backend/mqtt-tauri";
export * from "@/lib/backend/nacos-tauri";

export async function openQueryResultTempFile(path: string): Promise<void> {
  return invoke("open_query_result_temp_file", { path });
}

export const migrationPrepareCredentialReset = (): Promise<CredentialResetPreparation> => invoke("migration_prepare_credential_reset");
export const migrationResetCredentials = (confirmationToken: string, confirmed: boolean): Promise<CredentialResetReport> => invoke("migration_reset_credentials", { confirmationToken, confirmed });
