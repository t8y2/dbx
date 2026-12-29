import { ref } from "vue";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";
import { appendConnectionErrorHints } from "@/lib/connection/connectionErrorHints";
import { appendAgentDriverUpdateHint, connectionUsesSsh, hasAgentDriverUpdate, hasInstalledAgentVersion, type AgentDriverInstallState } from "@/lib/connection/agentDriverInstallHint";

const XUGU_TABLE_CHILD_METADATA_AGENT_VERSION = "0.1.23";
export const SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE = "Connection attempt was superseded by a newer attempt";
export const CONNECTION_ATTEMPT_CANCELLED_MESSAGE = "Connection attempt was cancelled";

export function connectionErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isSupersededConnectionAttempt(error: unknown): boolean {
  return connectionErrorMessage(error).includes(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
}

export function isCancelledConnectionAttempt(error: unknown): boolean {
  return connectionErrorMessage(error).includes(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
}

// Connection revisions invalidate tree reads. Error revisions are independent so
// a successful read can clear the error it saw without erasing a newer failure.
export function createConnectionStatus(getConfig: (id: string) => ConnectionConfig | undefined, invalidateTreeLoads: (id: string) => void) {
  const connectionPasswordSaveErrors = new Set<string>();
  const agentDrivers = ref<AgentDriverInstallState[]>([]);
  let agentDriversRefreshPromise: Promise<void> | null = null;
  let localAgentDriversRefreshPromise: Promise<void> | null = null;
  const connectionErrors = ref<Record<string, string>>({});
  const connectionStateRevisions = new Map<string, number>();
  const connectionErrorRevisions = new Map<string, number>();

  function bumpConnectionStateRevision(connectionId: string): number {
    const revision = (connectionStateRevisions.get(connectionId) ?? 0) + 1;
    connectionStateRevisions.set(connectionId, revision);
    // Invalidate per-node load generations under this connection (and clear sticky
    // spinners on surviving nodes). Active loaders reclaim after ensureConnected.
    invalidateTreeLoads(connectionId);
    return revision;
  }

  function connectionStateRevision(connectionId: string): number {
    return connectionStateRevisions.get(connectionId) ?? 0;
  }

  function isCurrentConnectionStateRevision(connectionId: string, revision: number): boolean {
    return connectionStateRevision(connectionId) === revision;
  }

  function setConnectionError(connectionId: string, message: string, passwordSaveError = false) {
    connectionErrors.value[connectionId] = message;
    if (passwordSaveError) connectionPasswordSaveErrors.add(connectionId);
    else connectionPasswordSaveErrors.delete(connectionId);
    connectionErrorRevisions.set(connectionId, connectionErrorRevision(connectionId) + 1);
  }

  function updateConnectionErrorPresentation(connectionId: string, expectedMessage: string, message: string) {
    // Hints decorate the current error event and must not invalidate a retry's recovery revision.
    if (connectionErrors.value[connectionId] !== expectedMessage) return;
    connectionErrors.value[connectionId] = message;
  }

  function forgetConnectionErrorRevision(id: string) {
    connectionErrorRevisions.delete(id);
  }

  function connectionErrorRevision(connectionId?: string | null): number {
    return connectionId ? (connectionErrorRevisions.get(connectionId) ?? 0) : 0;
  }

  function clearConnectionErrorIfUnchanged(connectionId: string | null | undefined, revision: number) {
    if (!connectionId || connectionErrorRevision(connectionId) !== revision || connectionPasswordSaveErrors.has(connectionId)) return;
    clearConnectionError(connectionId);
  }

  function agentDriverUpdateHint(): string {
    return i18n.global.t("connection.agentDriverUpdateConnectionHint");
  }

  function connectionErrorWithDriverUpdateHint(config: ConnectionConfig | undefined, message: string): string {
    if (!config) return message;
    message = appendConnectionErrorHints(config, message, i18n.global.t);
    if (!hasAgentDriverUpdate(config.db_type, agentDrivers.value, config.driver_profile, { ssh: connectionUsesSsh(config) })) return message;
    return appendAgentDriverUpdateHint(message, agentDriverUpdateHint());
  }

  function refreshAgentDriversForErrorHint(): Promise<void> {
    if (agentDriversRefreshPromise) return agentDriversRefreshPromise;
    agentDriversRefreshPromise = api
      .listInstalledAgents()
      .then((drivers) => {
        agentDrivers.value = drivers;
      })
      .catch(() => undefined)
      .finally(() => {
        agentDriversRefreshPromise = null;
      });
    return agentDriversRefreshPromise;
  }

  function refreshLocalAgentDrivers(): Promise<void> {
    if (localAgentDriversRefreshPromise) return localAgentDriversRefreshPromise;
    localAgentDriversRefreshPromise = api
      .listInstalledAgentsLocal()
      .then((drivers) => {
        agentDrivers.value = drivers;
      })
      .catch(() => undefined)
      .finally(() => {
        localAgentDriversRefreshPromise = null;
      });
    return localAgentDriversRefreshPromise;
  }

  async function supportsXuguTableChildMetadata(): Promise<boolean> {
    if (!hasInstalledAgentVersion(agentDrivers.value, "xugu", XUGU_TABLE_CHILD_METADATA_AGENT_VERSION)) {
      await refreshLocalAgentDrivers();
    }
    return hasInstalledAgentVersion(agentDrivers.value, "xugu", XUGU_TABLE_CHILD_METADATA_AGENT_VERSION);
  }

  function maybeAppendAgentDriverUpdateHint(connectionId: string, baseMessage: string) {
    const config = getConfig(connectionId);
    const message = connectionErrorWithDriverUpdateHint(config, baseMessage);
    if (message !== baseMessage) {
      updateConnectionErrorPresentation(connectionId, baseMessage, message);
    }
    const expected = message !== baseMessage ? message : baseMessage;
    void refreshAgentDriversForErrorHint().then(() => {
      if (connectionErrors.value[connectionId] !== expected) return;
      const refreshedMessage = connectionErrorWithDriverUpdateHint(config, baseMessage);
      if (refreshedMessage !== expected) updateConnectionErrorPresentation(connectionId, expected, refreshedMessage);
    });
  }

  function clearConnectionError(connectionId: string) {
    connectionPasswordSaveErrors.delete(connectionId);
    if (!connectionErrors.value[connectionId]) return;
    delete connectionErrors.value[connectionId];
    connectionErrorRevisions.set(connectionId, connectionErrorRevision(connectionId) + 1);
  }

  function recordConnectionError(connectionId: string, error: unknown): string {
    const message = connectionErrorMessage(error);
    if (isCancelledConnectionAttempt(message)) {
      clearConnectionError(connectionId);
      return "";
    }
    setConnectionError(connectionId, message);
    maybeAppendAgentDriverUpdateHint(connectionId, message);
    return message;
  }

  return {
    bumpConnectionStateRevision,
    connectionErrorRevision,
    connectionStateRevision,
    clearConnectionErrorIfUnchanged,
    isCurrentConnectionStateRevision,
    recordConnectionError,
    setConnectionError,
    clearConnectionError,
    supportsXuguTableChildMetadata,
    connectionErrors,
    forgetConnectionErrorRevision,
  };
}
