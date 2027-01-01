import { ref } from "vue";
import { useI18n } from "vue-i18n";
import * as api from "@/lib/backend/api";
import type { AgentUpdateBlocker } from "@/lib/backend/tauri";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToast } from "@/composables/useToast";
import { blockerConnectionIds } from "@/lib/updates/driverUpdateBlocker";
import { updateBlockerLabels } from "@/lib/updates/componentUpdateOrchestration";

interface BlockerRecoveryRequest {
  blockers: AgentUpdateBlocker[];
  retry: () => Promise<void>;
}

/**
 * Shows the driver-update blocker dialog and, after the user confirms,
 * disconnects only the blocking connections, re-checks, and retries the
 * interrupted update in place. Connections are never disconnected silently.
 *
 * Requests are queued and each prompt is bound to its own retry: a second
 * blocked update (e.g. a queued driver install) must not overwrite the retry
 * of the prompt the user is currently looking at.
 */
export function useDriverUpdateBlockerRecovery() {
  const connectionStore = useConnectionStore();
  const { toast } = useToast();
  const { t } = useI18n();
  const open = ref(false);
  const blockers = ref<AgentUpdateBlocker[]>([]);
  const disconnecting = ref(false);
  let currentRequest: BlockerRecoveryRequest | null = null;
  const queuedRequests: BlockerRecoveryRequest[] = [];
  let suspended = false;

  function showNextRequest() {
    if (disconnecting.value || suspended || currentRequest) return;
    const next = queuedRequests.shift();
    if (!next) {
      blockers.value = [];
      open.value = false;
      return;
    }
    currentRequest = next;
    blockers.value = next.blockers;
    open.value = true;
  }

  function prompt(nextBlockers: AgentUpdateBlocker[], retry: () => Promise<void>) {
    if (!nextBlockers.length) return;
    queuedRequests.push({ blockers: nextBlockers, retry });
    showNextRequest();
  }

  function cancel() {
    if (disconnecting.value) return;
    currentRequest = null;
    showNextRequest();
  }

  async function confirm() {
    if (disconnecting.value || !currentRequest) return;
    const request = currentRequest;
    const current = request.blockers;
    const blockedDriverTypes = [...new Set(current.map((blocker) => blocker.db_type))];
    const connectionIds = blockerConnectionIds(current, connectionStore.connections);
    if (!connectionIds.length) {
      toast(t("driverStore.driverUpdateBlockedDisconnectFailed", { labels: updateBlockerLabels(current).join(", ") }), 8000);
      return;
    }
    disconnecting.value = true;
    try {
      let disconnectFailed = false;
      let remaining: AgentUpdateBlocker[];
      try {
        // 只断开确实阻断本次更新的连接；未断开成功的连接会在复查后继续留在列表里。
        const results = await Promise.allSettled(connectionIds.map((connectionId) => connectionStore.disconnect(connectionId)));
        disconnectFailed = results.some((result) => result.status === "rejected");
        remaining = await api.checkAgentUpdateBlockers(blockedDriverTypes);
      } catch (error) {
        // 只有断开/复查阶段的异常才归为断开失败。
        const message = error instanceof Error ? error.message : String(error);
        toast(`${t("driverStore.driverUpdateBlockedDisconnectFailed", { labels: updateBlockerLabels(current).join(", ") })} ${message}`, 8000);
        return;
      }
      if (remaining.length) {
        if (currentRequest === request) {
          request.blockers = remaining;
          blockers.value = remaining;
        }
        const toastKey = disconnectFailed ? "driverStore.driverUpdateBlockedDisconnectFailed" : "driverStore.driverUpdateBlocked";
        toast(t(toastKey, { labels: updateBlockerLabels(remaining).join(", ") }), 8000);
        return;
      }
      if (currentRequest === request) {
        currentRequest = null;
        blockers.value = [];
        open.value = false;
      }
      // 连接已断开；重试可能再次弹窗（例如仍有其它连接占用），重试期间暂不展示队列中的下一个提示。
      suspended = true;
      try {
        await request.retry();
      } catch (error) {
        // 重试阶段失败不是连接断开失败，避免误导用户以为连接未断开。
        const message = error instanceof Error ? error.message : String(error);
        toast(t("driverStore.driverUpdateBlockedRetryFailed", { error: message }), 8000);
      } finally {
        suspended = false;
      }
    } finally {
      disconnecting.value = false;
      showNextRequest();
    }
  }

  return { open, blockers, disconnecting, prompt, cancel, confirm };
}
