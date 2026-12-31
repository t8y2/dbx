import type { AgentUpdateBlocker } from "@/lib/backend/tauri";
import type { ConnectionConfig } from "@/types/database";
import { agentDriverInstallKey, connectionUsesSsh } from "@/lib/connection/agentDriverInstallHint";

export interface DriverUpdateTargetSplit {
  /** Drivers that can be updated now (no open connection). */
  targets: string[];
  /** Drivers held back by open connections. */
  blocked: string[];
}

/**
 * Splits the updatable drivers so a blocked driver never skips the rest of the
 * batch; blocked ones stay pending for the blocker prompt.
 */
export function partitionDriverUpdateTargets(updatable: readonly string[], blockers: ReadonlyArray<Pick<AgentUpdateBlocker, "db_type">>): DriverUpdateTargetSplit {
  const blockedTypes = new Set(blockers.map((blocker) => blocker.db_type));
  const targets: string[] = [];
  const blocked: string[] = [];
  for (const dbType of updatable) {
    if (blockedTypes.has(dbType)) blocked.push(dbType);
    else targets.push(dbType);
  }
  return { targets, blocked };
}

type BlockerConnectionCandidate = Pick<ConnectionConfig, "id" | "name"> & Partial<Pick<ConnectionConfig, "db_type" | "driver_profile" | "transport_layers">>;

function connectionAgentDriverKey(connection: BlockerConnectionCandidate): string | undefined {
  if (!connection.db_type) return undefined;
  return agentDriverInstallKey(connection.db_type, connection.driver_profile, { ssh: connectionUsesSsh(connection) });
}

/**
 * Resolves the connection ids to disconnect for the given blockers. Prefers the
 * ids reported by the backend; older backends that only report names fall back
 * to matching connection names, but only when the name identifies exactly one
 * connection AND that connection maps to the blocked Agent driver — connection
 * names are not unique and the snapshot may be stale, so guessing could
 * disconnect an unrelated connection.
 */
export function blockerConnectionIds(blockers: readonly AgentUpdateBlocker[], connections: readonly BlockerConnectionCandidate[]): string[] {
  const ids = new Set<string>();
  for (const blocker of blockers) {
    if (blocker.connection_ids?.length) {
      for (const connectionId of blocker.connection_ids) ids.add(connectionId);
      continue;
    }
    for (const name of blocker.connections) {
      const matches = connections.filter((connection) => connection.name === name);
      if (matches.length !== 1) continue;
      if (connectionAgentDriverKey(matches[0]) !== blocker.db_type) continue;
      ids.add(matches[0].id);
    }
  }
  return [...ids];
}

/** Narrows a retry to the drivers that were blocked, keeping only ones still updatable. */
export function selectBlockedRetryTargets(blocked: readonly string[], updatable: readonly string[]): string[] {
  const blockedTypes = new Set(blocked);
  return updatable.filter((dbType) => blockedTypes.has(dbType));
}

/**
 * Decides whether a finished driver batch should still offer blocker recovery.
 * Only an explicit whole-batch cancel suppresses it; cancelling a single driver
 * row returns a non-zero cancelled count too, but the blocked drivers in the
 * same batch must keep their recovery prompt.
 */
export function shouldPromptBlockedDriversAfterBatch(blockerCount: number, batchCancelled: boolean): boolean {
  return !batchCancelled && blockerCount > 0;
}
