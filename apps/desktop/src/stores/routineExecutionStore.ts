import { defineStore } from "pinia";
import i18n from "@/i18n";
import { ref, onScopeDispose, shallowReactive } from "vue";
import * as backend from "@/lib/backend/api";
import { uuid } from "@/lib/common/utils";
import { formatError, normalizeBackendError } from "@/lib/backend/errorUtils";
import { parameterDraft, encodeRoutineParameters } from "@/lib/debug/plDebugParameters";
import type { PlDebugParam } from "@/lib/backend/pl-debug-tauri";
import type { PlRoutineInspectRequest, PlRoutineInspectResult, PlRoutineSnapshot } from "@/lib/backend/pl-routine";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import { productionContextForDatabase, productionDatabases } from "@/lib/database/productionSafety";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { QueryTab } from "@/types/database";

export type RoutineExecutionTarget = PlRoutineInspectRequest["target"] & { connectionId: string; database: string };
type Candidate = NonNullable<PlRoutineInspectResult["targetPreview"]>["candidates"][number];

export interface RoutineExecutionWorkspace {
  target: RoutineExecutionTarget;
  candidates: Candidate[];
  selectedIndex: string;
  canExecute: boolean;
  params: PlDebugParam[][];
  loading: boolean;
  phase: "ready" | "starting" | "running" | "stopping" | "closing" | "unknown";
  executionId?: string;
  transactionSessionId?: string;
  startedAt?: number;
  snapshot: PlRoutineSnapshot | null;
  error: string | null;
}

export interface RoutineCloseIntent {
  readonly id: string;
  readonly workspace: RoutineExecutionWorkspace;
  readonly tab: QueryTab | undefined;
  readonly connectionId: string | undefined;
  readonly database: string | undefined;
  readonly schema: string | undefined;
  readonly autoCommit: boolean | undefined;
  readonly attempt: symbol | undefined;
  readonly execution: string | undefined;
  readonly executionTransaction: string | undefined;
  readonly activeTransaction: string | undefined;
  readonly beginning: Readonly<{ promise: Promise<string> }> | undefined;
  readonly finishing: boolean;
}

function sameCloseIntent(left: RoutineCloseIntent, right: RoutineCloseIntent): boolean {
  return (
    left.id === right.id &&
    left.workspace === right.workspace &&
    left.tab === right.tab &&
    left.connectionId === right.connectionId &&
    left.database === right.database &&
    left.schema === right.schema &&
    left.autoCommit === right.autoCommit &&
    left.attempt === right.attempt &&
    left.execution === right.execution &&
    left.executionTransaction === right.executionTransaction &&
    left.activeTransaction === right.activeTransaction &&
    left.beginning === right.beginning &&
    left.finishing === right.finishing
  );
}

function signatureKey(candidate: Candidate) {
  const signature = candidate.signature;
  return JSON.stringify([signature.schema, signature.packageName, signature.objectName, signature.objectType, signature.objectId, signature.subprogramId, signature.arguments]);
}

function hasUnverifiedManualTransaction(tab: QueryTab | undefined): boolean {
  return !!tab?.txnSessionId && tab.txnStatus === "unknown";
}

export const useRoutineExecutionStore = defineStore("routine-execution", () => {
  const workspaces = ref<Record<string, RoutineExecutionWorkspace>>({});
  const polls = new Map<string, ReturnType<typeof setTimeout>>();
  const closes = shallowReactive(new Map<RoutineExecutionWorkspace, { intent: RoutineCloseIntent; promise: Promise<boolean> }>());
  const rollbackReceipts = new WeakMap<RoutineExecutionWorkspace, { executionId: string; sessionId: string }>();
  const attempts = new WeakMap<RoutineExecutionWorkspace, symbol>();
  const inspections = new Map<string, symbol>();
  let disposed = false;

  function isClosing(id: string): boolean {
    const workspace = workspaces.value[id];
    return !!workspace && closes.has(workspace);
  }

  function open(id: string, target: RoutineExecutionTarget) {
    if (!workspaces.value[id]) workspaces.value[id] = { target: { ...target }, candidates: [], selectedIndex: "", canExecute: false, params: [], loading: false, phase: "ready", snapshot: null, error: null };
    return workspaces.value[id]!;
  }

  async function inspect(id: string) {
    const workspace = workspaces.value[id];
    if (!workspace || closes.has(workspace) || workspace.phase !== "ready") return;
    const inspection = Symbol();
    inspections.set(id, inspection);
    workspace.loading = true;
    workspace.error = null;
    const { connectionId, database, ...target } = workspace.target;
    const query = useQueryStore();
    const tab = query.tabs.find((entry) => entry.id === id);
    const txnSessionId = tab?.txnSessionId;
    try {
      const result = await backend.plRoutineInspect({ connectionId, database, clientSessionId: id, target, ...(txnSessionId ? { txnSessionId } : {}) });
      if (workspaces.value[id] !== workspace || inspections.get(id) !== inspection || tab?.txnSessionId !== txnSessionId) return;
      if (result.transactionSessionEndReason && txnSessionId) {
        query.noteDiscardedRoutineTransaction(id, txnSessionId, result.transactionSessionEndReason);
        workspace.error = result.transactionSessionError ?? i18n.global.t("routineExecution.unknown");
        return;
      }
      const previous = workspace.candidates.map((candidate, index) => ({ key: signatureKey(candidate), params: workspace.params[index] }));
      const selected = workspace.selectedIndex === "" ? undefined : workspace.candidates[Number(workspace.selectedIndex)];
      const candidates = result.targetPreview?.candidates ?? [];
      workspace.params = candidates.map((candidate) => {
        const saved = previous.find((entry) => entry.key === signatureKey(candidate))?.params;
        return candidate.parameters.map((argument, index) => (saved?.[index] && saved[index]!.inputState !== "default" ? saved[index]! : parameterDraft(argument, candidate.signature)));
      });
      workspace.candidates = candidates;
      workspace.canExecute = result.capabilities.routineExecute === true;
      const index = selected ? candidates.findIndex((candidate) => signatureKey(candidate) === signatureKey(selected)) : -1;
      workspace.selectedIndex = index >= 0 ? String(index) : candidates.length === 1 ? "0" : "";
      if (!candidates.length) workspace.error = result.targetPreview?.message ?? i18n.global.t("routineExecution.signatureUnavailable");
    } catch (error) {
      if (workspaces.value[id] === workspace && inspections.get(id) === inspection) workspace.error = formatError(error);
    } finally {
      if (workspaces.value[id] === workspace && inspections.get(id) === inspection) {
        inspections.delete(id);
        workspace.loading = false;
      }
    }
  }

  function stopPolling(id: string) {
    clearTimeout(polls.get(id));
    polls.delete(id);
  }

  function publish(id: string, workspace: RoutineExecutionWorkspace, executionId: string, snapshot: PlRoutineSnapshot, originalTab: QueryTab | undefined) {
    if (workspaces.value[id] !== workspace || workspace.executionId !== executionId) return;
    if (snapshot.executionId !== executionId) throw new Error("The routine response does not belong to the original execution");
    if (workspace.snapshot?.state === "ended") return;
    workspace.snapshot = snapshot;
    workspace.error = null;
    const query = useQueryStore();
    const tab = query.tabs.find((entry) => entry.id === id);
    if (tab && tab === originalTab) {
      const transaction = workspace.transactionSessionId;
      if (transaction && tab.txnSessionId === transaction) {
        if (snapshot.executionOutcome !== "not_started" && snapshot.state === "ended") query.markManualTransactionDirty(id);
        if (snapshot.transactionSessionEnded) query.noteDiscardedRoutineTransaction(id, transaction, snapshot.transactionSessionEndReason);
      }
      tab.isExecuting = snapshot.state === "running";
    }
    if (!closes.has(workspace)) workspace.phase = snapshot.state === "ended" ? "ready" : snapshot.state === "running" ? (workspace.phase === "stopping" ? "stopping" : "running") : "unknown";
    if (snapshot.state === "ended") stopPolling(id);
  }

  async function refreshStatus(id: string, workspace: RoutineExecutionWorkspace, executionId: string) {
    const tab = useQueryStore().tabs.find((entry) => entry.id === id);
    const snapshot = await backend.plRoutineStatus(workspace.target.connectionId, executionId);
    publish(id, workspace, executionId, snapshot, tab);
    return snapshot;
  }

  function scheduleStatus(id: string, workspace: RoutineExecutionWorkspace, executionId: string) {
    if (disposed || workspaces.value[id] !== workspace || workspace.executionId !== executionId || closes.has(workspace)) return;
    stopPolling(id);
    // Pre-dispatch failures have no result pages to keep alive.
    if (workspace.snapshot?.state === "ended" && workspace.snapshot.executionOutcome === "not_started") return;
    const keepingResults = workspace.phase === "ready" && workspace.snapshot?.state === "ended";
    if (!keepingResults && !["running", "stopping", "unknown"].includes(workspace.phase)) return;
    polls.set(
      id,
      setTimeout(
        async () => {
          if (disposed || workspaces.value[id] !== workspace || workspace.executionId !== executionId) return;
          polls.delete(id);
          try {
            await refreshStatus(id, workspace, executionId);
            scheduleStatus(id, workspace, executionId);
          } catch (error) {
            if (workspaces.value[id] === workspace && workspace.executionId === executionId && workspace.snapshot && workspace.snapshot.state !== "ended") {
              if (!closes.has(workspace)) workspace.phase = "unknown";
              workspace.error = formatError(error);
            }
            scheduleStatus(id, workspace, executionId);
          }
        },
        keepingResults ? 60_000 : 1000,
      ),
    );
  }

  async function start(id: string) {
    const workspace = workspaces.value[id];
    if (!workspace || closes.has(workspace) || !workspace.canExecute || workspace.phase !== "ready" || workspace.loading) return;
    const query = useQueryStore();
    const tab = query.tabs.find((entry) => entry.id === id);
    if (hasUnverifiedManualTransaction(tab)) return;
    const candidate = workspace.selectedIndex === "" ? undefined : workspace.candidates[Number(workspace.selectedIndex)];
    if (!candidate || candidate.parameterTransport !== "implemented") return;
    const params = encodeRoutineParameters(workspace.params[Number(workspace.selectedIndex)] ?? [], candidate.signature.signatureVersion === 2);
    const { connectionId, database, ...target } = workspace.target;
    const frozen = JSON.parse(JSON.stringify({ ...target, params, targetSignature: candidate.signature }));
    // Confirmation and BEGIN can already own newer work before it has an execution ID.
    attempts.set(workspace, Symbol());
    workspace.phase = "starting";
    workspace.error = null;
    let dispatched = false;
    try {
      const connections = useConnectionStore();
      const currentScope = () => {
        const connection = connections.getConfig(connectionId);
        const owners = frozen.schema?.trim() ? [frozen.schema] : [connection?.default_schema, connection?.username];
        const scopes = [database, frozen.targetSignature.schema, ...owners];
        const guardDatabase = scopes.find((scope) => scope && productionContextForDatabase(connection, scope).active) ?? database;
        const fingerprint = JSON.stringify([scopes, connection?.id, connection?.read_only, connection?.is_production, productionDatabases(connection)]);
        return { connection, guardDatabase, fingerprint };
      };
      const scope = currentScope();
      const verifyScope = () => {
        if (currentScope().fingerprint !== scope.fingerprint) throw new Error("The production settings changed; confirm the current routine request");
      };
      await executeWithProductionContextGuard({
        connection: scope.connection,
        database: scope.guardDatabase,
        reviewText: `${candidate.signature.schema}.${candidate.signature.packageName ? `${candidate.signature.packageName}.` : ""}${candidate.signature.objectName}`,
        source: "PL/SQL execution",
        execute: async (productionConfirmed) => {
          if (workspaces.value[id] !== workspace || closes.has(workspace) || workspace.phase !== "starting" || query.tabs.find((entry) => entry.id === id) !== tab) return;
          if (hasUnverifiedManualTransaction(tab)) return;
          verifyScope();
          const txnSessionId = tab?.autoCommit === false ? await query.ensureManualTransactionSession(id, database, target.schema ?? undefined) : undefined;
          if (workspaces.value[id] !== workspace || closes.has(workspace) || workspace.phase !== "starting") return;
          if (txnSessionId) verifyScope();
          if (workspace.executionId) void backend.plRoutineReleaseResults(connectionId, workspace.executionId).catch((error) => console.warn("[DBX][routine:release-results]", error));
          const executionId = uuid();
          workspace.executionId = executionId;
          workspace.transactionSessionId = txnSessionId;
          workspace.snapshot = null;
          workspace.phase = "running";
          workspace.startedAt = performance.now();
          if (tab) tab.isExecuting = true;
          dispatched = true;
          try {
            publish(id, workspace, executionId, await backend.plRoutineExecute({ connectionId, database, clientSessionId: id, executionId, target: frozen, productionConfirmed, ...(txnSessionId ? { txnSessionId } : {}) }), tab);
          } catch (error) {
            if (workspaces.value[id] !== workspace || workspace.executionId !== executionId || workspaces.value[id]?.snapshot?.state === "ended") return;
            if (normalizeBackendError(error)?.operationOutcome === "not_started") {
              if (!closes.has(workspace)) workspace.phase = "ready";
              workspace.executionId = undefined;
              if (tab) tab.isExecuting = false;
            } else {
              if (!closes.has(workspace)) {
                workspace.phase = "unknown";
                try {
                  await refreshStatus(id, workspace, executionId);
                } catch {
                  /* Preserve the original execution error. */
                }
              }
              if (workspaces.value[id] !== workspace || workspace.executionId !== executionId) return;
            }
            // A recovered status carries the actual routine outcome, including any execution error.
            if (!workspaces.value[id]?.snapshot) workspace.error = formatError(error);
          }
          scheduleStatus(id, workspace, executionId);
        },
      });
    } catch (error) {
      if (workspaces.value[id] === workspace && !closes.has(workspace) && workspace.phase === "starting") workspace.error = formatError(error);
    } finally {
      if (workspaces.value[id] === workspace && !closes.has(workspace) && workspace.phase === "starting" && !dispatched) workspace.phase = "ready";
    }
  }

  async function stop(id: string) {
    const workspace = workspaces.value[id];
    if (!workspace || closes.has(workspace) || !["running", "unknown"].includes(workspace.phase) || !workspace.executionId) return;
    const executionId = workspace.executionId;
    workspace.phase = "stopping";
    scheduleStatus(id, workspace, executionId);
    await requestCancellation(id, workspace, executionId);
  }

  async function requestCancellation(id: string, workspace: RoutineExecutionWorkspace, executionId: string) {
    try {
      const accepted = await backend.plRoutineCancel(workspace.target.connectionId, executionId, {
        database: workspace.target.database,
        clientSessionId: id,
        txnSessionId: workspace.transactionSessionId,
      });
      if (!accepted) throw new Error(i18n.global.t("routineExecution.unknown"));
      if (workspaces.value[id] !== workspace || workspace.executionId !== executionId || closes.has(workspace)) return;
      void refreshStatus(id, workspace, executionId)
        .catch((error) => console.warn("[DBX][routine:cancel-status]", error))
        .finally(() => scheduleStatus(id, workspace, executionId));
    } catch (error) {
      if (workspaces.value[id] === workspace && workspace.executionId === executionId && workspace.snapshot?.state !== "ended") {
        if (!closes.has(workspace)) workspace.phase = "unknown";
        workspace.error = formatError(error);
      }
    }
  }

  function acknowledgeTransactionRollback(id: string, executionId: string, sessionId: string) {
    const workspace = workspaces.value[id];
    if (workspace?.executionId === executionId && workspace.transactionSessionId === sessionId) {
      rollbackReceipts.set(workspace, { executionId, sessionId });
    }
  }

  function originalTransactionWasRolledBack(workspace: RoutineExecutionWorkspace) {
    const receipt = rollbackReceipts.get(workspace);
    return !!receipt && receipt.executionId === workspace.executionId && receipt.sessionId === workspace.transactionSessionId;
  }

  function captureClose(id: string): RoutineCloseIntent | undefined {
    const workspace = workspaces.value[id];
    if (!workspace) return undefined;
    const pending = closes.get(workspace);
    if (pending) return Object.freeze({ ...pending.intent });
    const query = useQueryStore();
    const tab = query.tabs.find((entry) => entry.id === id);
    return Object.freeze({
      id,
      workspace,
      tab,
      connectionId: tab?.connectionId,
      database: tab?.database,
      schema: tab?.schema,
      autoCommit: tab?.autoCommit,
      attempt: attempts.get(workspace),
      execution: workspace.executionId,
      executionTransaction: workspace.transactionSessionId,
      activeTransaction: tab?.txnSessionId,
      beginning: query.pendingManualTransactionStart(id),
      finishing: query.isManualTransactionFinishing(id),
    });
  }

  function close(id: string, requested?: RoutineCloseIntent, isCurrent = () => true, onReleased?: () => void): Promise<boolean> {
    if (!isCurrent()) return Promise.resolve(false);
    const workspace = workspaces.value[id];
    if (!workspace) return Promise.resolve(!requested);
    const intent = captureClose(id);
    if (!intent || (requested && !sameCloseIntent(requested, intent))) return Promise.resolve(false);
    const pending = closes.get(workspace);
    if (pending) return pending.promise;
    const query = useQueryStore();
    if (intent.finishing) return Promise.resolve(false);
    const { tab, beginning } = intent;
    if (hasUnverifiedManualTransaction(tab)) return Promise.resolve(false);
    const cancelExecutionId = ["running", "unknown"].includes(workspace.phase) && workspace.snapshot?.state !== "ended" && !originalTransactionWasRolledBack(workspace) ? workspace.executionId : undefined;
    const wasStopping = workspace.phase === "stopping";
    let cancellationRequested = false;
    let originalTransactionId = intent.activeTransaction;
    const ownsTarget = () =>
      !disposed &&
      workspaces.value[id] === workspace &&
      query.tabs.find((entry) => entry.id === id) === tab &&
      tab?.connectionId === intent.connectionId &&
      tab?.database === intent.database &&
      tab?.schema === intent.schema &&
      tab?.autoCommit === intent.autoCommit &&
      attempts.get(workspace) === intent.attempt &&
      workspace.executionId === intent.execution &&
      workspace.transactionSessionId === intent.executionTransaction;
    const canContinue = () => isCurrent() && ownsTarget() && !query.pendingManualTransactionStart(id) && !query.isManualTransactionFinishing(id) && (!tab?.txnSessionId || tab.txnSessionId === originalTransactionId);
    const task = Promise.resolve()
      .then(async () => {
        if (!isCurrent() || !ownsTarget()) return false;
        if (beginning) {
          try {
            originalTransactionId = await beginning.promise;
          } catch (error) {
            if (ownsTarget()) {
              workspace.error = formatError(error);
            }
            return false;
          }
        }
        if (!canContinue()) return false;
        if (cancelExecutionId) {
          cancellationRequested = true;
          await requestCancellation(id, workspace, cancelExecutionId);
          if (!canContinue()) return false;
        }
        const executionId = intent.execution;
        if (executionId && workspace.snapshot?.state !== "ended") {
          try {
            await refreshStatus(id, workspace, executionId);
          } catch {
            // Preserve the original execution identity until its outcome can be read.
          }
          if (!canContinue()) return false;
          const snapshot = workspace.snapshot;
          if (!snapshot || snapshot.state === "running" || (snapshot.state === "unknown" && workspace.transactionSessionId && !snapshot.transactionSessionEnded && !originalTransactionWasRolledBack(workspace))) {
            return false;
          }
        }
        if (tab?.txnSessionId) {
          if (hasUnverifiedManualTransaction(tab)) return false;
          try {
            await query.rollbackTransaction(id);
          } catch (error) {
            if (ownsTarget() && (!tab.txnSessionId || tab.txnSessionId === originalTransactionId)) {
              const outcomeUnknown = tab.txnStatus === "unknown";
              tab.txnNotice = `${i18n.global.t("toolbar.rollback")}: ${outcomeUnknown ? `${i18n.global.t("routineExecution.unknown")} ` : ""}${formatError(error)}`;
            }
            return false;
          }
          if (!canContinue() || tab.txnSessionId) return false;
        }
        if (executionId) {
          try {
            await backend.plRoutineReleaseResults(workspace.target.connectionId, executionId);
          } catch (error) {
            if (ownsTarget()) workspace.error = formatError(error);
            return false;
          }
          if (!canContinue() || tab?.txnSessionId) return false;
        }
        // Finish removing the tab in the same turn as its workspace.
        delete workspaces.value[id];
        onReleased?.();
        return true;
      })
      .finally(() => {
        closes.delete(workspace);
        if (workspaces.value[id] !== workspace) return;
        if (!workspace.executionId || workspace.snapshot?.state === "ended") workspace.phase = "ready";
        else if (workspace.snapshot?.state === "running") workspace.phase = cancellationRequested || wasStopping ? "stopping" : "running";
        else workspace.phase = "unknown";
        if (workspace.executionId) scheduleStatus(id, workspace, workspace.executionId);
      });
    closes.set(workspace, { intent, promise: task });
    workspace.phase = "closing";
    stopPolling(id);
    if (inspections.delete(id)) workspace.loading = false;
    return task;
  }

  async function readPage(id: string, executionId: string, request: { generation: string; resultId: string; offset: number; limit: number }) {
    const workspace = workspaces.value[id];
    if (!workspace || workspace.executionId !== executionId) throw new Error("The original routine result is no longer available");
    return backend.plRoutineGetResultPage(workspace.target.connectionId, executionId, request.generation, request.resultId, request.offset, request.limit);
  }

  onScopeDispose(() => {
    disposed = true;
    for (const id of polls.keys()) stopPolling(id);
  });
  return { workspaces, open, inspect, start, stop, captureClose, close, isClosing, acknowledgeTransactionRollback, readPage };
});
