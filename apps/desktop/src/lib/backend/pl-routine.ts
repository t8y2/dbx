import type { PlDebugParam, PlDebugResultReference, PlDebugRowsReference, PlDebugStatus } from "./pl-debug-tauri";
import type { PlDebugTargetSignature, PlDebugInspectResult } from "@/lib/debug/plDebugProtocol";

export interface PlRoutineTarget {
  schema?: string | null;
  objectType: string;
  objectName: string;
  packageName?: string | null;
  params?: PlDebugParam[];
  targetSignature?: PlDebugTargetSignature;
}

export interface PlRoutineInspectRequest {
  connectionId: string;
  database: string;
  clientSessionId: string;
  txnSessionId?: string;
  target: Pick<PlRoutineTarget, "schema" | "objectType" | "objectName" | "packageName">;
}

export interface PlRoutineExecuteRequest extends Omit<PlRoutineInspectRequest, "target"> {
  executionId: string;
  target: PlRoutineTarget;
  productionConfirmed?: boolean;
}

type RoutineValue<T> = Omit<T, "resultRef"> & { resultRef?: PlDebugResultReference | PlDebugRowsReference };

export type PlRoutineTransactionEndReason = "expired_or_closed" | "connection_unverified";

export type PlRoutineSnapshot = Omit<PlDebugStatus, "outParams" | "returnValue"> &
  Record<string, unknown> & {
    executionId: string;
    outParams?: RoutineValue<NonNullable<PlDebugStatus["outParams"]>[number]>[];
    returnValue?: RoutineValue<NonNullable<PlDebugStatus["returnValue"]>> | null;
    state: "running" | "ended" | "unknown";
    executionOutcome?: "not_started" | "succeeded" | "failed" | "cancelled" | "unknown";
    elapsedMs?: number;
    waitExpired?: boolean;
    transactionSessionEnded?: boolean;
    transactionSessionEndReason?: PlRoutineTransactionEndReason;
    businessError?: string | null;
    resultError?: string;
    outputComplete?: boolean;
    outputTruncated?: boolean;
    outputError?: string;
  };

export type PlRoutineInspectResult = PlDebugInspectResult & {
  transactionSessionEndReason?: PlRoutineTransactionEndReason;
  transactionSessionError?: string;
};
export type PlRoutineResultPage = Record<string, unknown>;

export interface PlRoutineCancelScope {
  database: string;
  clientSessionId: string;
  txnSessionId?: string;
}
