import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { translateBackendError } from "@/i18n/backend-errors";
import type { Ref } from "vue";
import type { QueryTab } from "@/types/database";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { usesProvenReadOnlyStickyTransactionState } from "@/lib/database/databaseFeatureSupport";
import { takeOnCommitDropTables } from "@/lib/sql/sessionTempTableLifecycle";
import { normalizeBackendError, formatError } from "@/lib/backend/errorUtils";
import i18n from "@/i18n";

interface ManualTransactionContext {
  tabs: Ref<QueryTab[]>;
  defaultAutoCommitForDbTypeWithSetting: (dbType?: string) => boolean;
  executeCurrentSql: (sql: string, options: { tabId: string }) => Promise<unknown>;
  flushTransactionIndexRefresh: (tab: QueryTab) => void;
  discardTransactionIndexRefresh: (tab: QueryTab) => void;
}

export function createManualTransactions({ tabs, defaultAutoCommitForDbTypeWithSetting, executeCurrentSql, flushTransactionIndexRefresh, discardTransactionIndexRefresh }: ManualTransactionContext) {
  const manualTransactionTargetEpochs = new WeakMap<QueryTab, number>();
  const pendingManualTransactionStarts = new WeakMap<QueryTab, { epoch: number; promise: Promise<string> }>();

  function manualTransactionTargetEpoch(tab: QueryTab): number {
    return manualTransactionTargetEpochs.get(tab) ?? 0;
  }

  function invalidateManualTransactionTarget(tab: QueryTab) {
    manualTransactionTargetEpochs.set(tab, manualTransactionTargetEpoch(tab) + 1);
  }

  const pendingSqlServerTransactionEnds = new WeakMap<QueryTab, Promise<void>>();

  function isSqlServerTransactionTab(tab: QueryTab): boolean {
    return tab.txnSessionId?.startsWith("sqlserver-txn-") === true || useConnectionStore().getConfig(tab.connectionId)?.db_type === "sqlserver";
  }

  function invalidateOnCommitDropTables(tab: QueryTab, kind: "commit" | "rollback" = "commit") {
    if (!tab.database) return;
    const connectionStore = useConnectionStore();
    for (const tableName of takeOnCommitDropTables(tab.connectionId, tab.id, kind)) {
      connectionStore.invalidateCompletionTableCache(tab.connectionId, tab.database, tableName, tab.schema);
    }
  }

  function reportSqlServerTransactionError(tab: QueryTab, error: unknown) {
    const backend = normalizeBackendError(error);
    const recoverable = backend?.code === "DBX-TXN-1003" || backend?.code === "DBX-TXN-1008";
    if (!recoverable) clearManualTransactionSession(tab);
    tab.txnStatus = recoverable ? (tab.txnSessionId ? "active" : undefined) : backend?.code === "DBX-TXN-1007" ? "unknown" : "lost";
    tab.txnNotice = translateBackendError(i18n.global.t, error);
    if (backend?.transactionOutcome === "rolled_back") tab.txnNotice += " " + i18n.global.t("toolbar.txnRollbackConfirmed");
    if (backend?.transactionOutcome === "committed") tab.txnNotice += " " + i18n.global.t("toolbar.txnCommitConfirmed");
  }

  async function ensureManualTransactionSession(id: string, database: string, schema?: string, catalog?: string): Promise<string> {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.mode !== "query" || tab.autoCommit !== false || !tab.connectionId) {
      throw new Error("Manual transaction mode is no longer active for this query tab");
    }
    const epoch = manualTransactionTargetEpoch(tab);
    const sqlserver = isSqlServerTransactionTab(tab);
    const ending = pendingSqlServerTransactionEnds.get(tab);
    if (ending) {
      await ending;
      // Never retry the original database/schema against a replacement tab or target.
      if (tabs.value.find((item) => item.id === id) !== tab || manualTransactionTargetEpoch(tab) !== epoch) {
        throw new Error("Query tab changed while waiting for the previous transaction");
      }
      return ensureManualTransactionSession(id, database, schema, catalog);
    }
    if (tab.txnSessionId) return tab.txnSessionId;
    const pending = pendingManualTransactionStarts.get(tab);
    if (pending?.epoch === epoch) return pending.promise;

    const connectionId = tab.connectionId;
    const originalDatabase = tab.database;
    const originalCatalog = tab.catalog;
    const originalSchema = tab.schema;
    if (sqlserver) {
      tab.txnStatus = "opening";
      if (!tab.txnIndependentConnectionExplained) {
        tab.txnNotice = i18n.global.t("toolbar.sqlserverIndependentTransaction");
        tab.txnIndependentConnectionExplained = true;
      }
    }
    const start = api
      .beginManualTransaction(connectionId, database, schema, catalog)
      .then(async (sessionId) => {
        if (tabs.value.find((item) => item.id === id) !== tab || tab.autoCommit !== false || manualTransactionTargetEpoch(tab) !== epoch || tab.connectionId !== connectionId || tab.database !== originalDatabase || tab.catalog !== originalCatalog || tab.schema !== originalSchema) {
          await api.rollbackManualTransaction(sessionId);
          throw new Error("Query tab changed while the manual transaction was starting");
        }
        tab.txnSessionId = sessionId;
        if (sqlserver) tab.txnStatus = "active";
        return sessionId;
      })
      .catch((error) => {
        if (sqlserver && tabs.value.find((item) => item.id === id) === tab && manualTransactionTargetEpoch(tab) === epoch) reportSqlServerTransactionError(tab, error);
        throw error;
      })
      .finally(() => {
        if (pendingManualTransactionStarts.get(tab)?.promise === start) pendingManualTransactionStarts.delete(tab);
      });
    pendingManualTransactionStarts.set(tab, { epoch, promise: start });
    return start;
  }

  function setAutoCommit(id: string, autoCommit: boolean) {
    const tab = tabs.value.find((t) => t.id === id);
    if (tab) {
      if (tab.autoCommit !== autoCommit) invalidateManualTransactionTarget(tab);
      const wasManual = tab.autoCommit === false;
      if (autoCommit && wasManual && isSqlServerTransactionTab(tab) && tab.txnSessionId) {
        const epoch = manualTransactionTargetEpoch(tab);
        void rollbackTransaction(id).then(() => {
          if (manualTransactionTargetEpoch(tab) !== epoch) return;
          if (!tab.txnSessionId && tab.txnStatus !== "lost" && tab.txnStatus !== "unknown") tab.autoCommit = true;
        });
        return;
      }
      tab.autoCommit = autoCommit;
      if (autoCommit && wasManual) {
        if (tab.txnSessionId) {
          const epoch = manualTransactionTargetEpoch(tab);
          void rollbackTransaction(id).catch((error) => {
            if (manualTransactionTargetEpoch(tab) === epoch && isSqlServerTransactionTab(tab)) reportSqlServerTransactionError(tab, error);
          });
        } else {
          clearManualTransactionSession(tab);
        }
      }
    }
  }

  function markManualTransactionDirty(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.txnSessionId) return;
    const dbType = effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId));
    if (usesProvenReadOnlyStickyTransactionState(dbType)) tab.txnPossiblyDirty = true;
  }

  /** Reset only the sticky proven-read-only dirty bit. Used when a session
   *  continues but the old dirty state must be discarded (e.g. idle-expiry
   *  recovery where the replacement session starts fresh). Full session cleanup
   *  goes through `clearManualTransactionSession`. */
  function clearTxnPossiblyDirty(tab: { txnPossiblyDirty?: boolean }) {
    if (tab.txnPossiblyDirty !== undefined) tab.txnPossiblyDirty = false;
  }

  /** Whether an expired manual transaction still owes the user the
   *  `toolbar.txnAutoRolledBack` notice.
   *
   *  Sticky proven-read-only dialects (Oracle / OceanBase-Oracle / MySQL /
   *  PostgreSQL) track whether the session ever ran a statement that is not
   *  proven read-only: `txnPossiblyDirty` stays unset while every batch was
   *  proven read-only, so an idle expiry discarded no uncommitted work and the
   *  session can be rebuilt silently (#9831). Dialects without that tracking
   *  cannot tell a clean session from a dirty one, so they keep the notice. */
  function manualTransactionRollbackNoticeRequired(tab: { txnPossiblyDirty?: boolean }, dbType?: string): boolean {
    if (!usesProvenReadOnlyStickyTransactionState(dbType)) return true;
    return tab.txnPossiblyDirty === true;
  }

  /** Auto-commit tabs mirror the backend's report of an open explicit
   *  transaction. The flag is dropped whenever the tab stops pointing at the
   *  connection that reported it (target switch, tab close), so a stale badge
   *  can never outlive the session it describes. */
  function clearAutoCommitOpenTransaction(tab: { autoCommitOpenTransaction?: boolean; autoCommitSessionTxnRolledBack?: boolean; autoCommitSessionTxnRolledBackNotified?: boolean }) {
    if (tab.autoCommitOpenTransaction !== undefined) tab.autoCommitOpenTransaction = false;
    tab.autoCommitSessionTxnRolledBack = undefined;
    tab.autoCommitSessionTxnRolledBackNotified = undefined;
  }

  /** Centralized manual-session cleanup. Clears every field tied to a manual
   *  transaction session exactly when that session is conclusively ended or
   *  discarded. Callers must not assign these fields individually. */
  function clearManualTransactionSession(tab: QueryTab) {
    tab.txnSessionId = undefined;
    tab.txnStatus = undefined;
    tab.txnAutoRolledBack = false;
    if (tab.txnPossiblyDirty !== undefined) tab.txnPossiblyDirty = false;
    discardTransactionIndexRefresh(tab);
  }

  /** Backend session was removed and rolled back after idle expiry: clear the
   *  sticky dirty state together with the session. A session proven read-only
   *  reports no lost work, so it gets no auto-rollback notice (#9831). */
  function markManualTransactionIdleExpired(tab: QueryTab) {
    const rollbackNoticeRequired = manualTransactionRollbackNoticeRequired(tab, effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId)));
    clearTxnPossiblyDirty(tab);
    tab.txnSessionId = undefined;
    tab.txnAutoRolledBack = rollbackNoticeRequired;
    discardTransactionIndexRefresh(tab);
  }

  /** An export observed the backend's idle-expiry error for the transaction it
   *  was reading through. Drop the dead session from its source tab so a retry
   *  stops sending the stale id. Returns false when no open tab owns it. */
  function noteExpiredManualTransaction(txnSessionId: string, error: unknown): boolean {
    const tab = tabs.value.find((item) => item.txnSessionId === txnSessionId);
    if (!tab) return false;
    if (isSqlServerTransactionTab(tab)) reportSqlServerTransactionError(tab, error);
    else markManualTransactionIdleExpired(tab);
    return true;
  }

  function rollbackTabTransaction(tab: QueryTab, options?: { resetAutoCommit?: boolean; resetAutoCommitDbType?: string }) {
    invalidateManualTransactionTarget(tab);
    if (tab.txnSessionId) void rollbackTransaction(tab.id);
    if (options?.resetAutoCommit) {
      // Callers switching a tab to another connection pass the target db type
      // explicitly: the tab still carries the previous connectionId at reset
      // time, and unbound file/saved-SQL tabs have none at all (which would
      // force auto-commit even when the default mode is manual, #8863).
      const dbType = options.resetAutoCommitDbType ?? useConnectionStore().getConfig(tab.connectionId)?.db_type;
      tab.autoCommit = defaultAutoCommitForDbTypeWithSetting(dbType);
    }
    clearTxnPossiblyDirty(tab);
    tab.txnAutoRolledBack = false;
    clearAutoCommitOpenTransaction(tab);
  }

  const pendingManualTransactionCommits = new WeakMap<QueryTab, { sessionId: string; promise: Promise<void> }>();

  async function commitTransaction(id: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    if (!tab.txnSessionId) {
      // Auto-commit tab (`Tx:A`) that keeps explicit user transactions: the
      // transaction lives on the tab's own connection, so COMMIT is an ordinary
      // statement on that connection.
      if (tab.autoCommitOpenTransaction) await executeCurrentSql("COMMIT", { tabId: tab.id });
      return;
    }
    if (isSqlServerTransactionTab(tab)) {
      if (tab.isExecuting || pendingSqlServerTransactionEnds.has(tab)) return;
      const sessionId = tab.txnSessionId;
      const epoch = manualTransactionTargetEpoch(tab);
      tab.txnStatus = "ending";
      const ending = (async () => {
        try {
          await api.commitManualTransaction(sessionId);
          if (tab.txnSessionId === sessionId) {
            flushTransactionIndexRefresh(tab);
            invalidateOnCommitDropTables(tab);
            clearManualTransactionSession(tab);
            if (manualTransactionTargetEpoch(tab) === epoch) tab.txnNotice = undefined;
          }
        } catch (error) {
          if (tab.txnSessionId === sessionId) {
            if (manualTransactionTargetEpoch(tab) === epoch) {
              reportSqlServerTransactionError(tab, error);
              if (!normalizeBackendError(error)) {
                tab.txnStatus = "unknown";
                tab.txnNotice = i18n.global.t("backendErrors.transaction.commitUnknown") + " " + formatError(error);
              }
            } else clearManualTransactionSession(tab);
          }
        } finally {
          pendingSqlServerTransactionEnds.delete(tab);
        }
      })();
      pendingSqlServerTransactionEnds.set(tab, ending);
      return ending;
    }
    const sessionId = tab.txnSessionId;
    const pending = pendingManualTransactionCommits.get(tab);
    if (pending?.sessionId === sessionId) return pending.promise;
    let resolveCommit!: () => void;
    let rejectCommit!: (error: unknown) => void;
    const committing = new Promise<void>((resolve, reject) => {
      resolveCommit = resolve;
      rejectCommit = reject;
    });
    const entry = { sessionId, promise: committing };
    pendingManualTransactionCommits.set(tab, entry);
    void (async () => {
      try {
        await api.commitManualTransaction(sessionId);
        if (tab.txnSessionId === sessionId) {
          flushTransactionIndexRefresh(tab);
          invalidateOnCommitDropTables(tab);
        }
      } finally {
        // A mode or target switch may have started a replacement transaction.
        if (tab.txnSessionId === sessionId) clearManualTransactionSession(tab);
        if (pendingManualTransactionCommits.get(tab) === entry) pendingManualTransactionCommits.delete(tab);
      }
    })().then(resolveCommit, rejectCommit);
    return committing;
  }

  async function rollbackTransaction(id: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    if (!tab.txnSessionId) {
      if (tab.autoCommitOpenTransaction) await executeCurrentSql("ROLLBACK", { tabId: tab.id });
      return;
    }
    if (isSqlServerTransactionTab(tab)) {
      const pending = pendingSqlServerTransactionEnds.get(tab);
      if (pending) return pending;
      const sessionId = tab.txnSessionId;
      const epoch = manualTransactionTargetEpoch(tab);
      tab.txnStatus = "ending";
      const ending = (async () => {
        try {
          if (tab.isExecuting && tab.executionId) {
            const cancellation = await api.cancelQueryAndWait(tab.executionId);
            if (tab.txnSessionId !== sessionId) return;
            if (!cancellation.terminal) {
              tab.txnStatus = "executing";
              tab.txnNotice = i18n.global.t("backendErrors.transaction.busy");
              return;
            }
          }
          if (tab.txnSessionId !== sessionId) return;
          await api.rollbackManualTransaction(sessionId);
          if (tab.txnSessionId === sessionId) {
            invalidateOnCommitDropTables(tab, "rollback");
            clearManualTransactionSession(tab);
            if (manualTransactionTargetEpoch(tab) === epoch) tab.txnNotice = undefined;
          }
        } catch (error) {
          if (tab.txnSessionId === sessionId) {
            if (manualTransactionTargetEpoch(tab) === epoch) reportSqlServerTransactionError(tab, error);
            else {
              clearManualTransactionSession(tab);
              tab.txnNotice = translateBackendError(i18n.global.t, error);
            }
          }
        } finally {
          pendingSqlServerTransactionEnds.delete(tab);
        }
      })();
      pendingSqlServerTransactionEnds.set(tab, ending);
      return ending;
    }
    const sessionId = tab.txnSessionId;
    // Remove the old session before the backend responds: a target switch may
    // start a new transaction while this rollback is still in flight.
    clearManualTransactionSession(tab);
    await api.rollbackManualTransaction(sessionId);
    invalidateOnCommitDropTables(tab, "rollback");
  }

  function pendingTransactionEnd(tab: QueryTab): Promise<void> | undefined {
    return pendingManualTransactionCommits.get(tab)?.promise ?? pendingSqlServerTransactionEnds.get(tab);
  }
  return {
    manualTransactionTargetEpoch,
    invalidateManualTransactionTarget,
    ensureManualTransactionSession,
    isSqlServerTransactionTab,
    reportSqlServerTransactionError,
    setAutoCommit,
    markManualTransactionDirty,
    clearTxnPossiblyDirty,
    manualTransactionRollbackNoticeRequired,
    clearAutoCommitOpenTransaction,
    clearManualTransactionSession,
    markManualTransactionIdleExpired,
    noteExpiredManualTransaction,
    rollbackTabTransaction,
    commitTransaction,
    rollbackTransaction,
    pendingTransactionEnd,
  };
}
