import * as api from "@/lib/backend/api";

const CONNECTION_PREWARM_TTL_MS = 30_000;
interface WarmupTarget {
  database?: string;
  catalog?: string;
  clientSessionId?: string;
}

function warmupKey(target: WarmupTarget) {
  return JSON.stringify([target.database ?? "", target.catalog ?? "", target.clientSessionId ?? ""]);
}

interface Warmup {
  pending?: Promise<void>;
  database?: string;
  completedAt?: number;
}

// A pending entry belongs to one pool lifetime. Removing the bucket detaches
// every in-flight warm-up without scanning targets on unrelated connections.
export function createPoolWarmup(isConnected: (id: string) => boolean) {
  const byConnection = new Map<string, Map<string, Warmup>>();

  function clearPoolWarmup(connectionId: string, database?: string) {
    if (database === undefined) {
      byConnection.delete(connectionId);
      return;
    }
    const entries = byConnection.get(connectionId);
    if (!entries) return;
    for (const [key, entry] of entries) if (entry.database === database) entries.delete(key);
    if (!entries.size) byConnection.delete(connectionId);
  }

  // A user can open a table while its database pool is still being created.
  // Join that request without creating another pool or surfacing speculative errors.
  function pendingConnectionWarmup(connectionId: string, target: WarmupTarget) {
    return byConnection.get(connectionId)?.get(warmupKey(target))?.pending;
  }

  function warmConnection(connectionId: string, target: WarmupTarget = {}) {
    if (!connectionId || !isConnected(connectionId)) return;
    const key = warmupKey(target);
    const entries = byConnection.get(connectionId) ?? new Map<string, Warmup>();
    const current = entries.get(key);
    if (current && (current.completedAt === undefined || Date.now() - current.completedAt < CONNECTION_PREWARM_TTL_MS)) return;

    const entry: Warmup = { database: target.database };
    const request = api.prewarmConnection(connectionId, target.database, target.catalog, target.clientSessionId);
    entries.set(key, entry);
    byConnection.set(connectionId, entries);
    entry.pending = request.then(
      () => {
        entry.pending = undefined;
        entry.completedAt = Date.now();
      },
      () => {
        // The real request reports any driver error. Allow a retry only for
        // this target, leaving a newer warm-up for the same key intact.
        if (entries.get(key) === entry) entries.delete(key);
        if (!entries.size && byConnection.get(connectionId) === entries) byConnection.delete(connectionId);
      },
    );
  }

  return { warmConnection, pendingConnectionWarmup, clearPoolWarmup };
}
