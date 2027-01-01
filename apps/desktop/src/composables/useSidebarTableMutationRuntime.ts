import { computed, type Ref, type ShallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import type { DatabaseType, TreeNode } from "@/types/database";
import { supportsTableTruncate, supportsTableVacuum } from "@/lib/database/databaseCapabilities";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import {
  buildDropTableSql,
  dorisDropCatalog,
  buildEmptyTableSql,
  buildMysqlAutoIncrementSql,
  buildTruncateTableSql,
  buildMysqlTableMaintenanceSql,
  buildVacuumTableSql,
  summarizeMysqlTableMaintenanceResult,
  supportsDropTableCascade,
  supportsMysqlAutoIncrement,
  supportsMysqlTableMaintenance,
  supportsTruncateTableCascade,
  type MysqlAutoIncrementSqlOptions,
  type MysqlTableMaintenanceOperation,
  type TableAdminSqlOptions,
  type VacuumTableSqlOptions,
} from "@/lib/database/dbAdminSql";
import { isSqlServerLinkedNode } from "@/lib/database/sqlServerLinkedServers";
import { connectionTableSqlSchema } from "@/lib/database/jdbcDialect";
import { isQueryConnectionInterruption } from "@/lib/connection/connectionHealth";
import { isConnectionTimeoutErrorMessage, isQueryTimeoutErrorMessage } from "@/lib/sql/queryError";
import { uuid } from "@/lib/common/utils";
import * as api from "@/lib/backend/api";
import { GENERIC_TRANSPORT_FAILURE_MESSAGE, LEGACY_BACKEND_ERROR_CODE, normalizeBackendError, type BackendError } from "@/lib/backend/errorUtils";
import { recordTableMutationHistory, type TableMutationHistoryStore } from "@/lib/history/tableMutationHistory";
import { createSidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import { canPrepareSidebarTableMutation, collectSidebarTablePartitionScope } from "@/lib/sidebar/sidebarDangerDialog";
import {
  pendingSidebarTableMutations,
  sidebarDangerTarget,
  sidebarDangerRunningExecutionId,
  sidebarDangerRunningCancel,
  sidebarDangerRunningDismiss,
  showDropTableConfirm,
  showEmptyTableConfirm,
  showMysqlAutoIncrementConfirm,
  showTruncateTableConfirm,
  showVacuumTableConfirm,
  dropTablePreviewSql,
  dropTableCascade,
  emptyTablePreviewSql,
  mysqlAutoIncrementPreviewKey,
  mysqlAutoIncrementPreviewSql,
  mysqlAutoIncrementValue,
  truncateTablePreviewSql,
  truncateTableCascade,
  vacuumTableFull,
  vacuumTableAnalyze,
  vacuumTablePreviewSql,
  vacuumTablePreviewKey,
  vacuumTableExecuting,
} from "@/components/sidebar/sidebarTreeDialogState";

// The preview refs are shared across sidebar hosts and also supply the SQL
// for confirmation. An older request must never overwrite a newer table's SQL.
let latestTablePreview = 0;

async function refreshTablePreview(preview: Ref<string>, build: () => Promise<string>) {
  const request = ++latestTablePreview;
  preview.value = "";
  const sql = await build().catch(() => "");
  if (request === latestTablePreview) preview.value = sql;
}

interface SidebarTableMutationRuntimeOptions {
  activeNode: ShallowRef<TreeNode>;
  releaseActiveNodeReference: (nodeIds: readonly string[]) => void;
  connectionStore: ReturnType<typeof useConnectionStore>;
  currentDatabaseType: () => DatabaseType | undefined;
  databaseTypeForNode: (node: TreeNode) => DatabaseType | undefined;
  executeWithProductionGuard: (node: Pick<TreeNode, "connectionId" | "database" | "schema">, sql: string, options?: { database?: string; schema?: string; catalog?: string; executionId?: string; isCancelledBeforeDispatch?: () => boolean; markDispatched?: () => void }) => Promise<unknown>;
  closeDroppedTableObjectTabsForNode: (node: TreeNode, options?: { skipPendingChanges?: boolean }) => void;
  refreshMutatedTableDataTabsForNode: (node: TreeNode, options?: { skipPendingChanges?: boolean }) => Promise<void>;
  historyStore?: TableMutationHistoryStore;
}

export function useSidebarTableMutationRuntime(options: SidebarTableMutationRuntimeOptions) {
  const { t } = useI18n();
  const { toast } = useToast();
  const { activeNode, connectionStore, currentDatabaseType, databaseTypeForNode } = options;

  const isTableNotView = computed(() => activeNode.value.type === "table" && !isSqlServerLinkedNode(activeNode.value));
  const supportsTruncate = computed(() => supportsTableTruncate(currentDatabaseType()));
  const supportsVacuum = computed(() => {
    const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
    return activeNode.value.type === "table" && !connectionIsEffectivelyReadOnly(config) && supportsTableVacuum(currentDatabaseType());
  });
  const supportsMysqlTableMaintenanceAction = computed(() => {
    const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
    return isTableNotView.value && !connectionIsEffectivelyReadOnly(config) && supportsMysqlTableMaintenance(config);
  });
  const canDropTableCascade = computed(() => activeNode.value.type === "table" && supportsDropTableCascade(currentDatabaseType()));
  const canTruncateTableCascade = computed(() => activeNode.value.type === "table" && supportsTruncateTableCascade(currentDatabaseType()));
  const supportsMysqlAutoIncrementAction = computed(() => activeNode.value.type === "table" && supportsMysqlAutoIncrement(activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined));

  function tableAdminSqlOptions(optionsOverride?: { cascade?: boolean }): TableAdminSqlOptions {
    const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
    const result: TableAdminSqlOptions = {
      databaseType: currentDatabaseType(),
      schema: connectionTableSqlSchema(config, activeNode.value.schema),
      tableName: activeNode.value.label,
      // Cloud Spanner's two dialects quote differently, so admin SQL needs the quote the connected
      // agent reported rather than the static per-type mapping.
      identifierQuote: connectionStore.connectionIdentifierQuote?.(activeNode.value.connectionId),
    };
    if (optionsOverride?.cascade) result.cascade = true;
    // PostgreSQL needs `DROP FOREIGN TABLE` for relkind = 'f' (#14717).
    if (activeNode.value.tableType?.toUpperCase() === "FOREIGN TABLE") result.foreignTable = true;
    return result;
  }

  function tableAdminSqlOptionsForNode(node: TreeNode, optionsOverride?: { cascade?: boolean }): TableAdminSqlOptions {
    const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
    const result: TableAdminSqlOptions = {
      databaseType: databaseTypeForNode(node),
      schema: connectionTableSqlSchema(config, node.schema),
      tableName: node.label,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    };
    if (optionsOverride?.cascade) result.cascade = true;
    // PostgreSQL needs `DROP FOREIGN TABLE` for relkind = 'f' (#14717).
    if (node.tableType?.toUpperCase() === "FOREIGN TABLE") result.foreignTable = true;
    return result;
  }

  function dropTableSqlOptions(): TableAdminSqlOptions {
    return tableAdminSqlOptions({ cascade: canDropTableCascade.value && dropTableCascade.value });
  }

  function truncateTableSqlOptions(): TableAdminSqlOptions {
    return tableAdminSqlOptions({ cascade: canTruncateTableCascade.value && truncateTableCascade.value });
  }

  function refreshDropTablePreviewSql() {
    return refreshTablePreview(dropTablePreviewSql, () => buildDropTableSql(dropTableSqlOptions(), activeNode.value));
  }

  function refreshEmptyTablePreviewSql() {
    return refreshTablePreview(emptyTablePreviewSql, () => buildEmptyTableSql(tableAdminSqlOptions()));
  }

  function refreshTruncateTablePreviewSql() {
    return refreshTablePreview(truncateTablePreviewSql, () => buildTruncateTableSql(truncateTableSqlOptions()));
  }

  function mysqlAutoIncrementSqlOptionsForNode(node: TreeNode): MysqlAutoIncrementSqlOptions {
    const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
    return {
      databaseType: config?.db_type ?? databaseTypeForNode(node) ?? "mysql",
      driverProfile: config?.driver_profile,
      schema: node.database || node.schema,
      tableName: node.label,
      value: mysqlAutoIncrementValue.value,
    };
  }

  function mysqlAutoIncrementPreviewKeyForNode(node: TreeNode, sqlOptions = mysqlAutoIncrementSqlOptionsForNode(node)): string {
    return JSON.stringify([node.id, node.connectionId, node.database, sqlOptions.databaseType, sqlOptions.driverProfile?.trim().toLowerCase() || "", sqlOptions.schema || "", sqlOptions.tableName, sqlOptions.value]);
  }

  async function refreshMysqlAutoIncrementPreviewSql() {
    const node = activeNode.value;
    const sqlOptions = mysqlAutoIncrementSqlOptionsForNode(node);
    const previewKey = mysqlAutoIncrementPreviewKeyForNode(node, sqlOptions);
    mysqlAutoIncrementPreviewSql.value = "";
    mysqlAutoIncrementPreviewKey.value = "";
    const sql = await buildMysqlAutoIncrementSql(sqlOptions).catch(() => "");
    if (previewKey !== mysqlAutoIncrementPreviewKeyForNode(activeNode.value)) return;
    mysqlAutoIncrementPreviewSql.value = sql;
    mysqlAutoIncrementPreviewKey.value = sql ? previewKey : "";
  }

  function mysqlAutoIncrement() {
    if (!canPrepareSidebarTableMutation(activeNode.value)) return;
    if (!supportsMysqlAutoIncrementAction.value) return;
    mysqlAutoIncrementValue.value = "1";
    mysqlAutoIncrementPreviewKey.value = "";
    void refreshMysqlAutoIncrementPreviewSql();
    showMysqlAutoIncrementConfirm.value = true;
  }

  async function confirmMysqlAutoIncrement() {
    const node = sidebarDangerTarget.value ?? activeNode.value;
    if (!node.connectionId || !node.database) return;
    try {
      const config = connectionStore.getConfig(node.connectionId);
      if (!supportsMysqlAutoIncrement(config)) throw new Error("Setting AUTO_INCREMENT is supported only for compatible MySQL-family connections.");
      await connectionStore.ensureConnected(node.connectionId);
      const sqlOptions = mysqlAutoIncrementSqlOptionsForNode(node);
      const previewKey = mysqlAutoIncrementPreviewKeyForNode(node, sqlOptions);
      const sql = mysqlAutoIncrementPreviewKey.value === previewKey && mysqlAutoIncrementPreviewSql.value ? mysqlAutoIncrementPreviewSql.value : await buildMysqlAutoIncrementSql(sqlOptions);
      await options.executeWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
      toast(t("contextMenu.mysqlAutoIncrementSuccess", { name: node.label, value: mysqlAutoIncrementValue.value }), 3000);
      await options.refreshMutatedTableDataTabsForNode(node);
    } catch (error: any) {
      toast(t("contextMenu.tableOperationFailed", { message: error?.message || String(error) }), { persistent: true });
    }
  }

  async function mysqlTableMaintenance(operation: MysqlTableMaintenanceOperation) {
    if (!supportsMysqlTableMaintenanceAction.value) return;
    const node = activeNode.value;
    if (!node.connectionId || !node.database) return;
    try {
      await connectionStore.ensureConnected(node.connectionId);
      const sql = buildMysqlTableMaintenanceSql(operation, node.label);
      const result = await options.executeWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
      if (result === undefined) return;
      const summary = summarizeMysqlTableMaintenanceResult(result as Parameters<typeof summarizeMysqlTableMaintenanceResult>[0]);
      if (!summary.ok) {
        toast(t("contextMenu.tableOperationFailed", { message: summary.message }), { persistent: true });
        return;
      }
      toast(t(`contextMenu.mysqlTableMaintenance.${operation}Success`, { name: node.label, message: summary.message }), 3000);
    } catch (error: any) {
      toast(t("contextMenu.tableOperationFailed", { message: error?.message || String(error) }), { persistent: true });
    }
  }

  function vacuumTableSqlOptions(node: TreeNode, full = vacuumTableFull.value, analyze = vacuumTableAnalyze.value): VacuumTableSqlOptions {
    return {
      databaseType: databaseTypeForNode(node),
      schema: node.schema,
      tableName: node.label,
      full,
      analyze,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    };
  }

  function vacuumTablePreviewKeyForNode(node: TreeNode, full = vacuumTableFull.value, analyze = vacuumTableAnalyze.value): string {
    return JSON.stringify([node.id, databaseTypeForNode(node), node.schema || "", node.label, full, analyze]);
  }

  async function refreshVacuumTablePreviewSql() {
    const node = sidebarDangerTarget.value ?? activeNode.value;
    const full = vacuumTableFull.value;
    const analyze = vacuumTableAnalyze.value;
    const previewKey = vacuumTablePreviewKeyForNode(node, full, analyze);
    vacuumTablePreviewSql.value = "";
    vacuumTablePreviewKey.value = "";
    const sql = await buildVacuumTableSql(vacuumTableSqlOptions(node, full, analyze)).catch(() => "");
    const currentNode = sidebarDangerTarget.value ?? activeNode.value;
    if (previewKey !== vacuumTablePreviewKeyForNode(currentNode)) return;
    vacuumTablePreviewSql.value = sql;
    vacuumTablePreviewKey.value = sql ? previewKey : "";
  }

  function vacuumTable() {
    if (!canPrepareSidebarTableMutation(activeNode.value)) return;
    if (!supportsVacuum.value) return;
    vacuumTableFull.value = false;
    vacuumTableAnalyze.value = false;
    vacuumTablePreviewSql.value = "";
    vacuumTablePreviewKey.value = "";
    void refreshVacuumTablePreviewSql();
    showVacuumTableConfirm.value = true;
  }

  async function confirmVacuumTable(): Promise<boolean> {
    const node = sidebarDangerTarget.value ?? activeNode.value;
    if (!node.connectionId || node.database == null) return false;
    vacuumTableExecuting.value = true;
    try {
      await connectionStore.ensureConnected(node.connectionId);
      const optionsForNode = vacuumTableSqlOptions(node, vacuumTableFull.value, vacuumTableAnalyze.value);
      const previewKey = vacuumTablePreviewKeyForNode(node);
      const sql = vacuumTablePreviewKey.value === previewKey && vacuumTablePreviewSql.value ? vacuumTablePreviewSql.value : await buildVacuumTableSql(optionsForNode);
      const executed = await options.executeWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
      if (executed === undefined) return false;
      toast(t("contextMenu.vacuumTableSuccess", { name: node.label }), 3000);
      return true;
    } catch (error: any) {
      toast(t("contextMenu.tableOperationFailed", { message: error?.message || String(error) }), { persistent: true });
      return false;
    } finally {
      vacuumTableExecuting.value = false;
    }
  }

  async function refreshVacuumPreviewForOptions() {
    await refreshVacuumTablePreviewSql();
  }

  function dropTable() {
    if (!canPrepareSidebarTableMutation(activeNode.value)) return;
    dropTableCascade.value = false;
    void refreshDropTablePreviewSql();
    showDropTableConfirm.value = true;
  }

  async function refreshTableList(node: TreeNode) {
    if (!node.connectionId || !node.database) return;
    await connectionStore.refreshObjectListTreeNode(node.connectionId, node.database, node.schema);
  }

  // Bounded, undelayed retry: register_task on the backend runs as the very
  // first statement of the execute_query command, so if cancelQuery races a
  // just-dispatched execution, a couple of retries are enough for the
  // registration to land — no artificial delay needed.
  const CANCEL_QUERY_MAX_ATTEMPTS = 5;
  // Overall cap on the whole retry sequence, mirroring queryStore.ts's
  // withCancelQueryTimeout/CANCEL_QUERY_TIMEOUT_MS for the main editor. If
  // api.cancelQuery itself hangs (e.g. a wedged connection), the retry loop
  // alone would never settle, which would permanently disable every future
  // danger dialog's Cancel Query button (sidebarDangerDialogCancelling is a
  // shared singleton — see ConnectionTree.vue).
  const CANCEL_QUERY_OVERALL_TIMEOUT_MS = 10_000;
  // Each attempt gets an even share of the overall budget, so a single hung
  // api.cancelQuery call can't block the remaining retries — it can only
  // ever stop *waiting* on that attempt, not actually abort it (neither
  // backend transport plumbs an AbortSignal through cancelQuery).
  const CANCEL_QUERY_PER_ATTEMPT_TIMEOUT_MS = Math.floor(CANCEL_QUERY_OVERALL_TIMEOUT_MS / CANCEL_QUERY_MAX_ATTEMPTS);

  async function confirmCancelWithRetry(executionId: string): Promise<boolean> {
    // Once an attempt's own per-attempt timeout elapses, the loop below
    // moves on to firing the next attempt without waiting for it — but it
    // must keep observing that attempt's eventual result instead of just
    // dropping the promise. A retry fired after the timeout hits the
    // backend *after* it already removed the execution id on a first
    // attempt that merely answered late, so every subsequent retry can only
    // ever return false; discarding the first attempt's own (eventually
    // `true`) result would make the whole call report an unconfirmed
    // cancel even though the backend did cancel it.
    let confirmed = false;
    let settledAttempts = 0;
    let totalAttempts = 0;
    let notifyNextSettle: (() => void) | undefined;

    function trackAttempt(attemptPromise: Promise<boolean>) {
      totalAttempts += 1;
      void attemptPromise.then((result) => {
        settledAttempts += 1;
        if (result) confirmed = true;
        notifyNextSettle?.();
      });
    }

    for (let attempt = 0; attempt < CANCEL_QUERY_MAX_ATTEMPTS && !confirmed; attempt++) {
      trackAttempt(api.cancelQuery(executionId).catch(() => false));
      await new Promise<void>((resolve) => {
        const timeoutId = setTimeout(resolve, CANCEL_QUERY_PER_ATTEMPT_TIMEOUT_MS);
        notifyNextSettle = () => {
          clearTimeout(timeoutId);
          resolve();
        };
      });
    }

    // All attempts have been fired; wait for any still-outstanding ones so
    // a slow-but-successful cancel is not lost just because it settled
    // after its own attempt's pacing timeout.
    while (!confirmed && settledAttempts < totalAttempts) {
      await new Promise<void>((resolve) => {
        notifyNextSettle = resolve;
      });
    }

    return confirmed;
  }

  // Races the retry loop against a UI-facing deadline, but also returns the
  // retry loop's own promise so a caller can keep observing it after the
  // race settles — otherwise a retry that is still running when the timeout
  // wins would have its eventual result silently discarded.
  function confirmCancelWithRetryAndTimeout(executionId: string): { confirmedWithinTimeout: Promise<boolean>; retryPromise: Promise<boolean> } {
    const retryPromise = confirmCancelWithRetry(executionId);
    let timeoutId: ReturnType<typeof setTimeout>;
    const timeout = new Promise<boolean>((resolve) => {
      timeoutId = setTimeout(() => resolve(false), CANCEL_QUERY_OVERALL_TIMEOUT_MS);
    });
    // Once the retry loop itself settles, the timeout has nothing left to
    // race against — clear it instead of leaving it to fire (and resolve an
    // already-settled promise) up to CANCEL_QUERY_OVERALL_TIMEOUT_MS later.
    void retryPromise.finally(() => clearTimeout(timeoutId));
    return { confirmedWithinTimeout: Promise.race([retryPromise, timeout]), retryPromise };
  }

  const DANGER_OPERATION_CANCELLED_BEFORE_DISPATCH_MESSAGE = "Operation cancelled before it was sent to the database.";
  const INDETERMINATE_WRITE_ERROR_KEYS = new Set(["backendErrors.jdbc.operationTimedOut", "backendErrors.jdbc.operationCanceled", "backendErrors.jdbc.connectionInterrupted", "backendErrors.jdbc.runtimeReplaced", "backendErrors.jdbc.protocolFailed", "backendErrors.jdbc.contractInvalid"]);
  const LEGACY_ENVELOPE_ERROR_CODES = new Set([LEGACY_BACKEND_ERROR_CODE, "DBX-JDBC-9001"]);
  const PRE_DISPATCH_CONNECTION_ERROR_RE = /\b(?:connection refused|connection not found|connection config not found|not connected|no route to host|failed to lookup address|name or service not known|dns error)\b/i;
  const TRANSPORT_FAILURE_ERROR_RE =
    /\b(?:failed to fetch|load failed|networkerror|network error|fetch failed|error sending request for url|error decoding response body|error reading a body from connection|connection closed before message completed|socket hang up|econnreset|epipe|etimedout|502 bad gateway|504 gateway timeout|transport error)\b|net::err_/i;
  const LEGACY_CANCEL_ERROR_RE = /\b(?:canceling|cancelling|canceled|cancelled)\b[\s\S]{0,60}\b(?:statement|query|operation|execution)\b|\b(?:statement|query|operation|execution)\b[\s\S]{0,60}\b(?:canceling|cancelling|canceled|cancelled|interrupted|aborted)\b|\buser requested cancel\b/i;

  function hasIndeterminateWriteOutcome(error: unknown, message: string, backendError: BackendError | undefined, neverStarted: boolean): boolean {
    if (neverStarted || backendError?.operationOutcome === "not_started") return false;
    if (backendError?.code === "DBX-JDBC-4001" || backendError?.diagnostics?.category === "sql") return false;
    if (isQueryTimeoutErrorMessage(message, backendError)) return true;
    if (backendError?.operationOutcome === "unknown" && INDETERMINATE_WRITE_ERROR_KEYS.has(backendError.messageKey)) return true;
    if (!isConnectionTimeoutErrorMessage(message, backendError) && !PRE_DISPATCH_CONNECTION_ERROR_RE.test(message)) {
      if (isQueryConnectionInterruption(error, backendError)) return true;
      if (error instanceof DOMException && error.name === "AbortError") return true;
      if (message === GENERIC_TRANSPORT_FAILURE_MESSAGE || TRANSPORT_FAILURE_ERROR_RE.test(message)) return true;
    }
    return (!backendError || LEGACY_ENVELOPE_ERROR_CODES.has(backendError.code)) && LEGACY_CANCEL_ERROR_RE.test(message);
  }

  interface DangerRunningExecution {
    executionId: string;
    isCancelledBeforeDispatch: () => boolean;
    markDispatched: () => void;
    markQueryCompleted: () => void;
    markReconciliationRequired: () => void;
    clearPendingMutation: () => void;
    wasDismissed: () => boolean;
    wasCancelled: () => boolean;
    cancelConfirmed: () => boolean;
    waitForCancelConfirmation: () => Promise<boolean>;
    markHandedOff: () => void;
  }

  function beginDangerRunningExecution(node: TreeNode): DangerRunningExecution {
    const executionId = uuid();
    const target = createSidebarActionTarget(node);
    const nodeLabel = node.label;
    let dispatched = false;
    let dispatchedPartitionScope: { ancestors: readonly ReturnType<typeof createSidebarActionTarget>[]; descendants: readonly ReturnType<typeof createSidebarActionTarget>[] } = { ancestors: [], descendants: [] };
    let dismissed = false;
    let cancelledByUser = false;
    let cancelConfirmedFlag = false;
    let cancelConfirmationPromise: Promise<boolean> | null = null;
    // Set once the owning confirm*Table() call has already given up waiting
    // (a client-observed timeout) and deferred final cleanup to a later
    // confirmed cancel — see markHandedOff below.
    let handedOff = false;

    // Dismissal releases only this dialog. The original query still owns
    // its result, history and tree updates, even after a new dialog opens.
    function dismiss() {
      if (sidebarDangerRunningExecutionId.value !== executionId) return;
      dismissed = true;
      toast(t("contextMenu.tableOperationOutcomeUnknown", { name: nodeLabel }), 6000);
      endDangerRunningExecution(executionId);
    }

    function dismissCompleted() {
      if (sidebarDangerRunningExecutionId.value !== executionId) return;
      dismissed = true;
      endDangerRunningExecution(executionId);
    }

    function finalizeConfirmedCancel() {
      cancelConfirmedFlag = true;
      // cancelQuery acknowledges a signal, not the outcome of a timed-out write.
      if (handedOff) dismiss();
    }

    sidebarDangerRunningExecutionId.value = executionId;
    sidebarDangerRunningCancel.value = async () => {
      cancelledByUser = true;
      // Nothing has reached the backend yet: the pending dispatch will see
      // isCancelledBeforeDispatch() and skip the network call entirely, so
      // this is already a confirmed cancellation.
      if (!dispatched) {
        finalizeConfirmedCancel();
        return;
      }
      if (!cancelConfirmationPromise) {
        cancelConfirmationPromise = (async () => {
          const { confirmedWithinTimeout, retryPromise } = confirmCancelWithRetryAndTimeout(executionId);
          // Do not discard the losing side of the race: if the retry loop is
          // still going when the UI timeout wins below and it later succeeds,
          // still finalize the confirmed cancel instead of dropping the result.
          void retryPromise.then((eventuallyConfirmed) => {
            if (eventuallyConfirmed) finalizeConfirmedCancel();
          });
          const confirmed = await confirmedWithinTimeout;
          if (confirmed) {
            finalizeConfirmedCancel();
          } else if (sidebarDangerRunningExecutionId.value === executionId) {
            // The confirmation window elapsed with no answer from the database.
            // The operation may genuinely still be running server-side, so leave
            // sidebarDangerRunningExecutionId / the running-execution state
            // intact — the user can retry Cancel or just wait for it to settle
            // — but don't leave the Cancel button silently usable again with
            // zero explanation of what happened.
            //
            // Only surface this if the execution is still the one being tracked:
            // by the time this arrives, confirmDropTable/confirmEmptyTable/
            // confirmTruncateTable may have already resolved (success or an
            // unrelated failure) and moved on, in which case this stale warning
            // would contradict the outcome the user already saw.
            toast(t("contextMenu.tableOperationCancelPending", { name: nodeLabel }), 6000);
          }
          return confirmed;
        })();
      }
      const currentConfirmation = cancelConfirmationPromise;
      try {
        await currentConfirmation;
      } finally {
        if (cancelConfirmationPromise === currentConfirmation) {
          cancelConfirmationPromise = null;
        }
      }
    };

    return {
      executionId,
      isCancelledBeforeDispatch: () => cancelledByUser && !dispatched,
      markDispatched: () => {
        dispatched = true;
        const scope = collectSidebarTablePartitionScope(target, connectionStore.treeNodes);
        dispatchedPartitionScope = {
          ancestors: scope.ancestors.map(createSidebarActionTarget),
          descendants: scope.descendants.map(createSidebarActionTarget),
        };
        pendingSidebarTableMutations.set(executionId, { target, ...dispatchedPartitionScope, phase: "running" });
        // Keep setup and the production-safety prompt guarded until dispatch.
        if (sidebarDangerRunningExecutionId.value === executionId) sidebarDangerRunningDismiss.value = dismiss;
      },
      markQueryCompleted: () => {
        pendingSidebarTableMutations.delete(executionId);
        // Once the database query itself has completed, closing during post-query
        // work (history recording / grid refresh) must never report an unknown outcome.
        if (sidebarDangerRunningExecutionId.value === executionId) {
          sidebarDangerRunningCancel.value = null;
          sidebarDangerRunningDismiss.value = dismissCompleted;
        }
      },
      markReconciliationRequired: () => {
        // Indeterminate write outcomes (timeout, unknown cancellation, connection
        // interruption) may still be running server-side without a settlement callback;
        // retain an explicit reconciliation guard instead of dropping protection or deadlocking.
        if (dispatched) pendingSidebarTableMutations.set(executionId, { target, ...dispatchedPartitionScope, phase: "reconcile" });
      },
      clearPendingMutation: () => {
        pendingSidebarTableMutations.delete(executionId);
      },
      wasDismissed: () => dismissed,
      wasCancelled: () => cancelledByUser,
      cancelConfirmed: () => cancelConfirmedFlag,
      waitForCancelConfirmation: () => cancelConfirmationPromise ?? Promise.resolve(cancelConfirmedFlag),
      markHandedOff: () => {
        handedOff = true;
        // A cancel acknowledgement may have arrived while saving history.
        if (cancelConfirmedFlag) dismiss();
      },
    };
  }

  function endDangerRunningExecution(executionId: string) {
    if (sidebarDangerRunningExecutionId.value !== executionId) return;
    sidebarDangerRunningExecutionId.value = "";
    sidebarDangerRunningCancel.value = null;
    sidebarDangerRunningDismiss.value = null;
  }

  function toastDangerOperationError(name: string, message: string, options: { wasCancelled: boolean; cancelAcknowledged: boolean; neverStarted: boolean; backendError?: BackendError }) {
    const { wasCancelled, cancelAcknowledged, neverStarted, backendError } = options;
    if (cancelAcknowledged && neverStarted) {
      toast(t("contextMenu.tableOperationCancelled", { name }), 3000);
    } else if (wasCancelled && cancelAcknowledged) {
      toast(t("contextMenu.tableOperationOutcomeUnknown", { name }), 6000);
    } else if (wasCancelled) {
      toast(t("contextMenu.tableOperationCancelUnconfirmed", { name, message }), { persistent: true });
    } else if (isQueryTimeoutErrorMessage(message, backendError)) {
      toast(t("contextMenu.tableOperationTimedOut", { name, message }), { persistent: true });
    } else {
      toast(t("contextMenu.tableOperationFailed", { message }), { persistent: true });
    }
  }

  interface DangerOperationSuccessContext {
    dismissed: boolean;
  }

  interface DangerOperationConfig {
    node: TreeNode;
    catalog?: string;
    buildSql: () => string | Promise<string>;
    onSuccess: (node: TreeNode, context: DangerOperationSuccessContext) => void | Promise<void>;
    afterSuccess?: (node: TreeNode, context: DangerOperationSuccessContext) => void | Promise<void>;
  }

  async function runDangerOperation(config: DangerOperationConfig) {
    const { node, buildSql, onSuccess, afterSuccess } = config;
    if (!node.connectionId || node.database == null) return;
    const { executionId, isCancelledBeforeDispatch, markDispatched, markQueryCompleted, markReconciliationRequired, clearPendingMutation, wasDismissed, wasCancelled, cancelConfirmed, waitForCancelConfirmation, markHandedOff } = beginDangerRunningExecution(node);
    const start = Date.now();
    let executedSql = "";
    let executed: unknown;
    try {
      await connectionStore.ensureConnected(node.connectionId);
      const sql = await buildSql();
      executedSql = sql;
      if (isCancelledBeforeDispatch()) throw new Error(DANGER_OPERATION_CANCELLED_BEFORE_DISPATCH_MESSAGE);
      executed = await options.executeWithProductionGuard(node, sql, { database: node.database, schema: node.schema, ...(config.catalog ? { catalog: config.catalog } : {}), executionId, isCancelledBeforeDispatch, markDispatched });
    } catch (error: any) {
      const message = error?.message || String(error);
      const backendError = normalizeBackendError(error) ?? undefined;
      const timedOut = isQueryTimeoutErrorMessage(message, backendError);
      const cancellationWasRequested = wasCancelled();
      const cancellationWasConfirmed = cancelConfirmed() || (cancellationWasRequested && (await waitForCancelConfirmation()));
      const neverStarted = isCancelledBeforeDispatch() || backendError?.operationOutcome === "not_started";
      if (hasIndeterminateWriteOutcome(error, message, backendError, neverStarted)) {
        markReconciliationRequired();
      } else {
        clearPendingMutation();
      }
      if (executedSql && options.historyStore && !cancellationWasRequested && !cancellationWasConfirmed && !isCancelledBeforeDispatch()) {
        await recordTableMutationHistory(options.historyStore, {
          connectionId: node.connectionId,
          connectionName: connectionStore.getConfig(node.connectionId)?.name,
          database: node.database,
          sql: executedSql,
          elapsedMs: Date.now() - start,
          success: false,
          error: message,
          target: node.label,
        }).catch((err) => console.warn("[DBX] failed to record table mutation history", err));
      }
      toastDangerOperationError(node.label, message, {
        wasCancelled: cancellationWasRequested,
        cancelAcknowledged: cancellationWasConfirmed,
        neverStarted,
        backendError,
      });
      if (cancellationWasConfirmed || !sidebarDangerRunningDismiss.value || !timedOut) {
        endDangerRunningExecution(executionId);
      } else {
        markHandedOff();
      }
      return;
    }

    markQueryCompleted();
    if (executed === undefined) {
      // The user declined the production-safety confirmation: the SQL was
      // never sent, so this must not be reported as a successful operation.
      endDangerRunningExecution(executionId);
      return;
    }

    if (options.historyStore) {
      await recordTableMutationHistory(options.historyStore, {
        connectionId: node.connectionId,
        connectionName: connectionStore.getConfig(node.connectionId)?.name,
        database: node.database,
        sql: executedSql,
        elapsedMs: Date.now() - start,
        success: true,
        target: node.label,
      }).catch((err) => console.warn("[DBX] failed to record table mutation history", err));
    }

    await onSuccess(node, { dismissed: wasDismissed() });
    // Close the confirmation modal before post-mutation grid refreshes settle so
    // a slow refresh cannot trap the dialog or overwrite the success feedback.
    endDangerRunningExecution(executionId);
    if (afterSuccess) {
      try {
        await afterSuccess(node, { dismissed: wasDismissed() });
      } catch (err) {
        console.warn("[DBX] post-mutation refresh failed", err);
      }
    }
  }

  async function confirmDropTable() {
    const node = sidebarDangerTarget.value ?? activeNode.value;
    const catalog = dorisDropCatalog(databaseTypeForNode(node), node.catalog);
    await runDangerOperation({
      node,
      catalog,
      buildSql: () => {
        if (catalog === undefined && dropTablePreviewSql.value) return dropTablePreviewSql.value;
        return buildDropTableSql(tableAdminSqlOptionsForNode(node, { cascade: dropTableCascade.value && supportsDropTableCascade(databaseTypeForNode(node)) }), node);
      },
      onSuccess: (node, { dismissed }) => {
        toast(t("contextMenu.dropTableSuccess", { name: node.label }), 3000);
        if (dismissed) {
          options.closeDroppedTableObjectTabsForNode(node, { skipPendingChanges: true });
        } else {
          options.closeDroppedTableObjectTabsForNode(node);
        }
        connectionStore.removeTreeNode(node.id);
        options.releaseActiveNodeReference([node.id]);
      },
    });
  }

  function emptyTable() {
    if (!canPrepareSidebarTableMutation(activeNode.value)) return;
    void refreshEmptyTablePreviewSql();
    showEmptyTableConfirm.value = true;
  }

  async function confirmEmptyTable() {
    const node = sidebarDangerTarget.value ?? activeNode.value;
    await runDangerOperation({
      node,
      buildSql: () => emptyTablePreviewSql.value || buildEmptyTableSql(tableAdminSqlOptionsForNode(node)),
      onSuccess: (node) => {
        const messageKey = databaseTypeForNode(node) === "clickhouse" ? "contextMenu.emptyTableSubmitted" : "contextMenu.emptyTableSuccess";
        toast(t(messageKey, { name: node.label }), 3000);
      },
      afterSuccess: async (node) => {
        await options.refreshMutatedTableDataTabsForNode(node, { skipPendingChanges: true });
      },
    });
  }

  function truncateTable() {
    if (!canPrepareSidebarTableMutation(activeNode.value)) return;
    truncateTableCascade.value = false;
    void refreshTruncateTablePreviewSql();
    showTruncateTableConfirm.value = true;
  }

  async function confirmTruncateTable() {
    const node = sidebarDangerTarget.value ?? activeNode.value;
    await runDangerOperation({
      node,
      buildSql: () => truncateTablePreviewSql.value || buildTruncateTableSql(tableAdminSqlOptionsForNode(node, { cascade: truncateTableCascade.value && supportsTruncateTableCascade(databaseTypeForNode(node)) })),
      onSuccess: (node) => {
        toast(t("contextMenu.truncateTableSuccess", { name: node.label }), 3000);
      },
      afterSuccess: async (node) => {
        await options.refreshMutatedTableDataTabsForNode(node, { skipPendingChanges: true });
      },
    });
  }

  return {
    isTableNotView,
    supportsTruncate,
    supportsVacuum,
    canDropTableCascade,
    canTruncateTableCascade,
    supportsMysqlAutoIncrement: supportsMysqlAutoIncrementAction,
    supportsMysqlTableMaintenance: supportsMysqlTableMaintenanceAction,
    refreshDropTablePreviewSql,
    refreshTruncateTablePreviewSql,
    dropTable,
    refreshTableList,
    confirmDropTable,
    emptyTable,
    confirmEmptyTable,
    truncateTable,
    confirmTruncateTable,
    vacuumTable,
    refreshVacuumPreviewForOptions,
    confirmVacuumTable,
    mysqlAutoIncrement,
    refreshMysqlAutoIncrementPreviewSql,
    confirmMysqlAutoIncrement,
    mysqlTableMaintenance,
  };
}
