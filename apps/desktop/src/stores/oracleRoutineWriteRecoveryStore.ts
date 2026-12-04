import { defineStore } from "pinia";
import { ref } from "vue";
import type { OracleRoutineOperation, OracleRoutineSaveInput } from "@/types/schemaDiff";
import type { OracleRoutineWriteError } from "@/lib/table/oracleRoutineWrite";

export type OracleRoutineWriteRecoveryAction = "reload" | "abandon" | "dismiss";

export interface OracleRoutineWriteRecoveryRequest {
  error: OracleRoutineWriteError;
  input: Pick<OracleRoutineSaveInput, "connectionId" | "database" | "identity">;
  operation: OracleRoutineOperation | null;
  onReload?: () => void | Promise<void>;
}

export const useOracleRoutineWriteRecoveryStore = defineStore("oracleRoutineWriteRecovery", () => {
  const pending = ref<OracleRoutineWriteRecoveryRequest | null>(null);
  let resolvePending: ((action: OracleRoutineWriteRecoveryAction) => void) | undefined;
  const queue: { request: OracleRoutineWriteRecoveryRequest; resolve: (action: OracleRoutineWriteRecoveryAction) => void }[] = [];

  function requestRecovery(request: OracleRoutineWriteRecoveryRequest): Promise<OracleRoutineWriteRecoveryAction> {
    return new Promise((resolve) => {
      if (pending.value) {
        queue.push({ request, resolve });
        return;
      }
      beginRequest(request, resolve);
    });
  }

  function beginRequest(request: OracleRoutineWriteRecoveryRequest, resolve: (action: OracleRoutineWriteRecoveryAction) => void) {
    pending.value = request;
    resolvePending = resolve;
  }

  function settle(action: OracleRoutineWriteRecoveryAction) {
    const resolve = resolvePending;
    resolvePending = undefined;
    pending.value = null;
    resolve?.(action);
    const next = queue.shift();
    if (next) beginRequest(next.request, next.resolve);
  }

  function choose(action: OracleRoutineWriteRecoveryAction) {
    if (!pending.value) return;
    settle(action);
  }

  function cancel() {
    if (!pending.value) return;
    settle("dismiss");
  }

  return { pending, requestRecovery, choose, cancel };
});
