import { computed, ref, type Ref } from "vue";
import { useI18n } from "vue-i18n";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { isConnectionNode } from "@/lib/sidebar/sidebarConnectionSelection";
import { findTreeNodeById } from "@/lib/sql/newQueryContext";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

export interface ToolbarConnectionActionState {
  id: string;
  name: string;
  connected: boolean;
  busy: boolean;
}

export function useToolbarConnectionActions(sidebarFocused: Readonly<Ref<boolean>>, activeTabConnectionId: Readonly<Ref<string | undefined>>) {
  const { t } = useI18n();
  const { toast } = useToast();
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();
  const running = ref(false);

  function connectionStateFor(connectionId?: string): ToolbarConnectionActionState | undefined {
    if (!connectionId) return undefined;
    const connection = connectionStore.getConfig(connectionId);
    if (!connection) return undefined;
    return {
      id: connectionId,
      name: connection.name,
      connected: connectionStore.connectedIds.has(connectionId),
      busy: running.value || connectionStore.connectingIds.has(connectionId),
    };
  }

  const connectionActions = computed(() => {
    if (!sidebarFocused.value) return connectionStateFor(activeTabConnectionId.value);

    const selectedIds = connectionStore.selectedTreeNodeIds;
    if (selectedIds.length !== 1) return undefined;
    const node = findTreeNodeById(connectionStore.treeNodes, selectedIds[0]);
    return node && isConnectionNode(node) ? connectionStateFor(node.connectionId) : undefined;
  });

  async function runConnectionAction(action: "connect" | "disconnect", connectionId: string) {
    const state = connectionStateFor(connectionId);
    const connection = connectionStore.getConfig(connectionId);
    if (!connection || !state || state.busy || (action === "disconnect" && !state.connected)) return;

    const fingerprint = connectionConfigFingerprint(connection);
    running.value = true;
    try {
      if (state.connected && queryStore.tabs.some((tab) => tab.connectionId === connectionId && (tab.isExecuting || tab.isCancelling || tab.isExplaining || tab.txnSessionId || tab.txnStatus === "opening"))) {
        const message = t("toolbar.confirmInterruptConnection", { name: connection.name });
        const confirmed = isTauriRuntime() ? await (await import("@tauri-apps/plugin-dialog")).ask(message, { kind: "warning" }) : window.confirm(message);
        if (!confirmed) return;
      }

      const current = connectionStore.getConfig(connectionId);
      if (!current || connectionConfigFingerprint(current) !== fingerprint || connectionStore.connectingIds.has(connectionId) || connectionStore.connectedIds.has(connectionId) !== state.connected) return;

      if (action === "disconnect") {
        await connectionStore.disconnect(connectionId, { expectedConfigFingerprint: fingerprint });
        if (!connectionStore.connectedIds.has(connectionId)) toast(t("connection.disconnected"), 2000);
      } else if (state.connected) {
        await connectionStore.ensureConnected(connectionId, { forceReconnect: true });
      } else {
        await connectionStore.connect(current);
      }
      console.info("[DBX][toolbar:connection-action]", { action, connectionId, result: "completed" });
    } catch (error) {
      console.warn("[DBX][toolbar:connection-action]", { action, connectionId, result: "failed", errorType: error instanceof Error ? error.name : typeof error });
      const message = translateBackendError(t, error);
      toast(action === "connect" ? t("connection.connectFailed", { message }) : message, 5000);
    } finally {
      running.value = false;
    }
  }

  return { connectionActions, connectionStateFor, runConnectionAction };
}
