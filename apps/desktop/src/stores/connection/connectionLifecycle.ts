import { reconnectFailureKind } from "@/lib/connection/connectionHealth";
import { createPoolWarmup } from "./poolWarmup";
import { type createConnectionStatus, CONNECTION_ATTEMPT_CANCELLED_MESSAGE, SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE, connectionErrorMessage, isSupersededConnectionAttempt, isCancelledConnectionAttempt } from "./connectionStatus";
import { cancelSchemaDiffTasksForConnection } from "@/lib/schema/schemaDiffCancellation";
import { ref, type Ref } from "vue";
import { gaussdbConnectionMode } from "@/lib/database/jdbcDialect";
import type { ConnectionConfig, ConnectionIdleClosedEvent, ConnectionLivenessMessage, TreeNode } from "@/types/database";
import { connectionSidebarSearchAliases } from "@/lib/sidebar/sidebarLayout";
import * as api from "@/lib/backend/api";
import type { useTunnelProfileStore } from "@/stores/tunnelProfileStore";
import { notifyConnectionStateChanged } from "@/lib/connection/connectionStateEvents";
import { connectionAttemptOriginalErrorMessage, connectionAttemptTimeoutMessage, connectionAttemptTimeoutMs } from "@/lib/connection/connectionAttemptTimeout";
import { disposeSqlServerActivityTracesForConnection, hasSqlServerActivityTraceForConnection } from "@/lib/sqlserver/sqlServerActivityTraceRuntime";
import type { useSettingsStore } from "@/stores/settingsStore";
import { isMysqlMissingPasswordFailure, isPasswordExpiredFailure, isSqliteMissingEncryptionPasswordFailure } from "@/lib/connection/connectionErrorHints";
import { connectionNeedsPasswordPrompt, pluginConnectionNeedsPasswordPrompt } from "@/lib/connection/connectionPassword";
import { isSavedCredential } from "@/lib/security/passwordViewer";
import { createFrontendPluginRegistry } from "@/lib/plugins/frontendPlugin";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { invalidateObjectDdlCache } from "@/lib/metadata/objectDdlCache";
import { clearMetadataRuntimeCacheForConnection } from "@/lib/metadata/metadataRuntimeCache";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import i18n, { currentLocale } from "@/i18n";
import { useToast } from "@/composables/useToast";

const CONNECTION_HEALTH_CHECK_TTL_MS = 2000;
const CONNECTION_HEALTH_CHECK_TIMEOUT_MS = 5000;
const DISCONNECT_REQUEST_TIMEOUT_MS = 5_000;
/**
 * 被动重连退避/熔断（只作用于显式标了 `passive: true` 的后台路径，用户操作永远不拦）。
 * 企业零信任/安全接入客户端会为每一次到受保护数据库的**新建连接**做一次授权检查，
 * 失败时弹一个原生「警告」框——所以一次故障若被面板轮询、自动刷新、页签恢复反复重连，
 * 用户看到的就是满屏弹框。这里把「失败后的被动重连」逐级收敛：第 1 次失败后 15s、
 * 第 2 次 60s、第 3 次 5min 内不再发起 connectDb；第 4 次起**完全停止被动重连**，
 * 直到任意一次成功连接（含用户手动连接）清空退避。
 */
const AUTOMATIC_RECONNECT_BACKOFF_MS = [15_000, 60_000, 300_000] as const;

type BeforeConnectHandler = (config: ConnectionConfig) => Promise<void>;

/** Thrown when a no-save-password connection is connected without a typed password. */
export const CONNECTION_PASSWORD_REQUIRED_MESSAGE = "Password is required for this connection";
/**
 * Thrown by passive wake-ups (callers passing `skipIfClosedByUser`) when the user
 * explicitly closed the connection in this session and nothing reconnected it since.
 * Such callers should stay in a "closed" state and let the user reconnect on purpose.
 */
export const CONNECTION_CLOSED_BY_USER_MESSAGE = "Connection was closed by the user";

interface ConnectionLifecycleOptions {
  findConnectionNode: (id: string) => TreeNode | null;
  status: Pick<ReturnType<typeof createConnectionStatus>, "connectionErrors" | "connectionStateRevision" | "isCurrentConnectionStateRevision" | "bumpConnectionStateRevision" | "recordConnectionError" | "setConnectionError" | "clearConnectionError">;
  clearConnectionRootMetadataLoad: (id: string) => void;
  getConfig: (id: string) => ConnectionConfig | undefined;
  connectedIds: Ref<Set<string>>;
  tunnelProfileStore: ReturnType<typeof useTunnelProfileStore>;
  connections: Ref<ConnectionConfig[]>;
  persistConnections: (configs?: ConnectionConfig[], removedIds?: string[]) => Promise<void>;
  rebuildTreeNodes: () => void;
  normalizeConnection: (config: ConnectionConfig) => ConnectionConfig;
  ensureSqlServerLegacyCompatibilityComponentInstalled: (config: ConnectionConfig) => Promise<void>;
  syncMongoLegacyDriverFallback: (id: string, previousConfig: ConnectionConfig) => Promise<void>;
  applyOracleConnectMode: (id: string, mode: ConnectionConfig["oracle_connection_type"], fingerprint: string) => string;
  refreshConnectedDatabaseInfo: (id: string, config: ConnectionConfig, fingerprint: string, isCurrent: () => boolean) => Promise<void>;
  activeConnectionId: Ref<string | null>;
  refreshConnectionIdentifierQuote: (id: string, config: ConnectionConfig) => Promise<void>;
  refreshConnectionDatabaseModes: (id: string, config: ConnectionConfig) => Promise<void>;
  treeNodes: Ref<TreeNode[]>;
  clearEtcdAccessCapabilities: (id: string) => void;
  clearSidebarStorageCaches: (id: string, database?: string) => void;
  clearPrimaryVisibleObjectNames: (id: string) => void;
  clearSidebarNacosNamespaceSearchQuery?: (id: string) => void;
  clearConnectionIdentifierQuote: (id: string) => void;
  invalidateCompletionCache: (id: string, database?: string, options?: { preservePersisted?: boolean }) => void;
  forgetPagedTreeLists: (id: string) => void;
  clearLoadedChildrenCache: (prefix: string, options?: { deletePersisted?: boolean }) => void;
  invalidateSidebarTableSearchIndexesForConnection: (id: string, options: { preservePersisted: boolean }) => Promise<void>;
  invalidateConnectionMetadataLifetime: (id: string, database?: string) => void;
  settingsStore: ReturnType<typeof useSettingsStore>;
  removeConnection: (id: string) => Promise<void>;
  initFromDisk: () => Promise<void>;
  isSidebarSearchLoad: (id: string) => boolean;
  recordSidebarSearchConnectionFailure: (id: string, error: unknown) => void;
}

export function createConnectionLifecycle({
  findConnectionNode,
  status: { connectionErrors, connectionStateRevision, isCurrentConnectionStateRevision, bumpConnectionStateRevision, recordConnectionError, setConnectionError, clearConnectionError },
  clearConnectionRootMetadataLoad,
  getConfig,
  connectedIds,
  tunnelProfileStore,
  connections,
  persistConnections,
  rebuildTreeNodes,
  normalizeConnection,
  ensureSqlServerLegacyCompatibilityComponentInstalled,
  syncMongoLegacyDriverFallback,
  applyOracleConnectMode,
  refreshConnectedDatabaseInfo,
  activeConnectionId,
  refreshConnectionIdentifierQuote,
  refreshConnectionDatabaseModes,
  treeNodes,
  clearEtcdAccessCapabilities,
  clearSidebarStorageCaches,
  clearPrimaryVisibleObjectNames,
  clearSidebarNacosNamespaceSearchQuery,
  clearConnectionIdentifierQuote,
  invalidateCompletionCache,
  forgetPagedTreeLists,
  clearLoadedChildrenCache,
  invalidateSidebarTableSearchIndexesForConnection,
  invalidateConnectionMetadataLifetime,
  settingsStore,
  removeConnection,
  initFromDisk,
  isSidebarSearchLoad,
  recordSidebarSearchConnectionFailure,
}: ConnectionLifecycleOptions) {
  /**
   * 本会话内被用户**显式关闭**（侧栏「关闭连接」/「关闭选中的 N 个连接」/「关闭所有活跃
   * 连接」/「断开并忘记本次密码」）且此后尚未重新连接的连接。
   *
   * 存在的理由：`ensureConnected` 只区分"已连接 / 未连接"，没有"用户主动关掉了"这一态，
   * 于是任何被动唤醒（页签重新挂载/激活、工具栏与面板预取下拉选项、插件页签的 silent
   * self-heal）都会把用户刚关掉的连接偷偷连回来。
   *
   * 语义边界（改动这里前先读）：
   * - 只被 `skipIfClosedByUser` 的被动唤醒消费；用户主动入口——点侧栏连接节点、按 Run /
   *   EXPLAIN、打开表数据或查询页签、「重新连接」按钮——一律照常连接，并顺手清掉标记。
   * - 系统侧断开不写标记（插件页签关闭释放连接、改密码后的重连退役、删除连接），它们
   *   不该让后续的用户动作变哑。
   * - 仅内存：页面刷新或重启后自然清空，恢复流程（dbx-plugin-ssh#144 的页签自愈）照旧生效。
   */
  const userClosedConnectionIds = ref<Set<string>>(new Set());
  const lastConnectionHealthCheckAt = ref<Record<string, number>>({});
  const connectionHealthChecks = new Map<string, { revision: number; promise: Promise<boolean> }>();
  const { warmConnection, clearPoolWarmup } = createPoolWarmup((id) => connectedIds.value.has(id));
  const connectingIds = ref<Set<string>>(new Set());
  const connectInFlight = new Map<string, Promise<unknown>>();
  // 自动重连冷却：连接 id -> 冷却截止时间（Unix 毫秒）与最近一次失败。
  // 只拦「自动/被动」重连；connect() 与 forceReconnect 会清掉它。
  const automaticReconnectBlockedUntil = new Map<string, number>();
  const automaticReconnectBlockedError = new Map<string, { error: unknown; database?: string }>();
  const automaticReconnectFailureCount = new Map<string, number>();
  const disconnectInFlight = new Map<string, Promise<void>>();
  const credentialCloseInFlight = new Map<string, Promise<void>>();
  const disconnectInFlightScoped = new Map<string, boolean>();
  const passwordChangeReconnectRequired = new Map<string, "retiring" | "ready">();
  const cancelDisconnectInFlight = new Map<string, Promise<void>>();
  const activeLocalConnectionAttempts = new Map<string, number>();
  const cancelledLocalConnectionAttempts = new Map<string, Set<number>>();
  const successfulLocalConnectionAttempts = new Map<string, number>();
  // 每个连接最近一次「建立会话」的本地墙钟时间（Unix 毫秒）。用于识别后端空闲自动断开
  // 事件的迟到：若连接时间晚于事件里的 `closedAtMs`，说明事件描述的是上一个会话。
  const connectionConnectedAtMs = new Map<string, number>();
  const sharedConnectionStateRequests = new Map<string, number>();
  let nextLocalConnectionAttempt = 0;
  let beforeConnectHandler: BeforeConnectHandler | null = null;

  function beginLocalConnectionAttempt(connectionId: string): number {
    const attempt = ++nextLocalConnectionAttempt;
    bumpConnectionStateRevision(connectionId);
    activeLocalConnectionAttempts.set(connectionId, attempt);
    connectingIds.value.add(connectionId);
    const node = findConnectionNode(connectionId);
    if (node) node.isLoading = true;
    return attempt;
  }

  function markSuccessfulLocalConnectionAttempt(connectionId: string, attempt: number) {
    successfulLocalConnectionAttempts.set(connectionId, attempt);
  }

  function forgetSuccessfulLocalConnectionAttempt(connectionId: string) {
    successfulLocalConnectionAttempts.delete(connectionId);
  }

  function isCurrentLocalConnectionAttempt(connectionId: string, attempt: number): boolean {
    return activeLocalConnectionAttempts.get(connectionId) === attempt;
  }

  function isCancelledLocalConnectionAttempt(connectionId: string, attempt: number): boolean {
    return cancelledLocalConnectionAttempts.get(connectionId)?.has(attempt) === true;
  }

  function getLocalConnectionAttempt(connectionId: string): number | undefined {
    return activeLocalConnectionAttempts.get(connectionId);
  }

  function finishLocalConnectionAttempt(connectionId: string, attempt: number) {
    if (isCancelledLocalConnectionAttempt(connectionId, attempt)) {
      const attempts = cancelledLocalConnectionAttempts.get(connectionId);
      attempts?.delete(attempt);
      if (attempts?.size === 0) {
        cancelledLocalConnectionAttempts.delete(connectionId);
      }
    }
    if (!isCurrentLocalConnectionAttempt(connectionId, attempt)) return;
    activeLocalConnectionAttempts.delete(connectionId);
    connectingIds.value.delete(connectionId);
    clearConnectionNodeLoading(connectionId);
  }

  function cancelLocalConnectionAttempt(connectionId: string): boolean {
    const attempt = activeLocalConnectionAttempts.get(connectionId);
    if (attempt == null) return false;
    const attempts = cancelledLocalConnectionAttempts.get(connectionId) ?? new Set<number>();
    attempts.add(attempt);
    cancelledLocalConnectionAttempts.set(connectionId, attempts);
    activeLocalConnectionAttempts.delete(connectionId);
    connectingIds.value.delete(connectionId);
    clearConnectionNodeLoading(connectionId);
    clearConnectionRootMetadataLoad(connectionId);
    connectInFlight.delete(connectionId);
    return true;
  }

  function getBlockingDisconnectInFlight(connectionId: string): Promise<void> | undefined {
    const credentialClose = credentialCloseInFlight.get(connectionId);
    if (credentialClose) return credentialClose;
    return disconnectInFlightScoped.get(connectionId) ? undefined : disconnectInFlight.get(connectionId);
  }

  /** True while any disconnect for the connection is in flight (full or scoped). */
  function hasDisconnectInFlight(connectionId: string): boolean {
    return credentialCloseInFlight.has(connectionId) || disconnectInFlight.has(connectionId);
  }

  /** 用户显式关闭过、且此后没有重新连上的连接（见 `userClosedConnectionIds`）。 */
  function isConnectionClosedByUser(connectionId: string): boolean {
    return !!connectionId && userClosedConnectionIds.value.has(connectionId);
  }

  function markConnectionClosedByUser(connectionId: string): void {
    if (!connectionId || userClosedConnectionIds.value.has(connectionId)) return;
    const next = new Set(userClosedConnectionIds.value);
    next.add(connectionId);
    userClosedConnectionIds.value = next;
  }

  /**
   * 连接真的连上之后标记必须消失，否则页签界面会一直停在"连接已关闭"的空态：
   * 用户点侧栏重连、按 Run、或在对话框里补上密码后，标记不能再拦后续的被动唤醒。
   */
  function clearConnectionClosedByUser(connectionId: string): void {
    if (!connectionId || !userClosedConnectionIds.value.has(connectionId)) return;
    const next = new Set(userClosedConnectionIds.value);
    next.delete(connectionId);
    userClosedConnectionIds.value = next;
  }

  async function waitForBlockingDisconnectInFlight(connectionId: string): Promise<void> {
    const pending = getBlockingDisconnectInFlight(connectionId);
    if (pending) await pending;
  }

  function trackDisconnectRequest(connectionId: string, request: Promise<void>, scoped: boolean): Promise<void> {
    const bounded = withDisconnectRequestTimeout(connectionId, request);
    const tracked = bounded
      .catch((error) => {
        console.warn("[DBX][connection:disconnect-error]", { connectionId, error });
      })
      .finally(() => {
        if (disconnectInFlight.get(connectionId) === tracked) {
          disconnectInFlight.delete(connectionId);
          disconnectInFlightScoped.delete(connectionId);
        }
      });
    disconnectInFlight.set(connectionId, tracked);
    disconnectInFlightScoped.set(connectionId, scoped);
    return bounded;
  }

  function startDisconnectRequest(connectionId: string, metadataDrain?: Promise<void>, expectedConfigFingerprint?: string, beforeDisconnect?: () => Promise<void>): Promise<void> {
    const pendingCredentialClose = credentialCloseInFlight.get(connectionId);
    if (pendingCredentialClose) return pendingCredentialClose;
    const clientAttempt = activeLocalConnectionAttempts.get(connectionId) ?? successfulLocalConnectionAttempts.get(connectionId);
    const disconnectIfCurrent = () => {
      const config = getConfig(connectionId);
      if (expectedConfigFingerprint && (!config || connectionConfigFingerprint(config) !== expectedConfigFingerprint)) return;
      return api.disconnectDb(connectionId, clientAttempt);
    };
    if (beforeDisconnect) {
      // Register before any asynchronous retirement work. A scoped pool teardown
      // may normally overlap reconnect, but a pending forget must never do so.
      const request = Promise.resolve().then(async () => {
        let retirementFailed = false;
        let retirementError: unknown;
        try {
          await beforeDisconnect();
        } catch (error) {
          retirementFailed = true;
          retirementError = error;
        }
        try {
          const poolRequest = metadataDrain ? metadataDrain.then(disconnectIfCurrent) : Promise.resolve(disconnectIfCurrent());
          await trackDisconnectRequest(connectionId, poolRequest, clientAttempt != null);
        } catch (error) {
          if (!retirementFailed) throw error;
        }
        if (retirementFailed) throw retirementError;
      });
      const tracked = request.finally(() => {
        if (credentialCloseInFlight.get(connectionId) === tracked) credentialCloseInFlight.delete(connectionId);
      });
      // Disconnect also awaits UI persistence; observe an early rejection now.
      void tracked.catch(() => undefined);
      credentialCloseInFlight.set(connectionId, tracked);
      return tracked;
    }
    let request: Promise<void>;
    try {
      request = metadataDrain ? metadataDrain.then(disconnectIfCurrent) : Promise.resolve(disconnectIfCurrent());
    } catch (error) {
      request = Promise.reject(error);
    }
    return trackDisconnectRequest(connectionId, request, clientAttempt != null);
  }

  function cancelDisconnectKey(connectionId: string, attempt: number): string {
    return `${connectionId}:${attempt}`;
  }

  function startCancelDisconnectRequest(connectionId: string, attempt: number): Promise<void> {
    const key = cancelDisconnectKey(connectionId, attempt);
    const existing = cancelDisconnectInFlight.get(key);
    if (existing) return existing;
    let request: Promise<void>;
    try {
      request = api.disconnectDb(connectionId, attempt);
    } catch (error) {
      request = Promise.reject(error);
    }
    const tracked = withDisconnectRequestTimeout(connectionId, request)
      .catch((error) => {
        console.warn("[DBX][connection:cancel-disconnect-error]", { connectionId, attempt, error });
        throw error;
      })
      .finally(() => {
        if (cancelDisconnectInFlight.get(key) === tracked) {
          cancelDisconnectInFlight.delete(key);
        }
      });
    cancelDisconnectInFlight.set(key, tracked);
    return tracked;
  }

  async function cleanupResolvedCancelledConnectionAttempt(connectionId: string, attempt: number) {
    try {
      // A cancel request can reach the backend before connect_db registers the
      // attempt, so clean again if that cancelled connect later returns a pool.
      await withDisconnectRequestTimeout(connectionId, api.disconnectDb(connectionId, attempt));
    } catch (error) {
      console.warn("[DBX][connection:cancel-result-cleanup-error]", { connectionId, attempt, error });
    }
  }

  async function ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId: string, attempt: number, cleanupConnectionId: string) {
    if (isCancelledLocalConnectionAttempt(connectionId, attempt)) {
      await cleanupResolvedCancelledConnectionAttempt(cleanupConnectionId, attempt);
      throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    }
    ensureLocalConnectionAttemptActive(connectionId, attempt);
  }

  function ensureLocalConnectionAttemptActive(connectionId: string, attempt: number) {
    if (isCancelledLocalConnectionAttempt(connectionId, attempt)) {
      throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    }
    if (!isCurrentLocalConnectionAttempt(connectionId, attempt)) {
      throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
    }
  }

  function markConnectionHealthChecked(connectionId: string) {
    lastConnectionHealthCheckAt.value[connectionId] = Date.now();
  }

  function clearConnectionPoolState(connectionId: string) {
    clearPoolWarmup(connectionId);
    if (!lastConnectionHealthCheckAt.value[connectionId]) return;
    delete lastConnectionHealthCheckAt.value[connectionId];
  }

  function hasRecentConnectionHealthCheck(connectionId: string) {
    const checkedAt = lastConnectionHealthCheckAt.value[connectionId];
    return typeof checkedAt === "number" && Date.now() - checkedAt < CONNECTION_HEALTH_CHECK_TTL_MS;
  }

  function clearConnectionNodeLoading(connectionId: string) {
    const node = findConnectionNode(connectionId);
    if (node) node.isLoading = false;
  }

  async function checkConnectionHealthWithTimeout(connectionId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A late reply is not a dead connection. The backend probes the same MySQL
    // connection again for the request that follows and replaces it there if it
    // really died, while reconnecting here would close every tab's session and
    // drop all loaded metadata just because the link is slow.
    const lateReplyIsInconclusive = getConfig(connectionId)?.db_type === "mysql";
    try {
      return await Promise.race([
        api.checkConnectionHealth(connectionId),
        new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => {
            if (lateReplyIsInconclusive) resolve();
            else reject(new Error(`Connection health check timed out after ${Math.ceil(CONNECTION_HEALTH_CHECK_TIMEOUT_MS / 1000)}s.`));
          }, CONNECTION_HEALTH_CHECK_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function withDisconnectRequestTimeout(connectionId: string, promise: Promise<void>): Promise<void> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void promise.catch((error) => {
      if (timedOut) console.warn("[DBX][connection:disconnect-late-error]", { connectionId, error });
    });
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            console.warn("[DBX][connection:disconnect-timeout]", { connectionId, timeoutMs: DISCONNECT_REQUEST_TIMEOUT_MS });
            resolve();
          }, DISCONNECT_REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 自动重连退避中？（只用于非用户显式触发的重连，见 ensureConnected） */
  function automaticReconnectCooldownRemainingMs(config: ConnectionConfig): number {
    const database = automaticReconnectBlockedError.get(config.id)?.database;
    if (database !== undefined && database !== (config.database ?? "")) return 0;
    return Math.max(0, (automaticReconnectBlockedUntil.get(config.id) ?? 0) - Date.now());
  }

  function clearAutomaticReconnectCooldown(connectionId: string) {
    automaticReconnectBlockedUntil.delete(connectionId);
    automaticReconnectBlockedError.delete(connectionId);
    automaticReconnectFailureCount.delete(connectionId);
  }

  function resetConnectionAttemptsForConfigChange(connectionId: string) {
    // 保存新配置后不能再等待旧握手，迟到的结果沿用本地取消流程处理。
    cancelLocalConnectionAttempt(connectionId);
    clearAutomaticReconnectCooldown(connectionId);
    bumpConnectionStateRevision(connectionId);
  }

  function noteAutomaticReconnectFailure(config: ConnectionConfig, error: unknown) {
    const connectionId = config.id;
    const kind = reconnectFailureKind(error);
    automaticReconnectBlockedError.set(connectionId, { error, database: kind === "database" ? (config.database ?? "") : undefined });
    if (kind === "capacity") {
      // 连接上限会随其他会话释放而恢复，连续满载也只等待一个冷却窗口。
      automaticReconnectFailureCount.delete(connectionId);
      automaticReconnectBlockedUntil.set(connectionId, Date.now() + AUTOMATIC_RECONNECT_BACKOFF_MS[0]);
      return;
    }
    if (kind === "auth" || kind === "database") {
      // 鉴权/账号/主机封禁/TLS 证书错误立即熔断，库权限拒绝只拦同库的后台自动重试
      // （避免触发内网 IDS/IPS 爆破误报或 MySQL max_connect_errors 封禁，#14824）。
      automaticReconnectFailureCount.delete(connectionId);
      automaticReconnectBlockedUntil.set(connectionId, Number.POSITIVE_INFINITY);
      return;
    }
    const failures = (automaticReconnectFailureCount.get(connectionId) ?? 0) + 1;
    automaticReconnectFailureCount.set(connectionId, failures);
    if (failures > AUTOMATIC_RECONNECT_BACKOFF_MS.length) {
      // 连续多次失败：停止自动重连，等用户显式重试（避免第三方安全客户端被无限触发）。
      automaticReconnectBlockedUntil.set(connectionId, Number.POSITIVE_INFINITY);
      return;
    }
    automaticReconnectBlockedUntil.set(connectionId, Date.now() + AUTOMATIC_RECONNECT_BACKOFF_MS[failures - 1]);
  }

  function automaticReconnectCooldownError(connectionId: string): Error {
    const lastError = automaticReconnectBlockedError.get(connectionId)?.error;
    return lastError instanceof Error ? lastError : new Error(connectionErrorMessage(lastError));
  }

  async function withConnectionAttemptTimeout<T>(promise: Promise<T>, config: ConnectionConfig): Promise<T> {
    const timeoutMs = connectionAttemptTimeoutMs(config, tunnelProfileStore.profileById);
    const timeoutMessage = connectionAttemptTimeoutMessage(timeoutMs);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void promise.then(
      (connectionId) => {
        if (!timedOut) return;
        const cleanupConnectionId = typeof connectionId === "string" && connectionId ? connectionId : config.id;
        if (connectedIds.value.has(cleanupConnectionId)) return;
        void api.disconnectDb(cleanupConnectionId).catch((error) => {
          console.warn("[DBX][connection:timeout-cleanup-failed]", { connectionId: cleanupConnectionId, error });
        });
      },
      (error) => {
        if (!timedOut) return;
        const current = connectionErrors.value[config.id];
        if (!current || (current !== timeoutMessage && !current.startsWith(`${timeoutMessage}\n\n`))) return;
        recordConnectionError(config.id, connectionAttemptOriginalErrorMessage(timeoutMessage, connectionErrorMessage(error)));
      },
    );
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(timeoutMessage));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Query whether this connection already has a transient password stored in the
   * backend session-credential store (a `save_password === false` connection that
   * was connected once this run). Used to skip the interactive password prompt on
   * later connects. Only returns a boolean — the password itself never leaves the
   * backend process memory.
   */
  async function hasSessionCredential(connectionId: string): Promise<boolean> {
    try {
      return await api.sessionCredentialStatus(connectionId);
    } catch {
      // Status query failure is treated as "no credential": falling back to the
      // interactive prompt is the safe, well-known path.
      return false;
    }
  }

  async function retireSessionCredentialIfPresent(connectionId: string): Promise<void> {
    if (!(await api.sessionCredentialStatus(connectionId))) return;
    try {
      await api.forgetSessionCredential(connectionId);
    } catch (error) {
      const alreadyGone = `Connection has no transient session credential to forget: ${connectionId}`;
      if (connectionErrorMessage(error) === alreadyGone && !(await api.sessionCredentialStatus(connectionId))) return;
      throw error;
    }
  }

  /**
   * Prompt for a transient password when saving is disabled, or when a server
   * confirms that a metadata-only synced connection sent no password. The
   * password is used for the immediate `connectDb` call and is persisted only
   * after a successful connection when the user selects "remember password".
   */
  async function ensureConnectionPassword(config: ConnectionConfig, force = false): Promise<{ config: ConnectionConfig; rememberPassword: boolean }> {
    if (!force && (config.save_password !== false || (config.password && !isSavedCredential(config.password)))) return { config, rememberPassword: false };
    const { useConnectionPasswordPromptStore } = await import("@/stores/connectionPasswordPromptStore");
    const result = await useConnectionPasswordPromptStore().requestPassword({
      connectionId: config.id,
      connectionName: config.name,
    });
    if (!result) throw new Error(CONNECTION_PASSWORD_REQUIRED_MESSAGE);
    return { config: { ...config, password: result.password }, rememberPassword: result.rememberPassword };
  }

  /**
   * Manifest re-check for plugin connections that the save_password heuristic
   * already flagged. The prompt can only fill the `password`-bound field, so
   * when the manifest does not require it for the connection's external_config
   * (SSH private-key / agent auth), connecting proceeds without prompting
   * instead of failing with "Password is required". Non-plugin configs always
   * prompt (the heuristic decided already). Callers must evaluate
   * `connectionNeedsPasswordPrompt` synchronously first so the common
   * no-prompt path keeps its microtask cadence.
   */
  async function pluginConnectionPasswordPromptNeeded(config: ConnectionConfig): Promise<boolean> {
    if (config.db_type !== "plugin") return true;
    if (!config.plugin_id || !config.plugin_connection_provider) return false;
    try {
      const registry = createFrontendPluginRegistry(await api.listPlugins(), currentLocale());
      const provider = registry.listConnectionProviders().find((entry) => entry.plugin.manifest.id === config.plugin_id && entry.contribution.id === config.plugin_connection_provider);
      if (!provider) return false;
      return pluginConnectionNeedsPasswordPrompt(provider.contribution.fields, config.external_config);
    } catch {
      // Manifest unavailable: keep the pre-manifest behavior (prompt) instead of
      // silently connecting a connection that may genuinely need a password.
      return true;
    }
  }

  async function persistRememberedConnectionPassword(config: ConnectionConfig, rememberPassword: boolean, expectedConfigFingerprint: string, localAttempt: number): Promise<string | undefined> {
    if (!rememberPassword || !isCurrentLocalConnectionAttempt(config.id, localAttempt)) return;
    const index = connections.value.findIndex((connection) => connection.id === config.id);
    if (index < 0) return;
    if (connectionConfigFingerprint(connections.value[index]) !== expectedConfigFingerprint) return;
    const nextConnections = [...connections.value];
    nextConnections[index] = { ...nextConnections[index], password: config.password, save_password: true };
    await persistConnections(nextConnections);
    const current = getConfig(config.id);
    if (!isCurrentLocalConnectionAttempt(config.id, localAttempt) || !current || connectionConfigFingerprint(current) !== expectedConfigFingerprint) {
      await persistConnections();
      return;
    }
    connections.value = nextConnections;
    rebuildTreeNodes();
    return connectionConfigFingerprint(nextConnections[index]!);
  }

  async function connectDbOnce(config: ConnectionConfig, localAttempt: number): Promise<{ id: string; oracleConnectVariant?: ConnectionConfig["oracle_connection_type"] }> {
    if (config.db_type === "oracle" && !config.one_time && config.oracle_connection_type !== "tns" && !config.connection_string?.trim()) {
      const result = await withConnectionAttemptTimeout(api.connectDbWithInfo(config, localAttempt), config);
      return { id: result.id, oracleConnectVariant: result.oracleConnectVariant };
    }
    const id = await withConnectionAttemptTimeout(api.connectDb(config, localAttempt), config);
    return { id };
  }

  async function retryConnectAfterExpiredPassword(
    config: ConnectionConfig,
    localAttempt: number,
    error: unknown,
    defaultRememberPassword: boolean,
  ): Promise<{ config: ConnectionConfig; id: string; rememberPassword: boolean; overrideRememberPassword: boolean; oracleConnectVariant?: ConnectionConfig["oracle_connection_type"] }> {
    const message = connectionErrorMessage(error);
    if (!isPasswordExpiredFailure(config, message)) throw error;
    const { useExpiredPasswordPromptStore } = await import("@/stores/expiredPasswordPromptStore");
    const prompted = await useExpiredPasswordPromptStore().requestPasswordReset({
      connectionId: config.id,
      connectionName: config.name,
      username: config.username || undefined,
      defaultUpdateSavedPassword: config.save_password !== false || defaultRememberPassword,
      onSubmit: (newPassword) => api.changeExpiredPassword(config, newPassword),
    });
    if (!prompted) throw error;
    const updatedConfig = { ...config, password: prompted.newPassword };
    ensureLocalConnectionAttemptActive(updatedConfig.id, localAttempt);
    const { id, oracleConnectVariant } = await connectDbOnce(updatedConfig, localAttempt);
    return {
      config: updatedConfig,
      id,
      rememberPassword: prompted.updateSavedPassword,
      overrideRememberPassword: true,
      oracleConnectVariant,
    };
  }

  async function connectDbWithPasswordRetry(
    config: ConnectionConfig,
    localAttempt: number,
    defaultRememberPassword = false,
  ): Promise<{ config: ConnectionConfig; id: string; rememberPassword: boolean; overrideRememberPassword?: boolean; oracleConnectVariant?: ConnectionConfig["oracle_connection_type"] }> {
    try {
      const { id, oracleConnectVariant } = await connectDbOnce(config, localAttempt);
      return { config, id, rememberPassword: false, oracleConnectVariant };
    } catch (error) {
      const message = connectionErrorMessage(error);
      if (isPasswordExpiredFailure(config, message)) {
        return retryConnectAfterExpiredPassword(config, localAttempt, error, defaultRememberPassword);
      }
      if (!isMysqlMissingPasswordFailure(config, message) && !isSqliteMissingEncryptionPasswordFailure(config, message)) throw error;
      const prompted = await ensureConnectionPassword(config, true);
      config = prompted.config;
      ensureLocalConnectionAttemptActive(config.id, localAttempt);
      try {
        const { id, oracleConnectVariant } = await connectDbOnce(config, localAttempt);
        return { config, id, rememberPassword: prompted.rememberPassword, oracleConnectVariant };
      } catch (retryError) {
        if (isPasswordExpiredFailure(config, connectionErrorMessage(retryError))) {
          return retryConnectAfterExpiredPassword(config, localAttempt, retryError, defaultRememberPassword || prompted.rememberPassword);
        }
        throw retryError;
      }
    }
  }

  async function connect(config: ConnectionConfig) {
    config = normalizeConnection(config);
    const passwordChangeState = passwordChangeReconnectRequired.get(config.id);
    if (passwordChangeState === "retiring") throw new Error(i18n.global.t("userAdmin.passwordChangedCleanupFailed"));
    let expectedConfigFingerprint = connectionConfigFingerprint(getConfig(config.id) ?? config);
    if (getBlockingDisconnectInFlight(config.id)) await waitForBlockingDisconnectInFlight(config.id);
    if (passwordChangeReconnectRequired.get(config.id) !== passwordChangeState) throw new Error(i18n.global.t("userAdmin.passwordChangedReconnect"));
    // 用户显式连接：清掉自动重连冷却，保证“点连接/重试”永远真的会再试一次。
    clearAutomaticReconnectCooldown(config.id);
    const localAttempt = beginLocalConnectionAttempt(config.id);
    const metadataRevision = connectionStateRevision(config.id);
    const connectPromise = (async () => {
      let rememberPassword = false;
      if (passwordChangeState === "ready") {
        const prompted = await ensureConnectionPassword({ ...config, password: "", save_password: false }, true);
        config = prompted.config;
        rememberPassword = prompted.rememberPassword;
      } else if (connectionNeedsPasswordPrompt(config) && (await pluginConnectionPasswordPromptNeeded(config)) && (isConnectionClosedByUser(config.id) || !(await hasSessionCredential(config.id)))) {
        const prompted = await ensureConnectionPassword(config);
        config = prompted.config;
        rememberPassword = prompted.rememberPassword;
      }
      await beforeConnectHandler?.(config);
      if (config.db_type === "sqlserver") {
        await ensureSqlServerLegacyCompatibilityComponentInstalled(config);
      }
      ensureLocalConnectionAttemptActive(config.id, localAttempt);
      const connection = await connectDbWithPasswordRetry(config, localAttempt, rememberPassword);
      config = connection.config;
      rememberPassword = connection.overrideRememberPassword ? connection.rememberPassword : rememberPassword || connection.rememberPassword;
      const id = connection.id;
      const isCurrentMetadata = () => isCurrentConnectionStateRevision(config.id, metadataRevision) && (isCurrentLocalConnectionAttempt(config.id, localAttempt) || (successfulLocalConnectionAttempts.get(config.id) === localAttempt && connectedIds.value.has(id)));
      await ensureLocalConnectionAttemptActiveAfterConnectResult(config.id, localAttempt, id);
      await syncMongoLegacyDriverFallback(id, config);
      await ensureLocalConnectionAttemptActiveAfterConnectResult(config.id, localAttempt, id);
      expectedConfigFingerprint = applyOracleConnectMode(id, connection.oracleConnectVariant, expectedConfigFingerprint);
      const refreshMetadataBeforeReady = config.db_type === "kingbase" || (config.db_type === "gaussdb" && gaussdbConnectionMode(config) === "dws");
      if (config.db_type !== "plugin" && refreshMetadataBeforeReady) {
        // Kingbase parsing needs the live mode; DWS needs the current product version.
        // Metadata remains optional: refreshConnectedDatabaseInfo swallows failures.
        await refreshConnectedDatabaseInfo(id, { ...config, id }, expectedConfigFingerprint, isCurrentMetadata);
        await ensureLocalConnectionAttemptActiveAfterConnectResult(config.id, localAttempt, id);
      }
      passwordChangeReconnectRequired.delete(config.id);
      activeConnectionId.value = id;
      markConnectionConnected(id);
      // 显式连接成功即结束"用户已关闭"状态：页签界面随后的被动唤醒可以正常参与。
      clearConnectionClosedByUser(config.id);
      clearConnectionClosedByUser(id);
      if (config.db_type !== "plugin") {
        await refreshConnectionIdentifierQuote(id, { ...config, id });
        ensureLocalConnectionAttemptActive(config.id, localAttempt);
        // Compatibility modes warm asynchronously; the QueryEditor watcher and the
        // backend's own A-mode/EXISTS validation make a cold map safe.
        void refreshConnectionDatabaseModes(id, { ...config, id });
      }
      if (id !== config.id) markSuccessfulLocalConnectionAttempt(config.id, localAttempt);
      markSuccessfulLocalConnectionAttempt(id, localAttempt);
      markConnectionHealthChecked(id);
      clearConnectionError(config.id);
      if (id !== config.id) clearConnectionError(id);
      clearAutomaticReconnectCooldown(config.id);
      if (id !== config.id) clearAutomaticReconnectCooldown(id);

      const existing = findConnectionNode(id);
      if (existing) {
        existing.label = config.name;
        existing.type = "connection";
        existing.searchAliases = connectionSidebarSearchAliases(config);
        existing.connectionId = id;
        existing.comment = config.note || null;
        existing.children = existing.children || [];
      } else {
        treeNodes.value.push({
          id,
          label: config.name,
          type: "connection",
          searchAliases: connectionSidebarSearchAliases(config),
          connectionId: id,
          isExpanded: false,
          children: [],
          comment: config.note || null,
        });
      }
      let metadataConfigFingerprint = expectedConfigFingerprint;
      try {
        metadataConfigFingerprint = (await persistRememberedConnectionPassword(config, rememberPassword, expectedConfigFingerprint, localAttempt)) ?? expectedConfigFingerprint;
      } catch (error) {
        if (isCurrentLocalConnectionAttempt(config.id, localAttempt)) setConnectionError(id, i18n.global.t("connection.rememberPasswordSaveFailed", { message: connectionErrorMessage(error) }));
      }
      ensureLocalConnectionAttemptActive(config.id, localAttempt);
      if (config.db_type !== "plugin" && !refreshMetadataBeforeReady) void refreshConnectedDatabaseInfo(id, { ...config, id }, metadataConfigFingerprint, isCurrentMetadata);
      return id;
    })();
    connectInFlight.set(config.id, connectPromise);
    try {
      return await connectPromise;
    } catch (e) {
      if (isCancelledLocalConnectionAttempt(config.id, localAttempt)) {
        throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      }
      if (!isCurrentLocalConnectionAttempt(config.id, localAttempt) || !isCurrentConnectionStateRevision(config.id, metadataRevision)) throw e;
      if (isCancelledConnectionAttempt(e) || isSupersededConnectionAttempt(e)) {
        clearConnectionError(config.id);
      } else {
        recordConnectionError(config.id, e);
        // 显式连接失败同样写入被动重连冷却/熔断，避免后台轮询或补全立刻补刀重试
        // （手动再次点击 connect/ensureConnected 永远不经过被动冷却门禁）。
        noteAutomaticReconnectFailure(config, e);
      }
      throw e;
    } finally {
      if (connectInFlight.get(config.id) === connectPromise) {
        connectInFlight.delete(config.id);
      }
      finishLocalConnectionAttempt(config.id, localAttempt);
    }
  }

  async function cancelConnecting(connectionId: string): Promise<boolean> {
    const localAttempt = getLocalConnectionAttempt(connectionId);
    if (localAttempt == null) return false;
    const disconnectRequest = startCancelDisconnectRequest(connectionId, localAttempt);
    const cancelled = cancelLocalConnectionAttempt(connectionId);
    if (!cancelled) return false;
    clearConnectionError(connectionId);
    connectedIds.value.delete(connectionId);
    clearEtcdAccessCapabilities(connectionId);
    clearSidebarStorageCaches(connectionId);
    clearPrimaryVisibleObjectNames(connectionId);
    clearSidebarNacosNamespaceSearchQuery?.(connectionId);
    clearConnectionIdentifierQuote(connectionId);
    clearConnectionPoolState(connectionId);
    if (activeConnectionId.value === connectionId) activeConnectionId.value = null;
    invalidateCompletionCache(connectionId, undefined, { preservePersisted: true });
    await invalidateObjectDdlCache({ connectionId });
    await disconnectRequest;
    return true;
  }

  /**
   * Marks a connection offline in the sidebar without the full teardown that
   * `disconnect` performs (no tab closing, no pool teardown). Used when a
   * plugin reports its live session died (e.g. `ssh/session/state
   * disconnected`) so the tree reflects the real transport state.
   */
  function markConnectionOffline(connectionId: string) {
    connectedIds.value.delete(connectionId);
    const node = findConnectionNode(connectionId);
    if (node) {
      node.isLoading = false;
    }
    clearConnectionPoolState(connectionId);
  }

  /**
   * Re-check one connection against the backend and grey it out when it has no pool left.
   *
   * The confirmation is the read-only `api.connectionIsOpen`, never `checkConnectionHealth`:
   * the latter removes unhealthy pools and is the path `ensureConnected` uses to reconnect, so
   * confirming with it would turn a background probe into a reconnect and an error banner.
   *
   * A failed confirm says nothing about the connection, so it leaves the sidebar untouched.
   */
  async function confirmConnectionLiveness(connectionId: string): Promise<void> {
    if (!connectionId || !connectedIds.value.has(connectionId)) return;
    const stateRevision = connectionStateRevision(connectionId);
    let open: boolean;
    try {
      open = await api.connectionIsOpen(connectionId);
    } catch (error) {
      console.warn("[DBX] connection liveness confirm failed:", error);
      return;
    }
    if (open) return;
    // A late confirm must not undo an explicit disconnect or a newer reconnect.
    if (!isCurrentConnectionStateRevision(connectionId, stateRevision)) return;
    if (!connectedIds.value.has(connectionId)) return;
    markConnectionOffline(connectionId);
  }

  /**
   * Apply a message from the backend connection-liveness channel (#4339).
   *
   * `lost` is published only once the connection has no pools left, but it is asynchronous, so
   * it is confirmed before the sidebar changes: a message generated before a reconnect but
   * delivered after it confirms as "open" and is dropped.
   *
   * `resync` is sent when the transport skipped messages. Those are gone for good, so every
   * connection this frontend still shows as connected is re-checked. Without it a dropped loss
   * would leave its sidebar green until the user happened to touch that connection — the very
   * bug this channel exists to fix.
   */
  async function handleConnectionLivenessMessage(message: ConnectionLivenessMessage): Promise<void> {
    if (!message) return;
    if (message.kind === "resync") {
      // Sequential on purpose: resync only happens after a transport lag, and one probe in
      // flight at a time keeps a large connected set from stampeding the backend.
      // Snapshot the ids: the confirm below removes entries from this set as it flips them.
      for (const connectionId of Array.from(connectedIds.value)) {
        await confirmConnectionLiveness(connectionId);
      }
      return;
    }
    // Defensive against a newer backend sending a kind this build does not know.
    if (message.kind !== "lost") return;
    await confirmConnectionLiveness(message.connectionId);
  }

  /**
   * 把连接标记为已连接，并记录本次会话建立的本地墙钟时间。
   *
   * 所有「连上」的路径都必须走这里，否则 `handleConnectionIdleClosed` 无法判断后端事件是否
   * 早于当前会话（见该函数的「迟到事件」说明）。
   */
  function markConnectionConnected(connectionId: string, notifyOtherWindows = true): void {
    connectedIds.value.add(connectionId);
    connectionConnectedAtMs.set(connectionId, Date.now());
    if (notifyOtherWindows) void notifyConnectionStateChanged({ connectionId });
  }

  async function syncSharedConnectionState(connectionId: string, closedByUser = false): Promise<void> {
    const config = getConfig(connectionId);
    if (!config || connectingIds.value.has(connectionId) || hasDisconnectInFlight(connectionId)) return;
    const revision = connectionStateRevision(connectionId);
    const fingerprint = connectionConfigFingerprint(config);
    const request = (sharedConnectionStateRequests.get(connectionId) ?? 0) + 1;
    sharedConnectionStateRequests.set(connectionId, request);
    let open: boolean;
    try {
      open = await api.connectionIsOpen(connectionId);
    } catch (error) {
      console.warn("[DBX][connection:state-confirm]", error);
      return;
    }
    const current = getConfig(connectionId);
    if (!current || connectionConfigFingerprint(current) !== fingerprint || !isCurrentConnectionStateRevision(connectionId, revision) || sharedConnectionStateRequests.get(connectionId) !== request || connectingIds.value.has(connectionId) || hasDisconnectInFlight(connectionId)) return;
    // Remote notifications are hints. Read the shared backend pool without
    // connecting, closing tabs, expanding the tree, or changing the selection.
    if (open) {
      if (!connectedIds.value.has(connectionId)) {
        markConnectionConnected(connectionId, false);
        clearConnectionError(connectionId);
        clearAutomaticReconnectCooldown(connectionId);
      }
      clearConnectionClosedByUser(connectionId);
    } else {
      if (connectedIds.value.has(connectionId)) {
        bumpConnectionStateRevision(connectionId);
        markConnectionOffline(connectionId);
      }
      if (closedByUser) markConnectionClosedByUser(connectionId);
    }
  }

  /**
   * 处理后端「空闲自动断开」事件（issue #12112）：某连接的连接池因空闲超过
   * `idle_disconnect_secs` 被后端关闭。
   *
   * 这是系统触发的断开，而非用户主动关闭，因此复用 `disconnect` 时传
   * `skipTabHandling: true` 跳过页签策略处理——无论用户配置的 `disconnectTabHandlingMode`
   * 为何，都保留该连接下已打开的查询页签与结果（与「删除连接」流程同一思路）；并传
   * `markClosedByUser: false`，不写「用户已关闭」标记，使页签下次被触发时能通过既有
   * `ensureConnected` 自动重连。
   *
   * 空值与幂等保护：缺少 connectionId、连接配置已删除、或该连接本就不在已连接集合中时
   * 直接返回，既不抛异常也不重复弹提示（后端可能对同一次断开重复发送事件）。
   *
   * 迟到事件保护：事件通道（web 端 SSE 尤其）可能有缓冲，事件可能在连接已经重新建立之后
   * 才到达；此时它描述的是上一个会话，直接忽略。否则会把刚建好的新会话一并断掉，并弹出
   * 误导性的「已空闲断开」提示。缺少 `closedAtMs`（旧后端）时退回原行为。
   */
  async function handleConnectionIdleClosed(payload: ConnectionIdleClosedEvent): Promise<void> {
    const connectionId = payload?.connectionId;
    if (!connectionId) return;
    // 已不在已连接集合（用户已手动断开，或此前已处理过该事件）时忽略，避免重复 toast。
    if (!connectedIds.value.has(connectionId)) return;
    const closedAtMs = Number(payload.closedAtMs);
    const connectedAtMs = connectionConnectedAtMs.get(connectionId);
    if (Number.isFinite(closedAtMs) && connectedAtMs !== undefined && connectedAtMs > closedAtMs) return;
    const config = getConfig(connectionId);
    if (!config) return;
    await disconnect(connectionId, { skipTabHandling: true, markClosedByUser: false });
    const seconds = config.idle_disconnect_secs ?? 0;
    useToast().toast(i18n.global.t("connection.idleDisconnectToast", { name: config.name || connectionId, seconds }), 5000);
  }

  /**
   * 断开连接。
   *
   * `options.skipTabHandling` 用于「删除连接」流程：删除时页签已按
   * `deleteConnectionTabHandlingMode` 处理过，这里只做会话清理，不能再套用
   * `disconnectTabHandlingMode`，否则会把刚保留下来的 SQL 页签又关掉。
   *
   * `options.markClosedByUser` 默认 true：这里的调用方基本上都是用户在侧栏按下
   * 「关闭连接」。系统侧释放（插件页签关闭后回收连接、改密码后的退役、删除连接）必须
   * 传 false，否则后续用户重新打开那个页签时会因为标记而连不上（见 `userClosedConnectionIds`）。
   */
  async function disconnect(connectionId: string, options: { skipTabHandling?: boolean; markClosedByUser?: boolean; expectedConfigFingerprint?: string } = {}) {
    const isExpectedConfigCurrent = () => {
      const config = getConfig(connectionId);
      return !options.expectedConfigFingerprint || (!!config && connectionConfigFingerprint(config) === options.expectedConfigFingerprint);
    };
    if (!isExpectedConfigCurrent()) return;
    const metadataDrain = cancelSchemaDiffTasksForConnection(connectionId, new Error(i18n.global.t("schemaDiff.connectionDisconnected")));
    const stateRevision = bumpConnectionStateRevision(connectionId);
    // 先写标记再清理：清理过程中存活下来的页签（未保存草稿、keep-tabs 模式）一旦被
    // 重新挂载，也不该在这一刻把连接连回来。
    if (options.markClosedByUser !== false) {
      markConnectionClosedByUser(connectionId);
      clearAutomaticReconnectCooldown(connectionId);
    }
    const shouldRemoveOneTimeConnection = getConfig(connectionId)?.one_time === true;
    const shouldRetireCredential = options.markClosedByUser !== false && getConfig(connectionId)?.save_password === false;
    if (!shouldRetireCredential && hasSqlServerActivityTraceForConnection(connectionId)) {
      await disposeSqlServerActivityTracesForConnection(connectionId);
      if (!isExpectedConfigCurrent()) return;
    }
    const beforeDisconnect = shouldRetireCredential
      ? async () => {
          await retireSessionCredentialIfPresent(connectionId);
          if (hasSqlServerActivityTraceForConnection(connectionId)) await disposeSqlServerActivityTracesForConnection(connectionId);
        }
      : undefined;
    const disconnectRequest = startDisconnectRequest(connectionId, metadataDrain, options.expectedConfigFingerprint, beforeDisconnect);
    cancelLocalConnectionAttempt(connectionId);

    connectedIds.value.delete(connectionId);
    clearEtcdAccessCapabilities(connectionId);
    clearSidebarStorageCaches(connectionId);
    clearPrimaryVisibleObjectNames(connectionId);
    clearSidebarNacosNamespaceSearchQuery?.(connectionId);
    forgetPagedTreeLists(connectionId);
    clearConnectionIdentifierQuote(connectionId);
    forgetSuccessfulLocalConnectionAttempt(connectionId);
    clearConnectionPoolState(connectionId);
    const node = findConnectionNode(connectionId);
    if (node) {
      node.isLoading = false;
      node.isExpanded = false;
      node.children = [];
    }
    clearConnectionRootMetadataLoad(connectionId);
    // A reconnect is a metadata freshness boundary: drop the persisted DDL /
    // object-metadata snapshots too, otherwise another session's DDL survives
    // until their 24h TTL. The tree snapshot below is kept only for rendering
    // names before the remote refresh.
    await invalidateObjectDdlCache({ connectionId });
    clearMetadataRuntimeCacheForConnection(connectionId);
    // Disconnecting only tears down the live session. Keep the schema snapshot so
    // reconnecting can render databases and table names before the remote refresh.
    clearLoadedChildrenCache(connectionId, { deletePersisted: false });
    if (activeConnectionId.value === connectionId) {
      activeConnectionId.value = null;
    }
    invalidateCompletionCache(connectionId, undefined, { preservePersisted: true });
    invalidateObjectBrowserRowsCache({ connectionId });
    await invalidateSidebarTableSearchIndexesForConnection(connectionId, { preservePersisted: true });
    if (!isExpectedConfigCurrent()) return;
    const { useQueryStore } = await import("@/stores/queryStore");
    if (!isExpectedConfigCurrent()) return;
    const queryStore = useQueryStore();
    // 断开连接是明确的元数据新鲜度边界：数据标签页保留展示/编辑状态，但
    // 其 tableMeta 不得再被视为 warm cache（issue #6623——reconnect 后重开
    // 同表必须重新拉取结构）。completion/object-browser 缓存上面已清；
    // 这里再走统一 helper，bump 连接代次并清 data-tab freshness。
    invalidateConnectionMetadataLifetime(connectionId);
    if (!options.skipTabHandling) {
      switch (settingsStore.editorSettings.disconnectTabHandlingMode) {
        case "close-tabs":
          queryStore.closeConnectionTabs(connectionId);
          break;
        case "keep-tabs-clear-results":
          queryStore.releaseConnectionTabs(connectionId);
          break;
        case "keep-tabs-keep-results":
          queryStore.rollbackConnectionTransactions(connectionId);
          break;
      }
    }
    if (!isExpectedConfigCurrent()) return;
    // Tab handling is synchronous in memory, but persistence is debounced. Flush
    // the scoped tab state before disconnect returns so a quick reconnect/restart
    // cannot restore tabs that the selected policy already removed.
    await queryStore.flushPendingPersist().catch(() => undefined);
    if (!isExpectedConfigCurrent()) return;
    await disconnectRequest;
    if (isCurrentConnectionStateRevision(connectionId, stateRevision)) {
      clearConnectionError(connectionId);
      void notifyConnectionStateChanged({ connectionId, closedByUser: options.markClosedByUser !== false });
    }
    if (shouldRemoveOneTimeConnection && isCurrentConnectionStateRevision(connectionId, stateRevision)) {
      await removeConnection(connectionId);
    }
  }

  /**
   * "断开并忘记本次密码"：关闭连接池（保留其它已保存连接的凭据），并清除该
   * `save_password === false` 连接本次运行期的会话密码，使下一次连接必须重新输入。
   * 普通关闭已清除凭据时可安全重复；真实 API 错误仍向调用方传播。
   */
  async function disconnectAndForgetConnectionPassword(connectionId: string) {
    await disconnect(connectionId);
    if (getConfig(connectionId)?.save_password !== false) await retireSessionCredentialIfPresent(connectionId);
  }

  async function retirePasswordAfterChange(connectionId: string, expectedConfigFingerprint?: string): Promise<{ status: "retired"; fingerprint: string } | { status: "skipped" }> {
    const originalConfig = getConfig(connectionId);
    if (expectedConfigFingerprint && (!originalConfig || connectionConfigFingerprint(originalConfig) !== expectedConfigFingerprint)) return { status: "skipped" };
    passwordChangeReconnectRequired.set(connectionId, "retiring");
    connections.value = connections.value.map((config) => (config.id === connectionId ? { ...config, password: "", save_password: false } : config));
    const retiredConfigFingerprint = connectionConfigFingerprint(getConfig(connectionId)!);
    const isRetiredConfigCurrent = () => {
      const current = getConfig(connectionId);
      return !expectedConfigFingerprint || (!!current && connectionConfigFingerprint(current) === retiredConfigFingerprint);
    };
    const stopRetirementForChangedConfig = () => {
      if (passwordChangeReconnectRequired.get(connectionId) === "retiring") passwordChangeReconnectRequired.delete(connectionId);
      return { status: "skipped" as const };
    };
    // 改密码后的退役是系统侧断开：用户随后会显式重连，写"用户已关闭"标记只会让
    // 页签界面在重连期间多停一档空态。
    const results = await Promise.allSettled([disconnect(connectionId, { markClosedByUser: false, expectedConfigFingerprint: retiredConfigFingerprint }), persistConnections()]);
    if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
    try {
      const hasCredential = await api.sessionCredentialStatus(connectionId);
      if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
      if (hasCredential) {
        await api.forgetSessionCredential(connectionId);
        if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
      }
      if (results.some((result) => result.status === "rejected")) throw new Error();
      passwordChangeReconnectRequired.set(connectionId, "ready");
      setConnectionError(connectionId, i18n.global.t("userAdmin.passwordChangedReconnect"));
    } catch {
      if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
      setConnectionError(connectionId, i18n.global.t("userAdmin.passwordChangedCleanupFailed"));
      throw new Error(i18n.global.t("userAdmin.passwordChangedCleanupFailed"));
    }
    return { status: "retired", fingerprint: retiredConfigFingerprint };
  }

  function checkConnectedPool(connectionId: string, revision: number): Promise<boolean> {
    const pending = connectionHealthChecks.get(connectionId);
    if (pending?.revision === revision) return pending.promise;

    const promise = (async () => {
      const healthy = await checkConnectionHealthWithTimeout(connectionId).then(
        () => true,
        () => false,
      );
      // A late probe must not undo an explicit disconnect or a newer reconnect.
      if (!isCurrentConnectionStateRevision(connectionId, revision)) throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      if (healthy) {
        markConnectionHealthChecked(connectionId);
      } else {
        clearConnectionNodeLoading(connectionId);
        await invalidateObjectDdlCache({ connectionId });
        clearMetadataRuntimeCacheForConnection(connectionId);
        connectedIds.value.delete(connectionId);
        clearEtcdAccessCapabilities(connectionId);
        clearPrimaryVisibleObjectNames(connectionId);
        clearSidebarNacosNamespaceSearchQuery?.(connectionId);
        clearConnectionPoolState(connectionId);
        // A replacement pool must not reuse metadata from the dead pool (#6623).
        invalidateConnectionMetadataLifetime(connectionId);
      }
      return healthy;
    })().finally(() => {
      if (connectionHealthChecks.get(connectionId)?.promise === promise) connectionHealthChecks.delete(connectionId);
    });
    connectionHealthChecks.set(connectionId, { revision, promise });
    return promise;
  }

  /**
   * 确保连接可用。默认语义是"需要就建连"，用户主动入口（点侧栏连接、按 Run、打开表数据）
   * 保持该语义。
   *
   * `options.skipIfClosedByUser` 供**被动唤醒**使用：页签重新挂载/激活、工具栏与面板预取
   * 下拉选项、插件页签的 silent self-heal。用户刚在侧栏关掉的连接在这里直接抛
   * `CONNECTION_CLOSED_BY_USER_MESSAGE`，让调用方停在"连接已关闭"的空态，而不是把连接
   * 偷偷连回来（这是"关闭连接后连接又自己回来"这类报告的根因）。
   */
  async function ensureConnected(connectionId: string, options: { activate?: boolean; verifyHealth?: boolean; forceReconnect?: boolean; allowPasswordPrompt?: boolean; skipIfClosedByUser?: boolean; passive?: boolean; replaceSession?: boolean } = {}) {
    if (options.skipIfClosedByUser && isConnectionClosedByUser(connectionId)) throw new Error(CONNECTION_CLOSED_BY_USER_MESSAGE);
    if (passwordChangeReconnectRequired.has(connectionId)) throw new Error(i18n.global.t("userAdmin.passwordChangedReconnect"));
    if (!options.forceReconnect && connectedIds.value.has(connectionId)) {
      // Pure navigation can safely trust the existing connected state. Its
      // destination will perform the real API request, while blocking here on
      // a health probe makes an otherwise local tab switch take up to 5s.
      if (options.verifyHealth === false) return;
      if (hasRecentConnectionHealthCheck(connectionId)) return;
      const stateRevision = connectionStateRevision(connectionId);
      const healthy = await checkConnectedPool(connectionId, stateRevision);
      if (!isCurrentConnectionStateRevision(connectionId, stateRevision)) {
        // Another waiter may already be reconnecting after the shared failure.
        if (healthy || !connectInFlight.has(connectionId)) throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      }
      if (healthy) return;
      if (options.activate !== false && activeConnectionId.value === connectionId) activeConnectionId.value = null;
    }
    let config = getConfig(connectionId);
    if (!config) {
      await initFromDisk();
      config = getConfig(connectionId);
    }
    if (!config) {
      const error = new Error("Connection config not found");
      recordConnectionError(connectionId, error);
      throw error;
    }
    let expectedConfigFingerprint = connectionConfigFingerprint(config);
    if (getBlockingDisconnectInFlight(connectionId)) await waitForBlockingDisconnectInFlight(connectionId);
    if (passwordChangeReconnectRequired.has(connectionId)) throw new Error(i18n.global.t("userAdmin.passwordChangedReconnect"));
    const existingConnect = connectInFlight.get(connectionId);
    if (existingConnect) {
      await existingConnect;
      if (options.activate !== false) activeConnectionId.value = connectionId;
      return;
    }
    // 被动重连退避：故障后后台路径（面板轮询/自动刷新/页签恢复，调用方显式传 passive）
    // 在窗口内不再发起新的 connectDb。用户手动点击/显式重试永远不经过这里，不会被拦。
    // 第三方安全/零信任客户端会为每次新连接做一次授权检查并弹原生框，这一步把
    // “每个后台 tick 重连一次”收敛成少量失败，而不是一屏弹框。
    const effectivePassive = options.passive === true || isSidebarSearchLoad(connectionId);
    if (effectivePassive && !options.forceReconnect && automaticReconnectCooldownRemainingMs(config) > 0) {
      throw automaticReconnectCooldownError(connectionId);
    }
    const localAttempt = beginLocalConnectionAttempt(connectionId);
    let metadataRevision = connectionStateRevision(connectionId);
    let replacingSession = false;
    const connectPromise = (async () => {
      let rememberPassword = false;
      // Fast-path the common case (password saved or no password needed) so the
      // in-flight dedup above keeps its exact microtask cadence; only await the
      // interactive prompt when the connection actually needs a typed password.
      if (connectionNeedsPasswordPrompt(config) && (await pluginConnectionPasswordPromptNeeded(config)) && (isConnectionClosedByUser(connectionId) || !(await hasSessionCredential(connectionId)))) {
        if (options.allowPasswordPrompt === false) throw new Error(CONNECTION_PASSWORD_REQUIRED_MESSAGE);
        const prompted = await ensureConnectionPassword(config);
        config = prompted.config;
        rememberPassword = prompted.rememberPassword;
      }
      await beforeConnectHandler?.(config);
      if (config.db_type === "sqlserver") {
        await ensureSqlServerLegacyCompatibilityComponentInstalled(config);
      }
      ensureLocalConnectionAttemptActive(connectionId, localAttempt);
      if (options.replaceSession) {
        const { useQueryStore } = await import("@/stores/queryStore");
        await invalidateObjectDdlCache({ connectionId });
        ensureLocalConnectionAttemptActive(connectionId, localAttempt);
        // A user-triggered replacement discards the old session even if opening
        // the next one fails. Invalidate pending metadata and tab session handles
        // before the connect command replaces the backend pool.
        replacingSession = true;
        metadataRevision = bumpConnectionStateRevision(connectionId);
        markConnectionOffline(connectionId);
        clearEtcdAccessCapabilities(connectionId);
        clearSidebarStorageCaches(connectionId);
        clearPrimaryVisibleObjectNames(connectionId);
        clearSidebarNacosNamespaceSearchQuery?.(connectionId);
        clearConnectionIdentifierQuote(connectionId);
        forgetPagedTreeLists(connectionId);
        clearMetadataRuntimeCacheForConnection(connectionId);
        clearLoadedChildrenCache(connectionId, { deletePersisted: false });
        invalidateCompletionCache(connectionId, undefined, { preservePersisted: true });
        invalidateObjectBrowserRowsCache({ connectionId });
        invalidateConnectionMetadataLifetime(connectionId);
        useQueryStore().clearReplacedConnectionTransactions(connectionId);
      }
      const connection = await connectDbWithPasswordRetry(config, localAttempt, rememberPassword);
      config = connection.config;
      rememberPassword = connection.overrideRememberPassword ? connection.rememberPassword : rememberPassword || connection.rememberPassword;
      const id = connection.id;
      const isCurrentMetadata = () => isCurrentConnectionStateRevision(connectionId, metadataRevision) && (isCurrentLocalConnectionAttempt(connectionId, localAttempt) || (successfulLocalConnectionAttempts.get(connectionId) === localAttempt && connectedIds.value.has(connectionId)));
      await ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId, localAttempt, id);
      await syncMongoLegacyDriverFallback(connectionId, config);
      await ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId, localAttempt, id);
      expectedConfigFingerprint = applyOracleConnectMode(connectionId, connection.oracleConnectVariant, expectedConfigFingerprint);
      const refreshMetadataBeforeReady = config.db_type === "kingbase" || (config.db_type === "gaussdb" && gaussdbConnectionMode(config) === "dws");
      if (config.db_type !== "plugin" && refreshMetadataBeforeReady) {
        // Refresh mode/version before reconnect completion, never infer mode from version.
        await refreshConnectedDatabaseInfo(connectionId, config, expectedConfigFingerprint, isCurrentMetadata);
        await ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId, localAttempt, id);
      }
      markConnectionConnected(connectionId);
      // 任何路径真的连上之后，"用户已关闭"标记就不能再拦后续的被动唤醒。
      clearConnectionClosedByUser(connectionId);
      if (config.db_type !== "plugin") {
        await refreshConnectionIdentifierQuote(connectionId, config);
        ensureLocalConnectionAttemptActive(connectionId, localAttempt);
        void refreshConnectionDatabaseModes(connectionId, config);
      }
      markSuccessfulLocalConnectionAttempt(connectionId, localAttempt);
      markConnectionHealthChecked(connectionId);
      clearConnectionError(connectionId);
      let metadataConfigFingerprint = expectedConfigFingerprint;
      try {
        metadataConfigFingerprint = (await persistRememberedConnectionPassword(config, rememberPassword, expectedConfigFingerprint, localAttempt)) ?? expectedConfigFingerprint;
      } catch (error) {
        if (isCurrentLocalConnectionAttempt(connectionId, localAttempt)) setConnectionError(connectionId, i18n.global.t("connection.rememberPasswordSaveFailed", { message: connectionErrorMessage(error) }));
      }
      ensureLocalConnectionAttemptActive(connectionId, localAttempt);
      if (config.db_type !== "plugin" && !refreshMetadataBeforeReady) void refreshConnectedDatabaseInfo(connectionId, config, metadataConfigFingerprint, isCurrentMetadata);
    })();
    connectInFlight.set(connectionId, connectPromise);
    try {
      await connectPromise;
      ensureLocalConnectionAttemptActive(connectionId, localAttempt);
      clearAutomaticReconnectCooldown(connectionId);
      if (options.activate !== false) activeConnectionId.value = connectionId;
    } catch (e) {
      if (isCancelledLocalConnectionAttempt(connectionId, localAttempt)) {
        throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      }
      if (isCancelledConnectionAttempt(e)) {
        if (isCurrentLocalConnectionAttempt(connectionId, localAttempt)) clearConnectionError(connectionId);
        throw e;
      }
      if (isSupersededConnectionAttempt(e) && connectedIds.value.has(connectionId)) {
        return;
      }
      if (!isCurrentLocalConnectionAttempt(connectionId, localAttempt) || !isCurrentConnectionStateRevision(connectionId, metadataRevision)) throw e;
      // 后台搜索触发的重连失败只留一行提示，避免把完整驱动错误（如旧版 SQL Server 的 TLS 提示）
      // 记到连接节点上，也避免搜索每轮都重复报同一个错。
      if (isSidebarSearchLoad(connectionId) && !isSupersededConnectionAttempt(e)) recordSidebarSearchConnectionFailure(connectionId, e);
      else recordConnectionError(connectionId, e);
      if (replacingSession && isCurrentConnectionStateRevision(connectionId, metadataRevision)) {
        void notifyConnectionStateChanged({ connectionId });
      }
      // 任何非取消/非被取代的连接失败都记录被动重连退避/熔断，防止后台路径立刻补刀重试；
      // 用户主动点击入口不走被动冷却门禁，不会被拦。
      if (!isSupersededConnectionAttempt(e)) noteAutomaticReconnectFailure(config, e);
      clearConnectionNodeLoading(connectionId);
      throw e;
    } finally {
      if (connectInFlight.get(connectionId) === connectPromise) {
        connectInFlight.delete(connectionId);
      }
      finishLocalConnectionAttempt(connectionId, localAttempt);
    }
  }

  async function reconnectConnection(connectionId: string): Promise<void> {
    await ensureConnected(connectionId, { forceReconnect: true, activate: false, replaceSession: true });
  }

  function setBeforeConnectHandler(handler: BeforeConnectHandler | null) {
    beforeConnectHandler = handler;
  }

  return {
    ensureConnected,
    reconnectConnection,
    trackDisconnectRequest,
    clearConnectionNodeLoading,
    clearConnectionPoolState,
    resetConnectionAttemptsForConfigChange,
    isConnectionClosedByUser,
    clearConnectionClosedByUser,
    disconnect,
    pluginConnectionPasswordPromptNeeded,
    hasSessionCredential,
    startDisconnectRequest,
    hasRecentConnectionHealthCheck,
    markConnectionConnected,
    markConnectionHealthChecked,
    connectingIds,
    userClosedConnectionIds,
    connect,
    cancelConnecting,
    hasDisconnectInFlight,
    markConnectionOffline,
    handleConnectionLivenessMessage,
    handleConnectionIdleClosed,
    syncSharedConnectionState,
    disconnectAndForgetConnectionPassword,
    retirePasswordAfterChange,
    warmConnection,
    clearPoolWarmup,
    setBeforeConnectHandler,
  };
}
