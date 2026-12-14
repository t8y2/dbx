import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import type { OracleRoutineOperation, OracleRoutineSaveInput } from "@/types/schemaDiff";
import { releaseOracleRoutineOperations, retainOracleRoutineOperations } from "./oracleRoutineOperationReferences";

export type PreparedOracleRoutineSave = (() => Promise<OracleRoutineOperation>) & { dispose?: () => Promise<void> };

// A lost client wait keeps its original ID, including after closing/reopening a
// source editor. Database readback alone must not release an unresolved write.
const pendingSaves = new Map<string, { input: OracleRoutineSaveInput; operation: OracleRoutineOperation }>();

/**
 * The backend answers `executeOracleRoutineOperation` after at most 30s, whether or not
 * its worker has finished: preflight readbacks, the DDL and the verification readback
 * together routinely take longer than that on a slow catalog. The record is then still
 * `running` — the write is in flight, not failed. Reporting that as a failure told the
 * user "save failed" for a save that committed a few seconds later, and left the next
 * click as a mere status check.
 *
 * So keep watching the original operation until its worker is done. This only reads the
 * operation registry (no database round trip, never a replay); `unproven` is not waited
 * on because nothing will ever move it.
 *
 * "Done" is not the same as "left `running`": the worker records an acknowledged write as
 * terminal with an empty readback the moment the DDL returns, then spends the long part
 * reading the object back, and only then fills the readback in. Stopping at that record
 * reports "not verified" for a save whose verification simply had not finished. A write
 * that failed is terminal with its error already known, so it is reported right away.
 */
function operationStillInFlight(operation: OracleRoutineOperation): boolean {
  if (operation.lifecycle === "running") return true;
  return operation.lifecycle === "terminal" && operation.readback === null && operation.acknowledged && !operation.error;
}

const RUNNING_OPERATION_POLL_MS = 1500;
const RUNNING_OPERATION_MAX_WAIT_MS = 5 * 60 * 1000;

async function settleRunningOperation(operation: OracleRoutineOperation): Promise<OracleRoutineOperation> {
  const deadline = Date.now() + RUNNING_OPERATION_MAX_WAIT_MS;
  let current = operation;
  while (operationStillInFlight(current) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, RUNNING_OPERATION_POLL_MS));
    try {
      const observed = await api.observeOracleRoutineOperation(current.operationId, false);
      if (!observed?.operation) break;
      current = observed.operation;
    } catch {
      // The registry is unreachable; fall back to the pending report for this ID.
      break;
    }
  }
  return current;
}

export class OracleRoutineWriteError extends Error {
  /**
   * True when this error reports on an operation an *earlier* click dispatched.
   *
   * While a write is pending, the next Save is only a status check for that write
   * (see `prepareOracleRoutineSourceSave`), so its outcome says nothing about the
   * draft the operator has in front of them now -- which was never sent.
   *
   * `reconciledDraftChanged` refines that: the reconciliation also noticed the
   * draft differs from the text it checked, so the earlier operation's compiler
   * messages describe text the editor no longer holds.
   */
  constructor(
    public readonly operationId: string,
    public readonly operation: OracleRoutineOperation | null,
    message: string,
    public readonly reconciled = false,
    public readonly reconciledDraftChanged = false,
  ) {
    super(message);
    this.name = "OracleRoutineWriteError";
  }
}

export function oracleRoutineOperationVerified(operation: OracleRoutineOperation): boolean {
  return operation.lifecycle === "terminal" && operation.dispatched && operation.acknowledged && operation.readback?.state === "verified";
}

/**
 * True when the DDL was committed even though the save was reported as failed.
 *
 * Oracle accepts `CREATE OR REPLACE` and only then reports the compilation errors,
 * so the object's source *has* been replaced. Telling the operator the save failed
 * invites them to assume nothing changed and to stop looking for the broken
 * version that is now live.
 */
export function oracleRoutineWriteWasCommitted(error: unknown): boolean {
  return error instanceof OracleRoutineWriteError && !error.reconciled && !!error.operation && error.operation.dispatched && error.operation.acknowledged;
}

export function requireVerifiedOracleRoutine(operation: OracleRoutineOperation, options: { reconciled?: boolean; reconciledDraftChanged?: boolean } = {}): void {
  if (oracleRoutineOperationVerified(operation)) return;
  const pending = operation.lifecycle === "running" || operation.lifecycle === "unproven";
  // A committed write leaves the tab clean, so "the draft is kept" would describe
  // the opposite of what the editor now shows.
  const headlineKey = pending ? "objects.routineWritePending" : operation.dispatched && operation.acknowledged ? "objects.routineWriteCommittedUnverified" : "objects.routineWriteUnverified";
  const stateKey = operation.readback?.state === "invalid" ? "objects.routineReadbackInvalid" : operation.readback?.state === "missing" ? "objects.routineReadbackMissing" : operation.readback?.state === "definition-mismatch" ? "objects.routineReadbackMismatch" : null;
  const companion = operation.readback?.packageCompanion;
  const details = [
    operation.dispatched && operation.acknowledged ? i18n.global.t("objects.routineWriteAcknowledged") : null,
    stateKey ? i18n.global.t(stateKey) : null,
    operation.error,
    ...(operation.readback?.issues.map((issue) => issue.message) ?? []),
    ...(operation.readback?.compilerMessages.map((message) => `${message.attribute} ${message.line}:${message.position} ${message.text}`) ?? []),
    ...(companion
      ? [`${companion.identity.kind.replaceAll("_", " ")}: ${companion.version?.status ?? companion.state}`, ...companion.issues.map((issue) => issue.message), ...companion.compilerMessages.map((message) => `${message.attribute} ${message.line}:${message.position} ${message.text}`)]
      : []),
  ]
    .filter(Boolean)
    .join("\n");
  throw new OracleRoutineWriteError(operation.operationId, operation, `${i18n.global.t(headlineKey, { operationId: operation.operationId })}${details ? `\n${details}` : ""}`, options.reconciled === true, options.reconciledDraftChanged === true);
}

/** Prepare BEFORE production confirmation, execute the exact approved draft
 * afterwards. Keeping these phases separate binds confirmation to its endpoint. */
export async function prepareOracleRoutineSourceSave(input: OracleRoutineSaveInput, { retainTerminalResult = false }: { retainTerminalResult?: boolean } = {}): Promise<PreparedOracleRoutineSave> {
  input = { ...input, identity: { ...input.identity } };
  const key = JSON.stringify([input.connectionId, input.database, input.identity.owner, input.identity.name]);
  const pending = pendingSaves.get(key);
  let prepared: OracleRoutineOperation | undefined;
  if (pending) {
    let latest;
    try {
      latest = await api.observeOracleRoutineOperation(pending.operation.operationId, false);
    } catch {
      /* Retain the original ID below. */
    }
    if (latest?.operation?.lifecycle === "prepared") {
      // Core atomically supersedes Prepared, preventing its late execute from
      // racing the edited approval. Running/unproven cannot take this path.
      try {
        prepared = await api.prepareOracleRoutineSave({ ...input, supersedesOperationId: pending.operation.operationId });
        await retainOracleRoutineOperations([prepared.operationId]);
      } catch {
        if (prepared) await releaseOracleRoutineOperations([prepared.operationId]);
        throw new OracleRoutineWriteError(pending.operation.operationId, latest.operation, i18n.global.t("objects.routineWritePending", { operationId: pending.operation.operationId }));
      }
      if (pendingSaves.get(key) === pending) pendingSaves.delete(key);
      await releaseOracleRoutineOperations([pending.operation.operationId]);
    } else {
      // A new Save click is only a status check while an earlier write is pending.
      // Everything it reports is tagged `reconciled`: the outcome belongs to the
      // earlier draft, not to the one the operator is looking at now.
      return async () => {
        let observed;
        try {
          observed = await api.observeOracleRoutineOperation(pending.operation.operationId, true);
        } catch {
          throw new OracleRoutineWriteError(pending.operation.operationId, pending.operation, i18n.global.t("objects.routineWritePending", { operationId: pending.operation.operationId }), true);
        }
        if (!observed.operation) throw new OracleRoutineWriteError(pending.operation.operationId, null, i18n.global.t("objects.routineWritePending", { operationId: pending.operation.operationId }), true);
        if (observed.operation.lifecycle === "terminal" && pendingSaves.get(key) === pending) {
          pendingSaves.delete(key);
          await releaseOracleRoutineOperations([pending.operation.operationId]);
        }
        const draftChanged = input.sql !== pending.input.sql || input.identity.kind !== pending.input.identity.kind;
        requireVerifiedOracleRoutine(observed.operation, { reconciled: true, reconciledDraftChanged: draftChanged });
        // Reconciliation of the previous SQL must never mark a newer draft clean.
        if (draftChanged) throw new OracleRoutineWriteError(pending.operation.operationId, observed.operation, i18n.global.t("objects.routineWriteDraftChanged"), true, true);
        return observed.operation;
      };
    }
  }
  const approval = prepared ?? (await api.prepareOracleRoutineSave(input));
  if (!prepared) {
    try {
      await retainOracleRoutineOperations([approval.operationId]);
    } catch (error) {
      await releaseOracleRoutineOperations([approval.operationId]);
      throw error;
    }
  }
  let transferred = false;
  let disposed = false;
  let retainedTerminal = false;
  const execute = async () => {
    // Different source editors may have prepared concurrently. The Core target
    // hold is authoritative; this map also retains the first unresolved ID.
    const active = pendingSaves.get(key);
    if (active) throw new OracleRoutineWriteError(active.operation.operationId, active.operation, i18n.global.t("objects.routineWritePending", { operationId: active.operation.operationId }));
    if (disposed || transferred) throw new OracleRoutineWriteError(approval.operationId, approval, i18n.global.t("objects.routineWritePending", { operationId: approval.operationId }));
    transferred = true;
    pendingSaves.set(key, { input, operation: approval });
    let operation: OracleRoutineOperation;
    try {
      operation = await api.executeOracleRoutineOperation(approval.operationId, input.sql);
    } catch {
      // The execute request may have arrived. Never prepare a replacement ID.
      try {
        const observed = await api.observeOracleRoutineOperation(approval.operationId, false);
        if (!observed.operation) throw new Error("unavailable");
        operation = observed.operation;
      } catch {
        throw new OracleRoutineWriteError(approval.operationId, approval, i18n.global.t("objects.routineWritePending", { operationId: approval.operationId }));
      }
    }
    operation = await settleRunningOperation(operation);
    if (pendingSaves.get(key)?.operation.operationId === approval.operationId) {
      if (operation.lifecycle === "terminal") {
        pendingSaves.delete(key);
        if (retainTerminalResult) retainedTerminal = true;
        else await releaseOracleRoutineOperations([approval.operationId]);
      } else pendingSaves.set(key, { input, operation });
    }
    requireVerifiedOracleRoutine(operation);
    return operation;
  };
  return Object.assign(execute, {
    dispose: async () => {
      if ((transferred && !retainedTerminal) || disposed) return;
      disposed = true;
      await releaseOracleRoutineOperations([approval.operationId]);
    },
  });
}
