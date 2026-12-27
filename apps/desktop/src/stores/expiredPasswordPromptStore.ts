import { ref } from "vue";
import { defineStore } from "pinia";

export interface ExpiredPasswordPromptRequest {
  connectionId: string;
  connectionName: string;
  username?: string;
  defaultUpdateSavedPassword: boolean;
  onSubmit: (newPassword: string) => Promise<void>;
}

export interface ExpiredPasswordPromptResult {
  newPassword: string;
  updateSavedPassword: boolean;
}

interface QueuedExpiredPasswordPrompt {
  request: ExpiredPasswordPromptRequest;
  resolve: (result: ExpiredPasswordPromptResult | null) => void;
}

/**
 * Coordinates the shared expired-password reset dialog. Unlike the transient
 * login prompt, the dialog invokes `request.onSubmit(newPassword)` directly so
 * server-side password policy errors (e.g. MySQL ERROR 1819 / 3638) stay
 * visible inside the dialog and let the user pick another password without
 * re-triggering the connection flow. Concurrent requests are queued cleanly;
 * a `null` result means the user cancelled.
 */
export const useExpiredPasswordPromptStore = defineStore("expiredPasswordPrompt", () => {
  const pending = ref<ExpiredPasswordPromptRequest>();
  const queue: QueuedExpiredPasswordPrompt[] = [];
  let resolvePending: ((result: ExpiredPasswordPromptResult | null) => void) | undefined;

  function requestPasswordReset(request: ExpiredPasswordPromptRequest): Promise<ExpiredPasswordPromptResult | null> {
    return new Promise<ExpiredPasswordPromptResult | null>((resolve) => {
      if (pending.value) {
        queue.push({ request, resolve });
        return;
      }
      beginRequest(request, resolve);
    });
  }

  function beginRequest(request: ExpiredPasswordPromptRequest, resolve: (result: ExpiredPasswordPromptResult | null) => void) {
    pending.value = request;
    resolvePending = resolve;
  }

  function settle(result: ExpiredPasswordPromptResult | null) {
    const resolve = resolvePending;
    resolvePending = undefined;
    pending.value = undefined;
    resolve?.(result);

    const next = queue.shift();
    if (next) beginRequest(next.request, next.resolve);
  }

  function complete(newPassword: string, updateSavedPassword: boolean) {
    settle({ newPassword, updateSavedPassword });
  }

  function cancel() {
    settle(null);
  }

  return { pending, requestPasswordReset, complete, cancel };
});
