import type { PlRoutineSnapshot } from "@/lib/backend/pl-routine";
import type { PlDebugInspectResult } from "@/lib/debug/plDebugProtocol";

export const target = { connectionId: "c", database: "DB", schema: "App", objectType: "PROCEDURE", objectName: "Call", packageName: "Pkg" };

export function inspection(): PlDebugInspectResult {
  const parameter = { name: "N", position: 1, sequence: 1, dataLevel: 0, mode: "IN" as const, type: "NUMBER", typeOwner: null, typeName: null, typeSubname: null, defaulted: "Y" };
  return {
    connectionRevision: "",
    capabilities: { routineExecute: true },
    targetPreview: {
      schema: "App",
      state: "available",
      candidates: [{ signature: { schema: "App", objectName: "Call", packageName: "Pkg", objectType: "PROCEDURE", objectId: "1", subprogramId: 2, status: "VALID", arguments: [parameter] }, parameters: [parameter], returnValue: null, parameterTransport: "implemented" }],
    },
  };
}

export function ended(executionId: string, overrides: Partial<PlRoutineSnapshot> = {}): PlRoutineSnapshot {
  return { executionId, state: "ended", executionOutcome: "succeeded", outParams: [], output: "message", ...overrides };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
