export interface NacosCapabilities {
  supportsConfigManagement: boolean;
  supportsConfigHistory?: boolean;
  historyUnavailableReason?: "historyDisabled" | "consoleUrlMissing" | "consoleCredentialsMissing" | "consoleAuthenticationFailed";
  supportsServiceManagement: boolean;
  supportsInstanceUpdate: boolean;
  supportsRawApi: boolean;
  /** Naming capabilities are intentionally granular: servers such as r-nacos
   * can expose discovery reads without supporting the official write APIs. */
  serviceManagement?: NacosServiceCapabilities;
  accessControl?: NacosAccessControlCapabilities;
}

export type NacosAccessControlMode = "unavailable" | "roleBindings" | "embeddedRoles";

export interface NacosAccessControlCapabilities {
  mode: NacosAccessControlMode;
  listUsers: NacosOperationCapability;
  createUser: NacosOperationCapability;
  updateUser: NacosOperationCapability;
  deleteUser: NacosOperationCapability;
  listRoleBindings: NacosOperationCapability;
  assignRole: NacosOperationCapability;
  removeRole: NacosOperationCapability;
  listPermissions: NacosOperationCapability;
  grantPermission: NacosOperationCapability;
  revokePermission: NacosOperationCapability;
  /** All read endpoints required by the directory-detail workspace are available. */
  enhancedWorkspace: boolean;
  supportsNamespacePrivileges: boolean;
}

export interface NacosServiceCapabilities {
  listServices: NacosOperationCapability;
  getService: NacosOperationCapability;
  createService: NacosOperationCapability;
  updateService: NacosOperationCapability;
  deleteService: NacosOperationCapability;
  listInstances: NacosOperationCapability;
  updateInstance: NacosOperationCapability;
  updateInstanceHealth?: NacosOperationCapability;
  registerInstance: NacosOperationCapability;
  deregisterInstance: NacosOperationCapability;
}

export type NacosCapabilityReason = "implementationReadOnly" | "versionUnsupported" | "endpointUnavailable" | "notVerified" | "connectionReadOnly" | "permissionDenied";

export interface NacosOperationCapability {
  supported: boolean;
  reason?: NacosCapabilityReason;
}

export interface NacosConnectionInfo {
  serverAddr: string;
  displayServerAddr: string;
  namespace: string;
  serverVersion?: string;
  auth: string;
  capabilities: NacosCapabilities;
  raw?: unknown;
}

export interface NacosRNacosConsoleCaptcha {
  required: boolean;
  image?: string;
}

export interface NacosNamespacePrivilege {
  enabled: boolean;
  whitelistIsAll: boolean;
  whitelist: string[];
  blacklistIsAll: boolean;
  blacklist: string[];
}

export interface NacosUserQuery {
  username?: string;
  pageNo?: number;
  pageSize?: number;
}

export interface NacosUserInfo {
  username: string;
  nickname?: string;
  enabled?: boolean;
  roles: string[];
  namespacePrivilege?: NacosNamespacePrivilege;
  source?: string;
}

export interface NacosUserList {
  pageNo: number;
  pageSize: number;
  totalCount: number;
  items: NacosUserInfo[];
}

export interface NacosUserCreate {
  username: string;
  password: string;
  nickname?: string;
  enabled?: boolean;
  roles: string[];
  namespacePrivilege?: NacosNamespacePrivilege;
}

export interface NacosUserUpdate {
  username: string;
  password?: string;
  nickname?: string;
  enabled?: boolean;
  roles?: string[];
  namespacePrivilege?: NacosNamespacePrivilege;
}

export interface NacosRoleQuery {
  username?: string;
  role?: string;
  pageNo?: number;
  pageSize?: number;
}

export interface NacosRoleBinding {
  username: string;
  role: string;
}

export interface NacosRoleList {
  pageNo: number;
  pageSize: number;
  totalCount: number;
  items: NacosRoleBinding[];
}

export type NacosPermissionScopeKind = "namespace" | "global" | "custom" | "unknown";

export interface NacosPermissionScope {
  kind: NacosPermissionScopeKind;
  namespaceId?: string;
}

export interface NacosPermissionInfo {
  role: string;
  resourceRaw: string;
  actionRaw: string;
  parsedScope?: NacosPermissionScope;
}

export interface NacosRoleSummary {
  role: string;
  memberCount: number;
  permissionCount: number;
  complete: boolean;
  administrator: boolean;
}

export interface NacosAccessControlSnapshot {
  users: NacosUserInfo[];
  roleBindings: NacosRoleBinding[];
  permissions: NacosPermissionInfo[];
  roles: NacosRoleSummary[];
  namespaces: NacosNamespaceInfo[];
  currentUsername?: string;
}

export interface NacosNewUserDraft {
  username: string;
  password: string;
}

export interface NacosPermissionDraft {
  namespaceIds: string[];
  action: "r" | "w" | "rw";
}

export type NacosAccessOperationRequest =
  | { kind: "createUser"; username: string; password: string; roles: string[]; confirmation?: string }
  | { kind: "createRole"; role: string; members: string[]; newUsers: NacosNewUserDraft[]; permissions: NacosPermissionDraft[]; confirmation?: string }
  | { kind: "updateUserRoles"; username: string; roles: string[]; confirmation?: string }
  | { kind: "updateRole"; role: string; members: string[]; newUsers: NacosNewUserDraft[]; permissions: NacosPermissionDraft[]; confirmation?: string }
  | { kind: "deleteUser"; username: string; confirmation?: string }
  | { kind: "deleteRole"; role: string; confirmation?: string }
  | { kind: "revokePermission"; permission: NacosPermissionInfo; confirmation?: string };

export type NacosAccessOperationStatus = "running" | "partial" | "succeeded" | "failed" | "undoing" | "undone";
export type NacosAccessOperationStepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "compensated";

export interface NacosAccessOperationStep {
  id: string;
  action: string;
  target: string;
  status: NacosAccessOperationStepStatus;
  retryable: boolean;
  needsPassword: boolean;
  message?: string;
}

export interface NacosAccessOperationResult {
  operationId: string;
  status: NacosAccessOperationStatus;
  steps: NacosAccessOperationStep[];
  canRetry: boolean;
  canUndo: boolean;
}

export interface NacosAccessOperationRetry {
  operationId: string;
  credentials: NacosNewUserDraft[];
}

export interface NacosNamespaceInfo {
  namespace: string;
  namespaceShowName: string;
  namespaceDesc?: string;
  configCount?: number;
  quota?: number;
  namespaceType?: number;
}

export interface NacosNamespaceSidebarSnapshot {
  namespaces: NacosNamespaceInfo[];
  accessControl: NacosAccessControlCapabilities;
}

export interface NacosNamespaceCreate {
  namespaceId?: string;
  namespaceName: string;
  namespaceDesc?: string;
}

export interface NacosNamespaceUpdate {
  namespaceId: string;
  namespaceName: string;
  namespaceDesc?: string;
}

export interface NacosAuthConfig {
  kind: "none" | "usernamePassword";
  username?: string;
  password?: string;
}

export type NacosImplementation = "nacos" | "rnacos";
export type NacosVersionMode = "auto" | "v2" | "v3";
export type NacosApiPlane = "admin" | "console";
export type NacosMetricsMode = "auto" | "disabled" | "custom";
export type NacosRNacosConsoleAuth = { kind: "inherit" } | { kind: "usernamePassword"; username: string; password: string };

export interface NacosAdminConfig {
  implementation?: NacosImplementation;
  versionMode?: NacosVersionMode;
  apiPlane?: NacosApiPlane;
  serverAddr: string;
  contextPath?: string;
  /** Browser URL for the Nacos web console. Nacos 3 uses a separate console endpoint. */
  consoleUrl?: string;
  /** Explicit IDs for manual discovery, or the ordinary-user fallback when directory access is denied. */
  managedNamespaces?: string[];
  /** Manual discovery uses these IDs directly instead of querying the namespace directory. */
  namespaceDiscovery?: "automatic" | "manual";
  rnacosConsoleAddr?: string;
  /** Undefined keeps the legacy behaviour: history is enabled when a console address exists. */
  rnacosHistoryEnabled?: boolean;
  rnacosConsoleAuth?: NacosRNacosConsoleAuth;
  auth?: NacosAuthConfig;
  tlsSkipVerify?: boolean;
  metricsMode?: NacosMetricsMode;
  metricsUrl?: string;
  pageSize?: number;
  defaultConfigGroup?: string;
}

export interface NacosConfigQuery {
  namespace?: string;
  group?: string;
  groupContains?: boolean;
  dataId?: string;
  appName?: string;
  search?: string;
  pageNo?: number;
  pageSize?: number;
}

export interface NacosConfigItem {
  dataId: string;
  group: string;
  namespace: string;
  appName?: string;
  desc?: string;
  tags?: string;
  configType?: string;
  md5?: string;
  encryptedDataKey?: string;
  content?: string;
}

export interface NacosConfigList {
  pageNo: number;
  pageSize: number;
  totalCount: number;
  items: NacosConfigItem[];
}

export type NacosNamespaceScope = "currentNamespace" | "allNamespaces";

export interface NacosContentSearchRequest {
  operationId: string;
  namespace?: string;
  scope: NacosNamespaceScope;
  query: string;
  group?: string;
  dataId?: string;
  maxResults?: number;
}

export interface NacosContentMatch {
  namespace: string;
  group: string;
  dataId: string;
  lineNumber: number;
  snippet: string;
}

export interface NacosSearchFailure {
  namespace: string;
  error: string;
}

export interface NacosSearchProgress {
  operationId: string;
  phase: string;
  namespace?: string;
  scanned: number;
  total?: number;
  matched: number;
  matches: NacosContentMatch[];
  failures: NacosSearchFailure[];
  truncated: boolean;
  cancelled: boolean;
  done: boolean;
}

export interface NacosContentSearchResult {
  operationId: string;
  scanned: number;
  matches: NacosContentMatch[];
  failures: NacosSearchFailure[];
  truncated: boolean;
  cancelled: boolean;
  incomplete: boolean;
}

export type NacosConfigSelectionScope = "selected" | "filtered" | "namespace";

export interface NacosConfigSelector {
  namespace: string;
  scope: NacosConfigSelectionScope;
  keys?: NacosConfigKey[];
  query?: NacosConfigQuery;
}

export type NacosConflictPolicy = "ABORT" | "SKIP" | "OVERWRITE";

export interface NacosBatchPreviewDiff {
  beforeContent: string;
  afterContent: string;
  format?: string;
}

export interface NacosBatchPreviewItem {
  namespace: string;
  group: string;
  dataId: string;
  status: string;
  message?: string;
  diff?: NacosBatchPreviewDiff;
}

export interface NacosBatchPreview {
  planHash: string;
  total: number;
  created: number;
  conflicts: number;
  invalid: number;
  items: NacosBatchPreviewItem[];
  /** Web mode keeps an uploaded archive server-side behind this short-lived token. */
  archiveToken?: string;
}

export interface NacosBatchItemResult {
  namespace: string;
  group: string;
  dataId: string;
  status: string;
  message?: string;
}

export interface NacosBatchReport {
  operationId: string;
  planHash?: string;
  total: number;
  created: number;
  overwritten: number;
  skipped: number;
  failed: number;
  aborted: boolean;
  partial: boolean;
  cancelled: boolean;
  items: NacosBatchItemResult[];
}

export interface NacosConfigDataIdMapping {
  sourceGroup: string;
  sourceDataId: string;
  targetDataId: string;
}

export interface NacosConfigTransferRequest {
  operationId: string;
  sourceConnectionId: string;
  targetConnectionId: string;
  source: NacosConfigSelector;
  targetNamespace: string;
  targetGroup?: string;
  dataIdMappings?: NacosConfigDataIdMapping[];
  conflictPolicy: NacosConflictPolicy;
}

export interface NacosConfigExportRequest {
  operationId: string;
  selector: NacosConfigSelector;
  targetPath?: string;
}

export interface NacosConfigExportResult {
  operationId: string;
  exported: number;
  fileName?: string;
  path?: string;
  downloadToken?: string;
}

export interface NacosConfigImportPreviewRequest {
  operationId: string;
  namespace: string;
  sourcePath?: string;
  archiveToken?: string;
}

export interface NacosConfigImportApplyRequest {
  operationId: string;
  namespace: string;
  planHash: string;
  archiveToken?: string;
  sourcePath?: string;
  conflictPolicy: NacosConflictPolicy;
}

export interface NacosConfigKey {
  namespace?: string;
  dataId: string;
  group: string;
}

export interface NacosConfigUpsert extends NacosConfigKey {
  content: string;
  configType?: string;
  appName?: string;
  desc?: string;
  tags?: string;
  /** Publish only while the server still holds this MD5. */
  casMd5?: string;
}

export interface NacosConfigHistoryQuery extends NacosConfigKey {
  pageNo?: number;
  pageSize?: number;
}

export interface NacosConfigHistoryItem {
  historyId: string;
  nid?: number;
  dataId: string;
  group: string;
  namespace: string;
  appName?: string;
  operation?: string;
  operator?: string;
  lastModifiedTime?: string;
  configType?: string;
  tags?: string;
  md5?: string;
}

export interface NacosConfigHistoryList {
  pageNo: number;
  pageSize: number;
  totalCount: number;
  items: NacosConfigHistoryItem[];
}

export interface NacosConfigHistoryKey extends NacosConfigKey {
  historyId: string;
  nid?: number;
}

export interface NacosConfigRollbackRequest extends NacosConfigHistoryKey {}

export interface NacosServiceQuery {
  namespace?: string;
  groupName?: string;
  serviceName?: string;
  pageNo?: number;
  pageSize?: number;
}

export interface NacosServiceInfo {
  serviceName: string;
  groupName?: string;
  clusterCount?: number;
  ipCount?: number;
  healthyInstanceCount?: number;
  triggerFlag?: string;
}

export interface NacosServiceList {
  pageNo: number;
  pageSize: number;
  totalCount: number;
  items: NacosServiceInfo[];
}

export interface NacosServiceDetail {
  serviceName: string;
  groupName?: string;
  metadata?: unknown;
  protectThreshold?: number;
  selector?: unknown;
  ephemeral?: boolean;
}

export interface NacosServiceUpsert {
  namespace?: string;
  serviceName: string;
  groupName?: string;
  metadata?: unknown;
  protectThreshold?: number;
  selector?: unknown;
  ephemeral?: boolean;
}

export interface NacosInstanceQuery {
  namespace?: string;
  serviceName: string;
  groupName?: string;
  clusters?: string;
}

export interface NacosInstanceInfo {
  ip: string;
  port: number;
  serviceName?: string;
  clusterName?: string;
  groupName?: string;
  healthy?: boolean;
  enabled?: boolean;
  ephemeral?: boolean;
  weight?: number;
  metadata?: unknown;
}

export interface NacosInstanceRef {
  namespace?: string;
  serviceName: string;
  ip: string;
  port: number;
  groupName?: string;
  clusterName?: string;
  ephemeral?: boolean;
}

export interface NacosInstancePatch {
  healthy?: boolean;
  enabled?: boolean;
  weight?: number;
  metadata?: Record<string, unknown>;
}

export interface NacosInstanceUpdateRequest {
  target: NacosInstanceRef;
  patch: NacosInstancePatch;
}

export interface NacosInstanceRegistration {
  namespace?: string;
  serviceName: string;
  ip: string;
  port: number;
  groupName?: string;
  clusterName?: string;
  weight?: number;
  metadata?: Record<string, unknown>;
}

export interface NacosDashboardQuery {
  namespace?: string;
}

export interface NacosDashboardMetrics {
  status?: string;
  serviceCount?: number;
  instanceCount?: number;
  subscribeCount?: number;
  raftNotifyTaskCount?: number;
  responsibleServiceCount?: number;
  responsibleInstanceCount?: number;
  clientCount?: number;
  connectionBasedClientCount?: number;
  ephemeralIpPortClientCount?: number;
  persistentIpPortClientCount?: number;
  responsibleClientCount?: number;
  cpu?: number;
  load?: number;
  mem?: number;
}

export interface NacosPrometheusSource {
  kind: NacosImplementation;
  endpoint: string;
  fingerprint?: string;
}

export interface NacosPrometheusResourceMetrics {
  cpuRatio?: number;
  memoryRatio?: number;
  memoryUsedBytes?: number;
  memoryMaxBytes?: number;
  rssBytes?: number;
  vmsBytes?: number;
  systemTotalMemoryBytes?: number;
  load1m?: number;
  jvmDaemonThreads?: number;
  gcPauseCount?: number;
}

export interface NacosPrometheusTrafficMetrics {
  httpRequestsTotal?: number;
  grpcRequestsTotal?: number;
  httpErrorsTotal?: number;
  grpcErrorsTotal?: number;
  httpDurationSecondsTotal?: number;
  httpDurationCount?: number;
  grpcDurationSecondsTotal?: number;
  grpcDurationCount?: number;
  httpP50Ms?: number;
  httpP95Ms?: number;
  httpP99Ms?: number;
  grpcP50Ms?: number;
  grpcP95Ms?: number;
  grpcP99Ms?: number;
  executorPoolSize?: number;
  executorActiveCount?: number;
  executorQueuedTasks?: number;
}

export interface NacosPrometheusConfigMetrics {
  configCount?: number;
  getConfigTotal?: number;
  publishTotal?: number;
  longPolling?: number;
  listenerClients?: number;
  listenerKeys?: number;
  notifyTasks?: number;
  notifyClientTasks?: number;
  dumpTasks?: number;
  subscriberCount?: number;
}

export interface NacosPrometheusNamingMetrics {
  serviceCount?: number;
  instanceCount?: number;
  subscriberCount?: number;
  connectionCount?: number;
  totalPush?: number;
  failedPush?: number;
  emptyPush?: number;
  pushPendingTasks?: number;
  avgPushCostMs?: number;
  maxPushCostMs?: number;
  leaderStatus?: number;
}

export interface NacosPrometheusSnapshot {
  source: NacosPrometheusSource;
  resource: NacosPrometheusResourceMetrics;
  traffic: NacosPrometheusTrafficMetrics;
  config: NacosPrometheusConfigMetrics;
  naming: NacosPrometheusNamingMetrics;
}

export interface NacosClusterNode {
  address: string;
  ip?: string;
  port?: number;
  state?: string;
  alive?: boolean;
  site?: string;
  weight?: number;
  lastRefreshTime?: string;
}

export interface NacosDashboardSnapshot {
  namespace: string;
  namespaceCount?: number;
  configCount?: number;
  serviceCount?: number;
  metrics?: NacosDashboardMetrics;
  prometheus?: NacosPrometheusSnapshot;
  nodes: NacosClusterNode[];
  warnings: string[];
}

export interface NacosRawRequest {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export interface NacosRawResponse {
  status: number;
  body: unknown;
  text?: string;
}
