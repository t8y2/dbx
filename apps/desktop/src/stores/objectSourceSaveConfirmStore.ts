import { defineStore } from "pinia";
import { ref } from "vue";

export interface ObjectSourceSaveConfirmRequest {
  /** `OWNER.NAME (KIND)`, already formatted for display. */
  targetLabel: string;
  baseline: string;
  current: string;
}

interface PendingRequest {
  request: ObjectSourceSaveConfirmRequest;
  resolve: (confirmed: boolean) => void;
}

/**
 * One confirmation per object-source save, regardless of which path started it
 * (the editor's Save button, the tab strip, or a close-with-unsaved-changes
 * flow). Those entry points all funnel into `saveObjectSourceTab`, but only
 * some of them run inside a component that could host a dialog, so the request
 * is parked here and rendered once by `AppDialogs`.
 */
export const useObjectSourceSaveConfirmStore = defineStore("objectSourceSaveConfirm", () => {
  const pending = ref<ObjectSourceSaveConfirmRequest>();
  const queue: PendingRequest[] = [];
  let resolvePending: ((confirmed: boolean) => void) | undefined;

  function begin(request: ObjectSourceSaveConfirmRequest, resolve: (confirmed: boolean) => void): void {
    pending.value = request;
    resolvePending = resolve;
  }

  function promoteNext(): void {
    const next = queue.shift();
    if (next) begin(next.request, next.resolve);
  }

  /**
   * Resolves false without prompting when the source is unchanged: a save with
   * nothing to commit still has to run (Oracle re-verifies the object), but
   * asking the operator to confirm an empty change set is noise.
   */
  function requestConfirmation(request: ObjectSourceSaveConfirmRequest): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (request.baseline === request.current) {
        resolve(true);
        return;
      }
      if (pending.value) {
        queue.push({ request, resolve });
        return;
      }
      begin(request, resolve);
    });
  }

  function settle(confirmed: boolean): void {
    const resolve = resolvePending;
    resolvePending = undefined;
    pending.value = undefined;
    resolve?.(confirmed);
    promoteNext();
  }

  function confirm(): void {
    settle(true);
  }

  function cancel(): void {
    settle(false);
  }

  function cancelAll(): void {
    // Settle the queued entries before the active one: `settle` promotes the next
    // queue entry, so draining afterwards would leave the promoted request
    // pending and its promise unresolved.
    while (queue.length > 0) queue.shift()?.resolve(false);
    settle(false);
  }

  return { pending, requestConfirmation, confirm, cancel, cancelAll };
});
