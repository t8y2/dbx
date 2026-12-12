import { onScopeDispose, shallowRef } from "vue";
import { defineStore } from "pinia";

export type TransactionChoice = "commit" | "rollback" | "cancel";
export interface TransactionChoiceRequest {
  transactionId: string;
  targetName: string;
}

export const useTransactionChoiceStore = defineStore("transaction-choice", () => {
  const pending = shallowRef<TransactionChoiceRequest>();
  const queue: Array<{ request: TransactionChoiceRequest; resolve: (choice: TransactionChoice) => void }> = [];
  let resolvePending: ((choice: TransactionChoice) => void) | undefined;

  function showNext() {
    const next = queue.shift();
    pending.value = next?.request;
    resolvePending = next?.resolve;
  }

  function requestChoice(request: TransactionChoiceRequest): Promise<TransactionChoice> {
    return new Promise((resolve) => {
      queue.push({ request: { ...request }, resolve });
      if (!pending.value) showNext();
    });
  }

  function choose(choice: TransactionChoice) {
    const resolve = resolvePending;
    resolvePending = undefined;
    pending.value = undefined;
    resolve?.(choice);
    showNext();
  }

  onScopeDispose(() => {
    const resolve = resolvePending;
    resolvePending = undefined;
    pending.value = undefined;
    resolve?.("cancel");
    for (const item of queue.splice(0)) item.resolve("cancel");
  });

  return { pending, requestChoice, choose };
});
