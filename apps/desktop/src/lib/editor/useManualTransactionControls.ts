import { computed, shallowReactive, type Ref } from "vue";
import i18n from "@/i18n";
import { useQueryStore } from "@/stores/queryStore";
import { formatError, normalizeBackendError } from "@/lib/backend/errorUtils";
import type { QueryTab } from "@/types/database";

interface Operation {
  tab: QueryTab;
  target: string;
  owner: unknown;
  currentOwner: () => unknown;
  sessionId: string | undefined;
}

// 标签跨分组移动后，新组件仍须识别同一 Store 中的原等待状态。
const operationsByStore = new WeakMap<ReturnType<typeof useQueryStore>, Map<QueryTab, Operation>>();

export function useManualTransactionControls(currentTab: Readonly<Ref<QueryTab | null | undefined>>, options: { blocked?: () => boolean; owner?: (tab: QueryTab) => unknown } = {}) {
  const query = useQueryStore();
  const operations = operationsByStore.get(query) ?? shallowReactive(new Map<QueryTab, Operation>());
  operationsByStore.set(query, operations);
  const target = (tab: QueryTab) => JSON.stringify([tab.id, tab.mode, tab.connectionId, tab.database, tab.schema, tab.catalog]);
  const owner = (tab: QueryTab) => (options.owner ? options.owner(tab) : tab);
  const capture = (tab: QueryTab): Operation => ({ tab, target: target(tab), owner: owner(tab), currentOwner: () => owner(tab), sessionId: tab.txnSessionId });
  // 不依赖当前激活标签，切走后仍把错误交还原标签；工作区替换后则忽略旧回执。
  const matches = (operation: Operation) => query.tabs.includes(operation.tab) && target(operation.tab) === operation.target && operation.currentOwner() === operation.owner;
  function isPending(tabId: string) {
    const tab = query.tabs.find((entry) => entry.id === tabId);
    const operation = tab && operations.get(tab);
    return !!operation && matches(operation);
  }
  const pending = computed(() => !!currentTab.value && isPending(currentTab.value.id));
  const blocked = (tab = currentTab.value, cancelExecution = false) => {
    return !tab || isPending(tab.id) || (!cancelExecution && (tab.isExecuting || tab.isCancelling)) || tab.isExplaining || tab.txnStatus === "opening" || tab.txnStatus === "ending" || (currentTab.value === tab && options.blocked?.());
  };

  async function finish(commit: boolean) {
    const tab = currentTab.value;
    if (!tab || blocked()) return false;
    if (commit && tab.mode === "pl-routine" && tab.txnSessionId && tab.txnStatus === "unknown") return false;
    return finishOperation(commit, capture(tab));
  }

  async function finishOperation(commit: boolean, operation: Operation) {
    const tab = operation.tab;
    if (!matches(operation) || tab.txnSessionId !== operation.sessionId || blocked(tab)) return false;
    operations.set(tab, operation);
    tab.txnNotice = undefined;
    try {
      await (commit ? query.commitTransaction(tab.id) : query.rollbackTransaction(tab.id));
      return matches(operation) && !tab.txnSessionId && tab.txnStatus !== "unknown" && tab.txnStatus !== "lost";
    } catch (error) {
      if (matches(operation) && (!tab.txnSessionId || tab.txnSessionId === operation.sessionId)) {
        const unknown = normalizeBackendError(error)?.operationOutcome !== "not_started";
        tab.txnNotice = `${i18n.global.t(commit ? "toolbar.commit" : "toolbar.rollback")}: ${unknown ? `${i18n.global.t("routineExecution.unknown")} ` : ""}${formatError(error)}`;
      }
      return false;
    } finally {
      if (operations.get(tab) === operation) operations.delete(tab);
    }
  }

  async function setAutoCommit(autoCommit: boolean) {
    const tab = currentTab.value;
    if (!tab) return false;
    if (blocked(tab)) return false;
    const operation = capture(tab);
    if (autoCommit && tab.autoCommit === false && tab.txnSessionId) {
      if (!(await finishOperation(false, operation)) || !matches(operation)) return false;
    }
    query.setAutoCommit(tab.id, autoCommit);
    return true;
  }

  return { pending, isPending, finish, setAutoCommit };
}
